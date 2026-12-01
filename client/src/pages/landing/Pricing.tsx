import React from "react";
import { useTranslation } from "@/contexts/LanguageContext";
import { CtaButton, useEnterNova } from "./shared";

const plans = ["free", "plus", "pro"] as const;
const topics = ["credits", "byok", "api"] as const;

export default function Pricing() {
  const { t } = useTranslation();
  const { isAuthenticated, enterNova } = useEnterNova();

  return (
    <section
      id="pricing"
      className="pricing-band"
      aria-labelledby="pricing-title"
    >
      <div className="wrap chapter">
        <header className="chapter-head">
          <p className="meta">
            <span aria-hidden="true">02 / </span>
            {t("landing.pricing.eyebrow")}
          </p>
          <div>
            <h2 id="pricing-title">{t("landing.pricing.title")}</h2>
            <p className="lede">{t("landing.pricing.body")}</p>
          </div>
        </header>

        <div className="prices">
          {plans.map(plan => (
            <article className="price" key={plan}>
              <h3 className="meta">
                {t(`landing.pricing.plans.${plan}.name`)}
              </h3>
              <strong>{t(`landing.pricing.plans.${plan}.price`)}</strong>
              <small>{t(`landing.pricing.plans.${plan}.period`)}</small>
              <ul role="list">
                <li>{t(`landing.pricing.plans.${plan}.feature1`)}</li>
                <li>{t(`landing.pricing.plans.${plan}.feature2`)}</li>
              </ul>
            </article>
          ))}
        </div>
        <p className="footnote">{t("landing.pricing.extra")}</p>

        <dl className="grid gap-x-8 sm:grid-cols-3">
          {topics.map(topic => (
            <div className="footnote" key={topic}>
              <dt className="font-semibold">
                {t(`landing.pricing.${topic}.title`)}
              </dt>
              <dd>{t(`landing.pricing.${topic}.body`)}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-x-8 gap-y-3">
          <p className="text-sm text-muted-foreground">
            {t("landing.pricing.note")}
          </p>
          <CtaButton
            label={
              isAuthenticated ? t("landing.cta.open") : t("landing.cta.get")
            }
            onClick={enterNova}
          />
        </div>
      </div>
    </section>
  );
}
