import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../db.js";
import type {
  GrowthAuditRecord,
  GrowthCampaign,
  GrowthCampaignConfig,
  GrowthCompany,
  GrowthCompanyAlias,
  GrowthCompanyScore,
  GrowthContact,
  GrowthEvidence,
  GrowthOutreachDraft,
  GrowthScanRun,
  GrowthScoreBreakdown,
  GrowthSignal,
  GrowthSource,
  RecordOrigin,
} from "./types.js";

type Row = Record<string, any>;

export const GROWTH_SCHEMA_VERSION = 1;

const GROWTH_SCHEMA = `
CREATE TABLE IF NOT EXISTS growth_campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  origin TEXT NOT NULL DEFAULT 'discovered',
  config_json TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS growth_companies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES growth_campaigns(id) ON DELETE CASCADE,
  canonical_domain TEXT,
  normalized_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  website_url TEXT,
  hq_location TEXT,
  industry TEXT,
  employee_min INTEGER,
  employee_max INTEGER,
  funding_stage TEXT,
  origin TEXT NOT NULL DEFAULT 'discovered',
  conflict_flags_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(campaign_id, normalized_name)
);
CREATE INDEX IF NOT EXISTS idx_growth_companies_campaign ON growth_companies(campaign_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_growth_companies_domain
  ON growth_companies(campaign_id, lower(canonical_domain))
  WHERE canonical_domain IS NOT NULL AND canonical_domain <> '';

CREATE TABLE IF NOT EXISTS growth_company_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES growth_companies(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  alias_type TEXT NOT NULL DEFAULT 'name',
  created_at TEXT NOT NULL,
  UNIQUE(company_id, normalized_alias, alias_type)
);
CREATE INDEX IF NOT EXISTS idx_growth_aliases_norm ON growth_company_aliases(normalized_alias);

CREATE TABLE IF NOT EXISTS growth_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES growth_campaigns(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,
  url TEXT,
  domain TEXT,
  origin TEXT NOT NULL DEFAULT 'discovered',
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  last_scan_at TEXT,
  last_status TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_growth_sources_campaign ON growth_sources(campaign_id, enabled);
CREATE UNIQUE INDEX IF NOT EXISTS idx_growth_sources_url
  ON growth_sources(campaign_id, source_type, lower(url))
  WHERE url IS NOT NULL AND url <> '';

CREATE TABLE IF NOT EXISTS growth_fetch_cache (
  canonical_url TEXT PRIMARY KEY,
  etag TEXT,
  last_modified TEXT,
  content_type TEXT,
  status INTEGER NOT NULL,
  body TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS growth_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES growth_campaigns(id) ON DELETE CASCADE,
  company_id INTEGER REFERENCES growth_companies(id) ON DELETE CASCADE,
  source_id INTEGER REFERENCES growth_sources(id) ON DELETE SET NULL,
  source_url TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  title TEXT,
  excerpt TEXT NOT NULL,
  published_at TEXT,
  discovered_at TEXT NOT NULL,
  evidence_status TEXT NOT NULL DEFAULT 'unverified',
  extraction_version TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'discovered',
  content_hash TEXT NOT NULL,
  raw_metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(campaign_id, canonical_url, content_hash, extraction_version)
);
CREATE INDEX IF NOT EXISTS idx_growth_evidence_company ON growth_evidence(company_id, evidence_status);

CREATE TABLE IF NOT EXISTS growth_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES growth_campaigns(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES growth_companies(id) ON DELETE CASCADE,
  evidence_id INTEGER NOT NULL REFERENCES growth_evidence(id) ON DELETE CASCADE,
  signal_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  source_url TEXT NOT NULL,
  published_at TEXT,
  discovered_at TEXT NOT NULL,
  evidence_status TEXT NOT NULL,
  extraction_version TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5,
  is_outdated INTEGER NOT NULL DEFAULT 0,
  is_valid INTEGER NOT NULL DEFAULT 1,
  validation_notes TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(company_id, evidence_id, signal_type)
);
CREATE INDEX IF NOT EXISTS idx_growth_signals_campaign ON growth_signals(campaign_id, signal_type, is_valid);

CREATE TABLE IF NOT EXISTS growth_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES growth_campaigns(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES growth_companies(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  role_title TEXT,
  role_category TEXT,
  public_profile_url TEXT,
  public_email TEXT,
  location TEXT,
  source_url TEXT,
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  verification_evidence TEXT,
  origin TEXT NOT NULL DEFAULT 'discovered',
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_growth_contacts_company ON growth_contacts(company_id, verification_status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_growth_contacts_profile
  ON growth_contacts(company_id, lower(public_profile_url))
  WHERE public_profile_url IS NOT NULL AND public_profile_url <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_growth_contacts_email
  ON growth_contacts(company_id, lower(public_email))
  WHERE public_email IS NOT NULL AND public_email <> '';

CREATE TABLE IF NOT EXISTS growth_scan_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES growth_campaigns(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  sources_total INTEGER NOT NULL DEFAULT 0,
  sources_succeeded INTEGER NOT NULL DEFAULT 0,
  sources_failed INTEGER NOT NULL DEFAULT 0,
  companies_discovered INTEGER NOT NULL DEFAULT 0,
  signals_created INTEGER NOT NULL DEFAULT 0,
  evidence_created INTEGER NOT NULL DEFAULT 0,
  errors_json TEXT NOT NULL DEFAULT '[]',
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_growth_runs_campaign ON growth_scan_runs(campaign_id, started_at);

CREATE TABLE IF NOT EXISTS growth_company_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES growth_campaigns(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES growth_companies(id) ON DELETE CASCADE,
  scoring_version TEXT NOT NULL,
  icp_fit REAL NOT NULL,
  signal_strength REAL NOT NULL,
  recency REAL NOT NULL,
  evidence_confidence REAL NOT NULL,
  decision_maker_verification REAL NOT NULL,
  total_score REAL NOT NULL,
  breakdown_json TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  UNIQUE(campaign_id, company_id, scoring_version)
);
CREATE INDEX IF NOT EXISTS idx_growth_scores_rank ON growth_company_scores(campaign_id, total_score DESC);

CREATE TABLE IF NOT EXISTS growth_outreach_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES growth_campaigns(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES growth_companies(id) ON DELETE CASCADE,
  contact_id INTEGER REFERENCES growth_contacts(id) ON DELETE SET NULL,
  draft_kind TEXT NOT NULL,
  channel TEXT NOT NULL,
  subject TEXT,
  body TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft',
  origin TEXT NOT NULL DEFAULT 'discovered',
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_growth_drafts_company ON growth_outreach_drafts(campaign_id, company_id);

CREATE TABLE IF NOT EXISTS growth_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER REFERENCES growth_campaigns(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_growth_audit_campaign ON growth_audit_logs(campaign_id, created_at DESC);
`;

const initializedDbs = new WeakSet<DatabaseSync>();

export function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

/**
 * Ensures all additive growth_* tables exist on the active SQLite handle without
 * modifying any existing Careers Mode schema or records. Safe to call repeatedly.
 */
export function growthDb(): DatabaseSync {
  const d = getDb();
  if (!initializedDbs.has(d)) {
    d.exec("PRAGMA foreign_keys = ON;");
    d.exec(GROWTH_SCHEMA);
    d.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('growth_schema_v', ?)").run(String(GROWTH_SCHEMA_VERSION));
    initializedDbs.add(d);
  }
  return d;
}

/** Execute a synchronous unit of work inside a SQLite IMMEDIATE/BEGIN transaction. */
export function withGrowthTx<T>(fn: (d: DatabaseSync) => T): T {
  const d = growthDb();
  d.exec("BEGIN");
  try {
    const out = fn(d);
    d.exec("COMMIT");
    return out;
  } catch (e) {
    try { d.exec("ROLLBACK"); } catch { /* ignore rollback error */ }
    throw e;
  }
}

export function recordAudit(input: {
  campaignId?: number;
  entityType: string;
  entityId: string | number;
  action: string;
  actor?: string;
  details?: Record<string, unknown>;
}): GrowthAuditRecord {
  const d = growthDb();
  const createdAt = nowIso();
  const details = input.details ?? {};
  const r = d.prepare(`
    INSERT INTO growth_audit_logs (campaign_id, entity_type, entity_id, action, actor, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.campaignId ?? null,
    input.entityType,
    String(input.entityId),
    input.action,
    input.actor ?? "system",
    JSON.stringify(details),
    createdAt,
  );
  return {
    id: Number(r.lastInsertRowid),
    campaignId: input.campaignId,
    entityType: input.entityType,
    entityId: String(input.entityId),
    action: input.action,
    actor: input.actor ?? "system",
    details,
    createdAt,
  };
}

export function listAuditLogs(campaignId?: number, limit = 100): GrowthAuditRecord[] {
  const d = growthDb();
  const take = Math.min(Math.max(1, limit), 500);
  const rows = (campaignId == null
    ? d.prepare("SELECT * FROM growth_audit_logs ORDER BY id DESC LIMIT ?").all(take)
    : d.prepare("SELECT * FROM growth_audit_logs WHERE campaign_id = ? ORDER BY id DESC LIMIT ?").all(campaignId, take)) as Row[];
  return rows.map(r => ({
    id: Number(r.id),
    campaignId: r.campaign_id ?? undefined,
    entityType: r.entity_type,
    entityId: r.entity_id,
    action: r.action,
    actor: r.actor,
    details: parseJson<Record<string, unknown>>(r.details_json, {}),
    createdAt: r.created_at,
  }));
}

export function rowToCampaign(r: Row): GrowthCampaign {
  return {
    id: Number(r.id),
    slug: r.slug,
    name: r.name,
    description: r.description ?? undefined,
    origin: r.origin as RecordOrigin,
    config: parseJson<GrowthCampaignConfig>(r.config_json, { targetRegions: [], industries: [], targetRoles: [] }),
    active: !!r.active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function rowToCompany(r: Row): GrowthCompany {
  return {
    id: Number(r.id),
    campaignId: Number(r.campaign_id),
    canonicalDomain: r.canonical_domain ?? undefined,
    normalizedName: r.normalized_name,
    displayName: r.display_name,
    websiteUrl: r.website_url ?? undefined,
    hqLocation: r.hq_location ?? undefined,
    industry: r.industry ?? undefined,
    employeeEstimateMin: r.employee_min ?? undefined,
    employeeEstimateMax: r.employee_max ?? undefined,
    fundingStage: r.funding_stage ?? undefined,
    origin: r.origin as RecordOrigin,
    conflictFlags: parseJson<string[]>(r.conflict_flags_json, []),
    notes: r.notes ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function rowToAlias(r: Row): GrowthCompanyAlias {
  return {
    id: Number(r.id),
    companyId: Number(r.company_id),
    alias: r.alias,
    normalizedAlias: r.normalized_alias,
    aliasType: r.alias_type,
    createdAt: r.created_at,
  };
}

export function rowToSource(r: Row): GrowthSource {
  return {
    id: Number(r.id),
    campaignId: Number(r.campaign_id),
    name: r.name,
    sourceType: r.source_type,
    url: r.url ?? undefined,
    domain: r.domain ?? undefined,
    origin: r.origin as RecordOrigin,
    enabled: !!r.enabled,
    config: parseJson<Record<string, unknown>>(r.config_json, {}),
    lastScanAt: r.last_scan_at ?? undefined,
    lastStatus: r.last_status ?? undefined,
    lastError: r.last_error ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function rowToEvidence(r: Row): GrowthEvidence {
  return {
    id: Number(r.id),
    campaignId: Number(r.campaign_id),
    companyId: r.company_id ?? undefined,
    sourceId: r.source_id ?? undefined,
    sourceUrl: r.source_url,
    canonicalUrl: r.canonical_url,
    title: r.title ?? undefined,
    excerpt: r.excerpt,
    publishedAt: r.published_at ?? undefined,
    discoveredAt: r.discovered_at,
    evidenceStatus: r.evidence_status,
    extractionVersion: r.extraction_version,
    origin: r.origin as RecordOrigin,
    contentHash: r.content_hash,
    rawMetadata: parseJson<Record<string, unknown>>(r.raw_metadata_json, {}),
    createdAt: r.created_at,
  };
}

export function rowToSignal(r: Row): GrowthSignal {
  return {
    id: Number(r.id),
    campaignId: Number(r.campaign_id),
    companyId: Number(r.company_id),
    evidenceId: Number(r.evidence_id),
    signalType: r.signal_type,
    summary: r.summary,
    excerpt: r.excerpt,
    sourceUrl: r.source_url,
    publishedAt: r.published_at ?? undefined,
    discoveredAt: r.discovered_at,
    evidenceStatus: r.evidence_status,
    extractionVersion: r.extraction_version,
    confidence: Number(r.confidence),
    isOutdated: !!r.is_outdated,
    isValid: !!r.is_valid,
    validationNotes: r.validation_notes ?? undefined,
    createdAt: r.created_at,
  };
}

export function rowToContact(r: Row): GrowthContact {
  const cat = r.role_category ?? undefined;
  const ver = r.verification_status as GrowthContact["verificationStatus"];
  const titleLow = `${r.role_title ?? ""} ${cat ?? ""}`.toLowerCase();
  const isFinance = /\b(cfo|chief financial officer|head of finance|vp finance|director of finance|finance director|finance operations|finops|financial controller|controller|accounts payable)\b/.test(titleLow);
  const isOps = !isFinance && /\b(coo|chief operating officer|head of operations|vp operations)\b/.test(titleLow);
  const isLead = !isFinance && !isOps && /\b(co-?founder|founder|ceo|chief executive)\b/.test(titleLow);
  const contactClass: GrowthContact["contactClass"] = ver !== "verified"
    ? "unknown_or_unverified"
    : isFinance
      ? "finance_decision_maker"
      : isOps
        ? "operations_stakeholder"
        : isLead
          ? "company_leadership"
          : "unknown_or_unverified";

  return {
    id: Number(r.id),
    campaignId: Number(r.campaign_id),
    companyId: Number(r.company_id),
    fullName: r.full_name,
    roleTitle: r.role_title ?? undefined,
    roleCategory: cat,
    contactClass,
    publicProfileUrl: r.public_profile_url ?? undefined,
    publicEmail: r.public_email ?? undefined,
    location: r.location ?? undefined,
    sourceUrl: r.source_url ?? undefined,
    verificationStatus: ver,
    verificationEvidence: r.verification_evidence ?? undefined,
    origin: r.origin as RecordOrigin,
    notes: r.notes ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function rowToScanRun(r: Row): GrowthScanRun {
  return {
    id: Number(r.id),
    campaignId: Number(r.campaign_id),
    trigger: r.trigger,
    status: r.status,
    sourcesTotal: Number(r.sources_total),
    sourcesSucceeded: Number(r.sources_succeeded),
    sourcesFailed: Number(r.sources_failed),
    companiesDiscovered: Number(r.companies_discovered),
    signalsCreated: Number(r.signals_created),
    evidenceCreated: Number(r.evidence_created),
    errors: parseJson<GrowthScanRun["errors"]>(r.errors_json, []),
    startedAt: r.started_at,
    endedAt: r.ended_at ?? undefined,
  };
}

export function rowToScore(r: Row): GrowthCompanyScore {
  return {
    id: Number(r.id),
    campaignId: Number(r.campaign_id),
    companyId: Number(r.company_id),
    scoringVersion: r.scoring_version,
    icpFit: Number(r.icp_fit),
    signalStrength: Number(r.signal_strength),
    recency: Number(r.recency),
    evidenceConfidence: Number(r.evidence_confidence),
    decisionMakerVerification: Number(r.decision_maker_verification),
    totalScore: Number(r.total_score),
    breakdown: parseJson<GrowthScoreBreakdown>(r.breakdown_json, {
      scoringVersion: r.scoring_version,
      icpFit: Number(r.icp_fit),
      signalStrength: Number(r.signal_strength),
      recency: Number(r.recency),
      evidenceConfidence: Number(r.evidence_confidence),
      decisionMakerVerification: Number(r.decision_maker_verification),
      totalScore: Number(r.total_score),
      reasons: [],
      disclaimers: [],
    }),
    computedAt: r.computed_at,
  };
}

export function rowToOutreachDraft(r: Row): GrowthOutreachDraft {
  return {
    id: Number(r.id),
    campaignId: Number(r.campaign_id),
    companyId: Number(r.company_id),
    contactId: r.contact_id ?? undefined,
    draftKind: r.draft_kind,
    channel: r.channel,
    subject: r.subject ?? undefined,
    body: r.body,
    evidenceIds: parseJson<number[]>(r.evidence_ids_json, []),
    status: r.status,
    origin: r.origin as RecordOrigin,
    notes: r.notes ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
