import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream, promises as fs, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import path from "node:path";
import { pipeline } from "node:stream";
import type { StudioConsoleLine, StudioRunState } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { freeCompleteScript } from "../terminals/registry.js";
import { userBinDir } from "./toolchains.js";

const CONSOLE_LIMIT = 3350;
const LINE_LIMIT = 4000;
const READY_TIMEOUT_MS = 10 * 60_000;
const STOP_GRACE_MS = 3100;
/**
 * How long a finished command's output may still arrive. A program the
 * command left running in the background keeps the output open, so the
 * command ends this long after its shell does, not when the output closes.
 */
const OUTPUT_DRAIN_MS = 300;
/** After a command is killed, the longest wait for its shell to report back. */
const KILL_WAIT_MS = 2000;
/** How often a command's background programs are checked for, once its shell has ended. */
const BACKGROUND_CHECK_MS = 2000;

/** Environment variables that hold the server's own secrets never reach user code. */
const SECRET_ENV = /(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|DATABASE_|SESSION)|^PAPERCLIP_|^BETTER_AUTH|^ANTHROPIC_|^OPENAI_|^OPENROUTER_|^AWS_|^GOOGLE_|^FIREBASE|^OTEL_/i;

/**
 * Variables that make a program write for a terminal although the console
 * here is a pipe. They are never handed on, set by this server's own shell or
 * not. FORCE_COLOR=0 used to be set here to turn colour off; Python's Rich
 * (pip, IMY and many more) reads any value of it, "0" too, as "this is a
 * terminal" and then drew its spinners into the console, one line a frame.
 * NO_COLOR turns colour off everywhere and says nothing about terminals.
 */
const FORCES_A_TERMINAL = new Set(["FORCE_COLOR", "CLICOLOR_FORCE", "TTY_COMPATIBLE", "TTY_INTERACTIVE"]);

export function studioChildEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || SECRET_ENV.test(key) || FORCES_A_TERMINAL.has(key)) continue;
    env[key] = value;
  }
  // The person's own tools (~/.local/bin: pipx, and IMY on a computer) run by name.
  const userBin = userBinDir();
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  if (!dirs.includes(userBin)) env.PATH = [...dirs, userBin].join(path.delimiter);
  // IMY compiles with Automa's free models through a small bridge, as it does
  // on the Terminals page: no key is needed, and the service token stays
  // inside the bridge. On a phone IMY runs in the Debian layer on Debian's own
  // Node, so the `imy` command there is handed the script alone.
  const bridge = freeCompleteScript();
  const shq = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return {
    ...env,
    IMY_AUTOMA_BRIDGE: `${shq(process.execPath)} ${shq(bridge)}`,
    AUTOMA_IMY_BRIDGE_SCRIPT: bridge,
    NO_COLOR: "1",
    PYTHONUNBUFFERED: "1",
    BROWSER: "none",
    CI: "1",
    ...extra,
  };
}

/**
 * Whether any program in the process group that `pid` leads is still alive.
 * Stop asks the whole group to end: the shell can be gone while a program it
 * started (one that ignores the request to stop) still runs in the group.
 */
function groupAlive(pid: number | undefined, child: ChildProcess) {
  if (!pid || process.platform === "win32") return child.exitCode === null && child.signalCode === null;
  try {
    process.kill(-pid, 0);
  } catch (error) {
    // Alive, but not ours to signal (cannot happen for a group this server started).
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  return process.platform === "linux" ? groupHasRunningProgram(pid) : true;
}

/**
 * Whether a program in the group is still running, not just still listed.
 * A program whose parent ended before it is handed to the system's first
 * process to be collected when it ends. In a container that first process
 * often never collects anything, so an ended program stays listed (a
 * "zombie") for good, and Stop waited its whole grace period for it.
 */
function groupHasRunningProgram(pgid: number) {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return true;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, "utf8");
    } catch {
      continue; // ended while looking
    }
    // "pid (name) state ppid pgrp …": the name can hold spaces and brackets.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) === pgid && fields[0] !== "Z" && fields[0] !== "X") return true;
  }
  return false;
}

/** Sends `signal` to every program in the group `pid` leads (to the program alone where groups don't exist). */
function signalGroup(pid: number | undefined, child: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (pid && process.platform !== "win32") process.kill(-pid, signal);
    else child.kill(signal);
  } catch {
    // already gone
  }
}

/**
 * Asks a program's whole process group to stop, waits until every program in
 * it has ended or the grace period is over, then kills whatever is left. The
 * wait is for the group, not the shell: a shell that ends at once while a
 * program it started ignores the request used to cancel the kill, and that
 * program kept running after Stop and after Automa closed.
 */
async function endProcessGroup(child: ChildProcess) {
  const pid = child.pid;
  signalGroup(pid, child, "SIGTERM");
  const deadline = Date.now() + STOP_GRACE_MS;
  while (groupAlive(pid, child) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (groupAlive(pid, child)) signalGroup(pid, child, "SIGKILL");
}

/** One console command (or what it left running in the background) that Stop can end. */
interface RunningCommand {
  /** Ends it now (kills its whole process group). */
  stop(): void;
  /** Settles once it is no longer tracked. */
  ended: Promise<void>;
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export function portAnswers(port: number, timeoutMs = 960): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
  ".wasm": "application/wasm", ".woff2": "font/woff2", ".woff": "font/woff", ".mp3": "audio/mpeg", ".mp4": "video/mp4",
  ".webmanifest": "application/manifest+json",
};

/** A tiny static file server for website projects (no directory listings, nothing outside the folder). */
export function createStaticSiteServer(root: string): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      let relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      if (relative.split("/").includes("..")) {
        res.writeHead(400).end("Bad path");
        return;
      }
      let target = path.resolve(root, relative || "index.html");
      if (target !== root && !target.startsWith(root + path.sep)) {
        res.writeHead(400).end("Bad path");
        return;
      }
      let stat = await fs.stat(target).catch(() => null);
      if (stat?.isDirectory()) {
        target = path.join(target, "index.html");
        relative = path.relative(root, target);
        stat = await fs.stat(target).catch(() => null);
      }
      if (!stat?.isFile()) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      // The path check above reads the name only; a symlink inside the
      // project (from a cloned repo, say) can still point anywhere. The real
      // file must sit inside the project too, or a preview link reads the host.
      const [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(target).catch(() => null)]);
      if (!realTarget || (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep))) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      const headers = {
        "content-type": CONTENT_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream",
        "content-length": stat.size,
        "cache-control": "no-store",
      };
      if (req.method === "HEAD") {
        res.writeHead(200, headers).end();
        return;
      }
      // Opened before anything is sent: a file removed since the checks above
      // (a rebuild, a checkpoint restore) is a plain 404, not a broken answer.
      const stream = createReadStream(realTarget);
      const opened = await new Promise<boolean>((resolve) => {
        stream.once("open", () => resolve(true));
        stream.once("error", () => resolve(false));
      });
      if (!opened) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      res.writeHead(200, headers);
      // pipeline, not pipe: a read error or a visitor who leaves ends both
      // sides. A stream error nobody listens for stops the whole server.
      pipeline(stream, res, () => undefined);
    } catch (error) {
      // No error text: it can name folders on the server.
      if (res.headersSent) res.destroy();
      else if (error instanceof URIError) res.writeHead(400).end("Bad path");
      else res.writeHead(500).end("Could not read that file");
    }
  });
}

export interface StudioRuntimeEvents {
  console: (lines: StudioConsoleLine[]) => void;
  state: (state: StudioRunState) => void;
}

/** One project's running app, console, and public link. */
export class StudioRuntime extends EventEmitter {
  readonly workspaceId: string;
  state: StudioRunState = {
    status: "idle",
    command: null,
    pid: null,
    port: null,
    previewReady: false,
    previewPath: null,
    exitCode: null,
    startedAt: null,
    endedAt: null,
    publicUrl: null,
    tunnelStatus: "off",
    tunnelError: null,
    commandsRunning: 0,
  };
  private lines: StudioConsoleLine[] = [];
  /** Console commands still running, and programs they left running in the background. */
  private commands = new Set<RunningCommand>();
  // Line numbers start from the clock, so they keep growing across server
  // restarts: an open page drops lines it thinks it has already seen.
  private seq = Date.now() * 1000;
  private child: ChildProcess | null = null;
  private staticServer: Server | null = null;
  private stopping = false;
  private pendingLines: StudioConsoleLine[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private partial: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
  private runToken = 0;
  private turns: Promise<unknown> = Promise.resolve();
  tunnelProcess: ChildProcess | null = null;
  /** Secret path segment for this run's preview; changes on every run. */
  previewToken: string | null = null;

  constructor(workspaceId: string) {
    super();
    this.workspaceId = workspaceId;
  }

  consoleSince(afterSeq = 0): StudioConsoleLine[] {
    return this.lines.filter((line) => line.seq > afterSeq);
  }

  /** The last `count` console lines as plain text (for the assistant). */
  consoleTail(count = 200): string {
    return this.lines.slice(-count).map((line) => (line.stream === "command" ? `$ ${line.text}` : line.text)).join("\n");
  }

  clearConsole() {
    this.lines = [];
    this.emit("console:clear");
  }

  private setState(patch: Partial<StudioRunState>) {
    this.state = { ...this.state, ...patch };
    this.emit("state", this.state);
  }

  /**
   * A new preview address for the running app; the old one stops working at
   * once. Called when people lose access (a guest removed, sharing stopped or
   * expired): the preview address is the only key to the running app, and a
   * guest let go must not keep it. Everyone still here gets the new address
   * with the run state.
   */
  rotatePreviewToken() {
    if (!this.previewToken) return;
    this.previewToken = randomBytes(18).toString("base64url");
    if (this.state.previewPath) this.setState({ previewPath: `/api/studio-preview/${this.previewToken}/` });
  }

  setTunnel(patch: Pick<Partial<StudioRunState>, "publicUrl" | "tunnelStatus" | "tunnelError">) {
    this.setState(patch);
  }

  /** Ends the public link: it points at this run's port, so it lives only while the app runs. */
  closeTunnel() {
    const tunnel = this.tunnelProcess;
    if (!tunnel) return;
    this.tunnelProcess = null;
    try {
      tunnel.kill("SIGTERM");
    } catch {
      // already gone
    }
    this.setTunnel({ tunnelStatus: "off", publicUrl: null, tunnelError: null });
  }

  append(stream: StudioConsoleLine["stream"], text: string) {
    for (const raw of text.split("\n")) {
      const line: StudioConsoleLine = {
        seq: ++this.seq,
        stream,
        text: raw.length > LINE_LIMIT ? `${raw.slice(0, LINE_LIMIT)}…` : raw,
        at: new Date().toISOString(),
      };
      this.lines.push(line);
      this.pendingLines.push(line);
    }
    if (this.lines.length > CONSOLE_LIMIT) this.lines = this.lines.slice(-CONSOLE_LIMIT);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        const batch = this.pendingLines;
        this.pendingLines = [];
        if (batch.length) this.emit("console", batch);
      }, 80);
    }
  }

  private pipe(stream: "stdout" | "stderr", chunk: Buffer) {
    // Keep partial lines until their newline arrives, so output is not split mid-line.
    const text = this.partial[stream] + chunk.toString("utf8").replace(/\r\n/g, "\n").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline === -1) {
      this.partial[stream] = text;
      if (text.length > LINE_LIMIT) {
        this.append(stream, text);
        this.partial[stream] = "";
      }
      return;
    }
    this.partial[stream] = text.slice(lastNewline + 1);
    this.append(stream, text.slice(0, lastNewline));
  }

  private flushPartials() {
    for (const stream of ["stdout", "stderr"] as const) {
      if (this.partial[stream]) {
        this.append(stream, this.partial[stream]);
        this.partial[stream] = "";
      }
    }
  }

  get running() {
    return this.state.status === "starting" || this.state.status === "running";
  }

  /**
   * One Run or Stop at a time, in the order they were asked for. Two Runs at
   * once both waited for the same stop and both started the app: only the
   * second was remembered, so the first kept running where Stop could not
   * reach it.
   */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.turns.then(work);
    this.turns = next.catch(() => undefined);
    return next;
  }

  /** Serves a website project on a free port. */
  startStatic(root: string) {
    return this.inTurn(() => this.startStaticNow(root));
  }

  /** Runs the project's command in its folder with `$PORT` set; output streams to the console. */
  start(root: string, command: string) {
    return this.inTurn(() => this.startNow(root, command));
  }

  /** Ends the running app or website, and its public link. */
  stop() {
    return this.inTurn(() => this.stopNow());
  }

  private async startStaticNow(root: string) {
    await this.stopNow();
    const token = ++this.runToken;
    const port = await freePort();
    const server = createStaticSiteServer(root);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
    if (token !== this.runToken) {
      server.close();
      return;
    }
    this.staticServer = server;
    this.previewToken = randomBytes(18).toString("base64url");
    this.append("system", `Serving the website from this folder on port ${port}. Open the preview.`);
    this.setState({
      previewPath: `/api/studio-preview/${this.previewToken}/`,
      status: "running",
      command: "(website)",
      pid: null,
      port,
      previewReady: true,
      exitCode: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
    });
  }

  private async startNow(root: string, command: string) {
    await this.stopNow();
    const token = ++this.runToken;
    const port = await freePort();
    if (token !== this.runToken) return;
    this.stopping = false;
    this.append("command", command);
    const child = spawn("sh", ["-c", command], {
      cwd: root,
      env: studioChildEnv({ PORT: String(port), HOST: "127.0.0.1" }),
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.previewToken = randomBytes(18).toString("base64url");
    this.setState({
      previewPath: `/api/studio-preview/${this.previewToken}/`,
      status: "starting",
      command,
      pid: child.pid ?? null,
      port,
      previewReady: false,
      exitCode: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
    });
    child.stdout?.on("data", (chunk: Buffer) => this.pipe("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.pipe("stderr", chunk));
    // An app that closed its input (or ended) while a line was on its way:
    // without a listener that write error stops the whole server.
    child.stdin?.on("error", () => {
      if (token === this.runToken && this.child === child) this.append("system", "The app is not reading its input, so that line did not reach it.");
    });
    child.on("error", (error) => {
      this.append("system", `Could not start: ${error.message}`);
      // A program that never started sends no "exit": the run ends here, or
      // it stayed "running" with nothing for Stop to end.
      if (child.pid !== undefined || token !== this.runToken) return;
      this.child = null;
      this.closeTunnel();
      this.setState({ status: "failed", exitCode: null, pid: null, previewReady: false, endedAt: new Date().toISOString() });
      this.emit("exit");
    });
    child.on("exit", (code, signal) => {
      if (token !== this.runToken) return;
      this.flushPartials();
      this.child = null;
      this.closeTunnel();
      const stopped = this.stopping;
      this.append("system", stopped ? "Stopped." : code === 0 ? "Finished (exit code 0)." : `Exited with code ${code ?? signal}.`);
      this.setState({
        status: stopped ? "stopped" : code === 0 ? "exited" : "failed",
        exitCode: code,
        pid: null,
        previewReady: false,
        endedAt: new Date().toISOString(),
      });
      this.emit("exit");
    });
    this.setState({ status: "running" });
    void this.watchForPort(token, port);
  }

  private async watchForPort(token: number, port: number) {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (token === this.runToken && this.child && Date.now() < deadline) {
      if (await portAnswers(port)) {
        if (token !== this.runToken) return;
        this.append("system", `Your app is answering on port ${port}. Open the preview.`);
        this.setState({ previewReady: true });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** Sends a line to the running program's input. */
  input(text: string) {
    const stdin = this.child?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return false;
    this.append("command", text);
    stdin.write(text.endsWith("\n") ? text : `${text}\n`);
    return true;
  }

  private async stopNow() {
    const token = ++this.runToken;
    this.closeTunnel();
    if (this.staticServer) {
      const server = this.staticServer;
      this.staticServer = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // close() alone waits for every open connection: a download the
        // browser gave up on kept one open, and Stop never returned.
        server.closeAllConnections();
      });
      // Only the run this stop ended: a run started since keeps its state.
      if (token === this.runToken) {
        this.append("system", "Stopped.");
        this.setState({ status: "stopped", previewReady: false, pid: null, endedAt: new Date().toISOString() });
      }
    }
    const child = this.child;
    if (!child || child.exitCode !== null) {
      this.child = null;
      return;
    }
    this.stopping = true;
    await endProcessGroup(child);
    this.flushPartials();
    if (this.child === child) this.child = null;
    if (token === this.runToken && this.state.status !== "stopped") {
      this.append("system", "Stopped.");
      this.setState({ status: "stopped", previewReady: false, pid: null, endedAt: new Date().toISOString() });
    }
  }

  /**
   * Runs a one-off command in the project folder; its output goes to the
   * console too. The command is done when its shell ends: a program it left
   * running in the background (`npm run dev &`) can keep the output open for
   * hours, and waiting for the output to close kept the console, the AI's
   * step, its time limit and Stop waiting with it. Such a program stays
   * listed for Stop in the console (stopCommands) until it ends.
   */
  exec(root: string, command: string, options: { timeoutMs?: number; maxOutput?: number; signal?: AbortSignal } = {}) {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const maxOutput = options.maxOutput ?? 30_000;
    this.append("command", command);
    return new Promise<{ exitCode: number | null; output: string; timedOut: boolean; leftRunning: boolean }>((resolve) => {
      const child = spawn("sh", ["-c", command], {
        cwd: root,
        env: studioChildEnv(),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const pid = child.pid;
      let output = "";
      let timedOut = false;
      let stopped = false;
      let finished = false;
      let startError = false;
      let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
      let drainTimer: NodeJS.Timeout | undefined;
      let killWaitTimer: NodeJS.Timeout | undefined;
      let backgroundTimer: NodeJS.Timeout | undefined;
      let markEnded!: () => void;
      const entry: RunningCommand = {
        stop: () => {
          stopped = true;
          kill();
        },
        ended: new Promise<void>((resolve) => (markEnded = resolve)),
      };
      const untrack = () => {
        clearTimeout(backgroundTimer);
        if (this.commands.delete(entry)) this.setState({ commandsRunning: this.commands.size });
        markEnded();
      };
      const collect = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
        if (output.length < maxOutput) output += chunk.toString("utf8");
        this.pipe(stream, chunk);
      };
      child.stdout?.on("data", collect("stdout"));
      child.stderr?.on("data", collect("stderr"));
      const kill = () => {
        signalGroup(pid, child, "SIGKILL");
        if (finished) {
          // Only background programs were left: they are gone now.
          untrack();
          return;
        }
        // The shell reports its end at once after a kill; this is in case it never does.
        killWaitTimer ??= setTimeout(finish, KILL_WAIT_MS);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      // Stop in the AI panel ends the command too, not just the next step.
      const onAbort = () => entry.stop();
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(drainTimer);
        clearTimeout(killWaitTimer);
        options.signal?.removeEventListener("abort", onAbort);
        // Whatever still holds the output open is a program left running in
        // the background: its output is no longer read.
        child.stdout?.destroy();
        child.stderr?.destroy();
        this.flushPartials();
        if (stopped) this.append("system", "Stopped.");
        else if (timedOut) this.append("system", `Stopped after ${Math.round(timeoutMs / 1000)} seconds.`);
        else if (startError) {
          // Already said why.
        } else if (!exit) this.append("system", "The command did not report how it ended.");
        else if (exit.code === null) this.append("system", `Ended by ${exit.signal ?? "a signal"}.`);
        else if (exit.code !== 0) this.append("system", `Exit code ${exit.code}.`);
        const leftRunning = !stopped && !timedOut && Boolean(pid) && process.platform !== "win32" && groupAlive(pid, child);
        if (leftRunning) {
          // The shell is done, but something it started in the background is
          // still running in its group: keep it listed until it ends, so Stop,
          // deleting the project and closing Automa still end it.
          this.append("system", "It left a program running in the background. Stop in the console ends it.");
          const check = () => {
            if (groupAlive(pid, child)) backgroundTimer = setTimeout(check, BACKGROUND_CHECK_MS);
            else untrack();
          };
          backgroundTimer = setTimeout(check, BACKGROUND_CHECK_MS);
          backgroundTimer.unref();
        } else {
          untrack();
        }
        resolve({
          exitCode: exit?.code ?? null,
          output: output.length >= maxOutput ? `${output.slice(0, maxOutput)}\n… (output cut off)` : output,
          timedOut,
          leftRunning,
        });
      };
      this.commands.add(entry);
      this.setState({ commandsRunning: this.commands.size });
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener("abort", onAbort, { once: true });
      child.on("error", (error) => {
        output += `\n${error.message}`;
        // A shell that never started sends no "exit".
        if (child.pid === undefined && !finished) {
          startError = true;
          this.append("system", `Could not start: ${error.message}`);
          finish();
        }
      });
      child.on("exit", (code, signal) => {
        exit = { code, signal };
        drainTimer = setTimeout(finish, OUTPUT_DRAIN_MS);
      });
      child.on("close", (code, signal) => {
        exit ??= { code, signal };
        finish();
      });
    });
  }

  /**
   * Ends every console command still running in this project (the AI's
   * commands too), and the programs they left running in the background.
   * Resolves with how many there were, once they have all ended.
   */
  async stopCommands(): Promise<number> {
    const running = [...this.commands];
    for (const command of running) command.stop();
    await Promise.all(running.map((command) => command.ended));
    return running.length;
  }

  /** Ends the app, the console's commands and the public link right away (for process exit). */
  killNow() {
    // The whole group, also while Stop is waiting for it: the shell may be
    // gone already while a program it started is not.
    const child = this.child;
    if (child) signalGroup(child.pid, child, "SIGKILL");
    for (const command of this.commands) command.stop();
    try {
      this.tunnelProcess?.kill("SIGTERM");
    } catch {
      // already gone
    }
  }

  /** Ends everything this project runs: the app, its public link, and the console's commands. */
  async dispose() {
    await Promise.all([this.stop(), this.stopCommands()]);
    if (this.tunnelProcess) {
      try {
        this.tunnelProcess.kill("SIGTERM");
      } catch {
        // gone
      }
      this.tunnelProcess = null;
    }
    this.removeAllListeners();
  }
}

const runtimes = new Map<string, StudioRuntime>();
/**
 * Runtimes being ended (a project deleted, Automa closing). They leave the
 * list above at once, so a new runtime can start for the project, but Automa
 * can close before their Stop finishes: they are still ended on the way out.
 */
const ending = new Set<StudioRuntime>();

/**
 * Ends every project's app, console commands and public link at once. Apps
 * run in their own process groups, so they would outlive Automa unless ended
 * here when it closes.
 */
export function killAllStudioProcessesNow() {
  for (const runtime of [...runtimes.values(), ...ending]) runtime.killNow();
}
process.once("exit", killAllStudioProcessesNow);
const created = new EventEmitter();

export function studioRuntime(workspaceId: string): StudioRuntime {
  let runtime = runtimes.get(workspaceId);
  if (!runtime) {
    runtime = new StudioRuntime(workspaceId);
    runtime.setMaxListeners(50);
    runtimes.set(workspaceId, runtime);
    created.emit("runtime", runtime);
  }
  return runtime;
}

/** The running app a preview token belongs to. */
export function studioRuntimeByPreviewToken(token: string): StudioRuntime | null {
  for (const runtime of runtimes.values()) {
    if (runtime.previewToken && runtime.previewToken === token && runtime.state.port && runtime.running) return runtime;
  }
  return null;
}

export function existingStudioRuntime(workspaceId: string): StudioRuntime | null {
  return runtimes.get(workspaceId) ?? null;
}

export async function disposeStudioRuntime(workspaceId: string) {
  const runtime = runtimes.get(workspaceId);
  if (!runtime) return;
  runtimes.delete(workspaceId);
  ending.add(runtime);
  try {
    await runtime.dispose();
  } finally {
    ending.delete(runtime);
  }
}

/** Called once per new runtime (the socket hub subscribes to forward its events). */
export function onStudioRuntimeCreated(listener: (runtime: StudioRuntime) => void) {
  created.on("runtime", listener);
}

export async function stopAllStudioRuntimes() {
  await Promise.all([...runtimes.keys()].map((id) => disposeStudioRuntime(id).catch((error) => logger.warn({ error, id }, "studio runtime stop failed"))));
}
