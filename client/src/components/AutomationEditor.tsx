/**
 * The manual automation editor: the same job the natural-language composer
 * creates, but with ordinary controls - a name, what Nova should do, how
 * often, at what local time, on which days, and in which timezone. It opens
 * for both creating a new automation and editing an existing one.
 *
 * Two schedule details are load-bearing:
 *  - The cron is rebuilt server-side from these structured fields, so the
 *    editor never has to trust its own arithmetic; what it sends is the
 *    form, and the server answers 400 for a form it cannot schedule.
 *  - A stored schedule that the presets cannot represent (a day-of-month
 *    rule, several hours) opens in direct-cron mode with the expression
 *    verbatim, so saving an unrelated field (a rename, a pause) can never
 *    silently rewrite part of the schedule the form cannot show.
 */
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useTranslation } from "@/contexts/LanguageContext";
import type { TranslationKey } from "@/i18n";
import {
  AutomationRequestError,
  createUserAutomationManual,
  listTimezones,
  localTimezone,
  updateUserAutomation,
  type UserAutomation,
} from "@/lib/userAutomations";
import {
  AUTOMATION_FREQUENCIES,
  buildScheduleCron,
  deriveScheduleForm,
  parseTimeOfDay,
  type AutomationFrequency,
} from "@shared/automationSchedule";
import { isValidCron, isValidTimezone } from "@shared/cronSchedule";

const FREQUENCY_LABEL_KEYS: Record<AutomationFrequency, TranslationKey> = {
  hourly: "settings.automations.frequency.hourly",
  daily: "settings.automations.frequency.daily",
  weekdays: "settings.automations.frequency.weekdays",
  weekly: "settings.automations.frequency.weekly",
  custom: "settings.automations.frequency.custom",
};

/** Monday-first weekday order for the day chips (0 = Sunday last). */
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

export type AutomationEditorFormProps = {
  /** The automation being edited, or null when creating a new one. */
  automation: UserAutomation | null;
  onSaved: (automation: UserAutomation) => void;
  onCancel: () => void;
};

export function AutomationEditorForm({
  automation,
  onSaved,
  onCancel,
}: AutomationEditorFormProps) {
  const { t, locale } = useTranslation();
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const initial = useMemo(
    () =>
      automation
        ? deriveScheduleForm({
            scheduleCron: automation.scheduleCron ?? "",
            scheduleTimezone: automation.scheduleTimezone,
            definition: automation.definition,
          })
        : null,
    [automation]
  );

  const [name, setName] = useState(automation?.name ?? "");
  const [instructions, setInstructions] = useState(
    automation?.instructions ?? ""
  );
  const [frequency, setFrequency] = useState<AutomationFrequency>(
    initial?.frequency ?? "daily"
  );
  const [time, setTime] = useState(initial?.time ?? "09:00");
  const [weekdays, setWeekdays] = useState<number[]>(
    initial?.weekdays?.length ? initial.weekdays : [1]
  );
  // A pre-timezone-aware row whose expression the presets cannot represent
  // keeps its stored UTC meaning: the raw cron is shown as UTC (never
  // paired with a local zone it does not fire in) until the user replaces
  // it with a preset schedule.
  const legacyRawUtc = Boolean(automation && initial?.legacy && initial?.advanced);
  const [timezone, setTimezone] = useState(
    legacyRawUtc
      ? "UTC"
      : automation?.scheduleTimezone &&
          isValidTimezone(automation.scheduleTimezone)
        ? automation.scheduleTimezone
        : localTimezone()
  );
  const [enabled, setEnabled] = useState(
    automation ? automation.enabled : true
  );
  const [cronDirect, setCronDirect] = useState(initial?.advanced ?? false);
  const [rawCron, setRawCron] = useState(
    initial?.customCron ?? automation?.scheduleCron ?? ""
  );
  const [rawCronDirty, setRawCronDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  const timezones = useMemo(
    () => listTimezones([timezone, localTimezone()]),
    [timezone]
  );
  const weekdayLabel = (day: number) =>
    new Intl.DateTimeFormat(locale, {
      weekday: "short",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(2023, 11, 31 + day, 12)));

  const builtCron = useMemo(() => {
    try {
      return buildScheduleCron({ frequency, time, weekdays });
    } catch {
      return null;
    }
  }, [frequency, time, weekdays]);

  // Whether the preset controls currently differ from how the row opened.
  // Entering direct-cron mode syncs the expression from the presets only
  // when they carry edits the stored expression doesn't know about;
  // otherwise a row that opened in direct mode keeps its expression
  // verbatim instead of being silently replaced by the fallback fields.
  const presetDirty = !initial
    ? true
    : frequency !== initial.frequency ||
      time !== initial.time ||
      [...weekdays].sort((a, b) => a - b).join(",") !==
        [...(initial.weekdays ?? [])].sort((a, b) => a - b).join(",");

  const toggleCronDirect = (next: boolean) => {
    setCronDirect(next);
    if (!next || rawCronDirty) return;
    if (!initial?.advanced || presetDirty) {
      if (builtCron) setRawCron(builtCron);
      else if (!rawCron.trim()) setRawCron("0 0 9 * * *");
    }
  };

  const toggleWeekday = (day: number) => {
    if (frequency === "weekly") {
      setWeekdays([day]);
      return;
    }
    setWeekdays(current =>
      current.includes(day)
        ? current.filter(value => value !== day)
        : [...current, day].sort((a, b) => a - b)
    );
  };

  /** One-line human reading of the form, shown under the timezone control. */
  const scheduleText = useMemo(() => {
    if (cronDirect)
      return `${rawCron.trim() || "…"} · ${legacyRawUtc ? "UTC" : timezone}`;
    const label = t(FREQUENCY_LABEL_KEYS[frequency]);
    if (frequency === "hourly")
      return `${label} · :${time.slice(3)} · ${timezone}`;
    const days =
      frequency === "weekly" || frequency === "custom"
        ? ` · ${weekdays.map(weekdayLabel).join(", ")}`
        : "";
    return `${label} · ${time}${days} · ${timezone}`;
  }, [cronDirect, rawCron, timezone, frequency, time, weekdays, locale, t]);

  const save = async () => {
    if (saving) return;
    const trimmedName = name.trim();
    const trimmedInstructions = instructions.trim();
    if (trimmedName.length < 1 || trimmedName.length > 120) {
      toast.error(t("automations.editor.error.name"));
      return;
    }
    if (trimmedInstructions.length < 3) {
      toast.error(t("settings.automations.error.tooShort"));
      return;
    }
    if (trimmedInstructions.length > 8000) {
      toast.error(t("settings.automations.error.tooLong"));
      return;
    }
    if (cronDirect) {
      if (!isValidCron(rawCron.trim())) {
        toast.error(t("automations.editor.error.cron"));
        return;
      }
    } else {
      if (!parseTimeOfDay(time)) {
        toast.error(t("automations.editor.error.time"));
        return;
      }
      if (
        (frequency === "weekly" || frequency === "custom") &&
        weekdays.length === 0
      ) {
        toast.error(t("automations.editor.error.weekday"));
        return;
      }
      if (frequency === "weekly" && weekdays.length !== 1) {
        toast.error(t("automations.editor.error.weekdayOne"));
        return;
      }
    }
    setSaving(true);
    try {
      const scheduleFields = cronDirect
        ? { customCron: rawCron.trim() }
        : { time, weekdays };
      const saved = automation
        ? await updateUserAutomation(automation.id, {
            name: trimmedName,
            instructions: trimmedInstructions,
            // A manual edit of the job text replaces the compiled prompt
            // with the user's own words: the runner reads both fields, and
            // leaving the old compiled prompt in place would quietly undo
            // the edit the user just made here.
            ...(trimmedInstructions !== automation.instructions
              ? { executionPrompt: trimmedInstructions }
              : {}),
            frequency,
            scheduleTimezone: timezone,
            enabled,
            expectedUpdatedAt: automation.updatedAt ?? undefined,
            ...scheduleFields,
          })
        : await createUserAutomationManual({
            name: trimmedName,
            instructions: trimmedInstructions,
            frequency,
            scheduleTimezone: timezone,
            enabled,
            ...scheduleFields,
          });
      toast.success(t("automations.toast.saved"));
      onSaved(saved);
    } catch (error) {
      toast.error(
        error instanceof AutomationRequestError
          ? error.message
          : t("automations.toast.updateFailed")
      );
    } finally {
      setSaving(false);
    }
  };

  const fieldId = (field: string) => `${field}-${uid}`;
  const showDays =
    !cronDirect && (frequency === "weekly" || frequency === "custom");

  return (
    <fieldset disabled={saving} className="space-y-4">
      {initial?.legacy && !initial.advanced && automation && (
        <p
          className="rounded-xl border border-amber-500/25 bg-amber-500/[0.07] p-3 text-xs leading-5 text-amber-800 dark:text-amber-200/90"
          data-testid="automation-editor-legacy-note"
        >
          {t("automations.editor.legacyNote", {
            timezone: automation.scheduleTimezone || "UTC",
          })}
        </p>
      )}
      {legacyRawUtc && (
        <p
          className="rounded-xl border border-amber-500/25 bg-amber-500/[0.07] p-3 text-xs leading-5 text-amber-800 dark:text-amber-200/90"
          data-testid="automation-editor-legacy-raw-note"
        >
          {t("automations.editor.legacyRawNote")}
        </p>
      )}
      {initial?.advanced && cronDirect && !legacyRawUtc && (
        <p
          className="rounded-xl border border-border bg-muted/40 p-3 text-xs leading-5 text-muted-foreground"
          data-testid="automation-editor-advanced-note"
        >
          {t("automations.editor.advancedNote")}
        </p>
      )}

      <div className="space-y-1.5">
        <Label htmlFor={fieldId("name")}>{t("automations.editor.name")}</Label>
        <Input
          id={fieldId("name")}
          value={name}
          onChange={event => setName(event.target.value)}
          maxLength={120}
          autoComplete="off"
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={fieldId("instructions")}>
          {t("automations.editor.instructions")}
        </Label>
        <Textarea
          id={fieldId("instructions")}
          value={instructions}
          onChange={event => setInstructions(event.target.value)}
          maxLength={8000}
          rows={4}
        />
        <p className="text-[11px] text-muted-foreground">
          {t("automations.editor.instructionsHint")}
        </p>
      </div>

      <div className="space-y-1.5">
        <span className="text-sm font-medium">
          {t("automations.editor.frequency")}
        </span>
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label={t("automations.editor.frequency")}
        >
          {AUTOMATION_FREQUENCIES.map(value => (
            <button
              key={value}
              type="button"
              aria-pressed={frequency === value && !cronDirect}
              onClick={() => {
                setFrequency(value);
                setCronDirect(false);
                // Weekly is exactly one day; normalize on entry so a
                // Mon–Fri selection carried over from Daily/Weekdays
                // doesn't leave the form unsaveable.
                if (value === "weekly" && weekdays.length !== 1) {
                  setWeekdays([weekdays[0] ?? 1]);
                }
              }}
              className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${
                frequency === value && !cronDirect
                  ? "bg-primary text-primary-foreground"
                  : "border border-border bg-muted/40 text-muted-foreground hover:text-foreground dark:border-white/10"
              }`}
            >
              {t(FREQUENCY_LABEL_KEYS[value])}
            </button>
          ))}
        </div>
      </div>

      {!cronDirect && (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={fieldId("time")}>
                {t("automations.editor.time")}
              </Label>
              <Input
                id={fieldId("time")}
                type="time"
                value={time}
                onChange={event => setTime(event.target.value)}
                step={60}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={fieldId("timezone")}>
                {t("automations.editor.timezone")}
              </Label>
              <select
                id={fieldId("timezone")}
                value={timezone}
                onChange={event => setTimezone(event.target.value)}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
              >
                {timezones.map(zone => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {showDays && (
            <div className="space-y-1.5">
              <span className="text-sm font-medium">
                {t("automations.editor.weekdays")}
              </span>
              <div
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-label={t("automations.editor.weekdays")}
              >
                {WEEKDAY_ORDER.map(day => (
                  <button
                    key={day}
                    type="button"
                    aria-pressed={weekdays.includes(day)}
                    onClick={() => toggleWeekday(day)}
                    className={`min-w-11 rounded-full px-2.5 py-1.5 text-xs font-medium transition ${
                      weekdays.includes(day)
                        ? "bg-primary/10 text-primary ring-1 ring-primary/30"
                        : "border border-border bg-muted/40 text-muted-foreground hover:text-foreground dark:border-white/10"
                    }`}
                  >
                    {weekdayLabel(day)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      <div className="flex items-center gap-2.5">
        <Switch
          id={fieldId("cron-direct")}
          checked={cronDirect}
          onCheckedChange={toggleCronDirect}
        />
        <Label htmlFor={fieldId("cron-direct")}>
          {t("automations.editor.editCronDirectly")}
        </Label>
      </div>

      {cronDirect && (
        <div className="space-y-1.5">
          <Label htmlFor={fieldId("cron")}>
            {t("automations.editor.advancedCron")}
          </Label>
          <Input
            id={fieldId("cron")}
            value={rawCron}
            onChange={event => {
              setRawCron(event.target.value);
              setRawCronDirty(true);
            }}
            className="font-mono text-xs"
            autoComplete="off"
            spellCheck={false}
          />
          <p className="text-[11px] text-muted-foreground">
            {t(
              legacyRawUtc
                ? "automations.editor.legacyRawCronHint"
                : "automations.editor.advancedCronHint"
            )}
          </p>
          <div className="space-y-1.5">
            <Label htmlFor={fieldId("timezone-direct")}>
              {t("automations.editor.timezone")}
            </Label>
            <select
              id={fieldId("timezone-direct")}
              value={timezone}
              disabled={legacyRawUtc}
              onChange={event => setTimezone(event.target.value)}
              className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
            >
              {timezones.map(zone => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      <div className="flex items-center gap-2.5">
        <Switch
          id={fieldId("enabled")}
          checked={enabled}
          onCheckedChange={setEnabled}
        />
        <Label htmlFor={fieldId("enabled")}>
          {t("automations.editor.enabled")}
        </Label>
      </div>

      <p
        className="text-xs text-muted-foreground"
        data-testid="automation-editor-preview"
      >
        {t("automations.editor.preview", { schedule: scheduleText })}
      </p>

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={saving}
        >
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          onClick={() => void save()}
          disabled={saving}
          className="gap-2"
        >
          {saving && <Loader2 className="size-4 animate-spin" />}
          {automation ? t("automations.editor.save") : t("automations.create")}
        </Button>
      </DialogFooter>
    </fieldset>
  );
}

export type AutomationEditorProps = {
  /** The automation being edited, or null when creating a new one. */
  automation: UserAutomation | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (automation: UserAutomation) => void;
};

export default function AutomationEditor({
  automation,
  open,
  onOpenChange,
  onSaved,
}: AutomationEditorProps) {
  const { t } = useTranslation();
  // The form's identity for the draft currently on screen. A save that
  // resolves after the user closed the dialog and opened another draft
  // must still update the list, but must not close the new draft: only
  // the session that started the save may close itself.
  const activeSessionRef = useRef<string | null>(null);
  useEffect(() => {
    activeSessionRef.current = open ? String(automation?.id ?? "new") : null;
  }, [open, automation?.id]);
  const session = automation?.id ?? "new";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {automation
              ? t("automations.editor.editTitle")
              : t("automations.editor.createTitle")}
          </DialogTitle>
          <DialogDescription>{t("automations.body")}</DialogDescription>
        </DialogHeader>
        {open && (
          <AutomationEditorForm
            key={session}
            automation={automation}
            onSaved={saved => {
              onSaved(saved);
              if (activeSessionRef.current === String(session)) {
                onOpenChange(false);
              }
            }}
            onCancel={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
