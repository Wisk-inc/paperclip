import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STUDIO_LANGUAGES, searchStudioLanguages, studioEditorLanguageForPath } from "@paperclipai/shared";
import { isGatewayPathAllowed } from "../services/studio/gateway.js";
import {
  createStudioEntry,
  deleteStudioEntry,
  listTree,
  moveStudioEntry,
  normalizeStudioPath,
  readStudioFile,
  resolveInside,
  saveUploadedFile,
  saveUploadedTempFile,
  writeStudioFile,
} from "../services/studio/files.js";
import { detectStudioLanguage, nameIsClaimed, normalizeShareCode, studioService, validateGitUrl } from "../services/studio/service.js";
import { studioChildEnv } from "../services/studio/runner.js";
import {
  asTheToolchainInstall,
  clearToolchainCache,
  installCommandFor,
  installExecCommandFor,
  shippedUpdateFor,
  toolchainStatus,
  userBinDir,
} from "../services/studio/toolchains.js";
import { bundledImyVersion } from "../services/terminals/registry.js";

// `git clone` without a network: the files a test sets here appear as the cloned repository. Everything else runs as it is.
const cloned = vi.hoisted(() => ({ files: null as Record<string, string> | null }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const [command, argv] = args as unknown as [string, string[]];
      if (command !== "git" || argv?.[0] !== "clone" || !cloned.files) return actual.spawn(...args);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
      const target = argv.at(-1)!;
      setImmediate(() => {
        for (const [name, content] of Object.entries(cloned.files!)) {
          mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
          writeFileSync(path.join(target, name), content);
        }
        child.emit("close", 0);
      });
      return child;
    },
  };
});

describe("Studio collaborator gateway", () => {
  it("passes the guest page, guest API, previews, and static assets", () => {
    for (const allowed of [
      "/studio-guest/",
      "/studio-guest",
      "/api/studio-guest/join",
      "/api/studio-guest/ws",
      "/api/studio-preview/abc123/index.html",
      "/api/agent-avatars/cap-v1/palette/idle.png",
      "/assets/index-abc.js",
      "/fonts/inter.woff2",
      "/favicon.ico",
    ]) {
      expect(isGatewayPathAllowed(allowed, false), allowed).toBe(true);
    }
  });

  it("refuses the board, the rest of the API, and traversal", () => {
    for (const refused of [
      "/",
      "/NOR/dashboard",
      "/api/companies",
      "/api/studio/workspaces/x/file",
      "/api/companies/x/studio/ai-keys",
      "/api/health",
      "/studio-guest/../api/companies",
      "/src/main.tsx",
      "/@fs/home/user/.ssh/id_rsa",
    ]) {
      expect(isGatewayPathAllowed(refused, false), refused).toBe(false);
    }
  });

  it("serves Vite modules only in development, never hidden files or keys", () => {
    expect(isGatewayPathAllowed("/src/main.tsx", true)).toBe(true);
    expect(isGatewayPathAllowed("/@fs/repo/node_modules/.pnpm/react/index.js", true)).toBe(true);
    expect(isGatewayPathAllowed("/@fs/repo/packages/shared/src/index.ts", true)).toBe(true);
    expect(isGatewayPathAllowed("/@fs/repo/.env", true)).toBe(false);
    expect(isGatewayPathAllowed("/@fs/home/user/.ssh/id_rsa", true)).toBe(false);
    expect(isGatewayPathAllowed("/@fs/repo/instance/secrets/master.key", true)).toBe(false);
    expect(isGatewayPathAllowed("/@fs/repo/release.jks", true)).toBe(false);
  });
});

describe("Studio files", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "studio-files-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("normalizes paths and refuses ones that leave the project", async () => {
    expect(normalizeStudioPath("src\\app.py")).toBe("src/app.py");
    expect(normalizeStudioPath("./a//b.txt")).toBe("a/b.txt");
    await expect(resolveInside(root, "../outside.txt")).rejects.toThrow();
    await expect(resolveInside(root, "/etc/passwd")).rejects.toThrow();
  });

  it("refuses to follow a symlink out of the project", async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "studio-outside-"));
    try {
      await writeFile(path.join(outside, "secret.txt"), "secret");
      await symlink(outside, path.join(root, "link"));
      await expect(readStudioFile(root, "link/secret.txt")).rejects.toThrow();
      await expect(writeStudioFile(root, "link/new.txt", "x")).rejects.toThrow();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("saves with versions and rejects a stale save", async () => {
    const first = await writeStudioFile(root, "main.py", 'print("a")\n');
    const read = await readStudioFile(root, "main.py");
    expect(read.content).toBe('print("a")\n');
    expect(read.version).toBe(first.version);
    await writeStudioFile(root, "main.py", 'print("b")\n', read.version);
    await expect(writeStudioFile(root, "main.py", 'print("c")\n', read.version)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a save made from the copy of a file that was deleted or moved since, instead of bringing it back", async () => {
    const opened = await writeStudioFile(root, "app.js", "console.log(1);\n");
    await mkdir(path.join(root, "lib"), { recursive: true });
    await import("node:fs/promises").then((fs) => fs.rename(path.join(root, "app.js"), path.join(root, "lib", "app.js")));
    await expect(writeStudioFile(root, "app.js", "console.log(2);\n", opened.version)).rejects.toMatchObject({
      status: 409,
      details: { code: "studio_file_gone" },
    });
    await expect(stat(path.join(root, "app.js"))).rejects.toThrow();
    // Saved again on purpose (no version named), it is written where it was.
    await writeStudioFile(root, "app.js", "console.log(2);\n", null);
    expect(await readFile(path.join(root, "app.js"), "utf8")).toBe("console.log(2);\n");
  });

  it("accepts only one of two saves made from the same version at the same moment", async () => {
    let version = (await writeStudioFile(root, "notes.txt", "start")).version;
    for (let round = 0; round < 20; round += 1) {
      const results = await Promise.allSettled([
        writeStudioFile(root, "notes.txt", `a${round}`, version),
        writeStudioFile(root, "notes.txt", `b${round}`, version),
      ]);
      const saved = results.filter((result) => result.status === "fulfilled");
      const refused = results.filter((result) => result.status === "rejected");
      expect(saved, `round ${round}`).toHaveLength(1);
      expect(refused, `round ${round}`).toHaveLength(1);
      expect(refused[0]).toMatchObject({ reason: { status: 409, details: { code: "studio_file_changed" } } });
      // The one refused is told what the file holds now: the other device's save.
      const winner = (saved[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof writeStudioFile>>>).value;
      expect((refused[0] as PromiseRejectedResult).reason.details.content).toBe(winner.content);
      expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe(winner.content);
      version = winner.version;
    }
  });

  it("says a path was not there instead of reporting it deleted", async () => {
    await writeStudioFile(root, "here.txt", "x");
    await deleteStudioEntry(root, "here.txt");
    await expect(deleteStudioEntry(root, "here.txt")).rejects.toMatchObject({ status: 404, message: "Nothing to delete at that path" });
    await expect(deleteStudioEntry(root, "never/was.txt")).rejects.toMatchObject({ status: 404 });
    // Callers that only need it gone (undoing a file's creation, an accepted deletion) are not refused.
    await expect(deleteStudioEntry(root, "here.txt", { missingOk: true })).resolves.toBeUndefined();
  });

  it("creates, moves, uploads, lists, and deletes", async () => {
    await createStudioEntry(root, "src", "folder");
    await createStudioEntry(root, "src/app.js", "file");
    await moveStudioEntry(root, "src/app.js", "src/server.js");
    const uploaded = await saveUploadedFile(root, "assets", "logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
    expect(uploaded).toBe("assets/logo.png");
    // Uploads arrive as temporary files and are moved into the project.
    const temp = path.join(await mkdtemp(path.join(os.tmpdir(), "studio-upload-")), "part");
    await writeFile(temp, "hello");
    expect(await saveUploadedTempFile(root, "docs", "../../notes.txt", temp)).toBe("docs/notes.txt");
    expect(await readFile(path.join(root, "docs", "notes.txt"), "utf8")).toBe("hello");
    await expect(readFile(temp)).rejects.toThrow();
    const binary = await readStudioFile(root, "assets/logo.png");
    expect(binary.binary).toBe(true);
    expect(binary.content).toBeNull();
    await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(path.join(root, "bin"), { recursive: true });
    await writeFile(path.join(root, "bin", "cli.js"), "#!/usr/bin/env node\n");
    await mkdir(path.join(root, "dist"), { recursive: true });
    for (let i = 0; i < 205; i += 1) await writeFile(path.join(root, "dist", `chunk-${i}.js`), "");
    const tree = await listTree(root);
    const names = tree.map((node) => node.name);
    expect(names).toContain("src");
    expect(names).toContain("assets");
    // People's own bin/ is listed; a big build output and dependencies are not.
    const byName = new Map(tree.map((node) => [node.name, node]));
    expect(byName.get("bin")?.children?.map((child) => child.name)).toEqual(["cli.js"]);
    expect(byName.get("dist")).toMatchObject({ unlisted: true, unlistedReason: "large", children: [] });
    expect(byName.get("node_modules")).toMatchObject({ unlisted: true, unlistedReason: "dependencies" });
    await deleteStudioEntry(root, "src");
    await expect(readFile(path.join(root, "src", "server.js"))).rejects.toThrow();
  });
});

describe("Studio projects", () => {
  it("accepts https Git links and refuses others", () => {
    expect(validateGitUrl("https://github.com/owner/repo/")).toBe("https://github.com/owner/repo");
    expect(() => validateGitUrl("file:///etc")).toThrow();
    expect(() => validateGitUrl("ext::sh -c touch /tmp/pwned")).toThrow();
    expect(() => validateGitUrl("https://user:token@github.com/owner/repo")).toThrow();
  });

  it("reads share codes forgivingly", () => {
    expect(normalizeShareCode(" ab12-cd34 ")).toBe("AB12CD34");
  });

  it("refuses a guest name someone in the project already has, however it is spelled", () => {
    const taken = ["Sam Rivera", "jordan"];
    expect(nameIsClaimed("Jordan", taken)).toBe(true);
    expect(nameIsClaimed("  sam   RIVERA ", taken)).toBe(true);
    expect(nameIsClaimed("Sam\u200bRivera", ["Sam Rivera"])).toBe(false);
    expect(nameIsClaimed("Owner", [])).toBe(true);
    expect(nameIsClaimed("automa", [])).toBe(true);
    expect(nameIsClaimed("", [])).toBe(true);
    expect(nameIsClaimed("Alex", taken)).toBe(false);
  });

  it("refuses a key for the free models, which need none", async () => {
    await expect(studioService({} as never).saveAiKey("company_1", "user_1", "free", "sk-free-0123456789", null)).rejects.toMatchObject({
      status: 400,
      message: "The free models need no key",
    });
  });

  it("keeps a cloned project whose package.json is not strict JSON (a byte order mark, comments, a trailing comma)", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "studio-clone-"));
    process.env.PAPERCLIP_STUDIO_DIR = dir;
    // Just enough of the database for one project's row.
    const fakeDb = () => {
      const state = { row: null as Record<string, unknown> | null, deleted: 0 };
      const db = {
        insert: () => ({
          values: (values: Record<string, unknown>) => ({
            returning: async () => [(state.row = { id: randomUUID(), runCommand: null, shareEnabled: false, shareCode: null, shareExpiresAt: null, lastRunAt: null, archivedAt: null, createdAt: new Date(), updatedAt: new Date(), ...values })],
          }),
        }),
        update: () => ({ set: (values: Record<string, unknown>) => ({ where: () => ({ returning: async () => [(state.row = { ...state.row, ...values })] }) }) }),
        delete: () => ({ where: async () => void (state.deleted += 1) }),
      };
      return { db, state };
    };
    try {
      const { studioWorkspaceDirs } = await import("../services/studio/files.js");
      for (const [packageJson, runCommand] of [
        ['\uFEFF{ "scripts": { "dev": "vite" } }', "npm install --no-audit --no-fund && npm run dev"],
        ['{\n  // our scripts\n  "scripts": { "start": "node server.js", },\n}', "npm install --no-audit --no-fund && node ."],
      ] as const) {
        cloned.files = { "package.json": packageJson, "index.js": "" };
        const { db, state } = fakeDb();
        const workspace = await studioService(db as never).create({ companyId: "company_1", userId: null, name: "Cloned", language: "auto", gitUrl: "https://github.com/owner/repo" });
        expect(workspace.runCommand).toBe(runCommand);
        expect(state.deleted).toBe(0);
        expect(await readFile(path.join(studioWorkspaceDirs("company_1", workspace.id).files, "package.json"), "utf8")).toBe(packageJson);
      }
    } finally {
      cloned.files = null;
      delete process.env.PAPERCLIP_STUDIO_DIR;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("guesses a cloned project's language", () => {
    expect(detectStudioLanguage(["package.json", "vite.config.ts", "src/main.tsx"])).toBe("vite-react");
    expect(detectStudioLanguage(["requirements.txt", "app.py"])).toBe("python");
    expect(detectStudioLanguage(["go.mod", "main.go"])).toBe("go");
    expect(detectStudioLanguage(["index.html", "style.css"])).toBe("html");
  });

  it("keeps secrets out of the apps it runs", () => {
    const planted = {
      DATABASE_MIGRATION_URL: "postgres://automa:hunter2@127.0.0.1:5432/automa",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer collector-key",
    };
    const before = Object.fromEntries(Object.keys(planted).map((key) => [key, process.env[key]]));
    Object.assign(process.env, planted);
    try {
      const env = studioChildEnv({ PORT: "4000" });
      expect(env.PORT).toBe("4000");
      for (const key of Object.keys(planted)) expect(env[key], key).toBeUndefined();
      for (const key of Object.keys(env)) {
        expect(key).not.toMatch(/SECRET|TOKEN|PASSWORD|DATABASE_URL|API_KEY/i);
      }
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("never tells a program that the console is a terminal", () => {
    // Python's Rich (pip, IMY) reads any value of FORCE_COLOR, "0" too, as "a
    // terminal is reading" and draws its spinner: one console line a frame.
    const planted = { FORCE_COLOR: "1", CLICOLOR_FORCE: "1", TTY_COMPATIBLE: "1", TTY_INTERACTIVE: "1" };
    const before = Object.fromEntries(Object.keys(planted).map((key) => [key, process.env[key]]));
    Object.assign(process.env, planted);
    try {
      const env = studioChildEnv();
      for (const key of Object.keys(planted)) expect(key in env, key).toBe(false);
      // Colour is turned off by the variable that says only that.
      expect(env.NO_COLOR).toBe("1");
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    for (const key of Object.keys(planted)) expect(key in studioChildEnv(), key).toBe(false);
  });
});

describe("Studio language catalog", () => {
  it("offers more than 50 languages, each runnable", () => {
    expect(STUDIO_LANGUAGES.length).toBeGreaterThan(50);
    const ids = new Set<string>();
    for (const language of STUDIO_LANGUAGES) {
      expect(ids.has(language.id), language.id).toBe(false);
      ids.add(language.id);
      expect(Object.keys(language.files).length, language.id).toBeGreaterThan(0);
      expect(language.files[language.entry], `${language.id} entry`).toBeDefined();
      if (language.kind !== "static") {
        expect(language.run, language.id).toBeTruthy();
        expect(language.requires, language.id).toBeTruthy();
      }
      if (language.kind === "web") expect(language.run + Object.values(language.files).join("\n"), language.id).toMatch(/PORT/);
    }
  });

  it("finds languages by name and alias", () => {
    expect(searchStudioLanguages("python")[0]?.id).toBe("python");
    expect(searchStudioLanguages("golang")[0]?.id).toBe("go");
    expect(searchStudioLanguages("zzzz")).toEqual([]);
  });

  it("highlights files by extension", () => {
    expect(studioEditorLanguageForPath("src/App.tsx")).toBe("TSX");
    expect(studioEditorLanguageForPath("main.py")).toBe("Python");
    expect(studioEditorLanguageForPath("Dockerfile")).toBe("Dockerfile");
  });
});

// IMY was a tool on the Terminals page only: nobody looking for a language to
// start an app in found it.
describe("IMY in Studio", () => {
  const imy = () => STUDIO_LANGUAGES.find((language) => language.id === "imy")!;
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  let home = "";
  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "studio-imy-"));
    process.env.HOME = home;
    clearToolchainCache();
  });
  afterEach(async () => {
    process.env.HOME = savedHome;
    process.env.PATH = savedPath;
    clearToolchainCache();
    await rm(home, { recursive: true, force: true });
  });

  it("is a language to start an app in, listed with the popular ones and found by name", () => {
    expect(imy()).toMatchObject({ name: "IMY", kind: "cli", entry: "main.imy", run: "imy run main.imy", requires: "imy", popular: true });
    // The starter is IMY's own hello: its first line is the header every blueprint needs.
    expect(imy().files["main.imy"]).toMatch(/^# \("prints a greeting[^\n]*"\)\nname = "Ava"\n/);
    expect(searchStudioLanguages("imy")[0]?.id).toBe("imy");
    expect(searchStudioLanguages("imagenery")[0]?.id).toBe("imy");
    // Among the first few, where the picker shows them without scrolling.
    expect(STUDIO_LANGUAGES.findIndex((language) => language.id === "imy")).toBeLessThan(5);
    expect(studioEditorLanguageForPath("main.imy")).toBe("Python");
  });

  it("is what an imported project with a blueprint in it is taken for", () => {
    expect(detectStudioLanguage(["main.imy"])).toBe("imy");
    expect(detectStudioLanguage(["notes.imy", "helper.py", "README.md"])).toBe("imy");
    expect(detectStudioLanguage(["main.py"])).toBe("python");
  });

  it("is installed once at a time on a server: a second install is refused while one runs, and the status says so", async () => {
    const python = STUDIO_LANGUAGES.find((language) => language.id === "python")!;
    let finish: () => void = () => undefined;
    const first = asTheToolchainInstall(imy(), () => new Promise<string>((resolve) => (finish = () => resolve("done"))));
    expect(toolchainStatus(imy()).installing).toBe(true);
    expect(toolchainStatus(python).installing).toBe(false);
    await expect(asTheToolchainInstall(imy(), async () => "again")).rejects.toMatchObject({ status: 409, details: { code: "studio_install_running" } });
    // Another language waits too: apt, pkg and pip each hold one lock.
    await expect(asTheToolchainInstall(python, async () => "python")).rejects.toMatchObject({ status: 409 });
    finish();
    await expect(first).resolves.toBe("done");
    expect(toolchainStatus(imy()).installing).toBe(false);
    await expect(asTheToolchainInstall(python, async () => "python")).resolves.toBe("python");
    // An install that fails lets the next one go.
    await expect(asTheToolchainInstall(python, async () => Promise.reject(new Error("no network")))).rejects.toThrow("no network");
    await expect(asTheToolchainInstall(python, async () => "after")).resolves.toBe("after");
  });

  it("is installed by Automa's own installer on every kind of host, never by a package manager", () => {
    for (const platform of ["termux", "debian", "mac", "other"] as const) {
      expect(installCommandFor(imy(), platform)).toBe("Automa's IMY installer");
      const exec = installExecCommandFor(imy(), platform)!;
      expect(exec).toMatch(/^'bash' '[^']*linux-setup\.sh' 'install' 'imy'$/);
      expect(exec).not.toMatch(/sudo|pkg install|apt-get|brew/);
    }
  });

  it("is found where the installer links it on a computer, and is on the path of what Studio runs", async () => {
    process.env.PATH = "/usr/bin:/bin";
    expect(toolchainStatus(imy())).toMatchObject({ available: false, installCommand: "Automa's IMY installer" });
    expect(userBinDir()).toBe(path.join(home, ".local", "bin"));
    await mkdir(userBinDir(), { recursive: true });
    await writeFile(path.join(userBinDir(), "imy"), "#!/bin/sh\n", { mode: 0o755 });
    clearToolchainCache();
    expect(toolchainStatus(imy())).toMatchObject({ available: true, installCommand: null });
    expect(studioChildEnv().PATH!.split(path.delimiter)).toContain(userBinDir());
    // Not twice when it is already there.
    process.env.PATH = `/usr/bin:${userBinDir()}:/bin`;
    expect(studioChildEnv().PATH!.split(path.delimiter).filter((dir) => dir === userBinDir())).toHaveLength(1);
  });

  it("says when this Automa came with a newer IMY than the one installed, and only then", async () => {
    const shipped = bundledImyVersion()!;
    expect(shipped).toMatch(/^\d+\.\d+\.\d+$/);
    process.env.PATH = "/usr/bin:/bin";
    const packages = path.join(home, ".local", "share", "imy-venv", "lib", "python3.13", "site-packages");
    const installed = async (version: string | null) => {
      await rm(packages, { recursive: true, force: true });
      if (version) await mkdir(path.join(packages, `imagenery-${version}.dist-info`), { recursive: true });
      clearToolchainCache();
      return toolchainStatus(imy());
    };
    // Not installed: there is nothing to update, it is offered as an install.
    await installed("1.0.0");
    expect(toolchainStatus(imy())).toMatchObject({ available: false, update: null });
    await mkdir(userBinDir(), { recursive: true });
    await writeFile(path.join(userBinDir(), "imy"), "#!/bin/sh\n", { mode: 0o755 });
    // An older one that Automa installed: the newer version is named, and it still runs.
    expect(await installed("1.0.0")).toMatchObject({ available: true, installCommand: null, update: shipped });
    // The same version, or a newer one someone put there: nothing to offer.
    expect(await installed(shipped)).toMatchObject({ available: true, update: null });
    expect(await installed("99.0.0")).toMatchObject({ available: true, update: null });
    // An IMY installed some other way is its owner's to update.
    expect(await installed(null)).toMatchObject({ available: true, update: null });
    // No other language has an update of Automa's to offer.
    await installed("1.0.0");
    expect(shippedUpdateFor(STUDIO_LANGUAGES.find((language) => language.id === "python")!)).toBeNull();
    expect(shippedUpdateFor(imy())).toBe(shipped);
  });

  it("runs on Automa's free models: what Studio starts is handed the bridge, as the IMY terminal is", () => {
    const env = studioChildEnv({ PORT: "4000" });
    expect(env.AUTOMA_IMY_BRIDGE_SCRIPT).toMatch(/free-complete\.mjs$/);
    // On a computer: this server's own Node runs it. The path is one word whatever is in it.
    expect(env.IMY_AUTOMA_BRIDGE).toBe(`'${process.execPath}' '${env.AUTOMA_IMY_BRIDGE_SCRIPT}'`);
    // The service token is in the bridge, never in the environment.
    for (const key of Object.keys(env)) expect(key).not.toMatch(/SECRET|TOKEN|PASSWORD|API_KEY/i);
  });
});

describe("Studio checkpoints and zips", () => {
  let dir: string;
  const companyId = "company_1";
  const workspaceId = "workspace_1";
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-cp-"));
    process.env.PAPERCLIP_STUDIO_DIR = dir;
  });
  afterEach(async () => {
    delete process.env.PAPERCLIP_STUDIO_DIR;
    await rm(dir, { recursive: true, force: true });
  });

  it("saves, restores, and can undo a restore, leaving dependencies alone", async () => {
    const { createCheckpoint, restoreCheckpoint, listCheckpoints } = await import("../services/studio/checkpoints.js");
    const { studioWorkspaceDirs } = await import("../services/studio/files.js");
    const files = studioWorkspaceDirs(companyId, workspaceId).files;
    await mkdir(path.join(files, "node_modules", "dep"), { recursive: true });
    await writeFile(path.join(files, "node_modules", "dep", "index.js"), "dep");
    await writeFile(path.join(files, "app.py"), "v1");
    const first = await createCheckpoint(companyId, workspaceId, { label: "v1", kind: "manual", by: "me" });
    expect(first.fileCount).toBe(1);
    await writeFile(path.join(files, "app.py"), "v2");
    await writeFile(path.join(files, "new.py"), "new");
    const { safety } = await restoreCheckpoint(companyId, workspaceId, first.id, "me");
    expect(await readFile(path.join(files, "app.py"), "utf8")).toBe("v1");
    await expect(readFile(path.join(files, "new.py"))).rejects.toThrow();
    expect(await readFile(path.join(files, "node_modules", "dep", "index.js"), "utf8")).toBe("dep");
    await restoreCheckpoint(companyId, workspaceId, safety.id, "me");
    expect(await readFile(path.join(files, "app.py"), "utf8")).toBe("v2");
    expect((await listCheckpoints(companyId, workspaceId)).map((entry) => entry.kind)).toContain("restore");
    await expect(restoreCheckpoint(companyId, workspaceId, "00000000-0000-0000-0000-000000000000", "me")).rejects.toThrow();
  });

  it("leaves what a checkpoint can't hold: large files and dependency folders at any depth", async () => {
    const { createCheckpoint, restoreCheckpoint } = await import("../services/studio/checkpoints.js");
    const { studioWorkspaceDirs } = await import("../services/studio/files.js");
    const files = studioWorkspaceDirs(companyId, workspaceId).files;
    const big = 10 * 1024 * 1024 + 1;
    await mkdir(path.join(files, "assets"), { recursive: true });
    await mkdir(path.join(files, "packages", "web", "node_modules", "dep"), { recursive: true });
    await writeFile(path.join(files, "assets", "intro.mp4"), Buffer.alloc(big));
    await writeFile(path.join(files, "packages", "web", "node_modules", "dep", "index.js"), "dep");
    await writeFile(path.join(files, "packages", "web", "app.js"), "v1");
    const first = await createCheckpoint(companyId, workspaceId, { label: "v1", kind: "manual", by: "me" });
    expect(first.skippedFiles).toBe(1);
    await writeFile(path.join(files, "packages", "web", "app.js"), "v2");
    await writeFile(path.join(files, "packages", "web", "new.js"), "new");
    await restoreCheckpoint(companyId, workspaceId, first.id, "me");
    expect(await readFile(path.join(files, "packages", "web", "app.js"), "utf8")).toBe("v1");
    await expect(readFile(path.join(files, "packages", "web", "new.js"))).rejects.toThrow();
    expect((await stat(path.join(files, "assets", "intro.mp4"))).size).toBe(big);
    expect(await readFile(path.join(files, "packages", "web", "node_modules", "dep", "index.js"), "utf8")).toBe("dep");
  });

  it("leaves the project's links as they are, says so, and writes nothing through them", async () => {
    const { createCheckpoint, restoreCheckpoint } = await import("../services/studio/checkpoints.js");
    const { studioWorkspaceDirs } = await import("../services/studio/files.js");
    const files = studioWorkspaceDirs(companyId, workspaceId).files;
    const outside = path.join(dir, "outside");
    await mkdir(path.join(files, "data"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(files, "app.py"), "v1");
    await writeFile(path.join(files, "data", "notes.txt"), "v1 notes");
    const first = await createCheckpoint(companyId, workspaceId, { label: "v1", kind: "manual", by: "me" });
    // Since then: a link to a file, and the data folder replaced by a link to a folder elsewhere.
    await symlink("app.py", path.join(files, "main.py"));
    await rm(path.join(files, "data"), { recursive: true });
    await symlink(outside, path.join(files, "data"));
    await writeFile(path.join(files, "app.py"), "v2");

    const result = await restoreCheckpoint(companyId, workspaceId, first.id, "me");
    expect(await readlink(path.join(files, "main.py"))).toBe("app.py");
    expect(await readlink(path.join(files, "data"))).toBe(outside);
    expect(result.linksLeft).toEqual(["data", "main.py"]);
    expect(result.leftAsIs).toEqual([]);
    // The checkpoint's data/notes.txt was not written through the link into the folder elsewhere.
    await expect(readFile(path.join(outside, "notes.txt"))).rejects.toThrow();
    expect(await readFile(path.join(files, "app.py"), "utf8")).toBe("v1");
  });

  it("leaves a file that outgrew the snapshot limit as it is, and says so, instead of replacing it with the old small copy", async () => {
    const { createCheckpoint, restoreCheckpoint } = await import("../services/studio/checkpoints.js");
    const { studioWorkspaceDirs } = await import("../services/studio/files.js");
    const files = studioWorkspaceDirs(companyId, workspaceId).files;
    const big = 10 * 1024 * 1024 + 1;
    await mkdir(files, { recursive: true });
    await writeFile(path.join(files, "data.db"), "v1");
    await writeFile(path.join(files, "app.py"), "v1");
    const first = await createCheckpoint(companyId, workspaceId, { label: "v1", kind: "manual", by: "me" });
    expect(first.skippedFiles).toBe(0);
    // The database grows past what a checkpoint can hold.
    await writeFile(path.join(files, "data.db"), Buffer.alloc(big, 7));
    await writeFile(path.join(files, "app.py"), "v2");
    const result = await restoreCheckpoint(companyId, workspaceId, first.id, "me");
    // The safety checkpoint could not hold it, so nothing else has the current version: it stays.
    expect(result.safety.skippedFiles).toBe(1);
    expect((await stat(path.join(files, "data.db"))).size).toBe(big);
    expect(result.leftAsIs).toEqual(["data.db"]);
    // Everything else went back.
    expect(await readFile(path.join(files, "app.py"), "utf8")).toBe("v1");
    // Undoing the restore keeps it too.
    const undone = await restoreCheckpoint(companyId, workspaceId, result.safety.id, "me");
    expect((await stat(path.join(files, "data.db"))).size).toBe(big);
    expect(await readFile(path.join(files, "app.py"), "utf8")).toBe("v2");
    expect(undone.leftAsIs).toEqual(["data.db"]);
  });

  it("goes back to the oldest checkpoint when the list is full", async () => {
    const { createCheckpoint, restoreCheckpoint, listCheckpoints } = await import("../services/studio/checkpoints.js");
    const { studioWorkspaceDirs } = await import("../services/studio/files.js");
    const dirs = studioWorkspaceDirs(companyId, workspaceId);
    await mkdir(dirs.files, { recursive: true });
    await writeFile(path.join(dirs.files, "app.py"), "oldest");
    const oldest = await createCheckpoint(companyId, workspaceId, { label: "oldest", kind: "manual", by: "me" });
    // Twenty-nine newer ones fill the list of thirty.
    const indexFile = path.join(dirs.meta, "checkpoints", "index.json");
    const index = JSON.parse(await readFile(indexFile, "utf8"));
    index[0].createdAt = "2020-01-01T00:00:00.000Z";
    for (let i = 0; i < 29; i += 1) {
      index.push({ ...index[0], id: randomUUID(), label: `newer ${i}`, createdAt: new Date(Date.UTC(2021, 0, 1, 0, i)).toISOString() });
    }
    await writeFile(indexFile, JSON.stringify(index));
    await writeFile(path.join(dirs.files, "app.py"), "latest");
    await restoreCheckpoint(companyId, workspaceId, oldest.id, "me");
    expect(await readFile(path.join(dirs.files, "app.py"), "utf8")).toBe("oldest");
    const ids = (await listCheckpoints(companyId, workspaceId)).map((entry) => entry.id);
    expect(ids).toHaveLength(30);
    expect(ids).toContain(oldest.id);
  });

  it("zips the project without dependencies or symlinks", async () => {
    const { streamProjectZip } = await import("../services/studio/checkpoints.js");
    const { unzipSync, strFromU8 } = await import("fflate");
    const root = path.join(dir, "project");
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, "node_modules", "x"), { recursive: true });
    await writeFile(path.join(root, "src", "app.js"), "console.log(1)");
    await writeFile(path.join(root, "node_modules", "x", "i.js"), "x");
    await symlink("/etc", path.join(root, "etc-link"));
    const chunks: Uint8Array[] = [];
    await streamProjectZip(root, "", async (chunk) => {
      chunks.push(chunk);
    });
    const entries = unzipSync(Buffer.concat(chunks));
    expect(Object.keys(entries)).toEqual(["src/app.js"]);
    expect(strFromU8(entries["src/app.js"]!)).toBe("console.log(1)");
    const folderChunks: Uint8Array[] = [];
    await streamProjectZip(root, "src", async (chunk) => {
      folderChunks.push(chunk);
    });
    expect(Object.keys(unzipSync(Buffer.concat(folderChunks)))).toEqual(["src/app.js"]);
  });

  it("cleans model suggestions", async () => {
    const { cleanCompletion } = await import("../services/studio/assistant.js");
    expect(cleanCompletion('```python\nt("hi")\n```', "prin")).toBe('t("hi")');
    expect(cleanCompletion('print("hi")', "print")).toBe('("hi")');
    expect(cleanCompletion("a\nb\nc\nd\ne\nf\ng\nh\ni\nj", "")).toBe("a\nb\nc\nd\ne\nf\ng\nh");
  });
});

describe("Studio live typing", () => {
  function fakeSocket() {
    const sent: Array<Record<string, any>> = [];
    const listeners = new Map<string, Array<(data?: unknown) => void>>();
    return {
      sent,
      readyState: 1,
      send: (data: string) => void sent.push(JSON.parse(data)),
      close: () => undefined,
      on: (event: string, listener: (data?: unknown) => void) => void listeners.set(event, [...(listeners.get(event) ?? []), listener]),
      emit: (event: string, data?: unknown) => listeners.get(event)?.forEach((listener) => listener(data)),
      type: (event: object) => listeners.get("message")?.forEach((listener) => listener(JSON.stringify(event))),
    };
  }

  it("caps everyone's live typing in a project and tells the person typing", async () => {
    const { studioHub } = await import("../services/studio/hub.js");
    const workspaceId = "live-typing-workspace";
    const owner = fakeSocket();
    const guest = fakeSocket();
    studioHub.join({ workspaceId, socket: owner, participant: { id: "owner", name: "Owner", role: "owner", color: "#7048E8" } });
    studioHub.join({ workspaceId, socket: guest, participant: { id: "guest:1", name: "Sam", role: "guest", color: "#2F9E44" }, collaboratorId: "1" });
    const notices = () => guest.sent.filter((event) => event.type === "chat").map((event) => event.message.body as string);
    const shared = () => owner.sent.filter((event) => event.type === "draft").map((event) => event.path as string);
    try {
      // Four drafts near 2 MB fit; a fifth would pass 8 MB for the project.
      for (const name of ["a", "b", "c", "d", "e"]) guest.type({ type: "draft", path: `${name}.txt`, text: "x".repeat(1_900_000) });
      expect(shared()).toEqual(["a.txt", "b.txt", "c.txt", "d.txt"]);
      expect(notices()).toHaveLength(1);
      expect(notices()[0]).toContain("e.txt");
      // One draft over 2 MB, told once however often it is sent.
      guest.type({ type: "draft", path: "huge.txt", text: "x".repeat(2_000_001) });
      guest.type({ type: "draft", path: "huge.txt", text: "x".repeat(2_000_002) });
      expect(notices()).toHaveLength(2);
      expect(notices()[1]).toContain("huge.txt");
      // At most 200 drafts in a project, however small.
      for (const name of ["a", "b", "c", "d"]) guest.type({ type: "draft:clear", path: `${name}.txt` });
      for (let i = 0; i < 201; i += 1) guest.type({ type: "draft", path: `small-${i}.txt`, text: "x" });
      expect(studioHub.draftsFor(workspaceId)).toHaveLength(200);
      expect(notices().at(-1)).toContain("small-200.txt");
      expect(shared()).not.toContain("small-200.txt");
    } finally {
      owner.emit("close");
      guest.emit("close");
    }
    expect(studioHub.draftsFor(workspaceId)).toEqual([]);
  });
});

describe("Studio presence", () => {
  it("does not store or rebroadcast a focus path longer than a path can be", async () => {
    const { studioHub } = await import("../services/studio/hub.js");
    const workspaceId = "focus-workspace";
    const listeners = new Map<string, Array<(data?: unknown) => void>>();
    const sent: Array<Record<string, any>> = [];
    const socket = {
      readyState: 1,
      send: (data: string) => void sent.push(JSON.parse(data)),
      close: () => undefined,
      on: (event: string, listener: (data?: unknown) => void) => void listeners.set(event, [...(listeners.get(event) ?? []), listener]),
    };
    const say = (event: object) => listeners.get("message")?.forEach((listener) => listener(JSON.stringify(event)));
    studioHub.join({ workspaceId, socket, participant: { id: "guest:9", name: "Sam", role: "guest", color: "#2F9E44" }, collaboratorId: "9" });
    try {
      say({ type: "focus", path: "src/app.js" });
      expect(studioHub.participants(workspaceId)[0]?.activePath).toBe("src/app.js");
      sent.length = 0;
      // 3 MB of "path", as a guest with the code could send over and over.
      say({ type: "focus", path: "x".repeat(3_000_000) });
      expect(studioHub.participants(workspaceId)[0]?.activePath).toBe("src/app.js");
      expect(JSON.stringify(sent).length).toBeLessThan(10_000);
      // The longest path a draft may have is still accepted.
      say({ type: "focus", path: "y".repeat(1024) });
      expect(studioHub.participants(workspaceId)[0]?.activePath).toHaveLength(1024);
    } finally {
      listeners.get("close")?.forEach((listener) => listener());
    }
  });
});

describe("Studio join limiter", () => {
  it("slows a client down after wrong codes, and everyone after many", async () => {
    const { AttemptLimiter, joinLimiterKey } = await import("../services/studio/join-limiter.js");
    let now = 1_000_000;
    const limiter = new AttemptLimiter({ windowMs: 60_000, perKey: 3, total: 5, now: () => now });
    for (let i = 0; i < 3; i += 1) {
      expect(limiter.check("a").allowed).toBe(true);
      limiter.recordFailure("a");
    }
    const refused = limiter.check("a");
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBe(60);
    expect(refused.reason).toBe("yours");
    expect(limiter.check("b").allowed).toBe(true);
    limiter.recordFailure("b");
    limiter.recordFailure("b");
    // Five failures in total: a client with wrong codes of its own is refused
    // too, until the oldest ages out, and told it is everyone's limit…
    expect(limiter.check("b")).toMatchObject({ allowed: false, reason: "everyone" });
    // …while one with none still gets its one try (the person typing the code they were given).
    expect(limiter.check("c")).toMatchObject({ allowed: true, reason: null });
    limiter.recordFailure("c");
    expect(limiter.check("c")).toMatchObject({ allowed: false, reason: "everyone" });
    now += 61_000;
    expect(limiter.check("c").allowed).toBe(true);
    expect(limiter.check("a").allowed).toBe(true);
    limiter.recordFailure("a");
    limiter.recordSuccess("a");
    expect(limiter.check("a").allowed).toBe(true);
    expect(joinLimiterKey({ header: (name) => (name === "cf-connecting-ip" ? "203.0.113.9" : undefined), ip: "127.0.0.1" })).toBe("203.0.113.9");
    expect(joinLimiterKey({ header: () => undefined, ip: "127.0.0.1" })).toBe("127.0.0.1");
  });
});
