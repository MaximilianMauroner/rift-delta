export interface InventoryPatchRules {
  freeItemIds?: readonly number[];
  supportQuest?: {
    activeItemId: number;
    completedItemId: number;
    completionTags: readonly string[];
    completedPurchaseCosts: Readonly<Record<number, number>>;
  };
  bootSlotRewardItemId?: number;
}

/** Patch 26.18 Timeline-V5 grants and quest effects absent from Data Dragon recipes. */
export const DEFAULT_INVENTORY_PATCH_RULES: InventoryPatchRules = {
  // Recall, Enhanced Recall, Biscuits, Runic Compass and Bounty of Worlds can arrive without purchase events.
  freeItemIds: [2001, 2002, 2010, 3866, 3867],
  supportQuest: {
    activeItemId: 1203,
    completedItemId: 1208,
    completionTags: ["GoldPer", "Vision"],
    completedPurchaseCosts: { 2055: 40 },
  },
  bootSlotRewardItemId: 1207,
};
