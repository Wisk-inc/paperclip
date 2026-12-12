import { afterEach, describe, expect, it, vi } from "vitest";
import { isProcessAlive } from "../services/heartbeat.ts";

describe("whether a run's recorded process is still there", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is yes for a process this server may signal", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("is no for a number nothing has", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    expect(isProcessAlive(4_000_000)).toBe(false);
  });

  it("is no for a number another user's process got since (on a phone, another app)", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    expect(isProcessAlive(12_345)).toBe(false);
  });

  it("is no for no number at all", () => {
    expect(isProcessAlive(null)).toBe(false);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
  });
});
