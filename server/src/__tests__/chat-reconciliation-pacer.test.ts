import { describe, expect, it, vi } from "vitest";
import {
  CHAT_ENDPOINT_LOOK_INTERVAL_MS,
  CHAT_IDLE_RECONCILE_INTERVAL_MS,
  createChatReconciliationPacer,
} from "../chat-reconciliation-pacer.js";

/** A pacer on a clock the test moves, ticked once a second like the server's timer. */
function paced(endpoints: { value: boolean | Error }) {
  let clock = 0;
  const reconcile = vi.fn();
  const hasEndpoints = vi.fn(async () => {
    if (endpoints.value instanceof Error) throw endpoints.value;
    return endpoints.value;
  });
  const pacer = createChatReconciliationPacer({ hasEndpoints, reconcile, now: () => clock });
  const seconds = async (count: number) => {
    for (let second = 0; second < count; second += 1) {
      pacer.tick();
      await pacer.drain();
      clock += 1000;
    }
  };
  return { pacer, reconcile, hasEndpoints, seconds };
}

describe("how often the chat lanes run", () => {
  it("runs them every second while a chat app is connected, as before", async () => {
    const { reconcile, hasEndpoints, seconds } = paced({ value: true });
    await seconds(60);
    expect(reconcile).toHaveBeenCalledTimes(60);
    // The look for endpoints is the only extra work: one small query every few seconds.
    expect(hasEndpoints).toHaveBeenCalledTimes(60_000 / CHAT_ENDPOINT_LOOK_INTERVAL_MS);
  });

  it("runs them on the slow beat when no chat app is connected", async () => {
    const { pacer, reconcile, seconds } = paced({ value: false });
    await seconds(120);
    expect(pacer.isConnected()).toBe(false);
    // Once at the start (before the first look answered), then once per slow beat.
    expect(reconcile).toHaveBeenCalledTimes(120_000 / CHAT_IDLE_RECONCILE_INTERVAL_MS);
  });

  it("is back on the one-second beat within a few seconds of a chat app being connected", async () => {
    const endpoints = { value: false as boolean | Error };
    const { pacer, reconcile, seconds } = paced(endpoints);
    await seconds(10);
    reconcile.mockClear();
    endpoints.value = true;
    await seconds(CHAT_ENDPOINT_LOOK_INTERVAL_MS / 1000);
    expect(pacer.isConnected()).toBe(true);
    // The lanes ran as soon as the endpoint was seen, without waiting for the slow beat.
    expect(reconcile).toHaveBeenCalled();
    reconcile.mockClear();
    await seconds(10);
    expect(reconcile).toHaveBeenCalledTimes(10);
  });

  it("slows down again after the last chat app is removed, and still runs to clear what it left", async () => {
    const endpoints = { value: true as boolean | Error };
    const { pacer, reconcile, seconds } = paced(endpoints);
    await seconds(10);
    endpoints.value = false;
    await seconds(CHAT_ENDPOINT_LOOK_INTERVAL_MS / 1000);
    expect(pacer.isConnected()).toBe(false);
    reconcile.mockClear();
    await seconds(CHAT_IDLE_RECONCILE_INTERVAL_MS / 1000);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("never skips the lanes because the database could not be asked", async () => {
    const endpoints = { value: new Error("connection refused") as boolean | Error };
    const { pacer, reconcile, seconds } = paced(endpoints);
    await seconds(20);
    expect(pacer.isConnected()).toBe(true);
    expect(reconcile).toHaveBeenCalledTimes(20);
  });

  it("does nothing once stopped, even when a look answers afterwards", async () => {
    let answer!: (found: boolean) => void;
    const reconcile = vi.fn();
    const pacer = createChatReconciliationPacer({
      hasEndpoints: () => new Promise<boolean>((resolve) => { answer = resolve; }),
      reconcile,
      now: () => 0,
    });
    pacer.tick();
    reconcile.mockClear();
    pacer.stop();
    answer(true);
    await pacer.drain();
    pacer.tick();
    expect(reconcile).not.toHaveBeenCalled();
  });
});
