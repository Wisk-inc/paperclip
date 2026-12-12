import { describe, expect, it, vi } from "vitest";
import {
  createAutomaKeyRecovery,
  isStaleKeyResponse,
  KEY_REFRESHED_EVENT,
  KEY_REFRESH_WAIT_MS,
  LOCAL_SECRET_STALE_HEADER,
  type AutomaKeyRecoveryDeps,
} from "./automa-key-recovery";

const stale = (status = 403) => ({ status, headers: new Headers({ [LOCAL_SECRET_STALE_HEADER]: "stale" }) });

function setup(appAnswers = true) {
  const target = new EventTarget();
  const askApp = vi.fn(() => appAnswers);
  const timers: Array<() => void> = [];
  const deps: AutomaKeyRecoveryDeps = {
    askApp,
    target: target as unknown as AutomaKeyRecoveryDeps["target"],
    setTimer: (callback) => {
      timers.push(callback);
      return timers.length - 1;
    },
    clearTimer: (handle) => {
      timers[handle as number] = () => undefined;
    },
  };
  return { recovery: createAutomaKeyRecovery(deps), target, askApp, expire: () => timers.forEach((timer) => timer()) };
}

// After Automa restarts, the app's token is from the run before and the server says so.
describe("asking the Automa app for this run's token", () => {
  it("knows a refusal over a stale token from every other answer", () => {
    expect(isStaleKeyResponse(stale(401))).toBe(true);
    expect(isStaleKeyResponse(stale(403))).toBe(true);
    expect(isStaleKeyResponse({ status: 403, headers: new Headers() })).toBe(false);
    expect(isStaleKeyResponse({ status: 500, headers: new Headers({ [LOCAL_SECRET_STALE_HEADER]: "stale" }) })).toBe(false);
    // A response without headers (a test double, an old browser) is not one.
    expect(isStaleKeyResponse({ status: 403 } as never)).toBe(false);
  });

  it("asks the app once for every request refused meanwhile, and lets them go on once it has the token", async () => {
    const { recovery, target, askApp } = setup();
    const first = recovery.waitIfStale(stale());
    const second = recovery.waitIfStale(stale(401));
    expect(first).toBe(second);
    expect(askApp).toHaveBeenCalledTimes(1);
    target.dispatchEvent(new Event(KEY_REFRESHED_EVENT));
    await expect(first).resolves.toBe(true);
    // The next restart asks again.
    const later = recovery.waitIfStale(stale());
    expect(askApp).toHaveBeenCalledTimes(2);
    target.dispatchEvent(new Event(KEY_REFRESHED_EVENT));
    await expect(later).resolves.toBe(true);
  });

  it("gives up when the app does not answer in time, or the page is not in the app", async () => {
    const waiting = setup();
    const pending = waiting.recovery.waitIfStale(stale());
    waiting.expire();
    await expect(pending).resolves.toBe(false);
    expect(KEY_REFRESH_WAIT_MS).toBeGreaterThan(1_000);

    const browser = setup(false);
    await expect(browser.recovery.waitIfStale(stale())).resolves.toBe(false);
  });

  it("has nothing to do for any other answer", () => {
    const { recovery, askApp } = setup();
    expect(recovery.waitIfStale({ status: 403, headers: new Headers() })).toBeNull();
    expect(recovery.waitIfStale({ status: 200, headers: new Headers() })).toBeNull();
    expect(askApp).not.toHaveBeenCalled();
  });
});
