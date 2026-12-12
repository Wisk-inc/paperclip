import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { isDatabaseStartingUp, retryWhileDatabaseStarts } from "../database-wait.js";

const starting = () => Object.assign(new Error("the database system is starting up"), { code: "57P03" });

describe("the first contact with the database", () => {
  it("tells PostgreSQL still starting from a real failure", () => {
    expect(isDatabaseStartingUp(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isDatabaseStartingUp(starting())).toBe(true);
    expect(isDatabaseStartingUp(new Error("FATAL: the database system is in recovery mode"))).toBe(true);
    expect(isDatabaseStartingUp(new Error("wrapped", { cause: starting() }))).toBe(true);
    expect(isDatabaseStartingUp(new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" }), Object.assign(new Error("b"), { code: "ECONNREFUSED" })]))).toBe(true);
    // Wrong settings and real failures are not waited out.
    expect(isDatabaseStartingUp(Object.assign(new Error("password authentication failed"), { code: "28P01" }))).toBe(false);
    expect(isDatabaseStartingUp(Object.assign(new Error('database "automa" does not exist'), { code: "3D000" }))).toBe(false);
    expect(isDatabaseStartingUp(null)).toBe(false);
  });

  it("waits while PostgreSQL replays its log, then goes on, saying each time it waits", async () => {
    let calls = 0;
    const waits: number[] = [];
    const result = await retryWhileDatabaseStarts(
      async () => {
        calls += 1;
        if (calls < 4) throw starting();
        return "up";
      },
      { sleep: async () => undefined, onWait: (attempt) => waits.push(attempt) },
    );
    expect(result).toBe("up");
    expect(waits).toEqual([1, 2, 3]);
  });

  it("stops waiting after its limit and reports the last answer", async () => {
    let clock = 0;
    const work = vi.fn(async () => {
      throw starting();
    });
    await expect(
      retryWhileDatabaseStarts(work, { timeoutMs: 10_000, delayMs: 2_000, now: () => clock, sleep: async (ms) => void (clock += ms) }),
    ).rejects.toMatchObject({ code: "57P03" });
    expect(work).toHaveBeenCalledTimes(6);
  });

  it("does not wait out a real failure", async () => {
    const work = vi.fn(async () => {
      throw Object.assign(new Error("password authentication failed"), { code: "28P01" });
    });
    await expect(retryWhileDatabaseStarts(work, { sleep: async () => undefined })).rejects.toMatchObject({ code: "28P01" });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("waits for a server that is not listening yet, as a real connection reports it", async () => {
    // A port nothing listens on, the way 127.0.0.1:5432 is while PostgreSQL starts.
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const refused = await new Promise<unknown>((resolve) => net.connect(port, "127.0.0.1").on("error", resolve));
    expect(isDatabaseStartingUp(refused)).toBe(true);
  });
});
