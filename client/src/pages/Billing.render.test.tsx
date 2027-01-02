import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import Billing from "./Billing";

const mutation = { mutate: vi.fn(), isPending: false };

/** Swapped per test so every tier's view can be rendered. */
const state = vi.hoisted(() => ({
  role: "user" as "user" | "admin" | "developer",
  subscription: {
    data: {
      plan: "free" as "free" | "plus" | "paid",
      status: "inactive",
      currentPeriodEnd: null as Date | null,
      cancelAtPeriodEnd: false,
      configured: true,
      priceCents: 998,
      plusPriceCents: 749,
      currency: "sgd",
      proAccess: false,
      accessActive: true,
      trialEndsAt: null as Date | null,
      usage: { tier: "free", multiplier: 1, dailyLimitUnits: 5_000 },
      plans: [
        { plan: "free", multiplier: 1, priceCents: 0, dailyLimitUnits: 5_000 },
        {
          plan: "plus",
          multiplier: 1.5,
          priceCents: 749,
          dailyLimitUnits: 7_500,
        },
        {
          plan: "paid",
          multiplier: 2,
          priceCents: 998,
          dailyLimitUnits: 10_000,
        },
      ],
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  /** Today's usage - the only allowance number the page shows. */
  usage: {
    data: {
      region: "global",
      creditDay: "2026-11-12",
      plan: "free" as "free" | "plus" | "paid",
      multiplier: 1,
      unlimited: false,
      dailyCredits: 5_000,
      usedCredits: 1_250,
      usageLimitUnits: 5_000,
      usageUsedUnits: 1_250,
      usagePercent: 25 as number | null,
      resetsAt: "2026-11-13T00:00:00.000Z",
      inputTokens: 10_000,
      outputTokens: 2_000,
      remainingCredits: 3_750,
      creditValueCents: 1,
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  priority: {
    data: {
      priority: false,
      armed: false,
      purchasedAt: null as Date | null,
      activatedAt: null as Date | null,
      expiresAt: null as Date | null,
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
}));

vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({ user: { role: state.role } }),
}));

vi.mock("@/components/DashboardLayout", () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <main>{children}</main>
  ),
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    billing: {
      subscription: { useQuery: () => state.subscription },
      status: { useQuery: () => state.priority },
      boostStatus: {
        useQuery: () => ({
          data: { multiplier: null, expiresAt: null },
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
        }),
      },
      purchasePriority: { useMutation: () => mutation },
      purchaseBoost: { useMutation: () => mutation },
      portal: { useMutation: () => mutation },
    },
    usage: {
      status: { useQuery: () => state.usage },
    },
    useUtils: () => ({
      billing: { status: { invalidate: vi.fn() } },
      usage: { status: { invalidate: vi.fn() } },
    }),
  },
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("wouter", () => ({ useLocation: () => ["/app/billing", vi.fn()] }));

function freeAccount() {
  state.subscription.data.plan = "free";
  state.subscription.data.currentPeriodEnd = null;
  state.subscription.data.proAccess = false;
  state.usage.data.unlimited = false;
  state.usage.data.plan = "free";
  state.usage.data.multiplier = 1;
  state.usage.data.usageLimitUnits = 5_000;
  state.usage.data.usagePercent = 25;
}

function plusAccount() {
  state.subscription.data.plan = "plus";
  state.subscription.data.currentPeriodEnd = new Date("2026-12-10T00:00:00Z");
  state.subscription.data.proAccess = false;
  state.usage.data.unlimited = false;
  state.usage.data.plan = "plus";
  state.usage.data.multiplier = 1.5;
  state.usage.data.usageLimitUnits = 7_500;
  state.usage.data.usagePercent = 40;
}

function paidAccount() {
  state.subscription.data.plan = "paid";
  state.subscription.data.currentPeriodEnd = new Date("2026-12-10T00:00:00Z");
  state.subscription.data.proAccess = true;
  state.usage.data.unlimited = false;
  state.usage.data.plan = "paid";
  state.usage.data.multiplier = 2;
  state.usage.data.usageLimitUnits = 10_000;
  state.usage.data.usagePercent = 60;
}

/** A console operator: the role grants Pro access, so no subscription exists. */
function operatorAccount() {
  state.subscription.data.plan = "free";
  state.subscription.data.currentPeriodEnd = null;
  state.subscription.data.proAccess = true;
  state.usage.data.unlimited = true;
  state.usage.data.usagePercent = null;
}

describe("Billing hook order", () => {
  it("calls every hook before the loading/error early returns", () => {
    // React error #310 ("Rendered more hooks than during the previous
    // render") shipped to production because the usage query was added *after*
    // the early returns. renderToStaticMarkup builds a fresh instance per
    // call, so it cannot see a hook-count change - assert the rule at source.
    const source = readFileSync(
      new URL("./Billing.tsx", import.meta.url),
      "utf8"
    );
    const body = source.slice(
      source.indexOf("export default function Billing()")
    );
    const firstReturn = body.search(/\breturn\b/);
    expect(firstReturn).toBeGreaterThan(-1);
    const afterFirstReturn = body.slice(firstReturn);
    for (const hook of [
      "useQuery(",
      "useMutation(",
      "useState(",
      "useEffect(",
    ]) {
      expect(
        afterFirstReturn.includes(hook),
        `${hook} is called after an early return in Billing.tsx`
      ).toBe(false);
    }
  });
});

describe("Billing page", () => {
  beforeEach(() => {
    freeAccount();
    state.role = "user";
    state.priority.data.priority = false;
    state.priority.data.armed = false;
    state.subscription.isLoading = false;
  });

  it("lists every usage tier for a free account", () => {
    const markup = renderToStaticMarkup(<Billing />);
    expect(markup).toContain("Plans &amp; usage");
    expect(markup).toContain("You are on the 1x usage trial.");
    expect(markup).not.toContain(">Developer<");
    expect(markup).toContain("Nova Plus");
    expect(markup).toContain("Nova Pro");
    expect(markup).toContain("Priority");
    expect(markup).toContain("$9.98");
    expect(markup).toContain("$7.49");
    expect(markup).toContain("Upgrade to Plus");
    expect(markup).toContain("Upgrade to Pro");
    expect(markup).toContain("Buy priority");
    expect(markup).not.toContain("Manage subscription");
  });

  it("shows Developer with unlimited Pro access on a raw free subscription", () => {
    operatorAccount();
    state.role = "developer";
    const markup = renderToStaticMarkup(<Billing />);
    expect(markup).toContain(">Developer<");
    expect(markup).toContain("Unlimited usage");
    expect(markup).toContain("Nova Pro");
    expect(markup).toContain("Included with your operator access.");
    expect(markup).not.toContain("Upgrade to");
    expect(markup).not.toContain("1x usage");
    expect(markup).not.toContain("trial");
    expect(markup).not.toContain("Manage subscription");
    expect(state.subscription.data.plan).toBe("free");
    expect(state.subscription.data.currentPeriodEnd).toBeNull();
  });

  it("shows today's usage as a percentage, never a credit balance", () => {
    freeAccount();
    const markup = renderToStaticMarkup(<Billing />);
    expect(markup).toContain("Usage today");
    expect(markup).toContain("25% used");
    expect(markup).toContain("10,000 input");
    expect(markup).toContain("2,000 output");
    expect(markup).toContain('role="progressbar"');
    // No balance language survives anywhere on the page.
    expect(markup).not.toContain("available");
    expect(markup).not.toContain("Set aside");
    expect(markup).not.toContain("Add funds");
    expect(markup).not.toContain("Daily balance");
  });

  it("shows the current plan, its usage tier, and manage button for a paid account", () => {
    paidAccount();
    const markup = renderToStaticMarkup(<Billing />);
    expect(markup).toContain("Nova Pro");
    expect(markup).toContain("2x usage");
    expect(markup).toContain("60% used");
    expect(markup).toContain("Manage subscription");
    // The Pro card is marked as the active plan, not an upgrade.
    expect(markup).toContain("Your plan");
    expect(markup).not.toContain("Upgrade to Pro");
  });

  it("reads an operator's role grant as unlimited usage", () => {
    operatorAccount();
    const markup = renderToStaticMarkup(<Billing />);
    // The header badge reads Admin for this account, so this page must too.
    expect(markup).toContain("Admin");
    expect(markup).toContain("Included with your operator access.");
    expect(markup).toContain("Unlimited");
    expect(markup).toContain(
      "No daily limit - every premium model is unlocked."
    );
    expect(markup).not.toContain("You are on the 1x usage trial.");
    expect(markup).not.toContain("available");
    // There is no Whop membership to manage, and Pro is already held.
    expect(markup).not.toContain("Manage subscription");
    expect(markup).toContain("Your plan");
    expect(markup).toContain("Included");
  });

  it("shows Plus as the current tier with its own management, but not Pro", () => {
    plusAccount();
    const markup = renderToStaticMarkup(<Billing />);
    expect(markup).toContain("Nova Plus");
    expect(markup).toContain("1.5x usage");
    expect(markup).toContain("40% used");
    expect(markup).toContain("Your plan");
    expect(markup).not.toContain("Upgrade to Plus");
    expect(markup).toContain("Manage subscription");
    // But it is not Pro: the Pro card stays an upgrade.
    expect(markup).toContain("Upgrade to Pro");
  });

  it("marks an active priority window instead of offering the purchase again", () => {
    state.priority.data.priority = true;
    const markup = renderToStaticMarkup(<Billing />);
    expect(markup).toContain("Priority active");
    expect(markup).not.toContain("Buy priority");
  });

  it("renders only a spinner while the subscription query is loading", () => {
    state.subscription.isLoading = true;
    const markup = renderToStaticMarkup(<Billing />);
    expect(markup).not.toContain("Upgrade to Pro");
    expect(markup).not.toContain("Plans &amp; usage");
    state.subscription.isLoading = false;
  });
});
