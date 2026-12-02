import React, { useState } from "react";
import { useTranslation } from "@/contexts/LanguageContext";
import type { TranslationKey } from "@/i18n";

type View = {
  id: string;
  eyebrow: TranslationKey;
  title: TranslationKey;
  body: TranslationKey;
  label: TranslationKey;
  alt: TranslationKey;
  src: string;
};

const views: ReadonlyArray<View> = [
  {
    id: "agent",
    eyebrow: "landing.agent.eyebrow",
    title: "landing.agent.title",
    body: "landing.agent.body",
    label: "landing.capture.agent.label",
    alt: "landing.capture.agent.alt",
    src: "/landing/workspace-chat.png",
  },
  {
    id: "workspace",
    eyebrow: "landing.workspace.eyebrow",
    title: "landing.workspace.title",
    body: "landing.workspace.body",
    label: "landing.capture.files.label",
    alt: "landing.capture.files.alt",
    src: "/landing/workspace-files.png",
  },
  {
    id: "automations",
    eyebrow: "landing.automations.eyebrow",
    title: "landing.automations.title",
    body: "landing.automations.body",
    label: "landing.capture.automations.label",
    alt: "landing.capture.automations.alt",
    src: "/landing/workspace-automations.png",
  },
];

/** One dark product stage with three real screens, chosen by the visitor. */
export default function ProductTour() {
  const { t } = useTranslation();
  const [active, setActive] = useState(0);
  const view = views[active];
  const index = String(active + 1).padStart(2, "0");
  const trustPoints: ReadonlyArray<TranslationKey> = [
    "landing.channels.trust.storage",
    "landing.channels.trust.execution",
    "landing.channels.trust.byok",
  ];

  return (
    <section
      id="product"
      className="landing-stage wrap"
      aria-label={t("landing.product.title")}
    >
      <header className="landing-stage-header">
        <p className="meta">
          <span className="landing-stage-mark" aria-hidden="true">
            ✦
          </span>
          {t("landing.product.eyebrow")}
        </p>
        <p className="meta" aria-hidden="true">
          {index} / 03
        </p>
      </header>
      <div className="landing-stage-body">
        <div className="landing-stage-copy" aria-live="polite">
          <p className="meta">
            {index} / {t(view.eyebrow)}
          </p>
          <h2 id="landing-tour-title">{t(view.title)}</h2>
          <p>{t(view.body)}</p>
          <p className="landing-result">
            <span aria-hidden="true">↳</span> {t(view.label)}
          </p>
        </div>
        <figure className="landing-stage-image">
          <img
            src={view.src}
            alt={t(view.alt)}
            width="1100"
            height="760"
            loading={active === 0 ? "eager" : "lazy"}
            decoding="async"
          />
        </figure>
      </div>
      <div
        className="landing-stage-tabs"
        role="group"
        aria-label={t("landing.product.eyebrow")}
      >
        {views.map((item, itemIndex) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={itemIndex === active}
            onClick={() => setActive(itemIndex)}
          >
            {t(item.eyebrow)}
            <span aria-hidden="true">
              {String(itemIndex + 1).padStart(2, "0")}
            </span>
          </button>
        ))}
      </div>
      <ul className="landing-stage-trust">
        {trustPoints.map(key => (
          <li key={key}>{t(key)}</li>
        ))}
      </ul>
    </section>
  );
}
