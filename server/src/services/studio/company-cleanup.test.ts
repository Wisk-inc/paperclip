import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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

async function waitForPid(file: string) {
  for (let tries = 0; tries < 200; tries += 1) {
    const pid = Number((await readFile(file, "utf8").catch(() => "")).trim());
    if (pid > 0) return pid;
    await sleep(25);
  }
  throw new Error(`${path.basename(file)} was never written`);
}

let studioDir: string;
let cleanup: typeof import("./company-cleanup.js");
let files: typeof import("./files.js");
let runner: typeof import("./runner.js");
let hub: typeof import("./hub.js");

beforeAll(async () => {
  studioDir = await mkdtemp(path.join(os.tmpdir(), "studio-company-cleanup-"));
  process.env.PAPERCLIP_STUDIO_DIR = studioDir;
  cleanup = await import("./company-cleanup.js");
  files = await import("./files.js");
  runner = await import("./runner.js");
  hub = await import("./hub.js");
});

afterAll(async () => {
  await runner.stopAllStudioRuntimes();
  delete process.env.PAPERCLIP_STUDIO_DIR;
  await rm(studioDir, { recursive: true, force: true });
});

describe("a deleted organization's App Studio projects", () => {
  it("stop running, let their guests go, and leave no files behind; another organization's are left alone", async () => {
    const gone = "2b0e5a4c-0d5e-4f3a-9c1b-6a7d8e9f0a11";
    const kept = "7c1f6b5d-1e6f-4a4b-8d2c-7b8e9f0a1b22";
    const app = files.studioWorkspaceDirs(gone, "project-app");
    const quiet = files.studioWorkspaceDirs(gone, "project-quiet");
    const other = files.studioWorkspaceDirs(kept, "project-other");
    for (const dirs of [app, quiet, other]) await mkdir(dirs.files, { recursive: true });
    const kickGuests = vi.spyOn(hub.studioHub, "kickGuests");

    const running = runner.studioRuntime("project-app");
    await running.start(app.files, "echo $$ > app.pid; exec sleep 60");
    void running.exec(app.files, "echo $$ > command.pid; sleep 60", { timeoutMs: 60_000 });
    const otherRuntime = runner.studioRuntime("project-other");
    await otherRuntime.start(other.files, "echo $$ > app.pid; exec sleep 60");
    const appPid = await waitForPid(path.join(app.files, "app.pid"));
    const commandPid = await waitForPid(path.join(app.files, "command.pid"));
    const otherPid = await waitForPid(path.join(other.files, "app.pid"));

    try {
      await cleanup.endStudioForDeletedCompany(gone);

      expect(isAlive(appPid)).toBe(false);
      expect(isAlive(commandPid)).toBe(false);
      expect(runner.existingStudioRuntime("project-app")).toBeNull();
      await expect(stat(files.studioCompanyDir(gone))).rejects.toMatchObject({ code: "ENOENT" });
      expect(kickGuests).toHaveBeenCalledWith("project-app", "This organization was deleted.");
      expect(kickGuests).toHaveBeenCalledWith("project-quiet", "This organization was deleted.");

      expect(isAlive(otherPid)).toBe(true);
      expect(runner.existingStudioRuntime("project-other")?.running).toBe(true);
      expect((await stat(other.files)).isDirectory()).toBe(true);
      expect(kickGuests).not.toHaveBeenCalledWith("project-other", expect.anything());
    } finally {
      for (const pid of [appPid, commandPid]) if (isAlive(pid)) process.kill(pid, "SIGKILL");
      kickGuests.mockRestore();
    }
  });

  it("is nothing to do for an organization that never used App Studio", async () => {
    await expect(cleanup.endStudioForDeletedCompany("3d2a7c6e-2f7a-4b5c-9e3d-8c9f0a1b2c33")).resolves.toBeUndefined();
  });
});
