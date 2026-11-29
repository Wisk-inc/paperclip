/**
 * How often the chat lanes run.
 *
 * The lanes (provider runtimes, deliveries, publications, GitHub webhook
 * recovery, run milestones, Slack receipts and session status) move work for
 * connected chat apps: every row they read belongs to a chat endpoint. They ran
 * once a second on every instance, connected or not, which on an instance with
 * no chat app is about 27 database queries a second for nothing. A server
 * hardly notices; a phone runs its processor and database all day for it.
 *
 * With no endpoint the lanes run on a slow beat instead (they still clear what
 * a removed endpoint left behind), and a cheap look for a first endpoint
 * brings the one-second beat back within a few seconds of a chat app being
 * connected. A look that fails counts as "connected": nothing is ever skipped
 * because the database could not be asked.
 */
export const CHAT_IDLE_RECONCILE_INTERVAL_MS = 30_000;
export const CHAT_ENDPOINT_LOOK_INTERVAL_MS = 5_000;

export function createChatReconciliationPacer(input: {
  /** Whether any chat endpoint exists on this instance. */
  hasEndpoints: () => Promise<boolean>;
  /** Starts every lane (each is single-flight on its own). */
  reconcile: () => void;
  now?: () => number;
  idleIntervalMs?: number;
  lookIntervalMs?: number;
}) {
  const now = input.now ?? Date.now;
  const idleIntervalMs = input.idleIntervalMs ?? CHAT_IDLE_RECONCILE_INTERVAL_MS;
  const lookIntervalMs = input.lookIntervalMs ?? CHAT_ENDPOINT_LOOK_INTERVAL_MS;
  // Until the first look answers, the lanes run as they always did.
  let connected = true;
  let looking: Promise<void> | null = null;
  let lookedAt = Number.NEGATIVE_INFINITY;
  let reconciledAt = Number.NEGATIVE_INFINITY;
  let stopped = false;

  const reconcile = () => {
    reconciledAt = now();
    input.reconcile();
  };

  const look = () => {
    if (looking) return;
    lookedAt = now();
    looking = input
      .hasEndpoints()
      .catch(() => true)
      .then((found) => {
        if (stopped) return;
        const first = found && !connected;
        connected = found;
        // A chat app was just connected: do not wait for the next beat.
        if (first) reconcile();
      })
      .finally(() => {
        looking = null;
      });
  };

  return {
    /** Called on the one-second beat. */
    tick() {
      if (stopped) return;
      if (now() - lookedAt >= lookIntervalMs) look();
      if (connected || now() - reconciledAt >= idleIntervalMs) reconcile();
    },
    /** Whether the lanes are on the one-second beat. */
    isConnected: () => connected,
    stop() {
      stopped = true;
    },
    async drain() {
      await looking;
    },
  };
}
