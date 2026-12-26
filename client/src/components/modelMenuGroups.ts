import type { PublicChatModel, ChatModelTier } from "@shared/publicModels";

const MODEL_TIER_SECTIONS: { tier: ChatModelTier; label: string }[] = [
  { tier: "free", label: "Free models" },
  { tier: "plus", label: "Plus models" },
  { tier: "pro", label: "Pro models" },
];

export function groupModelsByTier(models: PublicChatModel[]) {
  return MODEL_TIER_SECTIONS.map(section => ({
    ...section,
    models: models.filter(model => model.tier === section.tier),
  })).filter(section => section.models.length > 0);
}
