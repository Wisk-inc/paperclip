import { supportsLocalAiLogin } from "../services/local-ai-login-policy.js";
import { readVerifiedLocalAiCredential } from "../services/local-ai-credentials.js";
import { localAiLoginService } from "../services/local-ai-login.js";
import { z } from "zod";
import { Router, type Request } from "express";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import {
  type Db,
  adapterAuthSessions,
  heartbeatRuns,
  costEvents,
  toolConnections,
  connectionGrants,
  agents,
} from "@paperclipai/db";
import {
  createAiConnectionSchema,
  aiConnectionLoginIntentSchema,
  localAiConnectionSchema,
  localAiLoginStartSchema,
  isAiConnectionCompatible,
  AI_PROVIDER_BILLING_URLS,
  type AiConnectionBalance,
  type AiManagedConnectionSummary,
  type AiConnectionLoginIntent,
  type AiProvider,
  type AiConnectionBinding,
} from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { forbidden, notFound, unprocessable } from "../errors.js";
import { accessService } from "../services/access.js";
import { logActivity } from "../services/activity-log.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { validate } from "../middleware/validate.js";

/** Agent API calls inherit authenticated run identity, never the agent's own ID. */
export function responsibleUserForAiRequest(req: Request): string | null {
  return req.actor.type === "agent"
    ? req.actor.onBehalfOfUserId ?? null
    : getActorInfo(req).actorId;
}

export async function assertAiConnectionCreateAccess(
  db: Db,
  req: Request,
  companyId: string,
  input: Pick<
    AiConnectionLoginIntent,
    "ownership" | "allAgents" | "agentIds" | "connectionId"
  >,
) {
  assertBoard(req);
  assertCompanyAccess(req, companyId);
  const actor = getActorInfo(req);
  const userId = actor.actorId;
  if (input.connectionId) {
    const [grant] = await db
      .select({
        owner: connectionGrants.subjectUserId,
        creator: toolConnections.createdByUserId,
      })
      .from(connectionGrants)
      .innerJoin(
        toolConnections,
        eq(toolConnections.id, connectionGrants.connectionId),
      )
      .where(
        and(
          eq(toolConnections.id, input.connectionId),
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.connectionPurpose, "ai"),
        ),
      )
      .limit(1);
    if (!grant || (grant.owner ?? grant.creator) !== userId)
      throw forbidden(
        "Only the account owner can reconnect this AI connection",
      );
  }
  const membership = req.actor.memberships?.find(
    (m) => m.companyId === companyId && m.status === "active",
  );
  const manager =
    req.actor.source === "local_implicit" ||
    req.actor.isInstanceAdmin ||
    membership?.membershipRole === "owner" ||
    membership?.membershipRole === "admin" ||
    (await accessService(db).hasPermission(
      companyId,
      "user",
      userId,
      "tools:manage_connections",
    ));
  // A personal key may be offered to every agent by anyone: only agents
  // running for its owner can use it (`select` checks the grant's owner), so
  // the company-wide install shares nothing. Operators, the default invite
  // role, could not add a key of their own at all.
  if (
    !input.connectionId &&
    !manager &&
    (input.ownership === "shared" || (input.allAgents && input.ownership !== "personal"))
  )
    throw forbidden(
      "A connection manager must authorize company-shared access",
    );
  if (!input.connectionId && !manager && input.agentIds.length) {
    for (const id of input.agentIds) {
      if (
        !(
          await accessService(db).decide({
            actor: { type: "board", userId },
            action: "agent_config:update",
            resource: { type: "agent", companyId, agentId: id },
          })
        ).allowed
      )
        throw forbidden("You cannot configure this agent");
    }
  }
  if (membership?.membershipRole === "viewer")
    throw forbidden("Viewers cannot create AI connections");
  return userId;
}

/** Creating an agent may install a shared connection only with the existing
 * connection-configure authority. An agent actor cannot grant itself access. */
export async function canInstallSharedAiConnectionForNewAgent(
  db: Db, req: Request, companyId: string, binding: AiConnectionBinding,
): Promise<boolean> {
  if (req.actor.type !== "board" || binding.mode !== "shared") return false;
  assertCompanyAccess(req, companyId);
  const member = req.actor.memberships?.find(m => m.companyId === companyId && m.status === "active");
  if (member?.membershipRole === "viewer") return false;
  const userId = getActorInfo(req).actorId;
  const [connection] = await db.select({ creator: toolConnections.createdByUserId })
    .from(toolConnections).where(and(eq(toolConnections.companyId, companyId),
      eq(toolConnections.id, binding.connectionId), eq(toolConnections.connectionPurpose, "ai")));
  if (!connection) return false;
  return req.actor.source === "local_implicit" || req.actor.isInstanceAdmin === true ||
    connection.creator === userId || await accessService(db).hasPermission(companyId, "user", userId, "tools:manage_connections");
}

/**
 * Why a key's balance isn't shown, or null when it can be asked for (an
 * OpenRouter key that works). A key that isn't connected never answers, so
 * "try again" would never help.
 */
export function aiBalanceNote(summary: Pick<AiManagedConnectionSummary, "provider" | "method" | "status">): string | null {
  if (summary.method !== "api_key") return "A subscription has no balance; it has usage limits instead.";
  if (summary.provider !== "openrouter") return "This provider doesn't share the balance with apps. See it in its console.";
  if (summary.status !== "connected") return "This key isn't connected, so its balance can't be checked. Reconnect it to see it.";
  return null;
}

/**
 * The credit left on an OpenRouter key's account. The only provider here with
 * a balance API; the others show it in their consoles. Fixed URL, no redirects.
 */
/** OpenRouter would not give the balance; its HTTP status says why. */
export class OpenRouterCreditsError extends Error {
  constructor(readonly status: number) {
    super(`OpenRouter answered ${status}`);
  }
}

/**
 * What the balance card says when OpenRouter gave no balance. A key it
 * refuses (revoked, or deleted on OpenRouter) was told to "try again", which
 * never helps; it is told to reconnect the key.
 */
export function balanceFailureNote(error: unknown): string {
  if (error instanceof OpenRouterCreditsError && (error.status === 401 || error.status === 403)) {
    return "OpenRouter no longer accepts this key. Reconnect it on the API keys page.";
  }
  return "OpenRouter didn't report the balance just now. Try again in a moment.";
}

export async function fetchOpenRouterCredits(key: string, request: typeof fetch = fetch) {
  const response = await request("https://openrouter.ai/api/v1/credits", {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new OpenRouterCreditsError(response.status);
  }
  const body = (await response.json()) as { data?: { total_credits?: unknown; total_usage?: unknown } };
  const total = Number(body.data?.total_credits);
  const used = Number(body.data?.total_usage);
  if (!Number.isFinite(total) || !Number.isFinite(used)) throw new Error("OpenRouter sent no balance");
  return { totalCreditsUsd: total, remainingUsd: Math.max(0, total - used) };
}

/** Fixed provider endpoints; credentials are never sent to a caller-supplied URL or through a redirect. */
export async function validateAiApiKey(
  provider: AiProvider,
  key: string,
  request: typeof fetch = fetch,
) {
  const endpoints = {
    anthropic: "https://api.anthropic.com/v1/models?limit=1",
    openai: "https://api.openai.com/v1/models",
    openrouter: "https://openrouter.ai/api/v1/key",
    xai: "https://api.x.ai/v1/models",
  };
  let response: Response;
  try {
    response = await request(endpoints[provider], {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers:
        provider === "anthropic"
          ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
          : { Authorization: `Bearer ${key}` },
    });
  } catch {
    throw unprocessable("Could not verify the account. Try again.");
  }
  await response.body?.cancel();
  if (!response.ok)
    throw unprocessable(
      response.status === 401 || response.status === 403
        ? "The provider rejected this API key."
        : "The provider could not verify this account. Try again.",
    );
}

export function aiConnectionRoutes(db: Db, options: Parameters<typeof supportsLocalAiLogin>[0] = {}) {
  function assertLocalLoginAvailable() {
    if (!supportsLocalAiLogin(options)) throw unprocessable("Server-host subscription sign-in is unavailable on this hosted instance. Choose a supported sign-in environment or use an API key.");
  }
  const router = Router();
  const service = aiConnectionService(db);
  const localLogin = localAiLoginService(db);
  function assertLocalOperator(req: Request) {
    assertBoard(req);
    assertCompanyAccess(req, req.params.companyId as string);
    if (req.actor.source !== "local_implicit")
      throw forbidden("Only the local operator can connect this machine's CLI account.");
  }
  router.post("/companies/:companyId/ai-connections/local/attempts", validate(localAiLoginStartSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const { restart, ...intent } = localAiLoginStartSchema.parse(req.body);
    assertLocalLoginAvailable();
    const userId = await assertAiConnectionCreateAccess(db, req, companyId, intent);
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(await localLogin.start(companyId, userId, intent, restart));
  });
  router.post("/companies/:companyId/ai-connections/local/check", validate(localAiConnectionSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const { localSessionId, ...intent } = localAiConnectionSchema.parse(req.body);
    assertLocalLoginAvailable();
    // Only implicit local operators may inspect ambient Claude credentials.
    // Authenticated users sign in to their own company/user-scoped attempt.
    if (intent.provider === "anthropic" && !localSessionId) assertLocalOperator(req);
    const userId = await assertAiConnectionCreateAccess(db, req, companyId, intent);
    res.setHeader("Cache-Control", "no-store");
    res.json(await localLogin.check(companyId, userId, intent, localSessionId));
  });
  router.delete("/companies/:companyId/ai-connections/local/attempts/:sessionId", async (req, res) => {
    assertBoard(req);
    assertCompanyAccess(req, req.params.companyId as string);
    const id = z.string().uuid().parse(req.params.sessionId);
    await localLogin.cancel(req.params.companyId as string, getActorInfo(req).actorId, id);
    res.json({ ok: true });
  });
  router.get("/companies/:companyId/ai-connections", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    const currentUserId = getActorInfo(req).actorId;
    res.setHeader("Cache-Control", "no-store");
    const agentId = req.query.agentId;
    if (agentId !== undefined && !z.string().uuid().safeParse(agentId).success)
      throw unprocessable("Invalid agent ID");
    res.json({
      currentUserId,
      connections: await service.list(
        companyId,
        currentUserId,
        agentId as string | undefined,
      ),
    });
  });
  // The API keys page: what is left on a key's account and what Automa spent
  // through it this month. The key itself never leaves the server.
  router.get("/companies/:companyId/ai-connections/:connectionId/balance", async (req, res) => {
    const companyId = req.params.companyId as string;
    const connectionId = req.params.connectionId as string;
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    if (!z.string().uuid().safeParse(connectionId).success) throw unprocessable("Invalid connection ID");
    const userId = getActorInfo(req).actorId;
    const summary = (await service.list(companyId, userId)).find((connection) => connection.id === connectionId);
    if (!summary) throw notFound("AI connection not found");
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [spent] = await db
      .select({ cents: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::int` })
      .from(costEvents)
      .where(and(eq(costEvents.companyId, companyId), eq(costEvents.provider, summary.provider), gte(costEvents.occurredAt, monthStart)));
    let remainingUsd: number | null = null;
    let totalCreditsUsd: number | null = null;
    let note = aiBalanceNote(summary);
    if (note === null) {
      try {
        ({ remainingUsd, totalCreditsUsd } = await fetchOpenRouterCredits(await service.reveal(companyId, userId, connectionId)));
      } catch (error) {
        note = balanceFailureNote(error);
      }
    }
    const balance: AiConnectionBalance = {
      connectionId,
      provider: summary.provider,
      remainingUsd,
      totalCreditsUsd,
      spentThisMonthCents: Number(spent?.cents ?? 0),
      billingUrl: AI_PROVIDER_BILLING_URLS[summary.provider],
      note,
      checkedAt: now.toISOString(),
    };
    res.setHeader("Cache-Control", "no-store");
    res.json(balance);
  });
  // The API keys page: copy a key back out. Only the board, never a viewer,
  // and every reveal is an audit entry.
  router.post(
    "/companies/:companyId/ai-connections/:connectionId/reveal",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const connectionId = req.params.connectionId as string;
      assertBoard(req);
      assertCompanyAccess(req, companyId);
      if (
        req.actor.memberships?.some(
          (m) => m.companyId === companyId && m.membershipRole === "viewer",
        )
      )
        throw forbidden("Viewers cannot see keys");
      const userId = getActorInfo(req).actorId;
      const apiKey = await service.reveal(companyId, userId, connectionId);
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: userId,
        action: "ai_connection.credential_revealed",
        entityType: "tool_connection",
        entityId: connectionId,
      });
      res.json({ apiKey });
    },
  );
  router.get(
    "/companies/:companyId/ai-connections/:connectionId/active-runs",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertBoard(req);
      assertCompanyAccess(req, companyId);
      if (!z.string().uuid().safeParse(req.params.connectionId).success)
        throw unprocessable("Invalid connection ID");
      const [connection] = await db
        .select()
        .from(toolConnections)
        .where(
          and(
            eq(toolConnections.companyId, companyId),
            eq(toolConnections.id, req.params.connectionId as string),
            eq(toolConnections.connectionPurpose, "ai"),
          ),
        );
      if (!connection || !(await service.list(companyId, getActorInfo(req).actorId)).some(account => account.id === connection.id))
        throw notFound("AI connection not found");
      res.setHeader("Cache-Control", "no-store");
      res.json(
        await db
          .select({
            id: heartbeatRuns.id,
            agentId: agents.id,
            agentName: agents.name,
            status: heartbeatRuns.status,
          })
          .from(heartbeatRuns)
          .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
          .where(
            and(
              eq(heartbeatRuns.companyId, companyId),
              inArray(heartbeatRuns.status, ["queued", "running"]),
              sql`${heartbeatRuns.contextSnapshot}->'aiConnection'->>'connectionId' = ${connection.id}`,
            ),
          ),
      );
    },
  );
  router.post(
    "/companies/:companyId/ai-connections",
    validate(createAiConnectionSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const input = createAiConnectionSchema.parse(req.body);
      const userId = await assertAiConnectionCreateAccess(
        db,
        req,
        companyId,
        input,
      );
      if (input.method !== "api_key")
        throw unprocessable(
          "Use the existing provider sign-in flow to connect a subscription",
        );
      const attemptStartedAt = new Date();
      await validateAiApiKey(input.provider, input.apiKey!);
      const result = await service.save(
        companyId,
        userId,
        input,
        input.apiKey!,
        undefined,
        attemptStartedAt,
      );
      res.status(201).json(result);
    },
  );
  router.post(
    "/companies/:companyId/ai-connections/local",
    validate(localAiConnectionSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const { localSessionId, ...input } = localAiConnectionSchema.parse(req.body);
      assertLocalLoginAvailable();
      if (input.provider === "anthropic" && !localSessionId) assertLocalOperator(req);
      const userId = await assertAiConnectionCreateAccess(db, req, companyId, input);
      if (localSessionId || input.provider === "openai" || input.provider === "xai") {
        if (!localSessionId) throw unprocessable("Start a separate local sign-in for this connection before connecting.");
        res.status(201).json(await localLogin.complete(companyId, userId, localSessionId, input));
        return;
      }
      const attemptStartedAt = new Date();
      const credential = await readVerifiedLocalAiCredential(input.provider);
      res.status(201).json(await service.save(companyId, userId, input, credential, undefined, attemptStartedAt));
    },
  );
  router.put(
    "/companies/:companyId/ai-connections/default",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertBoard(req);
      assertCompanyAccess(req, companyId);
      const userId = getActorInfo(req).actorId;
      if (
        req.actor.memberships?.some(
          (m) => m.companyId === companyId && m.membershipRole === "viewer",
        )
      )
        throw forbidden("Viewers cannot change defaults");
      if (!z.string().uuid().safeParse(req.body.grantId).success)
        throw unprocessable("Choose a personal connection");
      await service.setDefault(companyId, userId, req.body.grantId);
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: userId,
        action: "ai_connection.default_changed",
        entityType: "connection_grant",
        entityId: req.body.grantId,
      });
      res.json({ ok: true });
    },
  );
  router.get(
    "/companies/:companyId/ai-connections/login/:sessionId",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertBoard(req);
      assertCompanyAccess(req, companyId);
      const [session] = await db
        .select({
          connectionId: adapterAuthSessions.connectionId,
          grantId: adapterAuthSessions.connectionGrantId,
        })
        .from(adapterAuthSessions)
        .where(
          and(
            eq(adapterAuthSessions.companyId, companyId),
            eq(adapterAuthSessions.startedByUserId, getActorInfo(req).actorId),
            eq(
              adapterAuthSessions.publicSessionId,
              req.params.sessionId as string,
            ),
          ),
        );
      if (!session?.connectionId)
        throw notFound("The login has not saved a connection");
      res.setHeader("Cache-Control", "no-store");
      res.json(session);
    },
  );
  return router;
}
