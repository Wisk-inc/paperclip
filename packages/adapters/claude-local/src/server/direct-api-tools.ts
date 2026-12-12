import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, createReadStream, promises as fs } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type Anthropic from "@anthropic-ai/sdk";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { asString, buildPaperclipEnv, parseObject, sanitizeInheritedPaperclipEnv } from "@paperclipai/adapter-utils/server-utils";

/**
 * Tools for the direct API engine, so an agent that answers through the
 * Anthropic API (on a phone, or set to `engine: "api"`) can work the way
 * Claude Code does: read and change files, run commands, search, and use the
 * Automa API. The names and inputs match Claude Code's tools, so the chat
 * shows them the same way it shows a desktop agent's.
 *
 * Commands run in the server's own shell. On a phone that is Termux, where
 * `termux-*` commands (Termux:API) reach the device and ~/storage/shared is
 * the phone's storage once `termux-setup-storage` has run. These agents have
 * the same reach as a Claude Code agent with permissions skipped (the
 * default for agents here), which is why file paths are not confined.
 */

const MAX_READ_LINES = 2_000;
const MAX_TOOL_OUTPUT_CHARS = 30_500;
const MAX_LINE_CHARS = 2_000;
/** How much of a file is looked at to tell text from binary. */
const BINARY_SNIFF_BYTES = 8_000;
/** Past the lines asked for, how much more of a file is read to count the rest. */
const MAX_READ_SCAN_BYTES = 64 * 1024 * 1024;
/** The largest file Edit loads to change. */
const MAX_EDIT_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_COMMAND_TIMEOUT_SEC = 120;
/** After a command's shell exits, how long output still on its way is waited for. */
const OUTPUT_DRAIN_MS = 300;
const MAX_COMMAND_TIMEOUT_SEC = 600;
const MAX_SEARCH_RESULTS = 200;
const MAX_GLOB_RESULTS = 300;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
/** Folders a search never walks into: generated, vendored, or version control. */
const SKIPPED_DIRS = new Set(["dist", "__pycache__", "node_modules", ".next", "coverage", ".venv", "build", ".turbo", ".cache", ".git"]);

export const DIRECT_TOOL_NAMES = ["Read", "Write", "Edit", "Bash", "Grep", "Glob", "Automa"] as const;
export type DirectToolName = (typeof DIRECT_TOOL_NAMES)[number];

/** True when `config.tools` turns tools off ("none", "off", false). */
export function directApiToolsDisabled(config: Record<string, unknown>): boolean {
  const value = config.directApiTools ?? config.tools;
  if (value === false) return true;
  return typeof value === "string" && ["none", "off", "false", "text"].includes(value.trim().toLowerCase());
}

/**
 * The tools a run may use under the agent's permission mode, read as the ACP
 * lane reads it (`permissionMode`, or `acpPermissionMode`): "approve-reads"
 * leaves the reading tools, "deny-all" none, anything else every tool. The
 * direct engine offered every tool whatever the mode, so an agent set to only
 * read could still write files and run commands.
 */
export function directApiAllowedToolNames(config: Record<string, unknown>): DirectToolName[] {
  const raw = [config.permissionMode, config.acpPermissionMode].find((value) => typeof value === "string" && value.trim());
  const mode = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (mode === "deny-all") return [];
  if (mode === "approve-reads") return ["Read", "Grep", "Glob"];
  return [...DIRECT_TOOL_NAMES];
}

/**
 * The tool definitions sent with each request. Large inputs (a whole file)
 * stream as they are written when `eagerInput` is on; that is only safe
 * against Anthropic's own API, so a custom base URL leaves it off.
 */
export function directApiToolDefinitions(options: { eagerInput: boolean; allowed?: readonly DirectToolName[] }): Anthropic.Tool[] {
  const allowed = new Set<string>(options.allowed ?? DIRECT_TOOL_NAMES);
  return allDirectApiToolDefinitions(options.eagerInput).filter((tool) => allowed.has(tool.name));
}

function allDirectApiToolDefinitions(eagerInput: boolean): Anthropic.Tool[] {
  const eager = eagerInput ? { eager_input_streaming: true as const } : {};
  return [
    {
      name: "Read",
      description:
        "Read a text file. Returns numbered lines. Use offset and limit (in lines) for long files. Relative paths are inside the working folder.",
      input_schema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path of the file to read" },
          offset: { type: "integer", description: "First line to read, starting at 1" },
          limit: { type: "integer", description: `How many lines to read (at most ${MAX_READ_LINES})` },
        },
        required: ["file_path"],
      },
    },
    {
      name: "Write",
      description: "Create a file or replace its whole contents. Folders are created as needed. Read a file before replacing it.",
      ...eager,
      input_schema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path of the file to write" },
          content: { type: "string", description: "The complete new contents" },
        },
        required: ["file_path", "content"],
      },
    },
    {
      name: "Edit",
      description:
        "Replace exact text in a file. old_string must appear exactly once unless replace_all is true; include enough surrounding lines to make it unique.",
      ...eager,
      input_schema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path of the file to change" },
          old_string: { type: "string", description: "Exact text to replace" },
          new_string: { type: "string", description: "Text to put in its place" },
          replace_all: { type: "boolean", description: "Replace every occurrence" },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
    {
      name: "Bash",
      description:
        `Run a shell command in the working folder and get its output and exit code. Times out after ${DEFAULT_COMMAND_TIMEOUT_SEC} seconds unless timeout is set (at most ${MAX_COMMAND_TIMEOUT_SEC}). Nothing runs in the background after it returns.`,
      input_schema: {
        type: "object",
        properties: {
          command: { type: "string", description: "The command to run" },
          description: { type: "string", description: "A few words on what it does, shown to the person" },
          timeout: { type: "integer", description: "Seconds before the command is stopped" },
        },
        required: ["command"],
      },
    },
    {
      name: "Grep",
      description: "Search file contents with a regular expression. Returns path:line: text for each match.",
      input_schema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "JavaScript regular expression" },
          path: { type: "string", description: "File or folder to search (default: the working folder)" },
          glob: { type: "string", description: "Only files whose path matches this glob, e.g. **/*.ts" },
          case_insensitive: { type: "boolean" },
        },
        required: ["pattern"],
      },
    },
    {
      name: "Glob",
      description: "List files whose path matches a glob pattern such as **/*.md or src/*.ts, newest first.",
      input_schema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern" },
          path: { type: "string", description: "Folder to search (default: the working folder)" },
        },
        required: ["pattern"],
      },
    },
    {
      name: "Automa",
      description:
        "Call the Automa API as this agent (tasks, comments, agents, projects). path starts with /api/, for example GET /api/agents/me or POST /api/companies/{companyId}/issues.",
      input_schema: {
        type: "object",
        properties: {
          method: { type: "string", enum: ["GET", "POST", "PATCH", "PUT", "DELETE"] },
          path: { type: "string", description: "Path starting with /api/" },
          body: { type: "object", description: "JSON body for POST, PATCH and PUT" },
        },
        required: ["method", "path"],
      },
    },
  ];
}

const SERVER_ONLY_ENV_KEYS = new Set(["DATABASE_URL", "BETTER_AUTH_SECRET"]);

export interface DirectToolRuntime {
  cwd: string;
  env: Record<string, string>;
  apiUrl: string;
  authToken: string | null;
  signal?: AbortSignal;
  /** The tools this run may use (its permission mode); every tool when absent. */
  allowed?: ReadonlySet<string>;
}

/** The working folder and environment a tool runs with, as a Claude Code run would get them. */
export function directToolRuntime(ctx: AdapterExecutionContext): DirectToolRuntime {
  const workspace = parseObject(ctx.context.paperclipWorkspace);
  const workspaceCwd = asString(workspace.cwd, "");
  const configuredCwd = asString(ctx.config.cwd, "");
  const useConfigured = asString(workspace.source, "") === "agent_home" && configuredCwd.length > 0;
  const cwd = (useConfigured ? "" : workspaceCwd) || configuredCwd || process.cwd();
  const paperclipEnv = buildPaperclipEnv(ctx.agent);
  const env: Record<string, string> = {};
  // Like a Claude Code run, commands never inherit the server's own app key,
  // database password or sign-in secret.
  for (const [key, value] of Object.entries(sanitizeInheritedPaperclipEnv(process.env))) {
    if (typeof value === "string" && !SERVER_ONLY_ENV_KEYS.has(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(parseObject(ctx.config.env))) {
    // The run token is the only PAPERCLIP_API_KEY, and the runtime's own
    // PAPERCLIP_* values win, as for a Claude Code run.
    if (typeof value === "string" && !key.startsWith("PAPERCLIP_")) env[key] = value;
  }
  Object.assign(env, paperclipEnv, { PAPERCLIP_RUN_ID: ctx.runId });
  if (ctx.authToken) env.PAPERCLIP_API_KEY = ctx.authToken;
  return { cwd, env, apiUrl: paperclipEnv.PAPERCLIP_API_URL ?? "", authToken: ctx.authToken ?? null, signal: ctx.signal };
}

export interface DirectToolOutcome {
  content: string;
  isError: boolean;
}

function fail(message: string): DirectToolOutcome {
  return { content: message, isError: true };
}

/** Long output keeps its beginning and end, which is where errors and results usually are. */
export function clipOutput(text: string, max = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n\n… ${text.length - max} characters left out …\n\n${text.slice(-half)}`;
}

function resolvePath(runtime: DirectToolRuntime, raw: string): string {
  const expanded = raw.startsWith("~/") ? path.join(runtime.env.HOME ?? process.env.HOME ?? "", raw.slice(2)) : raw;
  return path.resolve(runtime.cwd, expanded);
}

/**
 * Automa's own keys on this device: the folder with the app key (which makes a
 * request the board) and the database password, the folder with the key that
 * unlocks saved secrets, and any process's environment. Agents here are not
 * confined (see the top of this file), so a command can still reach them; the
 * file tools leave them alone, so a search of the home folder, or "read every
 * file", never copies them into a reply.
 */
function automaPrivateDirs(runtime: DirectToolRuntime): string[] {
  const home = runtime.env.HOME ?? process.env.HOME ?? os.homedir();
  const dirs = [process.env.AUTOMA_HOME?.trim() || path.join(home, ".automa")];
  const masterKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE?.trim();
  if (masterKey) dirs.push(path.dirname(path.resolve(masterKey)));
  return dirs.map((dir) => path.resolve(dir));
}

const PROC_ENVIRON = /^\/proc\/.+\/environ$/;

/** True for a path among Automa's own keys, also when reached through a link. */
export async function isAutomaPrivatePath(runtime: DirectToolRuntime, file: string): Promise<boolean> {
  const real = await fs.realpath(file).catch(() => file);
  const inside = (candidate: string, dir: string) => candidate === dir || candidate.startsWith(dir + path.sep);
  for (const dir of automaPrivateDirs(runtime)) {
    const realDir = await fs.realpath(dir).catch(() => dir);
    if (inside(file, dir) || inside(real, dir) || inside(real, realDir)) return true;
  }
  return PROC_ENVIRON.test(file) || PROC_ENVIRON.test(real);
}

const PRIVATE_PATH_REFUSAL = "That is one of Automa's own keys on this device (its app key, database password or secrets key), so the file tools leave it alone.";

function str(input: Record<string, unknown>, key: string): string | null {
  return typeof input[key] === "string" ? (input[key] as string) : null;
}

function int(input: Record<string, unknown>, key: string): number | null {
  const value = input[key];
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : null;
}

function looksBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8_000).includes(0);
}

/**
 * The first bytes of a file, to tell text from binary, and whether it is a
 * regular file at all: a device or pipe (/dev/zero, a FIFO) never ends.
 */
async function sniffFile(file: string): Promise<{ size: number; head: Buffer } | { refusal: string }> {
  const stat = await fs.stat(file);
  if (stat.isDirectory()) return { refusal: `${file} is a folder. Use Glob or Bash (ls) to list it.` };
  if (!stat.isFile()) return { refusal: `${file} is not a regular file (a device, pipe or socket), so it can't be read here. Use Bash for it.` };
  const handle = await fs.open(file, "r");
  try {
    const head = Buffer.alloc(Math.min(BINARY_SNIFF_BYTES, stat.size));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return { size: stat.size, head: head.subarray(0, bytesRead) };
  } finally {
    await handle.close();
  }
}

/**
 * Lines `offset` to `offset + limit - 1` of a file (1-based, as split on
 * "\n"), read as a stream: the whole file used to be loaded first, so a
 * large log or database filled the server's memory. Lines are cut at
 * MAX_LINE_CHARS while read. The lines after the window are counted, up to
 * MAX_READ_SCAN_BYTES of them; `more` is null when counting stopped there.
 */
async function readLineWindow(file: string, offset: number, limit: number): Promise<{ lines: string[]; more: number | null }> {
  const lines: string[] = [];
  let lineNo = 1;
  let current = "";
  let cut = false;
  let after = 0;
  let scannedAfter = 0;
  const keeping = () => lineNo >= offset && lines.length < limit;
  const endLine = () => {
    if (lineNo >= offset) {
      if (lines.length < limit) lines.push(cut ? `${current}…` : current);
      else after += 1;
    }
    lineNo += 1;
    current = "";
    cut = false;
  };
  const add = (piece: string) => {
    if (!keeping() || cut) return;
    current += piece;
    if (current.length > MAX_LINE_CHARS) {
      current = current.slice(0, MAX_LINE_CHARS);
      cut = true;
    }
  };
  const decoder = new StringDecoder("utf8");
  const stream = createReadStream(file);
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      if (lines.length >= limit) {
        scannedAfter += chunk.length;
        if (scannedAfter > MAX_READ_SCAN_BYTES) return { lines, more: null };
      }
      const text = decoder.write(chunk);
      let start = 0;
      for (;;) {
        const newline = text.indexOf("\n", start);
        add(newline === -1 ? text.slice(start) : text.slice(start, newline));
        if (newline === -1) break;
        endLine();
        start = newline + 1;
      }
    }
    add(decoder.end());
    endLine();
  } finally {
    stream.destroy();
  }
  return { lines, more: after };
}

async function readTool(runtime: DirectToolRuntime, input: Record<string, unknown>): Promise<DirectToolOutcome> {
  const raw = str(input, "file_path");
  if (!raw) return fail("file_path is required.");
  const file = resolvePath(runtime, raw);
  if (await isAutomaPrivatePath(runtime, file)) return fail(PRIVATE_PATH_REFUSAL);
  const offset = Math.max(1, int(input, "offset") ?? 1);
  const limit = Math.min(MAX_READ_LINES, Math.max(1, int(input, "limit") ?? MAX_READ_LINES));
  let window: { lines: string[]; more: number | null };
  try {
    const sniffed = await sniffFile(file);
    if ("refusal" in sniffed) return fail(sniffed.refusal);
    if (looksBinary(sniffed.head)) return { content: `${file} is a binary file (${sniffed.size} bytes).`, isError: false };
    window = await readLineWindow(file, offset, limit);
  } catch (error) {
    return fail(`Could not read ${file}: ${(error as Error).message}`);
  }
  const numbered = window.lines.map((line, index) => `${String(offset + index).padStart(6)}\t${line}`).join("\n");
  const next = offset + window.lines.length;
  const note = window.more === null
    ? `\n\n(More lines; read on with offset ${next}.)`
    : window.more > 0
      ? `\n\n(${window.more} more lines; read on with offset ${next}.)`
      : "";
  return { content: clipOutput(`${numbered}${note}`), isError: false };
}

async function writeTool(runtime: DirectToolRuntime, input: Record<string, unknown>): Promise<DirectToolOutcome> {
  const raw = str(input, "file_path");
  const content = str(input, "content");
  if (!raw || content === null) return fail("file_path and content are required.");
  const file = resolvePath(runtime, raw);
  if (await isAutomaPrivatePath(runtime, file)) return fail(PRIVATE_PATH_REFUSAL);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, "utf8");
  } catch (error) {
    return fail(`Could not write ${file}: ${(error as Error).message}`);
  }
  return { content: `Wrote ${content.split("\n").length} lines to ${file}.`, isError: false };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

async function editTool(runtime: DirectToolRuntime, input: Record<string, unknown>): Promise<DirectToolOutcome> {
  const raw = str(input, "file_path");
  const oldString = str(input, "old_string");
  const newString = str(input, "new_string");
  if (!raw || oldString === null || newString === null) return fail("file_path, old_string and new_string are required.");
  if (!oldString) return fail("old_string is empty. Use Write to create a file.");
  if (oldString === newString) return fail("old_string and new_string are the same.");
  const file = resolvePath(runtime, raw);
  if (await isAutomaPrivatePath(runtime, file)) return fail(PRIVATE_PATH_REFUSAL);
  let text: string;
  try {
    // Checked before reading: the whole file is held to edit it.
    const sniffed = await sniffFile(file);
    if ("refusal" in sniffed) return fail(sniffed.refusal);
    if (looksBinary(sniffed.head)) return fail(`${file} is a binary file; Edit changes text files. Use Bash for it.`);
    if (sniffed.size > MAX_EDIT_FILE_BYTES) {
      return fail(`${file} is ${Math.round(sniffed.size / (1024 * 1024))} MB, too large to edit here (at most ${MAX_EDIT_FILE_BYTES / (1024 * 1024)} MB). Use Bash (sed) for it.`);
    }
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    return fail(`Could not read ${file}: ${(error as Error).message}`);
  }
  const count = countOccurrences(text, oldString);
  if (count === 0) return fail(`old_string was not found in ${file}. Read the file and copy the text exactly.`);
  const replaceAll = input.replace_all === true;
  if (count > 1 && !replaceAll) {
    return fail(`old_string appears ${count} times in ${file}. Add surrounding lines to make it unique, or set replace_all.`);
  }
  const next = replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, () => newString);
  try {
    await fs.writeFile(file, next, "utf8");
  } catch (error) {
    return fail(`Could not write ${file}: ${(error as Error).message}`);
  }
  return { content: `Edited ${file} (${replaceAll ? count : 1} replacement${replaceAll && count > 1 ? "s" : ""}).`, isError: false };
}

/**
 * The shell commands run in: bash (Termux's on a phone), else /bin/sh. The
 * tool is Bash and models write bash; the person's own shell ran them before,
 * and fish or tcsh read them wrongly.
 */
export function shellPath(env: Record<string, string>): string {
  if (process.platform === "android" && env.PREFIX) return path.join(env.PREFIX, "bin", "bash");
  for (const dir of (env.PATH ?? process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "bash");
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return "/bin/sh";
}

async function bashTool(runtime: DirectToolRuntime, input: Record<string, unknown>): Promise<DirectToolOutcome> {
  const command = str(input, "command");
  if (!command?.trim()) return fail("command is required.");
  const timeoutSec = Math.min(MAX_COMMAND_TIMEOUT_SEC, Math.max(1, int(input, "timeout") ?? DEFAULT_COMMAND_TIMEOUT_SEC));
  await fs.mkdir(runtime.cwd, { recursive: true }).catch(() => undefined);
  return await new Promise<DirectToolOutcome>((resolve) => {
    let output = "";
    let settled = false;
    let timedOut = false;
    const child = spawn(shellPath(runtime.env), ["-c", command], {
      cwd: runtime.cwd,
      env: runtime.env,
      // Its own process group, so Stop and timeouts end everything it started.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const append = (chunk: Buffer) => {
      // Only the tail is kept once it gets long; clipOutput trims the rest.
      output += chunk.toString("utf8");
      if (output.length > MAX_TOOL_OUTPUT_CHARS * 4) output = output.slice(-MAX_TOOL_OUTPUT_CHARS * 2);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const kill = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutSec * 1_000);
    const onAbort = () => kill();
    runtime.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (outcome: DirectToolOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      runtime.signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    child.on("error", (error) => finish(fail(`Could not run the command: ${error.message}`)));
    const report = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(drainTimer);
      const body = clipOutput(output.trimEnd()) || "(no output)";
      if (timedOut) return finish(fail(`Stopped after ${timeoutSec} seconds.\n${body}`));
      if (runtime.signal?.aborted) return finish(fail(`Stopped.\n${body}`));
      finish({ content: `Exit code ${code ?? signal ?? "unknown"}\n${body}`, isError: code !== 0 });
    };
    // The command is done when its shell exits. A process it left running in
    // another session (setsid, a daemon) can hold the output open long after,
    // and waiting for the output to close let the command outlive its timeout
    // and Stop. Output still on its way gets a moment, then the pipes close.
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    child.on("exit", (code, signal) => {
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        report(code, signal);
      }, OUTPUT_DRAIN_MS);
    });
    child.on("close", (code, signal) => report(code, signal));
  });
}

/** A glob as a regular expression over forward-slash paths: **, * and ?. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        index += 1;
        if (glob[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

async function* walk(root: string, signal?: AbortSignal): AsyncGenerator<string> {
  const stack = [root];
  while (stack.length > 0) {
    if (signal?.aborted) return;
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) stack.push(full);
      } else if (entry.isFile()) {
        yield full;
      }
    }
  }
}

function relativeSlashPath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

/**
 * Matches the model's pattern against lines, off the server's own thread.
 * Run on it, a pattern that backtracks without end (^(a+)+$ on a long line)
 * froze the whole server, and Stop could not interrupt it: the worker is
 * ended instead when the search runs out of time or is stopped.
 */
const GREP_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const regex = new RegExp(workerData.pattern, workerData.flags);
parentPort.on("message", (lines) => {
  const found = [];
  for (let index = 0; index < lines.length; index += 1) if (regex.test(lines[index])) found.push(index);
  parentPort.postMessage(found);
});
`;
/** The longest a whole search may take. */
const GREP_TIME_LIMIT_MS = 10_000;
/** Lines are searched up to this many characters (a minified file is one long line). */
const MAX_SEARCH_LINE_CHARS = 10_000;

class GrepStopped extends Error {}

function grepMatcher(pattern: string, flags: string, deadline: number, signal?: AbortSignal) {
  const worker = new Worker(GREP_WORKER_SOURCE, { eval: true, workerData: { pattern, flags } });
  worker.unref();
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    void worker.terminate();
  };
  return {
    end,
    /** The indexes of the lines that match, or GrepStopped when time runs out or Stop is pressed. */
    match(lines: string[]): Promise<number[]> {
      return new Promise<number[]>((resolve, reject) => {
        const stop = (reason: string) => {
          cleanup();
          end();
          reject(new GrepStopped(reason));
        };
        const timer = setTimeout(() => stop("time"), Math.max(0, deadline - Date.now()));
        const onAbort = () => stop("stopped");
        const onMessage = (found: number[]) => {
          cleanup();
          resolve(found);
        };
        const onError = (error: Error) => {
          cleanup();
          end();
          reject(error);
        };
        function cleanup() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          worker.off("message", onMessage);
          worker.off("error", onError);
        }
        if (signal?.aborted) return stop("stopped");
        signal?.addEventListener("abort", onAbort, { once: true });
        worker.once("message", onMessage);
        worker.once("error", onError);
        worker.postMessage(lines);
      });
    },
  };
}

async function grepTool(runtime: DirectToolRuntime, input: Record<string, unknown>): Promise<DirectToolOutcome> {
  const pattern = str(input, "pattern");
  if (!pattern) return fail("pattern is required.");
  const flags = input.case_insensitive === true ? "i" : "";
  try {
    new RegExp(pattern, flags);
  } catch (error) {
    return fail(`That is not a valid regular expression: ${(error as Error).message}`);
  }
  const target = resolvePath(runtime, str(input, "path") ?? ".");
  const glob = str(input, "glob");
  const globRegex = glob ? globToRegExp(glob) : null;
  const matches: string[] = [];
  let files: AsyncIterable<string> | string[];
  try {
    files = (await fs.stat(target)).isFile() ? [target] : walk(target, runtime.signal);
  } catch (error) {
    return fail(`Could not search ${target}: ${(error as Error).message}`);
  }
  const matcher = grepMatcher(pattern, flags, Date.now() + GREP_TIME_LIMIT_MS, runtime.signal);
  try {
    outer: for await (const file of files) {
      const relative = relativeSlashPath(runtime.cwd, file);
      if (globRegex && !globRegex.test(relative) && !globRegex.test(path.basename(file))) continue;
      if (await isAutomaPrivatePath(runtime, file)) continue;
      let bytes: Buffer;
      try {
        const stat = await fs.stat(file);
        if (stat.size > MAX_SEARCH_FILE_BYTES) continue;
        bytes = await fs.readFile(file);
      } catch {
        continue;
      }
      if (looksBinary(bytes)) continue;
      const lines = bytes.toString("utf8").split("\n").map((line) => line.slice(0, MAX_SEARCH_LINE_CHARS));
      for (const index of await matcher.match(lines)) {
        matches.push(`${relative}:${index + 1}: ${lines[index]!.slice(0, 300)}`);
        if (matches.length >= MAX_SEARCH_RESULTS) break outer;
      }
    }
  } catch (error) {
    if (!(error instanceof GrepStopped)) return fail(`Could not search: ${(error as Error).message}`);
    if (error.message === "stopped") return fail("Stopped.");
    return fail(
      `The search took over ${GREP_TIME_LIMIT_MS / 1000} seconds and was stopped. A pattern with nested repeats (like (a+)+) can take forever on some lines: simplify it, or search a smaller folder.${matches.length ? `\nFound before it stopped:\n${matches.join("\n")}` : ""}`,
    );
  } finally {
    matcher.end();
  }
  if (matches.length === 0) return { content: "No matches.", isError: false };
  const more = matches.length >= MAX_SEARCH_RESULTS ? `\n(Stopped at ${MAX_SEARCH_RESULTS} matches; narrow the search.)` : "";
  return { content: clipOutput(matches.join("\n") + more), isError: false };
}

async function globTool(runtime: DirectToolRuntime, input: Record<string, unknown>): Promise<DirectToolOutcome> {
  const pattern = str(input, "pattern");
  if (!pattern) return fail("pattern is required.");
  const root = resolvePath(runtime, str(input, "path") ?? ".");
  const regex = globToRegExp(pattern);
  const found: Array<{ file: string; mtime: number }> = [];
  for await (const file of walk(root, runtime.signal)) {
    const relative = relativeSlashPath(root, file);
    if (!regex.test(relative)) continue;
    if (await isAutomaPrivatePath(runtime, file)) continue;
    const mtime = await fs.stat(file).then((stat) => stat.mtimeMs, () => 0);
    found.push({ file: relative, mtime });
    if (found.length >= MAX_GLOB_RESULTS * 4) break;
  }
  if (found.length === 0) return { content: "No files match.", isError: false };
  found.sort((a, b) => b.mtime - a.mtime);
  const shown = found.slice(0, MAX_GLOB_RESULTS).map((item) => item.file);
  const more = found.length > MAX_GLOB_RESULTS ? `\n(${found.length - MAX_GLOB_RESULTS} more; narrow the pattern.)` : "";
  return { content: shown.join("\n") + more, isError: false };
}

async function automaTool(runtime: DirectToolRuntime, input: Record<string, unknown>): Promise<DirectToolOutcome> {
  const method = (str(input, "method") ?? "GET").toUpperCase();
  const apiPath = str(input, "path");
  if (!apiPath || !apiPath.startsWith("/api/")) return fail("path must start with /api/.");
  if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) return fail(`Unsupported method ${method}.`);
  if (!runtime.authToken || !runtime.apiUrl) return fail("This run has no Automa API access.");
  const body = input.body && typeof input.body === "object" ? JSON.stringify(input.body) : undefined;
  try {
    const response = await fetch(`${runtime.apiUrl}${apiPath}`, {
      method,
      headers: {
        authorization: `Bearer ${runtime.authToken}`,
        ...(body ? { "content-type": "application/json" } : {}),
        "x-paperclip-run-id": runtime.env.PAPERCLIP_RUN_ID ?? "",
      },
      body: method === "GET" || method === "DELETE" ? undefined : body,
      signal: runtime.signal,
    });
    const text = await response.text();
    return { content: clipOutput(`HTTP ${response.status}\n${text}`), isError: !response.ok };
  } catch (error) {
    return fail(`The Automa API could not be reached: ${(error as Error).message}`);
  }
}

/** Runs one tool call. Unknown tools and bad input come back as errors the model can read. */
export async function runDirectTool(
  runtime: DirectToolRuntime,
  name: string,
  input: unknown,
): Promise<DirectToolOutcome> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    // A tool input the model cut off or garbled is handed back so it can try again.
    return fail(JSON.stringify({ INVALID_JSON: JSON.stringify(input ?? null) }));
  }
  const record = input as Record<string, unknown>;
  // Only tools the run was offered: the permission mode is enforced here too, not just in the list sent.
  if (runtime.allowed && !runtime.allowed.has(name)) {
    return fail(`${name} is not allowed for this agent: its permission mode lets it use ${[...runtime.allowed].join(", ") || "no tools"}.`);
  }
  switch (name) {
    case "Read": return readTool(runtime, record);
    case "Write": return writeTool(runtime, record);
    case "Edit": return editTool(runtime, record);
    case "Bash": return bashTool(runtime, record);
    case "Grep": return grepTool(runtime, record);
    case "Glob": return globTool(runtime, record);
    case "Automa": return automaTool(runtime, record);
    default: return fail(`There is no tool named ${name}.`);
  }
}

/** A tool call as the chat shows it: big inputs (a whole file) are cut to a preview. */
export function toolInputForLog(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    out[key] = typeof value === "string" && value.length > 2_000 ? `${value.slice(0, 2_000)}…` : value;
  }
  return out;
}
