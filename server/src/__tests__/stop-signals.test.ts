import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createStopper, signalExitCodeFor } from "../stop-signals.js";

// The server stopped on the first signal with a `once` handler, so a second one (the automa
// launcher's own exit sends another TERM) took the default action and killed it mid-stop.
describe("createStopper", () => {
  function setup() {
    const target = new EventEmitter();
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const forceExit = vi.fn();
    const onRepeat = vi.fn();
    const stopper = createStopper({ run, forceExit, onRepeat, target: target as never });
    return { target, run, forceExit, onRepeat, stopper, finish: () => finish() };
  }

  it("runs one clean stop for every signal that comes while it is under way", () => {
    const { target, run, forceExit, onRepeat } = setup();
    target.emit("SIGTERM");
    target.emit("SIGTERM");
    target.emit("SIGINT");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("SIGTERM", true, 0);
    expect(onRepeat).toHaveBeenCalledTimes(2);
    expect(forceExit).not.toHaveBeenCalled();
    // A signal is never left to its default action: the handlers stay.
    expect(target.listenerCount("SIGTERM")).toBe(1);
  });

  it("stops at once on the third Ctrl-C", () => {
    const { target, forceExit } = setup();
    target.emit("SIGINT");
    target.emit("SIGINT");
    expect(forceExit).not.toHaveBeenCalled();
    target.emit("SIGINT");
    expect(forceExit).toHaveBeenCalledTimes(1);
  });

  it("joins a restart or an embedded stop to the same clean stop", async () => {
    const { target, run, stopper, finish } = setup();
    const restart = stopper.stop("SIGTERM", true, 75);
    target.emit("SIGTERM");
    expect(stopper.stop("SIGTERM", false)).toBe(restart);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("SIGTERM", true, 75);
    finish();
    await restart;
  });

  it("lets the signals go after a stop that does not end the process", async () => {
    const { target, stopper, finish } = setup();
    const stopped = stopper.stop("SIGTERM", false);
    finish();
    await stopped;
    expect(target.listenerCount("SIGTERM")).toBe(0);
    expect(target.listenerCount("SIGINT")).toBe(0);
  });
});

// A server the automa launcher keeps up ended with 0 when something outside Automa
// stopped it (kill, pkill node), and the launcher reads 0 as "Automa finished": it
// stayed off until started by hand.
describe("the exit code after a stop by a signal", () => {
  it("is the signal's own under the automa launcher, and 0 elsewhere", () => {
    for (const [supervised, term, interrupt] of [[true, 143, 130], [false, 0, 0]] as const) {
      const target = new EventEmitter();
      const run = vi.fn(() => new Promise<void>(() => undefined));
      createStopper({ run, forceExit: vi.fn(), signalExitCode: signalExitCodeFor(supervised), target: target as never });
      target.emit("SIGTERM");
      expect(run).toHaveBeenLastCalledWith("SIGTERM", true, term);
      const second = new EventEmitter();
      const runInterrupted = vi.fn(() => new Promise<void>(() => undefined));
      createStopper({ run: runInterrupted, forceExit: vi.fn(), signalExitCode: signalExitCodeFor(supervised), target: second as never });
      second.emit("SIGINT");
      expect(runInterrupted).toHaveBeenLastCalledWith("SIGINT", true, interrupt);
    }
  });

  it("leaves a restart the board asked for with its own code", () => {
    const target = new EventEmitter();
    const run = vi.fn(() => new Promise<void>(() => undefined));
    const stopper = createStopper({ run, forceExit: vi.fn(), signalExitCode: signalExitCodeFor(true), target: target as never });
    stopper.stop("SIGTERM", true, 75);
    target.emit("SIGTERM");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("SIGTERM", true, 75);
  });

  it("reaches a real process: a TERM ends it with 143 under the launcher, and 0 otherwise", async () => {
    const module = fileURLToPath(new URL("../stop-signals.ts", import.meta.url));
    const program = [
      `const { createStopper, signalExitCodeFor } = await import(${JSON.stringify(module)});`,
      `createStopper({ run: async (_signal, exit, code) => { if (exit) process.exit(code); }, forceExit: () => process.exit(130), signalExitCode: signalExitCodeFor(process.env.AUTOMA_LAUNCHER === "1") });`,
      `process.stdout.write("ready\\n");`,
      `setInterval(() => undefined, 1000);`,
    ].join("\n");
    const exitCode = (env: Record<string, string>) =>
      new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", program], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
        child.stdout.on("data", () => child.kill("SIGTERM"));
        child.on("exit", (code) => resolve(code));
      });
    expect(await exitCode({ AUTOMA_LAUNCHER: "1" })).toBe(143);
    expect(await exitCode({ AUTOMA_LAUNCHER: "" })).toBe(0);
  }, 20_000);

  it("is what the server uses", () => {
    const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(source).toContain("signalExitCode: signalExitCodeFor(startedByAutomaLauncher()),");
  });
});
