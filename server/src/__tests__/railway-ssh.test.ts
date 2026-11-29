import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { instanceId } from "./fixtures/railway/provider.js";
const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn: spawnMock }));
import { generateRailwaySshKey, railwayOpenSshRuntime, railwaySshArguments, runRailwaySshCommand, validateRailwayKnownHosts } from "../services/railway-ssh.js";

const host = "ssh.railway.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixture";
function input(signal = new AbortController().signal) { return { deploymentInstanceId: instanceId, command: "printf 'hello'", timeoutSeconds: 1, privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n", knownHosts: host, signal }; }
function fakeProcess(action: (child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill: ReturnType<typeof vi.fn> }, script: string) => void) {
  spawnMock.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(() => { queueMicrotask(() => child.emit("close", null)); return true; }) });
    let script = "";
    child.stdin.on("data", (chunk) => { script += chunk; });
    child.stdin.on("finish", () => action(child, script));
    return child;
  });
}
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

describe("Railway isolated container command runner", () => {
  it("generates a fresh real key without retaining files", async () => {
    const key = await generateRailwaySshKey();
    expect(key.publicKey).toMatch(/^ssh-ed25519 /);
    expect(key.privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----/);
  });
  it("rejects untrusted aliases and ambient SSH state", () => {
    for (const line of ["* ssh-ed25519 AAAA", "evil.test ssh-ed25519 AAAA", `${host}\nHost *`, "@cert-authority " + host]) expect(() => validateRailwayKnownHosts(line)).toThrow();
    const args = railwaySshArguments("/tmp/dedicated", instanceId);
    expect(args).toEqual(expect.arrayContaining(["/dev/null", "IdentityAgent=none", "StrictHostKeyChecking=yes", "IdentitiesOnly=yes", "ForwardAgent=no", "ControlPath=none"]));
    expect(args.slice(-3)).toEqual(["--", `${instanceId}@ssh.railway.com`, "sh -s"]);
  });
  it("requires remote completion and cleans its isolated directory", async () => {
    fakeProcess((child, script) => {
      expect(script).toContain("</dev/null");
      const marker = script.match(/paperclip_railway_completed_[a-f0-9]+/)![0];
      child.stdout.write(`hello\n${marker}:7\n`);
      child.emit("close", 7);
    });
    await expect(runRailwaySshCommand(input())).resolves.toMatchObject({ exitCode: 7, stdout: "hello", timedOut: false, truncated: false });
    const args = spawnMock.mock.calls[0][1] as string[];
    const keyPath = args[args.indexOf("-i") + 1];
    await expect(access(path.dirname(keyPath))).rejects.toThrow();
    expect(spawnMock.mock.calls[0][2].env).toEqual({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8" });
  });
  it("never treats local success or stdin failure as confirmed remote success", async () => {
    fakeProcess((child) => { child.stdin.emit("error", new Error("EPIPE")); child.emit("close", 0); });
    await expect(runRailwaySshCommand(input())).rejects.toMatchObject({ code: "railway_ssh_command_unconfirmed" });
  });
  it("kills commands that exceed the output limit", async () => {
    fakeProcess((child) => { child.stdout.write("x".repeat(70000)); });
    const result = await runRailwaySshCommand(input());
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBe(65536);
  });
  it("kills on timeout and cancellation and still removes private material", async () => {
    fakeProcess(() => {});
    const result = await runRailwaySshCommand(input());
    expect(result.timedOut).toBe(true);
    const controller = new AbortController();
    fakeProcess(() => controller.abort());
    await expect(runRailwaySshCommand(input(controller.signal))).rejects.toMatchObject({ name: "AbortError" });
    const args = spawnMock.mock.calls.at(-1)![1] as string[];
    await expect(readFile(args[args.indexOf("-i") + 1])).rejects.toThrow();
  });
});

// Android has no /usr/bin. On a phone the server runs inside Termux, whose
// programs (OpenSSH included, once installed) live under Termux's own prefix.
describe("Railway OpenSSH on an Android phone", () => {
  const termux = "/data/data/com.termux/files/usr";
  // A second Android user's Termux. Nothing is installed there on any machine
  // these tests run on, so OpenSSH is reliably missing.
  const emptyTermux = "/data/user/987654/com.termux/files/usr";

  it("keeps the fixed system directory everywhere else", () => {
    expect(railwayOpenSshRuntime("linux", {})).toEqual({ directory: "/usr/bin", path: "/usr/bin:/bin", missingHint: "" });
    expect(railwayOpenSshRuntime("darwin", { PREFIX: "/opt/homebrew" })).toMatchObject({ directory: "/usr/bin" });
  });

  it("uses Termux's programs on the phone", () => {
    expect(railwayOpenSshRuntime("android", { PREFIX: termux })).toMatchObject({ directory: `${termux}/bin`, path: `${termux}/bin` });
    expect(railwayOpenSshRuntime("android", { PREFIX: emptyTermux })).toMatchObject({ directory: `${emptyTermux}/bin` });
    // Started without Termux's environment (a boot script, say): still Termux.
    expect(railwayOpenSshRuntime("android", {})).toMatchObject({ directory: `${termux}/bin` });
    expect(railwayOpenSshRuntime("android", { PREFIX: termux }).missingHint).toContain("pkg install openssh");
  });

  it("never takes the directory from a PREFIX that is not Termux's own", () => {
    for (const prefix of ["/tmp/evil", `${termux}/../../../../../tmp/evil`, `${termux}/`, `/sdcard${termux}`, "/data/data/com.termux.evil/files/usr"]) {
      expect(railwayOpenSshRuntime("linux", { PREFIX: prefix }).directory).toBe("/usr/bin");
      expect(railwayOpenSshRuntime("android", { PREFIX: prefix }).directory).toBe(`${termux}/bin`);
    }
  });

  it("runs commands with Termux's ssh and nothing else from the phone's environment", async () => {
    vi.stubEnv("PREFIX", termux);
    fakeProcess((child, script) => {
      const marker = script.match(/paperclip_railway_completed_[a-f0-9]+/)![0];
      child.stdout.write(`hello\n${marker}:0\n`);
      child.emit("close", 0);
    });
    await expect(runRailwaySshCommand(input())).resolves.toMatchObject({ exitCode: 0, stdout: "hello" });
    expect(spawnMock.mock.calls[0][0]).toBe(`${termux}/bin/ssh`);
    expect(spawnMock.mock.calls[0][2].env).toEqual({ PATH: `${termux}/bin`, LANG: "C.UTF-8" });
  });

  it("says how to add OpenSSH when the phone does not have it", async () => {
    vi.stubEnv("PREFIX", emptyTermux);
    await expect(generateRailwaySshKey()).rejects.toMatchObject({
      code: "railway_ssh_unavailable",
      message: expect.stringContaining('run "pkg install openssh" in Termux'),
    });
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() });
      queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
      return child;
    });
    await expect(runRailwaySshCommand(input())).rejects.toMatchObject({
      code: "railway_ssh_unavailable",
      message: expect.stringContaining('run "pkg install openssh" in Termux'),
    });
  });

  it("does not mention Termux anywhere else", async () => {
    vi.stubEnv("PREFIX", "");
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() });
      queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
      return child;
    });
    await expect(runRailwaySshCommand(input())).rejects.toMatchObject({
      code: "railway_ssh_unavailable",
      message: "System OpenSSH is unavailable on this Paperclip runtime.",
    });
    expect(spawnMock.mock.calls[0][0]).toBe("/usr/bin/ssh");
  });
});
