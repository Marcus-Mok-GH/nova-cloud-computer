/**
 * The chat model catalogue shared by the client composer and the server's
 * gating/routing. `nova-pro` is the free built-in model every account can
 * use; every other entry is a premium model that requires an active paid
 * subscription (see server/db/credits.ts).
 *
 * `upstreamModel` is the model id requested from the AI gateway. When it is
 * undefined the gateway's own primary → fallback chain runs. Premium ids
 * default to the latest models below and can
 * be replaced wholesale with the NOVA_CHAT_MODELS_JSON env var (same shape as
 * `DEFAULT_CHAT_MODELS`), so a deployment can match its gateway's catalogue
 * without a code change.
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
 * present: it resolves from the request text at send time. Reasoning-capable
 * upstream routes honour `reasoning_effort`, so a picked level is sent rather
 * than stripped. A route that documents no reasoning field offers `auto` only,
 * so the picker never promises a depth that is stripped before the request
 * leaves Nova.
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
   * out; a route that takes no reasoning field carries `auto` alone.
   */
  efforts: EffortId[];
};

export const FREE_CHAT_MODEL_ID = "nova-pro";

/** Public IDs retired from the catalogue but retained for persisted chats. */
const LEGACY_CHAT_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "gemini-4-hydrogen": "grok-4.7",
  "gemini-3-8-flash": "gpt-6-2-sol",
};

/**
 * Shown under every model picker. Nova Lite / Nova Ultra are this product's own
 * labels - they are unrelated to Amazon's Nova foundation models.
 */
export const NOVA_MODEL_NAME_DISCLAIMER =
  "Nova Lite and Nova Ultra are Nova Cloud Computer model names; they have no association with Amazon's Nova foundation models.";

/** The full depth range a reasoning-capable route exposes. */
const NOVA_EFFORTS: EffortId[] = ["auto", "low", "medium", "high", "max"];
/**
 * The only effort a route with no reasoning field can advertise. APInex's
 * free catalogue publishes no supported-parameters list and a rejected field
 * is a permanent 400, so the gateway sends those models none (see
 * `reasoningParamsForModel`) - offering low..max would do nothing.
 */
const AUTO_ONLY_EFFORTS: EffortId[] = ["auto"];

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
    id: "nova-ultra",
    label: "Nova Ultra",
    description: "Nova's most capable model for hard problems and long tasks.",
    tier: "pro",
    // The server resolves this special route through Pollinations' decision
    // API, then dispatches the request to one of Ultra's four candidates.
    upstreamModel: "pollinations/decision-router",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash 1017",
    description: "DeepSeek V4.1 Flash - fast, strong coding and reasoning.",
    tier: "pro",
    upstreamModel: "deepseek/deepseek-v4.1-flash-1017",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "mistral-large-4",
    label: "Mistral Large 4",
    description: "Mistral's multimodal reasoning model with tool calling, served through Pollinations AI.",
    tier: "pro",
    upstreamModel: "mistralai/mistral-large-4",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "gpt-6-1-terra",
    label: "GPT-6.1 Terra",
    description: "OpenAI's GPT-6.1 Terra - capable reasoning and coding, served through Coarena.",
    tier: "pro",
    upstreamModel: "gpt-6-1-terra",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "gpt-6-2-sol",
    label: "GPT-6.2 Sol",
    description: "OpenAI's GPT-6.2 Sol - capable reasoning and coding, served through Coarena.",
    tier: "pro",
    upstreamModel: "gpt-6-2-sol",
    efforts: NOVA_EFFORTS,
  },
  {
    id: "grok-4.7",
    label: "Grok 4.7",
    description:
      "xAI's Grok 4.7 - long-context reasoning with vision and tool calling.",
    tier: "plus",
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
    tier: "pro",
    upstreamModel: "gpt-6-luna",
    efforts: NOVA_EFFORTS,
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

/** Guarantees every entry carries a public effort list regardless of source. */
function withEfforts(models: ChatModel[]): ChatModel[] {
  return models.map(model => ({
    ...model,
    efforts: normalizeEfforts(
      model.efforts ?? NOVA_EFFORTS
    ),
  }));
}

/** Looks up a catalogue entry by its public id. */
export function getChatModelById(modelId: string | null | undefined, models: ChatModel[] = getChatModels()) {
  if (!modelId) return undefined;
  const exact = models.find(model => model.id === modelId);
  if (exact) return exact;
  const replacementId = LEGACY_CHAT_MODEL_ALIASES[modelId];
  return replacementId ? models.find(model => model.id === replacementId) : undefined;
}

/** The effort options a single model offers (always includes `auto`). */
export function effortOptionsForModel(model: ChatModel | undefined): EffortId[] {
  return model?.efforts?.length ? model.efforts : ["auto"];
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
