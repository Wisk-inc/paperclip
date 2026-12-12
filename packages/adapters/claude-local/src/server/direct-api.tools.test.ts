import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { executeClaudeDirectApi, markConversationCache } from "./direct-api.js";
import { clipOutput, directToolRuntime, globToRegExp, runDirectTool, shellPath } from "./direct-api-tools.js";

/**
 * A stand-in for the Messages API that first asks for two tools (write a
 * file, then read it back with a command) and, once it has their results,
 * replies.
 */
let server: http.Server;
let baseUrl = "";
const requests: Array<Record<string, unknown>> = [];

function sse(res: http.ServerResponse) {
  return (type: string, data: Record<string, unknown>) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const json = JSON.parse(body || "{}") as Record<string, unknown>;
      requests.push(json);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = sse(res);
      const messages = json.messages as Array<{ role: string; content: unknown }>;
      const sawResults = JSON.stringify(messages.at(-1)).includes("tool_result");
      send("message_start", {
        message: {
          id: `msg_${requests.length}`, type: "message", role: "assistant", model: json.model, content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      });
      if (!sawResults && json.tools) {
        send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Writing the note." } });
        send("content_block_stop", { index: 0 });
        const tool = (index: number, id: string, name: string, input: Record<string, unknown>) => {
          send("content_block_start", { index, content_block: { type: "tool_use", id, name, input: {} } });
          const raw = JSON.stringify(input);
          for (let at = 0; at < raw.length; at += 7) {
            send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: raw.slice(at, at + 7) } });
          }
          send("content_block_stop", { index });
        };
        tool(1, "toolu_write", "Write", { file_path: "notes/hello.txt", content: "hello from the phone\n" });
        tool(2, "toolu_bash", "Bash", { command: "cat notes/hello.txt", description: "Read it back" });
        send("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 200 } });
      } else {
        send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "I wrote notes/hello.txt and checked it." } });
        send("content_block_stop", { index: 0 });
        send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } });
      }
      send("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

async function context(config: Record<string, unknown> = {}) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "direct-tools-"));
  const logs: string[] = [];
  const ctx = {
    runId: "run-tools",
    agent: { id: "agent-1", companyId: "company-1", name: "Nova", adapterType: "claude_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { model: "claude-opus-5-5", env: { ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_BASE_URL: baseUrl }, cwd, ...config },
    context: {
      conversationMode: true,
      paperclipIssue: { id: "issue-1", title: "Chat", workMode: "standard" },
      paperclipWake: {
        reason: "issue_commented",
        comments: [{ id: "c1", issueId: "issue-1", body: "Write me a note", bodyTruncated: false, createdAt: null, authorType: "user", authorId: "u1" }],
        commentIds: ["c1"],
      },
    },
    onLog: async (_stream: string, chunk: string) => {
      logs.push(chunk);
    },
  } as unknown as AdapterExecutionContext;
  return { ctx, logs, cwd };
}

describe("direct API engine tools", () => {
  it("runs the tools the model asks for and sends their results back", async () => {
    requests.length = 0;
    const { ctx, logs, cwd } = await context();
    const result = await executeClaudeDirectApi(ctx, "phone");

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("I wrote notes/hello.txt and checked it.");
    expect(await fs.readFile(path.join(cwd, "notes/hello.txt"), "utf8")).toBe("hello from the phone\n");

    // Two calls: the tool round and the answer. Usage covers both.
    expect(requests).toHaveLength(2);
    expect(result.usage?.outputTokens).toBe(250);
    const tools = requests[0]!.tools as Array<{ name: string; eager_input_streaming?: boolean }>;
    expect(tools.map((tool) => tool.name)).toEqual(["Read", "Write", "Edit", "Bash", "Grep", "Glob", "Automa"]);
    // A custom base URL might be a gateway, so large inputs are not streamed eagerly there.
    expect(tools.some((tool) => tool.eager_input_streaming)).toBe(false);

    const second = requests[1]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const results = second.at(-1)!.content;
    expect(results.map((block) => block.type)).toEqual(["tool_result", "tool_result"]);
    expect(String(results[1]!.content)).toContain("hello from the phone");
    expect(String(results[1]!.content)).toContain("Exit code 0");
    // The assistant's tool round is replayed as it came back.
    expect(JSON.stringify(second.at(-2))).toContain("toolu_write");

    const events = logs.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { type: string; name?: string });
    expect(events.filter((event) => event.type === "acpx.tool_call").map((event) => event.name)).toEqual(["Write", "Bash"]);
    expect(events.filter((event) => event.type === "acpx.tool_result")).toHaveLength(2);
    expect(String(requests[0]!.system ? JSON.stringify(requests[0]!.system) : "")).toContain("Termux");
  });

  it("answers in text only when tools are turned off", async () => {
    requests.length = 0;
    const { ctx } = await context({ tools: "none" });
    const result = await executeClaudeDirectApi(ctx, "configured");
    expect(result.exitCode).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.tools).toBeUndefined();
    expect(JSON.stringify(requests[0]!.system)).toContain("text only");
  });
});

describe("direct API tools", () => {
  async function runtime() {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "direct-tool-"));
    const { ctx } = await context({ cwd });
    return { cwd, rt: directToolRuntime(ctx) };
  }

  it("edits only a unique match unless asked to replace all", async () => {
    const { cwd, rt } = await runtime();
    await fs.writeFile(path.join(cwd, "a.txt"), "one two one\n");
    const twice = await runDirectTool(rt, "Edit", { file_path: "a.txt", old_string: "one", new_string: "1" });
    expect(twice.isError).toBe(true);
    expect(twice.content).toContain("2 times");
    const all = await runDirectTool(rt, "Edit", { file_path: "a.txt", old_string: "one", new_string: "1", replace_all: true });
    expect(all.isError).toBe(false);
    expect(await fs.readFile(path.join(cwd, "a.txt"), "utf8")).toBe("1 two 1\n");
    const missing = await runDirectTool(rt, "Edit", { file_path: "a.txt", old_string: "zzz", new_string: "y" });
    expect(missing.isError).toBe(true);
  });

  it("reads a window of a large file without loading all of it, counting the lines after it", async () => {
    const { cwd, rt } = await runtime();
    await fs.writeFile(path.join(cwd, "big.log"), Array.from({ length: 10_000 }, (_, index) => `line ${index + 1}`).join("\n"));
    const read = await runDirectTool(rt, "Read", { file_path: "big.log", offset: 5, limit: 3 });
    expect(read.content).toBe("     5\tline 5\n     6\tline 6\n     7\tline 7\n\n(9993 more lines; read on with offset 8.)");
    // Lines are as split on newlines: a last newline leaves an empty last line, as before.
    await fs.writeFile(path.join(cwd, "short.txt"), "a\nb\n");
    expect((await runDirectTool(rt, "Read", { file_path: "short.txt" })).content).toBe("     1\ta\n     2\tb\n     3\t");
    // A very long line is cut while it is read.
    await fs.writeFile(path.join(cwd, "wide.min.js"), `${"x".repeat(50_000)}\nend`);
    const wide = await runDirectTool(rt, "Read", { file_path: "wide.min.js" });
    expect(wide.content).toBe(`     1\t${"x".repeat(2_000)}…\n     2\tend`);
  });

  it("refuses to read or edit what is not a regular file, a binary file, or a file too large to edit", async () => {
    const { cwd, rt } = await runtime();
    // /dev/zero never ends: reading it whole filled the server's memory.
    const device = await runDirectTool(rt, "Read", { file_path: "/dev/zero" });
    expect(device).toMatchObject({ isError: true });
    expect(device.content).toContain("not a regular file");
    await fs.writeFile(path.join(cwd, "photo.bin"), Buffer.from([1, 0, 2, 0, 3]));
    expect((await runDirectTool(rt, "Read", { file_path: "photo.bin" })).content).toContain("is a binary file (5 bytes)");
    const binaryEdit = await runDirectTool(rt, "Edit", { file_path: "photo.bin", old_string: "a", new_string: "b" });
    expect(binaryEdit).toMatchObject({ isError: true });
    expect(binaryEdit.content).toContain("binary file");
    await fs.writeFile(path.join(cwd, "huge.txt"), "x".repeat(17 * 1024 * 1024));
    const hugeEdit = await runDirectTool(rt, "Edit", { file_path: "huge.txt", old_string: "x", new_string: "y" });
    expect(hugeEdit).toMatchObject({ isError: true });
    expect(hugeEdit.content).toContain("too large to edit here");
  });

  it("runs commands in bash, whatever the person's own shell is", async () => {
    const withBash = path.dirname(shellPath({ PATH: process.env.PATH ?? "" }));
    expect(shellPath({ PATH: process.env.PATH ?? "", SHELL: "/usr/bin/fish" })).toBe(path.join(withBash, "bash"));
    expect(shellPath({ PATH: "/nowhere", SHELL: "/usr/bin/fish" })).toBe("/bin/sh");
    const { rt } = await runtime();
    rt.env.SHELL = "/usr/bin/fish";
    const ran = await runDirectTool(rt, "Bash", { command: "[[ 1 == 1 ]] && echo bash-syntax-works" });
    expect(ran.content).toContain("bash-syntax-works");
  });

  it("reads numbered lines with an offset and searches files", async () => {
    const { cwd, rt } = await runtime();
    await fs.mkdir(path.join(cwd, "src"), { recursive: true });
    await fs.writeFile(path.join(cwd, "src/app.ts"), "const a = 1;\nexport function greet() {}\n");
    await fs.mkdir(path.join(cwd, "node_modules/x"), { recursive: true });
    await fs.writeFile(path.join(cwd, "node_modules/x/index.ts"), "export function greet() {}\n");
    const read = await runDirectTool(rt, "Read", { file_path: "src/app.ts", offset: 2, limit: 1 });
    expect(read.content).toContain("     2\texport function greet() {}");
    expect(read.content).not.toContain("const a");
    const grep = await runDirectTool(rt, "Grep", { pattern: "function greet" });
    expect(grep.content).toBe("src/app.ts:2: export function greet() {}");
    const glob = await runDirectTool(rt, "Glob", { pattern: "**/*.ts" });
    expect(glob.content).toBe("src/app.ts");
  });

  it("keeps the server's app key and database password out of commands", async () => {
    const saved = { ...process.env };
    process.env.PAPERCLIP_LOCAL_TRUSTED_SECRET = "app-key-secret";
    process.env.DATABASE_URL = "postgres://u:db-password@127.0.0.1:5432/automa";
    process.env.BETTER_AUTH_SECRET = "auth-secret";
    try {
      const { ctx } = await context({ env: { ANTHROPIC_API_KEY: "sk-test", PROJECT_DATABASE_URL: "postgres://mine" } });
      const rt = directToolRuntime({ ...ctx, authToken: "run-token" } as AdapterExecutionContext);
      expect(rt.env.PAPERCLIP_LOCAL_TRUSTED_SECRET).toBeUndefined();
      expect(rt.env.DATABASE_URL).toBeUndefined();
      expect(rt.env.BETTER_AUTH_SECRET).toBeUndefined();
      expect(rt.env.PROJECT_DATABASE_URL).toBe("postgres://mine");
      expect(rt.env.PAPERCLIP_API_KEY).toBe("run-token");
      expect(rt.env.PAPERCLIP_RUN_ID).toBe("run-tools");
      const shown = await runDirectTool(rt, "Bash", { command: "env" });
      expect(shown.content).not.toMatch(/app-key-secret|db-password|auth-secret/);
    } finally {
      process.env = saved;
    }
  });

  // Agents on a phone are not confined, but a search of the home folder, or "read every file",
  // used to copy the app key and the database password into the reply.
  it("leaves Automa's own keys alone in the file tools", async () => {
    const { cwd, rt } = await runtime();
    const saved = { ...process.env };
    const automaHome = path.join(cwd, ".automa");
    const secretsDir = path.join(cwd, "instance", "secrets");
    await fs.mkdir(automaHome, { recursive: true });
    await fs.mkdir(secretsDir, { recursive: true });
    await fs.writeFile(path.join(automaHome, "app-secret"), "app-key-secret\n");
    await fs.writeFile(path.join(automaHome, "db-password"), "db-password-secret\n");
    await fs.writeFile(path.join(secretsDir, "master.key"), "master-key-secret\n");
    await fs.writeFile(path.join(cwd, "notes.txt"), "an ordinary secret-free note\n");
    await fs.symlink(path.join(automaHome, "app-secret"), path.join(cwd, "shortcut"));
    process.env.AUTOMA_HOME = automaHome;
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsDir, "master.key");
    try {
      for (const file_path of [".automa/app-secret", "shortcut", "instance/secrets/master.key", "/proc/self/environ"]) {
        const read = await runDirectTool(rt, "Read", { file_path });
        expect(read.isError).toBe(true);
        expect(read.content).toContain("one of Automa's own keys");
      }
      expect((await runDirectTool(rt, "Write", { file_path: ".automa/app-secret", content: "x" })).isError).toBe(true);
      expect((await runDirectTool(rt, "Edit", { file_path: ".automa/db-password", old_string: "db", new_string: "x" })).isError).toBe(true);
      expect(await fs.readFile(path.join(automaHome, "app-secret"), "utf8")).toBe("app-key-secret\n");
      const grep = await runDirectTool(rt, "Grep", { pattern: "secret" });
      expect(grep.content).toBe("notes.txt:1: an ordinary secret-free note");
      const glob = await runDirectTool(rt, "Glob", { pattern: "**/*" });
      expect(glob.content).not.toMatch(/app-secret|db-password|master\.key|shortcut/);
      expect(glob.content).toContain("notes.txt");
      // Everything else still reads as before.
      expect((await runDirectTool(rt, "Read", { file_path: "notes.txt" })).isError).toBe(false);
    } finally {
      process.env = saved;
    }
  });

  it("stops a command that runs too long and reports bad input", async () => {
    const { rt } = await runtime();
    const slow = await runDirectTool(rt, "Bash", { command: "sleep 5", timeout: 1 });
    expect(slow.isError).toBe(true);
    expect(slow.content).toContain("Stopped after 1 seconds");
    expect((await runDirectTool(rt, "Read", null)).content).toContain("INVALID_JSON");
    expect((await runDirectTool(rt, "Nope", {})).isError).toBe(true);
    expect((await runDirectTool(rt, "Automa", { method: "GET", path: "/etc/passwd" })).isError).toBe(true);
  });

  // A process left running in another session held the output open: the tool waited for it,
  // past its timeout and Stop.
  it("finishes when the command's shell exits, though a process it left behind holds the output", async () => {
    const { rt } = await runtime();
    let started = Date.now();
    const done = await runDirectTool(rt, "Bash", { command: "setsid sleep 30 & echo started", timeout: 20 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(done.content).toContain("Exit code 0");
    expect(done.content).toContain("started");

    const controller = new AbortController();
    const stoppable = { ...rt, signal: controller.signal };
    started = Date.now();
    setTimeout(() => controller.abort(), 500);
    const stopped = await runDirectTool(stoppable, "Bash", { command: "setsid sleep 30 & echo started; sleep 30", timeout: 60 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(stopped.content).toContain("Stopped.");
  }, 20_000);

  // The pattern ran on the server's own thread: one that backtracks without end froze the server.
  it("searches off the server's thread, so a runaway pattern is stopped and the server keeps going", async () => {
    const { cwd, rt } = await runtime();
    await fs.writeFile(path.join(cwd, "a.txt"), `${"a".repeat(40)}b\nplain line\n`);
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 50);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 600);
    const started = Date.now();
    const stopped = await runDirectTool({ ...rt, signal: controller.signal }, "Grep", { pattern: "^(a+)+$" });
    clearInterval(timer);
    const took = Date.now() - started;
    expect(stopped.content).toBe("Stopped.");
    expect(took).toBeLessThan(3_000);
    // The server's own timers kept running meanwhile.
    expect(ticks).toBeGreaterThanOrEqual(Math.floor(took / 50) - 3);
    // An ordinary search still works.
    expect((await runDirectTool(rt, "Grep", { pattern: "plain" })).content).toBe("a.txt:2: plain line");
  }, 20_000);

  it("matches globs and clips long output at both ends", () => {
    expect(globToRegExp("**/*.ts").test("a/b/c.ts")).toBe(true);
    expect(globToRegExp("**/*.ts").test("c.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
    const clipped = clipOutput(`${"a".repeat(100)}${"b".repeat(100)}`, 40);
    expect(clipped.startsWith("a".repeat(20))).toBe(true);
    expect(clipped.endsWith("b".repeat(20))).toBe(true);
  });

  it("keeps a single moving cache point on the newest message", () => {
    const messages = [
      { role: "user" as const, content: [{ type: "text" as const, text: "hi", cache_control: { type: "ephemeral" as const } }] },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "using a tool" }] },
      { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: "t", content: "ok" }] },
    ];
    markConversationCache(messages);
    expect(JSON.stringify(messages[0])).not.toContain("cache_control");
    expect(JSON.stringify(messages[2])).toContain("cache_control");
  });
});
