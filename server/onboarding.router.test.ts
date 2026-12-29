/**
 * Router-level test for the onboarding country question: the country rides
 * in with the starter answers, normalised to an uppercase ISO 3166-1 code
 * that shared/countries.ts recognises, comes back on the query the onboarding
 * modal reads, and drives `needsCountry` - the one-shot prompt flag for
 * accounts that completed onboarding before the question existed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";
import type { User } from "../drizzle/schema";

type OnboardingAnswers = {
  source: string | null;
  useCase: string | null;
  experience: string | null;
  country: string | null;
  countryPromptedAt: Date | null;
  completedAt: Date | null;
  flowCompletedAt: Date | null;
  firstJob: string | null;
  firstJobContext: string | null;
};

const getUserOnboarding = vi.fn(
  async (_userId: number): Promise<OnboardingAnswers | null> => null
);
const saveUserOnboarding = vi.fn(async () => undefined);
const saveUserCountryPrompt = vi.fn(async () => undefined);
const saveUserOnboardingFlow = vi.fn(async () => undefined);
const setPreferredLanguageForUser = vi.fn(async () => undefined);

vi.mock("./db", () => ({
  getUserOnboarding,
  saveUserOnboarding,
  saveUserCountryPrompt,
  saveUserOnboardingFlow,
  setPreferredLanguageForUser,
}));

const { appRouter } = await import("./routers");

function contextFor(user: User): TrpcContext {
  return {
    user,
    banned: false,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}
function userRow(id: number): User {
  return {
    id,
    openId: `user-${id}`,
    email: `user${id}@example.com`,
    name: null,
    loginMethod: "test",
    role: "user",
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
    bannedAt: null,
    username: null,
    onboardingSource: null,
    onboardingUseCase: null,
    onboardingExperience: null,
    onboardingCompletedAt: null,
    onboardingCountry: null,
    onboardingCountryPromptedAt: null,
    preferredLanguage: null,
    onboardingFlowCompletedAt: null,
    onboardingFirstJob: null,
    onboardingFirstJobContext: null,
    signupIp: null,
  };
}

/** A legacy account: finished onboarding before the country question existed. */
function legacyAnswers(): OnboardingAnswers {
  return {
    source: "X",
    useCase: "build",
    experience: "some",
    country: null,
    countryPromptedAt: null,
    completedAt: new Date(),
    flowCompletedAt: null,
    firstJob: null,
    firstJobContext: null,
  };
}

describe("auth.saveOnboarding country", () => {
  beforeEach(() => {
    getUserOnboarding.mockClear();
    saveUserOnboarding.mockClear();
  });

  it("stores the country normalised to an uppercase ISO code", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    const result = await caller.auth.saveOnboarding({
      country: "mx",
      completed: true,
    });
    expect(result).toEqual({ success: true });
    expect(saveUserOnboarding).toHaveBeenCalledWith(
      1,
      { source: null, useCase: null, experience: null, country: "MX" },
      true
    );
  });

  it("rejects a malformed or unknown country", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    await expect(
      caller.auth.saveOnboarding({ country: "USA" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.auth.saveOnboarding({ country: "XX" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(saveUserOnboarding).not.toHaveBeenCalled();
  });

  it("passes country null when the question is left blank", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    await caller.auth.saveOnboarding({ completed: true });
    expect(saveUserOnboarding).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ country: null }),
      true
    );
  });
});

describe("auth.onboarding country + needsCountry", () => {
  beforeEach(() => {
    getUserOnboarding.mockClear();
  });

  it("returns the stored country with the answers", async () => {
    getUserOnboarding.mockResolvedValueOnce({
      source: "X",
      useCase: "build",
      experience: "some",
      country: "FR",
      countryPromptedAt: new Date(),
      completedAt: new Date(),
      flowCompletedAt: new Date(),
      firstJob: "Draft a launch plan",
      firstJobContext: "For freelancers",
    });
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    const result = await caller.auth.onboarding();
    expect(result).toEqual({
      completed: true,
      source: "X",
      useCase: "build",
      experience: "some",
      country: "FR",
      needsCountry: false,
      flowCompleted: true,
      firstJob: "Draft a launch plan",
      firstJobContext: "For freelancers",
    });
  });

  it("offers the one-shot country prompt to a legacy account", async () => {
    getUserOnboarding.mockResolvedValueOnce(legacyAnswers());
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    const result = await caller.auth.onboarding();
    expect(result.completed).toBe(true);
    expect(result.needsCountry).toBe(true);
  });

  it("does not prompt again once the country is stored", async () => {
    getUserOnboarding.mockResolvedValueOnce({
      ...legacyAnswers(),
      country: "MX",
    });
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    expect((await caller.auth.onboarding()).needsCountry).toBe(false);
  });

  it("does not prompt again once the prompt was seen", async () => {
    getUserOnboarding.mockResolvedValueOnce({
      ...legacyAnswers(),
      countryPromptedAt: new Date(),
    });
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    expect((await caller.auth.onboarding()).needsCountry).toBe(false);
  });

  it("never prompts an account that has not finished onboarding", async () => {
    getUserOnboarding.mockResolvedValueOnce({
      ...legacyAnswers(),
      completedAt: null,
    });
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    const result = await caller.auth.onboarding();
    expect(result.completed).toBe(false);
    expect(result.needsCountry).toBe(false);
  });

  it("returns needsCountry false when nothing was saved", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    const result = await caller.auth.onboarding();
    expect(result.completed).toBe(false);
    expect(result.country).toBeNull();
    expect(result.needsCountry).toBe(false);
    expect(result.flowCompleted).toBe(false);
    expect(result.firstJob).toBeNull();
    expect(result.firstJobContext).toBeNull();
  });
});

describe("auth.saveOnboardingFlow", () => {
  beforeEach(() => {
    saveUserOnboardingFlow.mockClear();
  });

  it("stores the captured job and background, trimmed", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    const result = await caller.auth.saveOnboardingFlow({
      firstJob: "  Draft a launch plan  ",
      firstJobContext: "  For freelancers ",
    });
    expect(result).toEqual({ success: true });
    expect(saveUserOnboardingFlow).toHaveBeenCalledWith(1, {
      firstJob: "Draft a launch plan",
      firstJobContext: "For freelancers",
    });
  });

  it("stores nulls when the flow ended without answers", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    await caller.auth.saveOnboardingFlow({});
    expect(saveUserOnboardingFlow).toHaveBeenCalledWith(1, {
      firstJob: null,
      firstJobContext: null,
    });
  });

  it("treats whitespace-only answers as no answer", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    await caller.auth.saveOnboardingFlow({ firstJob: "   ", firstJobContext: "" });
    expect(saveUserOnboardingFlow).toHaveBeenCalledWith(1, {
      firstJob: null,
      firstJobContext: null,
    });
  });
});

describe("auth.saveCountryPrompt", () => {
  beforeEach(() => {
    saveUserCountryPrompt.mockClear();
  });

  it("records an answered prompt with the normalised country", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    const result = await caller.auth.saveCountryPrompt({ country: "br" });
    expect(result).toEqual({ success: true });
    expect(saveUserCountryPrompt).toHaveBeenCalledWith(1, "BR");
  });

  it("records a dismissal without touching the country", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    await caller.auth.saveCountryPrompt({});
    expect(saveUserCountryPrompt).toHaveBeenCalledWith(1, null);
  });

  it("rejects a malformed or unknown country", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    await expect(
      caller.auth.saveCountryPrompt({ country: "USA" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.auth.saveCountryPrompt({ country: "XX" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(saveUserCountryPrompt).not.toHaveBeenCalled();
  });
});

describe("auth.setPreferredLanguage", () => {
  beforeEach(() => {
    setPreferredLanguageForUser.mockClear();
  });

  it("saves a supported interface language for the signed-in user", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(4)));
    await expect(caller.auth.setPreferredLanguage({ language: "fr" })).resolves.toEqual({ success: true });
    expect(setPreferredLanguageForUser).toHaveBeenCalledWith(4, "fr");
  });

  it("rejects a language Nova does not ship", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(4)));
    await expect(
      caller.auth.setPreferredLanguage({ language: "xx" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(setPreferredLanguageForUser).not.toHaveBeenCalled();
  });
});
