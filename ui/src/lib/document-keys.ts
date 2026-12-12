/** A file's name without its extension. */
export function fileBaseName(filename: string) {
  return filename.replace(/\.[^.]+$/, "");
}

/** Document keys are at most 64 characters; 60 leaves room for a "-2" suffix. */
export const DOCUMENT_KEY_BASE_MAX = 60;

function documentSlug(input: string) {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function slugifyDocumentKey(input: string) {
  const slug = documentSlug(input).slice(0, DOCUMENT_KEY_BASE_MAX).replace(/-+$/g, "");
  return slug || "document";
}

export function titleizeFilename(input: string) {
  return input
    .split(/[-_ ]+/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * The document key a Markdown file is imported under. The same file name goes
 * to the same document (importing it again updates it). A long name is cut to
 * fit a key, so two files whose names start the same ("…report part 1" and
 * "…report part 2") got the same key, and the second overwrote the first;
 * such a file gets the next free key instead ("-2", "-3", …), unless that
 * document is the same file, known by its title.
 */
export function documentKeyForImport(baseName: string, documents: ReadonlyArray<{ key: string; title?: string | null }>): string {
  const key = slugifyDocumentKey(baseName);
  if (documentSlug(baseName).length <= DOCUMENT_KEY_BASE_MAX) return key;
  const title = titleizeFilename(baseName);
  const byKey = new Map(documents.map((document) => [document.key, document] as const));
  for (let suffix = 1; ; suffix += 1) {
    const candidate = suffix === 1 ? key : `${key}-${suffix}`;
    const existing = byKey.get(candidate);
    if (!existing || existing.title === title) return candidate;
  }
}
