// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { DeviceFilesSync } from "./DeviceFilesSync";

const deviceFilesApi = vi.hoisted(() => ({
  registerDevice: vi.fn(),
  updateDevice: vi.fn(),
  heartbeat: vi.fn(),
  reportSharedIndex: vi.fn(),
  fulfillRequest: vi.fn(),
}));
vi.mock("../api/deviceFiles", () => ({ deviceFilesApi }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY = "11111111-1111-4111-8111-111111111111";

function installApp(folder: Record<string, unknown> | null = null) {
  const bridge = {
    getInfo: () => JSON.stringify({ clientKey: "android-1", deviceName: "Pixel" }),
    pushToken: () => "token-1",
    getSharedFolder: () => JSON.stringify(folder),
    pickSharedFolderFor: vi.fn(),
    rememberPushDevice: vi.fn(),
  };
  (window as unknown as { AutomaNative: unknown }).AutomaNative = bridge;
  window.__automaKey = "page-key";
  return bridge;
}

async function mount() {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <DeviceFilesSync companyId={COMPANY} />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return root;
}

describe("DeviceFilesSync", () => {
  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    deviceFilesApi.heartbeat.mockResolvedValue({ device: { id: "device-1", sharedFolderName: null, autoFulfill: false }, pendingRequests: [] });
    deviceFilesApi.updateDevice.mockResolvedValue({ id: "device-1" });
  });
  afterEach(() => {
    delete (window as unknown as { AutomaNative?: unknown }).AutomaNative;
    delete window.__automaKey;
    vi.clearAllMocks();
  });

  it("registers the phone from any page, with its push token, and tells the app which server it is", async () => {
    const bridge = installApp();
    deviceFilesApi.registerDevice.mockResolvedValue({ id: "device-1" });
    const root = await mount();
    expect(deviceFilesApi.registerDevice).toHaveBeenCalledWith(COMPANY, expect.objectContaining({ clientKey: "android-1", pushToken: "token-1" }));
    expect(bridge.rememberPushDevice).toHaveBeenCalledWith("page-key", "device-1");
    expect(deviceFilesApi.updateDevice).not.toHaveBeenCalled(); // the token went with the registration
    await act(async () => root.unmount());
  });

  it("stays removed once a person removed the phone", async () => {
    installApp();
    localStorage.setItem(`automa.device.${COMPANY}`, "device-1");
    deviceFilesApi.heartbeat.mockRejectedValue(new ApiError("This device was removed; register it again", 409, null));
    let root = await mount();
    expect(localStorage.getItem(`automa.device.${COMPANY}`)).toBeNull();
    await act(async () => root.unmount());
    root = await mount();
    expect(deviceFilesApi.registerDevice).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("lists a folder the app chose without a page asking at once, not at the next refresh", async () => {
    // A pick that finished after Android ended the app: the app keeps the folder and says so.
    let folder: Record<string, unknown> | null = null;
    const bridge = installApp();
    bridge.getSharedFolder = () => JSON.stringify(folder);
    (bridge as unknown as { listSharedFolder: (key: string, callId: string) => void }).listSharedFolder = (_key, callId) => {
      setTimeout(() => (window as any).__automaNative.resolve(callId, JSON.stringify({ name: "Contracts", entries: [{ path: "a.pdf", byteSize: 3 }] })), 0);
    };
    localStorage.setItem(`automa.device.${COMPANY}`, "device-1");
    const root = await mount();
    expect(deviceFilesApi.reportSharedIndex).not.toHaveBeenCalled();
    folder = { name: "Contracts", companyId: COMPANY };
    deviceFilesApi.heartbeat.mockResolvedValue({ device: { id: "device-1", sharedFolderName: null, autoFulfill: false }, pendingRequests: [] });
    await act(async () => {
      window.dispatchEvent(new Event("automa:shared-folder"));
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(deviceFilesApi.reportSharedIndex).toHaveBeenCalledWith("device-1", { sharedFolderName: "Contracts", entries: [{ path: "a.pdf", byteSize: 3 }] });
    await act(async () => root.unmount());
  });

  it("tells the server to stop listing a folder that belongs to another organization", async () => {
    installApp({ name: "Contracts", companyId: "another-company" });
    localStorage.setItem(`automa.device.${COMPANY}`, "device-1");
    deviceFilesApi.heartbeat.mockResolvedValue({ device: { id: "device-1", sharedFolderName: "Photos", autoFulfill: true }, pendingRequests: [] });
    const root = await mount();
    expect(deviceFilesApi.reportSharedIndex).toHaveBeenCalledWith("device-1", { sharedFolderName: null, entries: [] });
    expect(deviceFilesApi.fulfillRequest).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });
  it("never answers one organization's request from another's folder after switching", async () => {
    const A = "aaaaaaaa-1111-4111-8111-111111111111";
    const B = "bbbbbbbb-2222-4222-8222-222222222222";
    // The phone's one shared folder belongs to organization A.
    const bridge = {
      getInfo: () => JSON.stringify({ clientKey: "android-1", deviceName: "Pixel" }),
      pushToken: () => "",
      getSharedFolder: () => JSON.stringify({ name: "Private", companyId: A }),
      pickSharedFolderFor: vi.fn(),
      rememberPushDevice: vi.fn(),
      listSharedFolder: (_key: string, callId: string) =>
        setTimeout(() => window.__automaNative!.resolve(callId, JSON.stringify({ name: "Private", entries: [{ path: "secret.txt", byteSize: 3 }], truncated: false })), 0),
      sharedFileUrl: vi.fn((_key: string, path: string) => `/api/__automa_native__/shared/t?path=${path}`),
    };
    (window as unknown as { AutomaNative: unknown }).AutomaNative = bridge;
    window.__automaKey = "page-key";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("A's secret")));
    localStorage.setItem(`automa.device.${A}`, "device-A");
    localStorage.setItem(`automa.device.${B}`, "device-B");
    deviceFilesApi.reportSharedIndex.mockResolvedValue({});
    deviceFilesApi.fulfillRequest.mockResolvedValue({});
    deviceFilesApi.heartbeat.mockImplementation(async (id: string) =>
      id === "device-A"
        ? { device: { id: "device-A", sharedFolderName: "Private", autoFulfill: false }, pendingRequests: [] }
        // B's record still names the folder B shared before it went to A, with auto-send on.
        : { device: { id: "device-B", sharedFolderName: "Docs", autoFulfill: true }, pendingRequests: [{ id: "req-1", devicePath: "secret.txt" }] },
    );
    const container = document.createElement("div");
    const root = createRoot(container);
    const client = new QueryClient();
    const flush = async () => {
      for (let i = 0; i < 10; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    };
    await act(async () => root.render(<QueryClientProvider client={client}><DeviceFilesSync companyId={A} /></QueryClientProvider>));
    await flush();
    expect(deviceFilesApi.reportSharedIndex).toHaveBeenCalledWith("device-A", expect.objectContaining({ sharedFolderName: "Private" }));
    await act(async () => root.render(<QueryClientProvider client={client}><DeviceFilesSync companyId={B} /></QueryClientProvider>));
    await flush();
    expect(deviceFilesApi.fulfillRequest).not.toHaveBeenCalled();
    expect(bridge.sharedFileUrl).not.toHaveBeenCalled();
    // B is told it has no folder here now.
    expect(deviceFilesApi.reportSharedIndex).toHaveBeenCalledWith("device-B", { sharedFolderName: null, entries: [] });
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
});
