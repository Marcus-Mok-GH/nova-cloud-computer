import React from "react";
import { ArrowUpRight } from "lucide-react";
import { useTranslation } from "@/contexts/LanguageContext";

export default function DevCallout() {
  const { t } = useTranslation();

  return (
    <aside
      id="developers"
      className="wrap dev"
      aria-labelledby="developers-title"
    >
      <div>
        <p className="meta">{t("landing.dev.eyebrow")}</p>
        <h2 id="developers-title">{t("landing.dev.title")}</h2>
        <p>{t("landing.dev.body")}</p>
      </div>
      <div className="min-w-0 space-y-2 sm:shrink-0">
        <code dir="ltr" className="block text-xs [overflow-wrap:anywhere]">
          POST /api/v1/chat/completions
        </code>
        <a href="/docs/api" className="inline-flex items-center gap-1.5">
          {t("landing.dev.cta")}
          <ArrowUpRight
            className="size-4 shrink-0 rtl:-scale-x-100"
            aria-hidden="true"
          />
        </a>
      </div>
    </aside>
  );
}
