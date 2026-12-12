import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createStopper } from "../stop-signals.js";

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
