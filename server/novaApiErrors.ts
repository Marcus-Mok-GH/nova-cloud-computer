import { and, desc, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "./db";
import { AiGatewayClientError } from "./aiGateway";
import { novaApiErrorLogs } from "../drizzle/schema";
import { NOVA_PRO_MODEL_ID } from "@shared/const";

export const NOVA_API_ERROR_ENDPOINT = "/api/v1/chat/completions";
const MAX_MESSAGE_CHARS = 1200;

function truncate(message: string): string {
  return message.length > MAX_MESSAGE_CHARS ? message.slice(0, MAX_MESSAGE_CHARS) : message;
}

function classifyError(error: unknown): { statusCode: number; errorKind: string | null; errorCode: string; errorMessage: string } {
  // Duck-typed InferenceApiError (name + status/code) to avoid a runtime
  // import cycle with server/inferenceApi.ts, which imports this module.
  const candidate = error as { name?: unknown; status?: unknown; code?: unknown; message?: unknown } | null;
  if (candidate && candidate.name === "InferenceApiError" && typeof candidate.status === "number" && typeof candidate.code === "string") {
    return { statusCode: candidate.status, errorKind: "inference_api_error", errorCode: candidate.code, errorMessage: truncate(typeof candidate.message === "string" ? candidate.message : "Request failed.") };
  }
  if (error instanceof AiGatewayClientError) {
    const mapped = mapGatewayKind(error.kind);
    return { statusCode: mapped.status, errorKind: error.kind, errorCode: mapped.code, errorMessage: truncate(error.message) };
  }
  const message = error instanceof Error && error.message ? error.message : "Nova's inference service hit an unexpected error.";
  return { statusCode: 500, errorKind: "internal_error", errorCode: "internal_error", errorMessage: truncate(message) };
}

function mapGatewayKind(kind: AiGatewayClientError["kind"]): { status: number; code: string } {
  switch (kind) {
    case "client_error":
      return { status: 400, code: "bad_request" };
    case "usage_exhausted":
      return { status: 429, code: "insufficient_quota" };
    case "allowance_reached":
      return { status: 429, code: "allowance_reached" };
    case "rate_limit":
      return { status: 429, code: "rate_limit" };
    case "configuration":
      return { status: 503, code: "model_not_configured" };
    case "upgrade_required":
      return { status: 403, code: "upgrade_required" };
    default:
      return { status: 500, code: "internal_error" };
  }
}

export type RecordNovaApiErrorInput = {
  ownerId: number;
  error: unknown;
  endpoint?: string;
  method?: string;
  /** Pass false for BYOK-routed requests so they are never logged. */
  isNovaModel?: boolean;
};

/**
 * Persists a failed Nova-model API request. Callers must gate on
 * `choice.ownedBy === "nova"` (or an unresolved request that defaults to
 * `nova-pro`); BYOK failures return null and store nothing.
 */
export async function recordNovaApiError(input: RecordNovaApiErrorInput): Promise<number | null> {
  if (input.isNovaModel === false) return null;
  try {
    const db = await getDb();
    if (!db) return null;
    const classified = classifyError(input.error);
    const [row] = await db
      .insert(novaApiErrorLogs)
      .values({
        ownerId: input.ownerId,
        endpoint: input.endpoint ?? NOVA_API_ERROR_ENDPOINT,
        method: input.method ?? "POST",
        modelId: NOVA_PRO_MODEL_ID,
        statusCode: classified.statusCode,
        errorKind: classified.errorKind,
        errorCode: classified.errorCode,
        errorMessage: classified.errorMessage,
      })
      .returning({ id: novaApiErrorLogs.id });
    return row?.id ?? null;
  } catch (logError) {
    console.warn("[Nova API errors] Could not persist error log", logError instanceof Error ? logError.message : logError);
    return null;
  }
}

export const NOVA_API_ERROR_LOGS_LIMIT = 100;

/**
 * Ensures the `readAt` column exists on whichever database is serving.
 * Migration 0077 adds it, but the boot migrator targets the primary URL —
 * while the app is failed over to a standby (whose DDL the migrator never
 * touches), listing notifications would fail on the missing column. The
 * `ADD COLUMN IF NOT EXISTS` is a no-op once present, so this runs at most
 * once per process and is safe to repeat.
 */
let readAtReady: Promise<void> | undefined;
async function ensureReadAtColumn(db: NonNullable<Awaited<ReturnType<typeof getDb>>>): Promise<void> {
  readAtReady ??= db
    .execute(sql`ALTER TABLE "nova_api_error_logs" ADD COLUMN IF NOT EXISTS "readAt" timestamp with time zone`)
    .then(() => undefined)
    .catch(error => {
      readAtReady = undefined;
      throw error;
    });
  await readAtReady;
}

export async function listNovaApiErrorLogs(limit = NOVA_API_ERROR_LOGS_LIMIT) {
  const db = await getDb();
  if (!db) throw new Error("Nova can't reach your workspace data right now. Please try again shortly.");
  await ensureReadAtColumn(db);
  const rows = await db
    .select({
      id: novaApiErrorLogs.id,
      ownerId: novaApiErrorLogs.ownerId,
      endpoint: novaApiErrorLogs.endpoint,
      method: novaApiErrorLogs.method,
      modelId: novaApiErrorLogs.modelId,
      statusCode: novaApiErrorLogs.statusCode,
      errorKind: novaApiErrorLogs.errorKind,
      errorCode: novaApiErrorLogs.errorCode,
      errorMessage: novaApiErrorLogs.errorMessage,
      createdAt: novaApiErrorLogs.createdAt,
      readAt: novaApiErrorLogs.readAt,
    })
    .from(novaApiErrorLogs)
    .orderBy(desc(novaApiErrorLogs.createdAt))
    .limit(Math.min(Math.max(limit, 1), NOVA_API_ERROR_LOGS_LIMIT));
  return rows;
}

/**
 * Marks notifications as read so the sidebar badge stops counting them.
 * With `ids`, only those rows; without, every unread row. Already-read rows
 * keep their original timestamp. Returns how many rows changed.
 */
export async function markNovaApiErrorLogsRead(ids?: number[]): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("Nova can't reach your workspace data right now. Please try again shortly.");
  await ensureReadAtColumn(db);
  const unread = isNull(novaApiErrorLogs.readAt);
  const where = ids && ids.length > 0
    ? and(inArray(novaApiErrorLogs.id, ids), unread)
    : unread;
  const updated = await db
    .update(novaApiErrorLogs)
    .set({ readAt: new Date() })
    .where(where)
    .returning({ id: novaApiErrorLogs.id });
  return updated.length;
}

export async function clearNovaApiErrorLogs(): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("Nova can't reach your workspace data right now. Please try again shortly.");
  const deleted = await db.delete(novaApiErrorLogs).returning({ id: novaApiErrorLogs.id });
  return deleted.length;
}
