import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentConfigRevisions, agents, companies, createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentService } from "../services/agents.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// The edit form sends the manager it shows with every save. An agent whose manager was
// terminated could not even be renamed: "An agent can't report to a terminated agent".
describeEmbeddedPostgres("agentService.update and a terminated manager", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-update-manager-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(agentConfigRevisions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const managerId = randomUUID();
    const otherTerminatedId = randomUUID();
    const reportId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Automa",
      issuePrefix: `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const base = { companyId, role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} };
    await db.insert(agents).values([
      { ...base, id: managerId, name: "Manager", status: "terminated" },
      { ...base, id: otherTerminatedId, name: "Gone", status: "terminated" },
      { ...base, id: reportId, name: "Report", status: "idle", reportsTo: managerId },
    ]);
    return { managerId, otherTerminatedId, reportId };
  }

  it("renames an agent whose manager was terminated, sending the same manager back", async () => {
    const { managerId, reportId } = await seed();
    const updated = await agentService(db).update(reportId, { name: "Report Renamed", reportsTo: managerId });
    expect(updated).toMatchObject({ name: "Report Renamed", reportsTo: managerId });
  });

  it("still refuses moving an agent under a terminated manager", async () => {
    const { otherTerminatedId, reportId } = await seed();
    await expect(agentService(db).update(reportId, { reportsTo: otherTerminatedId })).rejects.toMatchObject({
      status: 422,
      message: "An agent can't report to a terminated agent",
    });
  });
});
