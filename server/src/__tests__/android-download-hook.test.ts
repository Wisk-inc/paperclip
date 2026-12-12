// @vitest-environment jsdom
/**
 * The Automa app's download hook (MainActivity.DOWNLOAD_HOOK): files a page
 * makes in the browser (blob: links) go to the phone through the app's bridge.
 * The real hook, read from the app's source, with a stand-in bridge.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const MAIN_ACTIVITY = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..", "..", "..", "mobile", "android", "app", "src", "main", "java", "com", "corxlabs", "automa", "MainActivity.kt",
);
const hook = /DOWNLOAD_HOOK = """([\s\S]*?)"""/.exec(fs.readFileSync(MAIN_ACTIVITY, "utf8"))![1]!;

function installBridge() {
  const calls: string[] = [];
  (window as any).__automaKey = "page-key";
  (window as any).AutomaNative = {
    beginDownload: (_key: string, name: string) => {
      calls.push(`begin ${name}`);
      return "download-1";
    },
    appendDownload: () => {
      calls.push("append");
      return true;
    },
    finishDownload: () => calls.push("finish"),
    cancelDownload: () => calls.push("cancel"),
    saveBase64: () => calls.push("saveBase64"),
    downloadFailed: (_key: string, name: string) => calls.push(`failed ${name}`),
  };
  delete (window as any).__automaDownloadHook;
  new Function(hook)();
  return calls;
}

function clickDownload(href: string, name: string) {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.setAttribute("download", name);
  anchor.click();
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as any).AutomaNative;
  delete (window as any).__automaKey;
});

describe("the app's download hook", () => {
  it("sends a file the page made to the phone, in pieces", async () => {
    const calls = installBridge();
    vi.stubGlobal("fetch", vi.fn(async () => ({ blob: async () => new Blob(["hello"], { type: "text/plain" }) })));
    clickDownload("blob:https://automa.example/1", "notes.txt");
    await vi.waitFor(() => expect(calls).toContain("finish"));
    expect(calls).toEqual(["begin notes.txt", "append", "finish"]);
  });

  it("says when it can't read the file (one a sandboxed App Studio preview made), instead of nothing", async () => {
    const calls = installBridge();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    clickDownload("blob:null/2b6c", "report.csv");
    await vi.waitFor(() => expect(calls).toContain("failed report.csv"));
    expect(calls).not.toContain("finish");
  });
});
