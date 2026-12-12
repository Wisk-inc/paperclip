// @vitest-environment jsdom

import { act, forwardRef, useImperativeHandle, type ForwardedRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/context/ThemeContext";
import { issuesApi } from "@/api/issues";
import { TaskChatThread } from "./TaskChatThread";

const toastActions = vi.hoisted(() => ({ pushToast: vi.fn() }));
const pushToast = toastActions.pushToast;
const actionRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/components/task-chat/TaskChatBubbleActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/task-chat/TaskChatBubbleActions")>();
  return {
    ...actual,
    TaskChatBubbleActions: (props: Parameters<typeof actual.TaskChatBubbleActions>[0]) => {
      actionRenders.count += 1;
      return <actual.TaskChatBubbleActions {...props} />;
    },
  };
});

vi.mock("@/context/ToastContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/context/ToastContext")>()),
  useOptionalToastActions: () => toastActions,
}));
vi.mock("@/components/transcript/useLiveRunTranscripts", () => ({
  useLiveRunTranscripts: () => ({ transcriptByRun: new Map(), isInitialHydrating: false, hydratedRunIds: undefined }),
}));
vi.mock("@/components/transcript/useNativeRunTranscripts", () => ({
  useNativeRunTranscripts: () => ({ transcriptByRun: new Map(), errorsByRun: new Map(), hydratedRunIds: undefined }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: true }) }));
vi.mock("@/hooks/useIssuePlanDocument", () => ({ useIssuePlanDocument: () => ({ data: null }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => <a href={to} {...props}>{children}</a>,
}));
vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef(function MockMarkdownEditor({ value }: { value: string }, ref: ForwardedRef<unknown>) {
    useImperativeHandle(ref, () => ({ insertMarkdown: () => {}, focus: () => {} }));
    return <div data-testid="mock-editor">{value}</div>;
  }),
}));

const base = { companyId: "company", issueId: "issue", presentation: null, metadata: null };
const comments = [
  {
    ...base,
    id: "ask",
    authorType: "user" as const,
    authorUserId: "board",
    authorAgentId: null,
    body: "Draw a fishing boat at sunset",
    createdAt: new Date("2026-10-28T12:00:00Z"),
    updatedAt: new Date("2026-10-28T12:00:00Z"),
  },
  {
    ...base,
    id: "reply",
    authorType: "agent" as const,
    authorUserId: null,
    authorAgentId: "agent-1",
    body: "Here is your boat.",
    createdAt: new Date("2026-10-28T12:00:05Z"),
    updatedAt: new Date("2026-10-28T12:00:05Z"),
  },
];

describe("TaskChatThread asking again", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    pushToast.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    root = null;
    container.remove();
    vi.restoreAllMocks();
  });

  it("leaves settled replies alone when the thread is rebuilt, as it is many times a second while a reply streams", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const draw = () =>
      flushSync(() =>
        root!.render(
          <QueryClientProvider client={client}>
            <ThemeProvider>
              <TaskChatThread issueId="issue" comments={comments} onAdd={async () => {}} conversationMode />
            </ThemeProvider>
          </QueryClientProvider>,
        ),
      );
    draw();
    expect(container.querySelector('[data-testid="task-chat-retry"]')).not.toBeNull();
    const settled = actionRenders.count;
    for (let tick = 0; tick < 5; tick += 1) draw();
    expect(actionRenders.count).toBe(settled);
  });

  it("says so when Retry could not send the question again", async () => {
    vi.spyOn(issuesApi, "addComment").mockRejectedValue(new Error("Server unreachable"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    flushSync(() =>
      root!.render(
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <TaskChatThread issueId="issue" comments={comments} onAdd={async () => {}} conversationMode />
          </ThemeProvider>
        </QueryClientProvider>,
      ),
    );
    const retry = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-retry"]');
    expect(retry).not.toBeNull();
    await act(async () => {
      retry!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(issuesApi.addComment).toHaveBeenCalledWith("issue", "Draw a fishing boat at sunset", undefined, undefined, undefined, expect.any(String));
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn’t send that", body: "Server unreachable", tone: "error" }));
    expect(retry!.disabled).toBe(false);
  });

  // Retry re-asked the words alone: the model answered without the photo.
  const photo = {
    id: "photo-1",
    companyId: "company",
    issueId: "issue",
    issueCommentId: "ask",
    assetId: "asset-1",
    provider: "local_disk",
    objectKey: "k",
    contentType: "image/png",
    byteSize: 4,
    sha256: "x",
    originalFilename: "boat.png",
    createdByAgentId: null,
    createdByUserId: "board",
    createdAt: new Date("2026-10-28T12:00:00Z"),
    updatedAt: new Date("2026-10-28T12:00:00Z"),
    contentPath: "/api/attachments/photo-1/content",
  };

  /** A loaded file as fetch gives it (jsdom's Blob cannot back a real Response). */
  const loaded = (blob: Blob) => ({ ok: true, status: 200, blob: async () => blob });

  async function retryWithPhoto() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    flushSync(() =>
      root!.render(
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <TaskChatThread issueId="issue" comments={comments} attachments={[photo]} onAdd={async () => {}} conversationMode />
          </ThemeProvider>
        </QueryClientProvider>,
      ),
    );
    const retry = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-retry"]');
    expect(retry).not.toBeNull();
    await act(async () => {
      retry!.click();
      // Loading the photo, uploading its copy and sending take a few turns.
      for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }

  it("asks again with a copy of the question's photo, since each file belongs to one message", async () => {
    const fetchMock = vi.fn(async () => loaded(new Blob(["png!"], { type: "image/png" })));
    vi.stubGlobal("fetch", fetchMock);
    const upload = vi.spyOn(issuesApi, "uploadAttachment").mockResolvedValue({ ...photo, id: "photo-copy", issueCommentId: null });
    vi.spyOn(issuesApi, "addComment").mockResolvedValue({} as never);
    try {
      await retryWithPhoto();
      expect(fetchMock).toHaveBeenCalledWith("/api/attachments/photo-1/content", expect.anything());
      expect(upload).toHaveBeenCalledTimes(1);
      const [companyId, issueId, file] = upload.mock.calls[0]!;
      expect([companyId, issueId]).toEqual(["company", "issue"]);
      expect((file as File).name).toBe("boat.png");
      expect((file as File).type).toBe("image/png");
      expect(issuesApi.addComment).toHaveBeenCalledWith("issue", "Draw a fishing boat at sunset", undefined, undefined, ["photo-copy"], expect.any(String));
      expect(pushToast).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("removes the copy and says so when the question could not be sent again", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => loaded(new Blob(["png!"]))));
    vi.spyOn(issuesApi, "uploadAttachment").mockResolvedValue({ ...photo, id: "photo-copy", issueCommentId: null });
    vi.spyOn(issuesApi, "addComment").mockRejectedValue(new Error("Server unreachable"));
    const remove = vi.spyOn(issuesApi, "deleteAttachment").mockResolvedValue({ ok: true });
    try {
      await retryWithPhoto();
      expect(remove).toHaveBeenCalledWith("photo-copy");
      expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn’t send that", body: "Server unreachable" }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not send the words alone when the photo could not be loaded", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404, blob: async () => new Blob([]) })));
    const upload = vi.spyOn(issuesApi, "uploadAttachment");
    vi.spyOn(issuesApi, "addComment").mockResolvedValue({} as never);
    try {
      await retryWithPhoto();
      expect(upload).not.toHaveBeenCalled();
      expect(issuesApi.addComment).not.toHaveBeenCalled();
      expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn’t send that", body: "Couldn’t load boat.png to send it again (404)" }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
