import React from "react";
import { useTranslation } from "@/contexts/LanguageContext";
import { SUPPORT_EMAIL } from "@shared/const";

const questions = [1, 2, 3, 4, 5, 6, 7, 8] as const;

export default function Faq() {
  const { t } = useTranslation();

  return (
    <section id="faq" className="wrap chapter faq" aria-labelledby="faq-title">
      <div>
        <p className="meta">
          <span aria-hidden="true">04 / </span>
          {t("landing.faq.eyebrow")}
        </p>
        <h2 id="faq-title">{t("landing.faq.title")}</h2>
      </div>
      <div>
        {questions.map(question => (
          <details key={question} name="landing-faq">
            <summary>{t(`landing.faq.q${question}`)}</summary>
            <p>{t(`landing.faq.a${question}`, { email: SUPPORT_EMAIL })}</p>
          </details>
        ))}
      </div>
    </section>
  );
}
