-- Speed up chat-scoped transcript reads while preserving chronological order.
CREATE INDEX IF NOT EXISTS "chat_messages_chat_created_at_idx"
  ON "chat_messages" ("chatId", "createdAt");
