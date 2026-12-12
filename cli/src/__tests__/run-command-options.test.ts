import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("paperclipai run", () => {
  it("takes -y/--yes, which the run itself already understood (it was refused as an unknown option)", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "run", "--help"], {
      cwd: cliRoot,
      encoding: "utf8",
      env: { ...process.env, PAPERCLIP_UPDATE_CHECK: "0", PAPERCLIP_TELEMETRY_DISABLED: "1" },
      timeout: 90_000,
    });
    expect(result.stdout).toMatch(/-y, --yes\s+Accept the defaults without asking/);
  }, 120_000);
});
