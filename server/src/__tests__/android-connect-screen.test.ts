// @vitest-environment jsdom
/**
 * The Android app's connect screen (mobile/android/app/src/main/assets/connect)
 * while it waits for Automa on the phone: the real page and script, with a
 * stand-in for the app's bridge that answers each connect try in turn.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// From this file's own path (in a jsdom test, URL is jsdom's, which Node's
// fileURLToPath does not take).
const CONNECT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "mobile", "android", "app", "src", "main", "assets", "connect");
const html = fs.readFileSync(path.join(CONNECT, "index.html"), "utf8");
const script = fs.readFileSync(path.join(CONNECT, "connect.js"), "utf8");

type Reply = Record<string, unknown>;
const SILENT: Reply = {
  ok: false,
  silent: true,
  error: "Nothing answers on this phone at 127.0.0.1:3100. Start Automa in Termux (see \"Run Automa on this phone\").",
};
const starting = (extra: Reply = {}): Reply => ({
  ok: false,
  starting: true,
  error: "Automa on this phone is still starting. Try again in a moment.",
  ...extra,
});
const READY: Reply = { ok: true, url: "http://127.0.0.1:3100", version: "1.9.10", locked: true, firstRun: false, signIn: false };

interface Page {
  connects: () => number;
  termuxStarts: () => number;
  /** How often the page asked Termux what is really running (`automa status --app`). */
  statusAsks: () => number;
  /** What the page asked of the app beyond connecting: safe starts, troubleshooter runs, copies, Termux opened. */
  asked: string[];
  click: (id: string) => void;
  /** Whether a button is off (a click on it does nothing). */
  disabled: (id: string) => boolean;
  text: (id: string) => string;
  hidden: (id: string) => boolean;
  stepState: (name: string) => string | null;
}

function load(
  replies: Reply[] | ((n: number) => Reply),
  state: Reply = {},
  /** The app's answers to Safe start and Troubleshoot (1.9.12 on), and how long Safe start takes. */
  tools: { safeStart?: Reply; troubleshoot?: Reply; safeStartMs?: number } = {},
  /**
   * Termux as the app reaches it (1.9.21 on): its answer to each start, its
   * answer to each "what is running?" (absent: an app without that question),
   * and whether Android may stop it in the background.
   */
  termux: { start?: (n: number) => Reply; status?: (n: number) => Reply; batteryRestricted?: () => boolean } = {},
): Page {
  document.documentElement.innerHTML = html.replace(/^<!doctype html>/i, "");
  window.history.replaceState(null, "", "/assets/connect/index.html?wait=1");
  let connects = 0;
  let termuxStarts = 0;
  let statusAsks = 0;
  const asked: string[] = [];
  const answer = (callId: string, reply: Reply, afterMs = 10) => {
    setTimeout(() => (window as any).__automaNative.resolve(callId, JSON.stringify(reply)), afterMs);
  };
  const next = (n: number): Reply => {
    if (typeof replies === "function") return replies(n);
    return replies[Math.min(n, replies.length - 1)]!;
  };
  (window as any).__automaKey = "page-key";
  (window as any).AutomaNative = {
    connect: (_key: string, _value: string, callId: string) => {
      answer(callId, next(connects));
      connects += 1;
    },
    getConnectState: () => JSON.stringify({
      serverUrl: "http://127.0.0.1:3100",
      recent: ["http://127.0.0.1:3100"],
      appVersion: "1.9.10",
      buildTime: "",
      phoneAddress: null,
      requested: null,
      waitFor: "http://127.0.0.1:3100",
      startedByRequest: true,
      ...state,
    }),
    isTermuxInstalled: () => true,
    termuxRunPermissionGranted: () => true,
    startAutomaInTermux: (_key: string, callId: string) => {
      answer(callId, termux.start?.(termuxStarts) ?? { ok: true, output: "Automa is starting (log: ~/.automa/server.log)." });
      termuxStarts += 1;
    },
    ...(termux.status
      ? {
          automaStatusInTermux: (_key: string, callId: string) => {
            answer(callId, termux.status!(statusAsks));
            statusAsks += 1;
          },
        }
      : {}),
    ...(termux.batteryRestricted
      ? {
          termuxBatteryRestricted: () => termux.batteryRestricted!(),
          allowTermuxInBackground: () => asked.push("allow termux in background"),
        }
      : {}),
    safeStartAutomaInTermux: (_key: string, callId: string) => {
      asked.push("safe start");
      answer(callId, tools.safeStart ?? { ok: true, output: "Automa is starting in safe mode (log: ~/.automa/server.log)." }, tools.safeStartMs);
    },
    runTroubleshooter: (_key: string, callId: string) => {
      asked.push("troubleshoot");
      answer(callId, tools.troubleshoot ?? { ok: true, output: "Summary\nNo problems found.", problems: false });
    },
    hasServerBundle: () => true,
    getAuthState: () => JSON.stringify({ enabled: false, user: null }),
    haptic: () => undefined,
    copyText: (_key: string, text: string) => asked.push(`copy ${text}`),
    openTermux: () => asked.push("open termux"),
  };
  new Function(script)();
  const el = (id: string) => document.getElementById(id)!;
  return {
    connects: () => connects,
    termuxStarts: () => termuxStarts,
    statusAsks: () => statusAsks,
    asked,
    click: (id) => el(id).click(),
    disabled: (id) => (el(id) as HTMLButtonElement).disabled,
    text: (id) => el(id).textContent ?? "",
    hidden: (id) => el(id).hidden,
    stepState: (name) => document.querySelector(`[data-step="${name}"]`)!.getAttribute("data-state"),
  };
}

// How long the page waits between tries, read from the page itself: a copy
// of the number here went stale when the page's changed, and seven of these
// tests then advanced the clock too little and failed.
const RETRY_MS = Number(/var RETRY_MS = (\d+);/.exec(script)![1]);

/** Lets the page take `tries` more tries (each: the reply, then the page's wait). */
async function tries(count: number) {
  for (let i = 0; i < count; i += 1) await vi.advanceTimersByTimeAsync(RETRY_MS + 10);
}

describe("the connect screen waiting for Automa on this phone", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Element.prototype.scrollIntoView = () => undefined;
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    delete (window as any).__automaConnectRequested;
  });

  it("says which step Automa is on and how long it has waited, then opens when Automa is ready", async () => {
    const page = load([
      SILENT,
      SILENT,
      starting({ step: "Checking assigned tasks", seconds: 40, stepSeconds: 3, stepNumber: 13, stepTotal: 23 }),
      starting({ step: "Releasing stale task locks", seconds: 44, stepSeconds: 1, stepNumber: 17, stepTotal: 23 }),
      READY,
    ]);
    await vi.advanceTimersByTimeAsync(20);
    expect(page.hidden("wait")).toBe(false);
    expect(page.text("wait-status")).toBe("Waiting for Automa on this phone to answer…");
    expect(page.stepState("answer")).toBe("active");

    await tries(2);
    expect(page.text("wait-status")).toBe("Automa is starting up: checking assigned tasks…");
    expect(page.stepState("answer")).toBe("done");
    expect(page.stepState("ready")).toBe("active");
    expect(page.text("wait-time")).toMatch(/^Waiting \d+ s · step 13 of 23$/);

    await tries(1);
    expect(page.text("wait-status")).toBe("Automa is starting up: releasing stale task locks…");
    expect(page.text("wait-time")).toContain("step 17 of 23");

    await tries(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(page.hidden("wait")).toBe(true);
    expect(page.hidden("connected")).toBe(false);
    expect(page.text("connected-title")).toBe("Automa is running on this phone");
  });

  it("keeps waiting while Automa says it is starting, however long (no 100-try limit)", async () => {
    const page = load(() => starting({ step: "Resuming waiting work", seconds: 300, stepSeconds: 30, stepNumber: 10, stepTotal: 23 }));
    await tries(150);
    expect(page.hidden("wait")).toBe(false);
    expect(page.text("error")).toBe("");
    expect(page.text("wait-status")).toBe("Automa is starting up: resuming waiting work…");
    expect(page.connects()).toBeGreaterThan(140);
  });

  it("says Automa stopped answering once it goes quiet after answering, and asks Termux to start it once", async () => {
    let n = 0;
    const page = load(() => {
      n += 1;
      if (n === 1) return starting({ step: "Checking assigned tasks", stepNumber: 13, stepTotal: 23 });
      if (n <= 8) return SILENT;
      if (n === 9) return starting({ step: "Starting plugins", stepNumber: 5, stepTotal: 23 });
      return READY;
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(page.stepState("ready")).toBe("active");

    // Two quiet tries are a moment: still "starting".
    await tries(2);
    expect(page.stepState("ready")).toBe("active");
    expect(page.termuxStarts()).toBe(0);

    // The third: it stopped. The steps go back to "Automa answers", the help says why, and Termux is asked once.
    await tries(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(page.stepState("answer")).toBe("active");
    expect(page.stepState("ready")).toBe("todo");
    expect(page.hidden("wait-help")).toBe(false);
    expect(page.text("wait-help")).toContain("Android may have closed Termux, or Automa ran into an error");
    expect(page.hidden("wait-termux")).toBe(false);
    expect(page.termuxStarts()).toBe(1);

    await tries(4);
    expect(page.termuxStarts()).toBe(1);

    // It answers again: starting, the silence help goes, then it opens.
    await tries(1);
    expect(page.stepState("ready")).toBe("active");
    expect(page.text("wait-status")).toBe("Automa is starting up: starting plugins…");
    expect(page.hidden("wait-help")).toBe(true);
    await tries(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(page.hidden("connected")).toBe(false);
  });

  it("calls out a step Automa has been on for five minutes", async () => {
    const page = load([starting({ step: "Starting plugins", seconds: 400, stepSeconds: 301, stepNumber: 5, stepTotal: 23 })]);
    await vi.advanceTimersByTimeAsync(20);
    expect(page.hidden("wait-help")).toBe(false);
    expect(page.text("wait-help")).toContain("Automa has been on this step for 5 min 01 s");
  });

  it("asks Termux once more when nothing has answered for minutes: a stuck Automa never answers by itself", async () => {
    const page = load(() => SILENT);
    await vi.advanceTimersByTimeAsync(20);
    const asked = page.termuxStarts();
    // Two minutes in: still waiting, nothing more asked.
    await tries(36);
    expect(page.termuxStarts()).toBe(asked);
    // Past two and a half minutes of silence: once more, and only once.
    await tries(14);
    await vi.advanceTimersByTimeAsync(20);
    expect(page.termuxStarts()).toBe(asked + 1);
    await tries(20);
    expect(page.termuxStarts()).toBe(asked + 1);
    expect(page.hidden("wait")).toBe(false);
  });

  it("stops after five minutes with nothing answering, and says what to do", async () => {
    const page = load(() => SILENT);
    await vi.advanceTimersByTimeAsync(20);
    await tries(110);
    expect(page.hidden("wait")).toBe(true);
    expect(page.text("error")).toContain("Nothing answers on this phone");
  });

  it("an Automa that answered and then went quiet for five minutes says so when the page stops", async () => {
    let n = 0;
    const page = load(() => (++n === 1 ? starting() : SILENT));
    await vi.advanceTimersByTimeAsync(20);
    await tries(110);
    expect(page.hidden("wait")).toBe(true);
    expect(page.text("error")).toContain("stopped answering while it was starting up, and has not come back in 5 minutes");
  });

  it("a connect request from Termux mid-wait keeps the wait going instead of starting it over", async () => {
    const page = load(() => SILENT);
    await vi.advanceTimersByTimeAsync(20);
    await tries(10);
    const waited = page.text("wait-time");
    expect(waited).toMatch(/^Waiting 3\d s$/);

    const before = page.connects();
    (window as any).__automaConnectRequested("http://127.0.0.1:3100");
    await vi.advanceTimersByTimeAsync(20);
    // Asked at once, and the wait carries on: the same clock, no second loop.
    expect(page.connects()).toBe(before + 1);
    expect(page.text("wait-status")).toBe("Waiting for Automa to answer…");
    expect(page.text("wait-time")).toMatch(/^Waiting 3\d s$/);
    const after = page.connects();
    await tries(5);
    expect(page.connects()).toBe(after + 5);
  });

  it("a connect request when the page is not waiting starts waiting, leaving the start to Termux", async () => {
    const page = load([SILENT, READY], { waitFor: null });
    await vi.advanceTimersByTimeAsync(20);
    expect(page.hidden("wait")).toBe(true);
    (window as any).__automaConnectRequested("http://127.0.0.1:3100");
    await vi.advanceTimersByTimeAsync(20);
    expect(page.hidden("wait")).toBe(false);
    expect(page.stepState("termux")).toBe("skipped");
    await tries(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(page.hidden("connected")).toBe(false);
    expect(page.termuxStarts()).toBe(0);
  });

  // The app sees nothing of Termux itself. The first step used to be ticked on
  // the app's own request, and the page then waited minutes for an Automa that
  // Android had ended ("it says starting when nothing is running").
  describe("what Termux says is really there", () => {
    const STATUS_EVERY_MS = Number(/var STATUS_EVERY_MS = (\d+) \* 1000;/.exec(script)![1]) * 1000;
    const said = (line: string): Reply => ({ ok: true, output: line });
    /** The person opened the app and Automa is down: the app asks Termux to start it. */
    const APP_STARTS: Reply = { startedByRequest: false };
    /** Long enough for the page's next "what is running?" to go out and be answered. */
    const untilNextStatus = () => vi.advanceTimersByTimeAsync(STATUS_EVERY_MS + RETRY_MS + 50);

    it("leaves the first step open while Termux has not confirmed the start", async () => {
      const page = load(() => SILENT, APP_STARTS, {}, { start: () => ({ ok: true, pending: true }) });
      await tries(3);
      expect(page.termuxStarts()).toBe(1);
      expect(page.stepState("termux")).toBe("active");
      expect(page.stepState("answer")).toBe("todo");
      expect(page.text("wait-status")).toBe("Asked Termux to start Automa. Waiting for it to answer…");
      // The tries that follow do not tick it either.
      await tries(3);
      expect(page.stepState("termux")).toBe("active");
    });

    it("ticks it once Termux confirms, as before", async () => {
      const page = load(() => SILENT, APP_STARTS);
      await tries(2);
      expect(page.stepState("termux")).toBe("done");
      expect(page.stepState("answer")).toBe("active");
    });

    it("starts Automa again at once when Termux says nothing is running", async () => {
      const page = load(() => SILENT, APP_STARTS, {}, { status: () => said("state=stopped") });
      await tries(2);
      expect(page.termuxStarts()).toBe(1);
      expect(page.statusAsks()).toBe(0);
      await untilNextStatus();
      expect(page.statusAsks()).toBe(1);
      expect(page.termuxStarts()).toBe(2);
      // Not the two and a half minutes the page used to wait before asking once more.
      expect(STATUS_EVERY_MS).toBeLessThan(60_000);
    });

    it("says so, and stops starting it, when it stops again every time", async () => {
      const page = load(() => SILENT, APP_STARTS, {}, { status: () => said("state=stopped") });
      await tries(2);
      for (let round = 0; round < 3; round += 1) await untilNextStatus();
      expect(page.termuxStarts()).toBe(4);
      await untilNextStatus();
      await untilNextStatus();
      expect(page.termuxStarts()).toBe(4);
      expect(page.stepState("termux")).toBe("active");
      expect(page.stepState("answer")).toBe("todo");
      expect(page.text("wait-status")).toBe("Termux didn't start Automa.");
      expect(page.text("wait-help")).toContain("Open Termux to see what it says");
      // Safe start and Troubleshoot come with it.
      expect(page.hidden("wait-termux")).toBe(false);
    });

    it("says it is starting it again while it does", async () => {
      // Termux takes its time to confirm the second start.
      const page = load(() => SILENT, APP_STARTS, {}, { status: () => said("state=stopped"), start: (n) => (n === 0 ? { ok: true, output: "started" } : { ok: true, pending: true }) });
      await tries(2);
      await vi.advanceTimersByTimeAsync(STATUS_EVERY_MS + RETRY_MS);
      expect(page.text("wait-status")).toMatch(/^(Automa is not running in Termux\. Starting it again…|Asked Termux to start Automa\. Waiting for it to answer…)$/);
      expect(page.stepState("termux")).toBe("active");
    });

    it("ticks the first step when Termux says Automa is there, and says how long instead of guessing", async () => {
      const page = load(() => SILENT, APP_STARTS, {}, { start: () => ({ ok: true, pending: true }), status: (n) => said(`state=starting age=${75 + n * 20}`) });
      await tries(2);
      expect(page.stepState("termux")).toBe("active");
      await untilNextStatus();
      expect(page.stepState("termux")).toBe("done");
      expect(page.stepState("answer")).toBe("active");
      expect(page.text("wait-status")).toBe("Termux is starting Automa. Waiting for it to answer…");
      // Past the point where the page used to guess that Android closed Termux.
      await untilNextStatus();
      expect(page.text("wait-help")).toMatch(/^Automa has been starting in Termux for 1 min \d\d s\. It starts in the background, so Termux's own screen shows nothing\.$/);
      expect(page.text("wait-help")).not.toContain("Android may have closed Termux");
      // Nothing is started again while one is there.
      expect(page.termuxStarts()).toBe(1);
    });

    it("names no time for an Automa that was started another way (Termux gives none)", async () => {
      const page = load(() => SILENT, APP_STARTS, {}, { start: () => ({ ok: true, pending: true }), status: () => said("state=starting") });
      await tries(2);
      await untilNextStatus();
      expect(page.stepState("termux")).toBe("done");
      expect(page.text("wait-status")).toBe("Termux is starting Automa. Waiting for it to answer…");
      await untilNextStatus();
      // The launcher used to answer "age=0" here, and the page said "for 0 s" of an Automa an hour old.
      expect(page.text("wait-help")).not.toMatch(/has been starting in Termux for/);
      expect(page.termuxStarts()).toBe(1);
    });

    it("opens the first step again when Termux itself does not answer", async () => {
      const page = load(() => SILENT, APP_STARTS, {}, { status: () => ({ ok: true, pending: true }) });
      await tries(2);
      expect(page.stepState("termux")).toBe("done");
      await untilNextStatus();
      expect(page.stepState("termux")).toBe("active");
      expect(page.stepState("answer")).toBe("todo");
      expect(page.text("wait-status")).toBe("Termux didn't answer.");
      expect(page.text("wait-help")).toContain("Android may have closed Termux");
      await tries(3);
      expect(page.stepState("termux")).toBe("active");
    });

    it("is not asked once Automa answers, and its last word never holds the steps back", async () => {
      let ready = false;
      const page = load(() => (ready ? starting({ step: "Opening the database", stepNumber: 2, stepTotal: 9, seconds: 4, stepSeconds: 4 }) : SILENT), APP_STARTS, {}, { status: () => said("state=stopped") });
      await tries(2);
      await untilNextStatus();
      // Nothing ran, so it was started again (and Termux confirmed that start).
      expect(page.termuxStarts()).toBe(2);
      ready = true;
      await tries(2);
      expect(page.stepState("termux")).toBe("done");
      expect(page.stepState("answer")).toBe("done");
      expect(page.stepState("ready")).toBe("active");
      const asks = page.statusAsks();
      await untilNextStatus();
      expect(page.statusAsks()).toBe(asks);
    });

    it("changes nothing for an older Automa, which answers in its own words", async () => {
      const page = load(() => SILENT, APP_STARTS, {}, { status: () => said("Automa is not answering on this phone.\nLast: 2026-11-29 the server stopped") });
      await tries(2);
      await untilNextStatus();
      await untilNextStatus();
      expect(page.termuxStarts()).toBe(1);
      expect(page.stepState("termux")).toBe("done");
      expect(page.stepState("answer")).toBe("active");
    });

    it("offers to let Termux keep running while Android may stop it, and asks the app when tapped", async () => {
      let restricted = true;
      const page = load(() => SILENT, APP_STARTS, {}, { batteryRestricted: () => restricted });
      await tries(1);
      expect(page.hidden("wait-battery-row")).toBe(false);
      page.click("wait-battery");
      expect(page.asked).toContain("allow termux in background");
      // Back from Android's question with it granted: the offer goes.
      restricted = false;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(page.hidden("wait-battery-row")).toBe(true);
    });

    it("does not offer it when Termux may already keep running, or the app is older", async () => {
      expect(load(() => SILENT, APP_STARTS, {}, { batteryRestricted: () => false }).hidden("wait-battery-row")).toBe(true);
      const page = load(() => SILENT);
      await tries(1);
      expect(page.hidden("wait-battery-row")).toBe(true);
    });
  });

  describe("when Automa on this phone won't start", () => {
    /** Answers that it is starting, then goes quiet, then (from try `readyFrom` on) is ready. */
    const quietThenReady = (readyFrom = Number.POSITIVE_INFINITY) => {
      let n = 0;
      return () => {
        n += 1;
        if (n === 1) return starting({ step: "Starting plugins", stepNumber: 5, stepTotal: 23 });
        return n >= readyFrom ? READY : SILENT;
      };
    };

    it("offers Safe start and Troubleshoot only once something is wrong", async () => {
      const page = load(quietThenReady());
      await vi.advanceTimersByTimeAsync(20);
      expect(page.hidden("phone-tools")).toBe(true);
      await tries(3);
      await vi.advanceTimersByTimeAsync(20);
      expect(page.text("wait-help")).toContain("Android may have closed Termux");
      expect(page.hidden("phone-tools")).toBe(false);
    });

    it("Safe start asks Termux for a safe start and waits for Automa again, with a fresh clock", async () => {
      const page = load(quietThenReady(9));
      await vi.advanceTimersByTimeAsync(20);
      await tries(3);
      await vi.advanceTimersByTimeAsync(20);
      page.click("phone-safe");
      await vi.advanceTimersByTimeAsync(20);
      expect(page.asked).toEqual(["safe start"]);
      expect(page.text("wait-status")).toBe("Automa is starting in safe mode. Waiting for it to answer…");
      expect(page.text("wait-time")).toMatch(/^Waiting [0-9] s$/);
      await tries(5);
      await vi.advanceTimersByTimeAsync(500);
      expect(page.hidden("connected")).toBe(false);
      expect(page.hidden("phone-tools")).toBe(true);
    });

    it("never sends a plain start while Safe start runs, nor in the minute after; a later start is a safe one", async () => {
      // `automa restart --safe` stops Automa first: Termux says "stopped" while it works.
      const page = load(quietThenReady(), {}, { safeStartMs: 30_000 }, { status: () => ({ ok: true, output: "state=stopped" }) });
      await vi.advanceTimersByTimeAsync(20);
      await tries(3);
      await vi.advanceTimersByTimeAsync(20);
      const startsBefore = page.termuxStarts();
      page.click("phone-safe");
      // The safe start, then the quiet minute after Termux answered it.
      await vi.advanceTimersByTimeAsync(30_000 + 59_000);
      expect(page.termuxStarts()).toBe(startsBefore);
      expect(page.asked).toEqual(["safe start"]);
      expect(page.statusAsks()).toBe(0);
      // Still nothing, a while later: the page starts Automa again, in safe mode as chosen.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(page.termuxStarts()).toBe(startsBefore);
      expect(page.asked.filter((what) => what === "safe start").length).toBeGreaterThan(1);
    });

    it("never starts Automa on top of the troubleshooter, which starts it itself", async () => {
      const page = load(quietThenReady(), {}, { troubleshoot: { ok: true, output: "Summary\nNo problems found.", problems: false } }, {
        status: () => ({ ok: true, output: "state=stopped" }),
      });
      await vi.advanceTimersByTimeAsync(20);
      await tries(3);
      await vi.advanceTimersByTimeAsync(20);
      const startsBefore = page.termuxStarts();
      page.click("phone-troubleshoot");
      await vi.advanceTimersByTimeAsync(59_000);
      expect(page.asked).toEqual(["troubleshoot"]);
      expect(page.termuxStarts()).toBe(startsBefore);
      expect(page.statusAsks()).toBe(0);
    });

    it("starts an Automa that keeps stopping while it starts once and three more times at most in one wait, then says so", async () => {
      // Each start: silent for a minute, says it is starting for a minute, then Android ends it.
      let startedAt = -1e12;
      const phase = () => {
        const age = Date.now() - startedAt;
        return age < 60_000 ? "booting" : age < 120_000 ? "answering" : "dead";
      };
      const page = load(
        () => (phase() === "answering" ? starting({ step: "Starting plugins", stepNumber: 5, stepTotal: 23, seconds: 70, stepSeconds: 5 }) : SILENT),
        { startedByRequest: false },
        {},
        {
          start: () => {
            const dead = phase() === "dead";
            if (dead) startedAt = Date.now();
            return { ok: true, output: dead ? "Automa is starting" : "Automa is already running." };
          },
          status: () => ({ ok: true, output: phase() === "dead" ? "state=stopped" : `state=starting age=${Math.round((Date.now() - startedAt) / 1000)}` }),
        },
      );
      for (let minute = 0; minute < 60; minute += 1) await vi.advanceTimersByTimeAsync(60_000);
      // It was about one a minute for as long as the page stayed open: now the first start and three more.
      expect(page.termuxStarts()).toBeLessThanOrEqual(4);
      expect(page.text("error") + page.text("wait-help")).toMatch(/stopped answering while it was starting up|Android may have closed Termux/);
    });

    it("leaves the first step open when Termux could not start Automa, and says when a Safe start is not confirmed yet", async () => {
      const notSetUp = load(() => SILENT, { startedByRequest: false }, {}, {
        start: () => ({ ok: false, reason: "not_set_up", error: "Automa isn't set up in Termux yet. Follow \"Run Automa on this phone\" below." }),
      });
      await tries(2);
      expect(notSetUp.stepState("termux")).toBe("active");
      expect(notSetUp.text("wait-status")).toBe("Waiting for Automa to answer. Start it in Termux if it isn't running.");

      const pending = load(quietThenReady(), {}, { safeStart: { ok: true, pending: true } });
      await vi.advanceTimersByTimeAsync(20);
      await tries(3);
      await vi.advanceTimersByTimeAsync(20);
      pending.click("phone-safe");
      await vi.advanceTimersByTimeAsync(20);
      expect(pending.text("wait-status")).toBe("Asked Termux to start Automa. Waiting for it to answer…");
      // Not on to "Automa answers" while Termux has not confirmed.
      expect(pending.stepState("answer")).toBe("todo");
    });

    it("keeps Troubleshoot off while a Safe start runs, as Safe start is off while Troubleshoot runs", async () => {
      // Termux takes a while to stop Automa and start it in safe mode.
      const page = load(quietThenReady(), {}, { safeStartMs: 5_000 });
      await vi.advanceTimersByTimeAsync(20);
      await tries(3);
      await vi.advanceTimersByTimeAsync(20);
      page.click("phone-safe");
      expect(page.disabled("phone-safe")).toBe(true);
      expect(page.disabled("phone-troubleshoot")).toBe(true);
      // Its own start would race the safe one.
      page.click("phone-troubleshoot");
      await vi.advanceTimersByTimeAsync(5_100);
      expect(page.asked).toEqual(["safe start"]);
      expect(page.disabled("phone-safe")).toBe(false);
      expect(page.disabled("phone-troubleshoot")).toBe(false);
    });

    it("Troubleshoot shows the report in the app, then waits for the Automa it started", async () => {
      const report = "Database\n  ✓ Fixed: Cleared PostgreSQL's lock file from before.\nSummary\n1 problem(s) need you (marked ✗ above).";
      const page = load(quietThenReady(9), {}, { troubleshoot: { ok: true, output: report, problems: true } });
      await vi.advanceTimersByTimeAsync(20);
      await tries(3);
      await vi.advanceTimersByTimeAsync(20);
      page.click("phone-troubleshoot");
      expect(page.hidden("troubleshoot-report")).toBe(false);
      expect(page.text("troubleshoot-title")).toBe("Troubleshooting…");
      await vi.advanceTimersByTimeAsync(20);
      expect(page.asked).toEqual(["troubleshoot"]);
      expect(page.text("troubleshoot-title")).toBe("Found problems: what to do is in the report");
      expect(page.text("troubleshoot-text")).toBe(report);
      expect(page.text("wait-status")).toBe("Waiting for Automa to answer…");
      await tries(5);
      await vi.advanceTimersByTimeAsync(500);
      expect(page.hidden("connected")).toBe(false);
      // The report stays until it is closed.
      expect(page.hidden("troubleshoot-report")).toBe(false);
      page.click("troubleshoot-close");
      expect(page.hidden("troubleshoot-report")).toBe(true);
    });

    it("copies automa keep-alive for Termux when the report asks for it", async () => {
      const report = "Android\n  ✗ Android 14 ends Termux's processes when apps together run too many.\n      Run: automa keep-alive (it uses Wireless debugging once; the setting stays after restarts)";
      const page = load(quietThenReady(), {}, { troubleshoot: { ok: true, output: report, problems: true } });
      await vi.advanceTimersByTimeAsync(20);
      await tries(3);
      await vi.advanceTimersByTimeAsync(20);
      page.click("phone-troubleshoot");
      await vi.advanceTimersByTimeAsync(20);
      expect(page.text("troubleshoot-termux")).toBe("Copy automa keep\u2011alive and open Termux");
      page.click("troubleshoot-termux");
      expect(page.asked).toEqual(["troubleshoot", "copy automa keep-alive", "open termux"]);
    });

    it("says what Termux needs when it refuses to run the troubleshooter, and copies the fix", async () => {
      const fix = "sed -i 's/^# *allow-external-apps.*/allow-external-apps = true/' ~/.termux/termux.properties";
      const page = load(quietThenReady(), {}, {
        troubleshoot: { ok: false, reason: "not_allowed", error: "Termux needs one setting before Automa can start it: allow-external-apps.", fix },
      });
      await vi.advanceTimersByTimeAsync(20);
      await tries(3);
      await vi.advanceTimersByTimeAsync(20);
      page.click("phone-troubleshoot");
      await vi.advanceTimersByTimeAsync(20);
      expect(page.text("troubleshoot-title")).toBe("Termux needs one setting first");
      expect(page.text("troubleshoot-text")).toContain(fix);
      page.click("troubleshoot-termux");
      expect(page.asked).toEqual(["troubleshoot", `copy ${fix}`, "open termux"]);
    });

    it("keeps Safe start and Troubleshoot once the page stops waiting, and Safe start waits again", async () => {
      const page = load(() => SILENT);
      await vi.advanceTimersByTimeAsync(20);
      await tries(110);
      expect(page.hidden("wait")).toBe(true);
      expect(page.hidden("phone-tools")).toBe(false);
      page.click("phone-safe");
      await vi.advanceTimersByTimeAsync(20);
      expect(page.hidden("wait")).toBe(false);
      expect(page.text("error")).toBe("");
      expect(page.text("wait-status")).toBe("Automa is starting in safe mode. Waiting for it to answer…");
    });

    it("never offers them for a server on another computer", async () => {
      const page = load(() => SILENT, { serverUrl: "http://192.168.1.20:3100", waitFor: "http://192.168.1.20:3100" });
      await vi.advanceTimersByTimeAsync(20);
      await tries(110);
      expect(page.hidden("phone-tools")).toBe(true);
    });

    it("Refresh asks Automa at once instead of at the next try", async () => {
      const page = load(() => SILENT);
      await vi.advanceTimersByTimeAsync(20);
      const before = page.connects();
      page.click("wait-refresh");
      await vi.advanceTimersByTimeAsync(20);
      expect(page.connects()).toBe(before + 1);
    });
  });
});

describe("the connect screen after a failed connect", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Element.prototype.scrollIntoView = () => undefined;
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  /** Types [address] and taps Connect; the app answers [reply]. */
  async function connectTo(address: string, reply: Reply) {
    const page = load(() => reply, { waitFor: null, serverUrl: null, recent: [] });
    window.history.replaceState(null, "", "/assets/connect/index.html");
    (document.getElementById("server") as HTMLInputElement).value = address;
    document.getElementById("connect-form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.advanceTimersByTimeAsync(50);
    return page;
  }
  const thisPhoneOpen = () => (document.getElementById("this-phone") as HTMLDetailsElement).open;
  const appKeyOpen = () => (document.getElementById("app-key-section") as HTMLDetailsElement).open;

  it("leaves Run Automa on this phone closed for a computer's errors, which say 'this phone' too", async () => {
    // The sentences the app writes for a server on the network.
    await connectTo("myserver.local:3100", { ok: false, error: "Could not find myserver.local. Check the spelling and that this phone is on the same Wi-Fi or tailnet." });
    expect(thisPhoneOpen()).toBe(false);
    await connectTo("192.168.1.20:3100", {
      ok: false,
      error: "192.168.1.20 did not answer in time. Check that this phone is on the same network, and that a firewall on the computer allows port 3100.",
    });
    expect(thisPhoneOpen()).toBe(false);
  });

  it("opens it when the app says the address is this phone, and the key field for a key error", async () => {
    // The phone's own Wi-Fi address (what Wireless debugging shows): the app says so.
    await connectTo("192.168.1.44:3100", { ok: false, thisPhone: true, error: "192.168.1.44 is this phone (it is what Wireless debugging shows), and Automa is not running on it yet." });
    expect(thisPhoneOpen()).toBe(true);
    await connectTo("127.0.0.1:3100", {
      ok: false,
      error: "Automa on this phone is locked to the app, and the app does not have its key. In Termux, run: automa link (it opens Automa here). You can also paste the key it prints.",
    });
    expect(appKeyOpen()).toBe(true);
  });

  it("while waiting, a key error opens the key field and leaves out Safe start and Troubleshoot", async () => {
    const LOCKED = {
      ok: false,
      error: "The Automa at 127.0.0.1:3100 didn't accept this app's key, so the app kept the key to itself. In Termux, run: automa link. If another app is using 127.0.0.1:3100, close it and start Automa again.",
    };
    const page = load(() => LOCKED);
    await vi.advanceTimersByTimeAsync(50);
    expect(page.text("error")).toContain("didn't accept this app's key");
    expect(appKeyOpen()).toBe(true);
    expect(page.hidden("phone-tools")).toBe(true);
  });
});

