/**
 * OpenAI-compatible chat client for Nova's specialist sub-agents.
 *
 * The transport speaks plain OpenAI chat completions, so any compatible
 * provider can serve a specialist. The thinker runs on Coarena's GPT-6.1 Terra
 * with its own base URL, credential and model (see
 * `resolveThinkerConfig`); personal agents use the shared NVIDIA NIM defaults;
 * and the coder (Nova's editor) passes its own endpoint and key - Pollinations'
 * unified API by default. Nova's own model is served by its built-in AI
 * gateway; specialist delegates call their providers directly through this
 * small client. */

import { sleep } from "@shared/timing";
import { ENV } from "./_core/env";
import { createSseLineFramer, sseDataPayload } from "./sse";

/**
 * A deterministic configuration failure - a missing key, a missing model ID
 * for a custom endpoint, or a refused plaintext transport. Callers treat
 * these as non-retryable: no amount of retrying fixes a config problem.
 */
export class NimConfigError extends Error {}

/**
 * The endpoint rejected a request carrying `tools` (some NIM-served models
 * do not implement function calling). Callers fall back to plain chat.
 */
export class NimToolsUnsupportedError extends Error {}

/**
 * The endpoint refused the request because the conversation outgrew the
 * model's context window. This is NOT a tools-unsupported rejection even
 * though it usually shares the same 400 status, so callers with an agentic
 * loop (the autonomous editor) can compact their history and continue instead
 * of degrading to a single-shot reply that throws the specialist's progress
 * away. Non-retryable as sent: the payload itself must shrink first.
 */
export class NimContextLengthError extends Error {}

/**
 * Provider wording for an input that exceeded the model's context window.
 * Deliberately specific: a bare "max_tokens" would also match requests that
 * merely set an output cap, and misclassifying those as context overflow
 * would compact a healthy conversation for no reason.
 */
const CONTEXT_LENGTH_PATTERN =
  /context (?:length|window|limit)|maximum context|context[_\s-]?length[_\s-]?exceeded|too many input tokens|prompt is too long|input is too long|reduce the length of (?:the )?messages|exceeds the (?:model'?s )?maximum (?:context|input|prompt)/i;

/**
 * Whether a request has an API credential. Defaults to the shared NIM key;
 * callers that run against their own endpoint (the editor) pass their key so a
 * deployment that only holds that credential still counts as configured.
 */
export function isNimConfigured(apiKey?: string) {
  return (apiKey ?? ENV.nimApiKey).trim().length > 0;
}

/**
 * NIM-served models with a documented deep-reasoning parameter. Kimi K3 takes
 * `reasoning_effort: "max"` in the OpenAI-style payload (per NVIDIA's own
 * kimi-k3 example); K2.5+ thinking models accept the same field. The default
 * thinker (`gpt-6-1-terra` on Coarena) receives no NIM-specific reasoning
 * field. Other NIM models (and self-hosted endpoints serving anything else)
 * also get no extra fields, so a strict endpoint cannot be broken by an
 * unknown parameter.
 */
const NIM_REASONING_MODEL_PATTERN = /kimi-k(3|[2-9]\.[5-9])/i;

/** Deep-reasoning request fields for models that support them, else {}. */
export function nimReasoningParamsForModel(
  modelId: string
): Record<string, unknown> {
  return NIM_REASONING_MODEL_PATTERN.test(modelId)
    ? { reasoning_effort: "max" }
    : {};
}

export type NimChatOptions = {
  /** The task prompt for the model - complete and self-contained. */
  prompt: string;
  /** The system prompt steering the specialist's behavior and output shape. */
  systemPrompt: string;
  /** Model ID; defaults to the coder's configured model. */
  model?: string;
  /** OpenAI-compatible base URL; defaults to the shared NIM endpoint. */
  apiUrl?: string;
  /** Bearer credential; defaults to the shared NIM key. */
  apiKey?: string;
  /** Explicit reasoning effort for providers that accept the OpenAI-style field. */
  reasoningEffort?: "low" | "medium" | "high" | "max";
  /** Cap on the generated tokens (default 8192). */
  maxTokens?: number;
  /** Hard client-side cap on the request (default 240s, Vercel-bound). */
  timeoutMs?: number;
  /**
   * Absolute epoch-ms deadline the call must return before. Attempts and
   * retries are clamped and skipped so the request never runs past it - the
   * caller's run deadline would otherwise interrupt the specialist mid-flight
   * and discard its work. Unbounded when omitted.
   */
  deadlineAtMs?: number;
  /**
   * Live streaming callbacks. When either is set the request asks the
   * endpoint for SSE deltas and forwards reasoning/content chunks as they
   * arrive, so callers can show a specialist thinking in real time. An
   * endpoint that ignores `stream: true` still resolves through the
   * buffered body, with its reasoning/content delivered once at the end.
   */
  onReasoning?: (chunk: string) => void;
  onChunk?: (chunk: string) => void;
};

export type NimAgentToolCall = {
  id: string;
  name: string;
  arguments: string;
};

export type NimAgentMessage =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content?: string;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; content: string };

export type NimAgentTool = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type NimAgentChatOptions = {
  /** The full conversation so far - system prompt, task, tool results. */
  messages: NimAgentMessage[];
  /** The callable tools for this turn. */
  tools: NimAgentTool[];
  /** Model ID; defaults to the coder's configured model. */
  model?: string;
  /** OpenAI-compatible base URL; defaults to the shared NIM endpoint. */
  apiUrl?: string;
  /** Bearer credential; defaults to the shared NIM key. */
  apiKey?: string;
  /** Cap on the generated tokens (default 8192). */
  maxTokens?: number;
  /** Hard client-side cap on the request (default 240s, Vercel-bound). */
  timeoutMs?: number;
  /**
   * Absolute epoch-ms deadline the call must return before. Attempts and
   * retries are clamped and skipped so the request never runs past it - the
   * caller's run deadline would otherwise interrupt the specialist mid-flight
   * and discard its work. Unbounded when omitted.
   */
  deadlineAtMs?: number;
};

export type NimAgentReply =
  /** The reasoning text the model produced before its answer, when present. */
  | { kind: "text"; text: string; reasoning?: string }
  | {
      kind: "tool_calls";
      text: string;
      toolCalls: NimAgentToolCall[];
      reasoning?: string;
    };

/** The final text, tolerating a string or OpenAI-style content part array. */
function extractText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map(part =>
        part &&
        typeof part === "object" &&
        typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : ""
      )
      .join("")
      .trim();
  }
  return "";
}

/** The model, base URL and credential one specialist request runs against. */
type NimRequestTarget = {
  model: string;
  apiUrl: string;
  apiKey: string;
};

/**
 * Resolves a request's target. Explicit options win - the editor passes its own
 * endpoint and key so it does not follow the thinker's NIM configuration -
 * and everything else falls back to the shared NIM defaults.
 */
function resolveNimTarget(options: {
  model?: string;
  apiUrl?: string;
  apiKey?: string;
}): NimRequestTarget {
  return {
    model: options.model ?? ENV.nimCoderModel,
    apiUrl: options.apiUrl ?? ENV.nimApiUrl,
    apiKey: options.apiKey ?? ENV.nimApiKey,
  };
}

/** Shared endpoint/transport resolution for both chat variants. */
function nimChatEndpoint(target: NimRequestTarget): URL {
  if (!isNimConfigured(target.apiKey)) {
    throw new NimConfigError(
      "The coding specialist is not configured on this workspace - the workspace owner must finish setting it up."
    );
  }
  if (!target.model) {
    throw new NimConfigError(
      "A model ID is required when this workspace uses a custom model endpoint - ask the workspace owner to set one (e.g. 'z-ai/glm-5.3-flash')."
    );
  }
  const endpoint = new URL(
    `${target.apiUrl.replace(/\/+$/, "")}/chat/completions`
  );
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(
    endpoint.hostname
  );
  if (
    endpoint.protocol !== "https:" &&
    !(endpoint.protocol === "http:" && loopback)
  ) {
    // The key travels in the Authorization header: refuse to send it over
    // an unencrypted transport to anything that is not this machine.
    throw new NimConfigError(
      `Refusing to send the model API key over ${endpoint.protocol}//${endpoint.hostname} - the endpoint must be HTTPS (or HTTP on a loopback host).`
    );
  }
  return endpoint;
}

/** One OpenAI-style chat completion. Returns the raw message object. */
/** HTTP statuses whose failure is usually momentary (overload, rate limit). */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_NIM_ATTEMPTS = 4;
const MAX_RETRY_WAIT_MS = 90_000;
const RETRY_BACKOFF_MS = [1_000, 3_000, 8_000, 15_000];
/**
 * A retry (backoff wait plus another attempt) may only run when at least this
 * much of the caller's deadline remains. Without it, a specialist can spend
 * its whole segment on retries that were never going to fit and get its work
 * discarded as an interruption; with it, the specialist always hands its
 * result back before the run deadline passes.
 */
const MIN_ATTEMPT_BUDGET_MS = 1_000;

/** Retry delay from a Retry-After header when present and sane. */
function retryAfterMs(response: Response): number | undefined {
  const seconds = Number(response.headers.get("retry-after"));
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1_000, 60_000);
}

/**
 * The timeout for one attempt: the caller's cap, clamped to the time left
 * before the deadline, so an attempt can never outlive it. The cap is a hard
 * limit - a deadline with more room never raises it.
 */
export function resolveNimAttemptTimeoutMs(
  timeoutMs: number,
  remainingBeforeDeadlineMs: number
): number {
  return Math.min(timeoutMs, remainingBeforeDeadlineMs);
}

async function postNimChat(
  body: Record<string, unknown>,
  timeoutMs: number,
  options: {
    model?: string;
    apiUrl?: string;
    apiKey?: string;
    deadlineAtMs?: number;
    onReasoning?: (chunk: string) => void;
    onChunk?: (chunk: string) => void;
  } = {}
): Promise<{
  message?: {
    content?: unknown;
    tool_calls?: unknown;
    reasoning_content?: unknown;
  };
}> {
  const target = resolveNimTarget(options);
  const endpoint = nimChatEndpoint(target);
  const { deadlineAtMs } = options;
  const streaming = Boolean(options.onReasoning || options.onChunk);
  // Rate limits and pool overloads are routine on the shared NIM fleet;
  // a specialist that exits on the first 429 fails otherwise-completable
  // tasks. Retry transient failures with backoff, and give a request that
  // timed out exactly one second chance (NIM stalls are often momentary,
  // while a genuinely too-long generation would just reproduce itself).
  // When a deadline is supplied, attempts and retries stay inside it: the
  // run would otherwise kill a specialist that was still mid-request.
  const remainingBeforeDeadline = () =>
    deadlineAtMs === undefined
      ? Number.POSITIVE_INFINITY
      : deadlineAtMs - Date.now();
  // A retry may only run when its wait plus another attempt fit before the
  // deadline; otherwise the caller's own run deadline interrupts the request
  // and discards whatever work the specialist had already done.
  const canRetryAfter = (waitMs: number) =>
    deadlineAtMs === undefined ||
    remainingBeforeDeadline() - waitMs > MIN_ATTEMPT_BUDGET_MS;
  let attempt = 0;
  let retryWaitTotalMs = 0;
  let timedOutOnce = false;
  while (true) {
    const remaining = remainingBeforeDeadline();
    if (remaining <= MIN_ATTEMPT_BUDGET_MS) {
      throw new Error(
        "The coding specialist ran out of time before its model request could finish."
      );
    }
    // Clamp each attempt to the remaining deadline so a request never runs
    // past it even when the caller's timeout budget is larger. The gate above
    // already guarantees `remaining` clears the floor, so the caller's
    // timeout stays a hard cap and is never raised.
    const attemptTimeoutMs = resolveNimAttemptTimeoutMs(timeoutMs, remaining);
    attempt += 1;
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${target.apiKey}`,
        },
        body: JSON.stringify({
          model: target.model,
          temperature: 0.2,
          ...nimReasoningParamsForModel(target.model),
          ...body,
          ...(streaming ? { stream: true } : {}),
        }),
        // An unbounded attempt (no caller timeout, no deadline) runs without
        // an abort timer: AbortSignal.timeout only accepts finite delays.
        signal: Number.isFinite(attemptTimeoutMs)
          ? AbortSignal.timeout(attemptTimeoutMs)
          : undefined,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TimeoutError" &&
        !timedOutOnce &&
        canRetryAfter(0)
      ) {
        timedOutOnce = true;
        continue;
      }
      if (attempt < MAX_NIM_ATTEMPTS && retryWaitTotalMs < MAX_RETRY_WAIT_MS) {
        const wait =
          RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)];
        if (canRetryAfter(wait)) {
          retryWaitTotalMs += wait;
          await sleep(wait);
          continue;
        }
      }
      throw error;
    }
    if (response.ok) {
      if (streaming) {
        // A stream that breaks mid-answer keeps whatever it already
        // delivered: reasoning that was fully received still returns as a
        // reply, and a partial analysis that the retry cannot resume is
        // handed back instead of being thrown away as an empty attempt.
        let streamed: { text: string; reasoning: string };
        let streamError: unknown;
        try {
          streamed = await readNimStreamedChat(response, options);
        } catch (error) {
          streamError = error;
          const partial = error as {
            partialText?: string;
            partialReasoning?: string;
          };
          streamed = {
            text: partial.partialText ?? "",
            reasoning: partial.partialReasoning ?? "",
          };
        }
        if (streamError !== undefined) {
          // Anything already delivered is kept as the reply, exactly as a
          // cleanly finished stream would be: a retry cannot resume a
          // broken stream, and re-running it would duplicate the deltas
          // the live panel already showed. Only an attempt that produced
          // nothing at all is retried (or surfaced) below.
          if (streamed.text || streamed.reasoning) {
            return {
              message: {
                content: streamed.text,
                reasoning_content: streamed.reasoning || undefined,
              },
            };
          }
          if (
            attempt >= MAX_NIM_ATTEMPTS ||
            retryWaitTotalMs >= MAX_RETRY_WAIT_MS
          ) {
            throw streamError;
          }
          const wait =
            RETRY_BACKOFF_MS[
              Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)
            ];
          if (!canRetryAfter(wait)) {
            throw streamError;
          }
          retryWaitTotalMs += wait;
          await sleep(wait);
          continue;
        }
        // A streamed attempt that produced nothing (empty completion, a
        // dropped stream) is retried like any transient failure while the
        // attempt budget lasts, instead of failing the specialist outright.
        if (streamed.text || streamed.reasoning) {
          return {
            message: {
              content: streamed.text,
              reasoning_content: streamed.reasoning || undefined,
            },
          };
        }
        if (
          attempt >= MAX_NIM_ATTEMPTS ||
          retryWaitTotalMs >= MAX_RETRY_WAIT_MS
        ) {
          return { message: { content: streamed.text } };
        }
        const wait =
          RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)];
        if (!canRetryAfter(wait)) {
          return { message: { content: streamed.text } };
        }
        retryWaitTotalMs += wait;
        await sleep(wait);
        continue;
      }
      const payload = (await response.json().catch(() => null)) as {
        choices?: {
          message?: {
            content?: unknown;
            tool_calls?: unknown;
            reasoning_content?: unknown;
          };
        }[];
      } | null;
      return payload?.choices?.[0] ?? {};
    }
    const detail = await response.text().catch(() => "");
    const hint = detail.slice(0, 300).replace(/\s+/g, " ").trim();
    const failure = new Error(
      `The coding service responded with status ${response.status}${hint ? `: ${hint}` : "."}`
    );
    // An input that outgrew the model's context window usually arrives as a
    // 400 too - check it BEFORE the tools-rejection branch, or a long
    // autonomous task would be misread as "model cannot call tools" and
    // silently downgraded to a single-shot reply. 413 (payload too large) is
    // treated the same way: the fix is to send less, not to retry.
    if (
      (response.status === 400 || response.status === 413) &&
      CONTEXT_LENGTH_PATTERN.test(detail)
    ) {
      throw new NimContextLengthError(failure.message);
    }
    if (response.status === 413) {
      throw new NimContextLengthError(failure.message);
    }
    // Client-side rejections of the tools payload mean the served model
    // does not implement function calling - a distinct, recoverable case.
    if (
      response.status === 400 ||
      response.status === 404 ||
      response.status === 422
    ) {
      throw new NimToolsUnsupportedError(failure.message);
    }
    if (
      !RETRYABLE_STATUS.has(response.status) ||
      attempt >= MAX_NIM_ATTEMPTS ||
      retryWaitTotalMs >= MAX_RETRY_WAIT_MS
    ) {
      throw failure;
    }
    const wait =
      retryAfterMs(response) ??
      RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)];
    if (!canRetryAfter(wait)) throw failure;
    retryWaitTotalMs += wait;
    await sleep(wait);
  }
}

/** The model's private reasoning text, when the endpoint returns one. */
function extractReasoning(message: {
  content?: unknown;
  tool_calls?: unknown;
  reasoning_content?: unknown;
}): string {
  return typeof message.reasoning_content === "string"
    ? message.reasoning_content.trim()
    : "";
}

/** One streamed reasoning/content delta, as an OpenAI-compatible chunk. */
function streamDeltaText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map(part =>
        part &&
        typeof part === "object" &&
        typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : ""
      )
      .join("");
  }
  return "";
}

/**
 * Reads one streamed (SSE) plain-chat completion, forwarding reasoning and
 * content deltas to the caller's live callbacks as they arrive. Falls back
 * to the buffered JSON body when the endpoint ignores `stream: true` and
 * answers with a plain completion, delivering its reasoning/content once.
 */
async function readNimStreamedChat(
  response: Response,
  options: {
    onReasoning?: (chunk: string) => void;
    onChunk?: (chunk: string) => void;
  }
): Promise<{ text: string; reasoning: string }> {
  const isEventStream =
    response.body !== null &&
    (response.headers.get("content-type") ?? "").includes("text/event-stream");
  if (!isEventStream) {
    const payload = (await response.json().catch(() => null)) as {
      choices?: {
        message?: {
          content?: unknown;
          reasoning_content?: unknown;
          reasoning?: unknown;
        };
      }[];
    } | null;
    const message = payload?.choices?.[0]?.message ?? {};
    const text = extractText(message.content);
    const reasoning =
      streamDeltaText(message.reasoning_content) ||
      streamDeltaText(message.reasoning);
    if (reasoning) options.onReasoning?.(reasoning);
    if (text) options.onChunk?.(text);
    return { text, reasoning };
  }
  let text = "";
  let reasoning = "";
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  // [DONE] is the provider's end-of-answer marker. A provider may send it
  // and then leave the body open (keep-alive), so stop reading as soon as
  // it arrives instead of waiting for the socket to close or time out.
  let gotDone = false;
  const handleLine = (line: string) => {
    if (gotDone) return;
    const data = sseDataPayload(line);
    if (data === null) return;
    if (data === "[DONE]") {
      gotDone = true;
      return;
    }
    try {
      const event = JSON.parse(data) as {
        choices?: Array<{
          delta?: {
            content?: unknown;
            reasoning_content?: unknown;
            reasoning?: unknown;
          };
        }>;
      };
      const delta = event.choices?.[0]?.delta;
      if (!delta) return;
      const reasoningChunk =
        streamDeltaText(delta.reasoning_content) ||
        streamDeltaText(delta.reasoning);
      if (reasoningChunk) {
        reasoning += reasoningChunk;
        options.onReasoning?.(reasoningChunk);
      }
      const contentChunk = streamDeltaText(delta.content);
      if (contentChunk) {
        text += contentChunk;
        options.onChunk?.(contentChunk);
      }
    } catch {
      // A malformed fragment never kills the specialist: skip the line.
    }
  };
  const framer = createSseLineFramer(handleLine, {
    maxLineLength: 1_048_576,
    lineLengthError: () =>
      new Error(
        "The coding specialist stream exceeded the maximum SSE line length."
      ),
  });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      framer.push(decoder.decode(value, { stream: true }));
      if (gotDone) {
        await reader.cancel().catch(() => {});
        return { text, reasoning };
      }
    }
  } catch (error) {
    // A stream that breaks mid-answer still carries whatever it already
    // delivered. Attach the partial text so the caller can retry from it
    // (or return it) instead of discarding a half-finished analysis.
    const partial = error instanceof Error ? error : new Error(String(error));
    (
      partial as Error & { partialText?: string; partialReasoning?: string }
    ).partialText = text;
    (
      partial as Error & { partialText?: string; partialReasoning?: string }
    ).partialReasoning = reasoning;
    throw partial;
  } finally {
    reader.cancel().catch(() => {});
  }
  const trailing = framer.pending();
  if (trailing) handleLine(trailing);
  return { text, reasoning };
}

/**
 * Runs one NVIDIA NIM chat completion to completion and returns the model's
 * text. Rejects when the key is missing, the request fails, or the model
 * returns no text.
 */
export async function runNimChat(options: NimChatOptions): Promise<string> {
  try {
    const message = await postNimChat(
      {
        messages: [
          { role: "system", content: options.systemPrompt },
          { role: "user", content: options.prompt },
        ],
        max_tokens: options.maxTokens ?? 8192,
        ...(options.reasoningEffort
          ? { reasoning_effort: options.reasoningEffort }
          : {}),
      },
      options.timeoutMs ?? 240_000,
      {
        model: options.model,
        apiUrl: options.apiUrl,
        apiKey: options.apiKey,
        deadlineAtMs: options.deadlineAtMs,
        onReasoning: options.onReasoning,
        onChunk: options.onChunk,
      }
    );
    const text = extractText(message.message?.content);
    if (!text) {
      throw new Error("The coding specialist finished without a reply.");
    }
    return text;
  } catch (error) {
    // A plain chat never sends tools, so tools rejection is impossible;
    // unwrap that class into a generic failure for stable caller semantics.
    if (error instanceof NimToolsUnsupportedError)
      throw new Error(error.message);
    throw error;
  }
}

/**
 * One agentic turn for tool-calling specialists: sends the conversation and
 * tools and returns either the model's text or the tool calls it requested.
 * Throws NimToolsUnsupportedError when the endpoint rejects the tools
 * payload, so callers can fall back to plain chat.
 */
export async function runNimAgentChat(
  options: NimAgentChatOptions
): Promise<NimAgentReply> {
  const message = await postNimChat(
    {
      messages: options.messages,
      tools: options.tools,
      tool_choice: "auto",
      max_tokens: options.maxTokens ?? 8192,
    },
    options.timeoutMs ?? 240_000,
    {
      model: options.model,
      apiUrl: options.apiUrl,
      apiKey: options.apiKey,
      deadlineAtMs: options.deadlineAtMs,
    }
  );
  const rawToolCalls = Array.isArray(message.message?.tool_calls)
    ? (message.message?.tool_calls as unknown[])
    : [];
  const toolCalls: NimAgentToolCall[] = [];
  for (const raw of rawToolCalls) {
    const call =
      raw && typeof raw === "object"
        ? (raw as {
            id?: unknown;
            function?: { name?: unknown; arguments?: unknown };
          })
        : null;
    const id = typeof call?.id === "string" ? call.id : "";
    const name =
      typeof call?.function?.name === "string" ? call.function.name : "";
    const args =
      typeof call?.function?.arguments === "string"
        ? call.function.arguments
        : "{}";
    if (id && name) toolCalls.push({ id, name, arguments: args });
  }
  const text = extractText(message.message?.content);
  const reasoning = extractReasoning(message.message ?? {});
  if (toolCalls.length > 0) {
    return {
      kind: "tool_calls",
      text,
      toolCalls,
      ...(reasoning ? { reasoning } : {}),
    };
  }
  if (!text) {
    throw new Error("The coding specialist finished without a reply.");
  }
  return { kind: "text", text, ...(reasoning ? { reasoning } : {}) };
}
