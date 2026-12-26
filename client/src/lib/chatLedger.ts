import type { PersistedChatMessage } from "./chatMessages";

/**
 * The transcript the reader has on screen plus the cursor the next poll uses.
 * `cursor` is the newest row id already held, so the server can return only
 * what changed; it belongs to `chatId` and is dropped when the reader opens a
 * different conversation.
 */
export type ChatLedgerState = {
  chatId: string;
  rows: PersistedChatMessage[];
  cursor: number | undefined;
};

export const EMPTY_CHAT_LEDGER: ChatLedgerState = {
  chatId: "",
  rows: [],
  cursor: undefined,
};

/**
 * The previous query slice to keep on screen while the messages query key
 * changes because the cursor advanced (the usual case while an agent run is
 * writing rows). Keeping it is what stops every incremental poll from
 * looking like a fresh load. The slice is only kept for the conversation the
 * ledger already belongs to and only while that ledger actually holds rows:
 * opening a different chat must never flash the previous chat's rows, and an
 * intentionally emptied ledger (a revert refetching the full history) must
 * not resurrect the slice that was just deleted. In those cases the
 * placeholder is dropped and the real initial-loading state shows until
 * fresh rows arrive.
 */
export function keepChatLedgerSlice<T>(
  previousData: T | undefined,
  ledger: ChatLedgerState,
  chatId: string | undefined
): T | undefined {
  return chatId && ledger.chatId === chatId && ledger.rows.length > 0
    ? previousData
    : undefined;
}

/**
 * Whether the transcript should present as loading. A fetch only counts as
 * the initial load when there is nothing to show yet: once the ledger holds
 * rows for this chat (or the query has returned any payload, even an empty
 * settled one), later polls and cursor changes are background refreshes and
 * the existing transcript stays on screen.
 */
export function isInitialChatLoading(args: {
  isLoading: boolean;
  hasLedgerRows: boolean;
  hasQueryData: boolean;
}): boolean {
  return args.isLoading && !args.hasLedgerRows && !args.hasQueryData;
}

/**
 * Folds one ledger response into the accumulated transcript.
 *
 * The first payload for a conversation carries no cursor and IS the history,
 * so it replaces whatever the previously opened chat left behind - including
 * rows the caller still holds. Later payloads are slices after the cursor, so
 * they append. Merging by id rather than trusting arrival order keeps the
 * transcript ordered even when a poll lands mid-write or two polls overlap,
 * and makes a repeated payload a no-op.
 */
export function mergeChatLedger(
  current: ChatLedgerState,
  incoming: PersistedChatMessage[],
  chatId: string
): ChatLedgerState {
  if (!incoming.length && current.chatId === chatId) return current;
  if (current.chatId !== chatId) {
    const rows = [...incoming].sort((a, b) => a.id - b.id);
    return {
      chatId,
      rows,
      cursor: rows.length ? rows[rows.length - 1].id : undefined,
    };
  }
  const known = new Set(current.rows.map(message => message.id));
  const fresh = incoming.filter(message => !known.has(message.id));
  if (fresh.length === 0) return current;
  const merged = [...current.rows, ...fresh].sort((a, b) => a.id - b.id);
  return {
    ...current,
    rows: merged,
    cursor: merged.length ? merged[merged.length - 1].id : undefined,
  };
}
