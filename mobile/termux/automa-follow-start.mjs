// Follows a starting Automa until it is ready, printing each step it reports
// (Automa 1.9.10 on: its health answer carries `startup`). The `automa`
// launcher runs it for `automa run` while Automa already runs in the
// background, and for `automa status` (--once).
//
// Exits 0 once Automa is ready, 1 when it does not come up (nothing answers
// for over a minute, or it answers and stops again and again; at once with
// --once), 2 with --once while it is still starting.
//
// AUTOMA_FOLLOW_CALLER=launcher: the `automa` command follows and, on 1, stops
// that Automa and starts a new one itself, so the last line says what was
// seen, not "start it again with automa run" (which led back here).
//
// AUTOMA_HEALTH_URL, AUTOMA_FOLLOW_POLL_MS, AUTOMA_FOLLOW_SILENT_MS and
// AUTOMA_FOLLOW_STEP_NOTICE_MS exist for tests.
const once = process.argv.includes("--once");
const forLauncher = process.env.AUTOMA_FOLLOW_CALLER === "launcher";
const url = process.env.AUTOMA_HEALTH_URL || "http://127.0.0.1:3100/api/health";
const pollMs = Number(process.env.AUTOMA_FOLLOW_POLL_MS) || 1650;
const silentLimitMs = Number(process.env.AUTOMA_FOLLOW_SILENT_MS) || 75_000;
// A step that runs this long is said to, with the way out (and again each time it passes).
const stepNoticeMs = Number(process.env.AUTOMA_FOLLOW_STEP_NOTICE_MS) || 180_000;
// It answered, then went silent, this many times: it keeps stopping while it starts.
const STOPS_BEFORE_GIVING_UP = 3;

let last = "";
let silentSince = 0;
let answering = false;
let stops = 0;
let stepLine = "";
let stepSince = 0;
let stepNotices = 0;

function say(line) {
  if (line === last) return;
  last = line;
  console.log(line);
}

function describe(body) {
  const startup = body && typeof body.startup === "object" ? body.startup : null;
  const step = startup && typeof startup.step === "object" ? startup.step : null;
  if (!step || typeof step.label !== "string") return "Automa is starting up…";
  const place = Number.isInteger(step.number) && Number.isInteger(step.total) ? ` (step ${step.number} of ${step.total})` : "";
  return `Automa is starting up: ${step.label}${place}…`;
}

async function check() {
  try {
    const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8650) });
    const body = await res.json().catch(() => null);
    silentSince = 0;
    answering = true;
    if (res.ok && body && body.status === "ok") {
      say("Automa is running and ready on http://127.0.0.1:3100");
      // Safe mode (Automa 1.9.12 on): the board works, the rest waits.
      if (body.safeMode) {
        say(
          body.safeModeReason === "crashes"
            ? "It is in safe mode because it kept stopping while it started: agents, schedules and plugins are off. automa troubleshoot looks for the cause; Restart normally on the board (or automa restart) turns them back on."
            : "It is in safe mode: agents, schedules and plugins are off until Restart normally on the board (or automa restart).",
        );
      }
      process.exit(0);
    }
    const line = res.ok ? describe(body) : `Automa is starting up (${(body && (body.error || body.status)) || `HTTP ${res.status}`})…`;
    say(line);
    if (once) process.exit(2);
    // The same step for minutes: still said to be working, with what to do if it never moves on.
    if (line !== stepLine) {
      stepLine = line;
      stepSince = Date.now();
      stepNotices = 0;
    } else if (Date.now() - stepSince >= stepNoticeMs * (stepNotices + 1)) {
      stepNotices += 1;
      const minutes = Math.max(1, Math.round((Date.now() - stepSince) / 60_000));
      say(`Still on that step after ${minutes} min. If it never moves on, a start in safe mode leaves out agents, schedules and plugins: automa restart --safe`);
    }
  } catch {
    if (once) {
      say("Automa is not answering. Start it with: automa run");
      process.exit(1);
    }
    if (!silentSince) silentSince = Date.now();
    // It was answering and now is not: it stopped (its launcher starts it again).
    if (answering) {
      answering = false;
      stops += 1;
      if (stops >= STOPS_BEFORE_GIVING_UP) {
        console.error(
          forLauncher
            ? `Automa stopped ${stops} times while it was starting.`
            : `Automa stopped ${stops} times while it was starting. To see why, run: automa logs`,
        );
        process.exit(1);
      }
    }
    if (Date.now() - silentSince >= silentLimitMs) {
      const waited = Math.round((Date.now() - silentSince) / 1000);
      console.error(
        forLauncher
          ? `Automa has not answered for ${waited} seconds.`
          : "Automa stopped answering. Start it again with: automa run",
      );
      process.exit(1);
    }
    say("Waiting for Automa to answer…");
  }
  setTimeout(check, pollMs);
}

check();
