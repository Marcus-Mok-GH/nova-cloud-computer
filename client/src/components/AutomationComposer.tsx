/**
 * The automation composer: one box where a plain-language recurring job becomes
 * a scheduled automation. Everything the planner needs is here - an example to
 * start from, a length budget, the one question Nova may ask back, and the
 * confirmation once the schedule is live.
 */
import React, { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Sparkles, Wand2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useTranslation } from "@/contexts/LanguageContext";
import type { TranslationKey } from "@/i18n";
import {
  AutomationRequestError,
  planUserAutomation,
  type UserAutomation,
} from "@/lib/userAutomations";

/** Ready-made requests, so the empty composer still shows what it is for. */
const EXAMPLES: ReadonlyArray<{
  labelKey: TranslationKey;
  promptKey: TranslationKey;
}> = [
  {
    labelKey: "automations.example.weekly",
    promptKey: "automations.example.weeklyPrompt",
  },
  {
    labelKey: "automations.example.brief",
    promptKey: "automations.example.briefPrompt",
  },
  {
    labelKey: "automations.example.tidy",
    promptKey: "automations.example.tidyPrompt",
  },
];

const MAX_PROMPT_LENGTH = 8000;
/**
 * The composer's textarea. Exported because the page focuses the same field
 * from its empty state, and two hard-coded ids would drift apart.
 */
export const AUTOMATION_PROMPT_ID = "automation-prompt";

export type AutomationComposerProps = {
  /** Called once a schedule exists, so the list and its counts refresh. */
  onCreated?: (automation: UserAutomation) => void;
  className?: string;
};

export default function AutomationComposer({
  onCreated,
  className,
}: AutomationComposerProps) {
  const { t } = useTranslation();
  const [prompt, setPrompt] = useState("");
  const [clarification, setClarification] = useState("");
  const [createdSummary, setCreatedSummary] = useState("");
  const planner = useMutation({ mutationFn: planUserAutomation });
  const running = planner.isPending;
  const tooShort = prompt.trim().length < 3;

  const useExample = (promptKey: TranslationKey) => {
    setPrompt(t(promptKey));
    setClarification("");
    setCreatedSummary("");
    document.getElementById(AUTOMATION_PROMPT_ID)?.focus();
  };

  const submit = async () => {
    // Ctrl/Cmd+Enter can fire again before the pending render disables the
    // button, and a second request would schedule the same job twice.
    if (planner.isPending) return;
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
    setCreatedSummary("");
    try {
      const result = await planner.mutateAsync({
        prompt: value,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      });
      if (!result.created || !result.automation) {
        // Not a failure: the planner needs one detail before it will schedule
        // anything, and asking is cheaper than guessing.
        const question =
          result.clarification ||
          result.plan?.clarificationQuestion ||
          t("settings.automations.clarification.fallback");
        setClarification(question);
        toast.info(question);
        return;
      }
      const automation = result.automation;
      setCreatedSummary(
        `${automation.name || t("settings.automations.nameFallback")} · ${
          result.plan?.scheduleHuman ||
          t("settings.automations.scheduleFallback")
        }`
      );
      setPrompt("");
      toast.success(t("settings.automations.created.toast"));
      onCreated?.(automation);
    } catch (error) {
      // The planner's refusals are written for the user ("Nova generated an
      // invalid schedule…"); a network failure is not, so it gets the generic
      // translated line instead of "Failed to fetch".
      toast.error(
        error instanceof AutomationRequestError
          ? error.message
          : t("settings.automations.error.create")
      );
    }
  };

  return (
    <section
      className={`rounded-2xl border border-border bg-card p-4 text-card-foreground shadow-[0_4px_14px_rgba(10,10,10,0.04)] dark:border-white/10 dark:bg-card sm:p-6 ${className ?? ""}`}
      data-testid="automation-composer"
    >
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/15">
          <Wand2 className="size-4" />
        </span>
        <div className="min-w-0">
          <h2 className="text-sm font-bold">
            {t("settings.automations.what.title")}
          </h2>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t("settings.automations.hint")}
          </p>
        </div>
      </div>

      <Textarea
        id={AUTOMATION_PROMPT_ID}
        value={prompt}
        onChange={event => setPrompt(event.target.value)}
        onKeyDown={event => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void submit();
          }
        }}
        disabled={running}
        aria-label={t("settings.automations.what.title")}
        placeholder={t("settings.automations.placeholder")}
        maxLength={MAX_PROMPT_LENGTH}
        className="mt-4 min-h-32 resize-y text-sm leading-6"
      />

      {prompt.trim().length === 0 && (
        <div
          className="mt-3 flex flex-wrap items-center gap-2"
          data-testid="automation-examples"
        >
          {EXAMPLES.map(example => (
            <button
              key={example.labelKey}
              type="button"
              onClick={() => useExample(example.promptKey)}
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-3 py-1 text-[11px] font-medium text-muted-foreground transition hover:border-primary/30 hover:bg-primary/5 hover:text-primary dark:border-white/10"
            >
              <Sparkles className="size-3" />
              {t(example.labelKey)}
            </button>
          ))}
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-[11px] tabular-nums text-muted-foreground">
          {prompt.length > 0
            ? `${prompt.length.toLocaleString()} / ${MAX_PROMPT_LENGTH.toLocaleString()}`
            : ""}
        </p>
        <Button
          onClick={() => void submit()}
          disabled={running || tooShort}
          className="gap-2"
        >
          {running ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Sparkles className="size-4" />
          )}
          {running ? t("automations.planning") : t("automations.create")}
        </Button>
      </div>

      {clarification && (
        <div
          className="mt-4 rounded-xl border border-amber-500/25 bg-amber-500/[0.07] p-3.5"
          data-testid="automation-clarification"
          role="status"
        >
          <p className="text-xs font-bold text-amber-800 dark:text-amber-300">
            {t("settings.automations.clarification.title")}
          </p>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">
            {clarification}
          </p>
        </div>
      )}

      {createdSummary && (
        <div
          className="mt-4 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] p-3.5"
          data-testid="automation-created"
          role="status"
        >
          <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300">
            {t("settings.automations.created.title")}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">{createdSummary}</p>
        </div>
      )}
    </section>
  );
}
