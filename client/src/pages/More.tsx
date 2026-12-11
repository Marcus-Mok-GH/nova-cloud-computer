import { Gift, LinkIcon, Sparkles, Users, Check, Copy } from "lucide-react";
import { useLocation } from "wouter";
import DashboardLayout from "@/components/DashboardLayout";
import { useTranslation } from "@/contexts/LanguageContext";
import { navItems } from "@/lib/nav";
import { trpc } from "@/lib/trpc";
import { useState } from "react";

/** The referral page: the account's link, its referral slots, and the
 * one-time bonus pool it has earned. */
function ReferralPanel() {
  const { t, locale } = useTranslation();
  const [copied, setCopied] = useState(false);
  const referral = trpc.referral.summary.useQuery(undefined, { retry: false });
  const data = referral.data;

  async function copyLink() {
    if (!data?.link) return;
    try {
      await navigator.clipboard.writeText(data.link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (insecure context): the link is still shown,
      // so the user can select and copy it by hand.
    }
  }

  return (
    <section className="mb-8 rounded-2xl border border-primary/25 bg-card p-5 shadow-[0_4px_14px_rgba(10,10,10,0.05)] sm:p-6">
      <div className="flex items-start gap-3">
        <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-primary/10 text-primary">
          <Gift className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-extrabold tracking-tight text-card-foreground">
            {t("referral.title")}
          </h2>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{t("referral.subtitle")}</p>
        </div>
      </div>

      {referral.isError && !data ? (
        <p className="mt-4 text-xs text-muted-foreground">{t("referral.error")}</p>
      ) : data ? (
        <div className="mt-5 space-y-4">
          <div className="rounded-xl border border-border bg-background p-3.5">
            <p className="text-[10px] font-bold uppercase tracking-[.14em] text-muted-foreground">
              {t("referral.link")}
            </p>
            <div className="mt-2 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-card-foreground">
                {data.link}
              </span>
              <button
                type="button"
                onClick={copyLink}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-semibold text-card-foreground transition hover:border-primary/40 hover:text-primary"
              >
                {copied ? <Check className="size-3.5 text-primary" /> : <Copy className="size-3.5" />}
                {copied ? t("referral.copied") : t("referral.copy")}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">
              <Users className="size-3.5" />
              {t("referral.slots", { used: data.slotsUsed, total: data.slotsTotal })}
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">
              <LinkIcon className="size-3.5" />
              {t("referral.units", { units: (data.bonus.remainingUnits ?? 0).toLocaleString(locale) })}
            </span>
          </div>

          {data.wasReferred ? (
            <p className="rounded-xl border border-primary/25 bg-primary/10 p-3 text-xs leading-5 text-card-foreground">
              {t("referral.wasReferred")}
            </p>
          ) : null}

          {data.bonus.remainingUnits > 0 ? (
            <div>
              <p className="text-[10px] font-bold uppercase tracking-[.14em] text-muted-foreground">
                {t("referral.pool")}
              </p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {t("referral.poolBody", {
                  units: (data.bonus.remainingUnits ?? 0).toLocaleString(locale),
                })}
              </p>
            </div>
          ) : null}

          <div>
            <p className="text-[10px] font-bold uppercase tracking-[.14em] text-muted-foreground">
              {t("referral.referredTitle")}
            </p>
            {data.referred.length === 0 ? (
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {t("referral.referredEmpty")}
              </p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {data.referred.map((row, index) => (
                  <li
                    key={row.refereeId ?? `dangling-${index}`}
                    className="flex items-center justify-between gap-3 rounded-lg bg-background px-3 py-2 text-xs"
                  >
                    <span className="truncate font-medium text-card-foreground">
                      {row.email || t("referral.referredUnknown")}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {new Date(row.createdAt).toLocaleDateString(locale)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default function More() {
  const [, setLocation] = useLocation();
  const { t } = useTranslation();

  return (
    <DashboardLayout>
      <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 lg:px-8 lg:py-12">
        <div className="mb-8 flex items-center gap-3">
          <div className="grid size-11 place-items-center rounded-2xl bg-primary/10 text-primary">
            <Sparkles className="size-5" />
          </div>
          <div>
            <h1 className="text-2xl font-extrabold tracking-tight">{t("more.title")}</h1>
            <p className="mt-1 text-sm text-muted-foreground dark:text-muted-foreground">{t("more.subtitle")}</p>
          </div>
        </div>

        <ReferralPanel />

        <div className="grid gap-3 sm:grid-cols-2">
          {navItems.map(item => (
            <button
              key={item.path}
              onClick={() => setLocation(item.path)}
              className="group flex min-w-0 w-full items-center gap-3 overflow-hidden rounded-2xl border border-border bg-card p-3.5 text-start transition hover:-translate-y-0.5 hover:border-neutral-300 hover:shadow-sm sm:gap-4 sm:p-4 dark:border-white/10 dark:bg-card dark:hover:border-white/20"
            >
              <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-muted text-foreground/80 transition group-hover:bg-primary/10 group-hover:text-primary dark:bg-muted dark:text-foreground">
                <item.icon className="size-5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-semibold">{t(item.labelKey)}</p>
                <p className="mt-1 truncate text-sm text-muted-foreground dark:text-muted-foreground">{item.descriptionKey ? t(item.descriptionKey) : null}</p>
              </div>
            </button>
          ))}
        </div>
      </div>
    </DashboardLayout>
  );
}
