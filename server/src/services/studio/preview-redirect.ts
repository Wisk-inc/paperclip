import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { studioRuntimeByPreviewToken } from "./runner.js";

const PREVIEW_PREFIX = "/api/studio-preview/";

/**
 * Where a request a previewed app made belongs, when the app asked for a
 * root-relative address ("/src/App.jsx", "/@react-refresh", "/api/todos").
 *
 * A preview lives under /api/studio-preview/<token>/, and a root-relative
 * address leaves it: Automa answered such a request with its own page (or a
 * 404). Vite's modules import each other that way, so the Vite + React
 * starter showed a blank preview. The request says where it was made (its
 * Referer): a page or module of a live preview. It is sent back into that
 * preview, and the module that loads there imports from there in turn.
 *
 * Returns the address to send the request to, or null when it is not one.
 * The preview's random token is still the only key: a Referer naming no live
 * preview changes nothing.
 */
export function previewAddressFor(url: string, headers: IncomingHttpHeaders): string | null {
  if (!url.startsWith("/") || url.startsWith(PREVIEW_PREFIX)) return null;
  const referer = headers.referer;
  if (typeof referer !== "string" || !referer.includes(PREVIEW_PREFIX)) return null;
  let from: URL;
  try {
    from = new URL(referer);
  } catch {
    return null;
  }
  const match = /^\/api\/studio-preview\/([A-Za-z0-9_-]+)\//.exec(from.pathname);
  if (!match || !studioRuntimeByPreviewToken(match[1]!)) return null;
  return `${PREVIEW_PREFIX}${match[1]}${url}`;
}

/**
 * Sends a request a previewed app made for a root-relative address on to its
 * preview. The preview runs in a sandbox, so its requests are cross-origin:
 * the redirect allows any origin to read it (it carries nothing but the
 * address), and a preflight is answered here, since a preflight can't follow
 * a redirect. The request itself then follows it.
 */
export function sendIntoPreview(req: IncomingMessage, res: ServerResponse, location: string) {
  const common = { "access-control-allow-origin": "*", "cache-control": "no-store", vary: "Referer" };
  if (req.method === "OPTIONS" && req.headers["access-control-request-method"]) {
    res.writeHead(204, {
      ...common,
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": String(req.headers["access-control-request-headers"] ?? "content-type"),
      "access-control-max-age": "600",
    });
    res.end();
    return;
  }
  // 307 keeps the method and the body (a form or fetch() POST).
  res.writeHead(307, { ...common, location });
  res.end();
}

/** Express/connect middleware: previewed apps' root-relative requests go back into their preview. */
export function studioPreviewRedirect(req: IncomingMessage & { originalUrl?: string }, res: ServerResponse, next: () => void) {
  const location = previewAddressFor(req.originalUrl ?? req.url ?? "/", req.headers);
  if (location) sendIntoPreview(req, res, location);
  else next();
}
