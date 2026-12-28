/**
 * The chat model catalogue shared by the client composer and the server's
 * gating/routing. `nova-pro` is the free built-in model every account can
 * use; every other entry is a premium model that requires an active paid
 * subscription (see server/db/credits.ts).
 *
 * `upstreamModel` is the model id requested from the AI gateway. It is
 * server-internal routing detail: it must never reach the client (see
 * `PublicChatModel` below), and public copy must not name the upstream
 * behind a Nova-branded entry. When it is undefined the gateway's own
 * primary → fallback chain runs. Premium ids
 * default to the latest models below and can
 * be replaced wholesale with the NOVA_CHAT_MODELS_JSON env var (same shape as
 * `DEFAULT_CHAT_MODELS`), so a deployment can match its gateway's catalogue
 * without a code change.
 */
// Public types and constants live in `publicModels.ts` — the client-safe
// module — so the browser bundle never pulls in this file's internal
// routing ids. Re-exported here so server callers keep one import site.
import {
  CHAT_EFFORT_OPTIONS,
  FREE_CHAT_MODEL_ID,
  NOVA_MODEL_NAME_DISCLAIMER,
  modelIsUnlocked,
  modelUpgradeMessage,
  type ChatModelTier,
  type EffortId,
  type ModelAccessTier,
} from "./publicModels";
export {
  CHAT_EFFORT_OPTIONS,
  FREE_CHAT_MODEL_ID,
  NOVA_MODEL_NAME_DISCLAIMER,
  modelIsUnlocked,
  modelUpgradeMessage,
  type ChatModelTier,
  type EffortId,
  type ModelAccessTier,
};

export type ChatModel = {
  /** Public id the client sends and the chat row stores. */
  id: string;
  label: string;
  description: string;
  tier: ChatModelTier;
  /** Gateway model id; undefined = the built-in nova-pro chain. */
  upstreamModel?: string;
  /**
   * The effort levels this model's selector offers, dynamically per model.
   * Always includes `"auto"`. A route that honours `reasoning_effort` carries
   * the full depth range, mapped to that route's own value name on the way
   * out; a route that takes no reasoning field carries `auto` alone. The
   * offered levels are additionally capped to what the model's upstream
   * route actually accepts (see `effortLevelsForUpstreamModel`), so the
   * picker never promises a depth the gateway would have to strip,
   * mistranslate, or see rejected at runtime.
   */
  efforts: EffortId[];
};

/**
 * The catalogue shape safe to send to (or bundle for) the client: the same
 * public fields minus `upstreamModel`. The gateway routing id behind a
 * Nova-branded model (Nova Plus included) is internal detail — exposing it
 * in a network response or the JS bundle would hand every user the upstream
 * name for free. `efforts` here is already capped to what the model's route
 * accepts (see `withEfforts`), so the client never needs the upstream id to
 * adapt its effort selector.
 */
import type { PublicChatModel } from "./publicModels";
export type { PublicChatModel };

/** Drops the internal gateway routing id from one catalogue entry. */
export function toPublicChatModel(model: ChatModel): PublicChatModel {
  const { upstreamModel: _internalRoutingId, ...publicModel } = model;
  return publicModel;
}

/** Drops internal gateway routing ids from a whole catalogue. */
export function toPublicChatModels(models: ChatModel[]): PublicChatModel[] {
  return models.map(toPublicChatModel);
}


/** Public IDs retired from the catalogue but retained for persisted chats. */
const LEGACY_CHAT_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "gemini-4-hydrogen": "grok-4.7",
  "gemini-3-8-flash": "gpt-6-2-sol",
};

/** The full depth range a reasoning-capable route exposes. */
const NOVA_EFFORTS: EffortId[] = ["auto", "low", "medium", "high", "max"];
/**
 * The only effort a route with no reasoning field can advertise. APInex's
 * free catalogue publishes no supported-parameters list and a rejected field
 * is a permanent 400, so the gateway sends those models none (see
 * `reasoningParamsForModel`) - offering low..max would do nothing.
 */
const AUTO_ONLY_EFFORTS: EffortId[] = ["auto"];

/**
 * Kimi K3-family upstream ids, with or without a publisher prefix. Kimi
 * models reach Nova through Pollinations: its catalogue carries
 * `moonshotai/kimi-k3` and `moonshotai/kimi-k3.1-pro` (plus the Highspeed
 * twin), whose passthrough routes land on Moonshot's own endpoint, and a
 * BYOK workspace model can carry the bare Moonshot ids (`kimi-k3`,
 * `kimi-k3.1-pro`). Moonshot documents the same contract for the family -
 * always-on reasoning configured by `reasoning_effort` with only
 * `low` / `high` / `max` (default `max`), no `medium` and no `xhigh` - so
 * the selector offers exactly those Nova levels (plus `auto`), and the
 * gateway translates any other stored/classified level onto a native one
 * instead of sending a value the route would reject with a permanent 400.
 * Matching by family (not by catalogue entry) means a Kimi K3 route
 * arriving via BYOK or an env-supplied catalogue adapts the same way;
 * matching alone adds no model to the catalogue.
 */
const KIMI_K3_PATTERN =
  /^(?:[a-z0-9._-]+\/)?kimi-k3(?:\.1-pro(?:-highspeed)?)?$/i;

/** The Nova effort levels a Kimi K3-family route accepts natively. */
const KIMI_K3_EFFORTS: EffortId[] = ["auto", "low", "high", "max"];

/**
 * Upstream ids served through NaraRouter (Bynara's OpenAI-compatible
 * gateway) instead of Pollinations. The public labels drop the provider's
 * "Free" suffixes - the selector shows plain model names - while the
 * routing ids keep the provider's own aliases (`glm-5.3-flash-free`,
 * `subq-savant-1.5`), which stay server-internal like every upstreamModel.
 * Both aliases are covered by NaraRouter's free daily tokens upstream;
 * in Nova's catalogue GLM 5.3 Flash is a Plus slot and Subq Savant 1.5
 * is a Pro slot.
 */
export const NARAROUTER_MODELS = new Set(["glm-5.3-flash-free", "subq-savant-1.5"]);

/**
 * Upstream ids served through LLMFlux (llmflux.dev, an OpenAI-compatible
 * gateway) instead of Pollinations. LLMFlux publishes no static catalogue —
 * enabled ids come from its authenticated `GET /v1/models` — so these are
 * the exact ids the deployment must have enabled on its LLMFlux account
 * (see LLMFLUX_MODELS in server/aiGateway.ts, which routes only these ids
 * there). Claude Opus 5.5 is Nova's Pro slot and Claude Sonnet 5.6 its Plus
 * there). Claude Opus 5.5 and Claude Sonnet 5.6 are Nova's Pro slots.
 * Anthropic routes take no OpenAI `reasoning_effort` field, so both
 * offer `auto` alone (see effortLevelsForUpstreamModel).
 */
export const LLMFLUX_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-6"]);

/**
 * Subq Savant 1.5's native reasoning levels. SubQ documents Savant 1.5 as
 * always reasoning: its Chat Completions API accepts `reasoning_effort`
 * low | high | max (default high; `none` is rejected), and NaraRouter
 * forwards `reasoning_effort` with clamping instead of erroring. So the
 * selector offers exactly those Nova levels (plus `auto`, classified
 * per-request and folded onto a native value gateway-side) - no `medium`,
 * which SubQ would only alias to high anyway.
 */
const SAVANT_EFFORTS: EffortId[] = ["auto", "low", "high", "max"];

/** Whether an upstream id is Subq Savant 1.5 on its NaraRouter alias. */
function isSubqSavantModel(upstreamModel: string | undefined): boolean {
  return upstreamModel?.trim() === "subq-savant-1.5";
}

/** Whether a model id (catalogue upstream or BYOK model id) is in the Kimi K3 family. */
export function isKimiK3Model(
  modelId: string | null | undefined
): boolean {
  return !!modelId && KIMI_K3_PATTERN.test(modelId.trim());
}

/**
 * The Nova effort levels the route behind `upstreamModel` accepts, so the
 * effort selector adapts dynamically to the selected model. Derived from
 * the upstream id alone, which is what makes the adaptation hold for every
 * catalogue source (built-in defaults and `NOVA_CHAT_MODELS_JSON` alike):
 * a route with no reasoning field (APInex's free tier - mirror of
 * `APINEX_MODELS` in server/aiGateway.ts) offers `auto` alone; the Kimi
 * K3 family on Pollinations and Subq Savant 1.5 on NaraRouter offer their
 * native low/high/max; every other
 * route Nova serves (Pollinations' generic ladder, Coarena's GPTs, GLM
 * routes) accepts the full range, mapped onto the route's own value
 * names gateway-side.
 */
export function effortLevelsForUpstreamModel(
  upstreamModel: string | undefined
): EffortId[] {
  const upstream = upstreamModel?.trim();
  if (!upstream) return [...CHAT_EFFORT_OPTIONS];
  if (upstream === "free/gemini-4-hydrogen") return [...AUTO_ONLY_EFFORTS];
  if (LLMFLUX_MODELS.has(upstream)) return [...AUTO_ONLY_EFFORTS];
  if (isSubqSavantModel(upstream)) return [...SAVANT_EFFORTS];
  if (isKimiK3Model(upstream)) return [...KIMI_K3_EFFORTS];
  return [...CHAT_EFFORT_OPTIONS];
}

/** Module-level so normalising a catalogue allocates one Set, not one per model. */
const KNOWN_EFFORTS: ReadonlySet<string> = new Set(CHAT_EFFORT_OPTIONS);

export const DEFAULT_CHAT_MODELS: ChatModel[] = [
  {
    id: FREE_CHAT_MODEL_ID,
    label: "Nova Lite",
    description: "Nova's built-in model - fast, free for everyone.",
    tier: "free",
    // Nova Lite uses the requested OpenAI GPT-6 Luna upstream model; the
    // gateway still keeps its primary -> fallback chain behind it as the
    // safety net.
    upstreamModel: "openai/gpt-6-luna",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "nova-plus",
    label: "Nova Plus",
    description:
      "Nova's Plus model - deep reasoning and coding for demanding work.",
    tier: "plus",
    // Kimi K3.1 Pro through Pollinations (the gateway's default provider),
    // under the moonshotai org slug the NIM path already uses for Kimi K3.
    // Its route accepts only low/high/max natively, so the selector offers
    // Nova's matching levels - no medium, and max is sent as "max".
    upstreamModel: "moonshotai/kimi-k3.1-pro",
    efforts: KIMI_K3_EFFORTS,
  },
  {
    // Renamed from Nova Ultra to Nova Pro. The id stays `nova-ultra`: it is
    // the value saved chats store, `nova-pro` already belongs to the free
    // Nova Lite model above (and to the public inference API's built-in
    // name), and the gateway routes on the decision-router upstream below
    // rather than on the id - so the label is the only user-facing change
    // and no saved selection needs remapping.
    id: "nova-ultra",
    label: "Nova Pro",
    description: "Nova's most capable model for hard problems and long tasks.",
    tier: "pro",
    // The server resolves this special route through Pollinations' decision
    // API, then dispatches the request to one of Nova Pro's four candidates.
    upstreamModel: "pollinations/decision-router",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash 1017",
    description: "DeepSeek V4.1 Flash - fast, strong coding and reasoning.",
    // Moved down from Pro: a Plus plan (or Pro) now unlocks this slot.
    tier: "plus",
    upstreamModel: "deepseek/deepseek-v4.1-flash-1017",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "mistral-large-4",
    label: "Mistral Large 4",
    description: "Mistral's multimodal reasoning model with tool calling, served through Pollinations AI.",
    // Moved down from Pro: a Plus plan (or Pro) now unlocks this slot.
    tier: "plus",
    upstreamModel: "mistralai/mistral-large-4",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "gpt-6-1-terra",
    label: "GPT-6.1 Terra",
    description: "OpenAI's GPT-6.1 Terra - capable reasoning and coding.",
    // Moved up from Plus: Pro access is required again. It still routes
    // to Coarena (see COARENA_MODELS in server/aiGateway.ts); only the
    // gating tier changed.
    tier: "pro",
    upstreamModel: "gpt-6-1-terra",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "gpt-6-2-sol",
    label: "GPT-6.2 Sol",
    description: "OpenAI's GPT-6.2 Sol - capable reasoning and coding.",
    tier: "pro",
    upstreamModel: "gpt-6-2-sol",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "grok-4.7",
    label: "Grok 4.7",
    description:
      "xAI's Grok 4.7 - long-context reasoning with vision and tool calling.",
    // Moved up from Plus: Pro access is required now.
    tier: "pro",
    upstreamModel: "x-ai/grok-4.7",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "nemotron-3.5-lightning",
    label: "Nemotron 3.5 Lightning",
    description: "NVIDIA's fast Nemotron 3.5 model for reasoning and tool use.",
    tier: "plus",
    upstreamModel: "nvidia/nemotron-3.5-lightning",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6 Luna",
    description: "OpenAI's GPT-6 Luna - fast, strong coding and reasoning.",
    // Moved down from Pro: a Plus plan (or Pro) now unlocks Luna. It still
    // routes to Coarena (see COARENA_MODELS in server/aiGateway.ts); only
    // the gating tier changed. Nova Lite above is a separate free entry
    // whose Pollinations Luna upstream is unaffected.
    tier: "plus",
    upstreamModel: "gpt-6-luna",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "glm-5.3-flash",
    label: "GLM 5.3 Flash",
    description: "Zhipu's fast GLM 5.3 Flash - strong coding and reasoning.",
    tier: "plus",
    // NaraRouter's free alias (see NARAROUTER_MODELS above). The public
    // label drops the provider's "Free" suffix; the routing id keeps it
    // server-internal. Its GLM-5.3 reasoning contract rides the same
    // gateway-side GLM branch as the Pollinations GLM routes.
    upstreamModel: "glm-5.3-flash-free",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "subq-savant-1.5",
    label: "Subq Savant 1.5",
    description: "Subquadratic's Savant 1.5 - very fast, huge context.",
    tier: "pro",
    // NaraRouter's alias (see NARAROUTER_MODELS above). Always-reasoning
    // upstream accepting low/high/max (see SAVANT_EFFORTS).
    upstreamModel: "subq-savant-1.5",
    efforts: SAVANT_EFFORTS,
  },
  {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    description: "Anthropic's Claude Opus 5.5 - deepest reasoning and coding.",
    tier: "pro",
    // LLMFlux's exact catalogue id (see LLMFLUX_MODELS above). The route
    // takes no reasoning_effort field, so the selector offers auto alone.
    upstreamModel: "claude-opus-5-5",
    efforts: AUTO_ONLY_EFFORTS,
  },
  {
    id: "claude-sonnet-5-6",
    label: "Claude Sonnet 5.6",
    description: "Anthropic's Claude Sonnet 5.6 - fast, strong coding and reasoning.",
    tier: "pro",
    // LLMFlux's exact catalogue id (see LLMFLUX_MODELS above). The route
    // takes no reasoning_effort field, so the selector offers auto alone.
    upstreamModel: "claude-sonnet-5-6",
    efforts: AUTO_ONLY_EFFORTS,
  },
];

function isChatModel(value: unknown): value is ChatModel {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    candidate.id.length <= 64 &&
    typeof candidate.label === "string" &&
    typeof candidate.description === "string" &&
    (candidate.tier === "free" || candidate.tier === "plus" || candidate.tier === "pro") &&
    (candidate.upstreamModel === undefined ||
      (typeof candidate.upstreamModel === "string" && candidate.upstreamModel.length > 0))
  );
}

/**
 * Coerces a raw (possibly env-supplied) effort list into the model's public
 * effort options: keeps only the gateway-known ids, always includes `auto`,
 * and de-dupes. An entry with no recognisable effort list offers only auto.
 */
function normalizeEfforts(raw: unknown): EffortId[] {
  const cleaned = Array.isArray(raw)
    ? raw.filter(
        (value): value is EffortId =>
          typeof value === "string" && KNOWN_EFFORTS.has(value)
      )
    : [];
  const deduped: EffortId[] = [];
  const seen = new Set<string>();
  for (const value of cleaned) {
    if (seen.has(value)) continue;
    seen.add(value);
    deduped.push(value);
  }
  if (!seen.has("auto")) deduped.unshift("auto");
  return deduped;
}

/**
 * Reads NOVA_CHAT_MODELS_JSON without touching `process` in the browser: this
 * module is shared with the client bundle, where `process` is not defined.
 */
function defaultModelsEnv(): string | undefined {
  return typeof process !== "undefined" ? process.env?.NOVA_CHAT_MODELS_JSON : undefined;
}

/** Memoised catalogues, keyed by the trimmed env value ("" = built-in). */
const catalogueCache = new Map<string, ChatModel[]>();

/** How many distinct env values to remember before the cache is reset. */
const MAX_CATALOGUE_CACHE = 8;

/**
 * The active catalogue: NOVA_CHAT_MODELS_JSON when it parses as a valid list
 * that still contains the free model, otherwise the built-in defaults. The
 * env override can only relabel or replace premium entries - a catalogue
 * without `nova-pro` is rejected so the free path can never disappear.
 *
 * The catalogue is resolved on every chat request and on every render that
 * offers the model picker, so each distinct env value is parsed and
 * normalised once and the result kept: the env var is fixed for the life of
 * a process, which makes the repeated JSON parse pure overhead. Callers only
 * read the returned entries.
 */
export function getChatModels(env: string | undefined = defaultModelsEnv()): ChatModel[] {
  const raw = env?.trim() ?? "";
  const cached = catalogueCache.get(raw);
  if (cached) return cached;
  const models = resolveCatalogue(raw);
  // One entry covers a deployment; the cap only stops a caller that passes
  // ever-different strings from growing the map without bound.
  if (catalogueCache.size >= MAX_CATALOGUE_CACHE) catalogueCache.clear();
  catalogueCache.set(raw, models);
  return models;
}

/** Parses one raw NOVA_CHAT_MODELS_JSON value, falling back to the defaults. */
function resolveCatalogue(raw: string): ChatModel[] {
  if (!raw) return withEfforts(DEFAULT_CHAT_MODELS);
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(isChatModel)) {
      return withEfforts(DEFAULT_CHAT_MODELS);
    }
    if (!parsed.some(model => model.id === FREE_CHAT_MODEL_ID && model.tier === "free")) {
      return withEfforts(DEFAULT_CHAT_MODELS);
    }
    return withEfforts(parsed);
  } catch {
    return withEfforts(DEFAULT_CHAT_MODELS);
  }
}

/**
 * Guarantees every entry carries a public effort list regardless of source,
 * capped to the levels its upstream route accepts so an env-supplied
 * catalogue that copies the full range onto a narrower route (Kimi K3.1
 * Pro, an APInex free model) still offers only levels that exist there.
 */
function withEfforts(models: ChatModel[]): ChatModel[] {
  return models.map(model => {
    const offered = normalizeEfforts(model.efforts ?? NOVA_EFFORTS);
    const allowed = effortLevelsForUpstreamModel(model.upstreamModel);
    return {
      ...model,
      efforts: offered.filter(level => allowed.includes(level)),
    };
  });
}

/** Looks up a catalogue entry by its public id. */
export function getChatModelById(modelId: string | null | undefined, models: ChatModel[] = getChatModels()) {
  if (!modelId) return undefined;
  const exact = models.find(model => model.id === modelId);
  if (exact) return exact;
  const replacementId = LEGACY_CHAT_MODEL_ALIASES[modelId];
  return replacementId ? models.find(model => model.id === replacementId) : undefined;
}

/**
 * The effort options a single model offers (always includes `auto`),
 * capped dynamically to what its upstream route accepts. The cap is
 * re-applied here - not only during catalogue normalisation - so a model
 * object that never passed through `getChatModels()` (a hand-built
 * catalogue entry, a server response) still adapts to its route.
 */
export function effortOptionsForModel(
  model: ChatModel | PublicChatModel | undefined,
): EffortId[] {
  const offered: EffortId[] = model?.efforts?.length ? model.efforts : ["auto"];
  // Internal entries still carry their upstream id and re-cap against it. A
  // public entry has none: its `efforts` were already capped when the
  // catalogue was normalised (`withEfforts`), so they are used as offered.
  const upstream = (model as ChatModel | undefined)?.upstreamModel;
  if (!upstream) return offered.includes("auto") ? [...offered] : ["auto", ...offered];
  const allowed = effortLevelsForUpstreamModel(upstream);
  const capped = offered.filter(level => allowed.includes(level));
  return capped.includes("auto") ? capped : ["auto", ...capped];
}

/**
 * The effort options for a model id, resolved against the active catalogue.
 * An unknown or default model id offers the default model's options.
 */
export function effortOptionsForModelId(modelId: string | null | undefined, models: ChatModel[] = getChatModels()): EffortId[] {
  return effortOptionsForModel(getChatModelById(modelId, models) ?? getDefaultChatModel(models));
}

/** The catalogue's default selection: the free built-in model. */
export function getDefaultChatModel(models: ChatModel[] = getChatModels()) {
  return models.find(model => model.id === FREE_CHAT_MODEL_ID) ?? models[0];
}
