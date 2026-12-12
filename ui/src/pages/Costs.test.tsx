// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Costs } from "./Costs";
import { ToastProvider } from "../context/ToastContext";

const budgetOverviewMock = vi.hoisted(() => vi.fn());
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());
const costsApiMocks = vi.hoisted(() => ({
  summary: vi.fn(),
  byAgent: vi.fn(),
  byProject: vi.fn(),
  byAgentModel: vi.fn(),
  financeSummary: vi.fn(),
  financeByBiller: vi.fn(),
  financeByKind: vi.fn(),
  financeEvents: vi.fn(),
  byProvider: vi.fn(),
  byBiller: vi.fn(),
  windowSpend: vi.fn(),
  quotaWindows: vi.fn(),
}));

vi.mock("../api/budgets", () => ({
  budgetsApi: {
    overview: (...args: unknown[]) => budgetOverviewMock(...args),
    upsertPolicy: vi.fn(),
    resolveIncident: vi.fn(),
  },
}));

vi.mock("../api/costs", () => ({ costsApi: costsApiMocks }));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("Costs embedded Audit surfaces", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    budgetOverviewMock.mockResolvedValue({
      policies: [],
      activeIncidents: [],
      pendingApprovalCount: 0,
      pausedAgentCount: 0,
      pausedProjectCount: 0,
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  it("renders a focused Budgets section without duplicate Costs chrome or spend queries", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Costs embedded initialTab="budgets" lockTab />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      await vi.waitFor(() => {
        expect(budgetOverviewMock).toHaveBeenCalledWith("company-1");
        expect(container.textContent).toContain("Budget control plane");
      });
    });
    expect(container.textContent).not.toContain("Inference spend");
    expect(container.querySelector('[role="tab"]')).toBeFalsy();
    expect(setBreadcrumbsMock).not.toHaveBeenCalled();
    for (const mock of Object.values(costsApiMocks)) expect(mock).not.toHaveBeenCalled();
  });

  // The App Inspector's Claude questions run on the operator's key: they now count in Costs.
  it("shows App Inspector spend in its own row", async () => {
    const empty = { companyId: "company-1", spendCents: 0, budgetCents: 0, utilizationPercent: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 0, runtimeMs: 0 };
    costsApiMocks.summary.mockResolvedValue({
      ...empty,
      spendCents: 42,
      studio: { costCents: 0, inputTokens: 0, outputTokens: 0, calls: 0 },
      appInspector: { costCents: 42, inputTokens: 3000, outputTokens: 500, calls: 2 },
      unpriced: { calls: 0, tokens: 0 },
    });
    for (const list of ["byAgent", "byProject", "byAgentModel", "financeByBiller", "financeByKind", "financeEvents", "byProvider", "byBiller", "windowSpend", "quotaWindows"] as const) {
      costsApiMocks[list].mockResolvedValue([]);
    }
    costsApiMocks.financeSummary.mockResolvedValue({ companyId: "company-1", debitCents: 0, creditCents: 0, netCents: 0, estimatedDebitCents: 0, eventCount: 0 });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <Costs embedded initialTab="overview" lockTab />
          </ToastProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    await act(async () => {
      await vi.waitFor(() => expect(container.querySelector('[data-testid="costs-app-inspector-row"]')).not.toBeNull());
    });
    const row = container.querySelector('[data-testid="costs-app-inspector-row"]')!;
    expect(row.textContent).toContain("App Inspector");
    expect(row.textContent).toContain("2 records");
    expect(row.textContent).toContain("$0.42");
    expect(container.textContent).not.toContain("No cost events yet.");
  });
});
