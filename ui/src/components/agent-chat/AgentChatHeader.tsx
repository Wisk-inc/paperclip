import { useState } from "react";
import { Pencil } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/haptics";
import { cn } from "@/lib/utils";
import { EditAgentSheet } from "./EditAgentSheet";

const STATUS_DOT: Record<string, { className: string; label: string }> = {
  running: { className: "bg-emerald-500 motion-safe:animate-pulse", label: "Working now" },
  active: { className: "bg-emerald-500", label: "Ready" },
  idle: { className: "bg-emerald-500", label: "Ready" },
  paused: { className: "bg-amber-500", label: "Paused" },
  error: { className: "bg-red-500", label: "Needs attention" },
  pending_approval: { className: "bg-amber-500", label: "Waiting for approval" },
};

export function agentStatusLabel(status: string): string {
  return STATUS_DOT[status]?.label ?? status;
}

/** The status dot's colour, or null for a status that shows no dot. */
export function agentStatusDotClass(status: string): string | null {
  return STATUS_DOT[status]?.className ?? null;
}

/** The agent's character with a live status dot (green ready, pulsing while it works). */
export function AgentStatusAvatar({ agent, size = 24 }: { agent: Agent; size?: 24 | 32 | 40 | 48 }) {
  const dot = STATUS_DOT[agent.status];
  return (
    <span className="relative inline-flex shrink-0" title={dot?.label}>
      <AgentAvatar agent={agent} size={size} pose={agent.status === "running" ? "working" : "rest"} />
      {dot ? (
        <span
          aria-label={dot.label}
          role="img"
          className={cn("absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-background", dot.className)}
        />
      ) : null}
    </span>
  );
}

/**
 * What the chat header shows of an agent, as one key. The header is redrawn
 * only when its key changes, and its avatar and menu open the agent's settings
 * with the agent they were drawn with. A field left out (what the agent does)
 * kept the old agent there: after editing "What it does", a second edit sent
 * the old text back.
 */
export function chatHeaderAgentKey(agent: Agent): string {
  return JSON.stringify([
    agent.id,
    String(agent.updatedAt ?? ""),
    agent.status,
    agent.name,
    agent.role,
    agent.title ?? null,
    agent.reportsTo ?? null,
    agent.capabilities ?? null,
    agent.icon ?? null,
    agent.avatarUrl ?? null,
    agent.adapterType,
    agent.adapterConfig ?? null,
    (agent.runtimeConfig as Record<string, unknown> | undefined)?.aiConnection ?? null,
  ]);
}

/**
 * The agent's avatar in the chat header, as a button: a tap opens the
 * agent's settings (model, thinking, how it runs, name, prompt).
 */
export function AgentSettingsAvatarButton({ agent }: { agent: Agent }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          haptic("tick");
          setOpen(true);
        }}
        aria-label={`${agent.name}'s settings`}
        data-slot="agent-settings-avatar"
        className="-m-2 inline-flex shrink-0 rounded-full p-2 transition-transform active:scale-95"
      >
        <AgentStatusAvatar agent={agent} size={24} />
      </button>
      <EditAgentSheet agent={agent} open={open} initialTab="ai" onOpenChange={setOpen} />
    </>
  );
}

/** Opens the Edit agent sheet (rename, role, reports to). */
export function EditAgentButton({ agent, variant = "icon" }: { agent: Agent; variant?: "icon" | "pill" }) {
  const [open, setOpen] = useState(false);
  const openSheet = () => {
    haptic("tick");
    setOpen(true);
  };
  return (
    <>
      {variant === "icon" ? (
        <Button variant="ghost" size="icon-xs" aria-label={`Edit ${agent.name}`} title={`Rename or change ${agent.name}'s role`} onClick={openSheet} data-slot="edit-agent">
          <Pencil className="size-3.5" aria-hidden="true" />
        </Button>
      ) : (
        <button
          type="button"
          onClick={openSheet}
          data-slot="edit-agent"
          className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground active:scale-95"
        >
          <Pencil className="size-3" aria-hidden="true" />
          Rename or change role
        </button>
      )}
      <EditAgentSheet agent={agent} open={open} onOpenChange={setOpen} />
    </>
  );
}
