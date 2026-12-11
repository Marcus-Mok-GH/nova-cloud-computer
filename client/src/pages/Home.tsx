import React from "react";
import { parseReferrerIdFromSearch } from "@shared/referral";
import { useTranslation } from "@/contexts/LanguageContext";
import { useLandingReveal } from "@/hooks/useLandingReveal";
import LandingNav from "./landing/LandingNav";
import Hero from "./landing/Hero";
import ProductTour from "./landing/ProductTour";
import Connections from "./landing/Connections";
import HowItWorks from "./landing/HowItWorks";
import Jobs from "./landing/Jobs";
import Pricing from "./landing/Pricing";
import Faq from "./landing/Faq";
import DevCallout from "./landing/DevCallout";
import SiteFooter from "./landing/SiteFooter";

/**
 * The public landing page. Each section lives in its own component under
 * `landing/`; this file only sets the order and the shared shell.
 */
export default function Home() {
  const { t } = useTranslation();
  useLandingReveal();
  // A referral link lands here with `?ref=<id>`: mirror it (App-level) and
  // show a thin banner so the visitor can see the link did its job.
  const referred = parseReferrerIdFromSearch(typeof window === "undefined" ? "" : window.location.search) !== null;

  return (
    <div id="top" className="landing-shell min-h-dvh overflow-x-clip">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:start-4 focus:top-4 focus:z-50 focus:rounded-full focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-primary-foreground"
      >
        {t("landing.skipToContent")}
      </a>
      {referred ? (
        <div className="border-b border-primary/20 bg-primary/10 px-4 py-2 text-center text-xs font-medium text-card-foreground">
          {t("referral.landingBanner")}
        </div>
      ) : null}
      <LandingNav />
      <main id="main">
        <Hero />
        <ProductTour />
        <Connections />
        <HowItWorks />
        <Jobs />
        <Pricing />
        <Faq />
        <DevCallout />
      </main>
      <SiteFooter />
    </div>
  );
}
