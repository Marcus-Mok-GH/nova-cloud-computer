import React from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "@/contexts/LanguageContext";

/**
 * The Dev ops panel: which database is serving, how each failover hop is
 * doing, and whether the main-to-standby logical-replication streams are
 * live. Renders as a card on the admin console's database tab - the plan
 * menu's developer-only Dev row jumps straight here. Structural shapes of
 * the two admin queries, kept local so the derivation is testable without
 * the tRPC client.
 */
export type DevStatusData = {
  activeBackend?: string;
  backends?: Array<{ backend?: string; down?: boolean }>;
} | null | undefined;

export type DevReplicationData = {
  streams?: Array<{
    slot?: string;
    applicationName?: string | null;
    state?: string | null;
    active?: boolean;
    lag?: string | null;
  }>;
  readError?: string | null;
} | null | undefined;

export type DevStatusView = {
  serving: string | null;
  health: Array<{ name: string; up: boolean }>;
  streams: Array<{
    key: string;
    name: string;
    slot: string | null;
    state: string | null;
    lag: string | null;
  }>;
  note: string | null;
};

/** Pure rows for the panel body - unit-tested without a DOM. */
export function devStatusView(
  status: DevStatusData,
  replication: DevReplicationData
): DevStatusView {
  return {
    serving: status?.activeBackend ?? null,
    health: (status?.backends ?? []).map(backend => ({
      name: backend.backend ?? "?",
      up: !backend.down,
    })),
    streams: (replication?.streams ?? []).map(stream => {
      const slot = stream.slot ?? stream.applicationName ?? "unknown";
      const name = stream.applicationName ?? slot;
      return {
        key: slot,
        name,
        // The subscription name leads; the slot rides underneath when both exist.
        slot: stream.applicationName ? slot : null,
        // A slot with no walsender is not replicating whatever it once did.
        state: stream.active ? (stream.state ?? null) : null,
        lag: stream.lag ?? null,
      };
    }),
    note: replication?.readError ?? null,
  };
}

type QueryLike<T> = { data?: T; isError?: boolean };

/**
 * The panel body. A plain presentational component - the hosting card on the
 * admin page owns the queries (and their refetch cadence), so a render test
 * can mount this directly with fixtures.
 */
export function DevStatusPanel({
  status,
  replication,
}: {
  status: QueryLike<DevStatusData>;
  replication: QueryLike<DevReplicationData>;
}) {
  const { t } = useTranslation();
  const view = devStatusView(status.data, replication.data);

  const loadingRow = (
    <p className="flex items-center gap-1.5 text-muted-foreground">
      <Loader2 className="size-3.5 animate-spin" />
      {t("layout.dev.loading")}
    </p>
  );
  const errorRow = (
    <p className="text-red-600 dark:text-red-400">{t("layout.dev.error")}</p>
  );

  return (
    <div className="space-y-3 text-sm">
      {/* Serving + health come from the in-memory routing view: reading it
          never dials a hop, so rendering the card cannot wake a suspended
          compute. Both sections share one gate so they appear together. */}
      {status.isError ? (
        errorRow
      ) : !status.data ? (
        loadingRow
      ) : (
        <>
          <section>
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-muted-foreground">
              {t("layout.dev.serving")}
            </p>
            <p
              className="mt-1 font-mono font-bold text-primary"
              data-testid="dev-serving"
            >
              {view.serving}
            </p>
          </section>
          <section>
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-muted-foreground">
              {t("layout.dev.health")}
            </p>
            <ul className="mt-1 space-y-1">
              {view.health.map(row => (
                <li
                  key={row.name}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="truncate font-mono text-muted-foreground">
                    {row.name}
                  </span>
                  <span
                    className={
                      row.up
                        ? "text-emerald-700 dark:text-emerald-400"
                        : "text-red-600 dark:text-red-400"
                    }
                  >
                    {row.up ? t("layout.dev.up") : t("layout.dev.down")}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}

      <section>
        <p className="text-xs font-bold uppercase tracking-[0.14em] text-muted-foreground">
          {t("layout.dev.replication")}
        </p>
        {replication.isError ? (
          <div className="mt-1">{errorRow}</div>
        ) : !replication.data ? (
          <div className="mt-1">{loadingRow}</div>
        ) : (
          <>
            {view.streams.length === 0 ? (
              <p className="mt-1 text-muted-foreground">
                {t("layout.dev.noStreams")}
              </p>
            ) : (
              <ul className="mt-1 space-y-2">
                {view.streams.map(stream => {
                  const stateClass =
                    stream.state === "streaming"
                      ? "text-emerald-700 dark:text-emerald-400"
                      : stream.state
                        ? "text-muted-foreground"
                        : "text-red-600 dark:text-red-400";
                  return (
                    <li key={stream.key}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium text-foreground">
                          {stream.name}
                        </span>
                        <span className={`shrink-0 font-mono ${stateClass}`}>
                          {stream.state ?? t("layout.dev.off")}
                        </span>
                      </div>
                      {(stream.slot || stream.lag) && (
                        <p className="truncate font-mono text-xs text-muted-foreground">
                          {[stream.slot, stream.lag]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {view.note && (
              <p className="mt-1.5 break-words font-mono text-xs text-muted-foreground">
                {view.note}
              </p>
            )}
          </>
        )}
      </section>
    </div>
  );
}
