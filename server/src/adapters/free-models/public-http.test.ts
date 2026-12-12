import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { guardedLookup, PrivateAddressError, publicRequest } from "./public-http.js";
import { privateAddress } from "./web.js";

let server: Server;
let port: number;
let connections = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/never") return; // keeps the request open
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip", "x-seen-host": String(req.headers.host) });
    res.end(gzipSync("hello from the site"));
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A resolver that answers from a table, as DNS would. */
function resolver(table: Record<string, string[]>) {
  return (hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void) => {
    const addresses = table[hostname];
    if (!addresses) callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }), []);
    else callback(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  };
}

describe("a web-tool connection", () => {
  it("is never made to this device or a private network, whatever the name was checked as before (DNS rebinding)", async () => {
    // The name answers this device now, at the moment of connecting.
    const lookup = guardedLookup(privateAddress, resolver({ "rebind.example": ["127.0.0.1"] }));
    const before = connections;
    const error = await publicRequest(new URL(`http://rebind.example:${port}/admin`), { headers: {}, signal: new AbortController().signal, lookup }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PrivateAddressError);
    expect((error as Error).message).toBe("rebind.example is on this device or a private network; the web tools only open public sites.");
    expect(connections).toBe(before);
  });

  it("is refused when any of the name's addresses is private", async () => {
    const lookup = guardedLookup(privateAddress, resolver({ "mixed.example": ["93.184.216.34", "10.0.0.5"] }));
    await expect(publicRequest(new URL(`http://mixed.example:${port}/`), { headers: {}, signal: new AbortController().signal, lookup })).rejects.toBeInstanceOf(PrivateAddressError);
  });

  it("fails when the name has no address", async () => {
    const lookup = guardedLookup(privateAddress, resolver({ "empty.example": [] }));
    await expect(publicRequest(new URL(`http://empty.example:${port}/`), { headers: {}, signal: new AbortController().signal, lookup })).rejects.toMatchObject({ code: "ENOTFOUND" });
  });

  it("answers like fetch() where the address is allowed: status, headers and the body unpacked", async () => {
    // Here this device stands in for a public site.
    const lookup = guardedLookup(() => false, resolver({ "site.example": ["127.0.0.1"] }));
    const response = await publicRequest(new URL(`http://site.example:${port}/page`), { headers: { "user-agent": "test" }, signal: new AbortController().signal, lookup });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("x-seen-host")).toBe(`site.example:${port}`);
    expect(await response.text()).toBe("hello from the site");
  });

  it("ends when its signal does, while waiting for the answer", async () => {
    const lookup = guardedLookup(() => false, resolver({ "site.example": ["127.0.0.1"] }));
    const controller = new AbortController();
    const pending = publicRequest(new URL(`http://site.example:${port}/never`), { headers: {}, signal: controller.signal, lookup });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
