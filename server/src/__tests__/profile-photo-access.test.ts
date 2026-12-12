import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { isSharedProfilePhoto } from "../routes/assets.js";

function dbReturning(...responses: unknown[][]) {
  let call = 0;
  return {
    select() {
      const rows = responses[call] ?? [];
      call += 1;
      const query = {
        where: () => query,
        limit: () => query,
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
      };
      return { from: () => query };
    },
  };
}

const board = (userId: string, companyIds: string[]) => ({ actor: { type: "board", source: "session", userId, companyIds } });

describe("isSharedProfilePhoto", () => {
  it("shows a person's photo to them and to people who share an organization with them", async () => {
    // Ada's photo lives in org A's files; Ada sees it from anywhere.
    expect(await isSharedProfilePhoto(dbReturning([{ id: "ada" }]) as never, board("ada", ["org-b"]) as never, "asset-1", "ada")).toBe(true);
    // Sam shares org B with Ada.
    expect(await isSharedProfilePhoto(dbReturning([{ id: "ada" }], [{ id: "m1" }]) as never, board("sam", ["org-b"]) as never, "asset-1", "ada")).toBe(true);
  });

  it("keeps everything else private", async () => {
    // A stranger with no organization in common.
    expect(await isSharedProfilePhoto(dbReturning([{ id: "ada" }], []) as never, board("eve", ["org-z"]) as never, "asset-1", "ada")).toBe(false);
    // Not anyone's photo: an ordinary file.
    expect(await isSharedProfilePhoto(dbReturning([]) as never, board("sam", ["org-b"]) as never, "asset-2", "sam")).toBe(false);
    // Agents never get this exception.
    expect(await isSharedProfilePhoto(dbReturning([{ id: "ada" }]) as never, { actor: { type: "agent", companyId: "org-b" } } as never, "asset-1", "ada")).toBe(false);
  });

  // A profile can name any file. Eve set her photo to a file of org A she is not in
  // (uploaded by Ada), and that file opened to everyone who shares an organization with Eve.
  it("shares only a photo its person uploaded themselves", async () => {
    const dialect = new PgDialect();
    const users = [
      { id: "ada", image: "/api/assets/ada-photo/content" },
      { id: "eve", image: "/api/assets/ada-report/content" },
    ];
    let lookups = 0;
    // The people table, filtered as the query asks.
    const db = {
      select() {
        return {
          from: () => ({
            where(condition: SQL) {
              lookups += 1;
              const params = dialect.sqlToQuery(condition).params;
              const rows = users.filter((user) => params.includes(user.id) && params.includes(user.image));
              const query = { limit: () => query, then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve) };
              return query;
            },
          }),
        };
      },
    };
    // Eve's own view of the file: it was uploaded by Ada, so it is not Eve's photo.
    expect(await isSharedProfilePhoto(db as never, board("eve", ["org-b"]) as never, "ada-report", "ada")).toBe(false);
    // Not uploaded by a person at all (an agent's file).
    expect(await isSharedProfilePhoto(db as never, board("eve", ["org-b"]) as never, "ada-report", null)).toBe(false);
    // Ada's real photo still reaches Ada.
    expect(await isSharedProfilePhoto(db as never, board("ada", ["org-b"]) as never, "ada-photo", "ada")).toBe(true);
    expect(lookups).toBe(2);
  });
});
