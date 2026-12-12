import { automaNative } from "@/lib/automa-native";

/**
 * Automa on a phone is locked to the Automa app. From 1.9.23 the app's cookie
 * holds a token for one run of the server, not the app key itself: a cookie
 * that reaches a program on the port after Automa stopped opens nothing. So
 * after Automa restarts, the page's token is from the run before, and the
 * server says so on its answer (this header). The page then asks the app to
 * check the server again and take this run's token, and makes the request
 * again once the app says it has (this event).
 */
export const LOCAL_SECRET_STALE_HEADER = "x-automa-key";
/** MainActivity dispatches it by this exact name once the page's token is this run's. */
export const KEY_REFRESHED_EVENT = "automa:key-refreshed";

/** How long a request waits for the app before it gives up and reports the refusal. */
export const KEY_REFRESH_WAIT_MS = 15_000;

export interface AutomaKeyRecoveryDeps {
  /** Asks the app for a fresh token; false when this page is not in the app (or the app is too old). */
  askApp: () => boolean;
  target: Pick<Window, "addEventListener" | "removeEventListener">;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

function defaultDeps(): AutomaKeyRecoveryDeps {
  return {
    askApp: () => automaNative.appKeyMissing(),
    target: window,
    setTimer: (callback, ms) => window.setTimeout(callback, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
  };
}

/** Whether [response] refused this page because its token is from an earlier run of the server. */
export function isStaleKeyResponse(response: Pick<Response, "status" | "headers">): boolean {
  if (response.status !== 401 && response.status !== 403) return false;
  return response.headers?.get?.(LOCAL_SECRET_STALE_HEADER) === "stale";
}

export interface AutomaKeyRecovery {
  /**
   * For a refusal over a stale token: asks the app once (every request that
   * meets one meanwhile shares the wait) and resolves true once the page has
   * this run's token, false when it can't get one. Null for any other answer.
   */
  waitIfStale: (response: Pick<Response, "status" | "headers">) => Promise<boolean> | null;
}

export function createAutomaKeyRecovery(depsOverride?: AutomaKeyRecoveryDeps): AutomaKeyRecovery {
  let pending: Promise<boolean> | null = null;
  const deps = () => depsOverride ?? defaultDeps();

  const refresh = (): Promise<boolean> => {
    const { askApp, target, setTimer, clearTimer } = deps();
    return new Promise<boolean>((resolve) => {
      let timer: unknown = null;
      const finish = (refreshed: boolean) => {
        target.removeEventListener(KEY_REFRESHED_EVENT, onRefreshed);
        if (timer !== null) clearTimer(timer);
        resolve(refreshed);
      };
      const onRefreshed = () => finish(true);
      target.addEventListener(KEY_REFRESHED_EVENT, onRefreshed);
      timer = setTimer(() => finish(false), KEY_REFRESH_WAIT_MS);
      if (!askApp()) finish(false);
    });
  };

  return {
    waitIfStale(response) {
      if (!isStaleKeyResponse(response)) return null;
      pending ??= refresh().finally(() => {
        pending = null;
      });
      return pending;
    },
  };
}

export const automaKeyRecovery = createAutomaKeyRecovery();
