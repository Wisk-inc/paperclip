import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TerminalToolId } from "./registry.js";

/** The proot-distro container Automa sets up on a phone for desktop-Linux tools. */
export const LINUX_DISTRO = "debian";

function shq(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function termuxFilesDir(): string {
  // Everything under here (home, $PREFIX) is where the agent's files live.
  return process.env.PREFIX ? path.dirname(process.env.PREFIX) : "/data/data/com.termux/files";
}

function termuxPrefix(): string {
  return process.env.PREFIX ?? "/data/data/com.termux/files/usr";
}

/**
 * Where proot-distro keeps Debian's files, newest layout first. Version 5
 * (Termux's current one, a rewrite) keeps a container in
 * containers/<name>/rootfs, and moves an install made by version 4 there from
 * installed-rootfs/<name> the first time it is opened. Looking only in the old
 * place said "not installed" on every phone with the new proot-distro.
 */
export function linuxRootfsCandidates(prefix: string = termuxPrefix()): string[] {
  const base = path.join(prefix, "var", "lib", "proot-distro");
  return [path.join(base, "containers", LINUX_DISTRO, "rootfs"), path.join(base, "installed-rootfs", LINUX_DISTRO)];
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** The folder Debian's files are in, read without starting it. Null when there is none. */
export function linuxRootfsDir(prefix: string = termuxPrefix()): string | null {
  return linuxRootfsCandidates(prefix).find(isDirectory) ?? null;
}

/** A file of Debian's, seen from outside it: a link that points inside Debian leads nowhere out here. */
function inRootfs(rootfs: string, file: string): boolean {
  try {
    lstatSync(path.join(rootfs, file));
    return true;
  } catch {
    return false;
  }
}

/**
 * Debian is all there. An install that was cut off (the phone restarted or
 * froze, Android ended Termux) leaves the folder with part of Debian in it,
 * and proot-distro calls that installed. A whole one has its list of packages
 * (unpacked near the end), its shell and apt. linux-setup.sh asks the same.
 */
export function linuxRootfsWhole(rootfs: string): boolean {
  let packages = 0;
  try {
    packages = statSync(path.join(rootfs, "var", "lib", "dpkg", "status")).size;
  } catch {
    return false;
  }
  return packages > 0 && inRootfs(rootfs, "usr/bin/apt-get") && (inRootfs(rootfs, "usr/bin/bash") || inRootfs(rootfs, "bin/bash"));
}

/**
 * The argv that runs a desktop-Linux tool inside the Debian layer on a phone,
 * in the given working directory. The Termux files tree and shared storage are
 * bound in, so the tool sees the same files as the rest of Automa.
 */
export function linuxRunArgv(toolArgv: string[], cwd?: string, envFile?: string): string[] {
  // ~/.local/bin is where the Claude Code installer puts the tool; a login
  // shell in the layer does not always read the ~/.bashrc that names it.
  // An env file (linuxEnvFile) is read and deleted first, before anything else runs.
  const env = envFile ? `. ${shq(envFile)}; rm -f ${shq(envFile)}; ` : "";
  const inner = `${env}export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"; cd ${shq(cwd && cwd.length > 0 ? cwd : termuxFilesDir() + "/home")} 2>/dev/null; exec ${toolArgv.map(shq).join(" ")}`;
  return [
    "proot-distro",
    "login",
    LINUX_DISTRO,
    "--bind",
    termuxFilesDir(),
    "--",
    "bash",
    "-lc",
    inner,
  ];
}

/**
 * Writes the variables a tool needs inside Debian (its API key) to a file
 * only Termux's user can read, in Termux's own tree, which is bound into
 * Debian at the same path. proot-distro starts the Debian side with a clean
 * environment, so a key in the relay's environment never reached the tool:
 * Claude Code and Codex opened signed out. The tool's command reads the file
 * and deletes it before anything else runs; one never read is deleted after a
 * minute. Returns the file's path, or null when there is nothing to pass.
 */
export function linuxEnvFile(env: Record<string, string> | undefined, dir: string = path.join(termuxPrefix(), "tmp")): string | null {
  const entries = Object.entries(env ?? {}).filter(([name]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  if (entries.length === 0) return null;
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `automa-env-${randomUUID()}`);
  writeFileSync(file, entries.map(([name, value]) => `export ${name}=${shq(value)}\n`).join(""), { mode: 0o600, flag: "wx" });
  setTimeout(() => rmSync(file, { force: true }), 60_000).unref?.();
  return file;
}

/**
 * The argv that runs a short check script inside the Debian layer. Run
 * directly (execFile), never through an outer shell: there, a double-quoted
 * script had $HOME and $PATH filled in with Termux's values before Debian
 * saw them, so tools installed in Debian's ~/.local/bin (Claude Code) or
 * /usr/bin never showed as installed.
 */
export function linuxProbeArgv(script: string): string[] {
  return ["proot-distro", "login", LINUX_DISTRO, "--", "bash", "-lc", script];
}

function setupScriptPath(): string {
  // Copied into dist/services/scripts/terminals by the server build.
  return fileURLToPath(new URL("../scripts/terminals/linux-setup.sh", import.meta.url));
}

/**
 * The argv that sets up the Linux layer or installs one tool. Always
 * `bash <script> <action> [tool]`; the script, not a caller, decides what runs.
 */
export function setupScriptArgv(action: "setup" | "install", tool?: TerminalToolId): string[] {
  const argv = ["bash", setupScriptPath(), action];
  if (action === "install" && tool) argv.push(tool);
  return argv;
}
