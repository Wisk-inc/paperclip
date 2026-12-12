import { spawn } from "node:child_process";
import { mkdtemp, readlink, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

// The setup script itself downloads Debian: here it is a program that keeps running.
vi.mock("./linux-layer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./linux-layer.js")>()),
  setupScriptArgv: () => ["sleep", "30"],
}));

const { __resetTerminalSessions, startTerminalSession, TerminalSetupRunningError } = await import("./sessions.js");
const SCRIPT = fileURLToPath(new URL("../scripts/terminals/linux-setup.sh", import.meta.url));

afterEach(() => {
  __resetTerminalSessions();
});

function runScript(tmp: string, ...args: string[]) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn("bash", [SCRIPT, ...args], { env: { ...process.env, TMPDIR: tmp } });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => resolve({ code, output }));
  });
}

describe("setting up the Linux layer", () => {
  it("runs one setup or install at a time on the device, and opens the running one for its organization", () => {
    const first = startTerminalSession({ companyId: "c1", toolId: "claude", mode: "setup", cols: 80, rows: 24 });
    let refused: unknown;
    try {
      startTerminalSession({ companyId: "c1", toolId: "codex", mode: "install", cols: 80, rows: 24 });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(TerminalSetupRunningError);
    expect((refused as InstanceType<typeof TerminalSetupRunningError>).sessionId).toBe(first.id);
    expect((refused as Error).message).toContain("Set up Linux is still running");
    // Another organization is told to wait, without the session.
    expect(() => startTerminalSession({ companyId: "c2", toolId: "claude", mode: "setup", cols: 80, rows: 24 })).toThrow(/Another organization on this device/);
    // Anything else still opens.
    expect(startTerminalSession({ companyId: "c1", toolId: "shell", mode: "shell", cols: 80, rows: 24 }).status).toBe("running");
  });

  it("waits for a setup the script finds running, and takes over a lock its holder left behind", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "linux-setup-lock-"));
    const lock = path.join(tmp, "automa-linux-setup.lock");
    try {
      // Held by a process that is running (this one).
      await symlink(String(process.pid), lock);
      const busy = await runScript(tmp, "install", "shell");
      expect(busy.code).toBe(3);
      expect(busy.output).toContain(`Another Linux setup or install is running on this device (process ${process.pid})`);
      expect(await readlink(lock)).toBe(String(process.pid));
      // Left behind by a process that is gone.
      await rm(lock);
      await symlink("2147483646", lock);
      const done = await runScript(tmp, "install", "shell");
      expect(done.code).toBe(0);
      expect(done.output).toContain("The shell needs no install.");
      await expect(readlink(lock)).rejects.toThrow();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("takes the lock when the temporary folder does not exist yet", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "linux-setup-lock-"));
    try {
      const missing = path.join(tmp, "not-made-yet");
      const done = await runScript(missing, "install", "shell");
      expect(done.output).not.toContain("Could not take the setup lock");
      expect(done.code).toBe(0);
      expect(done.output).toContain("The shell needs no install.");
      await expect(readlink(path.join(missing, "automa-linux-setup.lock"))).rejects.toThrow();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
