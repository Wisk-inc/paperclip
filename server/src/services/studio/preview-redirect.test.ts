import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as redirect from "./preview-redirect.js";
import * as runner from "./runner.js";

let root: string;
let token: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "studio-preview-redirect-"));
  await writeFile(path.join(root, "index.html"), "<p>hi</p>");
  // A live preview: a website being served, with its random preview path.
  const runtime = runner.studioRuntime("preview-redirect");
  await runtime.startStatic(root);
  token = runtime.previewToken!;
});

afterAll(async () => {
  await runner.stopAllStudioRuntimes();
  await rm(root, { recursive: true, force: true });
});

const fromPreview = (page = "src/main.jsx") => ({ referer: `http://automa.local:3100/api/studio-preview/${token}/${page}`, host: "automa.local:3100" });

describe("a previewed app's root-relative requests", () => {
  it("are sent back into the preview they came from, query and all", () => {
    expect(redirect.previewAddressFor("/src/App.jsx?import&v=1", fromPreview())).toBe(`/api/studio-preview/${token}/src/App.jsx?import&v=1`);
    // From the page itself too (an inline module, an image, a fetch()).
    expect(redirect.previewAddressFor("/@react-refresh", fromPreview(""))).toBe(`/api/studio-preview/${token}/@react-refresh`);
    // The app's own API, not Automa's.
    expect(redirect.previewAddressFor("/api/todos", fromPreview())).toBe(`/api/studio-preview/${token}/api/todos`);
  });

  it("are left alone when they are already in a preview, or came from anywhere else", () => {
    expect(redirect.previewAddressFor(`/api/studio-preview/${token}/src/App.jsx`, fromPreview())).toBeNull();
    expect(redirect.previewAddressFor("/src/App.jsx", { host: "automa.local:3100" })).toBeNull();
    expect(redirect.previewAddressFor("/src/App.jsx", { referer: "http://automa.local:3100/companies/x/studio", host: "automa.local:3100" })).toBeNull();
    expect(redirect.previewAddressFor("/src/App.jsx", { referer: "not a url /api/studio-preview/", host: "h" })).toBeNull();
  });

  it("are left alone when the preview they name has ended or never was (the token is still the key)", () => {
    expect(redirect.previewAddressFor("/src/App.jsx", { referer: "http://automa.local:3100/api/studio-preview/made-up-token/" })).toBeNull();
  });

  describe("on Automa's server", () => {
    const app = express();
    app.use(redirect.studioPreviewRedirect);
    app.get(/.*/, (_req, res) => res.type("html").send("<html>the board</html>"));

    it("are redirected, keeping the method and body, in a way the sandboxed preview may follow", async () => {
      const res = await request(app).get("/src/App.jsx").set("Referer", fromPreview().referer);
      expect(res.status).toBe(307);
      expect(res.headers.location).toBe(`/api/studio-preview/${token}/src/App.jsx`);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers.vary).toBe("Referer");
    });

    it("have their preflight answered here, since a preflight can't follow a redirect", async () => {
      const res = await request(app)
        .options("/api/todos")
        .set("Referer", fromPreview("").referer)
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", "content-type");
      expect(res.status).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["access-control-allow-headers"]).toBe("content-type");
    });

    it("leave the board's own requests to the board", async () => {
      const res = await request(app).get("/src/App.jsx").set("Referer", "http://automa.local:3100/companies/x/studio");
      expect(res.status).toBe(200);
      expect(res.text).toContain("the board");
    });
  });

  describe("through the collaborators' gateway", () => {
    let automa: Server;
    let reached: string[];
    beforeAll(async () => {
      reached = [];
      automa = createServer((req, res) => {
        reached.push(req.url ?? "");
        res.end("from Automa");
      });
      await new Promise<void>((resolve) => automa.listen(0, "127.0.0.1", () => resolve()));
    });
    afterAll(async () => {
      await new Promise<void>((resolve) => automa.close(() => resolve()));
    });

    it("are answered by the gateway with the way into the preview, never forwarded to Automa", async () => {
      const { StudioGateway } = await import("./gateway.js");
      const gateway = new StudioGateway(() => (automa.address() as AddressInfo).port);
      const port = await gateway.start();
      try {
        // An image the app names root-relative ("/vite.svg"): not a path the gateway lets through on its own.
        const res = await fetch(`http://127.0.0.1:${port}/vite.svg`, { redirect: "manual", headers: { referer: `http://127.0.0.1:${port}/api/studio-preview/${token}/` } });
        expect(res.status).toBe(307);
        expect(res.headers.get("location")).toBe(`/api/studio-preview/${token}/vite.svg`);
        expect(reached).toEqual([]);
        // Without a live preview behind it, the gateway's own rules still hold.
        const refused = await fetch(`http://127.0.0.1:${port}/api/companies`, { redirect: "manual", headers: { referer: `http://127.0.0.1:${port}/api/studio-preview/made-up-token/` } });
        expect(refused.status).toBe(404);
        expect(reached).toEqual([]);
      } finally {
        await gateway.stop();
      }
    });
  });
});
