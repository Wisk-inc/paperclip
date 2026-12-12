/**
 * Bridge to the Automa Android app.
 *
 * When the board runs inside the Automa app, the native shell injects
 * `window.AutomaNative`. It gives the page what a browser tab cannot have:
 * a stable device identity, a folder the person chose to share (read through
 * the Android storage picker, never the whole disk), and files handed to the
 * app from the system share sheet. File bytes never cross the bridge as
 * strings: the app serves them on a same-origin URL that it intercepts
 * locally, so the page reads them with `fetch` and uploads them with the
 * ordinary API client.
 *
 * Android injects the bridge into every frame of the WebView, sandboxed
 * Studio previews included, so each call carries the page key the app hands
 * only to its own pages (`window.__automaKey`); the app refuses calls without
 * it.
 *
 * In a regular browser `window.AutomaNative` is absent and every helper here
 * returns `null`, so callers fall back to browser behavior.
 */

import type { DeviceSharedIndexEntry } from "@paperclipai/shared";

export interface AutomaNativeInfo {
  clientKey: string;
  deviceName: string;
  platform: "android";
  appVersion: string;
  /** When the APK was built (ISO time); missing on apps before 1.7.0. */
  buildTime?: string;
  sdkInt: number;
}

export interface AutomaSharedFolderListing {
  name: string;
  entries: DeviceSharedIndexEntry[];
  truncated: boolean;
}

export interface AutomaIncomingShare {
  id: string;
  name: string;
  byteSize: number | null;
  contentType: string | null;
  /** Same-origin URL the app serves the shared bytes on. */
  url: string;
}

/** An app installed on the phone, as the App Inspector picker shows it. */
export interface AutomaInstalledApp {
  package: string;
  label: string;
  versionName: string | null;
  /** Where Android keeps the base APK; readable by Termux on the same phone. */
  sourceDir: string;
  /** Split APKs installed beside the base (Play Store apps often have some). */
  splitCount: number;
  sizeBytes: number;
  /** A preinstalled system app that was never updated. */
  system: boolean;
  updatedAt: number;
  /** Same-origin URLs the app serves the icon (PNG) and the base APK on. */
  iconUrl: string;
  apkUrl: string;
}

/** The raw methods the Android shell exposes through `addJavascriptInterface`; `key` is the page key. */
interface AutomaNativeRaw {
  getInfo(key: string): string;
  getSharedFolder(key: string): string;
  pickSharedFolder(key: string, callId: string): void;
  /** 1.9.6+: shares a folder with one organization on this server. */
  pickSharedFolderFor?(key: string, callId: string, companyId: string): void;
  /** 1.9.6+: gives a folder shared before organizations were kept to `companyId`; returns the folder. */
  claimSharedFolder?(key: string, companyId: string): string;
  clearSharedFolder(key: string): void;
  listSharedFolder(key: string, callId: string): void;
  sharedFileUrl(key: string, path: string): string;
  getIncomingShares(key: string): string;
  clearIncomingShares(key: string): void;
  /** 1.9.6+: drops one share and its copy. */
  removeIncomingShare?(key: string, id: string): void;
  /** 1.9.6+: this phone is registered on this server as `deviceId` (its pushes come from here). */
  rememberPushDevice?(key: string, deviceId: string): void;
  setDarkTheme?(key: string, dark: boolean): void;
  /** 1.9.14+: the person's language choice, "auto" or a code ("es", "zh-TW"), for the app's connect screen and own screens. */
  setLanguage?(key: string, language: string): void;
  /** Plays a system haptic (`tick`, `thud`, `success`, `warning`); honors the phone's touch-feedback setting. */
  haptic?(key: string, kind: string): void;
  /** The board found this Automa locked and itself without the key: the app re-applies the keys it holds. */
  appKeyMissing?(key: string): void;
  /** `{ enabled, user }` for the app's Firebase "Continue with Google" account. */
  getAuthState?(key: string): string;
  /** Resolves `{ ok, idToken }` with a Firebase ID token, signing in with Google first when needed. */
  firebaseIdToken?(key: string, callId: string): void;
  /** This phone's Firebase Cloud Messaging token, or "" when push is not set up. */
  pushToken?(key: string): string;
  /** Signs the app's Google account out on this phone. */
  signOut?(key: string): void;
  /** Shows the connect screen (sign in again, or pick another server). */
  openConnectScreen?(key: string): void;
  /** Resolves `{ ok, apps }`: the phone's launchable apps (App Inspector). */
  listInstalledApps?(key: string, callId: string): void;
  /** Shows an Android notification; tapping it opens `path` in the board. A newer one with the same `tag` replaces it. */
  notify?(key: string, title: string, body: string, path: string, tag: string): void;
  /** Whether a notification would show (permission granted, notifications on). */
  canNotify?(key: string): boolean;
  /** Android 13+: asks for the notification permission. */
  requestNotifications?(key: string): void;
  /** 1.9.12+: runs `automa troubleshoot` in Termux; resolves `{ ok, output, problems }` or `{ ok, pending }`. */
  runTroubleshooter?(key: string, callId: string): void;
  /** 1.9.12+: whether this page may run the troubleshooter (Automa on this phone, Termux installed). */
  canTroubleshoot?(key: string): boolean;
}

/** The troubleshooter's answer: its report, and whether it found problems that need the person. */
export interface AutomaTroubleshootReport {
  output: string;
  problems: boolean;
  /** Termux took too long to answer: it is still running there. */
  pending: boolean;
}

export interface AutomaAppAccount {
  uid: string;
  name: string | null;
  email: string | null;
  photoUrl: string | null;
}

declare global {
  interface Window {
    AutomaNative?: AutomaNativeRaw;
    /** The page key the app injects into its own pages before any script runs. */
    __automaKey?: string;
    __automaNative?: { resolve: (callId: string, payload: string) => void };
  }
}

/**
 * What the Automa app answers when it could not do what the board asked
 * (AutomaBridge.kt and MainActivity.kt write them in English). The board shows
 * them as they come; listed here, they are among the board's own words, so the
 * board shows them in the person's language like the rest of its text.
 * mobile/android/scripts/sync-translations.test.mjs keeps this list and the
 * app's code in step.
 */
/**
 * The Automa app sends this when the phone's shared folder changed without
 * the page asking: a pick that finished after Android ended the app (the
 * page that asked was gone). MainActivity dispatches it by this exact name.
 */
export const SHARED_FOLDER_EVENT = "automa:shared-folder";

export const NATIVE_ERRORS = [
  "Not available on this page",
  "Pick an organization first",
  "No folder is shared",
  "Could not list the apps on this phone",
  "No folder was chosen",
  "Android did not grant access to that folder",
  "Replaced by a newer request",
  "This device has no folder picker",
  "Google sign-in failed",
  "Not signed in",
  "Sign in with Google needs an https:// address for a server outside your network.",
  "Could not send the setup to Termux",
  "Install Termux first (from F-Droid), then set up Automa in it.",
  "Install Termux first.",
  "Automa in Termux is older than this app. In the setup screen tap Send to Termux, then run automa update in Termux.",
  "Android did not let Automa reach Termux. Open Termux and run: automa run",
  "Automa isn't set up in Termux yet. Follow \"Run Automa on this phone\" below.",
  "Termux couldn't start Automa.",
  "Termux couldn't start Automa: {0}",
  "Termux needs one setting before Automa can start it: allow-external-apps.",
  "Automa can't do that for you without that permission. Open Termux and run: automa {0}",
] as const;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
const pending = new Map<string, Pending>();
let callCounter = 0;

function pageKey(): string {
  return typeof window !== "undefined" && typeof window.__automaKey === "string" ? window.__automaKey : "";
}

function ensureResolver() {
  if (typeof window === "undefined" || window.__automaNative) return;
  window.__automaNative = {
    resolve(callId, payload) {
      const entry = pending.get(callId);
      if (!entry) return;
      pending.delete(callId);
      try {
        const parsed = JSON.parse(payload) as { ok?: boolean; error?: string };
        if (parsed && parsed.ok === false) entry.reject(new Error(parsed.error ?? "The Automa app could not finish that"));
        else entry.resolve(parsed);
      } catch {
        entry.reject(new Error("The Automa app sent an unreadable reply"));
      }
    },
  };
}

function callAsync<T>(invoke: (raw: AutomaNativeRaw, key: string, callId: string) => void): Promise<T> {
  const raw = rawBridge();
  if (!raw) return Promise.reject(new Error("Not running inside the Automa app"));
  ensureResolver();
  callCounter += 1;
  const callId = `call-${Date.now()}-${callCounter}`;
  return new Promise<T>((resolve, reject) => {
    pending.set(callId, { resolve: resolve as (value: unknown) => void, reject });
    try {
      invoke(raw, pageKey(), callId);
    } catch (error) {
      pending.delete(callId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function rawBridge(): AutomaNativeRaw | null {
  if (typeof window === "undefined") return null;
  const raw = window.AutomaNative;
  return raw && typeof raw.getInfo === "function" ? raw : null;
}

function parseJson<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export function isAutomaApp(): boolean {
  return rawBridge() !== null;
}

export const automaNative = {
  info(): AutomaNativeInfo | null {
    const raw = rawBridge();
    return raw ? parseJson<AutomaNativeInfo>(raw.getInfo(pageKey())) : null;
  },
  /**
   * The phone's shared folder, if this server may use it. `companyId` names
   * the organization it was shared with (null when shared before 1.9.6, or
   * undefined from an app too old to keep it).
   */
  sharedFolder(): { name: string; companyId?: string | null } | null {
    const raw = rawBridge();
    return raw ? parseJson<{ name: string; companyId?: string | null }>(raw.getSharedFolder(pageKey())) : null;
  },
  /** True when this app keeps which organization the shared folder belongs to (1.9.6 and newer). */
  sharedFolderKnowsOrganization(): boolean {
    return typeof rawBridge()?.pickSharedFolderFor === "function";
  },
  pickSharedFolder(companyId?: string): Promise<{ name: string }> {
    return callAsync((raw, key, callId) => {
      if (companyId && raw.pickSharedFolderFor) raw.pickSharedFolderFor(key, callId, companyId);
      else raw.pickSharedFolder(key, callId);
    });
  },
  claimSharedFolder(companyId: string): { name: string; companyId?: string | null } | null {
    const raw = rawBridge();
    if (!raw?.claimSharedFolder) return null;
    return parseJson<{ name: string; companyId?: string | null }>(raw.claimSharedFolder(pageKey(), companyId));
  },
  clearSharedFolder() {
    rawBridge()?.clearSharedFolder(pageKey());
  },
  listSharedFolder(): Promise<AutomaSharedFolderListing> {
    return callAsync((raw, key, callId) => raw.listSharedFolder(key, callId));
  },
  /** Read one file from the shared folder as a Blob. */
  async readSharedFile(path: string): Promise<Blob> {
    const raw = rawBridge();
    if (!raw) throw new Error("Not running inside the Automa app");
    const url = raw.sharedFileUrl(pageKey(), path);
    if (!url) throw new Error("The Automa app refused the file");
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(res.status === 404 ? `${path} is no longer in the shared folder` : "Could not read the file");
    return res.blob();
  },
  incomingShares(): AutomaIncomingShare[] {
    const raw = rawBridge();
    return (raw ? parseJson<AutomaIncomingShare[]>(raw.getIncomingShares(pageKey())) : null) ?? [];
  },
  clearIncomingShares() {
    rawBridge()?.clearIncomingShares(pageKey());
  },
  /** Tells the app which server registration `deviceId` is, so it can tell where a notification came from. */
  rememberPushDevice(deviceId: string) {
    const raw = rawBridge();
    raw?.rememberPushDevice?.(pageKey(), deviceId);
  },
  /**
   * Drops the shares [ids] (the ones this page listed): a share that arrived
   * after the page listed its shares stays. An app that can only clear them
   * all (before 1.9.6) clears them all.
   */
  discardIncomingShares(ids: string[]): void {
    const raw = rawBridge();
    if (!raw) return;
    if (!raw.removeIncomingShare) {
      raw.clearIncomingShares(pageKey());
      return;
    }
    for (const id of ids) raw.removeIncomingShare(pageKey(), id);
  },
  /** Drops one share; false when this app can only clear them all. */
  removeIncomingShare(id: string): boolean {
    const raw = rawBridge();
    if (!raw?.removeIncomingShare) return false;
    raw.removeIncomingShare(pageKey(), id);
    return true;
  },
  setDarkTheme(dark: boolean) {
    rawBridge()?.setDarkTheme?.(pageKey(), dark);
  },
  /** Tells the app the person's language choice ("auto" or a code); apps before 1.9.14 keep the phone's. */
  setLanguage(language: string) {
    rawBridge()?.setLanguage?.(pageKey(), language);
  },
  /** Posts an Android notification that opens `path`; false when this app build has no notifications. */
  notify(input: { title: string; body?: string; path: string; tag?: string }): boolean {
    const raw = rawBridge();
    if (!raw?.notify) return false;
    raw.notify(pageKey(), input.title, input.body ?? "", input.path, input.tag ?? input.path);
    return true;
  },
  /** Null when this app build cannot tell (older than notifications from the page). */
  canNotify(): boolean | null {
    const raw = rawBridge();
    return raw?.canNotify ? raw.canNotify(pageKey()) : null;
  },
  requestNotifications() {
    rawBridge()?.requestNotifications?.(pageKey());
  },
  /** The app's Google account (Firebase), when this build has Firebase set up. */
  account(): { enabled: boolean; user: AutomaAppAccount | null } | null {
    const raw = rawBridge();
    if (!raw?.getAuthState) return null;
    return parseJson<{ enabled: boolean; user: AutomaAppAccount | null }>(raw.getAuthState(pageKey()));
  },
  /** A Firebase ID token for the server's "Continue with Google" sign-in. */
  firebaseIdToken(): Promise<string> {
    return callAsync<{ idToken: string }>((raw, key, callId) => {
      if (!raw.firebaseIdToken) throw new Error("This version of the Automa app cannot sign in with Google");
      raw.firebaseIdToken(key, callId);
    }).then((reply) => reply.idToken);
  },
  /** This phone's push token, or null outside the app or before Firebase hands one out. */
  pushToken(): string | null {
    const token = rawBridge()?.pushToken?.(pageKey()) ?? "";
    return token.length > 0 ? token : null;
  },
  /** Signs the phone's Google account out of the app; the connect screen then asks to sign in again. */
  signOutOfGoogle(): boolean {
    const raw = rawBridge();
    if (!raw?.signOut) return false;
    raw.signOut(pageKey());
    return true;
  },
  /**
   * Tells the app this Automa is locked and the page has no key. The app
   * re-applies a key it holds (or one Termux handed over) and reloads, or
   * opens its connect screen with instructions. False outside the app or in
   * an app too old to know the call.
   */
  appKeyMissing(): boolean {
    const raw = rawBridge();
    if (!raw?.appKeyMissing) return false;
    raw.appKeyMissing(pageKey());
    return true;
  },
  /** Leaves this server for the app's connect screen. False outside the app. */
  openConnectScreen(): boolean {
    const raw = rawBridge();
    if (!raw?.openConnectScreen) return false;
    raw.openConnectScreen(pageKey());
    return true;
  },
  /** True when this app build can list the phone's apps (1.8.0 and newer). */
  canListInstalledApps(): boolean {
    return typeof rawBridge()?.listInstalledApps === "function";
  },
  /** The phone's launchable apps, with names, icons and APK locations. */
  installedApps(): Promise<AutomaInstalledApp[]> {
    return callAsync<{ apps: AutomaInstalledApp[] }>((raw, key, callId) => {
      if (!raw.listInstalledApps) throw new Error("Update the Automa app to pick apps from this phone");
      raw.listInstalledApps(key, callId);
    }).then((reply) => reply.apps ?? []);
  },
  /** Whether the troubleshooter can run from here: the Automa app (1.9.12+) on Automa on this phone. */
  canTroubleshoot(): boolean {
    const raw = rawBridge();
    if (typeof raw?.runTroubleshooter !== "function" || typeof raw.canTroubleshoot !== "function") return false;
    return raw.canTroubleshoot(pageKey()) === true;
  },
  /** Runs `automa troubleshoot` in Termux (it fixes what it safely can) and resolves its report. */
  troubleshoot(): Promise<AutomaTroubleshootReport> {
    return callAsync<{ output?: string; problems?: boolean; pending?: boolean }>((raw, key, callId) => {
      if (!raw.runTroubleshooter) throw new Error("Update the Automa app to troubleshoot from here");
      raw.runTroubleshooter(key, callId);
    }).then((reply) => ({ output: reply.output ?? "", problems: reply.problems === true, pending: reply.pending === true }));
  },
  /** Returns false when the app build has no haptic bridge, so callers can fall back. */
  haptic(kind: string): boolean {
    const raw = rawBridge();
    if (!raw?.haptic) return false;
    raw.haptic(pageKey(), kind);
    return true;
  },
};
