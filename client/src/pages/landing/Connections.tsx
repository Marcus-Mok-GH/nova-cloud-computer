import React from "react";
import { Github, Inbox, Mail, Triangle } from "lucide-react";
import { useTranslation } from "@/contexts/LanguageContext";

/** The services the agent can work inside, as one quiet line. */
export default function Connections() {
  const { t } = useTranslation();
  const connectors = [
    {
      icon: Github,
      label: t("landing.connections.github"),
      note: t("landing.connections.github.note"),
    },
    {
      icon: Mail,
      label: t("landing.connections.gmail"),
      note: t("landing.connections.gmail.note"),
    },
    {
      icon: Triangle,
      label: t("landing.connections.vercel"),
      note: t("landing.connections.vercel.note"),
    },
    {
      icon: Inbox,
      label: t("landing.connections.inbox"),
      note: t("landing.connections.inbox.note"),
    },
  ];

  return (
    <section
      id="connections"
      aria-label={t("landing.connections.aria")}
      className="landing-connect wrap"
    >
      <p>{t("landing.connections.lead")}</p>
      <ul>
        {connectors.map(({ icon: Icon, label, note }) => (
          <li key={label}>
            <Icon aria-hidden="true" />
            <span>
              <strong>{label}</strong> {note}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
