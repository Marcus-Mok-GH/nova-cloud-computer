/**
 * Billing: the account's plan and today's usage in one place.
 *
 * Nova sells usage, not credits. A plan is a usage MULTIPLIER (1x for the free
 * trial, 1.5x for Plus, 2x for Pro), the price scales with the multiplier, and
 * the page shows how much of today's limit has been spent - never a balance.
 *
 * Payments run through Whop's hosted checkout — Nova never sees card details.
 * Pro opens the shared payment-methods page (/checkout?product=pro), priority
 * starts its checkout directly, and either grant lands only when Whop's
 * webhook confirms the payment.
 */
import React, { useState } from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import DashboardLayout from "@/components/DashboardLayout";
import SupportCard from "@/components/SupportCard";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/contexts/LanguageContext";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";
import { useLocation } from "wouter";
import {
  Activity,
  Check,
  CreditCard,
  Crown,
  Loader2,
  ShieldCheck,
  Sparkles,
} from "lucide-react";

/** Shown while the subscription query is still in flight. */
function BillingLoading() {
  return (
    <DashboardLayout>
      <div className="flex min-h-[70vh] items-center justify-center">
        <Loader2 className="animate-spin text-muted-foreground" />
      </div>
    </DashboardLayout>
  );
}

type PlanCardProps = {
  name: string;
  price: string;
  period: string;
  body: string;
  features: string[];
  badge?: string;
  highlighted?: boolean;
  /** The CTA renders as a static "current plan" chip when set. */
  currentLabel?: string;
  cta: string;
  onSelect: () => void;
  busy: boolean;
  disabled: boolean;
};

function PlanCard({
  name,
  price,
  period,
  body,
  features,
  badge,
  highlighted,
  currentLabel,
  cta,
  onSelect,
  busy,
  disabled,
}: PlanCardProps) {
  return (
    <section
      className={`rise-in relative flex flex-col rounded-2xl border p-5 shadow-[0_4px_14px_rgba(10,10,10,0.05)] sm:p-6 ${
        highlighted
          ? "border-primary/40 bg-primary/[0.02]"
          : "bg-card text-card-foreground"
      }`}
    >
      {badge && (
        <span className="absolute -top-2.5 start-5 inline-flex items-center gap-1 rounded-full bg-primary px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-primary-foreground">
          {badge}
        </span>
      )}
      <p className="text-sm font-bold">{name}</p>
      <div className="mt-3 flex items-end gap-1.5">
        <span className="text-3xl font-extrabold tracking-tight">{price}</span>
        <span className="pb-1 text-xs text-muted-foreground">{period}</span>
      </div>
      <p className="mt-2 text-xs leading-5 text-muted-foreground">{body}</p>
      <ul className="mt-4 flex-1 space-y-2">
        {features.map(feature => (
          <li
            key={feature}
            className="flex items-start gap-2 text-xs leading-5"
          >
            <Check className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
            <span>{feature}</span>
          </li>
        ))}
      </ul>
      {currentLabel ? (
        <span className="mt-5 inline-flex items-center justify-center gap-2 rounded-xl border bg-muted/40 px-3 py-2 text-xs font-bold text-muted-foreground">
          <Check size={14} /> {currentLabel}
        </span>
      ) : (
        <Button
          className="mt-5 w-full"
          variant={highlighted ? "default" : "outline"}
          onClick={onSelect}
          disabled={disabled || busy}
        >
          {busy && <Loader2 size={15} className="animate-spin" />} {cta}
        </Button>
      )}
    </section>
  );
}

/**
 * Today's usage.
 *
 * One number - the percentage of the daily limit spent - plus the tokens behind
 * it and when the limit resets. There is no balance to read, move, or spend
 * later: usage is consumed and the limit is fresh each day.
 */
function UsagePanel() {
  const { t, locale } = useTranslation();
  const usage = trpc.usage.status.useQuery(undefined, { retry: false });
  const data = usage.data;
  const percent = data?.usagePercent;
  const isDisabled =
    data != null && data.usageLimitUnits === 0 && !data.unlimited;
  const resetTime = data?.resetsAt
    ? new Date(data.resetsAt).toLocaleTimeString(locale, {
        timeZone: "UTC",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "00:00";

  return (
    <section className="rise-in rounded-2xl border bg-card p-5 text-card-foreground shadow-[0_4px_14px_rgba(10,10,10,0.05)] sm:p-6">
      <p className="text-[10px] font-bold uppercase tracking-[.14em] text-muted-foreground">
        {t("billing.usage.title")}
      </p>
      {usage.isError && !data ? (
        <>
          <p className="mt-2 text-xs text-muted-foreground">
            {t("billing.usage.error")}
          </p>
          <Button
            variant="outline"
            size="sm"
            className="mt-3"
            onClick={() => usage.refetch()}
          >
            {t("common.tryAgain")}
          </Button>
        </>
      ) : data?.unlimited ? (
        <>
          <p className="mt-1 flex items-center gap-2 text-lg font-bold">
            <Activity className="size-4 text-primary" />
            {t("billing.usage.unlimited")}
          </p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t("billing.usage.unlimitedBody")}
          </p>
        </>
      ) : isDisabled ? (
        <>
          <p className="mt-1 flex items-center gap-2 text-lg font-bold">
            <Activity className="size-4 text-primary" />
            {t("billing.usage.disabled")}
          </p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t("billing.usage.disabledBody")}
          </p>
        </>
      ) : data ? (
        <>
          <p className="mt-1 flex items-center gap-2 text-lg font-bold">
            <Activity className="size-4 text-primary" />
            {t("billing.usage.percent", { percent: percent ?? 0 })}
          </p>
          <div className="mt-3 flex items-center gap-3">
            <div
              className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-label={t("billing.usage.percent", { percent: percent ?? 0 })}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent ?? 0}
            >
              <div
                className={`h-full rounded-full transition-[width] ${
                  (percent ?? 0) >= 100
                    ? "bg-destructive"
                    : (percent ?? 0) >= 80
                      ? "bg-amber-500"
                      : "bg-primary"
                }`}
                style={{
                  width: `${Math.min(100, Math.max(0, percent ?? 0))}%`,
                }}
              />
            </div>
            <span className="shrink-0 text-xs font-bold tabular-nums">
              {t("billing.usage.barLabel", { percent: percent ?? 0 })}
            </span>
          </div>
          {data.usageLimitUnits != null ? (
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
              {t("billing.usage.usedRemaining", {
                used: (data.usageUsedUnits ?? 0).toLocaleString(locale),
                limit: data.usageLimitUnits.toLocaleString(locale),
                remaining: (data.remainingCredits ?? 0).toLocaleString(locale),
              })}
            </p>
          ) : null}
          <p className="mt-2 text-xs leading-5 text-muted-foreground">
            {t("billing.usage.tokens", {
              input: (data.inputTokens ?? 0).toLocaleString(locale),
              output: (data.outputTokens ?? 0).toLocaleString(locale),
            })}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {t("billing.usage.resets", { time: resetTime })}
          </p>
          {(data.referralBonus?.remainingUnits ?? 0) > 0 ? (
            <div className="mt-4 rounded-xl border border-primary/25 bg-primary/10 p-3">
              <p className="text-xs font-semibold text-card-foreground">
                {t("billing.usage.referralBonus", {
                  units: (
                    data.referralBonus?.remainingUnits ?? 0
                  ).toLocaleString(locale),
                })}
                {data.dailyCredits && data.dailyCredits > 0 ? (
                  <span className="text-muted-foreground">
                    {" "}
                    {t("billing.usage.referralBonusDays", {
                      days: (
                        (data.referralBonus?.remainingUnits ?? 0) /
                        data.dailyCredits
                      ).toLocaleString(locale, {
                        minimumFractionDigits: 1,
                        maximumFractionDigits: 1,
                      }),
                    })}
                  </span>
                ) : null}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t("billing.usage.referralBonusBody")}
              </p>
            </div>
          ) : null}
        </>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          {t("billing.usage.loading")}
        </p>
      )}
    </section>
  );
}

export default function Billing() {
  const { t, locale } = useTranslation();
  const { user } = useAuth();
  const isDeveloper = user?.role === "developer";
  const [, setLocation] = useLocation();
  const subscription = trpc.billing.subscription.useQuery(undefined, {
    retry: false,
  });
  const priority = trpc.billing.status.useQuery(undefined, { retry: false });
  // Every hook must run before the loading/error early returns below: a hook
  // added after them is skipped on the first render and React throws
  // "Rendered more hooks than during the previous render" once data arrives.
  const usage = trpc.usage.status.useQuery(undefined, { retry: false });
  const [pending, setPending] = useState<
    "priority" | "portal" | "boost" | null
  >(null);
  const [pendingBoost, setPendingBoost] = useState<number | null>(null);

  const buyPriority = trpc.billing.purchasePriority.useMutation({
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: error => {
      setPending(null);
      toast.error(error.message || t("settings.billing.buy.error"));
    },
  });

  const boostStatus = trpc.billing.boostStatus.useQuery(undefined, {
    retry: false,
  });
  const buyBoost = trpc.billing.purchaseBoost.useMutation({
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: error => {
      setPending(null);
      setPendingBoost(null);
      toast.error(error.message || t("settings.billing.buy.error"));
    },
  });

  const portal = trpc.billing.portal.useMutation({
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: error => {
      setPending(null);
      toast.error(error.message || t("billing.current.manageError"));
    },
  });

  if (subscription.isLoading) return <BillingLoading />;
  if (subscription.isError)
    return (
      <DashboardLayout>
        <div className="mx-auto flex min-h-[70vh] max-w-xl items-center justify-center">
          <section className="rounded-2xl border bg-card p-8 text-center shadow-[0_4px_14px_rgba(10,10,10,0.05)]">
            <Sparkles className="mx-auto text-primary" size={24} />
            <h1 className="mt-4 text-2xl font-extrabold tracking-tight">
              {t("billing.loadError.title")}
            </h1>
            <p className="mt-3 text-sm leading-6 text-muted-foreground">
              {t("billing.loadError.body")}
            </p>
            <Button className="mt-6" onClick={() => subscription.refetch()}>
              {t("common.tryAgain")}
            </Button>
          </section>
        </div>
      </DashboardLayout>
    );

  const data = subscription.data;
  const plan = data?.plan ?? "free";
  const isPaid = plan === "paid";
  // Plus is a subscription too - it just is not Pro.
  const hasSubscription = plan !== "free";
  // Pro access is the server's *effective* entitlement: a paid plan, or a
  // console-operator role. A role on its own leaves the subscription row
  // "free", so the tier verdicts below read `proAccess` rather than `plan`.
  const proAccess = data?.proAccess ?? false;
  const hasPaidAccess = hasSubscription || proAccess;
  // Pro access with no subscription behind it can only come from the role.
  const accessFromRole = proAccess && !hasSubscription;
  const priorityActive = priority.data?.priority ?? false;
  const priorityArmed = priority.data?.armed ?? false;
  const periodEnd = data?.currentPeriodEnd
    ? new Date(data.currentPeriodEnd).toLocaleDateString(locale, {
        year: "numeric",
        month: "long",
        day: "numeric",
      })
    : null;
  // Price formatting: the ladder is priced in SGD ($) and any other configured
  // currency prints its own code instead of a dollar sign.
  const formatPrice = (cents: number) =>
    data?.currency && data.currency.toUpperCase() !== "SGD"
      ? `${data.currency.toUpperCase()} ${(cents / 100).toFixed(2)}`
      : `$${(cents / 100).toFixed(2)}`;
  const plusPrice = formatPrice(data?.plusPriceCents ?? 749);
  const proPrice = formatPrice(data?.priceCents ?? 998);
  // The current-plan card's headline and sub-line, resolved once so the JSX
  // below stays readable.
  const planName = isDeveloper
    ? t("layout.plan.developer")
    : accessFromRole
      ? t("layout.plan.admin")
      : isPaid
        ? t("billing.current.paid")
        : plan === "plus"
          ? t("billing.current.plus")
          : t("billing.current.free");
  const planDetail = hasSubscription
    ? periodEnd
      ? data?.cancelAtPeriodEnd
        ? plan === "plus"
          ? t("billing.current.plusCancelsOn", { date: periodEnd })
          : t("billing.current.cancelsOn", { date: periodEnd })
        : plan === "plus"
          ? t("billing.current.plusRenewsOn", { date: periodEnd })
          : t("billing.current.renewsOn", { date: periodEnd })
      : isPaid
        ? t("billing.current.paid")
        : t("billing.current.plus")
    : accessFromRole
      ? t("billing.current.operatorBody")
      : t("billing.current.freeBody");
  const currentMultiplier = usage.data?.multiplier;

  return (
    <DashboardLayout>
      <div className="relative mx-auto max-w-5xl space-y-7 pb-12 pt-6">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-primary/[0.045] to-transparent dark:from-primary/[0.07]" />

        <section className="rise-in relative overflow-hidden rounded-2xl border border-border bg-card px-6 py-8 shadow-[0_4px_14px_rgba(10,10,10,0.05)] dark:border-white/10 dark:bg-card sm:px-9 sm:py-10">
          <div className="relative">
            <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-primary">
              {t("billing.hero.eyebrow")}
            </p>
            <h1 className="mt-3 text-2xl font-extrabold tracking-tight text-foreground sm:text-3xl">
              {t("billing.hero.title")}
            </h1>
            <p className="mt-3 max-w-2xl text-sm leading-6 text-muted-foreground">
              {t("billing.hero.subtitle")}
            </p>
          </div>
        </section>

        <SupportCard
          className="mt-6"
          title={t("billing.support.title")}
          body={t("billing.support.body")}
          cta={t("billing.support.cta")}
        />

        {/* Current plan + today's usage */}
        <div className="relative grid gap-4 sm:grid-cols-2">
          <section className="rise-in rounded-2xl border bg-card p-5 text-card-foreground shadow-[0_4px_14px_rgba(10,10,10,0.05)] sm:p-6">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-[.14em] text-muted-foreground">
                  {t("billing.current.title")}
                </p>
                <p className="mt-1 flex items-center gap-2 text-lg font-bold">
                  {isPaid && <Crown className="size-4 text-amber-500" />}
                  {planName}
                </p>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {planDetail}
                </p>
                {isDeveloper ? (
                  <p className="mt-2 text-[11px] font-semibold text-primary">
                    {t("billing.usage.unlimited")} ·{" "}
                    {t("billing.plan.pro.name")}
                  </p>
                ) : (
                  currentMultiplier != null && (
                    <p className="mt-2 text-[11px] font-semibold text-primary">
                      {t("billing.current.usageTier", {
                        multiplier: currentMultiplier,
                      })}
                    </p>
                  )
                )}
              </div>
              <div className="grid size-11 shrink-0 place-items-center rounded-full bg-primary/10 text-primary ring-1 ring-primary/15">
                <CreditCard size={20} />
              </div>
            </div>
            {hasSubscription && (
              <Button
                variant="outline"
                className="mt-5 w-full"
                onClick={() => {
                  setPending("portal");
                  portal.mutate();
                }}
                disabled={portal.isPending}
              >
                {portal.isPending && (
                  <Loader2 size={15} className="animate-spin" />
                )}{" "}
                {t("billing.current.manage")}
              </Button>
            )}
          </section>

          <UsagePanel />
        </div>

        {!isDeveloper && (
          <>
            {/* Buyable usage tiers */}
            <div className="relative">
              <h2 className="mb-4 text-lg font-bold tracking-tight">
                {t("billing.plans.title")}
              </h2>
              <div className="grid items-stretch gap-4 md:grid-cols-2 xl:grid-cols-4">
                <PlanCard
                  name={t("billing.plan.free.name")}
                  price={t("billing.plan.free.price")}
                  period={t("billing.plan.free.period")}
                  body={t("billing.plan.free.body")}
                  features={[
                    t("billing.plan.free.feature.1"),
                    t("billing.plan.free.feature.2"),
                    t("billing.plan.free.feature.3"),
                  ]}
                  cta={t("billing.plan.free.cta")}
                  currentLabel={
                    !hasPaidAccess
                      ? t("billing.plan.free.cta")
                      : t("billing.plan.free.included")
                  }
                  onSelect={() => setLocation("/app")}
                  busy={false}
                  disabled
                />

                <PlanCard
                  name={t("billing.plan.plus.name")}
                  price={plusPrice}
                  period={t("billing.plan.plus.period")}
                  body={t("billing.plan.plus.body")}
                  features={[
                    t("billing.plan.plus.feature.1"),
                    t("billing.plan.plus.feature.2"),
                    t("billing.plan.plus.feature.3"),
                  ]}
                  cta={t("billing.plan.plus.cta")}
                  currentLabel={
                    plan === "plus" ? t("billing.plan.plus.active") : undefined
                  }
                  onSelect={() => setLocation("/checkout?product=plus")}
                  busy={false}
                  disabled={!data?.configured}
                />

                <PlanCard
                  name={t("billing.plan.pro.name")}
                  price={proPrice}
                  period={t("billing.plan.pro.period")}
                  body={t("billing.plan.pro.body")}
                  features={[
                    t("billing.plan.pro.feature.1"),
                    t("billing.plan.pro.feature.2"),
                    t("billing.plan.pro.feature.3"),
                  ]}
                  badge={t("billing.plan.popular")}
                  highlighted
                  cta={t("billing.plan.pro.cta")}
                  currentLabel={
                    proAccess ? t("billing.plan.pro.active") : undefined
                  }
                  onSelect={() => setLocation("/checkout?product=pro")}
                  busy={false}
                  disabled={!data?.configured}
                />

                <PlanCard
                  name={t("billing.plan.priority.name")}
                  price="$4.99"
                  period={t("billing.plan.priority.period")}
                  body={t("billing.plan.priority.body")}
                  features={[
                    t("billing.plan.priority.feature.1"),
                    t("billing.plan.priority.feature.2"),
                    t("billing.plan.priority.feature.3"),
                  ]}
                  cta={t("billing.plan.priority.cta")}
                  currentLabel={
                    priorityActive || priorityArmed
                      ? t("billing.plan.priority.active")
                      : undefined
                  }
                  onSelect={() => {
                    setPending("priority");
                    buyPriority.mutate();
                  }}
                  busy={pending === "priority" && buyPriority.isPending}
                  disabled={!data?.configured}
                />
              </div>
            </div>

            {/* Usage boosts (top-ups) */}
            <div className="relative">
              <h2 className="mb-2 text-lg font-bold tracking-tight">
                {t("billing.boosts.title")}
              </h2>
              <p className="mb-4 text-xs leading-5 text-muted-foreground">
                {t("billing.boosts.subtitle")}
              </p>
              {boostStatus.data?.multiplier != null &&
                boostStatus.data?.expiresAt && (
                  <p className="mb-4 text-xs font-semibold text-primary">
                    {t("billing.boosts.active", {
                      multiplier: boostStatus.data.multiplier,
                      date: new Date(
                        boostStatus.data.expiresAt
                      ).toLocaleDateString(locale, {
                        year: "numeric",
                        month: "long",
                        day: "numeric",
                      }),
                    })}
                  </p>
                )}
              <div className="grid items-stretch gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {[1.5, 2, 3, 5].map(mult => {
                  const priceCents = Math.round(499 * mult);
                  const busy =
                    pending === "boost" &&
                    pendingBoost === mult &&
                    buyBoost.isPending;
                  return (
                    <section
                      key={mult}
                      className="rise-in flex flex-col rounded-2xl border bg-card p-5 text-card-foreground shadow-[0_4px_14px_rgba(10,10,10,0.05)] sm:p-6"
                    >
                      <p className="text-sm font-bold">
                        {t("billing.boost.name", { multiplier: mult })}
                      </p>
                      <div className="mt-3 flex items-end gap-1.5">
                        <span className="text-3xl font-extrabold tracking-tight">
                          {formatPrice(priceCents)}
                        </span>
                        <span className="pb-1 text-xs text-muted-foreground">
                          {t("billing.boost.period")}
                        </span>
                      </div>
                      <p className="mt-2 text-xs leading-5 text-muted-foreground">
                        {t("billing.boost.body", { multiplier: mult })}
                      </p>
                      <Button
                        className="mt-5 w-full"
                        variant="outline"
                        onClick={() => {
                          setPending("boost");
                          setPendingBoost(mult);
                          buyBoost.mutate({ multiplier: mult });
                        }}
                        disabled={!data?.configured || buyBoost.isPending}
                      >
                        {busy && <Loader2 size={15} className="animate-spin" />}{" "}
                        {t("billing.boost.cta")}
                      </Button>
                    </section>
                  );
                })}
              </div>
            </div>
          </>
        )}

        <section className="rise-in relative flex items-start gap-3 rounded-2xl border bg-muted/20 p-5">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />
          <div>
            <p className="text-sm font-bold">{t("billing.pay.title")}</p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t("billing.pay.body")}
            </p>
          </div>
        </section>
      </div>
    </DashboardLayout>
  );
}
