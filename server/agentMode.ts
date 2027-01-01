import { AGENT_MODE_MESSAGE_PREFIX } from "@shared/const";
import {
  appendChatMessageForUser,
} from "./db";
import { planFileName } from "./ultraplan";
import type { WorkspaceAgentOptions } from "./workspace/workspaceAgentTypes";
import { latestAgentModeMarker } from "@shared/agentMode";
import type { AgentMode } from "@shared/agentMode";

export { AGENT_MODE_MESSAGE_PREFIX };
export type { AgentMode } from "@shared/agentMode";
export { latestAgentModeMarker as readAgentModeMarker } from "@shared/agentMode";

/**
 * The workflow modes a conversation moves through: chat is the default for a
 * new conversation and can only research; from there the model itself picks
 * the route when the user asks it to do something - start_planning enters plan
 * mode (the planning-only /ultraplan machinery) for anything sizeable, while
 * start_build enters build, the ordinary full-toolkit mode, directly for small
 * and unambiguous work. Acting is deliberately gated so a request is either
 * laid out for approval or plainly small enough to just do. The type and the
 * persisted-marker parsing are shared with the client in `@shared/agentMode`.
 */


/**
 * Internal bookkeeping rows recording a conversation's current mode (marker
 * constant shared with the client via `@shared/const`). They are persisted as
 * chat messages (like the specialist-acceptance markers), are filtered out of
 * the model's history and the client UI, and never shown to anyone.
 */

/**
 * The tool a chat-mode turn calls to hand an action request over to planning.
 * It is the only non-research tool chat mode is offered: calling it records
 * the task, flips the conversation into planning mode for the rest of the run,
 * and lets the planning turn draft the plan the user then approves.
 */
export const START_PLANNING_TOOL = "start_planning";

/**
 * The tool a chat-mode turn calls to skip planning and build right away. The
 * model uses it when the first request is small and unambiguous - one file,
 * one command, a rename - so trivial work does not wait for plan approval.
 * Calling it flips the rest of this run into build mode with the full toolkit;
 * the conversation keeps the build marker like any approved plan.
 */
export const START_BUILD_TOOL = "start_build";

/**
 * The tools a chat-mode turn may use: read-only research (including the desktop
 * browser), the two transition tools (plan-first or build-now), and two narrow,
 * separately gated actions.
 * Every other tool that changes anything - files and
 * folders, the editor, run_bash / run_vm_task, deploys, Telegram sends, project
 * scaffolding, memory writes, connectors, the wallet and agent email - is
 * withheld by name. New tools are excluded by default, exactly like the
 * ultraplan and inbound-email allowlists.
 *
 * generate_image and the automation tools (schedule_automation,
 * list_automations, edit_automation, delete_automation) are deliberate
 * narrow exceptions: asking for an image, or for a clear automation change
 * - create, list, edit, delete - is the whole request, and making the user
 * go through plan approval or another confirmation would be pure friction.
 * Each tool is bounded by its own safety checks (the verbatim latest
 * message, the approval gate, and id lookups scoped to this workspace).
 */
const CHAT_MODE_TOOL_ALLOWLIST = new Set([
  "end_turn",
  // Suggesting next actions changes nothing - it only records chips for the
  // web client to show under the reply.
  "follow_up",
  "list_workspace",
  "read_file",
  "search_memories",
  "read_memory",
  // A skill's instructions are read-only research: reading one changes
  // nothing, and chat mode should be able to answer "how do we do X?" from
  // the procedure the workspace saved for it.
  "read_skill",
  "solve_equation",
  "research_web",
  // The desktop browser is read-only research for looking at live pages.
  "browse",
  "thinker",
  "request_connector_connection",
  START_PLANNING_TOOL,
  START_BUILD_TOOL,
  "generate_image",
  "schedule_automation",
  // Listing automations changes nothing, and editing/deleting one the user
  // named is the whole ask - the same exception as creating one above.
  "list_automations",
  "edit_automation",
  "delete_automation",
  // A first-turn deck request is the whole ask, like image generation.
  "generate_presentation",
  "edit_presentation",
  "export_presentation",
]);

/** True when a tool may run inside a chat-mode turn. */
export function chatModeAllowsTool(name: string): boolean {
  return CHAT_MODE_TOOL_ALLOWLIST.has(name);
}

/**
 * Resolves the default workflow mode for a run. A "plan" marker deliberately
 * does not grant build access: only a separately validated, revision-bound
 * approval may transition the conversation to build.
 * With no marker, a chat that already has an assistant turn is an existing
 * conversation and keeps the full toolkit (build); a chat with no assistant
 * turn yet is new, so it starts in chat mode.
 */
export function resolveAgentMode(
  messages: Array<{ role: string; content: string }>
): { mode: "chat" | "build"; isNewChat: boolean; fromPlan: boolean } {
  const marker = latestAgentModeMarker(messages);
  if (marker === "plan")
    return { mode: "chat", isNewChat: false, fromPlan: false };
  if (marker === "chat" || marker === "build")
    return { mode: marker, isNewChat: false, fromPlan: false };
  const hasAssistant = messages.some(message => message.role === "assistant");
  return { mode: hasAssistant ? "build" : "chat", isNewChat: !hasAssistant, fromPlan: false };
}

/** Appends a mode marker row so the mode survives across turns. */
export async function recordAgentMode(
  ownerId: number,
  chatId: string,
  mode: AgentMode
): Promise<void> {
  await appendChatMessageForUser(ownerId, {
    chatId,
    role: "assistant",
    content: `${AGENT_MODE_MESSAGE_PREFIX}${mode}`,
  });
}

/**
 * The chat-mode block appended to the system prompt. It deliberately overrides
 * the prompt's "never reply with only a plan" and "bias to action" rules for
 * this mode: chat mode answers and researches, and the model chooses between
 * the two transition tools when the user asks it to do something - planning
 * first for anything sizeable or hard to reverse, building right away for a
 * small and unambiguous request.
 */
export function buildChatModePromptBlock(): string {
  return (
    `\n\n[CHAT MODE] This conversation is in CHAT mode: answer questions, explain, research, and discuss - but do NOT perform any action on the user's workspace. File and folder tools, the editor, run_bash / run_vm_task, deploys, sends, project scaffolding, memory writes, and connector actions are NOT available in this mode, so never attempt a change and never claim one was made. The one connector exception is request_connector_connection: it only shows the user a connect panel in the chat and changes nothing, so call it when a connector you need is not connected or its authorization has expired. ` +
    `The browse tool is available for looking at live web pages. ` +
    `The narrow exceptions are generate_image and the automation tools: when the user asks for a picture, call generate_image directly; when they ask for a recurring automation, call schedule_automation directly with their exact complete message - it asks a clarification question instead of guessing, and creates a clear safe schedule immediately without another confirmation. When they ask about their automations, call list_automations; when they ask to change one, call list_automations if you do not know its id, then edit_automation with that id and their exact complete message; when they clearly ask to delete one, call delete_automation with its id from list_automations (ask first when it is ambiguous which one). Do not use these tools for destructive, irreversible, security-sensitive, secret-dependent, or unavailable-integration work beyond the deletion itself; the tools reject such plans. ` +
    `When the user asks you to DO anything else, decide which route fits and do not attempt the action yourself:` +
    `- Small, unambiguous, low risk (one file, one command, a rename, a quick fix): call ${START_BUILD_TOOL} with the concrete task. That switches this conversation into build mode, and you carry the work out immediately with the full toolkit.` +
    `- Bigger, multi-step, hard to reverse, or touching deploys, messages, money or outside accounts: call ${START_PLANNING_TOOL} with the concrete task. That switches this conversation into planning mode, where the task is researched and a plan is drafted for the user's approval before anything changes. ` +
    `Never refuse a request, and never attempt either kind of action while still in chat mode. ` +
    `Answer a pure question, greeting, explanation, or research request directly with end_turn as usual.`
  );
}

/**
 * The turn instruction that enters build mode after the user approves the
 * exact plan revision the server validated.
 * It is added to the model's user turn only (the visible bubble keeps the
 * user's clean reply).
 */
export function buildBuildModeInstruction(
  chatId: string | number | undefined,
  channel: WorkspaceAgentOptions["channel"] = "web"
): string {
  const planFile = planFileName(chatId);
  const formatting =
    channel === "telegram"
      ? "This request arrived over Telegram, so keep your final reply as plain text."
      : "This request arrived in the Nova web app.";
  return `[BUILD mode]\nThe server validated the user's explicit approval of the current ${planFile} revision. Implement that approved plan now, end-to-end, using the full toolkit, and verify the work before you finish. Read ${planFile} from the workspace root first with read_file and follow the approved contents exactly. If the user asked for changes instead of approving, do not act; return to planning and wait for a fresh explicit approval. ${formatting}`;
}
