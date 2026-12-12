import { describe, expect, it, vi } from "vitest";
import { isStaleBuildError, listenForStaleBuild, loadPage, reloadForNewBuild } from "./stale-build";

function memoryStorage() {
  const items = new Map<string, string>();
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
}

describe("a page open across an update", () => {
  it("knows the errors of a code file that is gone", () => {
    expect(isStaleBuildError(new TypeError("Failed to fetch dynamically imported module: https://x/assets/Studio-abc.js"))).toBe(true);
    expect(isStaleBuildError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isStaleBuildError(new Error("error loading dynamically imported module"))).toBe(true);
    expect(isStaleBuildError(new Error("Request failed: 500"))).toBe(false);
  });

  it("reloads once to the new build instead of failing to open the page, and not again within a minute", async () => {
    let clock = 1_000_000;
    const deps = { reload: vi.fn(), now: () => clock, storage: memoryStorage() };
    const gone = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module: /assets/Terminals-old.js"));
    const waiting = loadPage(gone, deps);
    await Promise.resolve();
    expect(deps.reload).toHaveBeenCalledTimes(1);
    // It waits for the reload rather than showing an error.
    let settled = false;
    void waiting.then(() => (settled = true), () => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    // Failing again right after the reload: the error shows (no reload loop).
    clock += 5_000;
    await expect(loadPage(gone, deps)).rejects.toThrow("dynamically imported module");
    expect(deps.reload).toHaveBeenCalledTimes(1);
    clock += 61_000;
    expect(reloadForNewBuild(deps)).toBe(true);
  });

  it("passes any other failure on, and loads what is there", async () => {
    const deps = { reload: vi.fn(), now: () => 0, storage: memoryStorage() };
    await expect(loadPage(() => Promise.reject(new Error("bad page")), deps)).rejects.toThrow("bad page");
    await expect(loadPage(async () => "page", deps)).resolves.toBe("page");
    expect(deps.reload).not.toHaveBeenCalled();
  });

  it("reloads on Vite's preload error and keeps it from being thrown", () => {
    const target = new EventTarget();
    const deps = { reload: vi.fn(), now: () => 10_000_000, storage: memoryStorage() };
    listenForStaleBuild(target as unknown as Window, deps);
    const event = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(event);
    expect(deps.reload).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });
});
