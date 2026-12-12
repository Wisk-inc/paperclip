// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { automaNative } from "./automa-native";

/** A stand-in for the Automa app's bridge; [canRemoveOne]: 1.9.6 and newer drop one share at a time. */
function installApp(canRemoveOne: boolean) {
  const removed: string[] = [];
  const clearAll = vi.fn();
  (window as any).__automaKey = "page-key";
  (window as any).AutomaNative = {
    getInfo: () => "{}",
    getIncomingShares: () => "[]",
    clearIncomingShares: clearAll,
    ...(canRemoveOne ? { removeIncomingShare: (_key: string, id: string) => removed.push(id) } : {}),
  };
  return { removed, clearAll };
}

afterEach(() => {
  delete (window as any).AutomaNative;
  delete (window as any).__automaKey;
});

// Discard cleared every share, also one that arrived after the page listed its shares.
describe("discarding shares from the share sheet", () => {
  it("drops only the shares the page listed", () => {
    const app = installApp(true);
    automaNative.discardIncomingShares(["share-1", "share-2"]);
    expect(app.removed).toEqual(["share-1", "share-2"]);
    expect(app.clearAll).not.toHaveBeenCalled();
  });

  it("clears them all in an app that can only do that", () => {
    const app = installApp(false);
    automaNative.discardIncomingShares(["share-1"]);
    expect(app.clearAll).toHaveBeenCalledTimes(1);
  });

  it("does nothing outside the app", () => {
    expect(() => automaNative.discardIncomingShares(["share-1"])).not.toThrow();
  });
});
