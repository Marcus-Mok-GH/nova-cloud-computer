import React from "react";
import { useTranslation } from "@/contexts/LanguageContext";

/** Three steps from request to result, then the places Nova can be reached. */
export default function HowItWorks() {
  const { t } = useTranslation();
  const steps = [
    { title: t("landing.steps.one.title"), body: t("landing.steps.one.body") },
    { title: t("landing.steps.two.title"), body: t("landing.steps.two.body") },
    {
      title: t("landing.steps.three.title"),
      body: t("landing.steps.three.body"),
    },
  ];
  const channels = [
    {
      title: t("landing.channels.browser.title"),
      body: t("landing.channels.browser.body"),
    },
    {
      title: t("landing.channels.telegram.title"),
      body: t("landing.channels.telegram.body"),
    },
    {
      title: t("landing.channels.email.title"),
      body: t("landing.channels.email.body"),
    },
  ];

  return (
    <div className="wrap">
      <section
        id="how-it-works"
        className="chapter"
        aria-labelledby="landing-steps-title"
      >
        <header className="chapter-head" data-reveal>
          <p className="meta">
            <span aria-hidden="true">01 / </span>
            {t("landing.steps.eyebrow")}
          </p>
          <div>
            <h2 id="landing-steps-title">{t("landing.steps.title")}</h2>
            <p className="lede">{t("landing.steps.body")}</p>
          </div>
        </header>
        <ol className="landing-steps" data-reveal-group>
          {steps.map((step, index) => (
            <li key={step.title}>
              <span className="meta" aria-hidden="true">
                {String(index + 1).padStart(2, "0")}
              </span>
              <h3>{step.title}</h3>
              <p>{step.body}</p>
            </li>
          ))}
        </ol>
      </section>
      <section
        id="channels"
        className="landing-channels"
        aria-labelledby="landing-channels-title"
        data-reveal
      >
        <div>
          <p className="meta">{t("landing.channels.eyebrow")}</p>
          <h2 id="landing-channels-title">{t("landing.channels.title")}</h2>
          <p>{t("landing.channels.body")}</p>
        </div>
        <dl>
          {channels.map(channel => (
            <div key={channel.title}>
              <dt>{channel.title}</dt>
              <dd>{channel.body}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}
