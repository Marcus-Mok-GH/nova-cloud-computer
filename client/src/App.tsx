/** Nova app router - Zo-inspired clean light theme system with orange accents across the whole application. */
import { Analytics } from "@vercel/analytics/react";
import { shouldShowWaitlist } from "@shared/waitlist";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/NotFound";
import { Route, Switch, useLocation, useSearch } from "wouter";
import { lazy, Suspense, useEffect } from "react";
import { rememberReferrerFromSearch } from "./lib/referralClaim";
import ErrorBoundary from "./components/ErrorBoundary";
import { isSupportBotRoute } from "./lib/supportBot";
import { LanguageProvider } from "./contexts/LanguageContext";
import { ThemeProvider } from "./contexts/ThemeContext";
import { useWaitlistReopen } from "./hooks/useWaitlistReopen";
import Waitlist from "./pages/Waitlist";

/*
 * Every destination is code-split: the shell boots from one small chunk and
 * each page's code (and the heavy libraries only it needs - the terminal,
 * charts, document builders) streams in when the user first navigates there.
 * Shipping all eighteen pages in one bundle made the first paint wait on
 * several megabytes of JavaScript before anything could render. NotFound
 * stays eager: it is tiny, and it doubles as the catch-all route that must
 * render even while another chunk is still arriving.
 */
const Home = lazy(() => import("./pages/Home"));
const SignInRoute = lazy(() => import("./pages/SignInRoute"));
const Chats = lazy(() => import("./pages/Chats"));
const Agents = lazy(() => import("./pages/Agents"));
const Skills = lazy(() => import("./pages/Skills"));
const Automations = lazy(() => import("./pages/Automations"));
const Deployments = lazy(() => import("./pages/Deployments"));
const Terminal = lazy(() => import("./pages/Terminal"));
const Files = lazy(() => import("./pages/Files"));
const More = lazy(() => import("./pages/More"));
const Profile = lazy(() => import("./pages/Profile"));
const Workspace = lazy(() => import("./pages/Workspace"));
const WorkspaceSettings = lazy(() => import("./pages/WorkspaceSettings"));
const Billing = lazy(() => import("./pages/Billing"));
const Status = lazy(() => import("./pages/Status"));
const Admin = lazy(() => import("./pages/Admin"));
const ApiDocs = lazy(() => import("./pages/ApiDocs"));
const Checkout = lazy(() => import("./pages/Checkout"));

/**
 * The chunk-arrival placeholder. Theme tokens only, so it matches whatever
 * palette the boot guard applied before first paint.
 */
function RouteSplash() {
  return (
    <div
      className="flex min-h-dvh items-center justify-center bg-background"
      role="status"
      aria-label="Loading"
    >
      <div className="size-5 animate-pulse rounded-full bg-muted-foreground/30" />
    </div>
  );
}

function currentSearch(): string {
  return typeof window === "undefined" ? "" : window.location.search;
}

/**
 * Mirrors a `?ref=<id>` referral parameter into sessionStorage so the
 * referee's bonus claim survives the marketing-page → sign-in journey.
 * Re-runs on every change to the URL's query string (route OR search
 * changes), so a visitor who lands mid-session on a referral link is
 * remembered; a parameter-less navigation is a no-op. Renders nothing.
 */
function ReferralReferrerMirror() {
  const search = useSearch();
  useEffect(() => {
    rememberReferrerFromSearch(search);
  }, [search]);
  return null;
}

function Router() {
  const [location] = useLocation();
  // Drop the waitlist the moment this device's own calendar reaches the
  // reopen date, without waiting for a reload.
  const showWaitlist = shouldShowWaitlist(location, currentSearch());
  useWaitlistReopen(showWaitlist);
  // While Nova's storage limits are being reset, every route that needs the
  // database shows the waitlist instead of failing. The landing page and the
  // API docs are static and stay up - the landing page is the way in.
  if (showWaitlist) return <Waitlist />;
  return (
    <Suspense fallback={<RouteSplash />}>
      <Switch>
        <Route path={"/"} component={Home} />
        <Route path={"/sign-in"} component={SignInRoute} />
        <Route path={"/app"} component={Workspace} />
        <Route path={"/app/files"} component={Files} />
        <Route path={"/app/chats"} component={Chats} />
        <Route path={"/app/agents"} component={Agents} />
        <Route path={"/app/skills"} component={Skills} />
        <Route path={"/app/automations"} component={Automations} />
        <Route path={"/app/deployments"} component={Deployments} />
        <Route path={"/app/terminal"} component={Terminal} />
        <Route path={"/app/profile"} component={Profile} />
        <Route path={"/app/settings"} component={WorkspaceSettings} />
        <Route path={"/app/billing"} component={Billing} />
        <Route path={"/app/status"} component={Status} />
        <Route path={"/app/more"} component={More} />
        <Route path={"/app/admin"} component={Admin} />
        <Route path={"/app/admin/notifications"} component={Admin} />
        <Route path={"/app/admin/database"} component={Admin} />
        <Route path={"/checkout"} component={Checkout} />
        <Route path={"/app/checkout"} component={Checkout} />
        <Route path={"/docs"} component={ApiDocs} />
        <Route path={"/docs/api"} component={ApiDocs} />
        <Route path={"/404"} component={NotFound} />
        <Route component={NotFound} />
      </Switch>
    </Suspense>
  );
}

const SupportBot = lazy(() => import("./components/SupportBot"));

/** The public Q&A widget is only mounted on the landing and docs pages. */
function PublicSupportBot() {
  const [location] = useLocation();
  if (!isSupportBotRoute(location)) return null;
  return (
    <Suspense fallback={null}>
      <SupportBot />
    </Suspense>
  );
}

let appPagesPrefetched = false;

function prefetchAppPages() {
  if (appPagesPrefetched) return;
  appPagesPrefetched = true;
  void Promise.allSettled([
    import("./pages/Chats"),
    import("./pages/Files"),
    import("./pages/Agents"),
    import("./pages/Automations"),
    import("./pages/Deployments"),
    import("./pages/Terminal"),
    import("./pages/WorkspaceSettings"),
    import("./pages/Profile"),
    import("./pages/Billing"),
    import("./pages/Status"),
    import("./pages/More"),
  ]);
}

function App() {
  const [location] = useLocation();
  const inApp = location.startsWith("/app");
  // Warm the chunks once after first paint so later /app navigation is instant.
  useEffect(() => {
    if (!inApp || appPagesPrefetched) return;
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(prefetchAppPages);
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(prefetchAppPages, 1500);
    return () => window.clearTimeout(timer);
  }, [inApp]);

  return (
    <ErrorBoundary>
      <ThemeProvider defaultTheme="light" switchable>
        <LanguageProvider>
          <TooltipProvider>
            <Toaster />
            <ReferralReferrerMirror />
            <Router />
            <PublicSupportBot />
            <Analytics />
          </TooltipProvider>
        </LanguageProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;
