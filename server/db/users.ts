import { desc, eq, sql } from "drizzle-orm";
import { InsertUser, userIdentityAliases, users } from "../../drizzle/schema";
import { isDeveloperEmail, SOLE_DEVELOPER_EMAIL, TEST_ACCOUNT_OPEN_ID } from "@shared/const";
import type { CreditRole } from "../credits";
import { requireDb } from "./core";

/** Aliases take precedence even if a legacy subject still has a direct row. */
async function getAliasedUser(db: Awaited<ReturnType<typeof requireDb>>, openId: string) {
  const [match] = await db
    .select({ user: users })
    .from(userIdentityAliases)
    .innerJoin(users, eq(userIdentityAliases.userId, users.id))
    .where(eq(userIdentityAliases.openId, openId))
    .limit(1);
  return match?.user;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) throw new Error("Nova could not complete sign-in. Please try again.");
  const db = await requireDb();
  // Normalize before every read/write so stale sessions cannot recreate a fork.
  const canonical = await getAliasedUser(db, user.openId);
  const openId = canonical?.openId ?? user.openId;
  // The developer rank is pinned to one address: signing in with it always
  // (re)asserts the role, even if the row was changed some other way. Not every
  // sign-in path carries the email, so fall back to the address already stored
  // on the row - otherwise a session-only upsert silently drops the pin and the
  // sole developer keeps whatever rank the row had (previously `admin`).
  const storedEmail = user.email
    ? undefined
    : (await db.select({ email: users.email }).from(users).where(eq(users.openId, openId)).limit(1))[0]?.email;
  const email = user.email ?? storedEmail ?? null;
  const isSoleDeveloper = isDeveloperEmail(email);
  const lastSignedIn = user.lastSignedIn ?? new Date();
  await db.insert(users).values({
    openId,
    name: user.name ?? null,
    email,
    loginMethod: user.loginMethod ?? "neon_email_otp",
    role: isSoleDeveloper ? "developer" : user.role ?? "user",
    lastSignedIn,
    // Captured only at first row creation - the IP a NEW account was made
    // from, which is the dummy-account signal. `onConflictDoUpdate` never
    // touches it, so returning users keep their original signup IP.
    signupIp: user.signupIp ?? null,
  }).onConflictDoUpdate({
    target: users.openId,
    set: {
      // Session-only callers pass no profile fields: keep whatever is already
      // stored rather than blanking the row's name and email.
      ...(user.name !== undefined ? { name: user.name } : {}),
      email,
      loginMethod: user.loginMethod ?? "neon_email_otp",
      lastSignedIn,
      updatedAt: new Date(),
      ...(isSoleDeveloper ? { role: "developer" as const } : {}),
    },
  });
}

export async function getUserByOpenId(openId: string) {
  const db = await requireDb();
  const canonical = await getAliasedUser(db, openId);
  if (canonical) return canonical;
  // The pre-merge production Neon Auth subject can still appear in an
  // existing first-party session. Resolve it to the canonical developer row
  // before the sign-in miss path can create a new public user fork.
  if (openId === "b9451ac1-48b0-4144-845a-c5413837ce64") {
    const [canonical] = await db
      .select()
      .from(users)
      .where(eq(users.email, SOLE_DEVELOPER_EMAIL))
      .limit(1);
    if (canonical) return canonical;
  }
  return (await db.select().from(users).where(eq(users.openId, openId)).limit(1))[0];
}

/**
 * One human, one row. Neon Auth can issue a second `sub` for an address it
 * already knows (e.g. a recreated account), and inserting a row for that new
 * subject would fork the user: workspace, credit ledger and role pin all
 * split across two accounts. Called only on the openId-miss sign-in path:
 * when the address already owns a row, rebind that row to the incoming
 * subject so the sign-in lands on it. Returns the adopted row's id, or null
 * when the address is unknown.
 */
export async function adoptUserByEmail(
  email: string,
  openId: string
): Promise<number | null> {
  const db = await requireDb();
  return db.transaction(async tx => {
    const [existing] = await tx
      .select({ id: users.id, openId: users.openId })
      .from(users)
      .where(eq(users.email, email))
      .orderBy(desc(users.lastSignedIn))
      .limit(1)
      .for("update");
    if (!existing) return null;
    if (existing.openId !== openId) {
      const [alias] = await tx.insert(userIdentityAliases)
        .values({ openId: existing.openId, userId: existing.id })
        .onConflictDoUpdate({
          target: userIdentityAliases.openId,
          set: { userId: existing.id },
          // Idempotent for this user; never steal another user's alias.
          setWhere: eq(userIdentityAliases.userId, existing.id),
        })
        .returning({ userId: userIdentityAliases.userId });
      if (!alias) throw new Error("Identity alias belongs to another user");
      await tx
        .update(users)
        .set({ openId, updatedAt: new Date() })
        .where(eq(users.id, existing.id));
    }
    return existing.id;
  });
}

export async function deleteUserAccount(userId: number): Promise<boolean> {
  const db = await requireDb();
  // Note: This deletes the local user record and associated workspace data via cascade.
  // The external Neon Auth identity (managed by Neon's Better Auth service) is not
  // automatically deleted because the Neon Auth Admin API does not currently expose
  // a deleteUser method. Users who need to fully remove their authentication identity
  // should contact Neon support or use the Neon Console to manually delete the auth user.
  // Reference: https://neon.com/docs/auth/guides/plugins/admin (Admin plugin methods)
  const [deleted] = await db.delete(users).where(eq(users.id, userId)).returning({ id: users.id });
  return !!deleted;
}

/** True when an admin has banned this account. Banned accounts cannot sign in
 * or use the Telegram bot; the ban is a first-party Nova state, independent of
 * the Neon Auth identity. */
export async function isUserBanned(userId: number): Promise<boolean> {
  const db = await requireDb();
  const [row] = await db.select({ bannedAt: users.bannedAt }).from(users).where(eq(users.id, userId)).limit(1);
  return Boolean(row?.bannedAt);
}

/** Identity details the workspace agent greets the user by. */
export async function getUserIdentityForUser(userId: number): Promise<{ username: string | null; name: string | null; email: string | null }> {
  const db = await requireDb();
  const [row] = await db.select({ username: users.username, name: users.name, email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  return row ?? { username: null, name: null, email: null };
}

/** True when another account already claims this username (case-insensitive). */
export async function isUsernameTaken(username: string): Promise<boolean> {
  const db = await requireDb();
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.username, username)).limit(1);
  return Boolean(row);
}

/** Claims or re-claims the username for an account. Returns the updated row. */
export async function setUsernameForUser(userId: number, username: string) {
  const db = await requireDb();
  const [updated] = await db.update(users).set({ username, updatedAt: new Date() }).where(eq(users.id, userId)).returning();
  return updated;
}

/** The account's rank, defaulting to a standard user when the row is missing. */
export async function getUserRole(ownerId: number): Promise<CreditRole> {
  const db = await requireDb();
  const [row] = await db.select({ role: users.role }).from(users).where(eq(users.id, ownerId)).limit(1);
  return row?.role ?? "user";
}

/** The account's stored email address, or null when the row has none. */
export async function getUserEmailForUser(ownerId: number): Promise<string | null> {
  const db = await requireDb();
  const [row] = await db.select({ email: users.email }).from(users).where(eq(users.id, ownerId)).limit(1);
  return row?.email ?? null;
}

/**
 * The account row's referral-relevant facts: creation instant, email, and
 * rank. Null when the row does not exist.
 */
export async function getUserAccountForUser(
  ownerId: number
): Promise<{ id: number; email: string | null; createdAt: Date; role: CreditRole } | null> {
  const db = await requireDb();
  const [row] = await db
    .select({ id: users.id, email: users.email, createdAt: users.createdAt, role: users.role })
    .from(users)
    .where(eq(users.id, ownerId))
    .limit(1);
  if (!row) return null;
  return { id: row.id, email: row.email, createdAt: row.createdAt, role: row.role };
}

/** The starter-question answers a new user gave on first sign-in, or null when
 * they have not completed onboarding yet. `country` is the ISO 3166-1 alpha-2
 * code from the country question, or null when it was skipped;
 * `countryPromptedAt` marks that the account has been shown the country
 * question (any onboarding submit, or the one-shot follow-up prompt).
 * `flowCompletedAt` / `firstJob` / `firstJobContext` belong to the first-run
 * flow (OnboardingFlow): when it reached an ending, and the job it captured. */
export async function getUserOnboarding(userId: number): Promise<{
  source: string | null;
  useCase: string | null;
  experience: string | null;
  country: string | null;
  countryPromptedAt: Date | null;
  completedAt: Date | null;
  flowCompletedAt: Date | null;
  firstJob: string | null;
  firstJobContext: string | null;
} | null> {
  const db = await requireDb();
  const [row] = await db
    .select({
      source: users.onboardingSource,
      useCase: users.onboardingUseCase,
      experience: users.onboardingExperience,
      country: users.onboardingCountry,
      countryPromptedAt: users.onboardingCountryPromptedAt,
      completedAt: users.onboardingCompletedAt,
      flowCompletedAt: users.onboardingFlowCompletedAt,
      firstJob: users.onboardingFirstJob,
      firstJobContext: users.onboardingFirstJobContext,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return null;
  return {
    source: row.source,
    useCase: row.useCase,
    experience: row.experience,
    country: row.country,
    countryPromptedAt: row.countryPromptedAt,
    completedAt: row.completedAt,
    flowCompletedAt: row.flowCompletedAt,
    firstJob: row.firstJob,
    firstJobContext: row.firstJobContext,
  };
}

/** Records the starter-question answers for a user. `completedAt` is set only
 * when the user actually finished (not skipped), so a skip leaves the row
 * open to be asked again later. Every submit also stamps the country-prompt
 * marker: the onboarding modal shows the country question, so the account
 * must not be prompted for it again later. */
export async function saveUserOnboarding(
  userId: number,
  answers: { source: string | null; useCase: string | null; experience: string | null; country: string | null },
  completed: boolean
): Promise<void> {
  const db = await requireDb();
  await db
    .update(users)
    .set({
      onboardingSource: answers.source,
      onboardingUseCase: answers.useCase,
      onboardingExperience: answers.experience,
      onboardingCountry: answers.country,
      onboardingCountryPromptedAt: new Date(),
      ...(completed ? { onboardingCompletedAt: new Date() } : {}),
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId));
}

/** The interface language the user last picked in Settings (a Nova language
 * id), or null when they never picked one. */
export async function getPreferredLanguageForUser(userId: number): Promise<string | null> {
  const db = await requireDb();
  const [row] = await db
    .select({ preferredLanguage: users.preferredLanguage })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.preferredLanguage ?? null;
}

export async function setPreferredLanguageForUser(userId: number, languageId: string): Promise<void> {
  const db = await requireDb();
  await db
    .update(users)
    .set({ preferredLanguage: languageId, updatedAt: new Date() })
    .where(eq(users.id, userId));
}

/** One-shot country prompt for accounts that finished onboarding before the
 * country question existed. Records the prompt as answered when a country is
 * given, or merely as seen when it is null (a dismissal) - so the account is
 * prompted exactly once and a dismissal can never wipe an answer. */
export async function saveUserCountryPrompt(userId: number, country: string | null): Promise<void> {
  const db = await requireDb();
  await db
    .update(users)
    .set({
      onboardingCountryPromptedAt: new Date(),
      ...(country ? { onboardingCountry: country } : {}),
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId));
}

/** Records how the first-run flow ended for a user. The completion stamp is
 * set on every ending (finish or dismiss), so the flow runs once per account
 * rather than once per browser. The captured job and background are stored
 * only when the flow actually collected them, so skipping the background - or
 * closing the flow untouched - never wipes an earlier answer; a replay that
 * finishes with new answers overwrites them. */
export async function saveUserOnboardingFlow(
  userId: number,
  answers: { firstJob: string | null; firstJobContext: string | null }
): Promise<void> {
  const db = await requireDb();
  await db
    .update(users)
    .set({
      onboardingFlowCompletedAt: new Date(),
      ...(answers.firstJob ? { onboardingFirstJob: answers.firstJob } : {}),
      ...(answers.firstJobContext ? { onboardingFirstJobContext: answers.firstJobContext } : {}),
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId));
}

/** Find the built-in test account's Nova row, creating it on first use. The
 * account never holds an email address: it exists for the handle-only sign-in
 * flow, which is why it bypasses the disposable-mailbox signup gate entirely. */
export async function getOrCreateTestAccountUser() {
  await upsertUser({ openId: TEST_ACCOUNT_OPEN_ID, name: "Test Account", loginMethod: "test_account" });
  return getUserByOpenId(TEST_ACCOUNT_OPEN_ID);
}

/** Bump the test account's session epoch and return the new value. Every
 * sign-in rotates the epoch, so a session token minted earlier is rejected
 * on its next authenticated request and only one device holds the account. */
export async function rotateTestAccountSession(userId: number) {
  const db = await requireDb();
  const result = await db.execute(sql`
    UPDATE "users"
    SET "sessionEpoch" = COALESCE("sessionEpoch", 0) + 1
    WHERE "id" = ${userId}
    RETURNING "sessionEpoch"
  `) as unknown as { rows?: Array<{ sessionEpoch: number | string }> } | Array<{ sessionEpoch: number | string }>;
  const rows = Array.isArray(result) ? result : result.rows ?? [];
  const row = rows[0];
  return row ? Number(row.sessionEpoch) : undefined;
}
