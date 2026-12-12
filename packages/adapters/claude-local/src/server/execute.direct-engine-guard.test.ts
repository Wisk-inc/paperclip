import { afterEach, describe, expect, it, vi } from "vitest";

const { executeClaudeDirectApi } = vi.hoisted(() => ({
  executeClaudeDirectApi: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, summary: "answered" })),
}));

// The direct engine is the one under test for refusals; it must never be reached for a confined or remote agent.
vi.mock("./direct-api.js", async () => {
  const actual = await vi.importActual<typeof import("./direct-api.js")>("./direct-api.js");
  return { ...actual, executeClaudeDirectApi };
});

// ACP unavailable, as on a computer without the ACP package: the case that used to fall back to the direct engine.
vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => vi.fn(),
  resolveClaudeExecutionEngineForRun: async () => ({ engine: "acp", explicit: false, unavailableReason: "ACP is not installed." }),
}));

import { claudeDirectEngineRefusal, execute } from "./execute.js";

function context(config: Record<string, unknown>, executionTarget?: unknown) {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Nova", adapterType: "claude_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { env: { ANTHROPIC_API_KEY: "sk-test" }, ...config },
    context: {},
    ...(executionTarget ? { executionTarget } : {}),
    onLog: vi.fn(async () => {}),
  };
}

afterEach(() => {
  executeClaudeDirectApi.mockClear();
});

describe("the direct API engine never runs a confined or remote agent", () => {
  it("names why: confinement, or a remote target", () => {
    expect(claudeDirectEngineRefusal({ filesystemScope: "workspace" }, true)).toContain("confined to its workspace");
    expect(claudeDirectEngineRefusal({ networkScope: "deny" }, true)).toContain("a deny network");
    expect(claudeDirectEngineRefusal({}, false)).toContain("remote target");
    expect(claudeDirectEngineRefusal({}, true)).toBeNull();
  });

  it("refuses an agent set to the API engine that is confined, instead of running its tools unconfined", async () => {
    for (const confinement of [{ filesystemScope: "workspace" }, { networkScope: "deny" }]) {
      const result = await execute(context({ engine: "api", ...confinement }) as never);
      expect(result.exitCode).toBe(1);
      expect(result.errorCode).toBe("adapter_engine_unavailable");
    }
    expect(executeClaudeDirectApi).not.toHaveBeenCalled();
  });

  it("does not fall back to the API engine for a confined agent when ACP is unavailable", async () => {
    const result = await execute(context({ networkScope: "deny" }) as never);
    expect(result.errorCode).toBe("adapter_engine_unavailable");
    expect(result.errorMessage).toContain("ACP is not installed");
    expect(executeClaudeDirectApi).not.toHaveBeenCalled();
  });

  it("refuses the API engine for an agent assigned to a remote target", async () => {
    const result = await execute(context({ engine: "api" }, { kind: "remote", transport: "sandbox", remoteCwd: "/srv/work" }) as never);
    expect(result.errorCode).toBe("adapter_engine_unavailable");
    expect(result.errorMessage).toContain("remote target");
    expect(executeClaudeDirectApi).not.toHaveBeenCalled();
  });

  it("still answers with the API engine for an ordinary local agent", async () => {
    await execute(context({ engine: "api" }) as never);
    expect(executeClaudeDirectApi).toHaveBeenCalledTimes(1);
  });
});
