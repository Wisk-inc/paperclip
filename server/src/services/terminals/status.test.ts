import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The probe into the Debian layer, and `command -v` on the host, are stubbed:
// the point is how they are called, not what a real phone answers.
const calls = vi.hoisted(() => ({
  execFile: [] as Array<{ file: string; args: string[] }>,
  exec: [] as string[],
  linuxAnswer: "claude\ncodex\n",
  hostHas: new Set<string>(),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (file: string, args: string[], _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      calls.execFile.push({ file, args });
      callback(null, { stdout: calls.linuxAnswer, stderr: "" });
    },
    exec: (command: string, _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      calls.exec.push(command);
      const name = command.replace(/^command -v /, "").replace(/^'|'$/g, "");
      if (calls.hostHas.has(name)) callback(null, { stdout: `/usr/bin/${name}\n`, stderr: "" });
      else callback(new Error("not found"), { stdout: "", stderr: "" });
    },
  };
});

const { terminalStatus, imyVenvDir, installedImyVersion, imyUpdateAvailable } = await import("./status.js");
const { bundledImyVersion, compareVersions } = await import("./registry.js");
const { linuxProbeArgv, linuxRootfsDir, linuxRootfsWhole, LINUX_DISTRO } = await import("./linux-layer.js");

/** Where each proot-distro keeps Debian: 5 in containers/debian/rootfs, 4 in installed-rootfs/debian. */
function rootfsOf(prefix: string, version: 4 | 5): string {
  const base = path.join(prefix, "var", "lib", "proot-distro");
  return version === 5 ? path.join(base, "containers", LINUX_DISTRO, "rootfs") : path.join(base, "installed-rootfs", LINUX_DISTRO);
}

/** A Debian that finished installing: its list of packages, apt and its shell are there. */
function wholeDebian(prefix: string, version: 4 | 5 = 5): string {
  const rootfs = rootfsOf(prefix, version);
  mkdirSync(path.join(rootfs, "var", "lib", "dpkg"), { recursive: true });
  mkdirSync(path.join(rootfs, "usr", "bin"), { recursive: true });
  writeFileSync(path.join(rootfs, "var", "lib", "dpkg", "status"), "Package: base-files\n");
  writeFileSync(path.join(rootfs, "usr", "bin", "apt-get"), "");
  writeFileSync(path.join(rootfs, "usr", "bin", "bash"), "");
  return rootfs;
}

describe("terminal status on a phone", () => {
  let prefix: string;
  const saved = { ...process.env };

  beforeEach(() => {
    calls.execFile.length = 0;
    calls.exec.length = 0;
    calls.linuxAnswer = "claude\ncodex\n";
    calls.hostHas = new Set();
    // A Termux-like prefix with Debian installed and python3 present.
    const root = mkdtempSync(path.join(os.tmpdir(), "automa-termux-"));
    prefix = path.join(root, "com.termux", "files", "usr");
    wholeDebian(prefix);
    mkdirSync(path.join(prefix, "bin"), { recursive: true });
    writeFileSync(path.join(prefix, "bin", "python3"), "");
    process.env.PREFIX = prefix;
  });
  afterEach(() => {
    rmSync(path.dirname(path.dirname(path.dirname(prefix))), { recursive: true, force: true });
    process.env = { ...saved };
  });

  it("asks Debian itself, with no outer shell, so Debian's $HOME and $PATH are used", async () => {
    const status = await terminalStatus();

    expect(calls.execFile).toHaveLength(1);
    const { file, args } = calls.execFile[0]!;
    expect([file, ...args].slice(0, 6)).toEqual(["proot-distro", "login", LINUX_DISTRO, "--", "bash", "-lc"]);
    // The script reaches Debian's bash unexpanded.
    expect(args.at(-1)).toContain('export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"');
    expect(calls.exec.some((command) => command.includes("proot-distro"))).toBe(false);

    expect(status.kind).toBe("phone");
    expect(status.tools.find((tool) => tool.id === "claude")?.installed).toBe(true);
    expect(status.tools.find((tool) => tool.id === "codex")?.installed).toBe(true);
  });

  // proot-distro 5 (Termux's current one) moved Debian to containers/debian/rootfs.
  // Looking only in version 4's folder said "not set up" on every such phone, and
  // every tool in Debian showed as not installed.
  it("finds Debian where proot-distro 5 keeps it, and where version 4 kept it", async () => {
    expect(linuxRootfsDir(prefix)).toBe(rootfsOf(prefix, 5));
    expect((await terminalStatus()).linuxReady).toBe(true);

    rmSync(path.join(prefix, "var", "lib", "proot-distro"), { recursive: true, force: true });
    expect(linuxRootfsDir(prefix)).toBeNull();
    calls.execFile.length = 0;
    const none = await terminalStatus();
    expect(none.linuxReady).toBe(false);
    expect(none.tools.find((tool) => tool.id === "claude")?.installed).toBe(false);
    // Nothing is started in a Debian that is not there.
    expect(calls.execFile).toEqual([]);

    wholeDebian(prefix, 4);
    expect(linuxRootfsDir(prefix)).toBe(rootfsOf(prefix, 4));
    const old = await terminalStatus();
    expect(old.linuxReady).toBe(true);
    expect(old.tools.find((tool) => tool.id === "claude")?.installed).toBe(true);

    // Both there (a move that has not finished): the current one is used.
    wholeDebian(prefix, 5);
    expect(linuxRootfsDir(prefix)).toBe(rootfsOf(prefix, 5));
  });

  it("does not call a Debian that was only partly installed ready", async () => {
    rmSync(path.join(prefix, "var", "lib", "proot-distro"), { recursive: true, force: true });
    // What an install that was cut off leaves: the folder, with the first files in it.
    const rootfs = rootfsOf(prefix, 5);
    mkdirSync(path.join(rootfs, "usr", "bin"), { recursive: true });
    writeFileSync(path.join(rootfs, "usr", "bin", "bash"), "");
    expect(linuxRootfsDir(prefix)).toBe(rootfs);
    expect(linuxRootfsWhole(rootfs)).toBe(false);
    calls.execFile.length = 0;
    const status = await terminalStatus();
    expect(status.linuxReady).toBe(false);
    expect(status.tools.find((tool) => tool.id === "claude")?.installed).toBe(false);
    expect(calls.execFile).toEqual([]);

    // An empty list of packages is not a list of packages.
    mkdirSync(path.join(rootfs, "var", "lib", "dpkg"), { recursive: true });
    writeFileSync(path.join(rootfs, "var", "lib", "dpkg", "status"), "");
    writeFileSync(path.join(rootfs, "usr", "bin", "apt-get"), "");
    expect(linuxRootfsWhole(rootfs)).toBe(false);
    writeFileSync(path.join(rootfs, "var", "lib", "dpkg", "status"), "Package: base-files\n");
    expect(linuxRootfsWhole(rootfs)).toBe(true);
    expect((await terminalStatus()).linuxReady).toBe(true);
  });

  it("reports the python the terminal relay runs on", async () => {
    expect((await terminalStatus()).relayReady).toBe(true);

    rmSync(path.join(prefix, "bin", "python3"));
    expect((await terminalStatus()).relayReady).toBe(false);

    calls.hostHas.add("python3");
    expect((await terminalStatus()).relayReady).toBe(true);
  });

  it("looks for IMY inside Debian, with the other Linux tools", async () => {
    calls.linuxAnswer = "claude\nimy\n";
    const status = await terminalStatus();
    expect(calls.execFile.at(-1)!.args.at(-1)).toContain("command -v imy >/dev/null 2>&1 && echo imy");
    expect(status.tools.find((tool) => tool.id === "imy")?.installed).toBe(true);
    expect(status.tools.find((tool) => tool.id === "codex")?.installed).toBe(false);
    expect(calls.exec.some((command) => command.includes("imy"))).toBe(false);
  });
});

describe("keeping IMY up to date", () => {
  let root: string;
  const saved = { ...process.env };

  /** A virtual environment as pip leaves it, holding the given IMY versions. */
  function venvWith(folder: string, versions: Record<string, string>): string {
    for (const [python, version] of Object.entries(versions)) {
      mkdirSync(path.join(folder, "lib", python, "site-packages", `imagenery-${version}.dist-info`), { recursive: true });
      mkdirSync(path.join(folder, "lib", python, "site-packages", "imy"), { recursive: true });
    }
    return folder;
  }

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "automa-imy-"));
    calls.execFile.length = 0;
    calls.exec.length = 0;
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    process.env = { ...saved };
  });

  it("orders versions by their numbers, not their letters", () => {
    expect(compareVersions("1.0.10", "1.0.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.1", "1.0.1")).toBe(0);
    expect(compareVersions("1.0", "1.0.1")).toBeLessThan(0);
    expect(compareVersions("2", "1.9.9")).toBeGreaterThan(0);
    expect(["1.0.10", "1.0.2", "1.0.9"].sort(compareVersions)).toEqual(["1.0.2", "1.0.9", "1.0.10"]);
  });

  it("reads the version of the IMY this server ships from its wheel's name", () => {
    const folder = path.join(root, "imy");
    mkdirSync(folder);
    for (const name of ["imagenery-1.0.9-py3-none-any.whl", "imagenery-1.0.10-py3-none-any.whl", "imagenery-notes.txt", "other-9.9.9-py3-none-any.whl"]) {
      writeFileSync(path.join(folder, name), "");
    }
    expect(bundledImyVersion(folder)).toBe("1.0.10");
    expect(bundledImyVersion(path.join(root, "missing"))).toBeNull();
    // The wheel in this repository, the one the setup script installs.
    expect(bundledImyVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("reads the installed version from the virtual environment, without starting Python", () => {
    expect(installedImyVersion(path.join(root, "none"))).toBeNull();
    expect(installedImyVersion(venvWith(path.join(root, "empty"), {}))).toBeNull();
    expect(installedImyVersion(venvWith(path.join(root, "one"), { "python3.13": "1.0.0" }))).toBe("1.0.0");
    // A Python upgrade leaves the old folder behind: the newest IMY is the one in use.
    expect(installedImyVersion(venvWith(path.join(root, "two"), { "python3.11": "1.0.0", "python3.13": "1.0.3" }))).toBe("1.0.3");
    expect(calls.exec).toEqual([]);
    expect(calls.execFile).toEqual([]);
  });

  it("offers an update only when the IMY Automa installed is older than the one it ships", () => {
    const old = venvWith(path.join(root, "old"), { "python3.13": "1.0.0" });
    expect(imyUpdateAvailable(old, "1.0.1")).toBe(true);
    expect(imyUpdateAvailable(old, "1.0.0")).toBe(false);
    expect(imyUpdateAvailable(old, "0.9.0")).toBe(false);
    // No wheel shipped (IMY comes from PyPI), or an IMY the person installed their own way.
    expect(imyUpdateAvailable(old, null)).toBe(false);
    expect(imyUpdateAvailable(path.join(root, "none"), "1.0.1")).toBe(false);
  });

  it("finds the virtual environment in Debian's home on a phone and in the home folder on a computer", () => {
    // No Debian yet: where the current proot-distro will put it.
    process.env.PREFIX = "/data/data/com.termux/files/usr";
    expect(imyVenvDir(true)).toBe(`/data/data/com.termux/files/usr/var/lib/proot-distro/containers/${LINUX_DISTRO}/rootfs/root/.local/share/imy-venv`);
    expect(imyVenvDir(false, "/home/ada")).toBe("/home/ada/.local/share/imy-venv");

    // A Debian that proot-distro 4 installed and nothing has moved yet: there.
    const prefix = path.join(root, "old", "com.termux", "files", "usr");
    process.env.PREFIX = prefix;
    const moved = wholeDebian(prefix, 4);
    expect(imyVenvDir(true)).toBe(path.join(moved, "root", ".local", "share", "imy-venv"));
    const current = wholeDebian(prefix, 5);
    expect(imyVenvDir(true)).toBe(path.join(current, "root", ".local", "share", "imy-venv"));
  });

  it("marks IMY for an update in the status the Terminals page reads", async () => {
    const prefix = path.join(root, "com.termux", "files", "usr");
    wholeDebian(prefix);
    mkdirSync(path.join(prefix, "bin"), { recursive: true });
    writeFileSync(path.join(prefix, "bin", "python3"), "");
    process.env.PREFIX = prefix;
    const venv = imyVenvDir(true);
    const imy = async () => (await terminalStatus()).tools.find((tool) => tool.id === "imy");

    // Installed and older than the wheel this server ships.
    calls.linuxAnswer = "claude\nimy\n";
    venvWith(venv, { "python3.13": "0.0.1" });
    expect(await imy()).toEqual({ id: "imy", installed: true, update: true });

    // Not installed at all: it is an install, not an update.
    calls.linuxAnswer = "claude\n";
    expect(await imy()).toEqual({ id: "imy", installed: false });

    // Up to date: the same version as the wheel.
    calls.linuxAnswer = "claude\nimy\n";
    rmSync(venv, { recursive: true, force: true });
    venvWith(venv, { "python3.13": bundledImyVersion()! });
    expect(await imy()).toEqual({ id: "imy", installed: true });

    // No other tool is ever marked.
    expect((await terminalStatus()).tools.filter((tool) => "update" in tool)).toEqual([]);
  });
});

describe("the host probe", () => {
  it("quotes what it looks for, so a home folder with spaces or quotes is one word", async () => {
    calls.exec.length = 0;
    calls.hostHas = new Set(["/home/My User/.local/bin/imy"]);
    const { hostHas } = await import("./status.js");
    expect(await hostHas("/home/My User/.local/bin/imy")).toBe(true);
    expect(calls.exec.at(-1)).toBe("command -v '/home/My User/.local/bin/imy'");
    await hostHas("it's; touch /tmp/x");
    expect(calls.exec.at(-1)).toBe("command -v 'it'\\''s; touch /tmp/x'");
  });
});

describe("linux layer probe argv", () => {
  it("passes the script as one argument to Debian's bash", () => {
    expect(linuxProbeArgv("echo $HOME")).toEqual(["proot-distro", "login", LINUX_DISTRO, "--", "bash", "-lc", "echo $HOME"]);
  });
});
