import React, { useEffect, useState } from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useTheme } from "@/contexts/ThemeContext";
import { useTranslation } from "@/contexts/LanguageContext";
import { useLocation, useSearch } from "wouter";
import { ChevronsLeft, ChevronsRight, Check, ChevronDown, Gauge, Languages, Lock, LogOut, Menu, Moon, Sun, X } from "lucide-react";
import { adminNavItem, navItems as nav, notificationsNavItem, NavItem } from "@/lib/nav";
import NovaLogo from "./NovaLogo";
import { UsernamePrompt } from "./UsernamePrompt";
import { OnboardingModal } from "./OnboardingModal";
import { CountryPromptModal } from "./CountryPromptModal";
import { OnboardingFlow, ONBOARDING_FLOW_SEEN_KEY } from "./OnboardingFlow";
import { DashboardLayoutSkeleton } from "./DashboardLayoutSkeleton";
import { trpc } from "@/lib/trpc";
import type { TranslationKey } from "@/i18n";
import { toast } from "sonner";

/**
 * The plans an account can be on, lowest first. The header trigger shows the
 * highest one the account holds; the menu lists them all so the next tier up is
 * visible (locked) to an account that does not have it yet. Extend this (and
 * the i18n keys) when a plan ships.
 */
const ACCOUNT_PLANS: ReadonlyArray<{ id: "free" | "plus" | "pro" | "admin"; labelKey: TranslationKey }> = [
  { id: "free", labelKey: "layout.plan.free" },
  { id: "plus", labelKey: "layout.plan.plus" },
  { id: "pro", labelKey: "layout.plan.pro" },
  { id: "admin", labelKey: "layout.plan.admin" },
];

export type PlanRow = { id: "free" | "plus" | "pro" | "admin"; labelKey: TranslationKey; current: boolean; locked: boolean };

/**
 * The rows the plan menu renders. Every account holds Free; Plus is locked to
 * an account without a Plus subscription, and Pro is locked to an account
 * without Pro access — selecting either offers the upgrade rather than
 * switching plan. The admin tier is held by the account's role, not its
 * subscription, so it only appears for console operators and is never locked.
 * Pulled out of the component because the menu bodies render in a portal,
 * which a static render cannot see.
 * `proAccess` is the server's effective Pro entitlement (a paid plan or a
 * console-operator role): it - not the raw plan - is what locks the Pro row,
 * so an operator on a free subscription reads Pro unlocked. `plan` is the
 * account's raw subscription tier (free / plus / paid).
 */
export function planRows(proAccess: boolean, isAdmin: boolean, plan: "free" | "plus" | "paid", isDeveloper = false): PlanRow[] {
  // The highest tier the account holds is its current one: the admin tier for
  // an operator, Pro for an account with Pro access, Plus for a Plus
  // subscriber, and every account is at least Free.
  const currentId = isAdmin ? "admin" : proAccess ? "pro" : plan === "plus" ? "plus" : "free";
  return ACCOUNT_PLANS.map(row => ({
    id: row.id,
    labelKey: row.id === "admin" && isDeveloper ? "layout.plan.developer" as const : row.labelKey,
    current: row.id === currentId,
    locked: row.id === "admin" ? false : row.id === "pro" ? !proAccess : row.id === "plus" ? plan === "free" : false,
  })).filter(row => row.id !== "admin" || isAdmin);
}

/**
 * The plan menu's Dev row: a developer-only shortcut to the admin console's
 * database tab, where the ops-status card lives. Other ranks get no row at
 * all - filtered out, never locked (same rule as the Admin tier).
 */
export function planMenuDevRow(
  role: string | undefined
): { labelKey: TranslationKey; path: string } | null {
  return role === "developer"
    ? { labelKey: "layout.dev.menuLabel", path: "/app/admin/database" }
    : null;
}

export type LanguageRow = { id: string; label: string; locale: string; current: boolean };

/**
 * The rows the account menu's Language submenu renders: every selectable
 * interface language in registry order, with the active one marked current.
 * Pulled out of the component for the same reason as `planRows` — the menu
 * body renders in a Radix portal a static render cannot see.
 */
export function languageMenuRows(
  options: ReadonlyArray<{ id: string; label: string; locale: string }>,
  language: string
): LanguageRow[] {
  return options.map(option => ({
    id: option.id,
    label: option.label,
    locale: option.locale,
    current: option.id === language,
  }));
}

/**
 * The account menu's Language submenu (top-right avatar). Choosing a language
 * applies it on this device and saves it to the account — the same pair
 * LanguageCard performs in Settings — so the agent replies in it too.
 */
function LanguageSubMenu() {
  const { language, languages, setLanguage, t } = useTranslation();
  const savePreferredLanguage = trpc.auth.setPreferredLanguage.useMutation({
    scope: { id: "preferred-language" },
    // The device language already switched; without this the account would
    // silently stay on the old language and the agent would keep replying
    // in it while the interface shows the new one.
    onError: () => toast.error(t("settings.language.saveError")),
  });
  const currentLabel =
    languages.find(option => option.id === language)?.label ?? language;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className="cursor-pointer rounded-lg py-2.5">
        <Languages className="me-2 size-4" />
        <span className="flex-1">{t("layout.language.menuLabel")}</span>
        <span className="text-xs text-muted-foreground">{currentLabel}</span>
      </DropdownMenuSubTrigger>
      {/* Cap the submenu to the viewport (like the account menu itself):
          a fixed w-56 opening sideways from a menu already pinned to the
          top-right avatar ran off-screen on phones. collisionPadding lets
          Radix flip/shift it back inside instead of overflowing. */}
      <DropdownMenuSubContent collisionPadding={8} className="max-h-[70vh] w-[min(14rem,calc(100vw-1rem))] overflow-y-auto rounded-xl">
        {languageMenuRows(languages, language).map(row => (
          <DropdownMenuItem
            key={row.id}
            lang={row.locale}
            aria-current={row.current || undefined}
            onSelect={() => {
              if (row.current) return;
              setLanguage(row.id);
              savePreferredLanguage.mutate({ language: row.id });
            }}
            className="cursor-pointer rounded-lg py-2.5"
          >
            <span className="grid size-4 shrink-0 place-items-center">
              {row.current && <Check className="size-4 text-primary" />}
            </span>
            <span className="flex-1">{row.label}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}


export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const { loading, user, logout } = useAuth();
  // Refreshed on window focus and right after a run finalizes (see
  // useWorkspaceChat) instead of a background poll: an idle signed-in tab
  // should not keep waking the database every 30 seconds.
  const usage = trpc.usage.status.useQuery(undefined, { enabled: Boolean(user) });
  // Starter questions for brand-new accounts. Shown once until the user
  // completes (or skips) onboarding; a skip leaves it open to ask again later.
  const onboarding = trpc.auth.onboarding.useQuery(undefined, { enabled: Boolean(user), retry: false });
  // The account's plan, for the badge beside the wordmark. Same query the
  // billing page reads, so the two never disagree.
  const subscription = trpc.billing.subscription.useQuery(undefined, { enabled: Boolean(user), retry: false });
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  // Legacy accounts (onboarding done before the country question existed)
  // get the one-shot country prompt; the server stops offering it the moment
  // the answer or dismissal lands, this state just quietens the current view.
  const [countryPromptDismissed, setCountryPromptDismissed] = useState(false);
  // The first-run flow runs once per browser, after the profile questions are
  // out of the way. The seen-flag is written by the flow itself on close.
  const [flowOpen, setFlowOpen] = useState(false);
  const { theme, toggleTheme } = useTheme();
  const { t } = useTranslation();
  const [location, setLocation] = useLocation();
  const search = useSearch();
  const hasChatId = new URLSearchParams(search).has("chatId");
  const isChatWorkspace = location.startsWith("/app/chats") || hasChatId;
  // The rail's profile entry: username first, then display name, then email.
  const profileName =
    user?.username?.trim() || user?.name?.trim() || user?.email?.trim() || "";
  const profileInitial = (user?.name?.trim() || profileName || "N")
    .charAt(0)
    .toUpperCase();

  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    const stored = window.localStorage.getItem("nova.sidebar.collapsed");
    if (stored === "1") return true;
    if (stored === "0") return false;
    return window.innerWidth < 1024;
  });
  useEffect(() => { window.localStorage.setItem("nova.sidebar.collapsed", sidebarCollapsed ? "1" : "0"); }, [sidebarCollapsed]);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [usernamePromptSkipped, setUsernamePromptSkipped] = useState(() => {
    try { return window.sessionStorage.getItem("nova.username.prompt.skipped") === "1"; } catch { return false; }
  });
  const dismissUsernamePrompt = () => {
    setUsernamePromptSkipped(true);
    try { window.sessionStorage.setItem("nova.username.prompt.skipped", "1"); } catch {}
  };
  useEffect(() => { setMobileNavOpen(false); }, [location]);

  // The profile questionnaire and the legacy country prompt as booleans, so
  // the JSX and the tour's auto-open effect read the same condition.
  const onboardingModalOpen = Boolean(
    user && onboarding.data && !onboarding.data.completed && !onboardingDismissed
  );
  const countryPromptOpen = Boolean(
    user && onboarding.data?.needsCountry && !countryPromptDismissed
  );
  // The username claim is a third dialog a fresh account can have open. It is
  // defined here, next to the other two gates, so the flow's auto-open below
  // can wait for it as well.
  const showUsernamePrompt = Boolean(
    user && !user.username && !usernamePromptSkipped
  );
  // The tour must not stack on any of those dialogs, and must not reappear
  // once this browser has seen it - or once the account has finished it on
  // any device (`flowCompleted` from auth.onboarding), so a second browser
  // does not run the first-run flow a second time. The browser flag still
  // covers accounts that predate the server stamp.
  useEffect(() => {
    if (!user || !onboarding.data || flowOpen) return;
    if (onboardingModalOpen || countryPromptOpen || showUsernamePrompt) return;
    if (onboarding.data.flowCompleted) return;
    let seen = false;
    try {
      seen = window.localStorage.getItem(ONBOARDING_FLOW_SEEN_KEY) === "1";
    } catch {
      seen = false;
    }
    if (!seen) setFlowOpen(true);
  }, [user, onboarding.data, onboardingModalOpen, countryPromptOpen, showUsernamePrompt, flowOpen]);

  // The first-run flow hands over what the visitor wrote: open the workspace
  // on a conversation titled with their first task, with everything they
  // captured riding along as the composer draft. The workspace reads the
  // `draft` param and clears it, so the first screen is already theirs.
  const handleOnboardingFinish = ({
    content,
    chatId,
  }: {
    content: string;
    chatId?: string;
  }) => {
    const params = new URLSearchParams();
    if (chatId) params.set("chatId", chatId);
    params.set("draft", content);
    setFlowOpen(false);
    setLocation(`/app?${params.toString()}`);
  };

  // All hooks must run before any early return (React error #310).
  const isConsoleOperator = user?.role === "admin" || user?.role === "developer";
  // Error count for the sidebar Notifications entry. The query is admin-gated
  // server-side, and only console operators ever see the entry.
  const notificationsQuery = trpc.admin.apiErrorLogs.useQuery({ limit: 100 }, { enabled: isConsoleOperator, retry: false, refetchInterval: 120_000 });
  // The plan menu rows, and the highest plan the account holds (the trigger's
  // label). `plan` is the server's own active-then-paid verdict, so a lapsed
  // subscription reads Free without any client-side date maths. Both stay
  // undefined until the query resolves, which keeps the badge empty on first
  // paint instead of flashing "Free" at a paying account.
  // Pro access is the server's effective entitlement (paid plan or
  // console-operator role), reported beside the raw plan.
  const proAccess = subscription.data?.proAccess ?? false;
  // The admin tier is role-based, not subscription-based: console operators
  // (the same gate that owns the Admin and Notifications entries) hold it.
  const rows = subscription.data ? planRows(proAccess, isConsoleOperator, subscription.data.plan, user?.role === "developer") : undefined;
  const topPlan = rows?.find(row => row.current);
  const devRow = planMenuDevRow(user?.role);

  if (loading) return <DashboardLayoutSkeleton />;
  if (!user) return <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-6"><div className="w-full max-w-sm rounded-3xl border border-border bg-card p-6 text-center shadow-[0_24px_80px_rgba(0,0,0,0.12)] sm:p-8"><NovaLogo size={34} className="mx-auto" /><h1 className="mt-5 text-2xl font-extrabold tracking-tight text-foreground">{t("layout.signInTitle")}</h1><p className="mt-2 text-sm leading-6 text-muted-foreground">{t("layout.signInBody")}</p><button onClick={() => window.location.assign("/sign-in")} className="pill-btn pill-btn-primary mt-6 w-full">{t("layout.signIn")}</button></div></div>;

  const isActive = (path: string) => path === "/app" ? location === "/app" || location.startsWith("/app?") : location === path || location.startsWith(`${path}?`);
  const go = (path: string) => { setMobileNavOpen(false); setLocation(path); };

  // Unread only: opening the Notifications tab marks what was shown as read,
  // and the badge must clear then instead of counting every log row forever.
  const notificationCount = notificationsQuery.data?.filter(log => !log.readAt).length ?? 0;
  const visibleNav: NavItem[] = isConsoleOperator ? [...nav, adminNavItem, { ...notificationsNavItem, badge: notificationCount }] : nav;
  const navButtons = (onNavigate: () => void, opts?: { collapsed?: boolean }) =>
    visibleNav.map((tab: NavItem) => {
      const label = t(tab.labelKey);
      return (
      <button key={tab.path} onClick={() => { onNavigate(); go(tab.path); }} title={label} aria-label={typeof tab.badge === "number" && tab.badge > 0 ? t("layout.navUnread", { label, count: tab.badge }) : label} aria-current={isActive(tab.path) ? "page" : undefined}
        className={`flex w-full items-center rounded-xl text-sm font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-ring/60 ${opts?.collapsed ? "justify-center px-0 py-2.5" : "gap-2.5 px-3 py-2.5"} ${isActive(tab.path) ? "bg-card text-foreground shadow-sm dark:bg-card dark:text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}>
        <tab.icon className="size-4 shrink-0" />{!opts?.collapsed && label}
        {typeof tab.badge === "number" && tab.badge > 0 && (
          <span aria-hidden="true" className={`${opts?.collapsed ? "" : "ms-auto "}inline-flex min-w-5 items-center justify-center rounded-full bg-red-500 px-1.5 py-0.5 text-[10px] font-bold text-white`}>
            {tab.badge > 99 ? "99+" : tab.badge}
          </span>
        )}
      </button>
      );
    });

  return (
    <div className={`dashboard-shell flex min-w-0 flex-col bg-background text-foreground pt-[env(safe-area-inset-top)] ${hasChatId ? "h-svh min-h-0 overflow-hidden" : "min-h-svh overflow-visible md:h-svh md:min-h-0 md:overflow-hidden"}`}>
      <header className="sticky top-0 z-40 flex h-14 shrink-0 items-center justify-between border-b border-border bg-background/88 px-3 backdrop-blur-xl sm:px-5 lg:px-7">
        <div className="flex min-w-0 items-center gap-1">
          <button onClick={() => setMobileNavOpen(true)} aria-label={t("layout.openMenu")} className="grid size-9 shrink-0 place-items-center rounded-xl text-muted-foreground outline-none transition hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 md:hidden"><Menu className="size-4.5" /></button>
          <button onClick={() => go("/app")} className="flex min-w-0 items-center gap-2 rounded-xl px-1.5 py-1 outline-none transition hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60"><NovaLogo size={30} /><span className="truncate text-[15px] font-extrabold tracking-tight text-foreground">Nova</span></button>
          {/* The account's plan, beside the wordmark: only the highest plan
              the account holds, in the display serif. Selecting it opens
              billing. */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                aria-label={t("layout.plan.aria")}
                className="nova-display flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-1 text-[15px] text-muted-foreground outline-none transition hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                {topPlan ? t(topPlan.labelKey) : null}
                {topPlan && <ChevronDown className="size-3.5 font-sans" />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-64 rounded-xl">
              <DropdownMenuLabel className="text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
                {t("layout.plan.menuLabel")}
              </DropdownMenuLabel>
              {(rows ?? []).map(plan => {
                const { current, locked } = plan;
                return (
                  <DropdownMenuItem
                    key={plan.id}
                    onSelect={event => {
                      event.preventDefault();
                      // A locked tier is not selectable — tapping it offers the
                      // upgrade instead, which is where the decision belongs.
                      if (locked) go("/app/billing");
                    }}
                    className={`flex items-center gap-2.5 rounded-lg py-2.5 ${
                      locked ? "cursor-pointer opacity-70" : ""
                    }`}
                  >
                    <span className="grid size-4 shrink-0 place-items-center">
                      {locked ? (
                        <Lock className="size-3.5 text-muted-foreground" />
                      ) : current ? (
                        <Check className="size-4 text-primary" />
                      ) : null}
                    </span>
                    <span className="nova-display flex-1 text-base">
                      {t(plan.labelKey)}
                    </span>
                    {current && (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-sans font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                        {t("layout.plan.current")}
                      </span>
                    )}
                    {locked && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[9px] font-sans font-bold uppercase tracking-wide text-muted-foreground">
                        {t("layout.plan.locked")}
                      </span>
                    )}
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              {devRow && (
                <DropdownMenuItem
                  aria-label={t("layout.dev.aria")}
                  onSelect={event => {
                    event.preventDefault();
                    go(devRow.path);
                  }}
                  className="cursor-pointer rounded-lg py-2.5 text-xs font-semibold text-muted-foreground"
                >
                  {t(devRow.labelKey)}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onSelect={event => {
                  event.preventDefault();
                  go("/app/billing");
                }}
                className="cursor-pointer rounded-lg py-2.5 text-xs font-semibold text-muted-foreground"
              >
                {t("layout.plan.manage")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="ms-2 flex shrink-0 items-center gap-2">{isChatWorkspace && <span className="hidden items-center gap-2 rounded-full border border-border bg-muted px-3 py-1.5 text-xs font-medium text-muted-foreground sm:flex"><span className="size-1.5 rounded-full bg-emerald-500" />{t("layout.chatWorkspace")}</span>}{usage.data && !(usage.data.usageLimitUnits === 0 && !usage.data.unlimited) && <span className="flex items-center gap-1.5 rounded-full border border-border bg-muted px-2.5 py-1.5 text-xs font-semibold text-muted-foreground" title={usage.data.unlimited ? t("layout.usageTitle.unlimited") : t("layout.usageTitle.remaining", { percent: usage.data.usagePercent ?? 0, limit: usage.data.usageLimitUnits ?? 0 })}><Gauge className="size-3.5 text-primary" /><span>{usage.data.unlimited ? t("layout.usage.unlimited") : t("layout.usage.used", { percent: usage.data.usagePercent ?? 0 })}</span></span>}<DropdownMenu><DropdownMenuTrigger asChild><button className="rounded-full outline-none transition hover:scale-[1.02] focus-visible:ring-2 focus-visible:ring-ring" aria-label={t("layout.accountMenu")}><Avatar className="size-8 border border-border"><AvatarFallback className="bg-primary text-xs font-bold text-primary-foreground">{user.name?.charAt(0).toUpperCase() || "N"}</AvatarFallback></Avatar></button></DropdownMenuTrigger><DropdownMenuContent align="end" className="w-[min(15rem,calc(100vw-1rem))] rounded-xl"><div className="border-b border-border px-3 py-3 text-xs text-muted-foreground">{user.email}</div><DropdownMenuItem onClick={toggleTheme} className="cursor-pointer rounded-lg py-2.5">{theme === "light" ? <Moon className="me-2 size-4" /> : <Sun className="me-2 size-4" />}{theme === "light" ? t("layout.theme.toDark") : t("layout.theme.toLight")}</DropdownMenuItem><LanguageSubMenu /><DropdownMenuItem onClick={logout} className="cursor-pointer rounded-lg py-2.5 text-red-500 focus:text-red-500"><LogOut className="me-2 size-4" />{t("layout.signOut")}</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div>
      </header>

      {/* Mobile drawer */}
      <div className={`fixed inset-0 top-[calc(3.5rem+env(safe-area-inset-top))] z-40 bg-black/35 md:hidden ${mobileNavOpen ? "" : "pointer-events-none opacity-0"} transition-opacity duration-200`} onClick={() => setMobileNavOpen(false)} aria-hidden="true" />
      <aside aria-label={t("layout.workspaceNav")} aria-hidden={!mobileNavOpen} className={`fixed bottom-0 start-0 z-50 flex w-[248px] flex-col border-e border-border bg-muted p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] transition-transform duration-200 ease-out md:hidden top-[calc(3.5rem+env(safe-area-inset-top))] dark:border-white/5 dark:bg-card ${mobileNavOpen ? "translate-x-0 shadow-2xl" : "ltr:-translate-x-full rtl:translate-x-full"}`}>
        <div className="flex h-9 items-center justify-between">
          <p className="px-2 text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground">{t("layout.yourSpace")}</p>
          <button onClick={() => setMobileNavOpen(false)} aria-label={t("layout.closeMenu")} className="grid size-9 place-items-center rounded-xl text-muted-foreground outline-none transition hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"><X className="size-4" /></button>
        </div>
        <div className="mt-2 space-y-1 overflow-y-auto">{navButtons(() => setMobileNavOpen(false))}</div>
        <button type="button" onClick={() => { setMobileNavOpen(false); setLocation("/app/profile"); }} aria-label={t("layout.profile")} className="mt-auto flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm font-medium text-muted-foreground outline-none transition hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"><Avatar className="size-8 shrink-0 border border-border"><AvatarFallback className="bg-primary text-xs font-bold text-primary-foreground">{profileInitial}</AvatarFallback></Avatar><span className="min-w-0 flex-1 text-start"><span className="block truncate text-xs font-bold text-foreground">{profileName || t("layout.profile")}</span><span className="block truncate text-[10px] text-muted-foreground">{user?.email}</span></span></button>
      </aside>

      {/* Desktop rail */}
      <aside aria-label={t("layout.workspaceNav")} className={`fixed bottom-0 start-0 z-30 hidden border-e border-border bg-muted dark:border-white/5 dark:bg-card md:flex top-[calc(3.5rem+env(safe-area-inset-top))] ${sidebarCollapsed ? "w-[68px]" : "w-[204px] lg:w-[228px]"}`}><div className="flex h-full flex-col p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">{!sidebarCollapsed && <p className="px-2 pb-3 text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground">{t("layout.yourSpace")}</p>}<div className="min-h-0 flex-1 space-y-1 overflow-y-auto">{navButtons(() => {}, { collapsed: sidebarCollapsed })}</div><div className="mt-auto flex flex-col gap-1 pt-1"><button type="button" onClick={() => setLocation("/app/profile")} aria-label={t("layout.profile")} title={t("layout.profile")} className={`flex w-full items-center rounded-xl text-sm font-medium outline-none transition hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 ${sidebarCollapsed ? "justify-center px-0 py-2" : "gap-2.5 px-2.5 py-2"}`}><Avatar className="size-8 shrink-0 border border-border"><AvatarFallback className="bg-primary text-xs font-bold text-primary-foreground">{profileInitial}</AvatarFallback></Avatar>{!sidebarCollapsed && <span className="min-w-0 flex-1 text-start"><span className="block truncate text-xs font-bold text-foreground">{profileName || t("layout.profile")}</span><span className="block truncate text-[10px] text-muted-foreground">{user?.email}</span></span>}</button><button onClick={() => setSidebarCollapsed(!sidebarCollapsed)} className="grid size-9 shrink-0 place-items-center self-center rounded-xl text-muted-foreground outline-none transition hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60" aria-label={sidebarCollapsed ? t("layout.expandMenu") : t("layout.compressMenu")}>{sidebarCollapsed ? <ChevronsRight className="size-4 rtl:-scale-x-100" /> : <ChevronsLeft className="size-4 rtl:-scale-x-100" />}</button></div></div></aside>

      <main className={`min-h-0 min-w-0 flex-1 ${hasChatId ? `overflow-hidden ${sidebarCollapsed ? "md:ps-[68px]" : "md:ps-[204px] lg:ps-[228px]"}` : `overflow-visible overscroll-contain md:overflow-y-auto pb-[calc(env(safe-area-inset-bottom)+1.5rem)] md:pb-[calc(env(safe-area-inset-bottom)+2rem)] ${sidebarCollapsed ? "md:ps-[68px]" : "md:ps-[204px] lg:ps-[228px]"}`}`}>{children}</main>

      {showUsernamePrompt && <UsernamePrompt user={user} onClose={dismissUsernamePrompt} />}
      {onboardingModalOpen && (
        <OnboardingModal onClose={() => setOnboardingDismissed(true)} />
      )}
      {countryPromptOpen && (
        <CountryPromptModal onClose={() => setCountryPromptDismissed(true)} />
      )}
      {flowOpen && (
        <OnboardingFlow
          onOpenChange={setFlowOpen}
          onFinish={handleOnboardingFinish}
        />
      )}
    </div>
  );
}
