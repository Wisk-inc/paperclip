import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import zlib from "node:zlib";

/** A name that resolved to this device or a private network. */
export class PrivateAddressError extends Error {
  readonly code = "EPRIVATEADDRESS";
}

type Resolver = (hostname: string, options: { all: true; family?: number }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/**
 * The address lookup every web-tool connection uses. Each address the name
 * resolves to is checked as the connection is made: checking first and then
 * letting fetch() resolve the name again let a site answer with a public
 * address for the check and with this device for the connection (DNS
 * rebinding), and reach the services on this device or its network.
 */
export function guardedLookup(isPrivate: (address: string) => boolean, resolve: Resolver = dnsLookup as unknown as Resolver): LookupFunction {
  return ((hostname: string, options: { all?: boolean; family?: number }, callback: (...args: unknown[]) => void) => {
    resolve(hostname, { all: true, ...(options?.family ? { family: options.family } : {}) }, (error, addresses) => {
      if (error) return callback(error);
      if (!addresses?.length) return callback(Object.assign(new Error(`${hostname} has no address`), { code: "ENOTFOUND" }));
      if (addresses.some((entry) => isPrivate(entry.address))) {
        return callback(new PrivateAddressError(`${hostname} is on this device or a private network; the web tools only open public sites.`));
      }
      if (options?.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  }) as LookupFunction;
}

/** Statuses whose answer has no body. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * One GET (no redirects followed) to a public site, answered as a fetch()
 * Response. It connects only to addresses `lookup` accepts, and is ended by
 * `signal` while connecting or while the body is read.
 */
export function publicRequest(url: URL, init: { headers: Record<string, string>; signal: AbortSignal; lookup: LookupFunction }): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (init.signal.aborted) {
      reject(init.signal.reason);
      return;
    }
    const client = url.protocol === "https:" ? https : http;
    const request = client.request(
      url,
      {
        method: "GET",
        headers: { ...init.headers, "accept-encoding": "gzip, deflate, br" },
        signal: init.signal,
        lookup: init.lookup,
        // A connection of its own, never one from the shared pool: each is
        // checked as it is made.
        agent: false,
      },
      (response) => {
        const status = response.statusCode ?? 502;
        const headers = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (value === undefined) continue;
          for (const item of Array.isArray(value) ? value : [value]) {
            try {
              headers.append(key, item);
            } catch {
              // A header value fetch() can't hold is left out.
            }
          }
        }
        let body: Readable = response;
        const encoding = String(response.headers["content-encoding"] ?? "").trim().toLowerCase();
        const decoder = encoding === "gzip" || encoding === "x-gzip" ? zlib.createGunzip()
          : encoding === "deflate" ? zlib.createInflate()
          : encoding === "br" ? zlib.createBrotliDecompress()
          : null;
        if (decoder) {
          body = response.pipe(decoder);
          response.on("error", (error) => decoder.destroy(error));
          headers.delete("content-encoding");
          headers.delete("content-length");
        }
        if (NULL_BODY_STATUSES.has(status) || status < 200 || status > 599) {
          response.resume();
          resolve(new Response(null, { status: status < 200 || status > 599 ? 502 : status, headers }));
          return;
        }
        resolve(new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { status, statusText: response.statusMessage ?? "", headers }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}
