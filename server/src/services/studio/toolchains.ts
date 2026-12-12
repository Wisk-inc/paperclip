import { accessSync, constants, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STUDIO_LANGUAGES, type StudioLanguage, type StudioToolchainStatus } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { setupScriptArgv } from "../terminals/linux-layer.js";
import { bundledImyVersion } from "../terminals/registry.js";
import { imyUpdateAvailable } from "../terminals/status.js";

export type StudioHostPlatform = StudioToolchainStatus["platform"];

/** Termux (Android), Debian-family Linux, macOS, or something else. */
export function studioHostPlatform(): StudioHostPlatform {
  if (process.platform === "android" || (process.env.PREFIX ?? "").includes("com.termux")) return "termux";
  if (process.platform === "darwin") return "mac";
  if (process.platform === "linux" && (existsSync("/etc/debian_version") || existsSync("/usr/bin/apt-get"))) return "debian";
  return "other";
}

const lookupCache = new Map<string, { at: number; found: string | null }>();
const CACHE_MS = 16_750;

/** The absolute path of `program` on PATH, or null. */
export function findOnPath(program: string, extraDirs: readonly string[] = []): string | null {
  const key = `${program}\0${extraDirs.join(":")}`;
  const cached = lookupCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.found;
  let found: string | null = null;
  const dirs = [...extraDirs, ...(process.env.PATH ?? "").split(path.delimiter)].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, program);
    try {
      accessSync(candidate, constants.X_OK);
      found = candidate;
      break;
    } catch {
      // not here
    }
  }
  lookupCache.set(key, { at: Date.now(), found });
  return found;
}

export function clearToolchainCache() {
  lookupCache.clear();
}

/**
 * Where a person's own tools are linked (pipx, and Automa's IMY installer on a
 * computer): looked in as well as PATH, and put on the PATH of what Studio runs.
 */
export function userBinDir(home: string = os.homedir()): string {
  return path.join(home, ".local", "bin");
}

/** The command that installs a language's toolchain on this host, when we know one. */
export function installCommandFor(language: StudioLanguage, platform = studioHostPlatform()): string | null {
  if (!language.requires) return null;
  // Automa's own installer, the same on every host (what people see is its name, not a command of theirs to type).
  if (language.install.automa) return `Automa's ${language.name} installer`;
  if (platform === "termux") return language.install.termux ? `pkg install -y ${language.install.termux}` : null;
  if (platform === "debian") return language.install.debian ? `sudo apt-get install -y ${language.install.debian}` : null;
  if (platform === "mac") return language.install.mac ? `brew install ${language.install.mac}` : null;
  return null;
}

/**
 * Termux's package installer that survives Android clearing apt's download
 * cache mid-download ("rename failed"): scripts/termux-pkg.sh, which the build
 * copies to dist/services/scripts with the same layout.
 */
export function termuxPkgScript(): string {
  return fileURLToPath(new URL("../scripts/termux-pkg.sh", import.meta.url));
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * What actually runs to install a language's toolchain: on Termux the sturdier
 * installer above (people still see `pkg install -y …`), elsewhere the command shown.
 */
export function installExecCommandFor(language: StudioLanguage, platform = studioHostPlatform()): string | null {
  const shown = installCommandFor(language, platform);
  if (!shown) return null;
  if (language.install.automa) return setupScriptArgv("install", language.install.automa).map(shellQuote).join(" ");
  if (platform === "termux" && language.install.termux) return `bash ${shellQuote(termuxPkgScript())} ${language.install.termux}`;
  return shown;
}

/**
 * The version this Automa ships of a tool its own installer put here, when the
 * installed one is older. An update of Automa brings a newer IMY as a file; it
 * is installed only when someone asks, here as on the Terminals page. Without
 * this a fix in IMY never reached a person who runs it from App Studio alone.
 */
export function shippedUpdateFor(language: StudioLanguage): string | null {
  if (language.install.automa !== "imy") return null;
  try {
    return imyUpdateAvailable() ? bundledImyVersion() : null;
  } catch {
    return null;
  }
}

/**
 * The toolchain install running on this server, if any. One at a time: apt, pkg and pip
 * each hold a lock of their own, and two installs at once (a second tap, another page,
 * another project) failed on it or broke each other's packages. Only the page that
 * started one knew of it before.
 */
let installRunning: { languageId: string; since: number } | null = null;

export function toolchainInstallRunning() {
  return installRunning;
}

/** Runs `install` as the server's one toolchain install; refuses (409) while another runs. */
export async function asTheToolchainInstall<T>(language: StudioLanguage, install: () => Promise<T>): Promise<T> {
  if (installRunning) {
    const other = STUDIO_LANGUAGES.find((item) => item.id === installRunning?.languageId);
    throw conflict(
      other && other.id !== language.id
        ? `Automa is installing ${other.requires ?? other.name} right now. Try again when it has finished.`
        : `Automa is already installing ${language.requires ?? language.name}. Its progress shows in the console.`,
      { code: "studio_install_running", languageId: installRunning.languageId },
    );
  }
  installRunning = { languageId: language.id, since: Date.now() };
  try {
    return await install();
  } finally {
    installRunning = null;
  }
}

export function toolchainStatus(language: StudioLanguage): StudioToolchainStatus {
  const platform = studioHostPlatform();
  const available = !language.requires || findOnPath(language.requires, [userBinDir()]) !== null;
  return {
    languageId: language.id,
    requires: language.requires,
    available,
    installCommand: available ? null : installCommandFor(language, platform),
    note: language.install.note ?? null,
    platform,
    update: available ? shippedUpdateFor(language) : null,
    installing: installRunning?.languageId === language.id,
  };
}

export function allToolchainStatuses(): StudioToolchainStatus[] {
  return STUDIO_LANGUAGES.map(toolchainStatus);
}
