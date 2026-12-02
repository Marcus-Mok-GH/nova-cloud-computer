import React from "react";
import { useTranslation } from "@/contexts/LanguageContext";
import { CtaButton, useEnterNova } from "./shared";

/** Opening statement: what Nova is, one action, and a path into the tour. */
export default function Hero() {
  const { t } = useTranslation();
  const { isAuthenticated, enterNova } = useEnterNova();

  return (
    <section className="landing-intro wrap" aria-labelledby="landing-title">
      <div>
        <p className="meta landing-kicker">{t("landing.hero.eyebrow")}</p>
        <h1 id="landing-title">{t("landing.hero.title")}</h1>
      </div>
      <div className="landing-intro-aside">
        <p className="lede">{t("landing.hero.body")}</p>
        <ul className="landing-intro-points">
          <li>{t("landing.hero.bullet1")}</li>
          <li>{t("landing.hero.bullet2")}</li>
        </ul>
        <div className="landing-intro-actions">
          <CtaButton
            label={
              isAuthenticated ? t("landing.cta.open") : t("landing.cta.get")
            }
            onClick={enterNova}
          />
          <a href="#product" className="landing-text-link">
            {t("landing.hero.secondary")} <span aria-hidden="true">↓</span>
          </a>
        </div>
      </div>
    </section>
  );
}
