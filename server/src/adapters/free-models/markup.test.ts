import { zipSync, strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { findElements, firstElementInner, removeBetween, removeElements, withoutTags } from "./markup.js";
import { pageLinks, readableText } from "./web.js";
import { readDocument } from "./office.js";

describe("markup helpers", () => {
  it("finds each element to its first close, by whole name, and notes one never closed", () => {
    const html = '<p>a</p><scripts>no</scripts><script src="x">one</script> mid <SCRIPT>two</SCRIPT><script>open';
    const spans = findElements(html, "script");
    expect(spans.map((span) => [html.slice(span.innerStart, span.innerEnd), span.closed])).toEqual([["one", true], ["two", true], ["open", false]]);
    expect(firstElementInner("<title>Hi <b>there</b></title>", "title")).toBe("Hi <b>there</b>");
    expect(firstElementInner("<title>never closed", "title")).toBeUndefined();
  });

  it("takes out whole elements and comments, and an unclosed one takes the rest", () => {
    expect(removeElements("a<style>x</style>b<script>y</script>c", ["script", "style"])).toBe("a b c");
    expect(removeElements("keep<script>never closed", ["script"])).toBe("keep ");
    expect(removeBetween("a<!-- x -->b<!-- open", "<!--", "-->")).toBe("a b ");
    expect(withoutTags("<b>bold</b> and <i>it</i> < 3")).toBe("bold and it < 3");
  });
});

// Regexes that scanned to the end of the text for every unclosed tag froze the server:
// 100 KB took 9 s and a 2 MB page about an hour. Each of these is 2 MB.
describe("hostile pages and files are read in one pass", () => {
  const size = 2_000_000;
  const within = async (work: () => unknown, ms: number) => {
    const started = performance.now();
    await work();
    return performance.now() - started < ms;
  };

  it("reads a page of unclosed tags in seconds, not hours", async () => {
    for (const page of ["<".repeat(size), "<script>".repeat(size / 8), "<!--".repeat(size / 4), "<article>".repeat(size / 9), "<li".repeat(size / 3), "<title>".repeat(size / 7)]) {
      expect(await within(() => readableText(page), 5_000)).toBe(true);
    }
  }, 60_000);

  it("finds a page's links in seconds, however many <a> are left open", async () => {
    expect(await within(() => pageLinks('<a href="https://example.com/x">'.repeat(size / 32), "https://example.com/"), 5_000)).toBe(true);
    expect(await within(() => pageLinks("<script ".repeat(size / 8), "https://example.com/"), 5_000)).toBe(true);
  }, 30_000);

  it("reads a slide of unclosed text runs in seconds", async () => {
    const xml = `<a:p>${"<a:t>".repeat(size / 5)}`;
    const deck = zipSync({ "ppt/slides/slide1.xml": strToU8(xml) }, { level: 9 });
    expect(await within(() => readDocument(deck, "deck.pptx"), 5_000)).toBe(true);
  }, 30_000);

  it("still reads an ordinary page the same way", () => {
    const html = '<html><head><title>T</title><script>var x = "<p>";</script></head><body><nav>Menu</nav><article><h1>Story</h1><p>' +
      "Words ".repeat(100) + '</p><a href="/next">Next</a></article><!-- hidden --></body></html>';
    const text = readableText(html);
    expect(text).toContain("Story");
    expect(text).toContain("Words Words");
    expect(text).not.toContain("Menu");
    expect(text).not.toContain("var x");
    expect(text).not.toContain("hidden");
    expect(pageLinks(html, "https://example.com/a").links).toEqual([{ url: "https://example.com/next", text: "Next" }]);
  });
});
