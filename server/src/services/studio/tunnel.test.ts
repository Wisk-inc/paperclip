import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openQuickTunnel } from "./tunnel.js";

let dir: string;
let previous: string | undefined;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "studio-tunnel-"));
  // Stands in for cloudflared: notes how it was started and prints a link, as the real one does.
  const fake = path.join(dir, "cloudflared");
  await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "${path.join(dir, "args.txt")}"\necho "INF |  https://quiet-river-bend.trycloudflare.com  |" >&2\nexec sleep 30\n`);
  await chmod(fake, 0o755);
  previous = process.env.PAPERCLIP_CLOUDFLARED_PATH;
  process.env.PAPERCLIP_CLOUDFLARED_PATH = fake;
});

afterAll(async () => {
  if (previous === undefined) delete process.env.PAPERCLIP_CLOUDFLARED_PATH;
  else process.env.PAPERCLIP_CLOUDFLARED_PATH = previous;
  await rm(dir, { recursive: true, force: true });
});

describe("a public link", () => {
  it("tells the app it is asked for at its own local address, as the preview does, so dev servers don't refuse its visitors", async () => {
    const tunnel = await openQuickTunnel(43123, () => undefined);
    try {
      expect(tunnel.url).toBe("https://quiet-river-bend.trycloudflare.com");
      const args = (await readFile(path.join(dir, "args.txt"), "utf8")).trim().split("\n");
      expect(args).toEqual(["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:43123", "--http-host-header", "127.0.0.1:43123"]);
    } finally {
      tunnel.process.kill("SIGKILL");
    }
  });
});
