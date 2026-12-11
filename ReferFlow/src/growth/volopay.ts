import { createCampaign, getCampaignBySlug } from "./engine.js";
import type { GrowthCampaign, GrowthCampaignConfig } from "./types.js";

export const VOLOPAY_CAMPAIGN_SLUG = "volopay-bengaluru-b2b-saas";

export const VOLOPAY_ICP_CONFIG: GrowthCampaignConfig = {
  targetRegions: ["Bengaluru", "Bangalore", "Karnataka", "India"],
  industries: ["B2B SaaS", "SaaS", "FinTech", "Enterprise Software", "Cloud Software", "API"],
  employeeMin: 30,
  employeeMax: 300,
  stageHypothesis: "Seed to Series B",
  targetRoles: ["CFO", "Head of Finance", "Finance Operations", "Founder", "COO"],
  signalWeights: {
    funding: 9,
    hiring: 8,
    expansion: 7,
    new_offices: 6,
    leadership_change: 7,
    operational_growth: 5,
  },
  keywords: [
    "Bengaluru", "B2B SaaS", "Series A", "Series B", "Seed", "Finance",
    "CFO", "Head of Finance", "multi-currency", "enterprise", "AP", "spend",
  ],
};

/**
 * Idempotently create the Volopay Bengaluru B2B SaaS Growth campaign configuration.
 * Creates ONLY the campaign definition — zero fake companies or invented prospects.
 */
export function ensureVolopayCampaign(): { campaign: GrowthCampaign; created: boolean } {
  const existing = getCampaignBySlug(VOLOPAY_CAMPAIGN_SLUG);
  if (existing) return { campaign: existing, created: false };
  return createCampaign({
    slug: VOLOPAY_CAMPAIGN_SLUG,
    name: "Volopay — Bengaluru B2B SaaS Growth Assignment",
    description:
      "Target companies: Bengaluru B2B SaaS (~30-300 employees, Seed to Series B targeting hypothesis). " +
      "Target decision-makers: CFO, Head of Finance, Finance Operations, Founder, COO.",
    origin: "imported",
    config: VOLOPAY_ICP_CONFIG,
  });
}
