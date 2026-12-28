import {
  claimDailyCreditForUser,
  claimInferenceRequestForUser,
  getInferenceAllowanceForUser,
  getModelAccessForUser,
  hasActiveAccessForUser,
  settleDailyCreditOverflowForUser,
  settleDailyCreditUsageForUser,
} from "./db";
import { claimReferralBonusUnitForUser, settleReferralBonusForUser } from "./db/referrals";
import { calculateInferenceCredits } from "./credits";
import { createSseLineFramer, sseDataPayload } from "./sse";
import { classifyRequestEffort, lastUserText } from "./requestEffort";
import { getChatModelById, isKimiK3Model, LLMFLUX_MODELS, modelIsUnlocked, modelUpgradeMessage, NARAROUTER_MODELS } from "@shared/models";

const MAX_CONFIGURED_REQUESTS = 1000;
const REQUEST_TIMEOUT_MS = 25_000;
// Chat completions carry the whole conversation plus tool results, so the
// model can take far longer than a metadata /models lookup to produce its
// first byte. Give them a much more patient timeout or long tool-calling
// rounds get aborted mid-generation and surface as gateway failures.
const CHAT_REQUEST_TIMEOUT_MS = 120_000;
// A stream that delivers nothing for this long is treated as dead instead of
// hanging the agent loop (and the Telegram webhook behind it) indefinitely.
const STREAM_STALL_TIMEOUT_MS = 120_000;
// A streamed request gets its response headers before generation starts, so a
// hop that has sent nothing by this point is wedged, not thinking. When a
// fallback model waits behind it, abandon the hop this quickly instead of
// stalling the reply for the full patient chat timeout; the final hop keeps
// CHAT_REQUEST_TIMEOUT_MS because there is nowhere left to fall back to.
const STREAMED_FALLBACK_HEADERS_TIMEOUT_MS = 45_000;
// Public Q&A answers are short, so a wedged primary hop is abandoned for the
// fallback quickly instead of making a visitor wait out the full agent timeout.
const PUBLIC_CHAT_TIMEOUT_MS = 45_000;
/** Patient timeout for long single-shot completions (e.g. automation planning). */
export const LONG_COMPLETION_TIMEOUT_MS = CHAT_REQUEST_TIMEOUT_MS;
const ERROR_MESSAGE_LIMIT = 600;
const HEALTH_CACHE_TTL_MS = 10_000;

export type GatewayCompletion = {
  text?: string;
  model?: string;
  usage?: {
    completion_tokens?: number;
    prompt_tokens?: number;
    total_tokens?: number;
  };
};

/** One selectable model in the built-in gateway's catalogue (the picker's shape). */
export type AvailableGatewayModel = {
  id: string;
  kind: "text" | "vision";
};

type GatewayHealthFlags = {
  configured: boolean;
  reachable: boolean;
  providerConfigured: boolean;
  providerConfigurationKnown: boolean;
};

let gatewayHealthCache:
  { key: string; expiresAt: number; flags: GatewayHealthFlags } | undefined;

/** Clears the in-process gateway health cache (used by tests between cases). */
export function resetAiGatewayHealthCache() {
  gatewayHealthCache = undefined;
}

export type AiGatewayClientErrorKind =
  | "configuration"
  | "unavailable"
  | "rate_limit"
  | "allowance_reached"
  | "usage_exhausted"
  | "invalid_response"
  | "client_error"
  | "stopped"
  /**
   * The account's free trial has ended (or it never had one) and no Pro
   * entitlement covers it: the account must upgrade to Nova Pro.
   */
  | "upgrade_required";

/**
 * Maps an upstream HTTP status to the gateway error kind. 429 keeps its special
 * rate-limit handling and 401/403 mean the configured credential is wrong, but
 * other 4xx statuses (except the transient 408/425) are permanent request
 * problems - a bad model id or an oversized prompt - that retrying cannot fix,
 * so the workspace agent must not burn its retry budget on them.
 */
export function classifyGatewayHttpError(status: number): AiGatewayClientErrorKind {
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "configuration";
  if (status >= 400 && status < 500 && status !== 408 && status !== 425)
    return "client_error";
  return "unavailable";
}

export class AiGatewayClientError extends Error {
  constructor(
    message: string,
    public readonly kind: AiGatewayClientErrorKind
  ) {
    super(message);
    this.name = "AiGatewayClientError";
  }
}

/**
 * Nova's built-in AI gateway targets Pollinations
 * (https://gen.pollinations.ai), an OpenAI-compatible gateway, behind the
 * server-only POLLINATIONS_API_KEY credential. The gateway serves a primary
 * model with a fallback: when the primary fails with a transient error
 * (overload / rate limit, upstream 5xx or timeout, empty completion), the
 * same request is retried against the fallback before the error surfaces.
 */
const POLLINATIONS_API_BASE_URL = "https://gen.pollinations.ai/v1";
/**
 * Coarena's OpenAI-compatible endpoint: the upstream for designated Coarena
 * models (see shared/models.ts). Only models named here leave
 * the Pollinations gateway; the routing reads each request's own body, so a
 * Pollinations fallback hop behind a Coarena model crosses back
 * automatically.
 */
const COARENA_API_BASE_URL = "https://coarena.ai/api/v1";
const COARENA_MODELS = new Set(["gpt-6-1-terra", "gpt-6-2-sol", "gpt-6-luna"]);
/** APInex's OpenAI-compatible endpoint for models that explicitly use it. */
const APINEX_API_BASE_URL = "https://api.apinex.bond/v1";
const APINEX_MODELS = new Set(["free/gemini-4-hydrogen"]);
/**
 * NaraRouter's OpenAI-compatible endpoint (Bynara AI) for the free-tier
 * GLM 5.3 Flash and Subq Savant 1.5 slots (see NARAROUTER_MODELS in
 * shared/models.ts). Only the models named there leave the Pollinations
 * gateway; like every designated-provider hop, a transient failure still
 * falls back to the Pollinations chain behind it.
 *
 * The trust boundary is confined to entitled chat hops: `providerEndpointFor`
 * only honours this route when the caller marks the hop as an entitled
 * catalogue selection (see `nararouterEntitledHop`). The built-in chain,
 * the public/support paths, and single-shot completions never mark a hop,
 * so even if `POLLINATIONS_FALLBACK_MODEL` is (mis)configured with a
 * NaraRouter alias those paths stay on Pollinations with the Pollinations
 * credential instead of silently sending request context to NaraRouter.
 */
const NARAROUTER_API_BASE_URL = "https://router.bynara.id/v1";
/**
 * LLMFlux's OpenAI-compatible endpoint for the Claude Opus 5.5 (Pro) and
 * Claude Sonnet 5.6 (Pro) slots (see LLMFLUX_MODELS in shared/models.ts).
 * Only the models named there leave the Pollinations gateway; like every
 * designated-provider hop, a transient failure still falls back to the
 * Pollinations chain behind it. LLMFlux forwards the request body to its
 * upstream without translating provider fields, so these routes are sent
 * no `reasoning_effort` (see reasoningParamsForModel).
 */
const LLMFLUX_API_BASE_URL = "https://api.llmflux.dev/v1";
/**
 * Pollinations' keyless anonymous text lane (the legacy text.pollinations.ai
 * host). It takes no API key and publishes no usage allowance, and the only
 * model it serves is gpt-oss-20b. Requests for the models named here go to
 * this host without the Pollinations credential.
 */
const ANONYMOUS_POLLINATIONS_API_BASE_URL = "https://text.pollinations.ai/openai";
const ANONYMOUS_POLLINATIONS_MODELS = new Set(["gpt-oss-20b"]);
/** Models that cannot accept image input; image turns must skip these hops. */
const TEXT_ONLY_GATEWAY_MODELS = new Set(["gpt-oss-20b"]);

/** The primary model Nova's built-in gateway serves. */
export const POLLINATIONS_CHAT_MODEL = "openai/gpt-6-luna";

/**
 * Fallback model when the primary fails transiently. It is the last hop of
 * the built-in chain, served by Pollinations' keyless anonymous text lane
 * (see ANONYMOUS_POLLINATIONS_MODELS), so a drained or congested primary pool
 * still degrades to a working model without a Pollen balance. Override with
 * POLLINATIONS_FALLBACK_MODEL; set it to "none"/"disabled" to turn the
 * fallback off.
 */
export const POLLINATIONS_FALLBACK_MODEL = "gpt-oss-20b";

/**
 * The special shared-catalogue upstream id resolved by the Pollinations
 * decision API (the Nova Pro model, formerly Nova Ultra - the router
 * constants keep their historical Ultra names; routing keys off this
 * upstream sentinel, not the catalogue id or label).
 */
export const NOVA_ULTRA_ROUTER_MODEL = "pollinations/decision-router";

/** Candidate models the Nova Pro router is allowed to select. */
export const NOVA_ULTRA_CANDIDATE_MODELS = [
  "deepseek/deepseek-v4.1-flash-1017",
  "z-ai/glm-5.3-flash",
  "openai/gpt-6-luna",
  "x-ai/grok-4.7",
] as const;

/** One hop of the primary-first chain every built-in inference request walks. */
export type GatewayChainEntry = {
  model: string;
  /**
   * Marks a hop the caller is entitled to route to NaraRouter: the chat's
   * explicitly selected catalogue model, after the tier check passed.
   * Only such hops may leave for `NARAROUTER_API_BASE_URL` (see
   * `providerEndpointFor`); built-in/fallback/public hops never set this,
   * so a NaraRouter alias appearing in the fallback chain stays on
   * Pollinations instead of crossing providers unentitled.
   */
  nararouterEntitledHop?: boolean;
  /**
   * Marks a hop the caller is entitled to route to LLMFlux: the chat's
   * explicitly selected catalogue model, after the tier check passed.
   * Only such hops may leave for `LLMFLUX_API_BASE_URL` (see
   * `providerEndpointFor`); built-in/fallback/public hops never set this,
   * so a Claude id appearing in the fallback chain stays on Pollinations
   * instead of crossing providers unentitled.
   */
  llmfluxEntitledHop?: boolean;
};

/** Primary-first chain every built-in inference request walks. */
export function gatewayModelChain(): GatewayChainEntry[] {
  const raw = process.env.POLLINATIONS_FALLBACK_MODEL?.trim().toLowerCase();
  if (raw === "none" || raw === "disabled" || raw === "off") {
    return [{ model: POLLINATIONS_CHAT_MODEL }];
  }
  const override = process.env.POLLINATIONS_FALLBACK_MODEL?.trim();
  const fallback = override ? override : POLLINATIONS_FALLBACK_MODEL;
  const chain: GatewayChainEntry[] = [{ model: POLLINATIONS_CHAT_MODEL }];
  if (fallback !== POLLINATIONS_CHAT_MODEL) chain.push({ model: fallback });
  return chain;
}
/**
 * Builds the routing chain for a single chat request. When the caller names an
 * explicit upstream model (a chat's selected premium model), that model leads
 * and the default primary → fallback chain follows as the safety net, so a
 * failing premium model degrades to a working one instead of erroring the run.
 * The override is deduped: naming the model already serving the primary hop
 * keeps the chain byte-identical to the default one.
 *
 * The explicit model is the only hop marked `nararouterEntitledHop`: it is
 * the hop the entitled user actually selected, so it alone may route to
 * NaraRouter. An explicit LLMFlux model is likewise the only hop marked
 * `llmfluxEntitledHop`, so it alone may route to LLMFlux. Every fallback
 * hop behind either stays on its own provider.
 */
export function chatModelChain(explicitModel?: string): GatewayChainEntry[] {
  const base = gatewayModelChain();
  const requested = explicitModel?.trim();
  if (!requested) return base;
  const entitled: GatewayChainEntry = NARAROUTER_MODELS.has(requested)
    ? { model: requested, nararouterEntitledHop: true }
    : LLMFLUX_MODELS.has(requested)
      ? { model: requested, llmfluxEntitledHop: true }
      : { model: requested };
  const alreadyLeading = base[0]?.model === requested;
  if (alreadyLeading) return [entitled, ...base.slice(1)];
  const rest = base.filter(entry => entry.model !== requested);
  return [entitled, ...rest];
}

/** Builds Nova Pro's candidate chain after the decision API chooses its first hop. */
export function novaUltraModelChain(selectedModel: string): GatewayChainEntry[] {
  const configuredFallback = process.env.POLLINATIONS_FALLBACK_MODEL?.trim();
  const normalizedFallback = configuredFallback?.toLowerCase();
  // Keep the documented deployment controls effective for Nova Pro too:
  // disabling fallback leaves only the selected hop; a custom fallback gets
  // first recovery priority before the remaining decision candidates.
  if (normalizedFallback === "none" || normalizedFallback === "disabled" || normalizedFallback === "off") {
    return [{ model: NOVA_ULTRA_CANDIDATE_MODELS.includes(selectedModel as (typeof NOVA_ULTRA_CANDIDATE_MODELS)[number])
      ? selectedModel
      : NOVA_ULTRA_CANDIDATE_MODELS[2] }];
  }
  const selected = NOVA_ULTRA_CANDIDATE_MODELS.includes(
    selectedModel as (typeof NOVA_ULTRA_CANDIDATE_MODELS)[number]
  )
    ? selectedModel
    : NOVA_ULTRA_CANDIDATE_MODELS[2];
  const configured = configuredFallback && configuredFallback !== selected
    ? [configuredFallback]
    : [];
  return [selected, ...configured, ...NOVA_ULTRA_CANDIDATE_MODELS.filter(model => model !== selected && model !== configuredFallback)].map(model => ({ model }));
}

/** True when any message carries an image content part. */
export function messagesHaveImages(messages: GatewayChatMessage[]): boolean {
  return messages.some(
    message =>
      Array.isArray(message.content) &&
      message.content.some(part => part.type === "image_url")
  );
}

/**
 * Failures worth retrying on the fallback model: the primary is overloaded,
 * unreachable, or returned an empty completion. Permanent problems
 * (client_error, configuration, allowance/credits, stopped) are returned
 * as-is - retrying them on another model cannot help.
 */
export function isFallbackRetryableKind(kind: AiGatewayClientErrorKind): boolean {
  return kind === "unavailable" || kind === "rate_limit" || kind === "invalid_response";
}

/**
 * The Pollinations credential. Mirroring the providers this replaced, a value
 * shorter than 32 characters is treated as a placeholder rather than a key.
 * The same key already powers the transcription, speech, and coder paths, so
 * a deployment running those needs no new credential for chat.
 */
function pollinationsToken() {
  const token = process.env.POLLINATIONS_API_KEY?.trim();
  return token && token.length >= 32 ? token : undefined;
}

/** The Coarena credential; shorter values are treated as placeholders. */
function coarenaToken() {
  const token = process.env.COARENA_API_KEY?.trim();
  return token && token.length >= 16 ? token : undefined;
}

/** The APInex credential (`sk-apx…`); shorter values are placeholders. */
function apinexToken() {
  const token = process.env.APINEX_API_KEY?.trim();
  return token && token.length >= 16 ? token : undefined;
}

/** The NaraRouter credential (`sk-nry-…`) from BYNARA_API_KEY_1; shorter values are placeholders. */
function bynaraToken() {
  const token = process.env.BYNARA_API_KEY_1?.trim();
  return token && token.length >= 16 ? token : undefined;
}

/** The LLMFlux credential from LLMFLUX_API_KEY; shorter values are placeholders. */
function llmfluxToken() {
  const token = process.env.LLMFLUX_API_KEY?.trim();
  return token && token.length >= 16 ? token : undefined;
}

/** Validates an https base URL, returning it without a trailing slash (or undefined). */
function httpsBaseUrl(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return undefined;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/** Optional HTTPS override for the Pollinations base URL (tests, mirrors). */
function configuredGatewayUrl() {
  return httpsBaseUrl(
    process.env.POLLINATIONS_GATEWAY_URL?.trim() || POLLINATIONS_API_BASE_URL
  );
}

function configuredGatewayToken() {
  return pollinationsToken();
}

/** The model a gateway request targets, read from its JSON body; non-chat
 * calls (GET /models, form uploads) have no body model and stay on
 * Pollinations. */
function requestBodyModel(init: RequestInit): string | undefined {
  if (typeof init.body !== "string") return undefined;
  try {
    const parsed = JSON.parse(init.body) as { model?: unknown };
    return typeof parsed.model === "string" ? parsed.model : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The provider a hop routes to, decided by the hop itself — never by the
 * model string alone. NaraRouter and LLMFlux are gated on entitlement:
 * only a hop explicitly marked `nararouterEntitledHop` /
 * `llmfluxEntitledHop` (the entitled chat's selected catalogue model) may
 * route there. The same model string on any other hop (built-in chain,
 * configured fallback, public/support paths, single-shot completions)
 * stays on Pollinations, so configuring `POLLINATIONS_FALLBACK_MODEL`
 * with a NaraRouter alias or a Claude id cannot silently send unentitled
 * request context to NaraRouter or LLMFlux.
 */
export type GatewayProviderKind = "pollinations" | "coarena" | "apinex" | "nararouter" | "llmflux";

function providerKindForHop(
  model: string | undefined,
  nararouterEntitledHop?: boolean,
  llmfluxEntitledHop?: boolean
): GatewayProviderKind {
  if (model && COARENA_MODELS.has(model)) return "coarena";
  if (model && APINEX_MODELS.has(model)) return "apinex";
  if (model && llmfluxEntitledHop && LLMFLUX_MODELS.has(model)) return "llmflux";
  if (model && nararouterEntitledHop && NARAROUTER_MODELS.has(model)) return "nararouter";
  return "pollinations";
}

/**
 * Whether the credential `providerEndpointFor` would need for this hop is
 * locally configured. Checked BEFORE any usage is claimed so a missing or
 * placeholder key fails fast without burning the daily credit, referral
 * unit, or workspace request count (the hop's own HTTP 401/403 still
 * surfaces as a configuration error afterwards).
 */
function hopCredentialConfigured(
  model: string | undefined,
  nararouterEntitledHop?: boolean,
  llmfluxEntitledHop?: boolean
): boolean {
  switch (providerKindForHop(model, nararouterEntitledHop, llmfluxEntitledHop)) {
    case "coarena":
      return !!coarenaToken();
    case "apinex":
      return !!apinexToken();
    case "llmflux":
      return !!llmfluxToken();
    case "nararouter":
      return !!bynaraToken();
    default:
      // The anonymous lane is keyless; every other Pollinations hop needs
      // both the base URL and the credential.
      if (model && ANONYMOUS_POLLINATIONS_MODELS.has(model)) return true;
      return !!(configuredGatewayUrl() && configuredGatewayToken());
  }
}

/**
 * Throws a configuration error when the credential for this hop's provider
 * is not locally configured. Callers run this before claiming usage.
 */
function assertHopCredentialConfigured(
  model: string | undefined,
  nararouterEntitledHop?: boolean,
  llmfluxEntitledHop?: boolean
) {
  if (hopCredentialConfigured(model, nararouterEntitledHop, llmfluxEntitledHop)) return;
  throw new AiGatewayClientError(
    providerKindForHop(model, nararouterEntitledHop, llmfluxEntitledHop) === "pollinations"
      ? "Nova’s AI service is not connected yet. An administrator must finish setting it up."
      : "Nova’s AI service is not connected to this model yet. An administrator must finish setting it up.",
    "configuration"
  );
}

/** Base URL + bearer credential for the provider the request's model routes
 * to: Coarena for its catalogue models, NaraRouter / LLMFlux for an entitled
 * chat's selected model on those providers, Pollinations for everything
 * else. Throws a configuration error when the needed credential is absent. */
function providerEndpointFor(
  model: string | undefined,
  nararouterEntitledHop?: boolean,
  llmfluxEntitledHop?: boolean
): {
  baseUrl: string;
  token: string | undefined;
} {
  if (model && COARENA_MODELS.has(model)) {
    const token = coarenaToken();
    if (!token)
      throw new AiGatewayClientError(
        "Nova’s AI service is not connected to this model yet. An administrator must finish setting it up.",
        "configuration"
      );
    return { baseUrl: COARENA_API_BASE_URL, token };
  }
  if (model && ANONYMOUS_POLLINATIONS_MODELS.has(model)) {
    // Keyless: the Pollinations credential never leaves for this host.
    return { baseUrl: ANONYMOUS_POLLINATIONS_API_BASE_URL, token: undefined };
  }
  if (model && APINEX_MODELS.has(model)) {
    const token = apinexToken();
    if (!token)
      throw new AiGatewayClientError(
        "Nova’s AI service is not connected to this model yet. An administrator must finish setting it up.",
        "configuration"
      );
    return { baseUrl: APINEX_API_BASE_URL, token };
  }
  if (model && llmfluxEntitledHop && LLMFLUX_MODELS.has(model)) {
    const token = llmfluxToken();
    if (!token)
      throw new AiGatewayClientError(
        "Nova’s AI service is not connected to this model yet. An administrator must finish setting it up.",
        "configuration"
      );
    return { baseUrl: LLMFLUX_API_BASE_URL, token };
  }
  if (model && nararouterEntitledHop && NARAROUTER_MODELS.has(model)) {
    const token = bynaraToken();
    if (!token)
      throw new AiGatewayClientError(
        "Nova’s AI service is not connected to this model yet. An administrator must finish setting it up.",
        "configuration"
      );
    return { baseUrl: NARAROUTER_API_BASE_URL, token };
  }
  const baseUrl = configuredGatewayUrl();
  const token = configuredGatewayToken();
  if (!baseUrl || !token)
    throw new AiGatewayClientError(
      "Nova’s AI service is not connected yet. An administrator must finish setting it up.",
      "configuration"
    );
  return { baseUrl, token };
}

/**
 * Best-effort upstream error text from an OpenAI-compatible error payload.
 * Multi-gateway relays wrap the provider's real error in error.metadata.raw
 * behind a generic message ("Provider returned error"), so prefer the raw
 * text when it is present.
 */
function gatewayErrorMessageFromPayload(
  payload: unknown
): string | undefined {
  const error = (payload as { error?: unknown } | undefined)?.error;
  if (typeof error === "string") return error.slice(0, ERROR_MESSAGE_LIMIT);
  const record = error as
    | { message?: unknown; metadata?: { raw?: unknown } }
    | undefined;
  const raw = typeof record?.metadata?.raw === "string" ? record.metadata.raw : undefined;
  const message = typeof record?.message === "string" ? record.message : undefined;
  return (raw ?? message)?.slice(0, ERROR_MESSAGE_LIMIT) || undefined;
}

/** Best-effort human-readable description of a failed gateway HTTP response. */
function describeGatewayError(
  payload: unknown,
  status: number
): string | undefined {
  const record = payload as
    | {
        error?: { message?: string } | string;
        message?: string;
        detail?: unknown;
        title?: string;
      }
    | undefined;
  const parts: string[] = [];
  const raw = record?.error
    ? typeof record.error === "string"
      ? record.error
      : record.error.message
    : undefined;
  const detail =
    typeof record?.detail === "string"
      ? record.detail
      : record?.detail !== undefined
        ? JSON.stringify(record.detail)
        : undefined;
  const message = raw ?? record?.message ?? detail ?? record?.title;
  if (message) parts.push(String(message).slice(0, 300));
  parts.push(`HTTP ${status}`);
  return `Gateway request failed (${parts.join(" · ")})`;
}

/**
 * Daily inference request cap per workspace. Returns null (no cap) unless
 * POLLINATIONS_MAX_REQUESTS_PER_WORKSPACE is set to a positive integer; "0", "none",
 * "unlimited", or an unset/invalid value all mean unlimited.
 */
function getMaxRequests(): number | null {
  const raw =
    process.env.POLLINATIONS_MAX_REQUESTS_PER_WORKSPACE?.trim().toLowerCase();
  if (!raw || raw === "0" || raw === "none" || raw === "unlimited") return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 1
    ? Math.min(parsed, MAX_CONFIGURED_REQUESTS)
    : null;
}

/**
 * Node's fetch (undici) rejects an aborted request with an AbortError whose
 * message is the bare engine text "This operation was aborted" — usually
 * triggered by the request timeouts in gatewayFetch. Map it (and
 * AbortSignal.timeout's TimeoutError) to user-facing wording instead of
 * leaking raw engine messages; genuine /stop aborts are handled by the
 * callers before this runs.
 */
function isAbortOrTimeoutError(error: unknown): boolean {
  const name =
    error instanceof Object && typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : "";
  const message = error instanceof Error ? error.message : "";
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    /operation was aborted/i.test(message)
  );
}

export function sanitizeGatewayError(error: unknown) {
  if (isAbortOrTimeoutError(error)) {
    return "Nova’s AI service took too long to respond. Please try again.";
  }
  const message =
    error instanceof Error
      ? error.message
      : "Nova’s AI service is temporarily unavailable. Please retry shortly.";
  return message
    .replace(/Bearer\s+\S+/gi, "Bearer [private credential]")
    .slice(0, ERROR_MESSAGE_LIMIT);
}

async function gatewayFetch(
  path: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
  externalSignal?: AbortSignal,
  nararouterEntitledHop?: boolean,
  llmfluxEntitledHop?: boolean
) {
  const { baseUrl, token } = providerEndpointFor(
    requestBodyModel(init),
    nararouterEntitledHop,
    llmfluxEntitledHop
  );
  const controller = new AbortController();
  // A user's /stop aborts the in-flight request just like the timeout does.
  const abortWithStop = () => controller.abort();
  externalSignal?.addEventListener("abort", abortWithStop, { once: true });
  if (externalSignal?.aborted) controller.abort();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Keyless endpoints (the anonymous lane) get no credential headers.
    const authHeaders: Record<string, string> = token
      ? {
          Authorization: `Bearer ${token}`,
          // The Pollinations gateway validates keys via `x-api-key` (or a
          // `key` query param) and 401s a bare `Authorization: Bearer` header,
          // so the token rides both schemes: Bearer stays for the routes that
          // read it, x-api-key for the ones that don't.
          "x-api-key": token,
        }
      : {};
    return await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        ...init.headers,
      },
      signal: controller.signal,
    });
  } catch (error) {
    // Only a user /stop is "stopped"; timeouts and gateway outages stay
    // "unavailable" so transient-failure handling can retry them.
    throw new AiGatewayClientError(
      externalSignal?.aborted
        ? "This reply was stopped with /stop."
        : sanitizeGatewayError(error),
      externalSignal?.aborted ? "stopped" : "unavailable"
    );
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", abortWithStop);
  }
}

export function isAiGatewayConfigured() {
  return !!(configuredGatewayUrl() && configuredGatewayToken());
}

/**
 * The gateway's health flags from the environment and the cached /models
 * probe - no database round-trip. The provider has no dedicated health route:
 * a successful /models round-trip proves both reachability and that the API
 * key is accepted.
 */
async function probeAiGatewayHealth(): Promise<GatewayHealthFlags> {
  if (!isAiGatewayConfigured()) {
    return {
      configured: false,
      reachable: false,
      providerConfigured: false,
      providerConfigurationKnown: false,
    };
  }
  const cacheKey = `${configuredGatewayUrl()}|${configuredGatewayToken()}`;
  if (
    gatewayHealthCache?.key === cacheKey &&
    gatewayHealthCache.expiresAt > Date.now()
  ) {
    return gatewayHealthCache.flags;
  }
  try {
    const response = await gatewayFetch("/models");
    const flags: GatewayHealthFlags = {
      configured: true,
      reachable: response.ok,
      providerConfigured: response.ok,
      providerConfigurationKnown: true,
    };
    gatewayHealthCache = {
      key: cacheKey,
      expiresAt: Date.now() + HEALTH_CACHE_TTL_MS,
      flags,
    };
    return flags;
  } catch {
    const flags: GatewayHealthFlags = {
      configured: true,
      reachable: false,
      providerConfigured: false,
      providerConfigurationKnown: false,
    };
    gatewayHealthCache = {
      key: cacheKey,
      expiresAt: Date.now() + HEALTH_CACHE_TTL_MS,
      flags,
    };
    return flags;
  }
}

/**
 * The free plan is a 14-day trial: once it closes, only a Pro entitlement
 * (paid plan or console-operator role) keeps an account usable. This runs at
 * the top of both gateway entry points so every AI path - chat, agents,
 * BYOK fallback, automation planning - honours the switch to Pro.
 */
async function assertActiveAccess(ownerId: number) {
  if (await hasActiveAccessForUser(ownerId)) return;
  throw new AiGatewayClientError(
    "Your 14-day free trial of Nova has ended. Upgrade to Nova Pro to keep using Nova.",
    "upgrade_required"
  );
}

/**
 * The inference hot path's readiness gate. Chat and completion calls re-claim
 * their allowance below on every call, so reading the allowance ledger here
 * would be a wasted database round-trip here - the gate is the
 * environment configuration plus the (cached) health probe only.
 *
 * Provider-aware: the default gate probes Pollinations, but an entitled
 * chat whose selected model routes to NaraRouter or LLMFlux is gated on that
 * provider's credential alone. A Pollinations outage or a missing
 * Pollinations key must not disable GLM 5.3 Flash / Subq Savant 1.5 when
 * NaraRouter itself is configured, nor Claude Opus 5.5 / Sonnet 5.6 when
 * LLMFlux itself is configured; the Pollinations fallback hops behind them
 * still fail or recover on their own merits when the chain reaches them. No
 * remote probe is issued for these readiness paths — the local credential
 * check is the gate, and the hop's own response surfaces a rejected key as a
 * configuration error.
 */
async function assertAiGatewayReady(options?: {
  nararouterEntitledHop?: boolean;
  llmfluxEntitledHop?: boolean;
  model?: string;
}) {
  if (
    options?.nararouterEntitledHop &&
    options.model &&
    NARAROUTER_MODELS.has(options.model)
  ) {
    if (!bynaraToken()) {
      throw new AiGatewayClientError(
        "Nova’s AI service is not connected to this model yet. An administrator must finish setting it up.",
        "configuration"
      );
    }
    return;
  }
  if (
    options?.llmfluxEntitledHop &&
    options.model &&
    LLMFLUX_MODELS.has(options.model)
  ) {
    if (!llmfluxToken()) {
      throw new AiGatewayClientError(
        "Nova’s AI service is not connected to this model yet. An administrator must finish setting it up.",
        "configuration"
      );
    }
    return;
  }
  const flags = await probeAiGatewayHealth();
  if (
    !flags.configured ||
    !flags.reachable ||
    (flags.providerConfigurationKnown && !flags.providerConfigured)
  ) {
    throw new AiGatewayClientError(
      "Nova’s AI service is not connected yet. Please try again after the gateway configuration is complete.",
      "configuration"
    );
  }
}

/** Returns cached or freshly-probed gateway health flags and the user's current allowance. */
export async function getAiGatewayStatus(ownerId: number) {
  const allowance = await getInferenceAllowanceForUser(ownerId);
  const maxRequests = getMaxRequests();
  const base = {
    // Legacy identifier: this matches the `model_provider` enum value stored
    // in the database for Nova's built-in gateway, so it stays as-is.
    provider: "mistral" as const,
    model: POLLINATIONS_CHAT_MODEL,
    fallbackModel: POLLINATIONS_FALLBACK_MODEL,
    // Whether the NaraRouter slots (GLM 5.3 Flash / Subq Savant 1.5) have
    // their server-only credential. Local configuration only — no probe —
    // so operators can tell a missing BYNARA_API_KEY_1 from a Pollinations
    // outage in the status surfaces that read this shape.
    nararouterConfigured: !!bynaraToken(),
    // Whether the LLMFlux slots (Claude Opus 5.5 / Sonnet 5.6) have their
    // server-only credential. Local configuration only — no probe — so
    // operators can tell a missing LLMFLUX_API_KEY from a Pollinations
    // outage in the status surfaces that read this shape.
    llmfluxConfigured: !!llmfluxToken(),
    allowance: {
      usedRequests: allowance.usedRequests,
      maxRequests,
      remainingRequests:
        maxRequests === null
          ? null
          : Math.max(0, maxRequests - allowance.usedRequests),
      exhausted: maxRequests !== null && allowance.usedRequests >= maxRequests,
    },
  };
  const flags = await probeAiGatewayHealth();
  return { ...base, model: POLLINATIONS_CHAT_MODEL, ...flags };
}

/**
 * The reasoning effort requested of GLM-5.2+ models. "max" (the default) is
 * the deepest reasoning the gateway serves; POLLINATIONS_REASONING_EFFORT
 * (low | medium | high | max) trades answer depth for lower latency and
 * provider cost - a lever for deployments where the GLM fallbacks serve
 * high-frequency traffic. Applies to BYOK GLM-family models too.
 */
function configuredReasoningEffort(): string {
  return pinnedReasoningEffort() ?? "max";
}

/** The operator's pinned GLM effort, or null when the lever is unset/invalid. */
function pinnedReasoningEffort(): string | null {
  const raw = process.env.POLLINATIONS_REASONING_EFFORT?.trim().toLowerCase();
  return raw === "low" || raw === "medium" || raw === "high" || raw === "max"
    ? raw
    : null;
}

/**
 * Per-model deep-thinking request fields. GLM-4.5-and-newer models accept
 * `thinking: { type: "enabled" }` in the OpenAI-compatible body; GLM-5.2 and
 * newer additionally take `reasoning_effort`, where "max" is the deepest
 * reasoning served. Models without a thinking mode (the built-in gateway's
 * GPT primary and fallback included) get none, since
 * sending unknown fields to a strict endpoint risks a rejection. Exported so
 * the BYOK gateway applies the same per-model logic to a workspace's custom
 * GLM-family models.
 */
export function reasoningParamsForModel(
  modelId: string,
  effort?: string,
  userText = ""
): Record<string, unknown> {
  const selected = (effort ?? "").trim().toLowerCase();
  const isAuto = !selected || selected === "auto";
  // APInex's free catalogue publishes no supported-parameters list, and a
  // rejected field is a permanent 400 that never falls back, so its models
  // get the bare OpenAI-compatible body until the provider documents one.
  if (APINEX_MODELS.has(modelId.trim())) return {};
  // LLMFlux forwards the body to its Anthropic upstream without translating
  // provider fields, and Anthropic routes take no OpenAI reasoning_effort —
  // sending one risks the same permanent 400, so these models get the bare
  // OpenAI-compatible body (their selector offers auto alone to match).
  if (LLMFLUX_MODELS.has(modelId.trim())) return {};
  // Subq Savant 1.5 (NaraRouter) always reasons upstream: SubQ accepts
  // reasoning_effort low | high | max (default high; `none` rejected) and
  // NaraRouter forwards the field, clamping unsupported levels instead of
  // erroring. Map Nova's ladder onto that native vocabulary — explicit
  // levels pass through (medium folds to high, never `none`), and `auto`
  // classifies the request text with medium folded to high. With no text
  // to classify, omit the field and keep Savant's own high default.
  if (modelId.trim() === "subq-savant-1.5") {
    if (!isAuto) {
      return { reasoning_effort: savantEffortValue(selected) };
    }
    return userText
      ? { reasoning_effort: savantEffortValue(classifyRequestEffort(userText)) }
      : {};
  }
  // The id may carry a provider prefix on the wire (the built-in fallback
  // is sent as "z-ai/glm-5.3-flash"), so match the family after it.
  const match = /^(?:[a-z0-9._-]+\/)?glm-(\d+)(?:\.(\d+))?/i.exec(modelId.trim());
  if (!match) {
    // Every other model Nova routes to honours `reasoning_effort`: each
    // Pollinations id lists it in supported_parameters and both Coarena
    // entries were probed live accepting it (2026-11-15), so a chosen
    // level is sent rather than stripped. The value crossed over is the
    // route's own vocabulary (`upstreamEffortValue`): generic Pollinations /
    // Coarena routes take Nova's ladder with max named xhigh, while the
    // Kimi K3 family on Pollinations - whose native API documents only
    // low/high/max - gets medium folded to high and max sent as "max",
    // never medium/xhigh.
    if (!isAuto) {
      return { reasoning_effort: upstreamEffortValue(selected, modelId) };
    }
    // Auto sends the level the request text classifies to; a text-less
    // turn keeps the provider's own default (no field at all).
    return userText
      ? {
          reasoning_effort: upstreamEffortValue(
            classifyRequestEffort(userText),
            modelId
          ),
        }
      : {};
  }
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  const thinks = major > 4 || (major === 4 && minor >= 5);
  if (!thinks) return {};
  const params: Record<string, unknown> = { thinking: { type: "enabled" } };
  if (major > 5 || (major === 5 && minor >= 2)) {
    // A run-level effort (the chat's selected depth, "auto" or deeper)
    // overrides everything; auto classifies the request text, falling back
    // to the deployment lever (or its "max" default) when pinned/absent.
    params.reasoning_effort = upstreamEffortValue(
      isAuto
        ? (pinnedReasoningEffort() ??
          (userText ? classifyRequestEffort(userText) : configuredReasoningEffort()))
        : selected,
      modelId
    );
  }
  return params;
}

/**
 * Folds any Nova effort level onto Subq Savant 1.5's native
 * low | high | max vocabulary: medium/minimal (and unknown values) land on
 * high, the off-family (none/off/disabled) lands on low — Savant cannot
 * turn reasoning off, so the least reasoning is `low`. Never emits `none`,
 * which SubQ rejects with a permanent 400.
 */
function savantEffortValue(level: string): string {
  switch (level.trim().toLowerCase()) {
    case "low":
    case "minimal":
    case "minimum":
    case "light":
      return "low";
    case "max":
    case "xhigh":
    case "ultra":
      return "max";
    case "none":
    case "off":
    case "disabled":
      return "low";
    case "medium":
    case "high":
    default:
      return "high";
  }
}

/**
 * Translates a Nova effort level onto the vocabulary the model behind
 * `modelId` actually accepts, so the level the selector offered (or the
 * request classifier picked for `auto`) can never be a value the route
 * rejects with a permanent 400:
 *
 * - The Kimi K3 family on Pollinations (kimi-k3 and kimi-k3.1-pro, whose
 *   passthrough routes land on Moonshot's API, and BYOK Moonshot endpoints
 *   under the bare ids) accepts only low | high | max - Moonshot documents
 *   the same contract for both. Nova's medium folds to high and max stays
 *   "max" - never medium, never xhigh. This mirrors Kimi Code's own
 *   mapping (medium→high, xhigh/ultra→max, minimal/light→low), and
 *   thinking is always on for this family so a "turn it off" level lands
 *   on low rather than an invalid none.
 * - Everywhere else our deepest level ("max") is named differently per
 *   route: Pollinations' request schema accepts
 *   none | minimal | low | medium | high | xhigh and rejects anything
 *   else with a 400, which does NOT fall back; Coarena's GPT models top
 *   out at "xhigh", while bare GLM ids (BYOK against the Zhipu API,
 *   which documents "max") keep "max". Levels below max pass through
 *   unchanged.
 */
function upstreamEffortValue(level: string, modelId: string): string {
  if (isKimiK3Model(modelId)) {
    switch (level) {
      case "low":
      case "minimal":
      case "minimum":
      case "light":
      case "none":
      case "off":
      case "disabled":
        return "low";
      case "medium":
      case "high":
        return "high";
      case "max":
      case "xhigh":
      case "ultra":
        return "max";
      default:
        return "high";
    }
  }
  if (level !== "max") return level;
  if (/^glm-/i.test(modelId.trim())) return "max";
  return "xhigh";
}

/**
 * The built-in gateway's model catalogue. Nova serves a primary model
 * (Pollinations' GPT-6 Luna) with `z-ai/glm-5.3-flash` as the
 * transient-failure fallback, so the picker and settings validation see
 * both entries.
 * `_forceRefresh` is retained for call-site compatibility;
 * there is no discovery round-trip to refresh.
 */
export async function listGatewayModels(
  _forceRefresh = false
): Promise<AvailableGatewayModel[]> {
  return [
    { id: POLLINATIONS_CHAT_MODEL, kind: "vision" },
    {
      id: POLLINATIONS_FALLBACK_MODEL,
      kind: TEXT_ONLY_GATEWAY_MODELS.has(POLLINATIONS_FALLBACK_MODEL) ? "text" : "vision",
    },
  ];
}

/**
 * Consumes a gateway chat response, emitting deltas through onChunk. If the
 * gateway responds as a real `text/event-stream` it is read incrementally;
 * otherwise the buffered JSON body is emitted once (the gateway may not have
 * streaming support deployed yet).
 */
async function readGatewayStreamedCompletion(
  response: Response,
  onChunk: (chunk: string) => void
): Promise<GatewayCompletion> {
  const isEventStream =
    response.ok &&
    response.body !== null &&
    (response.headers.get("content-type") ?? "").includes("text/event-stream");
  if (isEventStream) {
    let text = "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let gotDone = false;
    const framer = createSseLineFramer(line => {
      if (gotDone) return;
      const data = sseDataPayload(line);
      if (data === null) return;
      if (data === "[DONE]") {
        gotDone = true;
        return;
      }
      try {
        const event = JSON.parse(data) as {
          choices?: Array<{ delta?: { content?: string } }>;
        };
        const delta = event.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta.length > 0) {
          text += delta;
          onChunk(delta);
        }
      } catch {
        // Ignore malformed stream fragments.
      }
    });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      framer.push(decoder.decode(value, { stream: true }));
      if (gotDone) {
        await reader.cancel().catch(() => {});
        return { text };
      }
    }
    throw new Error("AI inference stream failed: incomplete response.");
  }
  // Non-streaming completion: read the buffered JSON body and emit it once.
  const payload = (await response.json().catch(() => undefined)) as
    | GatewayCompletion
    | {
        choices?: Array<{ message?: { content?: string } }>;
        model?: string;
        usage?: GatewayCompletion["usage"];
        error?: { message?: string };
      }
    | undefined;
  if (!response.ok) {
    const message = gatewayErrorMessageFromPayload(payload);
    throw new AiGatewayClientError(
      message ??
        describeGatewayError(payload, response.status) ??
        "Nova’s AI service is temporarily unavailable. Please retry shortly.",
      classifyGatewayHttpError(response.status)
    );
  }
  const bufferedText =
    typeof (payload as GatewayCompletion | undefined)?.text === "string"
      ? (payload as GatewayCompletion).text
      : ((
          payload as
            { choices?: Array<{ message?: { content?: string } }> } | undefined
        )?.choices?.[0]?.message?.content ?? "");
  if (bufferedText) onChunk(bufferedText);
  const openAiPayload = payload as
    { model?: string; usage?: GatewayCompletion["usage"] } | undefined;
  return {
    text: bufferedText,
    model: openAiPayload?.model,
    usage: openAiPayload?.usage,
  };
}

/**
 * Nova has one usage ledger: every request draws from today's limit - unless
 * the account still holds one-time referral bonus units, which are consumed
 * FIRST: a bonus-funded request charges its stack, and only the units the
 * pool could not hold overflow to the daily allowance.
 */
export type UsageFundingSource = "daily" | "referralBonus";

/** Preflight claim for the gateway's one-credit reservation: a held referral
 * bonus unit funds the request before the daily allowance is touched. */
async function claimDailyUsageOrThrow(ownerId: number): Promise<UsageFundingSource> {
  if (await claimReferralBonusUnitForUser(ownerId)) return "referralBonus";
  const claim = await claimDailyCreditForUser(ownerId);
  if (claim) return "daily";
  throw new AiGatewayClientError(
    "You've reached today's Nova usage limit. It resets at midnight UTC, or you can raise your usage multiplier from Billing.",
    "usage_exhausted"
  );
}

async function settleGatewayUsage(
  ownerId: number,
  model: string | undefined,
  usage: GatewayCompletion["usage"] | null,
  source: UsageFundingSource
) {
  const chargedCredits = calculateInferenceCredits(model, usage);
  const additionalCredits = Math.max(0, Math.ceil(chargedCredits) - 1);
  try {
    if (source === "referralBonus") {
      // Absorb the settle delta into the bonus stack; whatever it could not
      // hold charges the daily allowance instead. The overflow call also
      // records the provider tokens - even at zero overflow - so a fully
      // bonus-funded response still lands in the day's token counts.
      const absorbed = await settleReferralBonusForUser(ownerId, additionalCredits);
      const overflow = Math.max(0, additionalCredits - absorbed);
      await settleDailyCreditOverflowForUser(ownerId, overflow, usage);
    } else {
      await settleDailyCreditUsageForUser(ownerId, chargedCredits, usage);
    }
  } catch (error) {
    console.error("[Usage] Could not settle provider token usage", error instanceof Error ? error.message : error);
  }
  return chargedCredits;
}

export async function completeWithAiGateway(
  ownerId: number,
  prompt: string,
  _modelId?: string,
  onChunk?: (chunk: string) => void,
  timeoutMs: number = REQUEST_TIMEOUT_MS
) {
  await assertActiveAccess(ownerId);
  await assertAiGatewayReady();
  const fundedBy = await claimDailyUsageOrThrow(ownerId);
  const maxRequests = getMaxRequests();
  const claim = await claimInferenceRequestForUser(ownerId, maxRequests);
  if (!claim) {
    throw new AiGatewayClientError(
      "This workspace has reached Nova’s configured AI request allowance. New inference requests are blocked until an administrator explicitly raises the cap.",
      "allowance_reached"
    );
  }
  // The built-in gateway walks its primary → fallback chain, so a
  // caller-supplied id (e.g. the tRPC ai.complete input) is intentionally
  // ignored: the free-tier contract cannot be bypassed, and a non-free
  // model can never be billed to the deployment.
  const chain = gatewayModelChain();
  // Tracks whether the primary already streamed partial text before failing:
  // the fallback still runs (better than an error), but its text appends
  // after whatever was already emitted.
  let streamedBeforeFallback = false;
  const trackingOnChunk = onChunk
    ? (chunk: string) => {
        if (chunk) streamedBeforeFallback = true;
        onChunk(chunk);
      }
    : undefined;
  const postPromptCompletion = async (
    entry: GatewayChainEntry,
    hopTimeoutMs: number
  ) => {
  const model = entry.model;
  const response = await gatewayFetch("/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      ...(trackingOnChunk ? { stream: true } : {}),
    }),
  }, hopTimeoutMs);
  if (trackingOnChunk) {
    const completion = await readGatewayStreamedCompletion(response, trackingOnChunk);
    const text = typeof completion.text === "string" ? completion.text : "";
    if (!text) {
      throw new AiGatewayClientError(
        "The AI service returned an invalid completion. Please retry shortly.",
        "invalid_response"
      );
    }
    return {
      text,
      model: completion.model ?? model,
      usage: completion.usage ?? null,
      allowance: allowanceSummary(maxRequests, claim.usedRequests),
    };
  }
  const payload = (await response.json().catch(() => undefined)) as
    | GatewayCompletion
    | {
        choices?: Array<{ message?: { content?: string } }>;
        model?: string;
        usage?: GatewayCompletion["usage"];
        error?: { message?: string };
      }
    | undefined;
  if (!response.ok) {
    const message = gatewayErrorMessageFromPayload(payload);
    throw new AiGatewayClientError(
      message ??
        describeGatewayError(payload, response.status) ??
        "Nova’s AI service is temporarily unavailable. Please retry shortly.",
      classifyGatewayHttpError(response.status)
    );
  }
  const bufferedText =
    typeof (payload as GatewayCompletion | undefined)?.text === "string"
      ? (payload as GatewayCompletion).text
      : ((
          payload as
            { choices?: Array<{ message?: { content?: string } }> } | undefined
        )?.choices?.[0]?.message?.content ?? "");
  if (!bufferedText) {
    throw new AiGatewayClientError(
      "The AI service returned an invalid completion. Please retry shortly.",
      "invalid_response"
    );
  }
  const completion = payload as
    { model?: string; usage?: GatewayCompletion["usage"] } | undefined;
  return {
    text: bufferedText,
    model: completion?.model ?? model,
    usage: completion?.usage ?? null,
    allowance: allowanceSummary(maxRequests, claim.usedRequests),
  };
  };
  const result = await (async () => {
    let lastError: unknown;
    for (let index = 0; index < chain.length; index += 1) {
      const entry = chain[index];
      // A streamed hop sends response headers before generation starts, so a
      // wedged hop that never responds is abandoned quickly while a fallback
      // waits behind it; the final hop keeps the caller's full timeout.
      const hopTimeoutMs =
        trackingOnChunk && index + 1 < chain.length
          ? Math.min(timeoutMs, STREAMED_FALLBACK_HEADERS_TIMEOUT_MS)
          : timeoutMs;
      try {
        return await postPromptCompletion(entry, hopTimeoutMs);
      } catch (error) {
        lastError = error;
        const retryable =
          error instanceof AiGatewayClientError &&
          isFallbackRetryableKind(error.kind);
        if (retryable && index + 1 < chain.length) {
          console.warn(
            `[AI gateway] model ${entry.model} failed (${(error as AiGatewayClientError).kind})${streamedBeforeFallback ? " after streaming partial output" : ""}; falling back to ${chain[index + 1].model}`
          );
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  })();
  const creditsCharged = await settleGatewayUsage(ownerId, result.model, result.usage, fundedBy);
  return { ...result, creditsCharged };
}

export type GatewayToolDefinition = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
};

export type GatewayToolCall = {
  id: string;
  name: string;
  /** Raw JSON-encoded arguments string, exactly as returned by the model. */
  arguments: string;
};

/** One OpenAI-style message returned inside `choices[0]` by a gateway. */
export type GatewayChoiceMessage = {
  content?: string | null;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
};

/**
 * Parses one `choices[0].message` into the text and tool calls the agent loop
 * uses. Shared by the built-in gateway and the BYOK gateway, which speak the
 * same OpenAI chat-completions dialect.
 */
export function parseGatewayChoiceMessage(
  choice: GatewayChoiceMessage | undefined
): { text: string; toolCalls: GatewayToolCall[] } {
  const text = typeof choice?.content === "string" ? choice.content : "";
  const toolCalls: GatewayToolCall[] = (choice?.tool_calls ?? [])
    .filter(call => call?.function?.name)
    .map(call => ({
      id: String(call.id ?? `call-${Math.random().toString(36).slice(2)}`),
      name: String(call.function!.name),
      arguments:
        typeof call.function?.arguments === "string"
          ? call.function.arguments
          : "{}",
    }));
  return { text, toolCalls };
}

export type GatewayChatMessageContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type GatewayChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  /** Plain text, or content parts for multimodal turns (e.g. attached images). */
  content?: string | null | GatewayChatMessageContentPart[];
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  /**
   * The assistant message's own reasoning, replayed verbatim on the next
   * round. Only the Kimi K3 family (Pollinations passthrough to Moonshot,
   * or a BYOK Moonshot endpoint) requires this field back on multi-turn /
   * tool-call replay; the workspace loop sets it only for results that
   * route actually served, so no other provider ever receives it.
   */
  reasoning_content?: string;
};

const NOVA_ULTRA_DECISION_LABELS = {
  deepseek: NOVA_ULTRA_CANDIDATE_MODELS[0],
  glm: NOVA_ULTRA_CANDIDATE_MODELS[1],
  gpt: NOVA_ULTRA_CANDIDATE_MODELS[2],
  grok: NOVA_ULTRA_CANDIDATE_MODELS[3],
} as const;

/**
 * Ask Pollinations' decision service to choose Nova Pro's first model hop. The
 * choice labels are deliberately opaque and the criteria names the only four
 * permitted destinations, so the router cannot select an arbitrary catalogue
 * model. A failure is intentionally non-fatal: the caller uses GPT-6 Luna as
 * the deterministic fallback and still has the remaining three hops.
 */
export async function chooseNovaUltraModel(
  messages: GatewayChatMessage[],
  externalSignal?: AbortSignal
): Promise<string> {
  const fallback = NOVA_ULTRA_CANDIDATE_MODELS[2];
  const baseUrl = configuredGatewayUrl();
  const token = configuredGatewayToken();
  if (!baseUrl || !token) return fallback;
  const state = messages
    .map(message => {
      const content = message.content;
      const text = typeof content === "string"
        ? content
        : Array.isArray(content)
        ? content
              .flatMap(part => part.type === "text" ? [part.text] : [])
              .join("\n")
          : "";
      return text.trim() ? `${message.role}: ${text}` : "";
    })
    .filter(Boolean)
    .join("\n")
    .slice(-12_000);
  const controller = new AbortController();
  const abortWithCaller = () => controller.abort();
  if (externalSignal?.aborted) {
    throw new AiGatewayClientError("This reply was stopped with /stop.", "stopped");
  }
  externalSignal?.addEventListener("abort", abortWithCaller, { once: true });
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl.replace(/\/v1\/?$/, "")}/alpha/decisions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "x-api-key": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        state,
        questions: {
          model: {
            type: "choice",
            instructions: "Choose the best model for this request. Prefer DeepSeek for coding and technical analysis, GLM for tool-heavy or structured reasoning, GPT for general high-quality answers, and Grok for broad context, current-events, or creative work.",
            criteria: {
              deepseek: "DeepSeek V4.1 Flash 1017: coding, debugging, and technical analysis",
              glm: "GLM 5.3 Flash: tool-heavy, structured, and agentic reasoning",
              gpt: "GPT 6 Luna: general-purpose high-quality reasoning and writing",
              grok: "Grok 4.7: broad-context, current-events, and creative requests",
            },
          },
        },
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`[AI gateway] Nova Pro decision request failed (HTTP ${response.status}); using ${fallback}`);
      await response.body?.cancel().catch(() => {});
      return fallback;
    }
    const payload = (await response.json().catch(() => undefined)) as {
      answers?: { model?: { choice?: unknown } };
    } | undefined;
    const choice = payload?.answers?.model?.choice;
    return typeof choice === "string" && Object.hasOwn(NOVA_ULTRA_DECISION_LABELS, choice)
      ? NOVA_ULTRA_DECISION_LABELS[choice as keyof typeof NOVA_ULTRA_DECISION_LABELS]
      : fallback;
  } catch {
    if (externalSignal?.aborted) {
      throw new AiGatewayClientError("This reply was stopped with /stop.", "stopped");
    }
    return fallback;
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", abortWithCaller);
  }
}

export type GatewayChatResult = {
  text: string;
  toolCalls: GatewayToolCall[];
  /** The model's private reasoning, when the provider returned one. */
  reasoning?: string;
  model: string;
  usage: GatewayCompletion["usage"] | null;
  allowance: {
    usedRequests: number;
    maxRequests: number | null;
    remainingRequests: number | null;
    exhausted: boolean;
  };
};

/**
 * The allowance summary every gateway result carries. Derived in one place so
 * the remaining-requests math and the exhausted flag cannot drift between the
 * streaming and buffered return sites.
 */
function allowanceSummary(maxRequests: number | null, usedRequests: number) {
  return {
    usedRequests,
    maxRequests,
    remainingRequests:
      maxRequests === null ? null : Math.max(0, maxRequests - usedRequests),
    exhausted: maxRequests !== null && usedRequests >= maxRequests,
  };
}

/**
 * Single OpenAI-compatible chat completion with optional function-calling
 * tools. Tool-call rounds are buffered so the caller can execute tools and
 * re-invoke; pass `onChunk` to stream text deltas as they arrive. Claims one
 * inference request per call.
 */
type StreamedGatewayChat = {
  text: string;
  toolCalls: GatewayToolCall[];
  model: string | null;
  usage: GatewayCompletion["usage"] | null;
  /** Upstream error text relayed inside the stream, when present. */
  error: string | null;
  /** finish_reason of the final choice, when the gateway sends one. */
  finishReason: string | null;
  /** Number of SSE data lines that failed JSON parsing. */
  malformedFragments: number;
  /** The model's private reasoning (reasoning_content deltas), when present. */
  reasoning: string;
};

/**
 * The model's private reasoning text from one raw field, tolerating both
 * shapes seen across gateways: `reasoning_content` and `reasoning` are plain
 * strings, while some OpenRouter-style providers wrap the text as `{ text }`.
 * Returns "" when the field carries no reasoning text.
 */
function reasoningTextFrom(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const text = (raw as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

/**
 * Races a stream read against the stall deadline: resolves `null` when the
 * gateway has delivered nothing for STREAM_STALL_TIMEOUT_MS, without leaving
 * the underlying read dangling (it settles on its own later and is ignored).
 */
async function readWithStallGuard(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<ReadableStreamReadResult<Uint8Array> | null> {
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<null>(resolve => {
        stallTimer = setTimeout(() => resolve(null), STREAM_STALL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
  }
}

/**
 * Reads a streamed OpenAI-compatible chat completion for the agent loop: text
 * deltas are forwarded to `onChunk` as they arrive, and `delta.tool_calls`
 * fragments are stitched back into complete tool calls. Falls back to the
 * buffered JSON body when the gateway ignores the `stream` flag.
 */
export async function readGatewayStreamedChatResult(
  response: Response,
  resolvedModel: string,
  onChunk: (chunk: string) => void,
  onReasoning?: (chunk: string) => void
): Promise<StreamedGatewayChat> {
  const isEventStream =
    response.body !== null &&
    (response.headers.get("content-type") ?? "").includes("text/event-stream");
  if (!isEventStream) {
    const payload = (await response.json().catch(() => undefined)) as
      | {
          choices?: Array<{ message?: GatewayChoiceMessage }>;
          model?: string;
          usage?: GatewayCompletion["usage"];
        }
      | undefined;
    const choice = payload?.choices?.[0]?.message;
    const { text, toolCalls } = parseGatewayChoiceMessage(choice);
    if (text) onChunk(text);
    const bufferedReasoning =
      reasoningTextFrom(
        (choice as { reasoning_content?: unknown } | undefined)
          ?.reasoning_content
      ) ||
      reasoningTextFrom(
        (choice as { reasoning?: unknown } | undefined)?.reasoning
      );
    if (bufferedReasoning) onReasoning?.(bufferedReasoning);
    return {
      text,
      toolCalls,
      model: payload?.model ?? resolvedModel,
      usage: payload?.usage ?? null,
      error: (payload as { error?: { message?: string } } | undefined)?.error
        ?.message ?? null,
      finishReason:
        (payload as
          | { choices?: Array<{ finish_reason?: string }> }
          | undefined)?.choices?.[0]?.finish_reason ?? null,
      malformedFragments: 0,
      reasoning: bufferedReasoning,
    };
  }
  let text = "";
  let reasoning = "";
  let model: string | null = null;
  let streamError: string | null = null;
  let finishReason: string | null = null;
  let malformedFragments = 0;
  let streamUsage: GatewayCompletion["usage"] | null = null;
  const calls: Array<{ id: string; name: string; arguments: string }> = [];
  try {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const framer = createSseLineFramer(line => {
      const data = sseDataPayload(line);
      if (data === null || data === "[DONE]") return;
      try {
          const event = JSON.parse(data) as {
            error?: { message?: string } | string;
            model?: string;
            usage?: GatewayCompletion["usage"] | null;
            choices?: Array<{
              finish_reason?: string;
              delta?: {
                content?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  type?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
          };
          if (typeof event.model === "string" && event.model) {
            model = event.model;
          }
          // Streamed usage arrives on the final event, often as a
          // usage-only chunk with no delta. Capture it before the delta
          // guard below so settlement prices streamed replies at the same
          // model rate as buffered ones instead of the one-unit floor.
          if (event.usage) {
            streamUsage = event.usage;
          }
          if (typeof event.error === "string") {
            streamError = streamError ?? event.error;
          } else if (
            event.error &&
            typeof event.error.message === "string" &&
            event.error.message
          ) {
            streamError = streamError ?? event.error.message;
          }
          const lastChoice = event.choices?.[0];
          if (
            lastChoice &&
            typeof lastChoice.finish_reason === "string" &&
            lastChoice.finish_reason
          ) {
            finishReason = lastChoice.finish_reason;
          }
          const delta = lastChoice?.delta;
          if (!delta) return;
          const reasoningChunk =
            reasoningTextFrom(
              (delta as { reasoning_content?: unknown }).reasoning_content
            ) ||
            reasoningTextFrom((delta as { reasoning?: unknown }).reasoning);
          if (reasoningChunk.length > 0) {
            reasoning += reasoningChunk;
            onReasoning?.(reasoningChunk);
          }
          if (typeof delta.content === "string" && delta.content.length > 0) {
            text += delta.content;
            onChunk(delta.content);
          }
          for (const fragment of delta.tool_calls ?? []) {
            const index =
              typeof fragment.index === "number" ? fragment.index : 0;
            const slot = (calls[index] ??= {
              id: "",
              name: "",
              arguments: "",
            });
            if (typeof fragment.id === "string" && fragment.id) {
              slot.id = fragment.id;
            }
            if (
              typeof fragment.function?.name === "string" &&
              fragment.function.name
            ) {
              slot.name = fragment.function.name;
            }
            if (typeof fragment.function?.arguments === "string") {
              slot.arguments += fragment.function.arguments;
            }
          }
      } catch {
          // Ignore malformed stream fragments, but count them so an empty
          // completion can be diagnosed from the server logs.
          malformedFragments += 1;
        }
    });
    while (true) {
      const read = await readWithStallGuard(reader);
      if (!read) {
        // The gateway went silent mid-stream (proxy timeout, dropped
        // connection) instead of throwing - cancel and fail as unavailable so
        // the agent loop can retry instead of hanging forever.
        await reader.cancel().catch(() => {});
        throw new AiGatewayClientError(
          "The AI service stopped responding mid-stream. Please retry shortly.",
          "unavailable"
        );
      }
      if (read.done) break;
      framer.push(decoder.decode(read.value, { stream: true }));
    }
  } catch (error) {
    if (error instanceof AiGatewayClientError) throw error;
    throw new AiGatewayClientError(
      "The AI service interrupted the response stream. Please retry shortly.",
      "unavailable"
    );
  }
  const toolCalls: GatewayToolCall[] = calls
    .filter(call => call.name)
    .map(call => ({
      id: call.id || `call-${Math.random().toString(36).slice(2)}`,
      name: call.name,
      arguments: call.arguments || "{}",
    }));
  return {
    text,
    toolCalls,
    model: model ?? resolvedModel,
    usage: streamUsage,
    error: streamError,
    finishReason,
    malformedFragments,
    reasoning,
  };
}

export async function chatWithAiGateway(
  ownerId: number,
  messages: GatewayChatMessage[],
  options: {
    tools?: GatewayToolDefinition[];
    /**
     * Explicit upstream model id (e.g. the chat's selected premium model).
     * When set it becomes the head of the routing chain and the default
     * primary → fallback chain follows behind it, so a failure on the chosen
     * model still degrades to a working model instead of erroring out.
     * Omitted = the built-in chain, which is exactly what `nova-pro` means.
     */
    model?: string;
    /**
     * The chat's selected deep-thinking effort ("auto" or a deeper level).
     * Sent to reasoning-capable models as `reasoning_effort`; ignored on
     * models the gateway does not accept it on. "auto" classifies the
     * request's own text into low/medium/high; with no text to classify
     * the model keeps its deployment/provider default.
     */
    effort?: string;
    /** When set, the final text streams chunk-by-chunk as it arrives. */
    onChunk?: (chunk: string) => void;
    /** When set, the model's private reasoning streams as it arrives. */
    onReasoning?: (chunk: string) => void;
    /** Abort in-flight completions when the user stops the run (/stop). */
    signal?: AbortSignal;
  } = {}
): Promise<GatewayChatResult> {
  await assertActiveAccess(ownerId);
  // Premium models are a paid-tier feature, and this check runs on the send
  // path so a model id can never be smuggled past the composer's own gate.
  // The tier decides what to ask for: a Plus model needs Plus or Pro, a Pro
  // model needs Pro (a paid plan or a console-operator role). The free model
  // (or an id the catalogue does not know) falls through to the built-in
  // chain, which is exactly what `nova-pro` means.
  const selectedModel = getChatModelById(options.model);
  if (selectedModel && selectedModel.tier !== "free") {
    const access = await getModelAccessForUser(ownerId);
    if (!modelIsUnlocked(selectedModel.tier, access)) {
      throw new AiGatewayClientError(
        `${modelUpgradeMessage(selectedModel.tier)} Or keep using the free Nova Lite model.`,
        "client_error"
      );
    }
  }
  // Provider-aware readiness + credential preflight run BEFORE any usage is
  // claimed: a missing/placeholder credential for the selected model's
  // provider (e.g. BYNARA_API_KEY_1 for the NaraRouter slots) must fail fast
  // without burning the daily credit, referral unit, or workspace request
  // count. An entitled NaraRouter selection and an LLMFlux selection are
  // gated on their own provider's credential alone — Pollinations health no
  // longer blocks either.
  const selectedUpstream = selectedModel?.upstreamModel;
  const nararouterEntitledHop = !!(
    selectedUpstream && NARAROUTER_MODELS.has(selectedUpstream)
  );
  const llmfluxEntitledHop = !!(
    selectedUpstream && LLMFLUX_MODELS.has(selectedUpstream)
  );
  assertHopCredentialConfigured(selectedUpstream, nararouterEntitledHop, llmfluxEntitledHop);
  await assertAiGatewayReady(
    nararouterEntitledHop
      ? { nararouterEntitledHop: true, model: selectedUpstream }
      : llmfluxEntitledHop
        ? { model: selectedUpstream, llmfluxEntitledHop: true }
        : undefined
  );
  const fundedBy = await claimDailyUsageOrThrow(ownerId);
  const maxRequests = getMaxRequests();
  const claim = await claimInferenceRequestForUser(ownerId, maxRequests);
  if (!claim) {
    throw new AiGatewayClientError(
      "This workspace has reached Nova’s configured AI request allowance. New inference requests are blocked until an administrator explicitly raises the cap.",
      "allowance_reached"
    );
  }
  // Routing chain: Nova Pro asks Pollinations' decision service to choose the
  // first hop from its four-model pool, then keeps the other three as ordered
  // transient-failure fallbacks. Other catalogue entries retain the normal
  // explicit-model -> built-in-chain behavior.
  const fullChain = selectedModel?.upstreamModel === NOVA_ULTRA_ROUTER_MODEL
    ? novaUltraModelChain(await chooseNovaUltraModel(messages, options.signal))
    : chatModelChain(selectedModel?.upstreamModel);
  // Text-only hops cannot read attached images, so an image turn never falls
  // back onto them. The first hop is kept even if it is text-only, because the
  // caller chose it explicitly.
  const chain = messagesHaveImages(messages)
    ? fullChain.filter((entry, index) => index === 0 || !TEXT_ONLY_GATEWAY_MODELS.has(entry.model))
    : fullChain;
  let streamedBeforeFallback = false;
  const trackingOnChunk = options.onChunk
    ? (chunk: string) => {
        if (chunk) streamedBeforeFallback = true;
        options.onChunk!(chunk);
      }
    : undefined;
  const attemptOptions = { ...options, ...(trackingOnChunk ? { onChunk: trackingOnChunk } : {}) };
  let lastError: unknown;
  for (let index = 0; index < chain.length; index += 1) {
    const entry = chain[index];
    // A streamed hop sends response headers before generation starts, so a
    // wedged hop that never responds is abandoned quickly while a fallback
    // waits behind it; the final hop keeps the patient chat timeout.
    const requestTimeoutMs =
      options.onChunk && index + 1 < chain.length
        ? Math.min(CHAT_REQUEST_TIMEOUT_MS, STREAMED_FALLBACK_HEADERS_TIMEOUT_MS)
        : CHAT_REQUEST_TIMEOUT_MS;
    try {
      const result = await attemptGatewayChat(
        claim,
        maxRequests,
        messages,
        attemptOptions,
        entry,
        requestTimeoutMs
      );
      await settleGatewayUsage(ownerId, result.model, result.usage, fundedBy);
      return result;
    } catch (error) {
      lastError = error;
      const retryable =
        error instanceof AiGatewayClientError &&
        isFallbackRetryableKind(error.kind);
      if (retryable && index + 1 < chain.length) {
        console.warn(
          `[AI gateway] model ${entry.model} failed (${(error as AiGatewayClientError).kind})${streamedBeforeFallback ? " after streaming partial output" : ""}; falling back to ${chain[index + 1].model}`
        );
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

/**
 * A public, unauthenticated STREAMED chat completion for Nova's Q&A assistant.
 *
 * Like `chatWithPublicAiGateway` it claims no workspace allowance or credits,
 * so it must only be called by a route that enforces its own input caps and
 * rate limits (see `server/supportBot.ts`). It walks the same primary →
 * fallback chain, but forwards every delta through `onChunk` as it arrives so
 * the widget can render the answer while it is being written.
 *
 * Fallback is only safe BEFORE the first delta: once text has been sent to the
 * client, switching to another model would interleave two answers. A failure
 * after the first delta therefore surfaces as an error instead.
 */
export async function streamPublicAiGateway(
  messages: GatewayChatMessage[],
  options: {
    maxTokens?: number;
    onChunk: (chunk: string) => void;
    signal?: AbortSignal;
  }
): Promise<{ text: string; model: string }> {
  await assertAiGatewayReady();
  const maxTokens = Math.min(Math.max(options.maxTokens ?? 600, 64), 1_200);
  const chain = gatewayModelChain();
  let lastError: unknown;

  for (let index = 0; index < chain.length; index += 1) {
    const entry = chain[index];
    let emitted = false;
    try {
      const response = await gatewayFetch(
        "/chat/completions",
        {
          method: "POST",
          body: JSON.stringify({
            model: entry.model,
            messages,
            max_tokens: maxTokens,
            temperature: 0.2,
            stream: true,
          }),
        },
        PUBLIC_CHAT_TIMEOUT_MS,
        options.signal
      );

      if (!response.ok) {
        const payload = (await response.json().catch(() => undefined)) as
          | GatewayCompletion
          | { error?: { message?: string } }
          | undefined;
        const message = gatewayErrorMessageFromPayload(payload);
        throw new AiGatewayClientError(
          message ??
            describeGatewayError(payload, response.status) ??
            "Nova’s AI service is temporarily unavailable. Please retry shortly.",
          classifyGatewayHttpError(response.status)
        );
      }

      const completion = await readGatewayStreamedCompletion(
        response,
        chunk => {
          emitted = true;
          options.onChunk(chunk);
        }
      );
      const text = completion.text?.trim() ?? "";
      if (!text) {
        throw new AiGatewayClientError(
          "The AI service returned an invalid completion. Please retry shortly.",
          "invalid_response"
        );
      }
      return { text, model: completion.model ?? entry.model };
    } catch (error) {
      lastError = error;
      const retryable =
        !emitted &&
        error instanceof AiGatewayClientError &&
        isFallbackRetryableKind(error.kind);
      if (retryable && index + 1 < chain.length) {
        console.warn(
          `[AI gateway] public model ${entry.model} failed (${(error as AiGatewayClientError).kind}); falling back to ${chain[index + 1].model}`
        );
        continue;
      }
      throw error;
    }
  }

  throw lastError;
}

/**
 * A public, unauthenticated chat completion for Nova's Q&A assistant. This is
 * intentionally separate from `chatWithAiGateway`: it claims no workspace
 * allowance or daily credits, so it must only be called by a route that
 * enforces its own input caps and rate limits (see `server/supportBot.ts`).
 *
 * It walks the same primary → fallback chain and retries transient failures.
 * Responses are buffered rather than streamed; the widget uses the streamed
 * entry point above and falls back to this one when a stream cannot be opened.
 */
export async function chatWithPublicAiGateway(
  messages: GatewayChatMessage[],
  options: { maxTokens?: number; signal?: AbortSignal } = {}
): Promise<{ text: string; model: string }> {
  await assertAiGatewayReady();
  const maxTokens = Math.min(Math.max(options.maxTokens ?? 600, 64), 1_200);
  const chain = gatewayModelChain();
  let lastError: unknown;

  for (let index = 0; index < chain.length; index += 1) {
    const entry = chain[index];
    try {
      const response = await gatewayFetch(
        "/chat/completions",
        {
          method: "POST",
          body: JSON.stringify({
            model: entry.model,
            messages,
            max_tokens: maxTokens,
            temperature: 0.2,
          }),
        },
        PUBLIC_CHAT_TIMEOUT_MS,
        options.signal
      );

      if (!response.ok) {
        const payload = (await response.json().catch(() => undefined)) as
          | GatewayCompletion
          | { error?: { message?: string } }
          | undefined;
        const message = gatewayErrorMessageFromPayload(payload);
        throw new AiGatewayClientError(
          message ??
            describeGatewayError(payload, response.status) ??
            "Nova’s AI service is temporarily unavailable. Please retry shortly.",
          classifyGatewayHttpError(response.status)
        );
      }

      const payload = (await response.json().catch(() => undefined)) as
        | {
            choices?: Array<{ message?: GatewayChoiceMessage }>;
            model?: string;
          }
        | undefined;
      const { text } = parseGatewayChoiceMessage(
        payload?.choices?.[0]?.message
      );
      if (!text.trim()) {
        throw new AiGatewayClientError(
          "The AI service returned an invalid completion. Please retry shortly.",
          "invalid_response"
        );
      }
      return {
        text: text.trim(),
        model: payload?.model ?? entry.model,
      };
    } catch (error) {
      lastError = error;
      const retryable =
        error instanceof AiGatewayClientError &&
        isFallbackRetryableKind(error.kind);
      if (retryable && index + 1 < chain.length) {
        console.warn(
          `[AI gateway] public model ${entry.model} failed (${(error as AiGatewayClientError).kind}); falling back to ${chain[index + 1].model}`
        );
        continue;
      }
      throw error;
    }
  }

  throw lastError;
}

/**
 * One OpenAI-compatible chat attempt against the resolved model, streaming or
 * buffered. The request's inference allowance was already claimed by the caller.
 */
async function attemptGatewayChat(
  claim: NonNullable<
    Awaited<ReturnType<typeof claimInferenceRequestForUser>>
  >,
  maxRequests: number | null,
  messages: GatewayChatMessage[],
  options: {
    tools?: GatewayToolDefinition[];
    onChunk?: (chunk: string) => void;
    onReasoning?: (chunk: string) => void;
    signal?: AbortSignal;
    effort?: string;
  },
  entry: GatewayChainEntry,
  requestTimeoutMs: number
): Promise<GatewayChatResult> {
  const resolvedModel = entry.model;
  // reasoning_content is a Kimi K3-family replay field (see
  // GatewayChatMessage): it crosses only to a hop that requires it. When
  // a Kimi hop fails transiently, the fallback hop (GPT/GLM/...) receives
  // the same conversation without the field, so another provider's
  // strict request schema never sees a field it did not produce.
  const requestMessages = isKimiK3Model(resolvedModel)
    ? messages
    : messages.some(message => message.reasoning_content)
      ? messages.map(message => {
          if (!message.reasoning_content) return message;
          const rest = { ...message };
          delete rest.reasoning_content;
          return rest;
        })
      : messages;
  // The gateway occasionally returns a 200 completion with no text and no
  // tool calls (seen on long tool-calling runs). One automatic retry absorbs
  // those transient empties so the user never sees a dead reply; the request
  // allowance was already claimed once, so the retry does not double-charge.
  const EMPTY_COMPLETION_RETRIES = 1;
  const fetchChatCompletion = () =>
    gatewayFetch(
      "/chat/completions",
      {
        method: "POST",
        body: JSON.stringify({
          model: resolvedModel,
          messages: requestMessages,
          // Deep thinking for every reasoning-capable model: GLM-4.5+ takes
          // thinking.type=enabled, and GLM-5.2+/Coarena models take
          // reasoning_effort - the chat's selected effort, or auto resolved
          // from this request's text (requestEffort.ts).
          ...reasoningParamsForModel(
            resolvedModel,
            options.effort,
            lastUserText(messages)
          ),
          ...(options.tools?.length
            ? { tools: options.tools, tool_choice: "auto" }
            : {}),
          // Ask streamed routes for a final usage chunk so streamed replies
          // settle at their model rate instead of the one-unit floor.
          ...(options.onChunk
            ? { stream: true, stream_options: { include_usage: true } }
            : {}),
        }),
      },
      requestTimeoutMs,
      options.signal,
      entry.nararouterEntitledHop,
      entry.llmfluxEntitledHop
    );
  const describeEmptyCompletion = (details: string[]) => {
    const suffix = details.length ? ` (${details.join("; ")})` : "";
    console.warn(
      `[AI gateway] empty completion for model ${resolvedModel}${suffix}`
    );
  };
  if (options.onChunk) {
    let streamed: StreamedGatewayChat | null = null;
    let upstreamError: string | null = null;
    for (
      let attempt = 0;
      attempt <= EMPTY_COMPLETION_RETRIES && !streamed;
      attempt += 1
    ) {
      const response = await fetchChatCompletion();
      if (!response.ok) {
        const payload = (await response.json().catch(() => undefined)) as
          | GatewayCompletion
          | { error?: { message?: string } }
          | undefined;
        const message = gatewayErrorMessageFromPayload(payload);
        throw new AiGatewayClientError(
          message ??
            describeGatewayError(payload, response.status) ??
            "Nova’s AI service is temporarily unavailable. Please retry shortly.",
          classifyGatewayHttpError(response.status)
        );
      }
      const attemptResult = await readGatewayStreamedChatResult(
        response,
        resolvedModel,
        options.onChunk,
        options.onReasoning
      );
      if (attemptResult.text || attemptResult.toolCalls.length) {
        streamed = attemptResult;
        break;
      }
      upstreamError = attemptResult.error ?? upstreamError;
      describeEmptyCompletion([
        ...(upstreamError ? [`error: ${upstreamError}`] : []),
        ...(attemptResult.finishReason
          ? [`finish_reason=${attemptResult.finishReason}`]
          : []),
        ...(attemptResult.malformedFragments
          ? [`${attemptResult.malformedFragments} malformed fragments`]
          : []),
        ...(attempt < EMPTY_COMPLETION_RETRIES
          ? ["retrying"]
          : ["giving up"]),
      ]);
    }
    if (!streamed) {
      throw new AiGatewayClientError(
        upstreamError
          ? `The AI service returned an error completion: ${upstreamError}`
          : "The AI service returned an invalid completion. Please retry shortly.",
        "invalid_response"
      );
    }
    return {
      text: streamed.text,
      toolCalls: streamed.toolCalls,
      ...(streamed.reasoning ? { reasoning: streamed.reasoning } : {}),
      model: streamed.model ?? resolvedModel,
      usage: streamed.usage,
      allowance: allowanceSummary(maxRequests, claim.usedRequests),
    };
  }
  let buffered: {
    text: string;
    toolCalls: GatewayToolCall[];
    payload: GatewayCompletion | Record<string, unknown>;
    reasoning?: string;
  } | null = null;
  let bufferedUpstreamError: string | null = null;
  for (
    let attempt = 0;
    attempt <= EMPTY_COMPLETION_RETRIES && !buffered;
    attempt += 1
  ) {
    const response = await fetchChatCompletion();
    if (!response.ok) {
      const errorPayload = (await response.json().catch(() => undefined)) as
        | GatewayCompletion
        | { error?: { message?: string } }
        | undefined;
      const message = gatewayErrorMessageFromPayload(errorPayload);
      throw new AiGatewayClientError(
        message ??
          describeGatewayError(errorPayload, response.status) ??
          "Nova’s AI service is temporarily unavailable. Please retry shortly.",
        classifyGatewayHttpError(response.status)
      );
    }
    const payload = (await response.json().catch(() => undefined)) as
      | GatewayCompletion
      | {
          choices?: Array<{ message?: GatewayChoiceMessage }>;
          model?: string;
          usage?: GatewayCompletion["usage"];
          error?: { message?: string };
        }
      | undefined;
    const choice = (
      payload as
        | { choices?: Array<{ message?: GatewayChoiceMessage }> }
        | undefined
    )?.choices?.[0]?.message;
    const { text, toolCalls } = parseGatewayChoiceMessage(choice);
    const bufferedReasoning =
      reasoningTextFrom(
        (choice as { reasoning_content?: unknown } | undefined)
          ?.reasoning_content
      ) ||
      reasoningTextFrom(
        (choice as { reasoning?: unknown } | undefined)?.reasoning
      );
    if (bufferedReasoning) options.onReasoning?.(bufferedReasoning);
    if (text || toolCalls.length) {
      buffered = { text, toolCalls, payload: payload ?? {}, ...(bufferedReasoning ? { reasoning: bufferedReasoning } : {}) };
      break;
    }
    bufferedUpstreamError =
      (payload as { error?: { message?: string } } | undefined)?.error
        ?.message ?? bufferedUpstreamError;
    describeEmptyCompletion([
      ...(bufferedUpstreamError ? [`error: ${bufferedUpstreamError}`] : []),
      ...(attempt < EMPTY_COMPLETION_RETRIES ? ["retrying"] : ["giving up"]),
    ]);
  }
  if (!buffered) {
    throw new AiGatewayClientError(
      bufferedUpstreamError
        ? `The AI service returned an error completion: ${bufferedUpstreamError}`
        : "The AI service returned an invalid completion. Please retry shortly.",
      "invalid_response"
    );
  }
  return {
    text: buffered.text,
    toolCalls: buffered.toolCalls,
    ...(buffered.reasoning ? { reasoning: buffered.reasoning } : {}),
    model:
      (buffered.payload as { model?: string } | undefined)?.model ??
      resolvedModel,
    usage:
      (buffered.payload as { usage?: GatewayCompletion["usage"] } | undefined)
        ?.usage ?? null,
    allowance: allowanceSummary(maxRequests, claim.usedRequests),
  };

}
