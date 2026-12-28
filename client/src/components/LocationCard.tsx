/**
 * Location sharing (Settings > General): the explicit opt-in behind the
 * location line in Nova's system prompt. Nothing is detected or saved until
 * the user acts here - "Use my current location" asks the browser, fills the
 * field with a coarse place label for them to confirm, and only Save stores
 * it. "Stop sharing" clears the server value and this device's copy.
 */
import React, { useEffect, useState } from "react";
import { Loader2, MapPin } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/_core/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useTranslation } from "@/contexts/LanguageContext";
import {
  detectLocationLabel,
  reconcileSharedLocationLabel,
  setSharedLocationLabel,
} from "@/lib/locationLabel";
import { trpc } from "@/lib/trpc";

export default function LocationCard() {
  const utils = trpc.useUtils();
  const { t } = useTranslation();
  const { user } = useAuth();
  const settings = trpc.workspace.modelSettings.useQuery(undefined, {
    retry: false,
  });
  const [label, setLabel] = useState("");
  const [detecting, setDetecting] = useState(false);

  useEffect(() => {
    if (!settings.data) return;
    setLabel(settings.data.locationLabel ?? "");
    // The server value is the consent record: align this device's cache
    // with it so a revocation made elsewhere stops this device sending.
    reconcileSharedLocationLabel(settings.data.locationLabel ?? null, user?.id);
  }, [settings.data, user?.id]);

  const save = trpc.workspace.updateSettings.useMutation({
    onSuccess: async (_data, variables) => {
      setSharedLocationLabel(variables.locationLabel ?? null, user?.id);
      await utils.workspace.modelSettings.invalidate();
      toast.success(
        variables.locationLabel
          ? t("settings.location.saved")
          : t("settings.location.cleared")
      );
    },
    onError: error => toast.error(error.message),
  });

  const detect = async () => {
    setDetecting(true);
    try {
      const detected = await detectLocationLabel();
      if (detected) setLabel(detected);
      else toast.error(t("settings.location.detectFailed"));
    } finally {
      setDetecting(false);
    }
  };

  const trimmed = label.trim();

  return (
    <section className="rise-in rounded-2xl border bg-card p-5 text-card-foreground shadow-[0_4px_14px_rgba(10,10,10,0.05)] sm:p-7">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-[.14em] text-muted-foreground">
            {t("settings.location.eyebrow")}
          </p>
          <h2 className="mt-1 text-xl font-bold tracking-tight">
            {t("settings.location.title")}
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
            {t("settings.location.body")}
          </p>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
            {t("settings.location.timezoneNote")}
          </p>
        </div>
        <div className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary ring-1 ring-primary/15">
          <MapPin size={24} />
        </div>
      </div>

      <div className="mt-6 space-y-2">
        <Label htmlFor="location-label">{t("settings.location.label")}</Label>
        <Input
          id="location-label"
          value={label}
          onChange={event => setLabel(event.target.value)}
          placeholder={t("settings.location.placeholder")}
          maxLength={120}
        />
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          onClick={() => void detect()}
          disabled={detecting || save.isPending}
        >
          {detecting ? (
            <Loader2 size={15} className="animate-spin" />
          ) : (
            <MapPin size={15} />
          )}
          {detecting
            ? t("settings.location.detecting")
            : t("settings.location.detect")}
        </Button>
        <Button
          onClick={() => save.mutate({ locationLabel: trimmed || null })}
          disabled={save.isPending}
        >
          {save.isPending && <Loader2 size={15} className="animate-spin" />}
          {t("settings.location.save")}
        </Button>
        {trimmed ? (
          <Button
            variant="ghost"
            onClick={() => {
              setLabel("");
              save.mutate({ locationLabel: null });
            }}
            disabled={save.isPending}
          >
            {t("settings.location.clear")}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
