/**
 * The chat composer's model picker. Free accounts see the whole catalogue but
 * the premium entries are locked and non-clickable; the only way to unlock
 * them is the Upgrade button below, which opens the payment-methods page.
 * The selection is persisted per chat by `chats.setModel`, and the server
 * re-checks the plan on every set, so the lock here is presentation only.
 */
import React from "react";
import { Check, ChevronDown, Crown, Loader2, Lock } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { trpc } from "@/lib/trpc";
import {
  modelIsUnlocked,
  type PublicChatModel,
  type ModelAccessTier,
} from "@shared/publicModels";
import { ModelNameDisclaimer } from "@/components/ModelNameDisclaimer";
import { groupModelsByTier } from "@/components/modelMenuGroups";

function modelLabel(models: PublicChatModel[], id: string | undefined) {
  return models.find(model => model.id === id)?.label ?? "Nova Lite";
}

export function ModelSelector({ chatId }: { chatId: string }) {
  const utils = trpc.useUtils();
  const catalogue = trpc.chats.models.useQuery({ chatId }, { retry: false });

  const setModel = trpc.chats.setModel.useMutation({
    onSuccess: async () => {
      await utils.chats.models.invalidate({ chatId });
    },
    onError: error => {},
  });

  const models = catalogue.data?.models ?? [];
  const modelGroups = groupModelsByTier(models);
  const current = catalogue.data?.current;
  const access: ModelAccessTier =
    catalogue.data?.plan === "paid"
      ? "pro"
      : catalogue.data?.plan === "plus"
        ? "plus"
        : "free";
  const busy = setModel.isPending;

  const choose = (model: PublicChatModel) => {
    if (!modelIsUnlocked(model.tier, access)) return;
    if (model.id === current) return;
    setModel.mutate({ chatId, model: model.id });
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={catalogue.isLoading}
        aria-label="Choose model"
        className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-muted-foreground transition hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50 dark:hover:bg-white/[0.08]"
      >
        {catalogue.isLoading ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <>
            {access !== "free" && current !== "nova-pro" && (
              <Crown className="size-3.5 text-amber-500" />
            )}
            <span className="max-w-[9rem] truncate">
              {modelLabel(models, current)}
            </span>
            <ChevronDown className="size-3.5 opacity-60" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-72">
        <DropdownMenuLabel className="text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
          {access === "pro"
            ? "Nova Pro subscription active"
            : access === "plus"
              ? "Nova Plus subscription active"
              : "Models"}
        </DropdownMenuLabel>
        {modelGroups.map((group, groupIndex) => (
          <React.Fragment key={group.tier}>
            {groupIndex > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel className="text-xs font-semibold text-muted-foreground">
              {group.label}
            </DropdownMenuLabel>
            {group.models.map(model => {
              const locked = !modelIsUnlocked(model.tier, access);
              const selected = model.id === current;
              return (
                <DropdownMenuItem
                  key={model.id}
                  disabled={busy || locked}
                  onSelect={event => {
                    event.preventDefault();
                    if (!locked) choose(model);
                  }}
                  className="flex items-start gap-2.5 py-2"
                >
                  <span className="mt-0.5 grid size-4 shrink-0 place-items-center">
                    {selected ? (
                      <Check className="size-4 text-primary" />
                    ) : locked ? (
                      <Lock className="size-3.5 text-muted-foreground" />
                    ) : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                      {model.label}
                      {model.tier !== "free" && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-amber-600 dark:text-amber-400">
                          {model.tier === "plus" ? "Plus" : "Pro"}
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
                      {model.description}
                    </span>
                  </span>
                </DropdownMenuItem>
              );
            })}
          </React.Fragment>
        ))}
        <DropdownMenuSeparator />
        <ModelNameDisclaimer />
        {access !== "pro" && (
          <>
            <DropdownMenuSeparator />
            <div className="px-2 py-2">
              <p className="text-xs leading-snug text-muted-foreground">
                Nova Pro unlocks every premium model and $9.98/month.
              </p>
              <button
                type="button"
                onClick={() => {
                  window.location.href = "/checkout?product=pro";
                }}
                className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg bg-foreground px-3 py-2 text-xs font-bold text-background transition hover:opacity-90 disabled:opacity-60 dark:bg-white dark:text-black"
              >
                <Crown className="size-3.5" />
                Upgrade - $9.98/month
              </button>
            </div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export default ModelSelector;
