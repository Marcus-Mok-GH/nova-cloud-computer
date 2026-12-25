/**
 * The automations list: one card per automation, ordered scheduled-first.
 *
 * A row carries everything the user needs at a glance - what it is, when it
 * last ran, whether it failed - and the whole lifecycle in its footer: pause or
 * resume, edit it with ordinary controls or by describing the change, open the
 * conversation the mission runs in, read the compiled plan, and delete it
 * behind a confirmation.
 */
import React, { useState } from "react";
import { useLocation } from "wouter";
import {
  AlertTriangle,
  ChevronDown,
  Clock,
  Loader2,
  MessageSquareText,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useTranslation } from "@/contexts/LanguageContext";
import {
  automationRuntime,
  frequencyLabelKey,
  runFreshness,
  type UserAutomation,
} from "@/lib/userAutomations";
import { isWallClockSchedule } from "@shared/automationSchedule";
import AutomationAiEdit from "@/components/AutomationAiEdit";

const cardClass =
  "rounded-2xl border border-border bg-card p-4 dark:border-white/10 dark:bg-card";

/** "Scheduled" / "Paused" - the row's one state at a glance. */
function StatusPill({ enabled }: { enabled: boolean }) {
  const { t } = useTranslation();
  if (!enabled) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-muted-foreground">
        {t("settings.automations.status.paused")}
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
      <span className="size-1.5 rounded-full bg-emerald-500" />
      {t("settings.automations.status.scheduled")}
    </span>
  );
}

/** One automation: identity, last run, lifecycle actions, and its compiled plan. */
function AutomationCard({
  automation,
  busy,
  highlight,
  onToggle,
  onDelete,
  onEdit,
  onApplied,
}: {
  automation: UserAutomation;
  busy: boolean;
  highlight: boolean;
  onToggle: (automation: UserAutomation) => void;
  onDelete: (automation: UserAutomation) => void;
  onEdit: (automation: UserAutomation) => void;
  onApplied: (automation: UserAutomation) => void;
}) {
  const { t } = useTranslation();
  const [, navigate] = useLocation();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [aiEditOpen, setAiEditOpen] = useState(false);
  const runtime = automationRuntime(automation);
  const lastRun = runFreshness(automation.lastRunAt);
  const frequencyKey = frequencyLabelKey(automation.frequency);
  const frequency = frequencyKey ? t(frequencyKey) : automation.frequency;
  const detailsId = `automation-details-${automation.id}`;

  return (
    <article
      data-testid={`automation-${automation.id}`}
      className={`${cardClass} transition ${
        highlight
          ? "border-primary/40 ring-2 ring-primary/15"
          : "hover:-translate-y-0.5 hover:border-primary/25 hover:shadow-[0_8px_24px_rgba(10,10,10,0.06)]"
      } ${busy ? "opacity-70" : ""}`}
    >
      <div className="flex items-start gap-3">
        <span
          className={`grid size-10 shrink-0 place-items-center rounded-full ring-1 ${
            automation.enabled
              ? "bg-primary/10 text-primary ring-primary/15"
              : "bg-muted text-muted-foreground ring-border dark:ring-white/10"
          }`}
        >
          <Zap className="size-4" />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="min-w-0 truncate text-sm font-bold">
              {automation.name}
            </h3>
            <StatusPill enabled={automation.enabled} />
          </div>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <Clock className="size-3.5 shrink-0" />
            <span>{frequency}</span>
            {automation.scheduleTimezone && (
              <>
                <span aria-hidden="true">·</span>
                <span>{automation.scheduleTimezone}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span>
              {automation.lastRunAt
                ? t("settings.automations.lastRun", {
                    when: t(lastRun.key, lastRun.vars),
                  })
                : t("automations.neverRun")}
            </span>
          </p>
        </div>
      </div>

      {automation.lastError && (
        <p className="mt-3 flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.07] p-3 text-xs leading-5 text-amber-800 dark:text-amber-200/90">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{automation.lastError}</span>
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/70 pt-3 dark:border-white/5">
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          disabled={busy}
          onClick={() => onToggle(automation)}
        >
          {busy ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : automation.enabled ? (
            <Pause className="size-3.5" />
          ) : (
            <Play className="size-3.5" />
          )}
          {automation.enabled
            ? t("automations.action.pause")
            : t("automations.action.resume")}
        </Button>

        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          disabled={busy}
          onClick={() => onEdit(automation)}
        >
          <Pencil className="size-3.5" />
          {t("automations.action.edit")}
        </Button>

        <Button
          variant="ghost"
          size="sm"
          className="gap-1.5 text-muted-foreground"
          disabled={busy}
          aria-expanded={aiEditOpen}
          onClick={() => setAiEditOpen(value => !value)}
        >
          <Sparkles className="size-3.5" />
          {t("automations.action.aiEdit")}
        </Button>

        {runtime.chatId && (
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5 text-muted-foreground"
            onClick={() => navigate(`/app?chatId=${runtime.chatId}`)}
          >
            <MessageSquareText className="size-3.5" />
            {t("automations.openChat")}
          </Button>
        )}

        <Button
          variant="ghost"
          size="sm"
          className="gap-1.5 text-muted-foreground"
          aria-expanded={open}
          aria-controls={open ? detailsId : undefined}
          onClick={() => setOpen(value => !value)}
        >
          {open
            ? t("automations.action.hideDetails")
            : t("automations.action.details")}
          <ChevronDown
            className={`size-3.5 transition ${open ? "rotate-180" : ""}`}
          />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          className="ms-auto text-muted-foreground hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-500/10 dark:hover:text-red-400"
          aria-label={t("automations.action.delete")}
          title={t("automations.action.delete")}
          disabled={busy}
          onClick={() => setConfirming(true)}
        >
          <Trash2 className="size-4" />
        </Button>
      </div>

      {aiEditOpen && (
        <AutomationAiEdit
          automation={automation}
          onApplied={onApplied}
          onClose={() => setAiEditOpen(false)}
        />
      )}

      {open && (
        <div
          id={detailsId}
          className="mt-3 space-y-3 rounded-xl bg-muted/30 p-3.5"
        >
          <div>
            <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
              {t("settings.automations.what.title")}
            </p>
            <p className="mt-1 whitespace-pre-line break-words text-sm leading-6">
              {automation.instructions}
            </p>
          </div>
          {automation.scheduleCron && (
            <div>
              <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
                {isWallClockSchedule(automation.definition)
                  ? t("automations.detail.cronWallClock", {
                      timezone: automation.scheduleTimezone || "UTC",
                    })
                  : t("automations.detail.cron")}
              </p>
              <code className="mt-1 inline-block rounded-md bg-background px-2 py-1 font-mono text-xs text-foreground ring-1 ring-border dark:bg-input/30 dark:ring-white/10">
                {automation.scheduleCron}
              </code>
            </div>
          )}
          {runtime.lastRunSummary && (
            <div>
              <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
                {t("automations.detail.lastReport")}
              </p>
              <p className="mt-1 max-h-48 overflow-y-auto whitespace-pre-line break-words rounded-md bg-background p-2.5 text-xs leading-5 text-muted-foreground ring-1 ring-border dark:bg-input/30 dark:ring-white/10">
                {runtime.lastRunSummary}
              </p>
            </div>
          )}
        </div>
      )}

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("automations.delete.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("automations.delete.body", { name: automation.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => onDelete(automation)}
            >
              {t("automations.action.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </article>
  );
}

export type AutomationListProps = {
  rows: UserAutomation[];
  isLoading: boolean;
  errorMessage: string | null;
  /** The row with an update in flight, so only it shows a spinner. */
  busyId: number | null;
  /** The row just created, so it is briefly outlined. */
  highlightId: number | null;
  onRetry: () => void;
  onToggle: (automation: UserAutomation) => void;
  onDelete: (automation: UserAutomation) => void;
  /** Opens the manual editor for one row. */
  onEdit: (automation: UserAutomation) => void;
  /** Writes a row saved by an applied natural-language edit into the cache. */
  onApplied: (automation: UserAutomation) => void;
  /** Empty state's call to action: focus the composer above. */
  onCompose: () => void;
  /** Empty state's manual alternative: open the editor to create by hand. */
  onCreateManual: () => void;
};

/** The list body: loading skeleton, error, empty state, or the rows themselves. */
export default function AutomationList({
  rows,
  isLoading,
  errorMessage,
  busyId,
  highlightId,
  onRetry,
  onToggle,
  onDelete,
  onEdit,
  onApplied,
  onCompose,
  onCreateManual,
}: AutomationListProps) {
  const { t } = useTranslation();

  if (isLoading) {
    return (
      <div className="space-y-3" data-testid="automations-loading">
        {[0, 1].map(index => (
          <div key={index} className={cardClass}>
            <div className="flex items-center gap-3" aria-hidden="true">
              <div className="size-10 shrink-0 animate-pulse rounded-full bg-muted" />
              <div className="flex-1 space-y-2">
                <div className="h-3.5 w-40 animate-pulse rounded bg-muted" />
                <div className="h-3 w-64 animate-pulse rounded bg-muted" />
              </div>
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (errorMessage) {
    return (
      <div className="grid min-h-36 place-items-center rounded-2xl border border-dashed border-border bg-card px-6 text-center dark:border-white/10">
        <div>
          <AlertTriangle className="mx-auto size-5 text-primary" />
          <p className="mt-3 text-sm font-semibold">{errorMessage}</p>
          <Button variant="outline" className="mt-4 gap-2" onClick={onRetry}>
            <RefreshCw className="size-3.5" />
            {t("common.tryAgain")}
          </Button>
        </div>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div
        className="grid min-h-44 place-items-center rounded-2xl border border-dashed border-border bg-card px-6 text-center dark:border-white/10"
        data-testid="automations-empty"
      >
        <div>
          <span className="mx-auto grid size-10 place-items-center rounded-full bg-primary/10 text-primary ring-1 ring-primary/15">
            <Zap className="size-4" />
          </span>
          <p className="mt-3 text-sm font-semibold">
            {t("automations.empty.title")}
          </p>
          <p className="mx-auto mt-1 max-w-sm text-sm leading-6 text-muted-foreground">
            {t("automations.empty.body")}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <Button onClick={onCompose}>{t("automations.create")}</Button>
            <Button variant="outline" onClick={onCreateManual}>
              {t("automations.manual.create")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="automations-list">
      {rows.map(automation => (
        <AutomationCard
          key={automation.id}
          automation={automation}
          busy={busyId === automation.id}
          highlight={highlightId === automation.id}
          onToggle={onToggle}
          onDelete={onDelete}
          onEdit={onEdit}
          onApplied={onApplied}
        />
      ))}
    </div>
  );
}
