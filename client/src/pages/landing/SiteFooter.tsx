import React from "react";
import { useTranslation } from "@/contexts/LanguageContext";
import type { TranslationKey } from "@/i18n";
import { CtaButton, landingAnchors, useEnterNova } from "./shared";

const linkGroups = [
  { titleKey: "landing.footer.product", links: landingAnchors },
  {
    titleKey: "landing.footer.workspace",
    links: [
      { href: "/app", key: "nav.overview" },
      { href: "/app/files", key: "nav.files" },
      { href: "/app/chats", key: "nav.chats" },
      { href: "/app/terminal", key: "nav.terminal" },
      { href: "/app/status", key: "nav.status" },
    ],
  },
  {
    titleKey: "landing.footer.resources",
    links: [
      { href: "/docs/api", key: "landing.nav.apiDocs" },
      { href: "/sign-in", key: "layout.signIn" },
    ],
  },
] as const satisfies ReadonlyArray<{
  titleKey: TranslationKey;
  links: ReadonlyArray<{ href: string; key: TranslationKey }>;
}>;

export default function SiteFooter() {
  const { t } = useTranslation();
  const { isAuthenticated, enterNova } = useEnterNova();

  return (
    <footer id="footer" className="footer">
      <div className="wrap footer-main">
        <div>
          <p className="meta">Nova Cloud Computer</p>
          <h2>{t("landing.footer.cta.title")}</h2>
        </div>
        <CtaButton
          label={isAuthenticated ? t("landing.cta.open") : t("landing.cta.get")}
          onClick={enterNova}
        />
      </div>
      <div className="wrap footer-bottom">
        <div>
          <a href="#top" className="font-semibold">
            Nova
          </a>
          <p>{t("landing.footer.tagline")}</p>
        </div>
        <nav aria-label={t("landing.footer.resources")}>
          {linkGroups.map(group => (
            <ul
              key={group.titleKey}
              role="list"
              aria-label={t(group.titleKey)}
              className="flex flex-wrap gap-x-4 gap-y-2"
            >
              {group.links.map(link => (
                <li key={link.href}>
                  <a href={link.href}>{t(link.key)}</a>
                </li>
              ))}
            </ul>
          ))}
        </nav>
      </div>
    </footer>
  );
}
