import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pkgRoot } from "../paths.js";
import { growthDb, withGrowthTx } from "./db.js";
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

type SeedRow = Record<string, any>;
interface DemoSeedPayload {
  version: number;
  tables: Record<string, SeedRow[]>;
}

/**
 * Populates the non-sensitive, evidence-audited Volopay Growth Mode showcase on ephemeral
 * cloud hosts (e.g., Render) when the database starts with zero growth companies.
 * Always a no-op unless RENDER=true or REFERFLOW_SEED_VOLOPAY_DEMO=1.
 */
export function ensureVolopayDemoSeed(env: NodeJS.ProcessEnv = process.env): {
  seeded: boolean;
  campaignId?: number;
  companies: number;
} {
  const enabled = env.REFERFLOW_SEED_VOLOPAY_DEMO === "1" || (env.RENDER === "true" && env.REFERFLOW_SEED_VOLOPAY_DEMO !== "0");
  if (!enabled) return { seeded: false, companies: 0 };

  const db = growthDb();
  const { campaign } = ensureVolopayCampaign();
  const targetCampaignId = campaign.id;
  const count = () =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM growth_companies WHERE campaign_id = ?").get(targetCampaignId) as { n: number }).n);
  const existing = count();
  if (existing > 0) return { seeded: false, campaignId: targetCampaignId, companies: existing };

  const seedFile = join(pkgRoot, "data", "volopay-growth-demo.json");
  if (!existsSync(seedFile)) return { seeded: false, campaignId: targetCampaignId, companies: 0 };
  const payload = JSON.parse(readFileSync(seedFile, "utf8")) as DemoSeedPayload;
  const t = payload.tables ?? {};

  return withGrowthTx(d => {
    const insideCount = Number(
      (d.prepare("SELECT COUNT(*) AS n FROM growth_companies WHERE campaign_id = ?").get(targetCampaignId) as { n: number }).n,
    );
    if (insideCount > 0) return { seeded: false, campaignId: targetCampaignId, companies: insideCount };

    const sourceMap = new Map<number, number>();
    const companyMap = new Map<number, number>();
    const evidenceMap = new Map<number, number>();
    const contactMap = new Map<number, number>();

    const insSource = d.prepare(
      `INSERT OR IGNORE INTO growth_sources (
         campaign_id, name, source_type, url, domain, origin, enabled, config_json,
         last_scan_at, last_status, last_error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const findSource = d.prepare(
      `SELECT id FROM growth_sources WHERE campaign_id = ? AND source_type = ? AND lower(COALESCE(url, '')) = lower(COALESCE(?, '')) LIMIT 1`,
    );
    for (const r of t.growth_sources ?? []) {
      insSource.run(
        targetCampaignId, r.name, r.source_type, r.url ?? null, r.domain ?? null,
        r.origin ?? "discovered", r.enabled ?? 1, r.config_json ?? "{}",
        r.last_scan_at ?? null, r.last_status ?? null, r.last_error ?? null,
        r.created_at, r.updated_at,
      );
      const row = findSource.get(targetCampaignId, r.source_type, r.url ?? "") as { id: number } | undefined;
      if (row) sourceMap.set(Number(r.id), row.id);
    }

    const insCompany = d.prepare(
      `INSERT INTO growth_companies (
         campaign_id, canonical_domain, normalized_name, display_name, website_url,
         hq_location, industry, employee_min, employee_max, funding_stage, origin,
         conflict_flags_json, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of t.growth_companies ?? []) {
      const info = insCompany.run(
        targetCampaignId, r.canonical_domain ?? null, r.normalized_name, r.display_name,
        r.website_url ?? null, r.hq_location ?? null, r.industry ?? null,
        r.employee_min ?? null, r.employee_max ?? null, r.funding_stage ?? null,
        r.origin ?? "discovered", r.conflict_flags_json ?? "[]", r.notes ?? null,
        r.created_at, r.updated_at,
      );
      companyMap.set(Number(r.id), Number(info.lastInsertRowid));
    }

    const insAlias = d.prepare(
      `INSERT OR IGNORE INTO growth_company_aliases (company_id, alias, normalized_alias, alias_type, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const r of t.growth_company_aliases ?? []) {
      const cid = companyMap.get(Number(r.company_id));
      if (cid) insAlias.run(cid, r.alias, r.normalized_alias, r.alias_type ?? "name", r.created_at);
    }

    const insEv = d.prepare(
      `INSERT INTO growth_evidence (
         campaign_id, company_id, source_id, source_url, canonical_url, title, excerpt,
         published_at, discovered_at, evidence_status, extraction_version, origin,
         content_hash, raw_metadata_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of t.growth_evidence ?? []) {
      const cid = r.company_id != null ? (companyMap.get(Number(r.company_id)) ?? null) : null;
      const sid = r.source_id != null ? (sourceMap.get(Number(r.source_id)) ?? null) : null;
      const info = insEv.run(
        targetCampaignId, cid, sid, r.source_url, r.canonical_url, r.title ?? null,
        r.excerpt, r.published_at ?? null, r.discovered_at, r.evidence_status ?? "unverified",
        r.extraction_version, r.origin ?? "discovered", r.content_hash,
        r.raw_metadata_json ?? "{}", r.created_at,
      );
      evidenceMap.set(Number(r.id), Number(info.lastInsertRowid));
    }

    const insSig = d.prepare(
      `INSERT INTO growth_signals (
         campaign_id, company_id, evidence_id, signal_type, summary, excerpt,
         source_url, published_at, discovered_at, evidence_status, extraction_version,
         confidence, is_outdated, is_valid, validation_notes, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of t.growth_signals ?? []) {
      const cid = companyMap.get(Number(r.company_id));
      const eid = evidenceMap.get(Number(r.evidence_id));
      if (!cid || !eid) continue;
      insSig.run(
        targetCampaignId, cid, eid, r.signal_type, r.summary, r.excerpt, r.source_url,
        r.published_at ?? null, r.discovered_at, r.evidence_status, r.extraction_version,
        r.confidence ?? 0.5, r.is_outdated ?? 0, r.is_valid ?? 1, r.validation_notes ?? null,
        r.created_at,
      );
    }

    const insContact = d.prepare(
      `INSERT INTO growth_contacts (
         campaign_id, company_id, full_name, role_title, role_category,
         public_profile_url, public_email, location, source_url,
         verification_status, verification_evidence, origin, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of t.growth_contacts ?? []) {
      const cid = companyMap.get(Number(r.company_id));
      if (!cid) continue;
      const info = insContact.run(
        targetCampaignId, cid, r.full_name, r.role_title ?? null, r.role_category ?? null,
        r.public_profile_url ?? null, r.public_email ?? null, r.location ?? null,
        r.source_url ?? null, r.verification_status ?? "unverified",
        r.verification_evidence ?? null, r.origin ?? "discovered", r.notes ?? null,
        r.created_at, r.updated_at,
      );
      contactMap.set(Number(r.id), Number(info.lastInsertRowid));
    }

    const insScore = d.prepare(
      `INSERT INTO growth_company_scores (
         campaign_id, company_id, scoring_version, icp_fit, signal_strength,
         recency, evidence_confidence, decision_maker_verification, total_score,
         breakdown_json, computed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of t.growth_company_scores ?? []) {
      const cid = companyMap.get(Number(r.company_id));
      if (!cid) continue;
      insScore.run(
        targetCampaignId, cid, r.scoring_version, r.icp_fit, r.signal_strength,
        r.recency, r.evidence_confidence, r.decision_maker_verification, r.total_score,
        r.breakdown_json, r.computed_at,
      );
    }

    const insRun = d.prepare(
      `INSERT INTO growth_scan_runs (
         campaign_id, trigger, status, sources_total, sources_succeeded, sources_failed,
         companies_discovered, signals_created, evidence_created, errors_json, started_at, ended_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of t.growth_scan_runs ?? []) {
      insRun.run(
        targetCampaignId, r.trigger, r.status, r.sources_total ?? 0,
        r.sources_succeeded ?? 0, r.sources_failed ?? 0,
        r.companies_discovered ?? 0, r.signals_created ?? 0, r.evidence_created ?? 0,
        r.errors_json ?? "[]", r.started_at, r.ended_at ?? null,
      );
    }

    const insDraft = d.prepare(
      `INSERT INTO growth_outreach_drafts (
         campaign_id, company_id, contact_id, draft_kind, channel, subject, body,
         evidence_ids_json, status, origin, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of t.growth_outreach_drafts ?? []) {
      const cid = companyMap.get(Number(r.company_id));
      if (!cid) continue;
      const contactId = r.contact_id != null ? (contactMap.get(Number(r.contact_id)) ?? null) : null;
      let evIds: number[] = [];
      try {
        const parsed = JSON.parse(String(r.evidence_ids_json || "[]"));
        if (Array.isArray(parsed)) evIds = parsed.map(x => evidenceMap.get(Number(x)) ?? Number(x)).filter(Number.isFinite);
      } catch { evIds = []; }
      insDraft.run(
        targetCampaignId, cid, contactId, r.draft_kind, r.channel, r.subject ?? null,
        r.body, JSON.stringify(evIds), r.status ?? "draft", r.origin ?? "discovered",
        r.notes ?? null, r.created_at, r.updated_at,
      );
    }

    const insAudit = d.prepare(
      `INSERT INTO growth_audit_logs (campaign_id, entity_type, entity_id, action, actor, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of t.growth_audit_logs ?? []) {
      insAudit.run(
        targetCampaignId, r.entity_type, String(r.entity_id), r.action,
        r.actor ?? "system", r.details_json ?? "{}", r.created_at,
      );
    }

    return { seeded: true, campaignId: targetCampaignId, companies: companyMap.size };
  });
}
