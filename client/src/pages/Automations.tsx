/**
 * The Automations destination: describe a recurring job in plain language and
 * manage the ones already scheduled.
 *
 * The page owns three things - the query for the workspace's automations, the
 * two mutations a row can trigger (pause/resume, delete), and the header counts
 * - while the composer and the list stay presentational.
 */
import React, { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Pause, Plus, Zap } from "lucide-react";
import { toast } from "sonner";
import DashboardLayout from "@/components/DashboardLayout";
import AutomationComposer, {
  AUTOMATION_PROMPT_ID,
} from "@/components/AutomationComposer";
import AutomationList from "@/components/AutomationList";
import AutomationEditor from "@/components/AutomationEditor";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/contexts/LanguageContext";
import {
  AutomationRequestError,
  deleteUserAutomation,
  fetchUserAutomations,
  orderAutomations,
  setUserAutomationEnabled,
  summarizeAutomations,
  type UserAutomation,
} from "@/lib/userAutomations";

/** One cache entry, shared by the composer's refreshes and the row mutations. */
const AUTOMATIONS_QUERY_KEY = ["user-automations"] as const;

export default function Automations() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const automations = useQuery({
    queryKey: AUTOMATIONS_QUERY_KEY,
    queryFn: fetchUserAutomations,
    retry: false,
  });
  /** The row just created, outlined until the eye has found it. */
  const [highlightId, setHighlightId] = useState<number | null>(null);
  /**
   * The manual editor's target: null automation means "create new", a row
   * means "edit this one", and no target means the dialog is closed.
   */
  const [editorTarget, setEditorTarget] = useState<{
    automation: UserAutomation | null;
  } | null>(null);

  const rows = orderAutomations(automations.data ?? []);
  const summary = summarizeAutomations(automations.data ?? []);

  const refresh = useCallback(
    () =>
      void queryClient.invalidateQueries({ queryKey: AUTOMATIONS_QUERY_KEY }),
    [queryClient]
  );

  /** Writes one updated row straight into the cache, then reconciles. */
  const writeRow = useCallback(
    (updated: UserAutomation) => {
      queryClient.setQueryData<UserAutomation[]>(
        AUTOMATIONS_QUERY_KEY,
        current =>
          (current ?? []).map(row =>
            row.id === updated.id ? { ...row, ...updated } : row
          )
      );
      refresh();
    },
    [queryClient, refresh]
  );

  const toggle = useMutation({
    mutationFn: (input: { id: number; enabled: boolean }) =>
      setUserAutomationEnabled(input.id, input.enabled),
    onSuccess: updated => {
      writeRow(updated);
      toast.success(
        updated.enabled
          ? t("automations.toast.resumed")
          : t("automations.toast.paused")
      );
    },
    onError: error =>
      toast.error(
        error instanceof AutomationRequestError
          ? error.message
          : t("automations.toast.updateFailed")
      ),
  });

  const remove = useMutation({
    mutationFn: (id: number) => deleteUserAutomation(id),
    onSuccess: (_result, id) => {
      queryClient.setQueryData<UserAutomation[]>(
        AUTOMATIONS_QUERY_KEY,
        current => (current ?? []).filter(row => row.id !== id)
      );
      toast.success(t("automations.toast.deleted"));
      refresh();
    },
    onError: error =>
      toast.error(
        error instanceof AutomationRequestError
          ? error.message
          : t("automations.toast.deleteFailed")
      ),
  });

  // A highlight is a nudge, not a badge: it fades on its own so the row does
  // not look permanently selected.
  useEffect(() => {
    if (highlightId === null) return;
    const timer = window.setTimeout(() => setHighlightId(null), 4000);
    return () => window.clearTimeout(timer);
  }, [highlightId]);

  /** The empty state's call to action: put the cursor in the composer. */
  const focusComposer = useCallback(() => {
    const field = document.getElementById(AUTOMATION_PROMPT_ID);
    field?.scrollIntoView({ behavior: "smooth", block: "center" });
    field?.focus({ preventScroll: true });
  }, []);

  const busyId = toggle.isPending
    ? (toggle.variables?.id ?? null)
    : remove.isPending
      ? (remove.variables ?? null)
      : null;

  return (
    <DashboardLayout>
      <section className="relative mx-auto max-w-4xl px-4 py-6 md:px-6">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-primary/[0.045] to-transparent dark:from-primary/[0.07]" />

        <header className="rise-in relative">
          <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-primary">
            {t("nav.automations.desc")}
          </p>
          <h1 className="mt-2 text-3xl font-extrabold tracking-tight">
            {t("nav.automations")}
          </h1>
          <p className="mt-2 max-w-xl text-sm leading-6 text-muted-foreground">
            {t("automations.body")}
          </p>
        </header>

        <AutomationComposer
          className="rise-in-delay-1 relative mt-8"
          onCreated={created => {
            queryClient.setQueryData<UserAutomation[]>(
              AUTOMATIONS_QUERY_KEY,
              current => [
                ...(current ?? []).filter(row => row.id !== created.id),
                created,
              ]
            );
            setHighlightId(created.id);
            refresh();
          }}
        />

        <section className="rise-in-delay-2 relative mt-10">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="flex items-center gap-2 text-sm font-bold">
              <Zap className="size-4 text-primary" />
              {t("settings.automations.list.title")}
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                onClick={() => setEditorTarget({ automation: null })}
              >
                <Plus className="size-3.5" />
                {t("automations.manual.create")}
              </Button>
              {summary.total > 0 && (
                <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
                    <span className="size-1.5 rounded-full bg-emerald-500" />
                    {t("automations.summary.scheduled", {
                      count: summary.scheduled,
                    })}
                  </span>
                  {summary.paused > 0 && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-muted-foreground">
                      <Pause className="size-3" />
                      {t("automations.summary.paused", {
                        count: summary.paused,
                      })}
                    </span>
                  )}
                  {summary.failing > 0 && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-1 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">
                      <AlertTriangle className="size-3" />
                      {t("automations.summary.failing", {
                        count: summary.failing,
                      })}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="mt-3">
            <AutomationList
              rows={rows}
              isLoading={automations.isLoading}
              errorMessage={
                automations.isError && !automations.data
                  ? automations.error instanceof AutomationRequestError
                    ? automations.error.message
                    : t("settings.automations.list.loadError")
                  : null
              }
              busyId={busyId}
              highlightId={highlightId}
              onRetry={() => void automations.refetch()}
              onToggle={automation =>
                toggle.mutate({
                  id: automation.id,
                  enabled: !automation.enabled,
                })
              }
              onDelete={automation => remove.mutate(automation.id)}
              onEdit={automation => setEditorTarget({ automation })}
              onApplied={writeRow}
              onCompose={focusComposer}
              onCreateManual={() => setEditorTarget({ automation: null })}
            />
          </div>
        </section>

        <AutomationEditor
          automation={editorTarget?.automation ?? null}
          open={editorTarget !== null}
          onOpenChange={open => {
            if (!open) setEditorTarget(null);
          }}
          onSaved={saved => {
            queryClient.setQueryData<UserAutomation[]>(
              AUTOMATIONS_QUERY_KEY,
              current => {
                const rowsNow = current ?? [];
                return rowsNow.some(row => row.id === saved.id)
                  ? rowsNow.map(row =>
                      row.id === saved.id ? { ...row, ...saved } : row
                    )
                  : [...rowsNow, saved];
              }
            );
            setHighlightId(saved.id);
            refresh();
          }}
        />
      </section>
    </DashboardLayout>
  );
}
