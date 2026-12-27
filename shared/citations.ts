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
 * The row names the reply it belongs to (`replyId`), so its sources stay with
 * that reply even if another turn's message lands between the two writes - a
 * reader that only went by position would attach them to whatever reply came
 * next, or drop them at the next user message.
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
 * link - and a scheme prefix alone is not enough, since `https://` or
 * `https://[` would store a link that goes nowhere), trimmed,
 * de-duplicated by URL in first-sight order, capped at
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
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (!parsed.hostname) continue;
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
/** One turn's sources, bound to the persisted reply that gathered them. */
export type CitationsRecord = {
  /** Ledger id of the reply these sources belong to. */
  replyId: number;
  citations: MessageCitation[];
};

/**
 * Builds the internal ledger row a turn's sources are persisted as. The row
 * carries the reply's id so the client can attach the list to that reply
 * wherever the row lands in the ledger, not just when it is the row directly
 * beneath it.
 */
export function buildCitationsMessage(
  replyId: number,
  citations: MessageCitation[]
): string {
  return `${CITATIONS_MESSAGE_PREFIX}${JSON.stringify({
    replyId,
    citations: normalizeCitations(citations),
  })}`;
}

/**
 * Parses a ledger row back into its sources and the reply they belong to;
 * null when it is not a valid one. A row with no usable reply id - written by
 * an older build, or hand-shaped - parses to null rather than guessing an
 * owner from position: attaching a list to the wrong reply is worse than not
 * showing it.
 */
export function parseCitationsMessage(content: string): CitationsRecord | null {
  if (!content.startsWith(CITATIONS_MESSAGE_PREFIX)) return null;
  try {
    const parsed = JSON.parse(
      content.slice(CITATIONS_MESSAGE_PREFIX.length)
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const { replyId, citations } = parsed as {
      replyId?: unknown;
      citations?: unknown;
    };
    if (typeof replyId !== "number" || !Number.isInteger(replyId) || replyId <= 0)
      return null;
    const sources = normalizeCitations(citations);
    return sources.length ? { replyId, citations: sources } : null;
  } catch {
    return null;
  }
}

/**
 * The sources as plain text for a later model turn, numbered so the model can
 * resolve a follow-up like "open citation 2" back to its URL. Rendered from
 * the same normalized list the client shows, so the numbers match the
 * collapsible the reader sees.
 */
export function citationsContextText(citations: MessageCitation[]): string {
  const sources = normalizeCitations(citations);
  if (!sources.length) return "";
  const lines = sources.map((citation, index) => {
    const title = citation.title || citationHost(citation.url);
    return `${index + 1}. ${title} - ${citation.url}`;
  });
  return `Sources consulted for that reply:\n${lines.join("\n")}`;
}
