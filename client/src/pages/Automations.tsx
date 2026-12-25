/** The Automations destination: describe a recurring job in plain language and review the ones already scheduled. */
import React from "react";
import DashboardLayout from "@/components/DashboardLayout";
import UserAutomationsCard from "@/components/UserAutomationsCard";

export default function Automations() {
  return (
    <DashboardLayout>
      <section className="relative mx-auto max-w-4xl px-4 py-6 md:px-6">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-primary/[0.045] to-transparent dark:from-primary/[0.07]" />
        <div className="rise-in relative">
          <UserAutomationsCard />
        </div>
      </section>
    </DashboardLayout>
  );
}
