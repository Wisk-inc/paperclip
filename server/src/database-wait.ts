/**
 * The first contact with PostgreSQL waits while it is still starting. After
 * a crash (or the phone restarting it) PostgreSQL refuses connections until
 * it has replayed its log: "connection refused", or "the database system is
 * starting up" (57P03). The server stopped at once on that, the launcher
 * started it again, and three quick stops sent Automa into a safe start
 * "because it kept stopping" although nothing was wrong.
 */

const STARTING_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "57P03"]);
const STARTING_MESSAGE = /the database system is (starting up|in recovery mode|not yet accepting connections)/i;

/** Whether an error says PostgreSQL is not up yet (rather than wrong settings or a real failure). */
export function isDatabaseStartingUp(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const { code, message, errors } = current as { code?: unknown; message?: unknown; errors?: unknown };
    if (typeof code === "string" && STARTING_CODES.has(code)) return true;
    if (typeof message === "string" && STARTING_MESSAGE.test(message)) return true;
    // An AggregateError (one per address tried) is "starting" when every attempt was.
    if (Array.isArray(errors) && errors.length > 0 && errors.every((inner) => isDatabaseStartingUp(inner))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Runs `work`, and again every `delayMs` while PostgreSQL is still starting, for up to `timeoutMs`. */
export async function retryWhileDatabaseStarts<T>(
  work: () => Promise<T>,
  options: {
    timeoutMs?: number;
    delayMs?: number;
    onWait?: (attempt: number, error: unknown) => void;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const delayMs = options.delayMs ?? 2_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (!isDatabaseStartingUp(error) || now() + delayMs > deadline) throw error;
      options.onWait?.(attempt, error);
      await sleep(delayMs);
    }
  }
}
