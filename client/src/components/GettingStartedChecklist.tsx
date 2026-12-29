import React, { useState } from "react";
import {
  CalendarClock,
  Check,
  ChevronRight,
  FileUp,
  MessageSquareText,
  Plug,
  Sparkles,
  UserRound,
  X,
} from "lucide-react";
import { useLocation } from "wouter";
import { trpc } from "@/lib/trpc";
import { useTranslation } from "@/contexts/LanguageContext";
import type { en } from "@/i18n/en";

type TranslationKey = keyof typeof en;

/**
 * Dismissal memory, per browser. The checklist itself is derived from real
 * workspace events (see below), so it needs no server state: an account that
 * has done everything simply stops seeing it, on every device. Dismissing is
 * a courtesy for users who would rather not be nudged on this browser.
 */
export const GETTING_STARTED_DISMISSED_KEY = "nova.gettingStartedDismissed.v1";

type ChecklistItem = {
  id: string;
  labelKey: TranslationKey;
  hintKey?: TranslationKey;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  /** Where the item is completed. Items without a path are informational. */
  path?: string;
  done: boolean;
};

/**
 * The persistent getting-started checklist on the workspace prompt screen.
 *
 * Pattern: the research-backed spine for multi-step activation. A short list
 * of independent actions between signup and value, paced by the user, that
 * persists across sessions and marks items complete from real product events
 * rather than clicks (Linear's starter issues and Notion's Getting Started
 * page work the same way). One genuine item — "Account created" — starts
 * complete, and the card disappears once every item is done or it is
 * dismissed, so it never becomes permanent furniture.
 *
 * Completion is read from queries the workspace already loads:
 * - first message: a user message exists in `workspace.computer`
 * - file added: any file exists in `workspace.computer`
 * - automation: `automations.list` is non-empty
 * - connection: any Composio toolkit connected, or Telegram chat linked
 */
export function GettingStartedChecklist({
  onFocusComposer,
}: {
  /** Focus the prompt composer (the first-message item's destination). */
  onFocusComposer?: () => void;
}) {
  const { t } = useTranslation();
  const [, setLocation] = useLocation();
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(GETTING_STARTED_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  const computer = trpc.workspace.computer.useQuery(undefined, {
    retry: false,
  });
  const automations = trpc.automations.list.useQuery(undefined, {
    retry: false,
  });
  const composio = trpc.composio.status.useQuery(undefined, { retry: false });
  const telegram = trpc.telegram.status.useQuery(undefined, { retry: false });


  // Until the workspace loads there is nothing honest to show: rendering a
  // checklist of unchecked boxes and then ticking them would teach the user
  // to distrust it.
  if (
    dismissed ||
    !computer.data ||
    !automations.data ||
    !composio.data ||
    !telegram.data
  ) {
    return null;
  }

  const dismiss = () => {
    try {
      window.localStorage.setItem(GETTING_STARTED_DISMISSED_KEY, "1");
    } catch {
      // Private mode / blocked storage: the card just returns next load.
    }
    setDismissed(true);
  };

  const anyConnection =
    Object.values(composio.data.toolkits ?? {}).some(
      toolkit => toolkit?.connected
    ) ||
    // A saved bot token alone is not connected until the Telegram chat is linked.
    Boolean(telegram.data.chatId);

  const items: ChecklistItem[] = [
    {
      id: "account",
      labelKey: "onboarding.checklistAccount",
      icon: UserRound,
      done: true,
    },
    {
      id: "first-message",
      labelKey: "onboarding.checklistFirstMessage",
      hintKey: "onboarding.checklistFirstMessageHint",
      icon: MessageSquareText,
      done: computer.data.hasUserMessage,
    },
    {
      id: "upload-file",
      labelKey: "onboarding.checklistUploadFile",
      hintKey: "onboarding.checklistUploadFileHint",
      icon: FileUp,
      path: "/app/files",
      done: (computer.data.files?.length ?? 0) > 0,
    },
    {
      id: "automation",
      labelKey: "onboarding.checklistAutomation",
      hintKey: "onboarding.checklistAutomationHint",
      icon: CalendarClock,
      path: "/app/automations",
      done: automations.data.length > 0,
    },
    {
      id: "connect",
      labelKey: "onboarding.checklistConnect",
      hintKey: "onboarding.checklistConnectHint",
      icon: Plug,
      path: "/app/settings?tab=connections",
      done: anyConnection,
    },
  ];

  const doneCount = items.filter(item => item.done).length;
  const allDone = doneCount === items.length;

  if (allDone) return null;

  const activate = (item: ChecklistItem) => {
    if (item.done) return;
    if (item.id === "first-message") {
      onFocusComposer?.();
      return;
    }
    if (item.path) setLocation(item.path);
  };

  return (
    <section
      aria-label={t("onboarding.checklistTitle")}
      className="rise-in-delay-2 mt-6 w-full max-w-2xl rounded-2xl border border-border bg-card p-4 text-left shadow-[0_14px_45px_rgba(36,40,34,0.08)] dark:border-white/10 dark:bg-white/[0.04] sm:p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.14em] text-primary">
            <Sparkles size={13} />
            {t("onboarding.checklistTitle")}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {allDone
              ? t("onboarding.checklistAllDone")
              : t("onboarding.checklistProgress", {
                  done: doneCount,
                  total: items.length,
                })}
          </p>
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t("onboarding.checklistDismiss")}
          className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground transition hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <X size={16} />
        </button>
      </div>

      <div
        role="progressbar"
        aria-valuenow={doneCount}
        aria-valuemax={items.length}
        aria-label={t("onboarding.checklistProgress", {
          done: doneCount,
          total: items.length,
        })}
        className="mt-3 h-1.5 overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/[0.08]"
      >
        <div
          className="h-full rounded-full bg-primary transition-all duration-500"
          style={{ width: `${(doneCount / items.length) * 100}%` }}
        />
      </div>

      <ul className="mt-3 divide-y divide-border/70 dark:divide-white/[0.06]">
        {items.map(item => {
          const Icon = item.icon;
          const actionable = !item.done && (Boolean(item.path) || item.id === "first-message");
          return (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => activate(item)}
                disabled={!actionable}
                aria-current={item.done ? undefined : undefined}
                className={`flex w-full items-center gap-3 py-2.5 text-left outline-none transition focus-visible:ring-2 focus-visible:ring-ring/60 ${
                  actionable ? "hover:opacity-80" : "cursor-default"
                }`}
              >
                <span
                  className={`grid size-7 shrink-0 place-items-center rounded-full ${
                    item.done
                      ? "bg-primary text-primary-foreground"
                      : "bg-black/[0.04] text-muted-foreground dark:bg-white/[0.07]"
                  }`}
                >
                  {item.done ? <Check size={14} /> : <Icon size={14} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={`block text-sm font-semibold ${
                      item.done
                        ? "text-muted-foreground line-through decoration-muted-foreground/50"
                        : "text-foreground"
                    }`}
                  >
                    {t(item.labelKey)}
                  </span>
                  {!item.done && item.hintKey && (
                    <span className="block text-xs text-muted-foreground">
                      {t(item.hintKey)}
                    </span>
                  )}
                </span>
                {actionable && (
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:-scale-x-100" />
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default GettingStartedChecklist;
