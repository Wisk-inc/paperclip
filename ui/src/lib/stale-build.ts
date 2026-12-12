/**
 * A page left open across an update of Automa asks for code files of the build it
 * started with, which the update replaced: App Studio, Terminals or the Inspector
 * then failed to open ("Failed to fetch dynamically imported module") until the page
 * was reloaded by hand. The page now reloads itself once to the new build instead,
 * and does not do so again for a minute, so a real outage is not a reload loop.
 */

const RELOADED_AT = "automa.staleBuild.reloadedAt";
const RELOAD_PAUSE_MS = 60_000;

/** An error that says a code file of this build could not be loaded. */
export function isStaleBuildError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Failed to load module script/i.test(
    message,
  );
}

interface StaleBuildDeps {
  reload: () => void;
  now: () => number;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
}

function defaultDeps(): StaleBuildDeps {
  let storage: StaleBuildDeps["storage"] = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  return { reload: () => window.location.reload(), now: () => Date.now(), storage };
}

/** Reloads the page to the new build, unless it did so less than a minute ago. True when it reloads. */
export function reloadForNewBuild(deps: StaleBuildDeps = defaultDeps()): boolean {
  const now = deps.now();
  let last = 0;
  try {
    last = Number(deps.storage?.getItem(RELOADED_AT) ?? 0) || 0;
  } catch {
    last = 0;
  }
  if (now - last < RELOAD_PAUSE_MS) return false;
  try {
    deps.storage?.setItem(RELOADED_AT, String(now));
  } catch {
    // Storage blocked: reloaded all the same (a second failure within the minute then shows the error).
  }
  deps.reload();
  return true;
}

/**
 * Loads a page's code; when the file is one of a build that is gone, reloads to the new
 * build (and waits for the reload) instead of failing. Any other failure is passed on.
 */
export async function loadPage<T>(load: () => Promise<T>, deps?: StaleBuildDeps): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (isStaleBuildError(error) && reloadForNewBuild(deps)) return new Promise<T>(() => undefined);
    throw error;
  }
}

/** Vite's own signal that a file a page needs could not be preloaded: handled the same way. */
export function listenForStaleBuild(target: Pick<Window, "addEventListener"> = window, deps?: StaleBuildDeps) {
  target.addEventListener("vite:preloadError", (event) => {
    if (reloadForNewBuild(deps)) event.preventDefault();
  });
}
