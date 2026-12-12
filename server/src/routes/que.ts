import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { QUE_CONVERSATION_ID_PATTERN, queBatchSchema, queChatSchema, queConversationMessageSchema, type QueThinkMode } from "@paperclipai/shared";
import {
  queBatch,
  queChat,
  queClearConversation,
  queClearConversations,
  queConversation,
  queConversations,
  queConvo,
  queModelId,
  queStats,
  type QueOptions,
  type QueScope,
} from "@paperclipai/shared/que-engine";
import { badRequest, forbidden, HttpError, notFound, tooManyRequests } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { accessService } from "../services/index.js";

interface QueBody {
  model?: string;
  system?: string;
  think?: QueThinkMode;
  cache?: boolean;
  fallback?: boolean;
}

/** Questions each person or agent may ask Que in a minute, in each company; a batch counts each prompt. */
export const QUE_QUESTIONS_PER_MINUTE = 30;
const QUE_BUDGET_WINDOW_MS = 60_000;

/**
 * Each caller's questions in the last minute. The free models' daily limits
 * are shared by everyone on Automa, so no one caller may spend them in a burst.
 */
function questionBudget() {
  const asked = new Map<string, number[]>();
  return {
    /** Counts the questions when they fit in the last minute; otherwise, the seconds until they would. */
    take(key: string, questions: number): number {
      const now = Date.now();
      const recent = (asked.get(key) ?? []).filter((at) => at > now - QUE_BUDGET_WINDOW_MS);
      const over = recent.length + questions - QUE_QUESTIONS_PER_MINUTE;
      if (over > 0) {
        asked.set(key, recent);
        const frees = recent[Math.min(over, recent.length) - 1] ?? now;
        return Math.max(1, Math.ceil((frees + QUE_BUDGET_WINDOW_MS - now) / 1000));
      }
      for (let i = 0; i < questions; i += 1) recent.push(now);
      asked.set(key, recent);
      return 0;
    },
  };
}

/**
 * The Que engine's routes. Cached answers are shared inside a company;
 * conversations belong to the person or agent that started them. Both live
 * in server memory only, like a scratch pad.
 */
export function queRoutes(
  db: Db,
  deps: { canReadCompany?: (req: Request, companyId: string) => Promise<boolean> } = {},
): Router {
  const router = Router();
  const budget = questionBudget();
  // A token held to one task or one skill test (task bridge, skill test, a
  // low-trust agent) may not use company-wide services: the same decision the
  // cost and activity routes ask for.
  const canReadCompany = deps.canReadCompany ?? (async (req: Request, companyId: string) =>
    (await accessService(db).decide({ actor: req.actor, action: "company_scope:read", resource: { type: "company", companyId } })).allowed);
  router.use("/companies/:companyId/que", async (req, _res, next) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await canReadCompany(req, companyId))) throw forbidden("Que is outside this actor's authorization boundary");
    next();
  });

  function who(req: Request): QueScope {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const actor = getActorInfo(req);
    return { scope: companyId, owner: `${actor.actorType}:${actor.actorId}` };
  }

  /** Options for one call; the call stops (and leaves the queue) when the client goes away. */
  function optionsFor(req: Request, res: Response, body: QueBody, questions = 1): QueOptions {
    const scope = who(req);
    if (body.model && !queModelId(body.model)) throw badRequest(`"${body.model}" is not one of the free chat models Que can ask`);
    const wait = budget.take(`${scope.scope}\u0000${scope.owner}`, questions);
    if (wait) {
      res.set("Retry-After", String(wait));
      throw tooManyRequests(
        `Que answers up to ${QUE_QUESTIONS_PER_MINUTE} questions a minute from each person or agent, counting each prompt in a batch, because the free models are shared by everyone on Automa. Ask again in ${wait} second${wait === 1 ? "" : "s"}.`,
        { retryAfterSeconds: wait },
      );
    }
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    return { ...scope, model: body.model, system: body.system, think: body.think, cache: body.cache, fallback: body.fallback, signal: controller.signal };
  }

  function conversationId(req: Request): string {
    const id = req.params.conversationId as string;
    if (!QUE_CONVERSATION_ID_PATTERN.test(id)) throw badRequest("Conversation ids use letters, digits, '.', '_' and '-' (up to 100)");
    return id;
  }

  /**
   * The answer, or undefined once a refusal is sent: a 503, as the request was
   * fine and the models can't answer right now. A client that went away gets
   * nothing. Neither is a server fault, so neither reaches the crash reports.
   */
  async function answering<T>(res: Response, opts: QueOptions, work: () => Promise<T>): Promise<T | undefined> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (!opts.signal?.aborted) res.status(503).json({ error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  router.get("/companies/:companyId/que/stats", (req, res) => {
    res.json(queStats(who(req)));
  });

  router.post("/companies/:companyId/que/chat", validate(queChatSchema), async (req, res) => {
    const body = req.body as QueBody & { prompt?: string; messages?: Array<{ role: "system" | "user" | "assistant"; content: string }> };
    const opts = optionsFor(req, res, body);
    const answer = await answering(res, opts, () => queChat(body.prompt ?? body.messages!, opts));
    if (answer) res.json(answer);
  });

  router.post("/companies/:companyId/que/batch", validate(queBatchSchema), async (req, res) => {
    const body = req.body as QueBody & { prompts: string[] };
    const opts = optionsFor(req, res, body, body.prompts.length);
    const results = await answering(res, opts, () => queBatch(body.prompts, opts));
    if (results) res.json({ results });
  });

  router.get("/companies/:companyId/que/conversations", (req, res) => {
    res.json(queConversations(who(req)));
  });

  router.delete("/companies/:companyId/que/conversations", (req, res) => {
    res.json({ cleared: queClearConversations(who(req)) });
  });

  router.get("/companies/:companyId/que/conversations/:conversationId", (req, res) => {
    const conversation = queConversation(conversationId(req), who(req));
    if (!conversation) throw notFound("Conversation not found");
    res.json(conversation);
  });

  router.post("/companies/:companyId/que/conversations/:conversationId", validate(queConversationMessageSchema), async (req, res) => {
    const id = conversationId(req);
    const body = req.body as QueBody & { prompt: string };
    const opts = optionsFor(req, res, body);
    const answer = await answering(res, opts, () => queConvo(body.prompt, id, opts));
    if (answer) res.json({ answer, conversation: queConversation(id, opts) });
  });

  router.delete("/companies/:companyId/que/conversations/:conversationId", (req, res) => {
    if (!queClearConversation(conversationId(req), who(req))) throw notFound("Conversation not found");
    res.json({ ok: true });
  });

  return router;
}
