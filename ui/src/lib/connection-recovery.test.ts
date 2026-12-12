import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, NETWORK_ERROR_MESSAGE } from "@/api/client";
import {
  ANSWERED_BUT_FAILING_LIMIT,
  isReachabilityError,
  reconnectRetryDelay,
  RECONNECT_CHECK_DELAYS_MS,
  retryWhileUnreachable,
  SERVER_BACK_EVENT,
  SERVER_ERROR_RETRIES,
  startConnectionRecovery,
  type ConnectionRecoveryDeps,
} from "./connection-recovery";

const offline = () => new ApiError(NETWORK_ERROR_MESSAGE, 0, null);

/** A board query whose server is away until `serverUp` is set. */
function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const state = { serverUp: false, fetches: 0 };
  const observer = new QueryObserver(queryClient, {
    queryKey: ["issues"],
    queryFn: async () => {
      state.fetches += 1;
      if (!state.serverUp) throw offline();
      return ["issue"];
    },
  });
  const unsubscribe = observer.subscribe(() => undefined);
  const target = new EventTarget();
  const checks = vi.fn(async () => state.serverUp);
  let visible = true;
  const deps: ConnectionRecoveryDeps = {
    checkServer: checks,
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    target: target as unknown as ConnectionRecoveryDeps["target"],
    isVisible: () => visible,
  };
  return {
    queryClient,
    state,
    observer,
    target,
    checks,
    deps,
    setVisible: (value: boolean) => { visible = value; },
    cleanup: () => { unsubscribe(); queryClient.clear(); },
  };
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe("isReachabilityError", () => {
  it("counts a request that never reached the server, a raw fetch failure and a server error", () => {
    expect(isReachabilityError(offline())).toBe(true);
    expect(isReachabilityError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isReachabilityError(new ApiError("database_unreachable", 503, null))).toBe(true);
  });

  it("never counts a real answer", () => {
    expect(isReachabilityError(new ApiError("Not found", 404, null))).toBe(false);
    expect(isReachabilityError(new ApiError("Unauthorized", 401, null))).toBe(false);
    expect(isReachabilityError(new Error("bad input"))).toBe(false);
  });

  it("retries only while unreachable, backing off to every 10 seconds", () => {
    expect(retryWhileUnreachable(50, offline())).toBe(true);
    expect(retryWhileUnreachable(50, new TypeError("Failed to fetch"))).toBe(true);
    expect(retryWhileUnreachable(0, new ApiError("Forbidden", 403, null))).toBe(false);
    // A server that answers with an error is asked a few times (it may be starting), then no more.
    expect(retryWhileUnreachable(0, new ApiError("database_unreachable", 503, null))).toBe(true);
    expect(retryWhileUnreachable(SERVER_ERROR_RETRIES, new ApiError("Internal server error", 500, null))).toBe(false);
    expect([0, 1, 2, 3, 4, 9].map(reconnectRetryDelay)).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
  });
});

describe("startConnectionRecovery", () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    vi.useFakeTimers();
    ctx = setup();
  });
  afterEach(() => {
    ctx.cleanup();
    vi.useRealTimers();
  });

  async function failFirst() {
    await vi.waitFor(() => expect(ctx.observer.getCurrentResult().status).toBe("error"));
  }

  it("makes a failed request again by itself once the server answers (no reopening the app)", async () => {
    const stop = startConnectionRecovery(ctx.queryClient, ctx.deps);
    await failFirst();
    expect(ctx.state.fetches).toBe(1);

    // Still away: checked again, nothing refetched.
    await vi.advanceTimersByTimeAsync(RECONNECT_CHECK_DELAYS_MS[0]);
    expect(ctx.checks).toHaveBeenCalledTimes(1);
    expect(ctx.state.fetches).toBe(1);

    ctx.state.serverUp = true;
    await vi.advanceTimersByTimeAsync(RECONNECT_CHECK_DELAYS_MS[1]);
    await settle();
    await vi.waitFor(() => expect(ctx.observer.getCurrentResult().data).toEqual(["issue"]));
    expect(ctx.observer.getCurrentResult().status).toBe("success");
    stop();
  });

  it("checks right away when the network comes back, not at the next tick", async () => {
    const stop = startConnectionRecovery(ctx.queryClient, ctx.deps);
    await failFirst();
    ctx.state.serverUp = true;

    ctx.target.dispatchEvent(new Event("online"));
    await settle();
    await vi.waitFor(() => expect(ctx.observer.getCurrentResult().status).toBe("success"));
    expect(ctx.checks).toHaveBeenCalledTimes(1);
    stop();
  });

  it("refetches at once when the Automa app says its server is back", async () => {
    const stop = startConnectionRecovery(ctx.queryClient, ctx.deps);
    await failFirst();
    ctx.state.serverUp = true;

    ctx.target.dispatchEvent(new Event(SERVER_BACK_EVENT));
    await settle();
    await vi.waitFor(() => expect(ctx.observer.getCurrentResult().status).toBe("success"));
    // The app already checked: the page doesn't ask the server first.
    expect(ctx.checks).not.toHaveBeenCalled();
    stop();
  });

  it("checks when the page is shown again", async () => {
    const stop = startConnectionRecovery(ctx.queryClient, ctx.deps);
    await failFirst();
    ctx.state.serverUp = true;
    ctx.setVisible(true);

    ctx.target.dispatchEvent(new Event("visibilitychange"));
    await settle();
    await vi.waitFor(() => expect(ctx.observer.getCurrentResult().status).toBe("success"));
    stop();
  });

  it("backs off while the server stays away, to one check every 10 seconds", async () => {
    const stop = startConnectionRecovery(ctx.queryClient, ctx.deps);
    await failFirst();
    const total = RECONNECT_CHECK_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) + 10_000 * 3;
    await vi.advanceTimersByTimeAsync(total);
    expect(ctx.checks).toHaveBeenCalledTimes(RECONNECT_CHECK_DELAYS_MS.length + 3);
    stop();
  });

  it("leaves a request that got a real answer alone", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryFn = vi.fn(async () => {
      throw new ApiError("Not found", 404, null);
    });
    const observer = new QueryObserver(queryClient, { queryKey: ["missing"], queryFn });
    const unsubscribe = observer.subscribe(() => undefined);
    const stop = startConnectionRecovery(queryClient, { ...ctx.deps, checkServer: async () => true });
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("error"));

    await vi.advanceTimersByTimeAsync(60_000);
    ctx.target.dispatchEvent(new Event("online"));
    ctx.target.dispatchEvent(new Event(SERVER_BACK_EVENT));
    await settle();
    expect(queryFn).toHaveBeenCalledTimes(1);
    stop();
    unsubscribe();
    queryClient.clear();
  });

  it("after a recovery, a failed page you already left does not keep the server checked", async () => {
    const stop = startConnectionRecovery(ctx.queryClient, ctx.deps);
    // A second page failed too, and was then left (no one on screen reads it).
    const left = new QueryObserver(ctx.queryClient, {
      queryKey: ["left-page"],
      queryFn: async () => {
        throw offline();
      },
    });
    const unsubscribeLeft = left.subscribe(() => undefined);
    await failFirst();
    await vi.waitFor(() => expect(left.getCurrentResult().status).toBe("error"));
    unsubscribeLeft();

    ctx.state.serverUp = true;
    ctx.target.dispatchEvent(new Event(SERVER_BACK_EVENT));
    await settle();
    await vi.waitFor(() => expect(ctx.observer.getCurrentResult().status).toBe("success"));
    // The page left behind is marked to load again when shown.
    expect(ctx.queryClient.getQueryCache().find({ queryKey: ["left-page"] })?.state.isInvalidated).toBe(true);

    // Nothing on screen waits on the server now: focus and network events ask it nothing.
    ctx.checks.mockClear();
    ctx.target.dispatchEvent(new Event("online"));
    ctx.target.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ctx.checks).not.toHaveBeenCalled();
    stop();
  });

  it("stops checking and listening once stopped", async () => {
    const stop = startConnectionRecovery(ctx.queryClient, ctx.deps);
    await failFirst();
    stop();
    ctx.state.serverUp = true;
    ctx.target.dispatchEvent(new Event("online"));
    ctx.target.dispatchEvent(new Event(SERVER_BACK_EVENT));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ctx.checks).not.toHaveBeenCalled();
    expect(ctx.state.fetches).toBe(1);
  });
});

describe("after the Automa app took this run's token", () => {
  it("asks again what was refused for want of the key, and leaves other failures alone", async () => {
    const { KEY_REFRESHED_EVENT } = await import("./automa-key-recovery");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let keyed = false;
    let fetches = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey: ["companies"],
      queryFn: async () => {
        fetches += 1;
        if (!keyed) throw new ApiError("Board access required", 403, null);
        return ["company"];
      },
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const target = new EventTarget();
    const stop = startConnectionRecovery(queryClient, {
      checkServer: async () => true,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      target: target as unknown as ConnectionRecoveryDeps["target"],
      isVisible: () => true,
    });
    try {
      await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("error"));
      expect(fetches).toBe(1);
      keyed = true;
      target.dispatchEvent(new Event(KEY_REFRESHED_EVENT));
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(["company"]));
      expect(fetches).toBe(2);
    } finally {
      stop();
      unsubscribe();
      queryClient.clear();
    }
  });
});

describe("a request the server answers with an error every time", () => {
  it("is not asked again forever while the health check answers: it backs off, then waits for the page to be shown again", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let fetches = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey: ["issues", "broken"],
      queryFn: async () => {
        fetches += 1;
        throw new ApiError("Internal server error", 500, null);
      },
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const target = new EventTarget();
    const checks = vi.fn(async () => true);
    const stop = startConnectionRecovery(queryClient, {
      checkServer: checks,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      target: target as unknown as ConnectionRecoveryDeps["target"],
      isVisible: () => true,
    });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // It used to be asked again every 2 seconds (301 times in 10 minutes).
    expect(fetches).toBe(1 + ANSWERED_BUT_FAILING_LIMIT);
    expect(checks).toHaveBeenCalledTimes(ANSWERED_BUT_FAILING_LIMIT);
    // The page shown again: asked once more.
    target.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(100);
    expect(fetches).toBe(2 + ANSWERED_BUT_FAILING_LIMIT);
    stop();
    unsubscribe();
    queryClient.clear();
    vi.useRealTimers();
  });

  it("keeps checking a real outage until the server answers, however long it takes", async () => {
    vi.useFakeTimers();
    const ctx = setup();
    const stop = startConnectionRecovery(ctx.queryClient, ctx.deps);
    await vi.waitFor(() => expect(ctx.observer.getCurrentResult().status).toBe("error"));
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(ctx.checks.mock.calls.length).toBeGreaterThan(150);
    ctx.state.serverUp = true;
    await vi.advanceTimersByTimeAsync(11_000);
    await vi.waitFor(() => expect(ctx.observer.getCurrentResult().data).toEqual(["issue"]));
    stop();
    ctx.cleanup();
    vi.useRealTimers();
  });
});
