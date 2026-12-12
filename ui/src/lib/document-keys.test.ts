import { describe, expect, it } from "vitest";
import { documentKeyForImport, fileBaseName, slugifyDocumentKey } from "./document-keys";

describe("documentKeyForImport", () => {
  const long = "quarterly planning notes for the whole operations team with every detail";

  it("keeps a short name's key, so importing the same file again updates its document", () => {
    expect(documentKeyForImport("Meeting notes", [])).toBe("meeting-notes");
    expect(documentKeyForImport("Meeting notes", [{ key: "meeting-notes", title: "Something else" }])).toBe("meeting-notes");
  });

  // Two long names that start the same were cut to one key: the second overwrote the first.
  it("gives a long name that was cut the next free key, unless it is the same file", () => {
    const part1 = `${long} part 1`;
    const part2 = `${long} part 2`;
    const key = slugifyDocumentKey(part1);
    expect(slugifyDocumentKey(part2)).toBe(key);
    expect(key.length).toBeLessThanOrEqual(60);

    const first = { key: documentKeyForImport(part1, []), title: "Quarterly Planning Notes For The Whole Operations Team With Every Detail Part 1" };
    expect(first.key).toBe(key);
    const second = documentKeyForImport(part2, [first]);
    expect(second).toBe(`${key}-2`);
    expect(second.length).toBeLessThanOrEqual(64);
    // The same long file again goes back to its own document.
    expect(documentKeyForImport(part1, [first, { key: second, title: "Quarterly Planning Notes For The Whole Operations Team With Every Detail Part 2" }])).toBe(key);
    expect(documentKeyForImport(part2, [first, { key: second, title: "Quarterly Planning Notes For The Whole Operations Team With Every Detail Part 2" }])).toBe(second);
  });

  it("reads a file's name without its extension", () => {
    expect(fileBaseName("plan.v2.md")).toBe("plan.v2");
  });
});
