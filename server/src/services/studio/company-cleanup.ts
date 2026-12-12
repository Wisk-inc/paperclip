import { promises as fs } from "node:fs";
import { isAssistantRunning, stopAssistant } from "./assistant.js";
import { studioCompanyDir } from "./files.js";
import { studioHub } from "./hub.js";
import { deletingWorkspaces, startingAssistant } from "./project-guards.js";
import { disposeStudioRuntime } from "./runner.js";

/** The longest wait for the projects' AI to wind down before their files go. */
const ASSISTANT_WIND_DOWN_MS = 5_000;

/**
 * Ends what a deleted organization's App Studio projects still run. The
 * database rows go with the organization, but the apps, their public links
 * and console commands kept running, the AI kept working, guests stayed
 * connected and the files stayed on the disk. The projects are the folders
 * under the organization's Studio folder, so this needs no database rows.
 */
export async function endStudioForDeletedCompany(companyId: string) {
  const dir = studioCompanyDir(companyId);
  const projectIds = await fs
    .readdir(dir, { withFileTypes: true })
    .then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name))
    .catch(() => [] as string[]);
  for (const id of projectIds) {
    deletingWorkspaces.add(id);
    studioHub.kickGuests(id, "This organization was deleted.");
    stopAssistant(id);
  }
  try {
    // The AI stops first and gets a moment to wind down, or its last save
    // recreated a deleted folder; so does a message still on its way in.
    for (
      let waited = 0;
      projectIds.some((id) => isAssistantRunning(id) || startingAssistant.has(id)) && waited < ASSISTANT_WIND_DOWN_MS;
      waited += 100
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await Promise.all(projectIds.map((id) => disposeStudioRuntime(id)));
    await fs.rm(dir, { recursive: true, force: true });
  } finally {
    for (const id of projectIds) deletingWorkspaces.delete(id);
  }
}
