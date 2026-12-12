import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { instanceUserRoles } from "@paperclipai/db";

const WORKSPACE = { id: "11111111-1111-4111-8111-111111111111", companyId: "22222222-2222-4222-8222-222222222222" };
vi.mock("../services/studio/service.js", () => ({
  studioService: () => ({ get: async (id: string) => (id === WORKSPACE.id ? WORKSPACE : null), guestByToken: async () => null }),
}));
const joined = vi.hoisted(() => [] as string[]);
vi.mock("../services/studio/hub.js", () => ({
  STUDIO_OWNER_COLOR: "#000000",
  studioHub: { join: (entry: { participant: { id: string } }) => joined.push(entry.participant.id) },
}));

const require = createRequire(import.meta.url);
const WebSocket = require("ws") as new (url: string, opts?: { headers?: Record<string, string> }) => {
  once(event: "open" | "unexpected-response" | "error" | "close", listener: (...args: unknown[]) => void): void;
  close(): void;
};

/** Who is an instance admin, as the socket asks the database. */
function dbWith(admins: string[]) {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          // The socket asks about the signed-in user only.
          const rows = table === instanceUserRoles ? admins.map((id) => ({ id })) : [{ name: "Ada" }];
          return { then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rows).then(resolve) };
        },
      }),
    }),
  };
}

let server: Server | null = null;
afterEach(async () => {
  joined.length = 0;
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

async function connect(
  opts: Parameters<typeof import("../realtime/studio-ws.js").setupStudioWebSocketServer>[2],
  admins: string[],
): Promise<"open" | number> {
  const { setupStudioWebSocketServer } = await import("../realtime/studio-ws.js");
  server = createServer();
  setupStudioWebSocketServer(server, dbWith(admins) as never, opts);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/studio/workspaces/${WORKSPACE.id}/ws`, { headers: { Origin: `http://127.0.0.1:${port}` } });
  return new Promise((resolve) => {
    socket.once("open", () => {
      socket.close();
      resolve("open");
    });
    socket.once("unexpected-response", (_req, res) => resolve((res as { statusCode: number }).statusCode));
    socket.once("error", () => resolve(-1));
  });
}

const signedIn = async () => ({ user: { id: "user-7" } }) as never;

// The owner side of a Studio project runs code on the server's computer, so its live socket
// follows the routes: the computer's operator or an instance admin, never a plain member.
describe("Studio owner socket", () => {
  it("is closed once its person is no longer an instance admin, or signed out", async () => {
    const { setupStudioWebSocketServer } = await import("../realtime/studio-ws.js");
    for (const end of ["demoted", "signed out"] as const) {
      const admins = ["role-1"];
      let session: { user: { id: string } } | null = { user: { id: "user-7" } };
      server = createServer();
      setupStudioWebSocketServer(server, dbWith(admins) as never, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        resolveSessionFromHeaders: async () => session as never,
        ownerRecheckMs: 50,
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
      const { port } = server.address() as AddressInfo;
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/studio/workspaces/${WORKSPACE.id}/ws`, { headers: { Origin: `http://127.0.0.1:${port}` } });
      await new Promise((resolve) => socket.once("open", resolve));
      let accessEnded = false;
      const closed = new Promise<{ code: number; afterAccessEnded: boolean }>((resolve) =>
        socket.once("close", (code) => resolve({ code: code as number, afterAccessEnded: accessEnded })),
      );
      // Still allowed: it stays open across a few checks.
      await new Promise((resolve) => setTimeout(resolve, 200));
      accessEnded = true;
      if (end === "demoted") admins.length = 0;
      else session = null;
      expect(await closed).toEqual({ code: 4003, afterAccessEnded: true });
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("refuses a signed-in member who is not an instance admin", async () => {
    expect(await connect({ deploymentMode: "authenticated", deploymentExposure: "private", resolveSessionFromHeaders: signedIn }, [])).toBe(404);
    expect(joined).toEqual([]);
  });

  it("lets an instance admin in", async () => {
    expect(await connect({ deploymentMode: "authenticated", deploymentExposure: "private", resolveSessionFromHeaders: signedIn }, ["role-1"])).toBe("open");
    expect(joined).toEqual(["owner:user-7"]);
  });

  it("is off on an instance hosted for the public", async () => {
    expect(await connect({ deploymentMode: "authenticated", deploymentExposure: "public", resolveSessionFromHeaders: signedIn }, ["role-1"])).toBe(404);
  });

  it("lets the operator of a phone or computer in", async () => {
    expect(await connect({ deploymentMode: "local_trusted", localTrustedSecret: null }, [])).toBe("open");
  });
});
