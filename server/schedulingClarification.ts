import { SCHEDULE_CLARIFICATION_MESSAGE_PREFIX } from "@shared/const";
import { appendChatMessageForUser } from "./db/chats";

export type ScheduleClarificationState = {
  /** The exact first message that initiated this scheduling request. */
  request: string;
  /** Each answer is preserved verbatim and appended in order for replanning. */
  clarifications: string[];
  /** The last question Nova asked, used to scope this state to its next reply. */
  question: string;
};

type ChatMessageLike = { role: string; content: string };

function parseState(content: string): ScheduleClarificationState | null {
  if (!content.startsWith(SCHEDULE_CLARIFICATION_MESSAGE_PREFIX)) return null;
  try {
    const value = JSON.parse(
      content.slice(SCHEDULE_CLARIFICATION_MESSAGE_PREFIX.length)
    ) as Partial<ScheduleClarificationState>;
    if (
      typeof value.request !== "string" ||
      !value.request ||
      !Array.isArray(value.clarifications) ||
      !value.clarifications.every(item => typeof item === "string") ||
      typeof value.question !== "string" ||
      !value.question
    ) {
      return null;
    }
    return {
      request: value.request,
      clarifications: value.clarifications,
      question: value.question,
    };
  } catch {
    return null;
  }
}

/**
 * Return clarification state only for the very next user message after its
 * marker. A later turn makes the marker stale, preventing a new request from
 * accidentally inheriting an old automation request.
 */
export function applicableScheduleClarification(
  messages: readonly ChatMessageLike[],
  currentUserMessage: string
): ScheduleClarificationState | undefined {
  const currentIndex = messages.findLastIndex(message => message.role === "user");
  const current = currentIndex >= 0 ? messages[currentIndex] : undefined;
  // The web routes persist content.trim() but retain the raw message in
  // scheduleUserMessage for the tool's exact-argument guard.
  if (
    !current ||
    current.role !== "user" ||
    current.content !== currentUserMessage.trim()
  ) {
    return undefined;
  }

  let markerIndex = -1;
  let state: ScheduleClarificationState | null = null;
  for (let index = currentIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const content = message.content;
    if (
      message.role === "assistant" &&
      content.startsWith(SCHEDULE_CLARIFICATION_MESSAGE_PREFIX)
    ) {
      markerIndex = index;
      state = parseState(content);
      break;
    }
  }
  if (markerIndex < 0 || !state) return undefined;

  const userTurnsAfterMarker = messages
    .slice(markerIndex + 1, currentIndex + 1)
    .filter(message => message.role === "user").length;
  return userTurnsAfterMarker === 1 ? state : undefined;
}

/** Persist a hidden state marker to associate the next user reply with a question. */
export async function recordScheduleClarification(
  ownerId: number,
  chatId: string,
  state: ScheduleClarificationState
): Promise<void> {
  await appendChatMessageForUser(ownerId, {
    chatId,
    role: "assistant",
    content: `${SCHEDULE_CLARIFICATION_MESSAGE_PREFIX}${JSON.stringify(state)}`,
  });
}
