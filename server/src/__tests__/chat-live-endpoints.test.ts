import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, chatEndpoints, companies, createDb, toolApplications, toolConnections } from "@paperclipai/db";
import { CHAT_ENDPOINT_STATUSES } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { hasLiveChatEndpoints } from "../app.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("the chat lanes' quick beat", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-chat-live-endpoints-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("runs only while a chat app is set up or being set up, not for drafts or apps that were removed", async () => {
    const [company] = await db.insert(companies).values({ name: "Chat", issuePrefix: `CH${randomUUID().slice(0, 4).toUpperCase()}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: "Front desk", role: "general", adapterType: "process", adapterConfig: {} }).returning();
    const [application] = await db.insert(toolApplications).values({ companyId: company!.id, name: "Chat", type: "chat" }).returning();
    const endpoint = async (status: (typeof CHAT_ENDPOINT_STATUSES)[number]) => {
      const connectionId = randomUUID();
      await db.insert(toolConnections).values({
        id: connectionId,
        companyId: company!.id,
        applicationId: application!.id,
        name: `Chat ${status}`,
        uid: `chat-${connectionId}`,
        connectionPurpose: "channel",
        transport: "chat_sdk",
        status: "active",
      });
      return db.insert(chatEndpoints).values({ companyId: company!.id, connectionId, provider: "slack", publicId: randomUUID(), assignedAgentId: agent!.id, status }).returning();
    };

    expect(await hasLiveChatEndpoints(db)).toBe(false);
    for (const status of ["draft", "revoked", "archived"] as const) await endpoint(status);
    expect(await hasLiveChatEndpoints(db)).toBe(false);

    for (const status of ["verifying", "active", "paused", "attention"] as const) {
      const [row] = await endpoint(status);
      expect(await hasLiveChatEndpoints(db)).toBe(true);
      await db.delete(chatEndpoints).where(eq(chatEndpoints.id, row!.id));
    }
    expect(await hasLiveChatEndpoints(db)).toBe(false);
  });
});
