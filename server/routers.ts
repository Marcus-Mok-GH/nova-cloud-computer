import { TRPCError } from "@trpc/server";
import { languages } from "../client/src/i18n/languages";
import { COOKIE_NAME, NOVA_PUBLIC_APP_URL } from "@shared/const";
import { COUNTRY_CODES } from "@shared/countries";
import { SKILL_BODY_MAX_LENGTH, SKILL_DESCRIPTION_MAX_LENGTH, SKILL_DESCRIPTION_MESSAGE, SKILL_NAME_MAX_LENGTH, SKILL_NAME_MESSAGE, SKILL_NAME_PATTERN } from "@shared/skills";
import { z } from "zod";
import {
  createChatForUser,
  createProjectForUser,
  deleteUserAccount,
  createTaskForUser,
  createCustomModelForUser,
  createWorkspaceFileForUser,
  createWorkspaceFolderForUser,
  searchWorkspaceFilesForUser,
  isUsernameTaken,
  setUsernameForUser,
  getUserOnboarding,
  saveUserOnboarding,
  saveUserOnboardingFlow,
  saveUserCountryPrompt,
  setPreferredLanguageForUser,
  deleteCustomModelForUser,
  deleteProjectForUser,
  deleteTaskForUser,
  deleteWorkspaceFileForUser,
  deleteWorkspaceFolderForUser,
  getProjectForUser,
  getChatForUser,
  getOrCreateWorkspace,
  getStoredWorkspaceBrowserSandboxId,
  getAutomationRecordForUser,
  getActiveAgentRunInChat,
  hasLiveRunningProcessForChat,
  getDailyCreditStatusForUser,
  getWorkspaceComputer,
  getWorkspaceModelSettingsForUser,
  getWorkspaceComputerOverview,
  getWorkspaceFileForUser,
  listWorkspaceEnvVarSummariesForUser,
  saveWorkspaceEnvVarsForUser,
  listPendingEnvVarRequestsForUser,
  fulfillEnvVarRequestForUser,
  cancelEnvVarRequestForUser,
  getWorkspaceDashboard,
  listChatsForUser,
  listChatMessagesForUser,
  revertChatToMessageForUser,
  listProjectsForUser,
  listTasksForUser,
  updateTaskStatusForUser,
  updateProjectForUser,
  updateWorkspaceFileForUser,
  updateWorkspaceFolderForUser,
  updateWorkspaceModelSettingsForUser,
  deleteTelegramSettingsForUser,
  getTelegramCredentialsForUser,
  getTelegramSettingsForUser,
  saveTelegramSettingsForUser,
  updateTelegramChatForUser,
  listAutomationsForUser,
  listAutomationRunsForUser,
  updateAutomationForUser, factoryResetWorkspaceForUser,
  enqueueInferenceQueueItem,
  getInferenceQueuePosition,
  cancelWaitingInferenceQueueItemsForUser,
  getPriorityStatusForUser,
  getSubscriptionForUser,
  getFreeTrialEndsAtForUser,
  getUserRole,
  hasProAccessForUser,
  getModelAccessForUser,
  hasActiveAccessForUser,
  setChatModelForUser,
  setWhopCheckoutConfigIdForUser,
  activatePriorityWindowForUser,
  getReferralSummaryForUser } from "./db";
import { getActiveBoostMultiplierForUser, getActiveBoostExpiryForUser } from "./db/usageBoosts";
import { PROCESS_STALE_AFTER_MS } from "./runningProcesses";
import { priorityActiveMessage, queuePositionMessage, shouldQueue } from "./peakQueue";import { CHAT_EFFORT_OPTIONS, EffortId, FREE_CHAT_MODEL_ID, getChatModelById, getChatModels, effortOptionsForModelId, modelIsUnlocked, modelUpgradeMessage, toPublicChatModels } from "@shared/models";
import {
  PAID_PLAN_CURRENCY,
  PAID_PLAN_PRICE_CENTS,
  PLUS_PLAN_PRICE_CENTS,
  USAGE_PLAN_MULTIPLIERS,
  getDailyUsageLimitForPlan,
  usagePlanCatalogue,
} from "./credits";
import {
  createWhopCheckout,
  createWhopBoostCheckout,
  createWhopPriorityCheckout,
  getWhopPlanId,
  getWhopPlusPlanId,
  getWhopPriorityPlanId,
  isWhopConfigured,
  isWhopCheckoutDebug,
  WhopNotConfiguredError,
  whopConfigurationMessage,
  whopPriorityConfigurationMessage,
} from "./whop";
import { kickPeakQueue } from "./peakQueueScheduler";
import {
  PERSONALITY_INSTRUCTIONS_MAX,
  PERSONALITY_NAME_MAX,
} from "@shared/personalities";
import { isDisposableEmail } from "@shared/disposableEmail";
import { DisposableAccountError } from "./disposableAccount";
import { MAX_REFERRALS_PER_ACCOUNT } from "@shared/referral";
import { claimReferralForUser, referralLinkForUser } from "./referralClaim";
import { cancelAgentVmRun, getAgentVmStatus, listAgentVmRuns, startAgentVmRun } from "./agentVm";
import { readDesktopRecording, peekDesktopScreen } from "./desktopBrowser";
import { getE2BClient } from "./e2b";
import { sendAccountDeletionOtp, verifyAccountDeletionOtp } from "./accountDeletion";
import { ApiKeyLimitError, ApiKeyStorageError, API_KEY_SCOPES, createApiKeyForUser, listApiKeysForUser, renameApiKeyForUser, revokeApiKeyForUser } from "./apiKeys";
import { cancelActiveAgentVmRunsForUser, requestAgentStopForUser, listPersonalitiesForUser, getActivePersonalityIdForUser, setActivePersonalityForUser, createPersonalityForUser, updatePersonalityForUser, deletePersonalityForUser } from "./db";
import { getTerminalStatusForUser, readTerminalForUser, resizeTerminalForUser, startTerminalForUser, stopTerminalForUser, writeTerminalForUser, TerminalError } from "./terminal";
import { deleteWorkspaceSite, getDeploymentStatusForUser } from "./siteDeploy";
import { FILE_SEARCH_MAX_QUERY_LENGTH } from "./fileSearch";
import { runDueAutomationsForUser } from "./automations";
import { getSessionCookieOptions } from "./_core/cookies";
import { completeWithAiGateway, getAiGatewayStatus, listGatewayModels, AiGatewayClientError } from "./aiGateway";
import { answerSupportQuestion, supportClientKey, SupportBotError, SUPPORT_BOT_MAX_MESSAGE_CHARS, SUPPORT_BOT_MAX_MESSAGES } from "./supportBot";
import { testCustomModelEndpoint } from "./byokGateway";
import { autoTitleChatForUser } from "./workspace/workspaceAgent";
import {
  AgentNameTakenError,
  createAgentForUser,
  createTeamChatForUser,
  decideApprovalForUser,
  deleteAgentForUser,
  listAgentChatsForUser,
  listAgentEmailsForUser,
  listAgentsForUser,
  listApprovalsForUser,
  startAgentChatForUser,
  updateAgentForUser,
} from "./agents";
import { executeWebAgentRun } from "./agentRuns";
import { clearMemoriesForUser, deleteOwnedMemoryForUser, listMemoriesForUser } from "./memories";
import { SkillNameTakenError, SkillStorageError, createSkillForUser, deleteSkillForUser, listSkillsForUser, updateSkillForUser } from "./skills";
import { COMPOSIO_TOOLKITS, ComposioApiError, createComposioConnectionLink, deleteComposioConnection, getComposioConnectionStatus, isComposioToolkit, listComposioTools } from "./composio";
import { disconnectOpenAICodex, getOpenAICodexConnectionStatus, OpenAICodexConnectorError, startOpenAICodexDeviceLogin } from "./codexConnector";
import { configureTelegramWebhook, discoverTelegramChat, sendTelegramMessage, validateTelegramBotToken } from "./telegram";
import { ENV } from "./_core/env";
import { systemRouter } from "./_core/systemRouter";
import { adminRouter } from "./adminRouter";
import { protectedProcedure, publicProcedure, router } from "./_core/trpc";

function throwIfNotFound<T>(result: T, entity: string): asserts result is NonNullable<T> {
  if (!result) throw new TRPCError({ code: "NOT_FOUND", message: `That ${entity} is not available in your Nova space.` });
}

/**
 * Validates the model + effort a new conversation starts with, returning the
 * values to persist. Mirrors `chats.setModel`'s gating so a premium model or
 * an effort the chosen model does not offer can never be smuggled in at
 * create time. The free model and the `auto` effort both store as `null`.
 */
async function resolveChatModelAndEffort(
  ownerId: number,
  modelRaw: string | undefined,
  effortRaw: string | undefined
): Promise<{ model: string | null; effort: string | null }> {
  const modelId = modelRaw?.trim() || FREE_CHAT_MODEL_ID;
  const catalogueEntry = getChatModelById(modelId);
  if (!catalogueEntry) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "That model is not available." });
  }
  // Paid tiers are not all alike: a Plus model needs Plus or Pro access, a
  // Pro model needs Pro (a paid plan or a console-operator role).
  if (!modelIsUnlocked(catalogueEntry.tier, await getModelAccessForUser(ownerId))) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: modelUpgradeMessage(catalogueEntry.tier),
    });
  }
  // The effort must be a gateway-known level the chosen model actually offers;
  // anything else (or a deeper level on an auto-only model) falls back to auto.
  const requested = effortRaw?.trim().toLowerCase();
  const effort: EffortId =
    requested && (CHAT_EFFORT_OPTIONS as string[]).includes(requested)
      ? (requested as EffortId)
      : "auto";
  const offered = effortOptionsForModelId(catalogueEntry.id);
  const effortToStore = effort !== "auto" && offered.includes(effort) ? effort : null;
  const modelToStore = catalogueEntry.id === FREE_CHAT_MODEL_ID ? null : catalogueEntry.id;
  return { model: modelToStore, effort: effortToStore };
}
/**
 * Refinement for an update payload that has to change something: at least one
 * of `keys` must be present (an explicit null counts), so an empty body cannot
 * be mistaken for a no-op. The message stays at each call site.
 */
const atLeastOneOf = (keys: readonly string[]) => (input: object) =>
  keys.some(key => (input as Record<string, unknown>)[key] !== undefined);
/** The `{ id }` input every delete-style and by-id procedure parses. */
const idInput = z.object({ id: z.number().int().positive() });
const projectInput = z.object({ name: z.string().trim().min(1, "A project needs a name.").max(160), description: z.string().trim().max(2000).nullable().optional() });
const taskStatus = z.enum(["todo", "in_progress", "done"]);
const projectStatus = z.enum(["active", "archived"]);
// "mistral" is the legacy stored identifier for Nova's built-in gateway; it
// must match the `model_provider` enum value persisted in the database.
const modelProvider = z.enum(["anthropic", "openai", "gemini", "custom", "mistral"]);
const modelCompatibility = z.enum(["openai", "anthropic"]);
const projectUpdateInput = z.object({ id: z.number().int().positive(), name: z.string().trim().min(1).max(160).optional(), description: z.string().trim().max(2000).nullable().optional(), status: projectStatus.optional() }).refine(atLeastOneOf(["name", "description", "status"]), { message: "Provide at least one project change." });
const customModelInput = z.object({ name: z.string().trim().min(1, "Give the model a name.").max(120), modelId: z.string().trim().min(1, "A model ID is required.").max(240), baseUrl: z.string().trim().url("Enter a complete HTTPS endpoint URL.").max(2048), compatibility: modelCompatibility, apiKey: z.string().trim().min(1, "An API key is required.").max(4096), supportsImageInput: z.boolean() });
/** The connectivity test takes only the three access fields; the stored custom model adds the rest. */
const testModelEndpointInput = customModelInput.pick({ baseUrl: true, apiKey: true, modelId: true });
const personalisationDetail = z.enum(["brief", "balanced", "detailed"]);
const personalisationProactiveness = z.enum(["ask_first", "act_and_tell", "autonomous"]);
const personalisationExpertise = z.enum(["new", "some", "expert"]);
/** A personality as Settings submits it (Settings > Personalisation). */
const personalityInput = z.object({
  name: z.string().trim().min(1, "Give the personality a name.").max(PERSONALITY_NAME_MAX),
  instructions: z.string().trim().max(PERSONALITY_INSTRUCTIONS_MAX).nullable().optional(),
  detail: personalisationDetail.nullable().optional(),
  collaboration: personalisationProactiveness.nullable().optional(),
  expertise: personalisationExpertise.nullable().optional(),
});
const workspaceSettingsInput = z.object({ activeProvider: modelProvider.optional(), activeModelId: z.string().trim().min(1).max(240).optional(), activeCustomModelId: z.number().int().positive().nullable().optional(), workspaceRules: z.string().trim().max(8000).nullable().optional(), personalisationEnabled: z.boolean().optional(), personalisationProfile: z.string().trim().max(2000).nullable().optional(), personalisationTone: z.string().trim().max(60).nullable().optional(), personalisationDetail: personalisationDetail.nullable().optional(), personalisationProactiveness: personalisationProactiveness.nullable().optional(), personalisationExpertise: personalisationExpertise.nullable().optional(), locationLabel: z.string().trim().max(120).nullable().optional() }).refine(atLeastOneOf(["activeProvider", "activeModelId", "activeCustomModelId", "workspaceRules", "personalisationEnabled", "personalisationProfile", "personalisationTone", "personalisationDetail", "personalisationProactiveness", "personalisationExpertise", "locationLabel"]), { message: "Provide at least one setting change." });
const folderInput = z.object({ name: z.string().trim().min(1, "A folder needs a name.").max(160), parentId: z.number().int().positive().nullable().optional() });
const folderUpdateInput = z.object({ id: z.number().int().positive(), name: z.string().trim().min(1).max(160).optional(), parentId: z.number().int().positive().nullable().optional() }).refine(atLeastOneOf(["name", "parentId"]), { message: "Provide a folder change." });
const fileInput = z.object({ name: z.string().trim().min(1, "A file needs a name.").max(240), content: z.string().max(200000).optional(), mimeType: z.string().trim().min(1).max(120).optional(), folderId: z.number().int().positive().nullable().optional() });
const fileUpdateInput = z.object({ id: z.number().int().positive(), name: z.string().trim().min(1).max(240).optional(), content: z.string().max(200000).optional(), folderId: z.number().int().positive().nullable().optional() }).refine(atLeastOneOf(["name", "content", "folderId"]), { message: "Provide at least one file change." });
/** Agent Skills format rules, shared with the Skills page so a skill the form accepts is a skill the API accepts (and the other way around). */
const skillName = z.string().trim().min(1, "A skill needs a name.").max(SKILL_NAME_MAX_LENGTH, `Names are at most ${SKILL_NAME_MAX_LENGTH} characters.`).regex(SKILL_NAME_PATTERN, SKILL_NAME_MESSAGE);
const skillDescription = z.string().trim().min(1, "Describe what the skill does and when to use it.").max(SKILL_DESCRIPTION_MAX_LENGTH, `Descriptions are at most ${SKILL_DESCRIPTION_MAX_LENGTH} characters.`).refine(value => !(value.includes("<") && value.includes(">")), { message: "Descriptions cannot contain < > markup." });
const skillBody = z.string().trim().min(1, "Write the instructions Nova should follow.").max(SKILL_BODY_MAX_LENGTH, `Instructions are at most ${SKILL_BODY_MAX_LENGTH} characters.`);
const skillInput = z.object({ name: skillName, description: skillDescription, body: skillBody.optional() });
const skillUpdateInput = z.object({ id: z.number().int().positive(), name: skillName.optional(), description: skillDescription.optional(), body: skillBody.optional() }).refine(atLeastOneOf(["name", "description", "body"]), { message: "Provide at least one skill change." });
const agentVmRunInput = z.object({ task: z.string().trim().min(3, "Describe the VM task.").max(1600), code: z.string().max(12000).optional() });
const terminalSizeInput = z.object({ cols: z.number().int().min(20).max(500), rows: z.number().int().min(5).max(200) });
/** Only classified TerminalError messages reach the client; anything else is
 *  unexpected (E2B/network internals) and gets a fixed generic message. */
const terminalRouteError = (error: unknown, fallback: string) => {
  if (error instanceof TerminalError) {
    return new TRPCError({ code: error.kind === "precondition" ? "PRECONDITION_FAILED" : "BAD_REQUEST", message: error.message });
  }
  return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: fallback });
};
/**
 * The 14-day free trial gates the shell exactly as it gates AI: once it
 * closes with no Pro entitlement, terminal access is refused. `status` and
 * `stop` stay open so a locked page can still report and close a session.
 */
const assertTerminalAccess = async (ownerId: number) => {
  if (await hasActiveAccessForUser(ownerId)) return;
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message:
      "Your 14-day free trial of Nova has ended. Upgrade to Nova Pro to keep using Nova.",
  });
};
const gatewayCompletionInput = z.object({ prompt: z.string().trim().min(3, "Describe what you want Nova to help with.").max(12000), modelId: z.string().trim().min(1).max(240).optional() });
/** Public Q&A widget input: bounded user/assistant turns; the server owns the system brief. */
const supportChatInput = z.object({
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: z.string().trim().min(1, "Ask a question about Nova to get started.").max(SUPPORT_BOT_MAX_MESSAGE_CHARS),
  })).min(1, "Ask a question about Nova to get started.").max(SUPPORT_BOT_MAX_MESSAGES),
});
const agentName = z.string().trim().min(1, "An agent needs a name.").max(80, "Names are at most 80 characters.");
/** `walletBudgetCredits: null` grants an unlimited wallet (no cap). */
const agentBudgetCredits = z.number().int().min(0).max(100000).nullable().optional();
const agentCreateInput = z.object({ name: agentName, role: z.string().trim().max(120).nullable().optional(), instructions: z.string().trim().max(4000).nullable().optional(), walletBudgetCredits: agentBudgetCredits });
const agentUpdateInput = z.object({ id: z.number().int().positive(), name: agentName.optional(), role: z.string().trim().max(120).nullable().optional(), instructions: z.string().trim().max(4000).nullable().optional(), walletBudgetCredits: agentBudgetCredits }).refine(atLeastOneOf(["name", "role", "instructions", "walletBudgetCredits"]), { message: "Provide at least one agent change." });
const teamCreateInput = z.object({ name: z.string().trim().min(1, "A team needs a name.").max(160), goal: z.string().trim().min(1, "A team needs a shared goal.").max(2000), agentIds: z.array(z.number().int().positive()).min(2, "A team needs at least two agents.").max(8) });
/** Agent mutations surface their two typed failures as proper TRPC errors. */
const agentRouteError = (error: unknown, fallback: string): never => {
  if (error instanceof AgentNameTakenError) throw new TRPCError({ code: "CONFLICT", message: error.message });
  console.warn("[Agents] mutation failed:", error instanceof Error ? error.message : error);
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: fallback });
};
/** Skill mutations surface a duplicate name as a conflict and an unreachable store as a precondition; anything else stays a generic failure. */
const skillRouteError = (error: unknown, fallback: string): never => {
  if (error instanceof SkillNameTakenError) throw new TRPCError({ code: "CONFLICT", message: error.message });
  if (error instanceof SkillStorageError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
  console.warn("[Skills] mutation failed:", error instanceof Error ? error.message : error);
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: fallback });
};

export const appRouter = router({
  system: systemRouter,
  admin: adminRouter,
  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    /** Lets the sign-in page tell a banned account apart from a broken deployment. */
    banStatus: publicProcedure.query(opts => ({ banned: opts.ctx.banned, disposableRejected: Boolean(opts.ctx.disposableRejected) })),
    /** The starter-question answers for the signed-in user, plus whether they
     * have finished onboarding. The client shows the onboarding modal only
     * while `completed` is false. `flowCompleted` / `firstJob` cover the
     * first-run flow (OnboardingFlow): whether it reached an ending on any
     * device, and the job it captured for a Profile replay. */
    onboarding: protectedProcedure.query(async ({ ctx }) => {
      const saved = await getUserOnboarding(ctx.user.id);
      // Legacy accounts finished onboarding before the country question
      // existed: completed, no country, never prompted. They get the
      // one-shot country prompt on their next sign-in.
      const needsCountry = Boolean(saved?.completedAt) && !saved?.country && !saved?.countryPromptedAt;
      return {
        completed: Boolean(saved?.completedAt),
        source: saved?.source ?? null,
        useCase: saved?.useCase ?? null,
        experience: saved?.experience ?? null,
        country: saved?.country ?? null,
        needsCountry,
        flowCompleted: Boolean(saved?.flowCompletedAt),
        firstJob: saved?.firstJob ?? null,
        firstJobContext: saved?.firstJobContext ?? null,
      };
    }),
    /** Records the starter-question answers. `completed` is false when the user
     * skipped, which leaves onboarding open to be asked again later. `country`
     * is an ISO 3166-1 alpha-2 code; the client switches the interface
     * language to the country's language once the answers are saved. */
    saveOnboarding: protectedProcedure
      .input(z.object({
        source: z.string().trim().max(120).nullable().optional(),
        useCase: z.string().trim().max(120).nullable().optional(),
        experience: z.string().trim().max(40).nullable().optional(),
        country: z.string().trim().regex(/^[A-Za-z]{2}$/).refine(value => COUNTRY_CODES.includes(value.toUpperCase()), { message: "That country is not recognised." }).nullable().optional(),
        completed: z.boolean().default(true),
      }))
      .mutation(async ({ ctx, input }) => {
        await saveUserOnboarding(
          ctx.user.id,
          {
            source: input.source ?? null,
            useCase: input.useCase ?? null,
            experience: input.experience ?? null,
            country: input.country ? input.country.toUpperCase() : null,
          },
          input.completed
        );
        return { success: true } as const;
      }),
    /** One-shot country prompt for accounts that predate the question:
     * records the prompt as answered (country given) or merely as seen
     * (dismissed), so legacy accounts are asked exactly once. The client
     * switches the interface language itself when an answer arrives. */
    saveCountryPrompt: protectedProcedure
      .input(z.object({
        country: z.string().trim().regex(/^[A-Za-z]{2}$/).refine(value => COUNTRY_CODES.includes(value.toUpperCase()), { message: "That country is not recognised." }).nullable().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        await saveUserCountryPrompt(ctx.user.id, input.country ? input.country.toUpperCase() : null);
        return { success: true } as const;
      }),
    /** Records how the first-run flow ended: stamps the flow complete for the
     * account (so a new device does not offer it again) and keeps the first
     * job it captured. Blank answers store as null and never wipe an earlier
     * capture - see saveUserOnboardingFlow. */
    saveOnboardingFlow: protectedProcedure
      .input(z.object({
        firstJob: z.string().trim().max(4000).nullable().optional(),
        firstJobContext: z.string().trim().max(4000).nullable().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        await saveUserOnboardingFlow(ctx.user.id, {
          firstJob: input.firstJob?.trim() ? input.firstJob.trim() : null,
          firstJobContext: input.firstJobContext?.trim() ? input.firstJobContext.trim() : null,
        });
        return { success: true } as const;
      }),
    /** Records the interface language the user picked in Settings, so the
     * agent replies in it on every channel (web, Telegram, automations). */
    setPreferredLanguage: protectedProcedure
      .input(z.object({ language: z.string().trim().min(2).max(20) }))
      .mutation(async ({ ctx, input }) => {
        if (!languages.some(option => option.id === input.language)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "That language is not supported." });
        }
        await setPreferredLanguageForUser(ctx.user.id, input.language);
        return { success: true } as const;
      }),
    logout: publicProcedure.mutation(({ ctx }) => { ctx.res.clearCookie(COOKIE_NAME, getSessionCookieOptions(ctx.req)); return { success: true }; }),
    /** Step 1 of account deletion: emails an OTP to the account address via
     *  Neon Auth so only the mailbox owner can confirm deletion. */
    requestDeletionCode: protectedProcedure.mutation(async ({ ctx }) => {
      if (!ctx.user.email) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Your account has no email address, so a deletion code cannot be sent." });
      try {
        await sendAccountDeletionOtp(ctx.user.email);
      } catch (error) {
        // Keep the provider's internals out of the response, but log the cause
        // so an operator can tell a misconfigured deployment from an outage.
        console.warn("[Account deletion] Could not email a deletion code:", error instanceof Error ? error.message : error);
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova could not email a verification code right now. Try again shortly." });
      }
      return { success: true, email: ctx.user.email } as const;
    }),
    /** Step 2 of account deletion: verifies the emailed code with Neon Auth
     *  before the account and workspace data are permanently deleted. The
     *  check is side-effect free, so the code stays valid for a retry if the
     *  delete itself fails. */
    confirmDeleteAccount: protectedProcedure
      .input(z.object({ code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code from your email.") }))
      .mutation(async ({ ctx, input }) => {
        if (!ctx.user.email) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Your account has no email address, so a deletion code cannot be verified." });
        let check: { valid: boolean; error?: string };
        try {
          check = await verifyAccountDeletionOtp({ email: ctx.user.email, otp: input.code });
        } catch (error) {
          // An unconfigured or unreachable auth service must not surface an
          // internal message; fail closed and keep the account intact.
          console.warn("[Account deletion] Could not verify a deletion code:", error instanceof Error ? error.message : error);
          throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Nova could not verify that code right now. Try again shortly." });
        }
        if (!check.valid) throw new TRPCError({ code: "BAD_REQUEST", message: check.error ?? "That code is not valid or has expired. Send a new code and try again." });
        const success = await deleteUserAccount(ctx.user.id);
        if (!success) throw new TRPCError({ code: "NOT_FOUND", message: "Account deletion could not be completed." });
        return { success: true } as const;
      }),
    /** Claim the app-wide username the agent and other surfaces know you by. */
    setUsername: protectedProcedure
      .input(z.object({
        username: z.string().trim().toLowerCase()
          .min(3, "Usernames are 3-24 characters.")
          .max(24, "Usernames are 3-24 characters.")
          .regex(/^[a-z0-9_-]+$/, "Use lowercase letters, numbers, hyphens or underscores."),
      }))
      .mutation(async ({ ctx, input }) => {
        if (await isUsernameTaken(input.username)) {
          throw new TRPCError({ code: "CONFLICT", message: "That username is already taken - try another." });
        }
        try {
          const updated = await setUsernameForUser(ctx.user.id, input.username);
          if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "Account is no longer available." });
          return updated;
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          // Two simultaneous claims can race past the pre-check onto the unique index.
          throw new TRPCError({ code: "CONFLICT", message: "That username is already taken - try another." });
        }
      }),
  }),
  /**
   * The account's usage for today: how much of the daily limit is spent, the
   * token counts behind it, and when it resets. There is no balance to read
   * or move - usage is spent, never held.
   */
  usage: router({
    status: protectedProcedure.query(({ ctx }) => getDailyCreditStatusForUser(ctx.user.id)),
  }),
  referral: router({
    /**
     * The account's referral page: its link, how many of the 5 slots are used,
     * the accounts it referred, the one-time bonus pool, and whether it was
     * itself referred in.
     */
    summary: protectedProcedure.query(async ({ ctx }) => {
      const summary = await getReferralSummaryForUser(ctx.user.id, MAX_REFERRALS_PER_ACCOUNT);
      const link = referralLinkForUser(ctx.user.id, ENV.publicBaseUrl || NOVA_PUBLIC_APP_URL);
      return { ...summary, link };
    }),
    /**
     * Claims the bonus for the caller after it signed in through someone's
     * referral link. Runs the whole gate pipeline (new-account window,
     * referrer age, slot cap, dummy-account risk, IP burst, self-device);
     * only a passing claim mints both one-time bonus pools.
     */
    claim: protectedProcedure
      .input(z.object({ referrerId: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => claimReferralForUser(ctx.user.id, input.referrerId)),
  }),
  billing: router({
    status: protectedProcedure.query(({ ctx }) => getPriorityStatusForUser(ctx.user.id)),
    /**
     * Starts Whop checkout for a one-time S$4.99 priority purchase. Priority is
     * armed only after Whop confirms payment via webhook — never here.
     */
    purchasePriority: protectedProcedure
      .input(z.object({ redirectUrl: z.string().url().max(2000).optional() }).optional())
      .mutation(async ({ ctx, input }) => {
        if (!isWhopConfigured()) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: whopPriorityConfigurationMessage() });
        }
        const planId = getWhopPriorityPlanId();
        if (!planId) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: whopPriorityConfigurationMessage() });
        }
        const existing = await getPriorityStatusForUser(ctx.user.id);
        if (existing.priority || existing.armed) {
          throw new TRPCError({ code: "CONFLICT", message: "Priority is already active or armed on this account." });
        }
        try {
          const checkout = await createWhopPriorityCheckout({
            ownerId: ctx.user.id,
            planId,
            redirectUrl: input?.redirectUrl,
          });
          return { url: checkout.purchaseUrl };
        } catch (error) {
          const detail = error instanceof WhopNotConfiguredError && error.detail ? error.detail : error instanceof Error ? error.message : String(error);
          console.error("[Billing] Whop priority checkout creation failed", detail);
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: isWhopCheckoutDebug()
              ? `Nova could not open priority checkout just now - try again in a moment. [debug: ${detail}]`
              : "Nova could not open priority checkout just now - try again in a moment.",
          });
        }
      }),
    /**
     * The account's active usage boost (if any): multiplier and expiry.
     */
    boostStatus: protectedProcedure.query(async ({ ctx }) => {
      const [multiplier, expiresAt] = await Promise.all([
        getActiveBoostMultiplierForUser(ctx.user.id),
        getActiveBoostExpiryForUser(ctx.user.id),
      ]);
      return {
        multiplier,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
      };
    }),
    /**
     * Starts Whop checkout for a 30-day usage boost at the given multiplier.
     */
    purchaseBoost: protectedProcedure
      .input(
        z.object({
          multiplier: z.number().refine(v => [1.5, 2, 3, 5].includes(v), "Invalid boost multiplier."),
          redirectUrl: z.string().url().max(2000).optional(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        if (!isWhopConfigured()) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: whopConfigurationMessage() });
        }
        try {
          const checkout = await createWhopBoostCheckout({
            ownerId: ctx.user.id,
            multiplier: input.multiplier,
            redirectUrl: input.redirectUrl,
          });
          return { url: checkout.purchaseUrl };
        } catch (error) {
          const detail = error instanceof WhopNotConfiguredError && error.detail ? error.detail : error instanceof Error ? error.message : String(error);
          console.error("[Billing] Whop boost checkout creation failed", detail);
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: isWhopCheckoutDebug()
              ? `Nova could not open boost checkout just now - try again in a moment. [debug: ${detail}]`
              : "Nova could not open boost checkout just now - try again in a moment.",
          });
        }
      }),
    /**
     * The subscription as the account sees it: plan, Whop checkout
     * availability, and the usage multiplier that plan grants. Every tier
     * draws from the same daily ledger, so the live numbers come from
     * `usage.status`.
     */
    subscription: protectedProcedure.query(async ({ ctx }) => {
      const [subscription, proAccess, trialEndsAt, accessActive] = await Promise.all([
        getSubscriptionForUser(ctx.user.id),
        hasProAccessForUser(ctx.user.id),
        getFreeTrialEndsAtForUser(ctx.user.id),
        hasActiveAccessForUser(ctx.user.id),
      ]);
      // The usage tier follows the role-aware entitlement policy, not the
      // raw subscription: an admin on the free plan gets the elevated 1.5x
      // allowance, and a developer is unlimited. Model access (proAccess)
      // stays a separate concern.
      const role = await getUserRole(ctx.user.id);
      const effectivePlan =
        role === "developer"
          ? (subscription.plan === "free" ? "paid" : subscription.plan)
          : role === "admin" && subscription.plan === "free"
            ? "plus"
            : proAccess && subscription.plan === "free"
              ? "paid"
              : subscription.plan;
      return {
        plan: subscription.plan,
        /**
         * Effective Pro entitlement: true for a paid plan or a
         * console-operator role. The client's Pro locks read this, while
         * `plan` keeps reporting the raw subscription state.
         */
        proAccess,
        /**
         * The free plan is a 14-day trial: `accessActive` is the server's
         * effective usage entitlement (Pro access or a trial still inside
         * its window), and `trialEndsAt` lets the billing UI show the
         * countdown - or the "trial ended" state that forces the switch.
         */
        accessActive,
        trialEndsAt,
        status: subscription.status,
        currentPeriodEnd: subscription.currentPeriodEnd,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
        configured: isWhopConfigured(),
        priceCents: PAID_PLAN_PRICE_CENTS,
        plusPriceCents: PLUS_PLAN_PRICE_CENTS,
        currency: PAID_PLAN_CURRENCY,
        /** The usage multiplier ladder every plan is sold from. */
        usage: {
          tier: effectivePlan,
          multiplier: USAGE_PLAN_MULTIPLIERS[effectivePlan],
          dailyLimitUnits: getDailyUsageLimitForPlan(effectivePlan),
        },
        plans: usagePlanCatalogue(),
        /** True when the signed-in address is a known throwaway mailbox. */
        disposableEmail: isDisposableEmail(ctx.user.email),
      };
    }),
    /**
     * Starts Whop checkout for a monthly subscription - Nova Pro (default) or
     * Nova Plus. The account flips tier when the membership webhook arrives -
     * never here.
     */
    createCheckout: protectedProcedure
      .input(z.object({
        redirectUrl: z.string().url().max(2000).optional(),
        plan: z.enum(["pro", "plus"]).default("pro"),
      }).optional())
      .mutation(async ({ ctx, input }) => {
        if (!isWhopConfigured()) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: whopConfigurationMessage() });
        }
        const target = input?.plan ?? "pro";
        const existing = await getSubscriptionForUser(ctx.user.id);
        const heldTier = target === "plus" ? "plus" : "paid";
        if (existing.plan === heldTier && !existing.cancelAtPeriodEnd) {
          throw new TRPCError({
            code: "CONFLICT",
            message: target === "plus"
              ? "Nova Plus is already active on this account."
              : "Nova Pro is already active on this account.",
          });
        }
        try {
          const checkout = await createWhopCheckout({
            ownerId: ctx.user.id,
            plan: target,
            planId: target === "plus" ? getWhopPlusPlanId() : getWhopPlanId(),
            redirectUrl: input?.redirectUrl,
          });
          // Remembering the checkout id lets a webhook that arrives without
          // metadata still resolve this account later.
          await setWhopCheckoutConfigIdForUser(ctx.user.id, checkout.id).catch(() => undefined);
          return { url: checkout.purchaseUrl };
        } catch (error) {
          const detail = error instanceof WhopNotConfiguredError && error.detail ? error.detail : error instanceof Error ? error.message : String(error);
          console.error("[Billing] Whop checkout creation failed", detail);
          throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: isWhopCheckoutDebug() ? `Nova could not open checkout just now - try again in a moment. [debug: ${detail}]` : "Nova could not open checkout just now - try again in a moment." });
        }
      }),
    /** Whop's hosted page for managing (cancelling) the subscription. */
    portal: protectedProcedure.mutation(async ({ ctx }) => {
      const url = process.env.WHOP_PORTAL_URL?.trim();
      if (!url) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Manage your subscription from your Whop account (whop.com) - it renews or cancels there." });
      }
      return { url };
    }),
  }),
  apiKeys: router({
    list: protectedProcedure.query(({ ctx }) => listApiKeysForUser(ctx.user.id)),
    /**
     * Returns the full key value exactly once; Nova stores only its hash.
     *
     * The scope picks the key TYPE: an "inference" key calls the model API,
     * a "workspace" key drives the agent's computer. The two are never
     * interchangeable.
     */
    create: protectedProcedure
      .input(
        z.object({
          name: z.string().trim().min(1, "Give the key a name.").max(120),
          scope: z.enum(API_KEY_SCOPES).default("inference"),
        })
      )
      .mutation(async ({ ctx, input }) => {
        try {
          return await createApiKeyForUser(ctx.user.id, input.name, input.scope);
        } catch (error) {
          if (error instanceof ApiKeyLimitError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
          if (error instanceof ApiKeyStorageError) throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: error.message });
          throw error;
        }
      }),
    rename: protectedProcedure
      .input(z.object({ id: z.number().int().positive(), name: z.string().trim().min(1, "Give the key a name.").max(120) }))
      .mutation(async ({ ctx, input }) => {
        const renamed = await renameApiKeyForUser(ctx.user.id, input.id, input.name);
        if (!renamed) throw new TRPCError({ code: "NOT_FOUND", message: "That API key does not exist." });
        return renamed;
      }),
    revoke: protectedProcedure
      .input(idInput)
      .mutation(async ({ ctx, input }) => {
        const revoked = await revokeApiKeyForUser(ctx.user.id, input.id);
        if (!revoked) throw new TRPCError({ code: "NOT_FOUND", message: "That API key does not exist." });
        return { success: true };
      }),
  }),
  workspace: router({
    dashboard: protectedProcedure.query(({ ctx }) => getWorkspaceDashboard(ctx.user.id)),
    computer: protectedProcedure.query(({ ctx }) => getWorkspaceComputerOverview(ctx.user.id)),
    /** The conversation archive on its own: the Chats page polls this instead
     * of `computer`, which also loads folders, files, and settings it never
     * renders. */
    chats: protectedProcedure.query(({ ctx }) => listChatsForUser(ctx.user.id)),
    current: protectedProcedure.query(({ ctx }) => getOrCreateWorkspace(ctx.user.id)),
    /**
     * The workspace's personality list for the composer picker: Default first,
     * then the user's own. `activePersonalityId` is the current selection.
     */
    personalities: protectedProcedure.query(async ({ ctx }) => {
      const [personalities, activeId] = await Promise.all([
        listPersonalitiesForUser(ctx.user.id),
        getActivePersonalityIdForUser(ctx.user.id),
      ]);
      return { personalities, activePersonalityId: activeId };
    }),
    /** Select the active personality (the composer picker's write). */
    setActivePersonality: protectedProcedure
      .input(z.object({ personalityId: z.string().trim().min(1).max(40) }))
      .mutation(async ({ ctx, input }) => {
        const result = await setActivePersonalityForUser(ctx.user.id, input.personalityId);
        if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "That personality does not exist." });
        return result;
      }),
    /** Create a personality (Settings > Personalisation). */
    createPersonality: protectedProcedure
      .input(personalityInput)
      .mutation(({ ctx, input }) => createPersonalityForUser(ctx.user.id, input)),
    /** Update a personality the workspace owns. */
    updatePersonality: protectedProcedure
      .input(personalityInput.extend({ id: z.string().trim().min(1).max(40) }))
      .mutation(async ({ ctx, input }) => {
        const { id, ...rest } = input;
        const updated = await updatePersonalityForUser(ctx.user.id, id, rest);
        if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "That personality does not exist." });
        return updated;
      }),
    /** Delete a personality; the active selection falls back to Default. */
    deletePersonality: protectedProcedure
      .input(z.object({ id: z.string().trim().min(1).max(40) }))
      .mutation(async ({ ctx, input }) => {
        const deleted = await deletePersonalityForUser(ctx.user.id, input.id);
        if (!deleted) throw new TRPCError({ code: "NOT_FOUND", message: "That personality does not exist." });
        return { success: true } as const;
      }),
    modelSettings: protectedProcedure.query(({ ctx }) => getWorkspaceModelSettingsForUser(ctx.user.id)),
    updateSettings: protectedProcedure.input(workspaceSettingsInput).mutation(async ({ ctx, input }) => {
      if (input.activeModelId !== undefined) {
        // Only an explicit model-id change is validated against the live
        // gateway catalogue. A bare provider switch (e.g. back to the
        // built-in gateway) must never need the round-trip: the stored
        // activeModelId is bookkeeping (resume paths resolve their own
        // model), and a gateway that omits its default model from /models
        // would otherwise block the switch with an unrelated error.
        try {
          const models = await listGatewayModels(true);
          if (!models.some(model => model.id === input.activeModelId)) throw new TRPCError({ code: "BAD_REQUEST", message: "That text or vision model is not currently available." });
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          if (error instanceof AiGatewayClientError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
          throw error;
        }
      }
      const settings = await updateWorkspaceModelSettingsForUser(ctx.user.id, {
        activeProvider: input.activeProvider,
        activeModelId: input.activeModelId,
        activeCustomModelId: input.activeCustomModelId,
        workspaceRules: input.workspaceRules,
        enabled: input.personalisationEnabled,
        profile: input.personalisationProfile,
        tone: input.personalisationTone,
        detail: input.personalisationDetail,
        proactiveness: input.personalisationProactiveness,
        expertise: input.personalisationExpertise,
        locationLabel: input.locationLabel,
      });
      if (!settings) throwIfNotFound(settings, "custom model");
      return settings;
    }),
    /** The workspace's environment variables (Settings > Environment) as NAMES
     *  only, with a configured flag: values stay encrypted on the server and
     *  are resolved privately at deploy time, so no credential is ever sent
     *  to the browser. */
    environmentVars: protectedProcedure.query(({ ctx }) => listWorkspaceEnvVarSummariesForUser(ctx.user.id)),
    /** Replaces the workspace's full environment-variable set with the
     *  submitted list (save semantics: anything omitted is removed). A blank
     *  value keeps an already-stored secret; a blank value for a new name is
     *  dropped. The result echoes names only. */
    setEnvironmentVars: protectedProcedure
      .input(z.object({
        vars: z.array(z.object({
          name: z.string().trim().min(1, "A name is required.").max(128),
          value: z.string().trim().max(4096),
        })).max(100),
      }))
      .mutation(async ({ ctx, input }) => {
        const invalid = input.vars.find(entry => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.name.trim()));
        if (invalid) throw new TRPCError({ code: "BAD_REQUEST", message: `'${invalid.name}' is not a valid environment variable name - use letters, digits and underscores, starting with a letter or underscore (e.g. STRIPE_API_KEY).` });
        return saveWorkspaceEnvVarsForUser(ctx.user.id, input.vars);
      }),
    /** The open chat's pending env-var value requests (NAME + reason only):
     *  the agent raised them via set_env_var without a value, and the composer
     *  renders them as secure value inputs instead of the message box. */
    envVarRequests: protectedProcedure
      .input(z.object({ chatId: z.string().trim().min(1).max(24) }))
      .query(({ ctx, input }) => listPendingEnvVarRequestsForUser(ctx.user.id, input.chatId)),
    /** Fulfils one pending request: the submitted value is stored encrypted
     *  as the workspace env var and is never echoed back. */
    fulfillEnvVarRequest: protectedProcedure
      .input(z.object({ id: z.number().int().positive(), value: z.string().trim().min(1, "Enter a value first.").max(4096) }))
      .mutation(async ({ ctx, input }) => {
        const result = await fulfillEnvVarRequestForUser(ctx.user.id, input.id, input.value);
        if (!result.ok) throw new TRPCError({ code: "NOT_FOUND", message: result.message });
        return result;
      }),
    /** Dismisses one pending request (the user chose not to provide a value). */
    cancelEnvVarRequest: protectedProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const cancelled = await cancelEnvVarRequestForUser(ctx.user.id, input.id);
        if (!cancelled) throw new TRPCError({ code: "NOT_FOUND", message: "That request no longer exists." });
        return { success: true as const };
      }),
    /** Factory reset: deletes every workspace file and folder and replaces
     *  the persistent VM with a fresh machine. Guarded by a typed confirm. */
    factoryReset: protectedProcedure.input(z.object({ confirm: z.string().trim().min(1, "Type RESET to confirm.") })).mutation(async ({ ctx, input }) => {
      if (input.confirm !== "RESET") throw new TRPCError({ code: "BAD_REQUEST", message: "Type RESET to confirm the factory reset." });
      return factoryResetWorkspaceForUser(ctx.user.id);
    }),
    /** Every memory the workspace has stored, across the shared (default
     *  Nova) scope and each personal agent's private scope. Backs the memory
     *  list on the settings page, where the owner can forget one at a time. */
    listMemories: protectedProcedure.query(({ ctx }) => listMemoriesForUser(ctx.user.id)),
    /** Forgets one stored memory by id. Unlike the agent's own memory tools
     *  this is not scope-narrowed: from settings the owner manages every
     *  memory in the workspace. */
    deleteMemory: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => {
      const deleted = await deleteOwnedMemoryForUser(ctx.user.id, input.id);
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND", message: "That memory is not available in your Nova space." });
      return { success: true as const };
    }),
    /** Clears every memory Nova has stored for the workspace - the shared
     *  (default Nova) scope and each personal agent's private scope. Guarded
     *  by a typed confirm because it cannot be undone. */
    clearMemories: protectedProcedure.input(z.object({ confirm: z.string().trim().min(1, "Type CLEAR to confirm.") })).mutation(async ({ ctx, input }) => {
      if (input.confirm !== "CLEAR") throw new TRPCError({ code: "BAD_REQUEST", message: "Type CLEAR to confirm clearing all memory." });
      const deletedMemories = await clearMemoriesForUser(ctx.user.id);
      return { success: true as const, deletedMemories };
    }),
  }),
  composio: router({
    status: protectedProcedure.query(async ({ ctx }) => {
      const keyLength = ENV.composioApiKey?.length ?? 0;
      const entries = await Promise.all(COMPOSIO_TOOLKITS.map(async toolkit => {
        try {
          return [toolkit, await getComposioConnectionStatus(ctx.user.id, toolkit)] as const;
        } catch (error) {
          // Composio rejected the request (bad key, network, etc.) - surface that
          // instead of letting the client render "key missing" for a key that exists.
          return [toolkit, { configured: keyLength > 0, connected: false, needsReauth: false, status: "error", connectedAccountId: null, error: error instanceof Error ? error.message : "Composio request failed" }] as const;
        }
      }));
      return { keyLength, toolkits: Object.fromEntries(entries) };
    }),
    connect: protectedProcedure.input(z.object({ toolkit: z.enum(COMPOSIO_TOOLKITS) })).mutation(({ ctx, input }) => {
      const callbackUrl = ENV.publicBaseUrl ? `${ENV.publicBaseUrl.replace(/\/$/, "")}/app/settings?connected=${input.toolkit}` : undefined;
      return createComposioConnectionLink(ctx.user.id, input.toolkit, { callbackUrl }).catch(error => {
        if (error instanceof ComposioApiError) {
          const code = error.status === 503 ? "PRECONDITION_FAILED" : error.status === 404 ? "NOT_FOUND" : "INTERNAL_SERVER_ERROR";
          throw new TRPCError({ code, message: error.message });
        }
        throw error;
      });
    }),
    disconnect: protectedProcedure.input(z.object({ toolkit: z.enum(COMPOSIO_TOOLKITS) })).mutation(({ ctx, input }) =>
      deleteComposioConnection(ctx.user.id, input.toolkit).catch(error => {
        if (error instanceof ComposioApiError) {
          const code = error.status === 503 ? "PRECONDITION_FAILED" : error.status === 404 ? "NOT_FOUND" : "INTERNAL_SERVER_ERROR";
          throw new TRPCError({ code, message: error.message });
        }
        throw error;
      })
    ),
    tools: protectedProcedure.input(z.object({ toolkit: z.enum(COMPOSIO_TOOLKITS), search: z.string().trim().max(120).optional(), limit: z.number().int().min(1).max(50).optional() }).optional()).query(({ ctx, input }) => {
      const toolkit = isComposioToolkit(input?.toolkit) ? input.toolkit : "github";
      return listComposioTools(ctx.user.id, toolkit, { search: input?.search, limit: input?.limit }).catch(error => {
        if (error instanceof ComposioApiError) {
          const code = error.status === 503 || error.status === 428 ? "PRECONDITION_FAILED" : "INTERNAL_SERVER_ERROR";
          throw new TRPCError({ code, message: error.message });
        }
        throw error;
      })
    }),
  }),
  codex: router({
    status: protectedProcedure.query(({ ctx }) =>
      getOpenAICodexConnectionStatus(ctx.user.id).catch(error => {
        if (error instanceof OpenAICodexConnectorError) {
          const code = error.status === 503 ? "PRECONDITION_FAILED" : "INTERNAL_SERVER_ERROR";
          throw new TRPCError({ code, message: error.message });
        }
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova could not read your Codex connection." });
      })
    ),
    connect: protectedProcedure.mutation(({ ctx }) =>
      startOpenAICodexDeviceLogin(ctx.user.id).catch(error => {
        if (error instanceof OpenAICodexConnectorError) {
          const code = error.status === 503 ? "PRECONDITION_FAILED" : "INTERNAL_SERVER_ERROR";
          throw new TRPCError({ code, message: error.message });
        }
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova could not start Codex sign-in." });
      })
    ),
    disconnect: protectedProcedure.mutation(({ ctx }) =>
      disconnectOpenAICodex(ctx.user.id).catch(error => {
        if (error instanceof OpenAICodexConnectorError) {
          const code = error.status === 503 ? "PRECONDITION_FAILED" : "INTERNAL_SERVER_ERROR";
          throw new TRPCError({ code, message: error.message });
        }
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova could not disconnect Codex." });
      })
    ),
  }),
  telegram: router({
    status: protectedProcedure.query(({ ctx }) => getTelegramSettingsForUser(ctx.user.id)),
    configure: protectedProcedure.input(z.object({ chatId: z.string().trim().min(1).max(64).nullable().optional() })).mutation(async ({ ctx, input }) => { const token = ENV.defaultTelegramBotToken || process.env.TELEGRAM_BOT_TOKEN || ""; if (!token) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The workspace Telegram bot is not set up yet. Ask the workspace owner to finish setting it up." }); const bot = await validateTelegramBotToken(token); const creds = await getTelegramCredentialsForUser(ctx.user.id); const saved = await saveTelegramSettingsForUser(ctx.user.id, { botToken: token, chatId: input.chatId ?? creds?.chatId ?? null, botUsername: bot.username, botDisplayName: bot.displayName }); const webhookBaseUrl = ENV.publicBaseUrl || (ctx.req?.headers?.host ? `https://${ctx.req.headers.host}` : ""); if (webhookBaseUrl) { try { await configureTelegramWebhook(token, webhookBaseUrl); } catch {} } return saved; }),
    discoverChat: protectedProcedure.mutation(async ({ ctx }) => { const credentials = await getTelegramCredentialsForUser(ctx.user.id); if (!credentials) throw new TRPCError({ code: "NOT_FOUND", message: "Add and validate a Telegram bot token first." }); const webhookBaseUrl = ENV.publicBaseUrl || (ctx.req?.headers?.host ? `https://${ctx.req.headers.host}` : ""); const restoreWebhook = async () => { if (webhookBaseUrl) { try { await configureTelegramWebhook(credentials.token, webhookBaseUrl); } catch {} } }; let chatId: string; try { chatId = await discoverTelegramChat(credentials.token); } catch (error) { await restoreWebhook(); throw error; } const saved = await updateTelegramChatForUser(ctx.user.id, chatId); await restoreWebhook(); return saved; }),
    sendTest: protectedProcedure.input(z.object({ text: z.string().trim().min(1).max(4096).default("Nova is connected to your Telegram bot.") })).mutation(async ({ ctx, input }) => { const credentials = await getTelegramCredentialsForUser(ctx.user.id); if (!credentials?.chatId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Send /start to your bot in Telegram, then discover its chat before sending a message." }); const sent = await sendTelegramMessage(credentials.token, credentials.chatId, input.text); return { success: true as const, messageId: sent.message_id }; }),
    remove: protectedProcedure.mutation(async ({ ctx }) => { const deleted = await deleteTelegramSettingsForUser(ctx.user.id); return { success: deleted } as const; }),
  }),
  ai: router({ models: protectedProcedure.input(z.object({ forceRefresh: z.boolean().optional() }).optional()).query(async ({ input }) => { try { return await listGatewayModels(input?.forceRefresh); } catch (error) { if (error instanceof AiGatewayClientError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message }); throw error; } }), status: protectedProcedure.query(({ ctx }) => getAiGatewayStatus(ctx.user.id)), complete: protectedProcedure.input(gatewayCompletionInput).mutation(async ({ ctx, input }) => { try { return await completeWithAiGateway(ctx.user.id, input.prompt, input.modelId); } catch (error) { if (error instanceof AiGatewayClientError) { const code = error.kind === "configuration" || error.kind === "upgrade_required" ? "PRECONDITION_FAILED" : ["rate_limit", "allowance_reached", "usage_exhausted"].includes(error.kind) ? "TOO_MANY_REQUESTS" : error.kind === "client_error" ? "BAD_REQUEST" : "INTERNAL_SERVER_ERROR"; throw new TRPCError({ code, message: error.message }); } throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova's AI service is temporarily unavailable. Please retry shortly." }); } }) }),
  /**
   * Public Q&A for the landing page and API docs. No session is required:
   * `server/supportBot.ts` validates the conversation and owns the anonymous
   * rate limits before calling the built-in gateway.
   */
  support: router({
    ask: publicProcedure.input(supportChatInput).mutation(async ({ ctx, input }) => {
      try {
        const answer = await answerSupportQuestion(input.messages, supportClientKey(ctx.req));
        return { answer };
      } catch (error) {
        if (error instanceof SupportBotError) {
          const code = error.kind === "rate_limit" ? "TOO_MANY_REQUESTS" : error.kind === "invalid" ? "BAD_REQUEST" : "SERVICE_UNAVAILABLE";
          throw new TRPCError({ code, message: error.message });
        }
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "The assistant could not answer just now. Please try again shortly." });
      }
    }),
  }),
  deployments: router({
    /** Live website deployments: configuration, the current live site, and recent history. Publishing itself is AI-only - the deploy_website agent tool is the single path to a deploy, so there is no deploy mutation here. */
    status: protectedProcedure.query(({ ctx }) => getDeploymentStatusForUser(ctx.user.id)),
    /** Takes one hosted deployment offline by its ID (d-01, ...) - the Deployments page's own management action. */
    delete: protectedProcedure.input(z.object({ deployment: z.string().trim().min(1).max(64) })).mutation(async ({ ctx, input }) => {
      const result = await deleteWorkspaceSite(ctx.user.id, { deployment: input.deployment });
      if (!result.ok) throw new TRPCError({ code: "BAD_REQUEST", message: result.message });
      return { deleted: result.deleted, failed: result.failed };
    }),
  }),
  terminal: router({
    /** Direct shell access to the workspace's persistent agent VM. */
    status: protectedProcedure.query(({ ctx }) => getTerminalStatusForUser(ctx.user.id)),
    start: protectedProcedure.input(terminalSizeInput).mutation(async ({ ctx, input }) => { await assertTerminalAccess(ctx.user.id); try { return await startTerminalForUser(ctx.user.id, input); } catch (error) { throw terminalRouteError(error, "Nova could not open the terminal."); } }),
    read: protectedProcedure.input(z.object({ sinceSeq: z.number().int().min(0).default(0) })).query(async ({ ctx, input }) => { await assertTerminalAccess(ctx.user.id); return readTerminalForUser(ctx.user.id, input.sinceSeq); }),
    write: protectedProcedure.input(z.object({ data: z.string().min(1).max(8192) })).mutation(async ({ ctx, input }) => { await assertTerminalAccess(ctx.user.id); try { await writeTerminalForUser(ctx.user.id, input.data); return { written: true as const }; } catch (error) { throw terminalRouteError(error, "Nova could not send that input."); } }),
    resize: protectedProcedure.input(terminalSizeInput).mutation(async ({ ctx, input }) => { await assertTerminalAccess(ctx.user.id); try { return await resizeTerminalForUser(ctx.user.id, input); } catch { throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova could not resize the terminal." }); } }),
    stop: protectedProcedure.mutation(async ({ ctx }) => { try { return await stopTerminalForUser(ctx.user.id); } catch (error) { throw terminalRouteError(error, "Nova could not close the terminal."); } }),
  }),
  browser: router({
    recording: protectedProcedure
      .input(z.object({ id: z.string().uuid() }))
      .query(async ({ ctx, input }) => {
        const sandboxId = await getStoredWorkspaceBrowserSandboxId(ctx.user.id);
        const client = getE2BClient();
        if (!client || !sandboxId) return { status: "unavailable" as const };
        const recording = await readDesktopRecording({
          client,
          sandboxId,
          id: input.id,
        });
        return { status: recording.status };
      }),
    /** The workspace's live desktop frame, when its browser session is ready. */
    frame: protectedProcedure.query(async ({ ctx }) => {
      const sandboxId = await getStoredWorkspaceBrowserSandboxId(ctx.user.id);
      const client = getE2BClient();
      if (!client || !sandboxId) return { ready: false as const };
      const peek = await peekDesktopScreen({
        client,
        sandboxId,
      });
      return peek.ok
        ? { ready: true as const, frame: peek.dataUri }
        : { ready: false as const };
    }),
  }),
  agentVm: router({
    status: protectedProcedure.query(({ ctx }) => getAgentVmStatus(ctx.user.id)), list: protectedProcedure.query(({ ctx }) => listAgentVmRuns(ctx.user.id)),
    start: protectedProcedure.input(agentVmRunInput).mutation(async ({ ctx, input }) => { try { return await startAgentVmRun(ctx.user.id, input, { pauseWhenDone: true }); } catch (error) { if (error instanceof DisposableAccountError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message }); /* Only curated, user-facing messages reach the client; unexpected errors (sandbox/provider internals) are logged and replaced with a fixed generic message. */ const detail = error instanceof Error ? error.message : ""; const code = /active agent VM run/i.test(detail) ? "PRECONDITION_FAILED" : /blocked|limits/i.test(detail) ? "BAD_REQUEST" : "INTERNAL_SERVER_ERROR"; if (code === "INTERNAL_SERVER_ERROR") console.warn("[AgentVM] start failed:", detail); throw new TRPCError({ code, message: code === "INTERNAL_SERVER_ERROR" ? "Nova could not start that agent VM run." : detail }); } }),
    cancel: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => { const run = await cancelAgentVmRun(ctx.user.id, input.id); if (!run) throwIfNotFound(run, "active agent VM run"); return run; }),
  }),
  automations: router({
    list: protectedProcedure.query(({ ctx }) => listAutomationsForUser(ctx.user.id)), runs: protectedProcedure.input(z.object({ automationId: z.number().int().positive() })).query(({ ctx, input }) => listAutomationRunsForUser(ctx.user.id, input.automationId)),
    update: protectedProcedure.input(z.object({ id: z.number().int().positive(), enabled: z.boolean() })).mutation(async ({ ctx, input }) => { const existing = await getAutomationRecordForUser(ctx.user.id, input.id); if (!existing) throwIfNotFound(existing, "automation"); const automation = await updateAutomationForUser(ctx.user.id, input.id, { enabled: input.enabled }); if (!automation) throwIfNotFound(automation, "automation"); return automation; }),
    runDue: protectedProcedure.mutation(async ({ ctx }) => { try { return await runDueAutomationsForUser(ctx.user.id); } catch (error) { /* Only the automation module's own "Nova ..." messages are user-facing; anything else (query errors, provider internals) is logged and kept out of the response. */ const detail = error instanceof Error ? error.message : ""; if (detail && !detail.startsWith("Nova ")) console.warn("[Automations] runDue failed:", detail); throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: detail.startsWith("Nova ") ? detail : "Nova could not run the saved automation." }); } }),
  }),
  folders: router({ create: protectedProcedure.input(folderInput).mutation(async ({ ctx, input }) => { const folder = await createWorkspaceFolderForUser(ctx.user.id, input); if (!folder) throwIfNotFound(folder, "parent folder"); return folder; }), update: protectedProcedure.input(folderUpdateInput).mutation(async ({ ctx, input }) => { const folder = await updateWorkspaceFolderForUser(ctx.user.id, input.id, input); if (!folder) throwIfNotFound(folder, "folder"); return folder; }), delete: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => { const deleted = await deleteWorkspaceFolderForUser(ctx.user.id, input.id); if (!deleted) throwIfNotFound(deleted, "folder"); return { success: true } as const; }) }),
  files: router({
    create: protectedProcedure.input(fileInput).mutation(async ({ ctx, input }) => { const file = await createWorkspaceFileForUser(ctx.user.id, input); if (!file) throwIfNotFound(file, "folder"); return file; }),
    get: protectedProcedure.input(idInput).query(async ({ ctx, input }) => { const file = await getWorkspaceFileForUser(ctx.user.id, input.id); if (!file) throwIfNotFound(file, "file"); return file; }),
    update: protectedProcedure.input(fileUpdateInput).mutation(async ({ ctx, input }) => { const file = await updateWorkspaceFileForUser(ctx.user.id, input.id, input); if (!file) throwIfNotFound(file, "file or destination folder"); return file; }),
    delete: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => { const deleted = await deleteWorkspaceFileForUser(ctx.user.id, input.id); if (!deleted) throwIfNotFound(deleted, "file"); return { success: true } as const; }),
    /** Full-text search across the workspace's files: name, body and MIME type.
     *  `regex` treats the query as a regular expression. */
    search: protectedProcedure
      .input(z.object({
        query: z.string().trim().min(1, "Enter something to search for.").max(FILE_SEARCH_MAX_QUERY_LENGTH, `Search queries are at most ${FILE_SEARCH_MAX_QUERY_LENGTH} characters.`),
        regex: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }))
      .query(async ({ ctx, input }) => {
        const result = await searchWorkspaceFilesForUser(ctx.user.id, input);
        if ("error" in result) throw new TRPCError({ code: "BAD_REQUEST", message: result.error });
        return result.matches;
      }),
  }),
  /** The workspace's skills: reusable procedures in the Agent Skills format, listed on the Skills page and read by the agent through read_skill. */
  skills: router({
    list: protectedProcedure.query(({ ctx }) => listSkillsForUser(ctx.user.id)),
    create: protectedProcedure.input(skillInput).mutation(async ({ ctx, input }) => { try { return await createSkillForUser(ctx.user.id, input); } catch (error) { throw skillRouteError(error, "Nova could not save that skill."); } }),
    update: protectedProcedure.input(skillUpdateInput).mutation(async ({ ctx, input }) => { try { const skill = await updateSkillForUser(ctx.user.id, input.id, input); throwIfNotFound(skill, "skill"); return skill; } catch (error) { if (error instanceof TRPCError) throw error; throw skillRouteError(error, "Nova could not update that skill."); } }),
    delete: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => { try { const deleted = await deleteSkillForUser(ctx.user.id, input.id); throwIfNotFound(deleted, "skill"); return { success: true as const }; } catch (error) { if (error instanceof TRPCError) throw error; throw skillRouteError(error, "Nova could not delete that skill."); } }),
  }),
  chats: router({
    create: protectedProcedure.input(z.object({
      /** Omitted = a placeholder title that the server auto-generates after the first reply. */
      title: z.string().trim().min(1).max(160).optional(),
      /** The model the conversation starts on; omitted = the free model. */
      model: z.string().trim().min(1).max(64).optional(),
      /** The deep-thinking effort the conversation starts on; omitted = auto. */
      effort: z.string().trim().min(1).max(16).optional(),
    })).mutation(async ({ ctx, input }) => {
      const { model, effort } = await resolveChatModelAndEffort(ctx.user.id, input.model, input.effort);
      const chat = await createChatForUser(ctx.user.id, input.title ?? "New conversation", model, effort);
      if (!chat) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova could not create that conversation." });
      return chat;
    }),
    messages: protectedProcedure.input(z.object({ chatId: z.string().trim().min(1).max(24), afterId: z.number().int().positive().optional() })).query(async ({ ctx, input }) => { const messages = await listChatMessagesForUser(ctx.user.id, input.chatId, input.afterId); if (!messages) throwIfNotFound(messages, "conversation"); return messages; }),
    /** Reverts a conversation to an earlier message for the regenerate flow: deletes that message and everything after it. */
    revert: protectedProcedure.input(z.object({ chatId: z.string().trim().min(1).max(24), messageId: z.number().int().positive() })).mutation(async ({ ctx, input }) => { const result = await revertChatToMessageForUser(ctx.user.id, input.chatId, input.messageId); if (!result) throwIfNotFound(result, "conversation message"); return { success: true as const, deleted: result.deletedCount }; }),    /**
     * The chat's model catalogue plus the caller's current selection and
     * plan. Free accounts see every model (the selector locks the premium
     * entries); the response is also how the composer learns that upgrading
     * unlocks them.
     */
    models: protectedProcedure.input(z.object({ chatId: z.string().trim().min(1).max(24) })).query(async ({ ctx, input }) => {
      const chat = await getChatForUser(ctx.user.id, input.chatId);
      if (!chat) throwIfNotFound(chat, "conversation");
      // The effective plan, not the raw subscription: a console operator
      // reads "paid" through the Admin tier, so the composer's lock always
      // matches what the server will allow. A Plus account reads "plus" and
      // unlocks only the Plus models.
      const modelAccess = await getModelAccessForUser(ctx.user.id);
      return {
        // Public projection only: gateway upstream ids (e.g. the model
        // behind Nova Plus) are server-internal and never leave the server.
        models: toPublicChatModels(getChatModels()),
        current: getChatModelById(chat.model)?.id ?? FREE_CHAT_MODEL_ID,
        effort: chat.effort ?? "auto",
        plan: modelAccess === "pro" ? ("paid" as const) : modelAccess,
      };
    }),
    /**
     * Sets the chat's model. Premium ids are gated on Pro access here as
     * well as in the composer (a paid plan or a console-operator role), so
     * the rule holds for every client.
     */
    setModel: protectedProcedure.input(z.object({ chatId: z.string().trim().min(1).max(24), model: z.string().trim().min(1).max(64).nullable() })).mutation(async ({ ctx, input }) => {
      const chat = await getChatForUser(ctx.user.id, input.chatId);
      if (!chat) throwIfNotFound(chat, "conversation");
      const modelId = input.model ?? FREE_CHAT_MODEL_ID;
      const catalogueEntry = getChatModelById(modelId);
      if (!catalogueEntry) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "That model is not available." });
      }
      if (!modelIsUnlocked(catalogueEntry.tier, await getModelAccessForUser(ctx.user.id))) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: modelUpgradeMessage(catalogueEntry.tier),
        });
      }
      const stored = catalogueEntry.id === FREE_CHAT_MODEL_ID ? null : catalogueEntry.id;
      const updated = await setChatModelForUser(ctx.user.id, input.chatId, stored);
      if (!updated) throwIfNotFound(updated, "conversation");
      return { success: true as const, model: getChatModelById(updated.model)?.id ?? FREE_CHAT_MODEL_ID };
    }),
    runStatus: protectedProcedure.input(z.object({ chatId: z.string().trim().min(1).max(24) })).query(async ({ ctx, input }) => {
      const chat = await getChatForUser(ctx.user.id, input.chatId);
      if (!chat) throwIfNotFound(chat, "conversation");
      // The chat is already resolved (and ownership proven) above, so the run is
      // looked up by that id instead of repeating the ownership lookup.
      const run = await getActiveAgentRunInChat(chat.id);
      if (!run) return { active: false as const };
      // A run row alone does not prove Nova is working: when the platform
      // kills a serverless invocation the row is left
      // running/awaiting_continue with no live worker, and
      // agent_runs.updatedAt stops moving (it bumps only on state
      // transitions). Gate on the process heartbeat, not on updatedAt -
      // otherwise an orphaned row pins the composer to "Stop" and every
      // new message is swallowed until the row reaps itself.
      const live = await hasLiveRunningProcessForChat(
        chat.id,
        0,
        new Date(Date.now() - PROCESS_STALE_AFTER_MS),
      );
      return live ? { active: true as const, ...run } : { active: false as const };
    }),
    /** Stops the chat's in-flight agent run and its queued/running VM workflows. */
    stop: protectedProcedure.input(z.object({ chatId: z.string().trim().min(1).max(24) })).mutation(async ({ ctx, input }) => {
      const chat = await getChatForUser(ctx.user.id, input.chatId);
      if (!chat) throwIfNotFound(chat, "conversation");
      const cancelledVmRuns = await cancelActiveAgentVmRunsForUser(ctx.user.id, input.chatId);
      const cancelledQueueItems = await cancelWaitingInferenceQueueItemsForUser(ctx.user.id, input.chatId);
      await requestAgentStopForUser(ctx.user.id, input.chatId);
      return { stopped: true as const, cancelledVmRuns, cancelledQueueItems };
    }),
    send: protectedProcedure.input(z.object({ chatId: z.string().trim().min(1).max(24).nullable().optional(), content: z.string().min(1).max(12000).refine(value => value.trim().length > 0), timezone: z.string().max(100).optional(), locationLabel: z.string().trim().min(1).max(120).optional() })).mutation(async ({ ctx, input }) => { const chat = input.chatId ? undefined : await createChatForUser(ctx.user.id, "New conversation"); const chatId = input.chatId ?? chat?.id; if (!chatId) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova could not start that conversation." }); const activation = await activatePriorityWindowForUser(ctx.user.id).catch(() => ({ priority: false, justActivated: false, expiresAt: null as Date | null })); const priorityNotice = activation.justActivated ? priorityActiveMessage() : undefined; if (shouldQueue()) { const item = await enqueueInferenceQueueItem({ ownerId: ctx.user.id, channel: "web", chatId, content: input.content.trim(), payload: { scheduleUserMessage: input.content, ...(input.timezone ? { scheduleTimezone: input.timezone } : {}), ...(input.locationLabel ? { locationLabel: input.locationLabel } : {}) } }); const queuePosition = await getInferenceQueuePosition(item.id); kickPeakQueue(); return { chatId, queued: true as const, queueId: item.id, queuePosition, message: queuePositionMessage(queuePosition), ...(priorityNotice ? { priorityNotice } : {}) }; } const result = await executeWebAgentRun({ ownerId: ctx.user.id, chatId, content: input.content, persistedUserMessage: input.content.trim(), scheduleUserMessage: input.content, scheduleTimezone: input.timezone, locationLabel: input.locationLabel, requestStartedAtMs: Date.now() }); void autoTitleChatForUser(ctx.user.id, chatId).catch(() => {});      return { chatId, ...(priorityNotice ? { priorityNotice } : {}), ...(await result) }; }),
  }),
  agents: router({
    /** The workspace's personal agents with their Nova-native identity and wallets. */
    list: protectedProcedure.query(({ ctx }) => listAgentsForUser(ctx.user.id)),
    create: protectedProcedure.input(agentCreateInput).mutation(async ({ ctx, input }) => {
      // Creating a personal agent is a Nova Pro feature; the client locks
      // the builder, but the rule holds for every client here too. Pro
      // access means a paid plan or a console-operator role.
      if (!(await hasProAccessForUser(ctx.user.id))) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Personal agents are part of Nova Pro. Upgrade to create one." });
      }
      try {
        const agent = await createAgentForUser(ctx.user.id, input);
        if (!agent) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova could not create that agent." });
        return agent;
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        return agentRouteError(error, "Nova could not create that agent.");
      }
    }),
    update: protectedProcedure.input(agentUpdateInput).mutation(async ({ ctx, input }) => {
      try {
        const { id, ...patch } = input;
        const agent = await updateAgentForUser(ctx.user.id, id, patch);
        if (!agent) throw new TRPCError({ code: "NOT_FOUND", message: "That agent does not exist in your Nova space." });
        return agent;
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        return agentRouteError(error, "Nova could not update that agent.");
      }
    }),
    delete: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => {
      const deleted = await deleteAgentForUser(ctx.user.id, input.id);
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND", message: "That agent does not exist in your Nova space." });
      return { success: true } as const;
    }),
    /** Opens (or reuses) the 1:1 conversation for one agent. */
    startChat: protectedProcedure.input(z.object({ agentId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const chat = await startAgentChatForUser(ctx.user.id, input.agentId);
      if (!chat) throw new TRPCError({ code: "NOT_FOUND", message: "That agent does not exist in your Nova space." });
      return chat;
    }),
    /** Agent-owned conversations: 1:1 chats and team chats with their rosters. */
    chats: protectedProcedure.query(({ ctx }) => listAgentChatsForUser(ctx.user.id)),
    createTeam: protectedProcedure.input(teamCreateInput).mutation(async ({ ctx, input }) => {
      // Team creation is a Nova Pro feature; the client locks the builder,
      // but the rule holds for every client here too. Pro access means a
      // paid plan or a console-operator role.
      if (!(await hasProAccessForUser(ctx.user.id))) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Agent teams are part of Nova Pro. Upgrade to create one." });
      }
      const result = await createTeamChatForUser(ctx.user.id, input);
      if (!result.ok) throw new TRPCError({ code: "BAD_REQUEST", message: result.error });
      return result;
    }),
    /** Approvals waiting on the user, plus the most recently decided ones. */
    approvals: protectedProcedure.query(({ ctx }) => listApprovalsForUser(ctx.user.id)),
    approve: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => {
      const result = await decideApprovalForUser(ctx.user.id, input.id, "approve");
      if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "That request is no longer waiting for a decision." });
      return result;
    }),
    deny: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => {
      const result = await decideApprovalForUser(ctx.user.id, input.id, "deny");
      if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "That request is no longer waiting for a decision." });
      return result;
    }),
    /** Nova-internal mail between agents (and to the workspace owner). */
    inbox: protectedProcedure.query(({ ctx }) => listAgentEmailsForUser(ctx.user.id)),
  }),
  models: router({ createCustom: protectedProcedure.input(customModelInput).mutation(({ ctx, input }) => createCustomModelForUser(ctx.user.id, input)), deleteCustom: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => { const deleted = await deleteCustomModelForUser(ctx.user.id, input.id); if (!deleted) throwIfNotFound(deleted, "custom model"); return { success: true } as const; }), /** Tests a candidate BYOK endpoint (base URL + key + model ID) without saving it. */ testCustom: protectedProcedure.input(testModelEndpointInput).mutation(async ({ input }) => { try { return await testCustomModelEndpoint(input); } catch (error) { if (error instanceof AiGatewayClientError) { const code = error.kind === "configuration" ? "PRECONDITION_FAILED" : error.kind === "rate_limit" ? "TOO_MANY_REQUESTS" : error.kind === "client_error" ? "BAD_REQUEST" : "INTERNAL_SERVER_ERROR"; throw new TRPCError({ code, message: error.message }); } throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "The provider endpoint could not be reached." }); } }) }),
  projects: router({ list: protectedProcedure.query(({ ctx }) => listProjectsForUser(ctx.user.id)), get: protectedProcedure.input(idInput).query(async ({ ctx, input }) => { const project = await getProjectForUser(ctx.user.id, input.id); if (!project) throwIfNotFound(project, "project"); return project; }), create: protectedProcedure.input(projectInput).mutation(async ({ ctx, input }) => { const project = await createProjectForUser(ctx.user.id, input); if (!project) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nova could not create that project." }); return project; }), update: protectedProcedure.input(projectUpdateInput).mutation(async ({ ctx, input }) => { const project = await updateProjectForUser(ctx.user.id, input.id, input); if (!project) throwIfNotFound(project, "project"); return project; }), delete: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => { const deleted = await deleteProjectForUser(ctx.user.id, input.id); if (!deleted) throwIfNotFound(deleted, "project"); return { success: true } as const; }) }),
  tasks: router({ list: protectedProcedure.query(({ ctx }) => listTasksForUser(ctx.user.id)), create: protectedProcedure.input(z.object({ projectId: z.number().int().positive(), title: z.string().trim().min(1, "A task needs a title.").max(240), notes: z.string().trim().max(4000).nullable().optional(), dueAt: z.date().nullable().optional() })).mutation(async ({ ctx, input }) => { const task = await createTaskForUser(ctx.user.id, input); if (!task) throwIfNotFound(task, "project"); return task; }), updateStatus: protectedProcedure.input(z.object({ id: z.number().int().positive(), status: taskStatus })).mutation(async ({ ctx, input }) => { const task = await updateTaskStatusForUser(ctx.user.id, input.id, input.status); if (!task) throwIfNotFound(task, "task"); return task; }), delete: protectedProcedure.input(idInput).mutation(async ({ ctx, input }) => { const deleted = await deleteTaskForUser(ctx.user.id, input.id); if (!deleted) throwIfNotFound(deleted, "task"); return { success: true } as const; }) }),
});
export type AppRouter = typeof appRouter;
