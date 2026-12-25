/**
 * "Describe a change": a natural-language edit to one existing automation.
 *
 * The flow is deliberately two-step. Submitting a sentence asks the planner
 * for a revised plan (nothing is written); the panel then previews exactly
 * which fields would change - name, schedule, job text, run instructions -
 * and only the user's explicit "Apply change" sends the PATCH. A plan that
 * needs a clarifying answer, or that Nova marked as needing approval, stops
 * at the preview step with the reason shown.
 */
import React, { useState } from "react";
import { AlertTriangle, Check, Loader2, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useTranslation } from "@/contexts/LanguageContext";
import type { TranslationKey } from "@/i18n";
import {
  AutomationRequestError,
  planUserAutomationEdit,
  updateUserAutomation,
  type AutomationEditPlanResult,
  type UserAutomation,
} from "@/lib/userAutomations";
import { deriveScheduleForm } from "@shared/automationSchedule";

const EXAMPLES: ReadonlyArray<{
  labelKey: TranslationKey;
  promptKey: TranslationKey;
}> = [
  {
    labelKey: "automations.aiEdit.example.move",
    promptKey: "automations.aiEdit.example.movePrompt",
  },
  {
    labelKey: "automations.aiEdit.example.weekly",
    promptKey: "automations.aiEdit.example.weeklyPrompt",
  },
  {
    labelKey: "automations.aiEdit.example.shorter",
    promptKey: "automations.aiEdit.example.shorterPrompt",
  },
];

const MAX_PROMPT_LENGTH = 8000;
const PREVIEW_SNIPPET_CHARS = 240;

function snippet(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > PREVIEW_SNIPPET_CHARS
    ? `${trimmed.slice(0, PREVIEW_SNIPPET_CHARS)}…`
    : trimmed;
}

/**
 * One before/after line of the preview. Long texts render a clamped
 * snippet plus a "show full text" toggle, so a change buried past the
 * first 240 characters is still reviewable before Apply sends the full
 * value.
 */
type DiffRow = {
  labelKey: TranslationKey;
  before: string;
  after: string;
  expandable?: boolean;
};

function formatParams(args: Record<string, unknown> | null | undefined): string {
  try {
    return JSON.stringify(args ?? {}, null, 2);
  } catch {
    return String(args ?? "");
  }
}

export type AutomationAiEditProps = {
  automation: UserAutomation;
  /** Called with the saved row once the change is applied. */
  onApplied: (automation: UserAutomation) => void;
  /** Closes the panel (discard, or after a successful apply). */
  onClose: () => void;
};

export default function AutomationAiEdit({
  automation,
  onApplied,
  onClose,
}: AutomationAiEditProps) {
  const { t, locale } = useTranslation();
  const [prompt, setPrompt] = useState("");
  const [planning, setPlanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [clarification, setClarification] = useState("");
  const [blocked, setBlocked] = useState(false);
  const [result, setResult] = useState<AutomationEditPlanResult | null>(null);
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(
    new Set()
  );
  /**
   * Snapshot of the row the plan was requested from. The server plans
   * against the stored row and reports its `updatedAt`; if the displayed
   * row has moved since (a background refresh, another tab), the preview
   * must still compare against the version the plan was made from, and
   * Apply stays guarded by that version, so the diff never understates
   * what the save will change.
   */
  const [planBase, setPlanBase] = useState<UserAutomation | null>(null);
  const base = planBase ?? automation;
  const baseStale = Boolean(
    result?.currentUpdatedAt && base.updatedAt !== result.currentUpdatedAt
  );

  const plan = result?.plan;
  const busy = planning || applying;

  const submit = async () => {
    if (busy) return;
    const value = prompt.trim();
    if (value.length < 3) {
      toast.error(t("settings.automations.error.tooShort"));
      return;
    }
    if (value.length > MAX_PROMPT_LENGTH) {
      toast.error(t("settings.automations.error.tooLong"));
      return;
    }
    setClarification("");
    setBlocked(false);
    setResult(null);
    setPlanBase(automation);
    setExpandedRows(new Set());
    setPlanning(true);
    try {
      const next = await planUserAutomationEdit(
        automation.id,
        value,
        Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
      );
      if (!next.edited || !next.plan) {
        if (next.blocked) {
          setBlocked(true);
          setClarification(
            next.clarification || t("automations.aiEdit.blocked")
          );
        } else {
          setClarification(
            next.clarification ||
              next.plan?.clarificationQuestion ||
              t("settings.automations.clarification.fallback")
          );
        }
        return;
      }
      setResult(next);
    } catch (error) {
      toast.error(
        error instanceof AutomationRequestError
          ? error.message
          : t("automations.toast.updateFailed")
      );
    } finally {
      setPlanning(false);
    }
  };

  /** What the row the plan was made from fires at, in its own timezone reading. */
  const currentScheduleText = () => {
    const form = deriveScheduleForm({
      scheduleCron: base.scheduleCron ?? "",
      scheduleTimezone: base.scheduleTimezone,
      definition: base.definition,
    });
    const freqKey = {
      hourly: "settings.automations.frequency.hourly",
      daily: "settings.automations.frequency.daily",
      weekdays: "settings.automations.frequency.weekdays",
      weekly: "settings.automations.frequency.weekly",
      custom: "settings.automations.frequency.custom",
    }[form.frequency] as TranslationKey;
    const days =
      form.frequency === "weekly" || form.frequency === "custom"
        ? ` · ${form.weekdays
            .map(day =>
              new Intl.DateTimeFormat(locale, {
                weekday: "short",
                timeZone: "UTC",
              }).format(new Date(Date.UTC(2023, 11, 31 + day, 12)))
            )
            .join(", ")}`
        : "";
    const when = form.advanced
      ? (form.customCron ?? base.scheduleCron ?? "")
      : form.frequency === "hourly"
        ? `:${form.time.slice(3)}`
        : ` ${form.time}`;
    return `${t(freqKey)}${when}${days} · ${base.scheduleTimezone || "UTC"}`;
  };

  const diffRows = (): DiffRow[] => {
    if (!plan) return [];
    const rows: DiffRow[] = [];
    if (plan.name && plan.name !== base.name) {
      rows.push({
        labelKey: "automations.aiEdit.changed.name",
        before: base.name,
        after: plan.name,
      });
    }
    const scheduleChanged =
      plan.scheduleCron !== base.scheduleCron ||
      plan.scheduleTimezone !== base.scheduleTimezone ||
      plan.frequency !== base.frequency;
    if (scheduleChanged) {
      rows.push({
        labelKey: "automations.aiEdit.changed.schedule",
        before: currentScheduleText(),
        after:
          `${plan.scheduleHuman || plan.scheduleCron || ""} · ${plan.scheduleTimezone || ""}`.trim(),
      });
    }
    if (plan.instructions && plan.instructions !== base.instructions) {
      rows.push({
        labelKey: "automations.aiEdit.changed.instructions",
        before: base.instructions,
        after: plan.instructions,
        expandable: true,
      });
    }
    // Show the job text and the run parameters separately: an args-only
    // revision otherwise renders as an unchanged prompt, hiding exactly
    // what Apply will save.
    if (
      plan.executionPrompt &&
      plan.executionPrompt !== (base.executionPrompt ?? "")
    ) {
      rows.push({
        labelKey: "automations.aiEdit.changed.prompt",
        before: base.executionPrompt ?? "",
        after: plan.executionPrompt,
        expandable: true,
      });
    }
    if (JSON.stringify(plan.args ?? {}) !== JSON.stringify(base.args ?? {})) {
      rows.push({
        labelKey: "automations.aiEdit.changed.params",
        before: formatParams(base.args),
        after: formatParams(plan.args),
        expandable: true,
      });
    }
    // The planner's definition carries the run's constraints and steps -
    // recipients, paths, safety notes the runner follows - so a change
    // there must be visible before Apply saves it. The server-owned keys
    // (runtime bookkeeping, the schedule-semantics stamp) are excluded:
    // they are not the planner's to change and the server overlays them.
    const planVisible = (definition: unknown) => {
      if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
        return {};
      }
      const { runtime: _runtime, scheduleSemantics: _semantics, ...rest } =
        definition as Record<string, unknown>;
      return rest;
    };
    const definitionBefore = planVisible(base.definition);
    const definitionAfter = planVisible(plan.definition);
    if (JSON.stringify(definitionBefore) !== JSON.stringify(definitionAfter)) {
      rows.push({
        labelKey: "automations.aiEdit.changed.definition",
        before: formatParams(definitionBefore),
        after: formatParams(definitionAfter),
        expandable: true,
      });
    }
    return rows;
  };

  const apply = async () => {
    if (!plan || applying || baseStale) return;
    setApplying(true);
    try {
      const updated = await updateUserAutomation(automation.id, {
        name: plan.name || base.name,
        instructions: plan.instructions?.trim()
          ? plan.instructions
          : base.instructions,
        frequency: plan.frequency,
        scheduleCron: plan.scheduleCron,
        scheduleTimezone: plan.scheduleTimezone,
        executionPrompt: plan.executionPrompt,
        args: plan.args ?? base.args ?? {},
        definition: plan.definition ?? {},
        expectedUpdatedAt:
          result?.currentUpdatedAt ?? base.updatedAt ?? undefined,
      });
      toast.success(t("automations.toast.saved"));
      onApplied(updated);
      onClose();
    } catch (error) {
      toast.error(
        error instanceof AutomationRequestError
          ? error.message
          : t("automations.toast.updateFailed")
      );
    } finally {
      setApplying(false);
    }
  };

  const rows = diffRows();

  return (
    <div
      className="mt-3 rounded-xl border border-primary/20 bg-primary/[0.04] p-3.5"
      data-testid={`automation-ai-edit-${automation.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-bold">{t("automations.aiEdit.title")}</p>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.cancel")}
          className="text-muted-foreground transition hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>
      <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
        {t("automations.aiEdit.hint")}
      </p>

      <Textarea
        value={prompt}
        onChange={event => setPrompt(event.target.value)}
        onKeyDown={event => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void submit();
          }
        }}
        disabled={busy}
        aria-label={t("automations.aiEdit.title")}
        placeholder={t("automations.aiEdit.placeholder")}
        maxLength={MAX_PROMPT_LENGTH}
        rows={3}
        className="mt-3 text-sm leading-6"
      />

      {prompt.trim().length === 0 && !plan && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {EXAMPLES.map(example => (
            <button
              key={example.labelKey}
              type="button"
              onClick={() => setPrompt(t(example.promptKey))}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition hover:border-primary/30 hover:bg-primary/5 hover:text-primary dark:border-white/10"
            >
              <Sparkles className="size-3" />
              {t(example.labelKey)}
            </button>
          ))}
        </div>
      )}

      <div className="mt-3 flex justify-end">
        <Button
          size="sm"
          className="gap-2"
          disabled={busy || prompt.trim().length < 3}
          onClick={() => void submit()}
        >
          {planning ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Sparkles className="size-3.5" />
          )}
          {planning
            ? t("automations.planning")
            : t("automations.aiEdit.submit")}
        </Button>
      </div>

      {(clarification || blocked) && (
        <div
          className={`mt-3 rounded-lg border p-3 text-xs leading-5 ${
            blocked
              ? "border-red-500/25 bg-red-500/[0.06] text-red-800 dark:text-red-200/90"
              : "border-amber-500/25 bg-amber-500/[0.07] text-amber-800 dark:text-amber-200/90"
          }`}
          data-testid="automation-ai-edit-clarification"
          role="status"
        >
          <p className="flex items-start gap-1.5">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {blocked ? t("automations.aiEdit.blocked") : clarification}
            </span>
          </p>
          {blocked && clarification !== t("automations.aiEdit.blocked") && (
            <p className="mt-1 ps-5">{clarification}</p>
          )}
        </div>
      )}

      {plan && (
        <div
          className="mt-3 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] p-3"
          data-testid="automation-ai-edit-preview"
          role="status"
        >
          <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300">
            {t("automations.aiEdit.previewTitle")}
          </p>
          {baseStale && (
            <p className="mt-2 text-xs leading-5 text-amber-800 dark:text-amber-200">
              {t("automations.aiEdit.stale")}
            </p>
          )}
          {rows.length === 0 ? (
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
              {t("automations.aiEdit.unchangedTask")}
            </p>
          ) : (
            <dl className="mt-2 space-y-2.5">
              {rows.map(row => {
                const expanded = expandedRows.has(row.labelKey);
                const truncated =
                  row.before.length > PREVIEW_SNIPPET_CHARS ||
                  row.after.length > PREVIEW_SNIPPET_CHARS;
                return (
                  <div key={row.labelKey}>
                    <dt className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
                      {t(row.labelKey)}
                    </dt>
                    <dd className="mt-0.5 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground line-through decoration-muted-foreground/40">
                      {expanded && row.expandable
                        ? row.before
                        : snippet(row.before)}
                    </dd>
                    <dd className="whitespace-pre-wrap break-words text-xs leading-5 text-foreground">
                      {expanded && row.expandable
                        ? row.after
                        : snippet(row.after)}
                    </dd>
                    {(row.expandable || truncated) && (
                      <button
                        type="button"
                        className="mt-0.5 text-[11px] font-medium text-primary hover:underline"
                        onClick={() =>
                          setExpandedRows(prev => {
                            const next = new Set(prev);
                            if (next.has(row.labelKey)) {
                              next.delete(row.labelKey);
                            } else {
                              next.add(row.labelKey);
                            }
                            return next;
                          })
                        }
                      >
                        {expanded
                          ? t("automations.aiEdit.showLess")
                          : t("automations.aiEdit.showFull")}
                      </button>
                    )}
                  </div>
                );
              })}
            </dl>
          )}
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setResult(null);
                setPrompt("");
              }}
            >
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              className="gap-1.5"
              disabled={busy || baseStale}
              onClick={() => void apply()}
            >
              {applying ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Check className="size-3.5" />
              )}
              {t("automations.aiEdit.apply")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
