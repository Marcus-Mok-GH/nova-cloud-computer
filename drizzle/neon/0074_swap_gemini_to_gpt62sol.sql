-- Replace the retired Gemini 3.8 Flash chat slot with Coarena's GPT-6.2 Sol.
UPDATE "chats" SET "model" = 'gpt-6-2-sol' WHERE "model" = 'gemini-3-8-flash';
