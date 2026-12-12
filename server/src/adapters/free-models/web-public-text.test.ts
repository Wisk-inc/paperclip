import { afterEach, describe, expect, it, vi } from "vitest";

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));

import { fetchPublicText, pageLinks, webTransport } from "./web.js";

afterEach(() => {
  vi.restoreAllMocks();
  lookup.mockReset();
});

describe("fetchPublicText (Moan's feeds)", () => {
  it("never connects to an address on this machine or its network, also when a redirect points there", async () => {
    lookup.mockImplementation(async () => [{ address: "93.184.216.34", family: 4 }]);
    const asked: string[] = [];
    vi.spyOn(webTransport, "request").mockImplementation(async (url: URL) => {
      asked.push(url.toString());
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:3100/api/companies" } });
    });
    await expect(fetchPublicText("https://feeds.example/rss", AbortSignal.timeout(5_000), { accept: "*/*", maxBytes: 1000 })).rejects.toThrow(
      /this device or a private network/,
    );
    // The redirect's target was refused before any request went to it.
    expect(asked).toEqual(["https://feeds.example/rss"]);
  });

  it("reads the body only as far as its limit", async () => {
    lookup.mockImplementation(async () => [{ address: "93.184.216.34", family: 4 }]);
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode("<item>x</item>".repeat(100)));
      },
    });
    vi.spyOn(webTransport, "request").mockImplementation(async () => new Response(endless, { status: 200 }));
    const text = await fetchPublicText("https://feeds.example/rss", AbortSignal.timeout(5_000), { accept: "*/*", maxBytes: 5_000 });
    expect(text.length).toBe(5_000);
    expect(pulled).toBeLessThan(10);
  });

  it("says what a refusing feed answered, and lets go of its body", async () => {
    lookup.mockImplementation(async () => [{ address: "93.184.216.34", family: 4 }]);
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    vi.spyOn(webTransport, "request").mockImplementation(async () => new Response(body, { status: 503 }));
    await expect(fetchPublicText("https://feeds.example/rss", AbortSignal.timeout(5_000), { accept: "*/*", maxBytes: 5_000 })).rejects.toThrow("answered 503");
    expect(cancel).toHaveBeenCalled();
  });
});

describe("pageLinks", () => {
  it("hands a model 40 links, and whoever asks for more every link", () => {
    const html = Array.from({ length: 100 }, (_, i) => `<a href="/law-${i}">Law ${i}</a>`).join("");
    expect(pageLinks(html, "https://laws.example/").links).toHaveLength(40);
    expect(pageLinks(html, "https://laws.example/", 5_000).links).toHaveLength(100);
  });
});
