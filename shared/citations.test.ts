import { describe, expect, it } from "vitest";
import {
  buildCitationsMessage,
  citationHost,
  citationsContextText,
  MAX_MESSAGE_CITATIONS,
  normalizeCitations,
  parseCitationsMessage,
} from "./citations";
import { CITATIONS_MESSAGE_PREFIX, INTERNAL_MESSAGE_PREFIXES } from "./const";

describe("normalizeCitations", () => {
  it("keeps web sources in first-sight order", () => {
    expect(
      normalizeCitations([
        { url: "https://nova.example/docs", title: "Nova docs" },
        { url: "https://exa.ai/blog", title: "Exa blog" },
      ])
    ).toEqual([
      { url: "https://nova.example/docs", title: "Nova docs" },
      { url: "https://exa.ai/blog", title: "Exa blog" },
    ]);
  });

  it("drops anything that is not an http(s) page", () => {
    expect(
      normalizeCitations([
        { url: "javascript:alert(1)", title: "Nope" },
        { url: "mailto:hi@example.com", title: "Nope" },
        { url: "ftp://example.com/file", title: "Nope" },
        { url: "  ", title: "Blank" },
        { title: "No url" },
        "https://example.com/bare-string",
        null,
      ])
    ).toEqual([]);
  });

  it("drops scheme-shaped values that do not parse to a host", () => {
    // A prefix check alone would store these and render a dead link.
    expect(
      normalizeCitations([
        { url: "https://", title: "Empty" },
        { url: "https://[", title: "Broken" },
        { url: "http://", title: "Empty" },
      ])
    ).toEqual([]);
  });

  it("trims and collapses the title, and tolerates a missing one", () => {
    expect(
      normalizeCitations([
        { url: "  https://a.example/x  ", title: "  A\n  beta\t" },
        { url: "https://b.example/y" },
      ])
    ).toEqual([
      { url: "https://a.example/x", title: "A beta" },
      { url: "https://b.example/y", title: "" },
    ]);
  });

  it("caps an overlong title so one page cannot bury the list", () => {
    const [citation] = normalizeCitations([
      { url: "https://a.example", title: "x".repeat(400) },
    ]);
    expect(citation.title.length).toBe(120);
    expect(citation.title.endsWith("…")).toBe(true);
  });

  it("deduplicates a source reported more than once", () => {
    expect(
      normalizeCitations([
        { url: "https://a.example", title: "A" },
        { url: "https://a.example", title: "A again" },
        { url: "https://b.example", title: "B" },
      ])
    ).toEqual([
      { url: "https://a.example", title: "A" },
      { url: "https://b.example", title: "B" },
    ]);
  });

  it("stops at the cap instead of storing an unbounded list", () => {
    const many = Array.from({ length: MAX_MESSAGE_CITATIONS + 10 }, (_, index) => ({
      url: `https://example.com/${index}`,
      title: `Page ${index}`,
    }));
    expect(normalizeCitations(many)).toHaveLength(MAX_MESSAGE_CITATIONS);
  });

  it("reads nothing out of a non-array value", () => {
    expect(normalizeCitations("https://a.example")).toEqual([]);
    expect(normalizeCitations(undefined)).toEqual([]);
    expect(normalizeCitations({ url: "https://a.example" })).toEqual([]);
  });
});

describe("citationHost", () => {
  it("labels a source by its host, falling back to the raw value", () => {
    expect(citationHost("https://docs.example.com/a/b")).toBe(
      "docs.example.com"
    );
    expect(citationHost("not a url")).toBe("not a url");
  });
});

describe("the citations ledger row", () => {
  const citations = [
    { url: "https://nova.example/docs", title: "Nova docs" },
    { url: "https://exa.ai/blog", title: "Exa blog" },
  ];

  it("round-trips through the row it is persisted as", () => {
    const row = buildCitationsMessage(42, citations);
    expect(row.startsWith(CITATIONS_MESSAGE_PREFIX)).toBe(true);
    expect(parseCitationsMessage(row)).toEqual({ replyId: 42, citations });
  });

  it("is an internal row the client hides from chat text", () => {
    expect(INTERNAL_MESSAGE_PREFIXES).toContain(CITATIONS_MESSAGE_PREFIX);
  });

  it("writes only the sources that survive validation", () => {
    const row = buildCitationsMessage(7, [
      { url: "https://nova.example/docs", title: "Nova docs" },
      { url: "javascript:alert(1)", title: "Nope" },
    ]);
    expect(parseCitationsMessage(row)).toEqual({
      replyId: 7,
      citations: [{ url: "https://nova.example/docs", title: "Nova docs" }],
    });
  });

  it("ignores rows that are not citations at all", () => {
    expect(parseCitationsMessage("Hello!")).toBeNull();
    expect(parseCitationsMessage(`${CITATIONS_MESSAGE_PREFIX}not json`)).toBeNull();
    expect(parseCitationsMessage(`${CITATIONS_MESSAGE_PREFIX}[]`)).toBeNull();
    expect(
      parseCitationsMessage(
        `${CITATIONS_MESSAGE_PREFIX}${JSON.stringify([{ url: "https://a.example" }])}`
      )
    ).toBeNull();
    // No reply id: never guess an owner from position.
    expect(
      parseCitationsMessage(
        `${CITATIONS_MESSAGE_PREFIX}${JSON.stringify({ citations })}`
      )
    ).toBeNull();
    expect(
      parseCitationsMessage(
        `${CITATIONS_MESSAGE_PREFIX}${JSON.stringify({ replyId: 0, citations })}`
      )
    ).toBeNull();
    expect(
      parseCitationsMessage(
        `${CITATIONS_MESSAGE_PREFIX}${JSON.stringify({ replyId: "2", citations })}`
      )
    ).toBeNull();
  });
});

describe("citationsContextText", () => {
  it("numbers the sources so a follow-up can resolve them", () => {
    expect(
      citationsContextText([
        { url: "https://nova.example/docs", title: "Nova docs" },
        { url: "https://exa.ai/blog", title: "" },
      ])
    ).toBe(
      "Sources consulted for that reply:\n" +
        "1. Nova docs - https://nova.example/docs\n" +
        "2. exa.ai - https://exa.ai/blog"
    );
  });

  it("is empty when nothing was cited", () => {
    expect(citationsContextText([])).toBe("");
    expect(
      citationsContextText([{ url: "javascript:alert(1)", title: "Nope" }])
    ).toBe("");
  });
});
