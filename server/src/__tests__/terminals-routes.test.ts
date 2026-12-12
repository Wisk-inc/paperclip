import express from "express";
import request from "supertest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const logActivity = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../services/activity-log.js", () => ({ logActivity }));
vi.mock("../services/ai-connections.js", () => ({ aiConnectionService: () => ({ credentialForProvider: async () => null }) }));
// The setup script downloads Debian: here it is a program that keeps running.
vi.mock("../services/terminals/linux-layer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/terminals/linux-layer.js")>()),
  setupScriptArgv: () => ["sleep", "30"],
}));

const COMPANY = "11111111-1111-4111-8111-111111111111";
const OPERATOR = { type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true, companyIds: [COMPANY] };

let app: express.Express;
let sessions: typeof import("../services/terminals/sessions.js");
beforeAll(async () => {
  const { terminalsRoutes } = await import("../routes/terminals.js");
  const { errorHandler } = await import("../middleware/index.js");
  sessions = await import("../services/terminals/sessions.js");
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: unknown }).actor = OPERATOR;
    next();
  });
  app.use("/api", terminalsRoutes({} as never, { deploymentMode: "local_trusted", deploymentExposure: "private" }));
  app.use(errorHandler);
});
afterEach(() => {
  sessions.__resetTerminalSessions();
  logActivity.mockClear();
});

describe("Terminals routes", () => {
  it("answer a second setup with the one already running, for the page to open", async () => {
    const first = await request(app).post(`/api/companies/${COMPANY}/terminals/sessions`).send({ toolId: "claude", mode: "setup" });
    expect(first.status).toBe(201);
    const second = await request(app).post(`/api/companies/${COMPANY}/terminals/sessions`).send({ toolId: "codex", mode: "install" });
    expect(second.status).toBe(409);
    expect(second.body.details).toEqual({ code: "terminal_setup_running", sessionId: first.body.session.id });
  });

  it("note a stop in the activity log, as an opening is", async () => {
    const opened = await request(app).post(`/api/companies/${COMPANY}/terminals/sessions`).send({ toolId: "shell", mode: "shell" });
    const stopped = await request(app).post(`/api/companies/${COMPANY}/terminals/sessions/${opened.body.session.id}/stop`).send({});
    expect(stopped.body).toEqual({ ok: true });
    expect(logActivity.mock.calls.map(([, entry]) => (entry as { action: string }).action)).toEqual(["terminal.opened", "terminal.stopped"]);
    // A terminal that isn't there is not logged as stopped.
    logActivity.mockClear();
    const missing = await request(app).post(`/api/companies/${COMPANY}/terminals/sessions/22222222-2222-4222-8222-222222222222/stop`).send({});
    expect(missing.body).toEqual({ ok: false });
    expect(logActivity).not.toHaveBeenCalled();
  });
});
