/**
 * Projects whose AI is being started: a message on its way in (its key looked
 * up, its "Before AI" checkpoint saved) holds the project until its turn has
 * started or failed. Deleting a project waits for it, or the checkpoint
 * recreated the deleted folder.
 */
export const startingAssistant = new Set<string>();

/** Projects being deleted: a message still on its way in starts no turn in one. */
export const deletingWorkspaces = new Set<string>();
