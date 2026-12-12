import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { studioHub } from "./hub.js";

/** A page's socket. A stalled one never takes what it is sent, so it all stays buffered. */
function fakeSocket(stalled: boolean) {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    sent: 0,
    closed: null as null | { code?: number; reason?: string },
    send(data: string) {
      socket.sent += data.length;
      if (stalled) socket.bufferedAmount += data.length;
    },
    close: vi.fn((code?: number, reason?: string) => {
      socket.closed = { code, reason };
      socket.readyState = 3;
    }),
    on(event: string, listener: (...args: unknown[]) => void) {
      (listeners[event] ??= []).push(listener);
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners[event] ?? []) listener(...args);
    },
  };
  return socket;
}

const guest = (id: string) => ({ id: `guest:${id}`, name: id, role: "guest" as const, color: "#000000" });

// A guest's pages that never read made the server keep everything sent to them: everyone's
// live typing (8 MB) on every join, and every keystroke after. 50 pages held 400 MB.
describe("Studio hub memory limits", () => {
  it("lets go of a page that stops reading before its unread data piles up", async () => {
    const workspaceId = randomUUID();
    const typist = fakeSocket(false);
    studioHub.join({ workspaceId, socket: typist as never, collaboratorId: "A", participant: guest("A") });
    for (let index = 0; index < 4; index += 1) typist.emit("message", JSON.stringify({ type: "draft", path: `f${index}.txt`, text: "x".repeat(1_999_000) }));
    const stalled = fakeSocket(true);
    studioHub.join({ workspaceId, socket: stalled as never, collaboratorId: "B", participant: guest("B") });
    // Joining sends the 8 MB of drafts; a few more large keystrokes push it over.
    for (let index = 0; index < 4; index += 1) typist.emit("message", JSON.stringify({ type: "draft", path: "f0.txt", text: "y".repeat(1_999_000) }));
    await Promise.resolve();
    expect(stalled.closed).toEqual({ code: 4008, reason: "too slow" });
    expect(stalled.bufferedAmount).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(studioHub.participants(workspaceId).map((participant) => participant.id)).toEqual(["guest:A"]);
    // Nothing more goes to it once let go.
    const before = stalled.sent;
    typist.emit("message", JSON.stringify({ type: "draft", path: "f1.txt", text: "z".repeat(100) }));
    expect(stalled.sent).toBe(before);
  });

  it("caps the pages one person, and everyone together, may have open on a project", () => {
    const workspaceId = randomUUID();
    const pages = Array.from({ length: 5 }, () => fakeSocket(false));
    const joined = pages.map((socket) => studioHub.join({ workspaceId, socket: socket as never, collaboratorId: "C", participant: guest("C") }));
    expect(joined.filter((id) => id !== null)).toHaveLength(4);
    expect(pages[4]!.closed?.code).toBe(4009);

    const crowded = randomUUID();
    const many = Array.from({ length: 25 }, (_, index) => fakeSocket(false));
    const results = many.map((socket, index) => studioHub.join({ workspaceId: crowded, socket: socket as never, collaboratorId: `P${index}`, participant: guest(`P${index}`) }));
    expect(results.filter((id) => id !== null)).toHaveLength(24);
    expect(many[24]!.closed?.code).toBe(4009);
  });
});
