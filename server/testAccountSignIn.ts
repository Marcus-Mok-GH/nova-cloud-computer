import type { Request, Response } from "express";
import { COOKIE_NAME, SEVEN_DAYS_MS, TEST_ACCOUNT_HANDLE, TEST_ACCOUNT_OPEN_ID } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { sdk } from "./_core/sdk";
import { getOrCreateTestAccountUser, rotateTestAccountSession } from "./db/users";

// Serverless instances are ephemeral: this per-IP limit softens abuse,
// but is not a guarantee across instances or cold starts.
const testAccountSignIns = new Map<string, { count: number; resetAt: number }>();

export async function handleTestAccountSignIn(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  const now = Date.now();
  for (const [ip, entry] of Array.from(testAccountSignIns)) if (entry.resetAt <= now) testAccountSignIns.delete(ip);
  const forwarded = req.headers["x-forwarded-for"];
  const ip = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim() || req.socket?.remoteAddress || "unknown";
  const entry = testAccountSignIns.get(ip) ?? { count: 0, resetAt: now + 60_000 };
  testAccountSignIns.set(ip, entry);
  if (++entry.count > 10) {
    res.setHeader("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
    res.status(429).json({ error: "Too many sign-in attempts" });
    return;
  }
  let body = req.body;
  try {
    if (typeof body === "string" || Buffer.isBuffer(body)) body = JSON.parse(body.toString());
  } catch {
    res.status(400).json({ error: "Unknown handle" });
    return;
  }
  if (typeof body?.handle !== "string" || body.handle.trim() !== TEST_ACCOUNT_HANDLE) {
    res.status(400).json({ error: "Unknown handle" });
    return;
  }
  try {
    const user = await getOrCreateTestAccountUser();
    if (!user) throw new Error("Test account is unavailable");
    const epoch = await rotateTestAccountSession(user.id);
    if (typeof epoch !== "number" || !Number.isFinite(epoch)) throw new Error("Test account epoch is unavailable");
    const token = await sdk.createSessionToken(TEST_ACCOUNT_OPEN_ID, { expiresInMs: SEVEN_DAYS_MS, name: user.name ?? "Test Account", epoch });
    res.cookie(COOKIE_NAME, token, { ...getSessionCookieOptions(req), maxAge: SEVEN_DAYS_MS });
    res.status(200).json({ ok: true });
  } catch (error) {
    console.error("[Auth] Test account sign-in failed", error);
    res.status(500).json({ error: "Could not sign in" });
  }
}
