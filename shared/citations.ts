/**
 * The web sources one turn consulted, persisted beneath the reply they belong
 * to as an internal ledger row. A run consults the live web in two places:
 * `research_web` (an Exa deep research report with its own numbered source
 * list) and `browse` (a page the agent opened). The run collects both as it
 * works, and the web chat reads the row back to render them as a collapsible
 * list under that reply - so every citation the turn gathered stays one click
 * away in the message the user actually reads, without being pasted into the
 * reply text itself.
 *
 * Telegram and email have no such surface, so those channels keep the inline
 * block at the bottom of the reply instead (see `server/citations.ts`).
 *
 * This shared module is the single definition of the row for both sides: the
 * server builds it and the client parses it with the identical normalization,
 * so a row cannot be interpreted differently depending on who reads it.
 */

import { CITATIONS_MESSAGE_PREFIX } from "./const";

/** One cited page: the address the reader opens and the title it is shown by. */
export type MessageCitation = { url: string; title: string };

/**
 * Most sources one turn may list. A deep research report can carry dozens of
 * grounding sources; past this the row would bloat the ledger poll without
 * telling the reader anything more than the strongest sources already do.
 */
export const MAX_MESSAGE_CITATIONS = 40;

/** Longest title kept whole, so one page title cannot bury the rest. */
const MAX_TITLE_CHARS = 120;

/** Longest URL kept. A longer value is dropped rather than truncated. */
const MAX_URL_CHARS = 2_048;

/**
 * The host a citation is shown by, e.g. `example.com`. Falls back to the raw
 * value when it is not a parseable URL, so a label always exists.
 */
export function citationHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/**
 * Normalizes whatever a tool reported into the stored list: http(s) URLs only
 * (a ledger row must never be able to put a `javascript:` target behind a
 * link), trimmed, de-duplicated by URL in first-sight order, capped at
 * MAX_MESSAGE_CITATIONS entries. Anything unusable - a missing field,
 * non-strings, a blank or non-web URL - is dropped rather than stored, and
 * callers treat an empty result as "nothing cited".
 */
export function normalizeCitations(value: unknown): MessageCitation[] {
  const items = Array.isArray(value) ? value : [];
  const seen = new Set<string>();
  const citations: MessageCitation[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as { url?: unknown; title?: unknown };
    if (typeof candidate.url !== "string") continue;
    const url = candidate.url.trim();
    if (!url || url.length > MAX_URL_CHARS) continue;
    if (!/^https?:\/\//i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    const rawTitle =
      typeof candidate.title === "string" ? candidate.title : "";
    const title = rawTitle.replace(/\s+/g, " ").trim();
    citations.push({
      url,
      title:
        title.length > MAX_TITLE_CHARS
          ? `${title.slice(0, MAX_TITLE_CHARS - 1)}…`
          : title,
    });
    if (citations.length >= MAX_MESSAGE_CITATIONS) break;
  }
  return citations;
}

/** Builds the internal ledger row a turn's sources are persisted as. */
export function buildCitationsMessage(citations: MessageCitation[]): string {
  return `${CITATIONS_MESSAGE_PREFIX}${JSON.stringify(
    normalizeCitations(citations)
  )}`;
}

/** Parses a ledger row back into its sources; null when it is not a valid one. */
export function parseCitationsMessage(
  content: string
): MessageCitation[] | null {
  if (!content.startsWith(CITATIONS_MESSAGE_PREFIX)) return null;
  try {
    const parsed = JSON.parse(
      content.slice(CITATIONS_MESSAGE_PREFIX.length)
    ) as unknown;
    const citations = normalizeCitations(parsed);
    return citations.length ? citations : null;
  } catch {
    return null;
  }
}
