import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import { COOKIE_NAME, SEVEN_DAYS_MS, TEST_ACCOUNT_OPEN_ID, isDeveloperEmail } from "@shared/const";
import { parse as parseCookieHeader } from "cookie";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { User } from "../../drizzle/schema";
import {
  adoptUserByEmail,
  ensureUserWorkspaceProvisioned,
  getUserByOpenId,
  upsertUser,
} from "../db";
import { shouldRejectNewSignup } from "../disposableAccount";
import { getSessionCookieOptions } from "./cookies";
import { ENV, type NeonAuthVerificationConfig } from "./env";
import { sdk } from "./sdk";
import { isSupportBotRequestPath } from "./supportBotPath";

export type TrpcContext = { req: CreateExpressContextOptions["req"]; res: CreateExpressContextOptions["res"]; user: User | null; banned: boolean; disposableRejected?: boolean };

type ContextPolicy = { provisionWorkspace?: boolean };

type NeonIdentity = {
  openId: string;
  email: string | null;
  name: string;
};

type BearerAuthentication = {
  user: User;
  identity: NeonIdentity;
};

type BannedAuthentication = { banned: true };
type DisposableRejectedAuthentication = { disposableRejected: true };

export function normalizeNeonIdentity(payload: JWTPayload): NeonIdentity | null {
  if (!payload.sub) return null;
  return {
    openId: payload.sub,
    email: typeof payload.email === "string" ? payload.email : null,
    name: typeof payload.name === "string" && payload.name.trim() ? payload.name : (typeof payload.email === "string" ? payload.email.split("@")[0] : "Nova member"),
  };
}

const jwksByUrl = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
function getJwks(jwksUrl: string | undefined) {
  const normalizedUrl = jwksUrl?.trim();
  if (!normalizedUrl) return null;
  let keySet = jwksByUrl.get(normalizedUrl);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(normalizedUrl));
    jwksByUrl.set(normalizedUrl, keySet);
  }
  return keySet;
}

function getNeonVerificationConfigs(): NeonAuthVerificationConfig[] {
  const primary = {
    baseUrl: ENV.neonAuthBaseUrl,
    issuer: ENV.neonAuthIssuer,
    audience: ENV.neonAuthAudience,
    jwksUrl: ENV.neonAuthJwksUrl,
  };
  const known = ENV.neonAuthVerificationConfigs;
  const list = known.length ? known : [primary];
  return list;
}

/** How long a stored sign-in stays fresh enough to skip the write that refreshes it. */
const SIGN_IN_REFRESH_MS = 60_000;

function needsSignInRefresh(lastSignedIn: Date | null | undefined): boolean {
  if (!lastSignedIn) return true;
  return Date.now() - new Date(lastSignedIn).getTime() > SIGN_IN_REFRESH_MS;
}

/**
 * Owners whose workspace this instance has already provisioned. Provisioning is
 * a database read on every authenticated request, and the answer only changes
 * when a workspace is created - so once it has succeeded here it is not asked
 * for again while the instance stays warm. The map is capped so a busy instance
 * cannot grow it without bound; clearing it only costs one read per owner.
 */
const MAX_REMEMBERED_OWNERS = 5_000;
const provisionedOwners = new Set<number>();

function ensureWorkspaceInBackground(userId: number) {
  if (provisionedOwners.has(userId)) return;
  void ensureUserWorkspaceProvisioned(userId)
    .then(() => {
      if (provisionedOwners.size >= MAX_REMEMBERED_OWNERS) provisionedOwners.clear();
      provisionedOwners.add(userId);
    })
    .catch(error => console.warn("[Auth] Workspace provisioning deferred", error instanceof Error ? error.message : error));
}

/**
 * Load the Nova user for a Neon identity, or refuse a first-time throwaway
 * mailbox so it never becomes a row. Existing throwaway accounts stay signed
 * in so they can be flagged instead of locked out.
 */
export async function loadOrCreateUserFromIdentity(
  identity: NeonIdentity,
  clientIp?: string,
  policy: ContextPolicy = {}
): Promise<BearerAuthentication | BannedAuthentication | DisposableRejectedAuthentication | null> {
  let user = await getUserByOpenId(identity.openId);
  if (user?.bannedAt) return { banned: true };
  // Neon can re-issue a `sub` for an address that already has a Nova row.
  // Adopt that row onto the incoming subject BEFORE the throwaway check, or
  // an existing flagged account would be refused as a "new" signup.
  if (!user && identity.email) {
    const adoptedId = await adoptUserByEmail(identity.email, identity.openId);
    if (adoptedId) user = await getUserByOpenId(identity.openId);
  }
  if (shouldRejectNewSignup(user, identity.email)) {
    return { disposableRejected: true };
  }
  if (!user || needsSignInRefresh(user.lastSignedIn)) {
    await upsertUser({ ...identity, openId: user?.openId ?? identity.openId, loginMethod: "neon_email_otp", lastSignedIn: new Date(), signupIp: clientIp ?? null });
    user = await getUserByOpenId(identity.openId);
    if (user?.bannedAt) return { banned: true };
  }
  if (user && policy.provisionWorkspace !== false) ensureWorkspaceInBackground(user.id);
  return user ? { user, identity } : null;
}

async function verifyNeonBearerToken(token: string, keySet: ReturnType<typeof getJwks>, config: NeonAuthVerificationConfig, clientIp?: string, policy: ContextPolicy = {}): Promise<BearerAuthentication | BannedAuthentication | DisposableRejectedAuthentication | null> {
  if (!keySet || !config.issuer || !config.audience) return null;
  const { payload } = await jwtVerify(token, keySet, {
    issuer: config.issuer,
    audience: config.audience,
  });
  const identity = normalizeNeonIdentity(payload);
  if (!identity) return null;
  return loadOrCreateUserFromIdentity(identity, clientIp, policy);
}

/** The client IP of a request: the first hop of `x-forwarded-for` behind the
 * proxy, else the socket address. */
function requestClientIp(req: { ip?: string; headers: Record<string, string | string[] | undefined> }): string | undefined {
  const forwarded = req.headers["x-forwarded-for"];
  const header = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = header?.split(",")[0]?.trim();
  return first || req.ip || undefined;
}

async function authenticateBearerToken(header: string | undefined, clientIp?: string, policy: ContextPolicy = {}): Promise<BearerAuthentication | BannedAuthentication | DisposableRejectedAuthentication | null> {
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice(7);
  for (const config of getNeonVerificationConfigs()) {
    try {
      const result = await verifyNeonBearerToken(token, getJwks(config.jwksUrl), config, clientIp, policy);
      if (result) return result;
    } catch (error) {
      console.warn("[Auth] Neon token validation failed", error instanceof Error ? error.message : error);
    }
  }
  return null;
}

async function authenticateFirstPartySession(cookieHeader: string | undefined, policy: ContextPolicy = {}): Promise<{ user: User; identity: NeonIdentity; epoch?: number } | BannedAuthentication | null> {
  if (!ENV.cookieSecret) return null;
  const sessionToken = parseCookieHeader(cookieHeader ?? "")[COOKIE_NAME];
  if (!sessionToken) return null;
  const session = await sdk.verifySession(sessionToken);
  if (!session) return null;
  let user = await getUserByOpenId(session.openId);
  // The test account must have a current stored epoch; never recreate it
  // from a cookie on a standby whose identity row has not arrived yet.
  if (session.openId === TEST_ACCOUNT_OPEN_ID && (typeof session.epoch !== "number" || !user || session.epoch !== user.sessionEpoch)) return null;
  if (!user) {
    // Cold standby: the identity rows have not reached this database yet (a
    // double outage serving from the second standby). The cookie is
    // HMAC-signed by this app and inside its 7-day window, so re-provision
    // the row - openId and name only; the next real sign-in refills the
    // email - instead of signing the user out mid-outage. Same openId as the
    // primary's row, so failback updates one row instead of forking a second
    // account.
    await upsertUser({
      openId: session.openId,
      name: session.name,
      lastSignedIn: new Date(),
    });
    user = await getUserByOpenId(session.openId);
    if (!user) return null;
  }
  if (user.bannedAt) return { banned: true }; // Banned accounts are treated as signed out, but the sign-in flow can tell them apart.
  // The developer rank is pinned to one address, but the row can still hold a
  // stale rank (e.g. `admin`) if no sign-in path reasserted it. Repair it here,
  // before any procedure reads the role, so the pinned account is never
  // displayed or authorized as a plain admin.
  if (isDeveloperEmail(user.email) && user.role !== "developer") {
    await upsertUser({
      openId: user.openId,
      name: user.name,
      email: user.email,
      loginMethod: user.loginMethod ?? "neon_email_otp",
      lastSignedIn: new Date(),
    });
    user.role = "developer";
  }
  if (policy.provisionWorkspace !== false) ensureWorkspaceInBackground(user.id);
  return {
    user,
    epoch: session.openId === TEST_ACCOUNT_OPEN_ID ? session.epoch : undefined,
    identity: {
      openId: session.openId,
      email: user.email,
      name: user.name || session.name || user.email?.split("@")[0] || "Nova member",
    },
  };
}

async function persistFirstPartySession(opts: Pick<CreateExpressContextOptions, "req" | "res">, identity: NeonIdentity, epoch?: number) {
  if (!ENV.cookieSecret) return;
  try {
    const token = await sdk.createSessionToken(identity.openId, { expiresInMs: SEVEN_DAYS_MS, name: identity.name, ...(epoch === undefined ? {} : { epoch }) });
    opts.res.cookie(COOKIE_NAME, token, { ...getSessionCookieOptions(opts.req), maxAge: SEVEN_DAYS_MS });
  } catch (error) {
    console.warn("[Auth] Could not persist first-party session", error instanceof Error ? error.message : error);
  }
}

function isBrowserReadRequestPath(path: string | undefined): boolean {
  if (!path) return false;
  // Match the Express tRPC adapter exactly. Empty or unknown batch entries
  // retain provisioning, as does every procedure outside these two reads.
  let procedurePath: string;
  try {
    procedurePath = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
  } catch {
    return false;
  }
  const procedures = procedurePath.split(",");
  return procedures.every(procedure => procedure === "browser.frame" || procedure === "browser.recording");
}

export async function createContext(opts: Pick<CreateExpressContextOptions, "req" | "res"> & ContextPolicy): Promise<TrpcContext> {
  // The public Q&A assistant answers from a server-owned brief and never
  // touches the database, so its requests skip the session lookup entirely:
  // the widget keeps answering while the database is unavailable or over
  // quota. `support.ask` is a public procedure that never reads `ctx.user`,
  // so skipping the lookup costs it nothing.
  //
  // `req.path` is the mount-relative path the tRPC adapter dispatches on, so
  // the route is identified exactly the way it is invoked.
  if (isSupportBotRequestPath(opts.req.path || opts.req.originalUrl)) {
    return { req: opts.req, res: opts.res, user: null, banned: false, disposableRejected: false };
  }

  const policy = {
    provisionWorkspace: opts.provisionWorkspace ?? !isBrowserReadRequestPath(opts.req.path),
  };
  const bearer = await authenticateBearerToken(opts.req.header("authorization"), requestClientIp(opts.req), policy);
  if (bearer && "banned" in bearer) {
    return { req: opts.req, res: opts.res, user: null, banned: true, disposableRejected: false };
  }
  if (bearer && "disposableRejected" in bearer) {
    return { req: opts.req, res: opts.res, user: null, banned: false, disposableRejected: true };
  }
  if (bearer) {
    await persistFirstPartySession(opts, bearer.identity);
    return { req: opts.req, res: opts.res, user: bearer.user, banned: false, disposableRejected: false };
  }

  const firstParty = await authenticateFirstPartySession(opts.req.header("cookie"), policy);
  if (firstParty && "banned" in firstParty) {
    return { req: opts.req, res: opts.res, user: null, banned: true, disposableRejected: false };
  }
  if (firstParty) {
    await persistFirstPartySession(opts, firstParty.identity, firstParty.epoch);
    return { req: opts.req, res: opts.res, user: firstParty.user, banned: false, disposableRejected: false };
  }

  return { req: opts.req, res: opts.res, user: null, banned: false, disposableRejected: false };
}
