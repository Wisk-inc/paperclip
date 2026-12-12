import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const TOOL = fileURLToPath(new URL("../../../mobile/adb/automa-adb.mjs", import.meta.url));
const { relinkMessage } = (await import(TOOL)) as {
  relinkMessage: (result: { ok: boolean; output: string }, previous: string, port: number) => { state: string; message: string | null };
};

// The link tool (run on a computer) asked adb for the link again every five seconds and said
// "restored it" whatever adb answered, while nothing was linked.
describe("automa-adb keeping the link up", () => {
  const taken = { ok: false, output: "adb: error: cannot bind listener: Address already in use" };

  it("says the link is back only when adb made it", () => {
    expect(relinkMessage({ ok: true, output: "" }, "linked", 3100)).toEqual({ state: "linked", message: "The link dropped; restored it." });
    expect(relinkMessage({ ok: true, output: "" }, "away", 3100)).toEqual({ state: "linked", message: "The phone is back; linked again." });
    expect(relinkMessage({ ok: true, output: "" }, "taken", 3100).message).toBe("Linked: the phone's 127.0.0.1:3100 is this computer's Automa again.");
    expect(relinkMessage(taken, "linked", 3100).message).not.toContain("restored");
  });

  it("names a port the phone's own Automa holds, once, and stays quiet while nothing changes", () => {
    const first = relinkMessage(taken, "linked", 3100);
    expect(first.state).toBe("taken");
    expect(first.message).toContain("The phone's own port 3100 is taken (Automa running on the phone itself?)");
    expect(first.message).toContain("automa stop in Termux");
    expect(relinkMessage(taken, first.state, 3100)).toEqual({ state: "taken", message: null });
  });

  it("passes on what adb said about any other failure", () => {
    const failed = relinkMessage({ ok: false, output: "error: device offline" }, "linked", 3100);
    expect(failed).toEqual({ state: "failed", message: "Could not restore the link (adb said: error: device offline). Trying again every few seconds." });
    expect(relinkMessage({ ok: false, output: "error: device offline" }, "failed", 3100).message).toBeNull();
  });
});

describe("automa-adb linking", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "automa-adb-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Runs the tool with a stand-in adb whose `reverse` answers with `reverse`. */
  async function linkWith(reverse: string) {
    const adb = path.join(dir, "adb");
    await writeFile(adb, [
      "#!/usr/bin/env bash",
      `[ "$1" = devices ] && { echo "List of devices attached"; printf 'R5CT\\tdevice\\n'; exit 0; }`,
      `[ "$1" = -s ] && shift 2`,
      `case "$1" in`,
      `  reverse) ${reverse};;`,
      `  shell) echo "package:com.corxlabs.automa";;`,
      `esac`,
      `exit 0`,
    ].join("\n"));
    await chmod(adb, 0o755);
    return new Promise<{ code: number; out: string }>((resolve) => {
      execFile(process.execPath, [TOOL, "--once", "--no-launch", "--port", "9"], { env: { ...process.env, ADB: adb }, timeout: 30_000 }, (error, stdout, stderr) =>
        resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` }),
      );
    });
  }

  it("names a port the phone's own Automa holds instead of a bare failure", async () => {
    const result = await linkWith(`echo "adb: error: cannot bind listener: Address already in use" >&2; exit 1`);
    expect(result.code).toBe(1);
    expect(result.out).toContain("The phone's own port 9 is taken (Automa running on the phone itself?)");
    expect(result.out).not.toContain("Linked:");
  });

  it("links when adb does", async () => {
    const result = await linkWith("exit 0");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Linked: the phone's 127.0.0.1:9 is this computer's Automa");
  });
});
