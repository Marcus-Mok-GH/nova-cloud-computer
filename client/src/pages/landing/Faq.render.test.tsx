import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it } from "vitest";
import Faq from "./Faq";

/**
 * The public FAQ.
 *
 * The storage upgrade is answered here rather than left for the support bot
 * alone: the landing page is not gated during an outage, so it is the page a
 * visitor actually reads.
 */
describe("the public FAQ", () => {
  it("asks why Nova was down", () => {
    const markup = renderToStaticMarkup(<Faq />);
    expect(markup).toContain("Was Nova down?");
  });

  it("answers it without promising a credit balance", () => {
    // The answer lives in a collapsed accordion, so the rendered markup does
    // not carry it. Assert the copy itself: usage is never banked, so a
    // visitor cannot be told to expect compensation credits.
    const source = readFileSync(
      path.resolve(process.cwd(), "client/src/i18n/en.ts"),
      "utf8"
    );
    expect(source).toContain('"landing.faq.a7"');
    expect(source).toMatch(/never credited, banked, or refunded/);
    expect(source).not.toMatch(/1,000 credits/);
  });
});
