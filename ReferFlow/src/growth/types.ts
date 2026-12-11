/**
 * Isolated domain types for ReferFlow Growth Mode.
 * Strictly separate from Careers Mode types in ../types.ts.
 */

export type RecordOrigin = "discovered" | "imported" | "fixture";

export type GrowthSourceType =
  | "rss_feed"
  | "atom_feed"
  | "company_announcements"
  | "company_careers"
  | "company_website"
  | "user_url"
  | "csv_import"
  | "json_import";

export type GrowthSignalType =
  | "hiring"
  | "funding"
  | "expansion"
  | "new_offices"
  | "leadership_change"
  | "operational_growth";

export type EvidenceStatus = "verified_fact" | "hypothesis" | "unverified" | "invalidated";

export type DateState = "verified_publication_date" | "approximate_publication_date" | "unknown_publication_date";

export type EvidenceStage =
  | "source_fetched"
  | "claim_extracted"
  | "claim_corroborated"
  | "claim_rejected"
  | "needs_manual_review";

export type ContactClass =
  | "finance_decision_maker"
  | "operations_stakeholder"
  | "company_leadership"
  | "unknown_or_unverified";

export type VerificationStatus = "verified" | "unverified" | "needs_review" | "rejected";

export type OutreachDraftKind = "first_touch" | "five_day_followup" | "objection_handling";

export type OutreachChannel = "email" | "linkedin" | "other";

export interface GrowthCampaignConfig {
  targetRegions: string[];
  industries: string[];
  employeeMin?: number;
  employeeMax?: number;
  stageHypothesis?: string;
  targetRoles: string[];
  signalWeights?: Partial<Record<GrowthSignalType, number>>;
  excludedDomains?: string[];
  keywords?: string[];
}

export interface GrowthCampaign {
  id: number;
  slug: string;
  name: string;
  description?: string;
  origin: RecordOrigin;
  config: GrowthCampaignConfig;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GrowthCompany {
  id: number;
  campaignId: number;
  canonicalDomain?: string;
  normalizedName: string;
  displayName: string;
  websiteUrl?: string;
  hqLocation?: string;
  industry?: string;
  employeeEstimateMin?: number;
  employeeEstimateMax?: number;
  fundingStage?: string;
  origin: RecordOrigin;
  conflictFlags: string[];
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GrowthCompanyAlias {
  id: number;
  companyId: number;
  alias: string;
  normalizedAlias: string;
  aliasType: "name" | "domain" | "ticker" | "manual";
  createdAt: string;
}

export interface GrowthSource {
  id: number;
  campaignId: number;
  name: string;
  sourceType: GrowthSourceType;
  url?: string;
  domain?: string;
  origin: RecordOrigin;
  enabled: boolean;
  config: Record<string, unknown>;
  lastScanAt?: string;
  lastStatus?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GrowthEvidence {
  id: number;
  campaignId: number;
  companyId?: number;
  sourceId?: number;
  sourceUrl: string;
  canonicalUrl: string;
  title?: string;
  excerpt: string;
  publishedAt?: string;
  discoveredAt: string;
  evidenceStatus: EvidenceStatus;
  extractionVersion: string;
  origin: RecordOrigin;
  contentHash: string;
  rawMetadata: Record<string, unknown>;
  createdAt: string;
}

export interface GrowthSignal {
  id: number;
  campaignId: number;
  companyId: number;
  evidenceId: number;
  signalType: GrowthSignalType;
  summary: string;
  excerpt: string;
  sourceUrl: string;
  publishedAt?: string;
  discoveredAt: string;
  evidenceStatus: EvidenceStatus;
  extractionVersion: string;
  confidence: number;
  isOutdated: boolean;
  isValid: boolean;
  validationNotes?: string;
  createdAt: string;
}

export interface GrowthContact {
  id: number;
  campaignId: number;
  companyId: number;
  fullName: string;
  roleTitle?: string;
  roleCategory?: string;
  contactClass?: ContactClass;
  publicProfileUrl?: string;
  publicEmail?: string;
  location?: string;
  sourceUrl?: string;
  verificationStatus: VerificationStatus;
  verificationEvidence?: string;
  origin: RecordOrigin;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScorePenalty {
  code: string;
  points: number;
  reason: string;
}

export interface GrowthScanRun {
  id: number;
  campaignId: number;
  trigger: "manual" | "scheduled" | "import";
  status: "running" | "completed" | "partial_failure" | "failed";
  sourcesTotal: number;
  sourcesSucceeded: number;
  sourcesFailed: number;
  companiesDiscovered: number;
  signalsCreated: number;
  evidenceCreated: number;
  errors: Array<{ sourceId?: number; url?: string; error: string; code?: string }>;
  startedAt: string;
  endedAt?: string;
}

export interface GrowthScoreBreakdown {
  scoringVersion: string;
  icpFit: number;                   // v1: 0..35, v2: 0..30
  signalStrength: number;           // v1: 0..30, v2: 0..25
  recency: number;                  // 0..15
  evidenceConfidence: number;       // v1: 0..10, v2: 0..15
  decisionMakerVerification: number; // v1: 0..10, v2: 0..15
  totalScore: number;               // 0..100 (priority rank score, NEVER conversion probability)
  penalties?: ScorePenalty[];
  recencyReason?: string;
  signalDateSummary?: {
    currentCount: number;
    historicalCount: number;
    unknownDateCount: number;
  };
  reasons: string[];
  disclaimers: string[];
}

export interface GrowthCompanyScore {
  id: number;
  campaignId: number;
  companyId: number;
  scoringVersion: string;
  icpFit: number;
  signalStrength: number;
  recency: number;
  evidenceConfidence: number;
  decisionMakerVerification: number;
  totalScore: number;
  breakdown: GrowthScoreBreakdown;
  computedAt: string;
}

export interface GrowthOutreachDraft {
  id: number;
  campaignId: number;
  companyId: number;
  contactId?: number;
  draftKind: OutreachDraftKind;
  channel: OutreachChannel;
  subject?: string;
  body: string;
  evidenceIds: number[];
  status: "draft" | "reviewed" | "archived";
  origin: RecordOrigin;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GrowthAuditRecord {
  id: number;
  campaignId?: number;
  entityType: string;
  entityId: string;
  action: string;
  actor: string;
  details: Record<string, unknown>;
  createdAt: string;
}
