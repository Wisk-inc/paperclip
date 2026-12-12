// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { ThemeProvider } from "@/context/ThemeContext";
import { MemoryRouter } from "@/lib/router";
import { ChatWelcome } from "./ChatWelcome";

vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn(async () => []) } }));
const mockConnections = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: mockConnections }));
vi.mock("./AgentChatHeader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./AgentChatHeader")>()),
  EditAgentButton: () => null,
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "c1", selectedCompany: { id: "c1", issuePrefix: "PAP" }, companies: [] }) }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const agentWith = (status: string) =>
  ({ id: "a1", companyId: "c1", name: "James", role: "general", status, adapterType: "free_models", adapterConfig: {} }) as unknown as Agent;

describe("ChatWelcome status dot", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    mockConnections.list.mockResolvedValue({ currentUserId: "u1", connections: [] });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function dotFor(status: string) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <MemoryRouter>
              <ChatWelcome agent={agentWith(status)} />
            </MemoryRouter>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });
    return container.querySelector('[data-slot="chat-welcome"] .border-4');
  }

  it("matches the chat header: amber while waiting for approval, no dot once removed", async () => {
    expect((await dotFor("pending_approval"))?.className).toContain("bg-amber-500");
    expect((await dotFor("idle"))?.className).toContain("bg-emerald-500");
    expect(await dotFor("terminated")).toBeNull();
  });
});

// A person with an Anthropic key saved was still told "Add a key", and the
// link took them to add an OpenRouter key.
describe("ChatWelcome and the person's API key", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    mockConnections.list.mockResolvedValue({ currentUserId: "u1", connections: [] });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const key = (provider: string) => ({ id: `c-${provider}`, grantId: "g1", companyId: "c1", provider, method: "api_key", name: "Mine", ownership: "personal", isDefault: true, status: "connected" });

  async function tipFor(agent: Agent) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ThemeProvider>
            <MemoryRouter>
              <ChatWelcome agent={agent} />
            </MemoryRouter>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return container.querySelector('[data-slot="key-tip"]')!;
  }

  it("offers to add a key when none is saved, without choosing the provider for an agent on the free models", async () => {
    const tip = await tipFor(agentWith("idle"));
    expect(tip.getAttribute("data-state")).toBe("none");
    expect(tip.textContent).toContain("Use your own API key.");
    // The keys page itself (the router puts the organization's prefix before it), with no provider chosen.
    expect(tip.querySelector("a")?.getAttribute("href")).toMatch(/\/company\/settings\/api-keys$/);
  });

  it("names the runtime's own provider when the agent has one", async () => {
    const tip = await tipFor({ ...agentWith("idle"), adapterType: "claude_local" } as Agent);
    expect(tip.querySelector("a")?.getAttribute("href")).toMatch(/\/company\/settings\/api-keys\?add=anthropic$/);
  });

  it("says the key is saved, and how to use it, instead of asking for one again", async () => {
    mockConnections.list.mockResolvedValue({ currentUserId: "u1", connections: [key("anthropic")] });
    const tip = await tipFor(agentWith("idle"));
    expect(tip.getAttribute("data-state")).toBe("saved");
    expect(tip.textContent).toContain("Your Anthropic key is saved.");
    expect(tip.textContent).toContain("Tap the model at the top and pick a model under your key");
    expect(tip.textContent).not.toContain("Add a key");
    expect(tip.querySelector("a")).toBeNull();
  });

  it("says so when the agent already runs on the person's key", async () => {
    mockConnections.list.mockResolvedValue({ currentUserId: "u1", connections: [key("anthropic")] });
    const agent = { ...agentWith("idle"), adapterType: "claude_local", runtimeConfig: { aiConnection: { provider: "anthropic", method: "api_key", mode: "responsible_user" } } } as unknown as Agent;
    const tip = await tipFor(agent);
    expect(tip.getAttribute("data-state")).toBe("in-use");
    expect(tip.textContent).toContain("Running on your Anthropic key.");
  });

  // The model picker's switch asks the server for the person's own default, so another
  // member's key or a key that is not the default unlocked models whose switch was refused.
  it("does not count another member's key or a personal key that is not the person's default", async () => {
    mockConnections.list.mockResolvedValue({
      currentUserId: "u1",
      connections: [
        { ...key("anthropic"), id: "c-theirs", ownerUserId: "u2" },
        { ...key("openrouter"), isDefault: false, ownerUserId: "u1" },
      ],
    });
    const tip = await tipFor(agentWith("idle"));
    expect(tip.getAttribute("data-state")).toBe("none");
  });

  it("counts a company-shared key, and says when the agent runs on it", async () => {
    const shared = { ...key("anthropic"), id: "11111111-1111-4111-8111-111111111111", grantId: "22222222-2222-4222-8222-222222222222", ownership: "shared", isDefault: false };
    mockConnections.list.mockResolvedValue({ currentUserId: "u1", connections: [shared] });
    expect((await tipFor(agentWith("idle"))).getAttribute("data-state")).toBe("saved");
    const agent = {
      ...agentWith("idle"),
      adapterType: "claude_local",
      runtimeConfig: { aiConnection: { provider: "anthropic", method: "api_key", mode: "shared", connectionId: shared.id, grantId: shared.grantId } },
    } as unknown as Agent;
    const tip = await tipFor(agent);
    expect(tip.getAttribute("data-state")).toBe("in-use");
    expect(tip.textContent).toContain("Running on your team's Anthropic key.");
  });

  it("does not say the agent runs on a key when its saved binding would be refused", async () => {
    // Bound to the person's default, but the only Anthropic key is another member's.
    mockConnections.list.mockResolvedValue({ currentUserId: "u1", connections: [{ ...key("anthropic"), ownerUserId: "u2" }] });
    const agent = { ...agentWith("idle"), adapterType: "claude_local", runtimeConfig: { aiConnection: { provider: "anthropic", method: "api_key", mode: "responsible_user" } } } as unknown as Agent;
    expect((await tipFor(agent)).getAttribute("data-state")).toBe("none");
  });

  it("does not count a key that this agent cannot use", async () => {
    mockConnections.list.mockResolvedValue({ currentUserId: "u1", connections: [{ ...key("anthropic"), unavailableReason: "membership_missing" }] });
    const tip = await tipFor(agentWith("idle"));
    expect(tip.getAttribute("data-state")).toBe("none");
  });
});
