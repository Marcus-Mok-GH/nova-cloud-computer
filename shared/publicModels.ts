/**
 * The client-safe model catalogue: everything a picker may show or bundle,
 * and nothing else. This module deliberately lives apart from
 * `shared/models.ts` so the gateway routing ids behind the Nova-branded
 * entries (Nova Plus included) can never reach the browser — not in a
 * network response and not as a string in the JS bundle. Server code reads
 * the full catalogue from `shared/models.ts`; the client reads this one.
 *
 * `efforts` here is already capped to what each model's route accepts
 * (Nova Plus offers no `medium`), so the client never needs the internal
 * routing id to adapt its effort selector.
 */
export type ChatModelTier = "free" | "plus" | "pro";

/**
 * The plan level an account holds, as far as model access goes. `plus` and
 * `paid` both unlock Plus models; only `pro` (a paid plan or a
 * console-operator role) unlocks Pro ones.
 */
export type ModelAccessTier = "free" | "plus" | "pro";

/**
 * The deep-thinking effort levels a model can expose. `auto` is always
 * present: it resolves from the request text at send time.
 */
export type EffortId = "auto" | "low" | "medium" | "high" | "max";

/** Every effort level the gateway understands, deepest last. */
export const CHAT_EFFORT_OPTIONS: EffortId[] = [
  "auto",
  "low",
  "medium",
  "high",
  "max",
];

export type PublicChatModel = {
  /** Public id the client sends and the chat row stores. */
  id: string;
  label: string;
  description: string;
  tier: ChatModelTier;
  /**
   * The effort levels this model's selector offers, dynamically per model.
   * Always includes `"auto"`.
   */
  efforts: EffortId[];
};

export const FREE_CHAT_MODEL_ID = "nova-pro";

/**
 * Shown under every model picker. Nova Lite / Nova Plus / Nova Pro are this
 * product's own labels - they are unrelated to Amazon's Nova foundation models.
 */
export const NOVA_MODEL_NAME_DISCLAIMER =
  "Nova Lite, Nova Plus, and Nova Pro are Nova Cloud Computer model names; they have no association with Amazon's Nova foundation models.";

/** The full depth range a reasoning-capable model exposes. */
const NOVA_EFFORTS: EffortId[] = ["auto", "low", "medium", "high", "max"];

/** Nova Plus offers low/high/max only — its selector must not promise medium. */
const NOVA_PLUS_EFFORTS: EffortId[] = ["auto", "low", "high", "max"];

/**
 * Subq Savant 1.5 always reasons and accepts low/high/max upstream — its
 * selector offers exactly those levels (plus auto), never medium.
 */
const SAVANT_EFFORTS: EffortId[] = ["auto", "low", "high", "max"];

/**
 * The LLMFlux-served Claude routes take no reasoning field, so their
 * selectors offer auto alone.
 */
const AUTO_ONLY_EFFORTS: EffortId[] = ["auto"];

/**
 * The built-in catalogue as the client may see it: public ids, labels,
 * descriptions, tiers, and pre-capped effort lists. Mirrors
 * `DEFAULT_CHAT_MODELS` in `shared/models.ts` minus the internal routing
 * ids; `shared/models.test.ts` pins the two together so they cannot drift.
 */
export const PUBLIC_CHAT_MODELS: PublicChatModel[] = [
  {
    id: FREE_CHAT_MODEL_ID,
    label: "Nova Lite",
    description: "Nova's built-in model - fast, free for everyone.",
    tier: "free",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "nova-plus",
    label: "Nova Plus",
    description:
      "Nova's Plus model - deep reasoning and coding for demanding work.",
    tier: "plus",
    efforts: NOVA_PLUS_EFFORTS,
  },
  {
    id: "nova-ultra",
    label: "Nova Pro",
    description: "Nova's most capable model for hard problems and long tasks.",
    tier: "pro",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash 1017",
    description: "DeepSeek V4.1 Flash - fast, strong coding and reasoning.",
    tier: "plus",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "mistral-large-4",
    label: "Mistral Large 4",
    description: "Mistral's multimodal reasoning model with tool calling, served through Pollinations AI.",
    tier: "plus",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "gpt-6-1-terra",
    label: "GPT-6.1 Terra",
    description: "OpenAI's GPT-6.1 Terra - capable reasoning and coding.",
    tier: "pro",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "gpt-6-2-sol",
    label: "GPT-6.2 Sol",
    description: "OpenAI's GPT-6.2 Sol - capable reasoning and coding.",
    tier: "pro",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "grok-4.7",
    label: "Grok 4.7",
    description:
      "xAI's Grok 4.7 - long-context reasoning with vision and tool calling.",
    tier: "pro",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "nemotron-3.5-lightning",
    label: "Nemotron 3.5 Lightning",
    description: "NVIDIA's fast Nemotron 3.5 model for reasoning and tool use.",
    tier: "plus",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6 Luna",
    description: "OpenAI's GPT-6 Luna - fast, strong coding and reasoning.",
    tier: "plus",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "glm-5.3-flash",
    label: "GLM 5.3 Flash",
    description: "Zhipu's fast GLM 5.3 Flash - strong coding and reasoning.",
    tier: "plus",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "subq-savant-1.5",
    label: "Subq Savant 1.5",
    description: "Subquadratic's Savant 1.5 - very fast, huge context.",
    tier: "pro",
    efforts: SAVANT_EFFORTS,
  },
  {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    description: "Anthropic's Claude Opus 5.5 - deepest reasoning and coding.",
    tier: "pro",
    efforts: AUTO_ONLY_EFFORTS,
  },
  {
    id: "claude-sonnet-5-6",
    label: "Claude Sonnet 5.6",
    description: "Anthropic's Claude Sonnet 5.6 - fast, strong coding and reasoning.",
    tier: "pro",
    efforts: AUTO_ONLY_EFFORTS,
  },
];

/**
 * The effort options a single model offers (always includes `auto`). The
 * public catalogue's lists are already capped to what each route accepts,
 * so they are used as offered.
 */
export function effortOptionsForModel(
  model: PublicChatModel | undefined,
): EffortId[] {
  const offered: EffortId[] = model?.efforts?.length ? model.efforts : ["auto"];
  return offered.includes("auto") ? [...offered] : ["auto", ...offered];
}

/**
 * Whether an account at `access` may use a model of this tier. Free models
 * are open to everyone, Plus models need an active Plus or paid plan, and
 * Pro models need Pro access (a paid plan or a console-operator role).
 */
export function modelIsUnlocked(tier: ChatModelTier, access: ModelAccessTier): boolean {
  if (tier === "free") return true;
  if (tier === "plus") return access === "plus" || access === "pro";
  return access === "pro";
}

/** The upgrade a locked model asks for, named for the plan that unlocks it. */
export function modelUpgradeMessage(tier: ChatModelTier): string {
  return tier === "plus"
    ? "Upgrade to Nova Plus or Pro to use this model."
    : "Upgrade to Nova Pro to use this model.";
}
