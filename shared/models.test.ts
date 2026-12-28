import { describe, expect, it } from "vitest";
import {
  CHAT_EFFORT_OPTIONS,
  DEFAULT_CHAT_MODELS,
  effortLevelsForUpstreamModel,
  effortOptionsForModel,
  effortOptionsForModelId,
  getChatModelById,
  getChatModels,
  modelIsUnlocked,
  toPublicChatModel,
  toPublicChatModels,
  FREE_CHAT_MODEL_ID,
} from "./models";
import { PUBLIC_CHAT_MODELS } from "./publicModels";

describe("shared model catalogue - effort options", () => {
  it("gives the built-in Nova models the full depth range", () => {
    const models = getChatModels();
    const lite = getChatModelById(FREE_CHAT_MODEL_ID, models)!;
    const pro = getChatModelById("nova-ultra", models)!;
    expect(lite.efforts).toEqual(CHAT_EFFORT_OPTIONS);
    expect(pro.efforts).toEqual(CHAT_EFFORT_OPTIONS);
  });

  it("never exposes gateway upstream ids in the public catalogue shape", () => {
    // The client must not learn which upstream model sits behind a Nova
    // entry (Nova Plus included): the public projection drops the routing
    // id while keeping the already-capped effort list.
    const plus = getChatModelById("nova-plus")!;
    const publicPlus = toPublicChatModel(plus);
    expect(publicPlus).not.toHaveProperty("upstreamModel");
    expect(publicPlus.efforts).toEqual(["auto", "low", "high", "max"]);
    expect(publicPlus.label).toBe("Nova Plus");
    for (const model of toPublicChatModels(getChatModels())) {
      expect(model).not.toHaveProperty("upstreamModel");
      expect(model.id).toBeTruthy();
      expect(model.label).toBeTruthy();
    }
    // Public copy must not name the upstream behind Nova Plus either.
    expect(plus.description).not.toMatch(/moonshot|kimi/i);
  });

  it("offers GLM 5.3 Flash (Plus) and Subq Savant 1.5 (Pro) without Free labels", () => {
    const glm = getChatModelById("glm-5.3-flash")!;
    expect(glm.label).toBe("GLM 5.3 Flash");
    expect(glm.tier).toBe("plus");
    // The provider alias keeps its "Free" suffix server-side only; the
    // public projection shows the plain name with no Free label anywhere.
    expect(glm.upstreamModel).toBe("glm-5.3-flash-free");
    const publicGlm = toPublicChatModel(glm);
    expect(publicGlm.label).not.toMatch(/free/i);
    expect(publicGlm.description).not.toMatch(/glm-5\.3-flash-free/i);
    expect(modelIsUnlocked(glm.tier, "free")).toBe(false);
    expect(modelIsUnlocked(glm.tier, "plus")).toBe(true);

    const savant = getChatModelById("subq-savant-1.5")!;
    expect(savant.label).toBe("Subq Savant 1.5");
    expect(savant.tier).toBe("pro");
    expect(savant.upstreamModel).toBe("subq-savant-1.5");
    expect(modelIsUnlocked(savant.tier, "free")).toBe(false);
    expect(modelIsUnlocked(savant.tier, "plus")).toBe(false);
    expect(modelIsUnlocked(savant.tier, "pro")).toBe(true);
    // Always-reasoning upstream accepting low/high/max: exactly those
    // levels (plus auto), in both catalogue views — never medium.
    expect(savant.efforts).toEqual(["auto", "low", "high", "max"]);
    expect(toPublicChatModel(savant).efforts).toEqual(["auto", "low", "high", "max"]);
    expect(effortOptionsForModelId("subq-savant-1.5")).toEqual(["auto", "low", "high", "max"]);
    expect(effortLevelsForUpstreamModel("subq-savant-1.5")).toEqual(["auto", "low", "high", "max"]);
    // GLM keeps the full reasoning ladder on its NaraRouter route.
    expect(glm.efforts).toEqual(CHAT_EFFORT_OPTIONS);
    expect(effortLevelsForUpstreamModel("glm-5.3-flash-free")).toEqual(
      CHAT_EFFORT_OPTIONS
    );
    const pub = PUBLIC_CHAT_MODELS.find(model => model.id === "glm-5.3-flash")!;
    expect(pub.label).toBe("GLM 5.3 Flash");
    expect(pub.tier).toBe("plus");
    expect(pub).not.toHaveProperty("upstreamModel");
    const pubSavant = PUBLIC_CHAT_MODELS.find(model => model.id === "subq-savant-1.5")!;
    expect(pubSavant.tier).toBe("pro");
    expect(pubSavant.efforts).toEqual(["auto", "low", "high", "max"]);
  });

  it("serves Claude Opus 5.5 and Sonnet 5.6 (both Pro) through LLMFlux, auto-only", () => {
    const opus = getChatModelById("claude-opus-5-5")!;
    expect(opus.label).toBe("Claude Opus 5.5");
    expect(opus.tier).toBe("pro");
    expect(opus.upstreamModel).toBe("claude-opus-5-5");
    const sonnet = getChatModelById("claude-sonnet-5-6")!;
    expect(sonnet.label).toBe("Claude Sonnet 5.6");
    expect(sonnet.tier).toBe("pro");
    expect(sonnet.upstreamModel).toBe("claude-sonnet-5-6");
    // Anthropic routes take no reasoning_effort field: both offer auto alone
    // in both catalogue views, and the routing helper agrees.
    for (const model of [opus, sonnet]) {
      expect(model.efforts).toEqual(["auto"]);
      expect(toPublicChatModel(model).efforts).toEqual(["auto"]);
      expect(effortLevelsForUpstreamModel(model.upstreamModel)).toEqual(["auto"]);
      expect(effortOptionsForModelId(model.id)).toEqual(["auto"]);
    }
    expect(modelIsUnlocked(opus.tier, "plus")).toBe(false);
    expect(modelIsUnlocked(opus.tier, "pro")).toBe(true);
    expect(modelIsUnlocked(sonnet.tier, "plus")).toBe(false);
    expect(modelIsUnlocked(sonnet.tier, "pro")).toBe(true);
    const pubOpus = PUBLIC_CHAT_MODELS.find(model => model.id === "claude-opus-5-5")!;
    expect(pubOpus.tier).toBe("pro");
    expect(pubOpus.efforts).toEqual(["auto"]);
    expect(pubOpus).not.toHaveProperty("upstreamModel");
    const pubSonnet = PUBLIC_CHAT_MODELS.find(model => model.id === "claude-sonnet-5-6")!;
    expect(pubSonnet.tier).toBe("pro");
    expect(pubSonnet.efforts).toEqual(["auto"]);
    expect(pubSonnet).not.toHaveProperty("upstreamModel");
  });

  it("keeps the client-safe public catalogue in sync with the internal defaults", () => {
    // publicModels.ts is what ships to the browser; models.ts is what the
    // server routes on. Same ids, labels, tiers and capped efforts — the
    // public copy simply carries no routing ids.
    const internal = getChatModels();
    expect(PUBLIC_CHAT_MODELS.map(model => model.id)).toEqual(
      internal.map(model => model.id)
    );
    for (const pub of PUBLIC_CHAT_MODELS) {
      const raw = internal.find(model => model.id === pub.id)!;
      expect(pub.label).toBe(raw.label);
      expect(pub.tier).toBe(raw.tier);
      expect(pub.description).toBe(raw.description);
      expect(pub.efforts).toEqual(raw.efforts);
      expect(pub).not.toHaveProperty("upstreamModel");
    }
  });

  it("maps Nova Pro (the renamed Nova Ultra) to the Pollinations decision router", () => {
    const pro = getChatModelById("nova-ultra")!;
    expect(pro.label).toBe("Nova Pro");
    expect(pro.tier).toBe("pro");
    expect(pro.upstreamModel).toBe("pollinations/decision-router");
  });

  it("adds Nova Plus as a Plus-tier model on its internal upstream route", () => {
    const model = getChatModelById("nova-plus")!;
    expect(model.label).toBe("Nova Plus");
    expect(model.tier).toBe("plus");
    expect(model.upstreamModel).toBe("moonshotai/kimi-k3.1-pro");
    // Kimi K3.1 Pro's route documents only low/high/max natively, so the
    // selector adapts: no medium level is offered for Nova Plus.
    expect(model.efforts).toEqual(["auto", "low", "high", "max"]);
    expect(effortOptionsForModelId("nova-plus")).toEqual([
      "auto",
      "low",
      "high",
      "max",
    ]);
  });

  it("derives each route's effort levels from its upstream model id", () => {
    expect(effortLevelsForUpstreamModel("moonshotai/kimi-k3.1-pro")).toEqual([
      "auto",
      "low",
      "high",
      "max",
    ]);
    expect(effortLevelsForUpstreamModel("kimi-k3.1-pro")).toEqual([
      "auto",
      "low",
      "high",
      "max",
    ]);
    // The base Kimi K3 route on the same Pollinations/Moonshot contract
    // adapts identically (matching alone adds no catalogue model).
    expect(effortLevelsForUpstreamModel("moonshotai/kimi-k3")).toEqual([
      "auto",
      "low",
      "high",
      "max",
    ]);
    expect(effortLevelsForUpstreamModel("kimi-k3")).toEqual([
      "auto",
      "low",
      "high",
      "max",
    ]);
    // A route with no reasoning field offers auto alone.
    expect(effortLevelsForUpstreamModel("free/gemini-4-hydrogen")).toEqual([
      "auto",
    ]);
    expect(effortLevelsForUpstreamModel("openai/gpt-6-luna")).toEqual(
      CHAT_EFFORT_OPTIONS
    );
    expect(effortLevelsForUpstreamModel(undefined)).toEqual(
      CHAT_EFFORT_OPTIONS
    );
  });

  it("caps an env-supplied full effort range to the upstream's native levels", () => {
    const json = JSON.stringify(
      DEFAULT_CHAT_MODELS.map(model => ({
        ...model,
        efforts: CHAT_EFFORT_OPTIONS,
      }))
    );
    const models = getChatModels(json);
    const plus = getChatModelById("nova-plus", models)!;
    expect(plus.efforts).toEqual(["auto", "low", "high", "max"]);
    expect(effortOptionsForModelId("nova-plus", models)).toEqual([
      "auto",
      "low",
      "high",
      "max",
    ]);
    // A model object that bypassed catalogue normalisation is capped too.
    expect(
      effortOptionsForModel({
        ...plus,
        efforts: [...CHAT_EFFORT_OPTIONS],
      })
    ).toEqual(["auto", "low", "high", "max"]);
  });

  it("routes the DeepSeek Flash slot to its upstream model", () => {
    const model = getChatModelById("deepseek-v4.1-flash")!;
    expect(model.label).toBe("DeepSeek V4.1 Flash 1017");
    expect(model.tier).toBe("plus");
    expect(model.upstreamModel).toBe("deepseek/deepseek-v4.1-flash-1017");
  });

  it("adds Mistral Large 4 through Pollinations AI", () => {
    const model = getChatModelById("mistral-large-4")!;
    expect(model.label).toBe("Mistral Large 4");
    expect(model.tier).toBe("plus");
    expect(model.upstreamModel).toBe("mistralai/mistral-large-4");
  });

  it("moves GPT-6.1 Terra to the Pro tier (still through Coarena)", () => {
    const model = getChatModelById("gpt-6-1-terra")!;
    expect(model.label).toBe("GPT-6.1 Terra");
    expect(model.tier).toBe("pro");
    expect(model.upstreamModel).toBe("gpt-6-1-terra");
  });

  it("moves GPT-6 Luna to the Plus tier (still through Coarena)", () => {
    const model = getChatModelById("gpt-6-luna")!;
    expect(model.label).toBe("GPT-6 Luna");
    expect(model.tier).toBe("plus");
    expect(model.upstreamModel).toBe("gpt-6-luna");
  });

  it("replaces the Gemini slot with Coarena GPT-6.2 Sol", () => {
    const model = getChatModelById("gpt-6-2-sol")!;
    expect(model.label).toBe("GPT-6.2 Sol");
    expect(model.tier).toBe("pro");
    expect(model.upstreamModel).toBe("gpt-6-2-sol");
  });

  it("adds Grok 4.7 as a Pro-tier model", () => {
    const model = getChatModelById("grok-4.7")!;
    expect(model.tier).toBe("pro");
    expect(model.upstreamModel).toBe("x-ai/grok-4.7");
  });

  it("adds Nemotron 3.5 Lightning as a reasoning-capable Plus model", () => {
    const model = getChatModelById("nemotron-3.5-lightning")!;
    expect(model.label).toBe("Nemotron 3.5 Lightning");
    expect(model.tier).toBe("plus");
    expect(model.upstreamModel).toBe("nvidia/nemotron-3.5-lightning");
    expect(model.efforts).toEqual(CHAT_EFFORT_OPTIONS);
  });

  it("resolves the retired Gemini Hydrogen ID to Grok 4.7", () => {
    expect(getChatModelById("gemini-4-hydrogen")?.id).toBe("grok-4.7");
  });

  it("resolves the retired Gemini 3.8 Flash ID to GPT-6.2 Sol", () => {
    expect(getChatModelById("gemini-3-8-flash")?.id).toBe("gpt-6-2-sol");
  });

  it("prefers an exact catalogue match over a legacy model alias", () => {
    const models = [
      { id: FREE_CHAT_MODEL_ID, label: "Nova Lite", description: "free", tier: "free" as const },
      { id: "gemini-3-8-flash", label: "Custom Gemini", description: "custom", tier: "pro" as const, upstreamModel: "custom/gemini" },
    ];
    expect(getChatModelById("gemini-3-8-flash", models)?.upstreamModel).toBe("custom/gemini");
  });

  it("unlocks each tier only from its own plan level", () => {
    expect(modelIsUnlocked("free", "free")).toBe(true);
    expect(modelIsUnlocked("plus", "free")).toBe(false);
    expect(modelIsUnlocked("plus", "plus")).toBe(true);
    expect(modelIsUnlocked("plus", "pro")).toBe(true);
    expect(modelIsUnlocked("pro", "plus")).toBe(false);
    expect(modelIsUnlocked("pro", "pro")).toBe(true);
  });

  it("pins Nova Lite to OpenAI GPT-6 Luna", () => {
    const lite = getChatModelById(FREE_CHAT_MODEL_ID)!;
    expect(lite.tier).toBe("free");
    expect(lite.upstreamModel).toBe("openai/gpt-6-luna");
  });

  it("offers every effort mode each model's route accepts, adapted per model", () => {
    const models = getChatModels();
    for (const model of models) {
      expect(effortOptionsForModelId(model.id, models)).toEqual(
        effortLevelsForUpstreamModel(model.upstreamModel)
      );
    }
    // The one narrower route in the defaults, pinned literally so a
    // catalogue edit cannot silently widen Nova Plus back to medium.
    expect(effortOptionsForModelId("nova-plus", models)).toEqual([
      "auto",
      "low",
      "high",
      "max",
    ]);
  });

  it("offers every effort mode on Grok 4.7", () => {
    const models = getChatModels();
    const grok = getChatModelById("grok-4.7", models)!;
    expect(grok.efforts).toEqual(CHAT_EFFORT_OPTIONS);
    expect(effortOptionsForModelId("grok-4.7", models)).toEqual(CHAT_EFFORT_OPTIONS);
  });

  it("always includes auto in a model's effort options", () => {
    for (const model of DEFAULT_CHAT_MODELS) {
      expect(effortOptionsForModel(model)).toContain("auto");
    }
  });

  it("falls back to the default model's options for an unknown id", () => {
    const models = getChatModels();
    expect(effortOptionsForModelId("nope", models)).toEqual(
      getChatModelById(FREE_CHAT_MODEL_ID, models)!.efforts
    );
  });

  it("normalises an env-supplied effort list down to the known ids", () => {
    const json = JSON.stringify(
      DEFAULT_CHAT_MODELS.map(model => ({
        ...model,
        efforts:
          model.id === FREE_CHAT_MODEL_ID
            ? ["high", "max", "low", "high", "bogus"]
            : ["low", "auto"],
      }))
    );
    const models = getChatModels(json);
    const lite = getChatModelById(FREE_CHAT_MODEL_ID, models)!;
    // De-duped, order-preserving, unknown ids dropped, auto prepended.
    expect(lite.efforts).toEqual(["auto", "high", "max", "low"]);
  });

  it("rejects a catalogue without the free model and keeps its default efforts", () => {
    const json = JSON.stringify([
      {
        id: "nova-ultra",
        label: "Nova Pro",
        description: "x",
        tier: "pro",
        upstreamModel: "minimax/minimax-m3.1-flash",
      },
    ]);
    const models = getChatModels(json);
    // The catalogue is rejected (no free model), so the defaults are used and
    // their efforts are guaranteed present.
    expect(getChatModelById(FREE_CHAT_MODEL_ID, models)?.efforts).toEqual(
      CHAT_EFFORT_OPTIONS
    );
    // The defaulted Nova Pro (nova-ultra) keeps the full built-in depth range.
    expect(effortOptionsForModelId("nova-ultra", models)).toEqual(
      CHAT_EFFORT_OPTIONS
    );
  });

  it("resolves each env value once and still honours a changed env", () => {
    const first = getChatModels();
    // The same catalogue comes back to every caller (the parse is memoised),
    // and asking with a different env value still re-reads it.
    expect(getChatModels()).toBe(first);
    const relabelled = JSON.stringify(
      DEFAULT_CHAT_MODELS.map(model => ({ ...model, label: `${model.label} X` }))
    );
    expect(getChatModels(relabelled)[0].label).toBe("Nova Lite X");
    expect(getChatModels()[0].label).toBe("Nova Lite");
  });
});
