import { afterEach, describe, expect, it } from "vitest";
import {
  __resetTerminalSessions,
  getTerminalSession,
  listTerminalSessions,
  startTerminalSession,
  stopAllTerminalSessions,
  writeToTerminal,
  resizeTerminal,
} from "./sessions.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  __resetTerminalSessions();
});

describe("terminal sessions", () => {
  it("all end when Automa stops", async () => {
    const one = startTerminalSession({ companyId: "c1", toolId: "shell", mode: "shell", cols: 80, rows: 24 });
    const two = startTerminalSession({ companyId: "c2", toolId: "shell", mode: "shell", cols: 80, rows: 24 });
    await sleep(300);
    const started = Date.now();
    await stopAllTerminalSessions();
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(listTerminalSessions("c1").find((session) => session.id === one.id)?.status).toBe("exited");
    expect(listTerminalSessions("c2").find((session) => session.id === two.id)?.status).toBe("exited");
  }, 15_000);

  it("keeps the server up when a keystroke or a resize reaches a relay that just ended", async () => {
    const fatal: Error[] = [];
    const onFatal = (error: Error) => void fatal.push(error);
    const existing = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", onFatal);
    try {
      const started = startTerminalSession({ companyId: "c3", toolId: "shell", mode: "shell", cols: 80, rows: 24 });
      const session = getTerminalSession("c3", started.id)!;
      await sleep(300);
      // The relay goes away underneath while the page still types.
      session.child.kill("SIGKILL");
      for (let index = 0; index < 50; index += 1) {
        session.status = "running";
        writeToTerminal(session, Buffer.from("x".repeat(65_536)));
        resizeTerminal(session, 100, 30);
        await sleep(5);
      }
      await sleep(300);
    } finally {
      process.off("uncaughtException", onFatal);
      for (const listener of existing) process.on("uncaughtException", listener);
    }
    expect(fatal.map((error) => error.message)).toEqual([]);
  }, 15_000);
});
