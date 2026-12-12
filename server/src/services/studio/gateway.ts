import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { logger } from "../../middleware/logger.js";
import { previewAddressFor, sendIntoPreview } from "./preview-redirect.js";

/**
 * The door collaborators come through. It listens on its own port and passes
 * on only the guest page, its static assets, and the guest API (plus their
 * socket) to Automa. Everything else (the board, the rest of the API) is 404
 * here, so a public link to this port never exposes your Automa. Cookies and
 * Authorization headers are dropped on the way through.
 */
const DROPPED_HEADERS = new Set(["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "authorization", "cookie", "forwarded", "x-real-ip"]);

export function isGatewayPathAllowed(pathname: string, dev = process.env.NODE_ENV !== "production"): boolean {
  if (pathname.split("/").includes("..")) return false;
  if (pathname === "/studio-guest" || pathname.startsWith("/studio-guest/")) return true;
  if (pathname.startsWith("/api/studio-guest/")) return true;
  // The running app's preview (its random path is the key; it is sandboxed).
  if (pathname.startsWith("/api/studio-preview/")) return true;
  // The mascot's pictures (drawn from a palette, no organization data).
  if (pathname.startsWith("/api/agent-avatars/")) return true;
  if (/^\/(assets|brands|fonts|legal)\//.test(pathname)) return true;
  if (/^\/(favicon[^/]*|apple-touch-icon\.png|android-chrome-[^/]+\.png|site\.webmanifest|manifest\.webmanifest)$/.test(pathname)) return true;
  if (dev) {
    // The Vite dev server's modules (development builds only).
    if (pathname === "/@react-refresh" || /^\/(@vite|@id|src|node_modules)\//.test(pathname)) return true;
    // Modules Vite serves by file path (it limits these to the workspace and
    // refuses .env and key files itself); never hidden files or keys here.
    if (pathname.startsWith("/@fs/")) {
      return !/\/\.(?!pnpm\/|vite\/)/.test(pathname) && !/\.(?:env|pem|key|crt|jks|keystore|p12)$/i.test(pathname) && !/\/secrets\//.test(pathname);
    }
  }
  return false;
}

function forwardHeaders(headers: IncomingHttpHeaders, upstreamPort: number): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || DROPPED_HEADERS.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  out.host = `127.0.0.1:${upstreamPort}`;
  out["x-studio-gateway"] = "1";
  return out;
}

export class StudioGateway {
  private server: Server | null = null;
  /** Collaborators' open sockets and their connections to Automa: the server does not count these, so stop() closes them itself. */
  private sockets = new Set<Duplex>();
  private starting: Promise<number> | null = null;
  port: number | null = null;

  constructor(private readonly upstreamPort: () => number) {}

  get running() {
    return this.server !== null && this.port !== null;
  }

  /**
   * Starts the gateway once, however many ask at the same moment. Two at
   * once each opened a server; only the second was kept, so the first was
   * never closed and stayed open to collaborators after sharing stopped.
   */
  start(): Promise<number> {
    if (this.server && this.port) return Promise.resolve(this.port);
    this.starting ??= this.startNow().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startNow(): Promise<number> {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://gateway");
      if (url.pathname === "/") {
        res.writeHead(302, { location: `/studio-guest/${url.search}` }).end();
        return;
      }
      // A previewed app asking for a root-relative address: answered here
      // with the way back into its preview, never forwarded to Automa.
      const intoPreview = previewAddressFor(req.url ?? "/", req.headers);
      if (intoPreview) {
        sendIntoPreview(req, res, intoPreview);
        return;
      }
      if (!isGatewayPathAllowed(url.pathname)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      const port = this.upstreamPort();
      const upstream = request(
        { host: "127.0.0.1", port, method: req.method, path: req.url, headers: forwardHeaders(req.headers, port) },
        (upstreamRes) => {
          const headers = { ...upstreamRes.headers };
          delete headers["set-cookie"];
          res.writeHead(upstreamRes.statusCode ?? 502, headers);
          upstreamRes.pipe(res);
          upstreamRes.on("error", () => res.destroy());
        },
      );
      upstream.on("error", (error) => {
        if (res.destroyed) return;
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        res.end(`Automa is not reachable: ${error.message}`);
      });
      // A collaborator who leaves mid-answer ends the request to Automa too, instead of leaving it open for good.
      res.on("close", () => {
        if (!res.writableFinished) upstream.destroy();
      });
      req.pipe(upstream);
    });
    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://gateway");
      // Only the guest socket upgrades here.
      if (!url.pathname.startsWith("/api/studio-guest/")) {
        socket.destroy();
        return;
      }
      const port = this.upstreamPort();
      const upstream = connect(port, "127.0.0.1", () => {
        const headers = forwardHeaders(req.headers, port);
        let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
        for (const [key, value] of Object.entries(headers)) {
          for (const item of Array.isArray(value) ? value : [value]) raw += `${key}: ${item}\r\n`;
        }
        upstream.write(`${raw}\r\n`);
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
      for (const side of [socket, upstream]) {
        this.sockets.add(side);
        side.on("close", () => {
          this.sockets.delete(side);
          // One side gone ends the other.
          if (side === socket) upstream.destroy();
          else socket.destroy();
        });
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    this.port = typeof address === "object" && address ? address.port : null;
    this.server = server;
    logger.info({ port: this.port }, "studio collaborator gateway listening");
    return this.port!;
  }

  async stop() {
    // A start under way finishes first, so the server it opens is the one closed here.
    await this.starting?.catch(() => undefined);
    const server = this.server;
    this.server = null;
    this.port = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // close() alone waits for every open connection, and a collaborator's
      // socket stays open as long as they do: shutdown never finished.
      server.closeAllConnections();
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
    });
  }
}
