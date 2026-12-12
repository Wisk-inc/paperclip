import type { Query, QueryClient } from "@tanstack/react-query";
import { ApiError, isNetworkError } from "@/api/client";
import { KEY_REFRESHED_EVENT } from "@/lib/automa-key-recovery";

/**
 * The Automa Android app sends this to the page when its server answers again
 * after it did not (the network came back, or Automa on the phone finished
 * restarting). MainActivity dispatches it by this exact name.
 */
export const SERVER_BACK_EVENT = "automa:server-back";

/** How long a lost connection waits between checks of the server, growing to the last. */
export const RECONNECT_CHECK_DELAYS_MS = [2_000, 4_000, 8_000, 10_000] as const;

/**
 * A request that failed for want of the server: it never reached it
 * (offline, refused, Automa restarting), or the server answered that it is
 * not able to serve right now (a 5xx while its database starts).
 */
export function isReachabilityError(error: unknown): boolean {
  if (isNetworkError(error)) return true;
  if (error instanceof ApiError) return error.status >= 500;
  // A raw fetch outside the API client: the browser's "Failed to fetch".
  return error instanceof TypeError;
}

/** How often a request the server answered with an error (a 5xx) is asked again by itself: a server
 * still starting answers within about half a minute; one that keeps failing is not asked forever. */
export const SERVER_ERROR_RETRIES = 6;

/** A failure that never reached the server (offline, refused, a raw fetch's "Failed to fetch"). */
export function neverReachedServer(error: unknown): boolean {
  return isNetworkError(error) || (!(error instanceof ApiError) && error instanceof TypeError);
}

/** React Query retry rule: keep asking while the server can't be reached; a 5xx a few times; never on a real answer. */
export function retryWhileUnreachable(failureCount: number, error: unknown): boolean {
  if (neverReachedServer(error)) return true;
  return isReachabilityError(error) && failureCount < SERVER_ERROR_RETRIES;
}

/**
 * How many times in a row the server's health check may answer while what failed fails
 * again before it is taken for that request's own error: it is then no longer asked
 * again by itself (it was, every 2 seconds, for as long as the page was open), only
 * when the page is shown again, the network comes back or the app says its server is back.
 */
export const ANSWERED_BUT_FAILING_LIMIT = 3;

/** The wait before retry `attempt` (0-based): 1 s, 2 s, 4 s, 8 s, then every 10 s. */
export function reconnectRetryDelay(attempt: number): number {
  return Math.min(1_000 * 2 ** attempt, 10_000);
}

/** A query whose last try failed because the server could not be reached. */
export function failedToReachServer(query: Query): boolean {
  return query.state.status === "error" && isReachabilityError(query.state.error);
}

export interface ConnectionRecoveryDeps {
  /** Checks the server; resolves true once it answers. */
  checkServer: () => Promise<boolean>;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  target: Pick<Window, "addEventListener" | "removeEventListener">;
  isVisible: () => boolean;
}

function defaultDeps(): ConnectionRecoveryDeps {
  return {
    checkServer: async () => {
      try {
        const response = await fetch("/api/health", {
          credentials: "include",
          cache: "no-store",
          headers: { Accept: "application/json" },
        });
        return response.ok;
      } catch {
        return false;
      }
    },
    setTimer: (callback, ms) => window.setTimeout(callback, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
    target: window,
    isVisible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
  };
}

/**
 * Brings the board back by itself after the connection drops. Requests that
 * failed for want of the server used to stay failed ("Failed to fetch") until
 * the app was reopened. Now, once one fails, the server is checked every few
 * seconds, and the moment it answers (or the network comes back, the page is
 * shown again, or the Automa app says its server is back) every request that
 * failed that way is made again. Returns a function that stops it.
 */
export function startConnectionRecovery(
  queryClient: QueryClient,
  deps: ConnectionRecoveryDeps = defaultDeps(),
): () => void {
  let stopped = false;
  let timer: unknown = null;
  let attempt = 0;
  let checking = false;
  // Health checks in a row that answered while what failed went on failing (see ANSWERED_BUT_FAILING_LIMIT).
  let answeredButFailing = 0;

  // What still waits on the server: a failed query on screen, or one off screen
  // not yet marked to load again when shown (recover() marks those).
  const waitsOnServer = (query: Query) =>
    failedToReachServer(query) && (query.getObserversCount() > 0 || !query.state.isInvalidated);
  const hasFailedQueries = () => queryClient.getQueryCache().findAll({ predicate: waitsOnServer }).length > 0;

  const cancelTimer = () => {
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
  };

  const recover = () => {
    cancelTimer();
    // The wait keeps growing (it used to start again at 2 seconds each time): a request that fails
    // again once the server answers is asked less and less often, then not by itself.
    // Only what is on screen is fetched now; the rest is fetched when shown.
    void queryClient.refetchQueries({ predicate: failedToReachServer, type: "active" });
    queryClient
      .getQueryCache()
      .findAll({ predicate: failedToReachServer, type: "inactive" })
      .forEach((query) => query.invalidate());
  };

  const schedule = () => {
    if (stopped || timer !== null || checking || answeredButFailing >= ANSWERED_BUT_FAILING_LIMIT) return;
    const delay = RECONNECT_CHECK_DELAYS_MS[Math.min(attempt, RECONNECT_CHECK_DELAYS_MS.length - 1)]!;
    attempt += 1;
    timer = deps.setTimer(() => {
      timer = null;
      void check();
    }, delay);
  };

  const check = async () => {
    if (stopped || checking) return;
    if (!hasFailedQueries()) {
      attempt = 0;
      answeredButFailing = 0;
      return;
    }
    checking = true;
    let answered = false;
    try {
      answered = await deps.checkServer();
    } finally {
      checking = false;
    }
    if (stopped) return;
    if (answered) {
      answeredButFailing += 1;
      recover();
    } else {
      // A real outage: checked until the server answers, however long that takes.
      answeredButFailing = 0;
      schedule();
    }
  };

  // Something says the connection may be back: check now, not at the next tick.
  const checkNow = () => {
    if (stopped || !hasFailedQueries()) return;
    cancelTimer();
    void check();
  };

  const onVisibility = () => {
    if (deps.isVisible()) checkNow();
  };

  // The app saw its server answer: no need to ask again.
  const onServerBack = () => {
    if (!stopped && hasFailedQueries()) recover();
  };

  // The app has this run's token now (Automa restarted): what it refused for
  // want of it (a 401 or 403) is asked again, on screen now and the rest when shown.
  const refusedForKey = (query: Query) =>
    query.state.status === "error" && query.state.error instanceof ApiError && (query.state.error.status === 401 || query.state.error.status === 403);
  const onKeyRefreshed = () => {
    if (stopped) return;
    void queryClient.refetchQueries({ predicate: refusedForKey, type: "active" });
    queryClient.getQueryCache().findAll({ predicate: refusedForKey, type: "inactive" }).forEach((query) => query.invalidate());
  };

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (stopped || event.type !== "updated") return;
    if (event.action.type === "success") {
      // All of it came back: a later failure starts from the first wait again.
      if (!hasFailedQueries()) {
        attempt = 0;
        answeredButFailing = 0;
      }
      return;
    }
    if (event.action.type !== "error") return;
    if (failedToReachServer(event.query)) schedule();
  });

  deps.target.addEventListener("online", checkNow);
  deps.target.addEventListener("focus", checkNow);
  deps.target.addEventListener("pageshow", checkNow);
  deps.target.addEventListener("visibilitychange", onVisibility);
  deps.target.addEventListener(SERVER_BACK_EVENT, onServerBack);
  deps.target.addEventListener(KEY_REFRESHED_EVENT, onKeyRefreshed);
  // Failures from before this started (the very first requests) count too.
  if (hasFailedQueries()) schedule();

  return () => {
    stopped = true;
    cancelTimer();
    unsubscribe();
    deps.target.removeEventListener("online", checkNow);
    deps.target.removeEventListener("focus", checkNow);
    deps.target.removeEventListener("pageshow", checkNow);
    deps.target.removeEventListener("visibilitychange", onVisibility);
    deps.target.removeEventListener(SERVER_BACK_EVENT, onServerBack);
    deps.target.removeEventListener(KEY_REFRESHED_EVENT, onKeyRefreshed);
  };
}
