import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const RELAY = fileURLToPath(new URL("../scripts/terminals/pty-relay.py", import.meta.url));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!);
  } catch {
    return process.platform !== "linux";
  }
}

async function waitUntil(check: () => boolean | Promise<boolean>, ms: number) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}

let dir: string;
const relays: ChildProcess[] = [];
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "pty-relay-"));
});
afterEach(async () => {
  for (const relay of relays.splice(0)) relay.kill("SIGKILL");
  await rm(dir, { recursive: true, force: true });
});

/** Starts the relay as Automa does: keystrokes on stdin, output on stdout, resizes on fd 3. */
function relay(...command: string[]) {
  const child = spawn("python3", [RELAY, "80", "24", "--", ...command], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  child.stdin!.on("error", () => undefined);
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  relays.push(child);
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, output: () => output, exited };
}

async function pidFrom(file: string) {
  let pid = 0;
  await waitUntil(async () => {
    pid = Number((await readFile(file, "utf8").catch(() => "")).trim());
    return pid > 0;
  }, 5_000);
  return pid;
}

describe("the terminal relay", () => {
  it("hands a long paste to the program whole, however little its terminal takes at once", async () => {
    // A program that reads raw bytes until it has them all, then says how many it got.
    const program = "import os, sys, tty\ntty.setraw(0)\nwant = int(sys.argv[1])\ngot = b''\nwhile len(got) < want:\n    got += os.read(0, 65536)\nsys.stdout.write('GOT %d %d\\r\\n' % (len(got), sum(got) % 65521))\nsys.stdout.flush()\n";
    const paste = Buffer.from(Array.from({ length: 100_000 }, (_, index) => 97 + (index % 26)));
    const checksum = paste.reduce((sum, byte) => sum + byte, 0) % 65521;
    const { child, output, exited } = relay("python3", "-c", program, String(paste.length));
    await sleep(300);
    child.stdin!.write(paste);
    expect(await waitUntil(() => output().includes("GOT"), 10_000)).toBe(true);
    expect(output()).toContain(`GOT ${paste.length} ${checksum}`);
    expect(await exited).toBe(0);
  }, 20_000);

  it("ends its program when Automa goes away (its end of stdin closes)", async () => {
    const pidFile = path.join(dir, "program.pid");
    const { child, exited } = relay("sh", "-c", `echo $$ > ${pidFile}; exec sleep 60`);
    const program = await pidFrom(pidFile);
    expect(isAlive(program)).toBe(true);
    child.stdin!.end();
    expect(await exited).toBe(129);
    expect(await waitUntil(() => !isAlive(program), 3_000)).toBe(true);
  }, 15_000);

  it("ends a program that ignores the hangup, and what it started, when told to stop", async () => {
    const pidFile = path.join(dir, "program.pid");
    const childFile = path.join(dir, "child.pid");
    const { child, exited } = relay("sh", "-c", `trap '' HUP; echo $$ > ${pidFile}; sleep 60 & echo $! > ${childFile}; wait`);
    const program = await pidFrom(pidFile);
    const started = await pidFrom(childFile);
    child.kill("SIGHUP");
    expect(await exited).toBe(129);
    expect(await waitUntil(() => !isAlive(program) && !isAlive(started), 3_000)).toBe(true);
  }, 15_000);

  it("passes every byte of output when it is started without a resize channel", async () => {
    // Without fd 3 the terminal itself used to land on fd 3, and the relay read
    // part of the program's output as resize messages and dropped it.
    const child = spawn("python3", [RELAY, "120", "24", "--", "python3", "-c", "for i in range(20000): print(i)"], { stdio: ["pipe", "pipe", "pipe"] });
    relays.push(child);
    let output = "";
    child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    const code = await new Promise<number | null>((resolve) => child.on("exit", (exitCode) => resolve(exitCode)));
    await new Promise<void>((resolve) => (child.stdout!.readableEnded ? resolve() : child.stdout!.on("end", () => resolve())));
    expect(code).toBe(0);
    const lines = output.replace(/\r/g, "").split("\n").filter(Boolean);
    expect(lines.length).toBe(20000);
    expect(lines.every((line, index) => line === String(index))).toBe(true);
  }, 30_000);

  it("keeps its resize channel to itself: the program does not get fd 3", async () => {
    const { exited, output } = relay("sh", "-c", "if [ -e /proc/self/fd/3 ]; then echo FD3-OPEN; else echo FD3-CLOSED; fi");
    expect(await exited).toBe(0);
    expect(output()).toContain("FD3-CLOSED");
  }, 10_000);

  it("still passes the program's own exit code when it ends by itself", async () => {
    const { exited, output } = relay("sh", "-c", "echo done; exit 7");
    expect(await exited).toBe(7);
    expect(output()).toContain("done");
  }, 10_000);
});
