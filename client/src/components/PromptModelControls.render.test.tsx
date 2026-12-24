import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChatModel } from "@shared/models";
import { PromptModelControls } from "./PromptModelControls";

const models = [
  { id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash 1017", tier: "pro" },
  { id: "nova-lite", label: "Nova Lite", tier: "free" },
] as unknown as ChatModel[];

function renderControls() {
  return renderToStaticMarkup(
    <PromptModelControls
      models={models}
      plan="paid"
      selectedModelId="deepseek-v4.1-flash"
      selectedEffortId="auto"
      onModelChange={() => {}}
      onEffortChange={() => {}}
    />
  );
}

describe("PromptModelControls", () => {
  it("shows an effort menu on the reasoning-capable Grok 4.7 model", () => {
    const html = renderToStaticMarkup(
      <PromptModelControls
        models={
          [
            {
              id: "grok-4.7",
              label: "Grok 4.7",
              tier: "plus",
              efforts: ["auto", "low", "medium", "high", "max"],
            },
          ] as unknown as ChatModel[]
        }
        plan="plus"
        selectedModelId="grok-4.7"
        selectedEffortId="auto"
        onModelChange={() => {}}
        onEffortChange={() => {}}
      />
    );
    expect(html).toContain('aria-label="Choose effort"');
    expect(html).not.toContain('aria-label="Effort fixed"');
  });

  it("adapts the effort menu to Nova Plus, whose Kimi route has no medium level", () => {
    const novaPlus = {
      id: "nova-plus",
      label: "Nova Plus",
      tier: "plus",
      upstreamModel: "moonshotai/kimi-k3.1-pro",
      efforts: ["auto", "low", "high", "max"],
    } as unknown as ChatModel;
    // A stale medium selection (picked while another model was chosen)
    // displays as the effective level for this model: auto.
    const stale = renderToStaticMarkup(
      <PromptModelControls
        models={[novaPlus]}
        plan="plus"
        selectedModelId="nova-plus"
        selectedEffortId="medium"
        onModelChange={() => {}}
        onEffortChange={() => {}}
      />
    );
    expect(stale).toContain('aria-label="Choose effort"');
    expect(stale).toContain(">Auto<");
    expect(stale).not.toContain(">Medium<");
    // A level Nova Plus does offer shows as itself.
    const maxed = renderToStaticMarkup(
      <PromptModelControls
        models={[novaPlus]}
        plan="plus"
        selectedModelId="nova-plus"
        selectedEffortId="max"
        onModelChange={() => {}}
        onEffortChange={() => {}}
      />
    );
    expect(maxed).toContain(">Max<");
  });

  it("fixes the effort at auto for a model whose route takes no reasoning field", () => {
    const html = renderToStaticMarkup(
      <PromptModelControls
        models={[
          {
            id: "apinex-model",
            label: "APInex Model",
            tier: "pro",
            upstreamModel: "free/gemini-4-hydrogen",
            efforts: ["auto", "low", "medium", "high", "max"],
          },
        ] as unknown as ChatModel[]}
        plan="paid"
        selectedModelId="apinex-model"
        selectedEffortId="high"
        onModelChange={() => {}}
        onEffortChange={() => {}}
      />
    );
    // The upstream cap reduces the offered levels to auto alone, whatever
    // the entry declares, and the stale high displays as auto.
    expect(html).toContain('aria-label="Effort fixed"');
    expect(html).toContain(">Auto<");
    expect(html).not.toContain(">High<");
  });

  it("caps a long model label with truncation instead of letting it stretch", () => {
    const html = renderControls();
    // The label span: growth capped at 8rem, shrinkable, ellipsized.
    expect(html).toContain("max-w-[8rem] min-w-0 truncate");
    // The trigger and the control group must be able to shrink below their
    // content floor on narrow viewports, or the row overflows the composer.
    expect(html).toContain("inline-flex h-8 min-w-0 items-center");
    expect(html).toContain('class="flex min-w-0 items-center gap-2"');
    // The full label still reaches the DOM; the cap does the clipping.
    expect(html).toContain("DeepSeek V4.1 Flash 1017");
  });
});
