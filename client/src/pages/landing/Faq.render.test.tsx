import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { describe, expect, it } from "vitest";
import Faq from "./Faq";

/**
 * The public FAQ.
 *
 * Visitors should know what happens when their free trial ends: their work
 * is kept, and chats, tasks, and the terminal pause until they choose a plan.
 */
describe("the public FAQ", () => {
  it("asks what happens when the free trial ends", () => {
    const markup = renderToStaticMarkup(<Faq />);
    expect(markup).toContain("What happens when my free trial ends?");
  });

  it("explains that work is kept and removes the retired outage copy", () => {
    // The answer lives in a collapsed accordion, so the rendered markup does
    // not carry it. Assert the source copy explains that nothing is deleted
    // when the trial ends and no longer asks about the retired outage.
    const source = readFileSync(
      path.resolve(process.cwd(), "client/src/i18n/en.ts"),
      "utf8"
    );
    expect(source).toContain('"landing.faq.a7"');
    expect(source).toMatch(/Nothing is deleted/);
    expect(source).not.toContain("Was Nova down?");
  });
});
