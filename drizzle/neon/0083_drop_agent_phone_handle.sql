-- Agents no longer carry a fictional phone handle. The +1-555-01XX value was
-- never routable telephony - agents are reached by email (AgentMail / the
-- Nova-internal alias) - so the column, the prompt line, and the UI chip are
-- being removed together.
ALTER TABLE "agent_profiles" DROP COLUMN IF EXISTS "phoneHandle";
