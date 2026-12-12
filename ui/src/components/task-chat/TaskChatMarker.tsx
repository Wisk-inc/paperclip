import { useId, useState } from "react";
import { cn } from "@/lib/utils";
import { ChevronDown, CircleDot, OctagonX, Square, Flag } from "lucide-react";
import { useStreamlinedTaskChatPresentation } from "./presentation-mode";
import type { TaskChatMarkerItem } from "./task-chat-model";
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";

const VARIANT_ICON = {
  session_start: CircleDot,
  interrupted: OctagonX,
  turn_boundary: Flag,
} as const;

/**
 * Lifecycle divider — renders a state boundary (session start, interruption,
 * turn boundary) as a recessed rule, never a bubble. Interruptions use a dashed
 * destructive rule to read as a distinct state.
 */
export function TaskChatMarker({
  item,
  onTryAgain,
  tryAgainPending = false,
}: {
  item: TaskChatMarkerItem;
  onTryAgain?: () => Promise<void> | void;
  tryAgainPending?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const streamlined = useStreamlinedTaskChatPresentation();
  const Icon = item.tone === "neutral" ? Square : VARIANT_ICON[item.variant];
  const interrupted = item.variant === "interrupted" && item.tone !== "neutral";
  const relative = item.createdAtIso ? timeAgo(item.createdAtIso) : undefined;
  const handleTryAgain = () => {
    void Promise.resolve()
      .then(() => onTryAgain?.())
      // The parent mutation owns visible error feedback.
      .catch(() => undefined);
  };

  if (item.collapsible) {
    return (
      <div
        className="tc-enter-marker flex flex-col items-start py-1 text-xs text-muted-foreground"
        data-testid="task-chat-collapsible-marker"
      >
        <div className="flex max-w-(--pct-85) items-center gap-1.5">
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            aria-controls={detailsId}
            className={cn(
              "flex min-w-0 items-center gap-1.5 rounded-md px-2 py-0.5",
              interrupted ? "text-destructive" : "text-muted-foreground",
              "hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            )}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="truncate font-medium">{item.label}</span>
            {relative ? (
              <span className="shrink-0 text-muted-foreground/70">
                · {relative}
              </span>
            ) : null}
            <ChevronDown
              className={cn(
                "tc-notice-chevron h-3.5 w-3.5 shrink-0 transition-transform",
                open && "rotate-180",
              )}
              aria-hidden
            />
          </button>
          {onTryAgain && !open ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="pointer-coarse:h-10 pointer-coarse:px-3"
              onClick={handleTryAgain}
              disabled={tryAgainPending}
              data-testid="task-chat-run-failed-try-again"
            >
              {tryAgainPending ? "Trying again..." : "Try again"}
            </Button>
          ) : null}
        </div>
        {open ? (
          <div
            id={detailsId}
            data-testid="task-chat-collapsible-marker-details"
            className="mt-1 w-full max-w-(--pct-85) overflow-hidden rounded-lg border border-border bg-muted/25 text-left text-sm dark:bg-muted/15"
          >
            {item.detail ? (
              <div className="px-3 py-2.5 text-foreground/90">
                {item.detail}
              </div>
            ) : null}
            {item.runHref || item.planHref || item.helpHref || onTryAgain ? (
              <div className="flex items-center justify-end gap-2 border-t border-border/70 bg-background/50 px-3 py-2 dark:bg-background/30">
                {item.helpHref ? (
                  <Button asChild variant="outline" size="xs" data-testid="task-chat-run-failed-help">
                    <Link to={item.helpHref}>{item.helpLabel ?? "Fix this"}</Link>
                  </Button>
                ) : null}
                {item.planHref ? (
                  <Button asChild variant="ghost" size="xs">
                    <Link to={item.planHref}>View saved plan</Link>
                  </Button>
                ) : null}
                {item.runHref ? (
                  <Button asChild variant="ghost" size="xs">
                    <Link to={item.runHref}>View run</Link>
                  </Button>
                ) : null}
                {onTryAgain ? (
                  <Button
                    type="button"
                    size="xs"
                    className="pointer-coarse:h-10 pointer-coarse:px-3"
                    onClick={handleTryAgain}
                    disabled={tryAgainPending}
                    data-testid="task-chat-run-failed-try-again"
                  >
                    {tryAgainPending ? "Trying again..." : "Try again"}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const rule = (
    <span
      className={cn(
        "h-px flex-1",
        interrupted
          ? "border-t border-dashed border-destructive/50"
          : "bg-border",
      )}
    />
  );
  const tryAgain = onTryAgain ? (
    <Button
      type="button"
      variant="outline"
      size="xs"
      className="pointer-coarse:h-10 pointer-coarse:px-3"
      onClick={handleTryAgain}
      disabled={tryAgainPending}
      data-testid="task-chat-run-failed-try-again"
    >
      {tryAgainPending ? "Trying again..." : "Try again"}
    </Button>
  ) : null;

  // A reason goes under the rule, full width, so a long one (a model's daily
  // limit, say) reads as a paragraph instead of a narrow column on a phone.
  if (item.detail) {
    return (
      <div
        className="tc-enter-marker flex flex-col items-center gap-1.5 py-1 text-xs text-muted-foreground"
        data-testid="task-chat-marker"
      >
        <div className="flex w-full items-center gap-2">
          {rule}
          <span
            className={cn(
              "flex shrink-0 items-center gap-1.5",
              interrupted && "text-destructive",
            )}
          >
            <Icon className="h-3.5 w-3.5" />
            <span className="font-medium">{item.label}</span>
          </span>
          {rule}
        </div>
        <p
          className="max-w-(--pct-85) text-balance text-center"
          data-testid="task-chat-marker-detail"
        >
          {item.detail}
        </p>
        {/* Where to fix it (the API keys page for a key problem). Only the
            folding marker drew this link, so a key failure never showed it. */}
        {item.helpHref ? (
          <Button asChild variant="outline" size="xs" data-testid="task-chat-run-failed-help">
            <Link to={item.helpHref}>{item.helpLabel ?? "Fix this"}</Link>
          </Button>
        ) : null}
        {tryAgain}
      </div>
    );
  }

  return (
    <div
      className="tc-enter-marker flex items-center gap-2 py-1 text-xs text-muted-foreground"
      // A separator hides its children from screen readers, so a marker with
      // a Try again button stays a plain group.
      role={streamlined && !onTryAgain ? "separator" : undefined}
      aria-label={streamlined && !onTryAgain ? item.label : undefined}
    >
      {rule}
      <span
        className={cn(
          "flex items-center gap-1.5",
          interrupted && "text-destructive",
        )}
      >
        <Icon className="h-3.5 w-3.5" />
        <span className="font-medium">{item.label}</span>
        {tryAgain}
      </span>
      {rule}
    </div>
  );
}
