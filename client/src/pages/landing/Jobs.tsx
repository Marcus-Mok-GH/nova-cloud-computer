import React from "react";
import { useTranslation } from "@/contexts/LanguageContext";
import type { TranslationKey } from "@/i18n";

const jobs: ReadonlyArray<{
  id: string;
  title: TranslationKey;
  body: TranslationKey;
}> = [
  {
    id: "01",
    title: "landing.jobs.research.title",
    body: "landing.jobs.research.body",
  },
  {
    id: "02",
    title: "landing.jobs.document.title",
    body: "landing.jobs.document.body",
  },
  { id: "03", title: "landing.jobs.code.title", body: "landing.jobs.code.body" },
  {
    id: "04",
    title: "landing.jobs.inbox.title",
    body: "landing.jobs.inbox.body",
  },
  {
    id: "05",
    title: "landing.jobs.routine.title",
    body: "landing.jobs.routine.body",
  },
  { id: "06", title: "landing.jobs.ship.title", body: "landing.jobs.ship.body" },
];

/**
 * Concrete work to hand over. The promise in the hero is abstract, so this is
 * where a reader recognises their own task — before pricing asks them to pay.
 */
export default function Jobs() {
  const { t } = useTranslation();

  return (
    <div className="wrap">
      <section
        id="jobs"
        className="chapter"
        aria-labelledby="landing-jobs-title"
      >
        <header className="chapter-head" data-reveal>
          <p className="meta">
            <span aria-hidden="true">02 / </span>
            {t("landing.jobs.eyebrow")}
          </p>
          <div>
            <h2 id="landing-jobs-title">{t("landing.jobs.title")}</h2>
            <p className="lede">{t("landing.jobs.body")}</p>
          </div>
        </header>
        <ul className="landing-jobs-grid" data-reveal-group>
          {jobs.map(job => (
            <li key={job.id}>
              <span className="meta" aria-hidden="true">
                {job.id}
              </span>
              <h3>{t(job.title)}</h3>
              <p>{t(job.body)}</p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
