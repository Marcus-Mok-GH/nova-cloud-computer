import { neonAuthBackupBaseUrls } from "./neonAuthUrls";

type NeonAuthVerificationOverrides = {
  issuer?: string;
  audience?: string;
  jwksUrl?: string;
};

/**
 * Neon Auth exposes its API below `/neondb/auth`, but signs access tokens with
 * the endpoint origin as both issuer and audience. Deriving all verification
 * values from the proxy base URL keeps the server and browser on one source of
 * truth and prevents stale optional overrides from invalidating valid tokens.
 */
export function resolveNeonAuthVerificationConfigList(
  primaryBaseUrl: string | undefined,
  backupBaseUrls: readonly (string | undefined)[] = [],
  overrides: NeonAuthVerificationOverrides = {},
): ReturnType<typeof resolveNeonAuthVerificationConfig>[] {
  const primary = resolveNeonAuthVerificationConfig(primaryBaseUrl, overrides);
  const normalizedPrimary = primaryBaseUrl?.trim().replace(/\/$/, "") ?? "";
  // Backup origins are only distinct when they have their own endpoint.
  // Keep the primary first so normal traffic validates with the primary
  // issuer; each backup remains a separate verification candidate for
  // failover signups (deduplicated, primary excluded).
  const extras = backupBaseUrls
    .map(url => url?.trim().replace(/\/$/, "") ?? "")
    .filter((url, index, all) => Boolean(url) && url !== normalizedPrimary && all.indexOf(url) === index);
  if (!extras.length) return [primary];
  return [primary, ...extras.map(url => resolveNeonAuthVerificationConfig(url))];
}

export function resolveNeonAuthVerificationConfig(
  baseUrl: string | undefined,
  overrides: NeonAuthVerificationOverrides = {},
) {
  const normalizedBaseUrl = baseUrl?.trim().replace(/\/$/, "") ?? "";
  // A malformed value (for example a marketplace placeholder such as
  // "provisioning" captured while a resource was still being created) must
  // never crash module init: env.ts is imported by the serverless entry, so
  // a throw here takes down every API route. Treat it as unset instead.
  let origin = "";
  if (normalizedBaseUrl) {
    try {
      const parsed = new URL(normalizedBaseUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origin = parsed.origin;
      }
    } catch {
      origin = "";
    }
    if (!origin) {
      console.warn(`[Neon Auth] Ignoring invalid NEON_AUTH base URL value: ${JSON.stringify(normalizedBaseUrl.slice(0, 80))}`);
    }
  }
  if (!origin) {
    return {
      baseUrl: "",
      issuer: overrides.issuer?.trim() ?? "",
      audience: overrides.audience?.trim() ?? "",
      jwksUrl: overrides.jwksUrl?.trim() ?? "",
    };
  }

  return {
    baseUrl: normalizedBaseUrl,
    issuer: origin,
    audience: origin,
    jwksUrl: `${normalizedBaseUrl}/.well-known/jwks.json`,
  };
}

export type NeonAuthVerificationConfig = ReturnType<typeof resolveNeonAuthVerificationConfig>;

const neonAuthVerification = resolveNeonAuthVerificationConfig(process.env.NEON_AUTH_BASE_URL, {
  issuer: process.env.NEON_AUTH_ISSUER,
  audience: process.env.NEON_AUTH_AUDIENCE,
  jwksUrl: process.env.NEON_AUTH_JWKS_URL,
});

const neonAuthVerificationList = resolveNeonAuthVerificationConfigList(
  process.env.NEON_AUTH_BASE_URL,
  neonAuthBackupBaseUrls(),
  {
    issuer: process.env.NEON_AUTH_ISSUER,
    audience: process.env.NEON_AUTH_AUDIENCE,
    jwksUrl: process.env.NEON_AUTH_JWKS_URL,
  },
);

export function resolvePublicBaseUrl() {
  const candidate = (process.env.NOVA_PUBLIC_BASE_URL ?? process.env.PUBLIC_BASE_URL ?? process.env.PUBLIC_APP_URL ?? "").trim();
  if (!candidate) {
    if (process.env.OAUTH_SERVER_URL) {
      try {
        return new URL(process.env.OAUTH_SERVER_URL).origin;
      } catch {
        return "";
      }
    }
    return "";
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return candidate.replace(/\/+$/, "");
  }
  // Keep any configured path prefix so webhook routes stay under it (e.g. /nova/api/telegram/...).
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}


/**
 * Voice-note transcription provider selection. Pollinations' unified API
 * (https://gen.pollinations.ai) is the default, but only when a Pollinations
 * key is present: setting POLLINATIONS_API_KEY (and no explicit
 * TRANSCRIPTION_API_BASE_URL / TRANSCRIPTION_API_KEY) opts into Pollinations,
 * while a legacy TRANSCRIPTION_API_KEY - which in existing deployments is an
 * OpenAI credential - keeps the former OpenAI endpoint and model, so that key
 * is never sent to Pollinations. TRANSCRIPTION_API_BASE_URL overrides the
 * endpoint for any OpenAI-compatible provider (OpenAI, Groq, Pollinations,
 * ...); TRANSCRIPTION_MODEL overrides the model; TRANSCRIPTION_API_KEY takes
 * precedence over POLLINATIONS_API_KEY.
 */
export function resolveTranscriptionConfig() {
  const pollinationsKey = (process.env.POLLINATIONS_API_KEY ?? "").trim();
  const explicitKey = (process.env.TRANSCRIPTION_API_KEY ?? "").trim();
  const explicitBaseUrl = (process.env.TRANSCRIPTION_API_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const explicitModel = (process.env.TRANSCRIPTION_MODEL ?? "").trim();
  const usePollinations = !explicitBaseUrl && !!pollinationsKey && !explicitKey;
  const apiBaseUrl = explicitBaseUrl || (usePollinations ? "https://gen.pollinations.ai/v1" : "https://api.openai.com/v1");
  return {
    transcriptionApiBaseUrl: apiBaseUrl,
    transcriptionApiKey: explicitKey || pollinationsKey,
    transcriptionModel: explicitModel || (apiBaseUrl.includes("gen.pollinations.ai") ? "openai/whisper-large-v3" : "whisper-1"),
  };
}

/** Pollinations' OpenAI-compatible unified API base URL. */
const POLLINATIONS_API_BASE_URL = "https://gen.pollinations.ai/v1";
const POLLINATIONS_HOSTNAME = "gen.pollinations.ai";
/** Coarena's OpenAI-compatible API base URL. */
const COARENA_API_BASE_URL = "https://coarena.ai/api/v1";
const COARENA_HOSTNAME = "coarena.ai";

function hostnameForApiUrl(apiUrl: string) {
  try {
    return new URL(apiUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * The thinker sub-agent's transport. It runs on Coarena's OpenAI-compatible
 * API with GPT-6.1 Terra by default. THINKER_API_URL /
 * THINKER_API_KEY / THINKER_MODEL point it at any other
 * OpenAI-compatible endpoint, key or model id. Automatic credentials are
 * selected only for exact supported hostnames: Coarena uses COARENA_API_KEY
 * and Pollinations uses POLLINATIONS_API_KEY. Key-only legacy configurations
 * remain on their former Pollinations endpoint.
 */
export function resolveThinkerConfig() {
  const explicitBaseUrl = (process.env.THINKER_API_URL ?? "").trim().replace(/\/+$/, "");
  const explicitKey = (process.env.THINKER_API_KEY ?? "").trim();
  const explicitModel = (process.env.THINKER_MODEL ?? "").trim();
  const coarenaKey = (process.env.COARENA_API_KEY ?? "").trim();
  const pollinationsKey = (process.env.POLLINATIONS_API_KEY ?? "").trim();
  // Keep key-only legacy deployments on their former endpoint. Moving an
  // unknown THINKER_API_KEY to Coarena would silently cross a provider boundary.
  const legacyPollinationsKeyOnly =
    !explicitBaseUrl && (!!explicitKey || (!coarenaKey && !!pollinationsKey));
  const apiUrl = explicitBaseUrl || (legacyPollinationsKeyOnly ? POLLINATIONS_API_BASE_URL : COARENA_API_BASE_URL);
  const hostname = hostnameForApiUrl(apiUrl);
  return {
    /** The thinker's OpenAI-compatible base URL. */
    thinkerApiUrl: apiUrl,
    /** The thinker's credential: its dedicated name first, then the endpoint's own key. */
    thinkerApiKey:
      explicitKey ||
      (hostname === COARENA_HOSTNAME ? coarenaKey : hostname === POLLINATIONS_HOSTNAME ? (process.env.POLLINATIONS_API_KEY ?? "").trim() : ""),
    /** The thinker's model id; defaults to Coarena's GPT-6.1 Terra. */
    thinkerModel: explicitModel || (legacyPollinationsKeyOnly ? "community/morriszdweck/glm-5.3-flash-free" : "gpt-6-1-terra"),
  };
}
/** The hosted NVIDIA NIM coder endpoint whose served models the default below tracks. */
const NIM_HOSTED_API_BASE_URL = "https://integrate.api.nvidia.com/v1";

/**
 * The coder sub-agent's (Nova's editor) transport. The editor is the one
 * specialist that does not run on NVIDIA NIM by default: it calls Pollinations'
 * unified API (https://gen.pollinations.ai), whose
 * openai/gpt-6-luna is the same chat model the built-in AI gateway runs on,
 * with tool calling and a 1M-token context. NVIDIA_NIM_CODER_API_URL points the editor at any other
 * OpenAI-compatible endpoint, NVIDIA_NIM_CODER_MODEL sets its model id, and
 * NVIDIA_NIM_CODER_API_KEY sets its credential - so a self-hosted or NIM
 * endpoint still works without a code change. The key follows the endpoint: a
 * Pollinations endpoint uses POLLINATIONS_API_KEY, any other endpoint falls
 * back to the NVIDIA NIM credentials, and pointing the endpoint back at the
 * hosted NIM default restores the Kimi K3 model id. That keeps a key from ever
 * being sent to a host it does not belong to.
 */
export function resolveCoderConfig() {
  const explicitBaseUrl = (process.env.NVIDIA_NIM_CODER_API_URL ?? "").trim().replace(/\/+$/, "");
  const explicitKey = (process.env.NVIDIA_NIM_CODER_API_KEY ?? "").trim();
  const explicitModel = (process.env.NVIDIA_NIM_CODER_MODEL ?? "").trim();
  const apiUrl = explicitBaseUrl || POLLINATIONS_API_BASE_URL;
  const usePollinations = apiUrl.includes("gen.pollinations.ai");
  const defaultModel = usePollinations
    ? "openai/gpt-6-luna"
    : apiUrl === NIM_HOSTED_API_BASE_URL
      ? "moonshotai/kimi-k3"
      : "";
  return {
    /** The editor sub-agent's OpenAI-compatible base URL. */
    nimCoderApiUrl: apiUrl,
    /** The editor sub-agent's credential: its dedicated name first, then the key matching the endpoint. */
    nimCoderApiKey: explicitKey || (usePollinations ? (process.env.POLLINATIONS_API_KEY ?? "").trim() : resolveNimApiKey()),
    /** The editor sub-agent's model id: an env override, else the endpoint's default (empty for a custom endpoint until one is set). */
    nimCoderModel: explicitModel || defaultModel,
  };
}

/**
 * Resolves the NVIDIA NIM API key - the personal agents' credential and the
 * coder's fallback when its endpoint is not Pollinations. The dedicated
 * NVIDIA_NIM_API_KEY wins; NVIDIA_NIM_GATEWAY_TOKEN, NVIDIA_API_KEY, or
 * NOVA_NVIDIA_GATEWAY_TOKEN work as fallbacks because they authenticate against
 * the same hosted NIM endpoint, so an already-configured deployment needs no
 * new secrets. Empty string when none is set.
 */
export function resolveNimApiKey(source: NodeJS.ProcessEnv = process.env) {
  const candidates = [
    source.NVIDIA_NIM_API_KEY,
    source.NVIDIA_NIM_GATEWAY_TOKEN,
    source.NVIDIA_API_KEY,
    source.NOVA_NVIDIA_GATEWAY_TOKEN,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "";
}

export const ENV = {
  // Retained for optional legacy modules that are not part of the Vercel runtime.
  appId: process.env.VITE_APP_ID ?? "",
  /** Prefer a dedicated session secret, then retain backward compatibility with legacy and existing server-only secrets. */
  cookieSecret: process.env.NOVA_SESSION_SECRET ?? process.env.JWT_SECRET ?? process.env.MODEL_CREDENTIAL_SECRET ?? process.env.POSTGRES_PASSWORD ?? process.env.DATABASE_URL ?? "",
  oAuthServerUrl: process.env.OAUTH_SERVER_URL ?? "",
  ownerOpenId: process.env.OWNER_OPEN_ID ?? "",
  databaseUrl: process.env.DATABASE_URL ?? "",
  neonAuthVerificationList,
  neonAuthVerificationConfigs: neonAuthVerificationList,
  neonAuthBaseUrl: neonAuthVerification.baseUrl,
  neonAuthBackupBaseUrl: process.env.NEON_AUTH_BACKUP_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup2BaseUrl: process.env.NEON_AUTH_BACKUP2_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup3BaseUrl: process.env.NEON_AUTH_BACKUP3_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup4BaseUrl: process.env.NEON_AUTH_BACKUP4_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup5BaseUrl: process.env.NEON_AUTH_BACKUP5_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup6BaseUrl: process.env.NEON_AUTH_BACKUP6_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup7BaseUrl: process.env.NEON_AUTH_BACKUP7_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup8BaseUrl: process.env.NEON_AUTH_BACKUP8_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup9BaseUrl: process.env.NEON_AUTH_BACKUP9_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup10BaseUrl: process.env.NEON_AUTH_BACKUP10_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup11BaseUrl: process.env.NEON_AUTH_BACKUP11_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup12BaseUrl: process.env.NEON_AUTH_BACKUP12_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup13BaseUrl: process.env.NEON_AUTH_BACKUP13_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup14BaseUrl: process.env.NEON_AUTH_BACKUP14_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup15BaseUrl: process.env.NEON_AUTH_BACKUP15_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup16BaseUrl: process.env.NEON_AUTH_BACKUP16_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup17BaseUrl: process.env.NEON_AUTH_BACKUP17_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup18BaseUrl: process.env.NEON_AUTH_BACKUP18_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup19BaseUrl: process.env.NEON_AUTH_BACKUP19_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  neonAuthBackup20BaseUrl: process.env.NEON_AUTH_BACKUP20_BASE_URL?.trim().replace(/\/$/, "") ?? "",
  /** Every configured standby Neon Auth endpoint, in failover order. */
  neonAuthBackupBaseUrls: neonAuthBackupBaseUrls(),
  neonAuthIssuer: neonAuthVerification.issuer,
  neonAuthAudience: neonAuthVerification.audience,
  neonAuthJwksUrl: neonAuthVerification.jwksUrl,
  /** Prefer an application-specific secret; Vercel-managed Postgres credentials provide a secure fallback. */
  modelCredentialSecret: process.env.MODEL_CREDENTIAL_SECRET ?? process.env.POSTGRES_PASSWORD ?? process.env.DATABASE_URL ?? "",
  isProduction: process.env.NODE_ENV === "production",
  forgeApiUrl: process.env.BUILT_IN_FORGE_API_URL ?? "",
  forgeApiKey: process.env.BUILT_IN_FORGE_API_KEY ?? "",
  /** Public HTTPS base URL used to register the Telegram webhook (NOVA_PUBLIC_BASE_URL > PUBLIC_BASE_URL > PUBLIC_APP_URL). Falls back to the OAUTH_SERVER_URL origin. */
  publicBaseUrl: resolvePublicBaseUrl(),
  /** Server-wide Telegram bot that works without any per-user configuration; the app auto-registers its webhook. Empty string when unset. */
  defaultTelegramBotToken: process.env.DEFAULT_TELEGRAM_BOT_TOKEN ?? "",
  /** Prefer a dedicated HMAC secret for /api/agent/continue; existing server-only secrets provide a secure fallback so continuation chaining works without extra setup. Empty disables chaining. */
  agentContinueSecret: process.env.AGENT_CONTINUE_SECRET ?? process.env.NOVA_SESSION_SECRET ?? process.env.POSTGRES_PASSWORD ?? process.env.DATABASE_URL ?? "",
  /** Composio project API key enabling connector toolkits (GitHub, etc.). Empty string when unset. */
  composioApiKey: process.env.COMPOSIO_API_KEY ?? "",
  /** Exa AI API key powering the researcher sub-agent's deep web search. Empty string when unset. */
  exaApiKey: process.env.EXA_API_KEY ?? "",
  /** AgentMail API key powering real agent inboxes and email delivery. Empty string falls back to Nova-internal mail. */
  agentmailApiKey: process.env.AGENTMAIL_API_KEY ?? "",
  /**
   * Svix signing secret (`whsec_...`) of the AgentMail webhook that delivers
   * `message.received`. Empty disables the inbound webhook entirely - agents
   * then only see mail through the periodic inbox sync.
   */
  agentmailWebhookSecret: process.env.AGENTMAIL_WEBHOOK_SECRET ?? "",
  /** Resolved by resolveNimApiKey: the dedicated name, then the legacy gateway names. */
  nimApiKey: resolveNimApiKey(),
  /** NVIDIA NIM OpenAI-compatible base URL: the hosted NIM endpoint by default, a self-hosted NIM container works too. */
  nimApiUrl: process.env.NVIDIA_NIM_API_URL ?? "https://integrate.api.nvidia.com/v1",
  /**
   * The editor sub-agent's (the coder's) endpoint, model id and credential -
   * see resolveCoderConfig. It defaults to Pollinations' unified API serving
   * openai/gpt-6-luna; the thinker below runs on Coarena's GPT-6.1 Terra,
   * so each specialist reads its own transport.
   */
  ...resolveCoderConfig(),
  /**
   * The reasoning model the thinker sub-agent calls on Coarena (see
   * resolveThinkerConfig). THINKER_MODEL overrides it with a
   * smarter or cheaper reasoning model; THINKER_API_URL / THINKER_API_KEY
   * move the thinker to another OpenAI-compatible provider.
   */
  ...resolveThinkerConfig(),
  /** Netlify personal access token powering free live website deployments. Empty string when unset. */
  netlifyApiToken: process.env.NETLIFY_API_TOKEN ?? "",
  /**
   * Optional server-side GitHub access token (for example the output of
   * `gh auth token`). When it is set, the github connector's clone operation
   * can talk to GitHub directly and does not need a Composio OAuth connection;
   * the token stays on the server and never reaches the browser or sandbox.
   */
  get githubAccessToken() {
    return process.env.GITHUB_ACCESS_TOKEN ?? process.env.GITHUB_TOKEN ?? "";
  },
  /** Whop webhook signing secret (`whsec_...`). Empty disables the Whop webhook endpoint. */
  whopWebhookSecret: process.env.WHOP_WEBHOOK_SECRET ?? "",
  /** Voice-note transcription provider (see resolveTranscriptionConfig: Pollinations unified API by default, legacy OpenAI keys keep OpenAI). */
  ...resolveTranscriptionConfig(),
  /** Composio REST base URL (defaults to the hosted v3.1 API). */
  composioApiUrl: process.env.COMPOSIO_API_URL ?? "https://backend.composio.dev",
  /** How long the Telegram webhook waits for the model's own send_progress_update before sending a deterministic "still working" fallback note. Overridable so tests do not wait the real delay. */
};
