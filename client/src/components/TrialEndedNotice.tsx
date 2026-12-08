import { Crown } from "lucide-react";
import React from "react";

/**
 * The free plan is a 14-day trial: once it closes and the account holds no Pro
 * entitlement, the composers lock and this notice is the only way forward.
 * The workspace itself stays readable - nothing the account built is hidden.
 *
 * Shared by the task prompt, the chat composer, and the terminal page, so the
 * trial-end copy and its single checkout CTA live in exactly one place.
 */
export function TrialEndedNotice() {
  return (
    <div
      data-testid="trial-ended-notice"
      className="rise-in w-full max-w-2xl rounded-2xl border border-amber-500/30 bg-amber-500/[0.08] p-5 text-center dark:border-amber-400/25 dark:bg-amber-400/[0.08]"
    >
      <p className="font-medium text-foreground">
        Your 14-day free trial has ended
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        Upgrade to Nova Pro to keep using Nova. Your workspace, files, and
        agents stay exactly where you left them.
      </p>
      <button
        type="button"
        onClick={() => {
          window.location.href = "/checkout?product=pro";
        }}
        className="mt-4 inline-flex items-center gap-2 rounded-full bg-foreground px-5 py-2.5 text-sm font-medium text-background transition hover:opacity-90 dark:bg-white dark:text-black"
      >
        <Crown className="size-4" />
        Upgrade - $9.98/month
      </button>
    </div>
  );
}
