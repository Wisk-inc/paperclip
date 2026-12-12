/**
 * Uploads each file in turn: one the server refuses (too large, a type it
 * doesn't take) doesn't stop the rest. Returns what to tell the person about
 * the ones that failed, all together, or null when every file went up. Each
 * upload's own success used to clear the message, so a later file hid an
 * earlier one's failure.
 */
export async function uploadEach(files: readonly File[], upload: (file: File) => Promise<unknown>): Promise<string | null> {
  const failed: string[] = [];
  for (const file of files) {
    try {
      await upload(file);
    } catch (error) {
      failed.push(`${file.name}: ${error instanceof Error ? error.message : "Upload failed"}`);
    }
  }
  if (failed.length === 0) return null;
  if (failed.length === 1) return failed[0]!;
  return `${failed.length} files didn't upload. ${failed.join(" · ")}`;
}
