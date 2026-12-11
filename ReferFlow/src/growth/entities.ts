import { growthDb, nowIso, recordAudit, rowToAlias, rowToCompany, withGrowthTx } from "./db.js";
import type { GrowthCompany, GrowthCompanyAlias, RecordOrigin } from "./types.js";

const SHARED_PLATFORMS = new Set([
  "greenhouse.io", "boards.greenhouse.io", "job-boards.greenhouse.io",
  "lever.co", "jobs.lever.co", "ashbyhq.com", "jobs.ashbyhq.com",
  "myworkdayjobs.com", "smartrecruiters.com", "jobs.smartrecruiters.com",
  "workable.com", "apply.workable.com", "recruitee.com",
  "news.ycombinator.com", "linkedin.com", "github.com", "medium.com",
  "substack.com", "techcrunch.com", "entrackr.com", "inc42.com",
  "yourstory.com", "prnewswire.com", "businesswire.com",
]);

const LEGAL_SUFFIXES = new Set([
  "inc", "incorporated", "llc", "llp", "ltd", "limited", "pvt", "private",
  "corp", "corporation", "co", "company", "technologies", "technology",
  "tech", "labs", "solutions", "software", "systems", "india", "global",
]);

export function normalizeCompanyName(raw: string): string {
  const words = raw
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1])) {
    words.pop();
  }
  return words.join(" ").trim();
}

export function normalizeDomain(rawUrlOrDomain?: string): string | undefined {
  if (!rawUrlOrDomain?.trim()) return undefined;
  let host = rawUrlOrDomain.trim().toLowerCase();
  try {
    if (/^https?:\/\//i.test(host)) host = new URL(host).hostname.toLowerCase();
  } catch { /* fallback strip */ }
  host = host.replace(/^www\./, "").replace(/^(careers|jobs|blog|news|press)\./, "");
  if (!host || !host.includes(".")) return undefined;
  for (const shared of SHARED_PLATFORMS) {
    if (host === shared || host.endsWith(`.${shared}`)) return undefined;
  }
  return host;
}

export interface CompanyUpsertInput {
  displayName: string;
  websiteUrl?: string;
  canonicalDomain?: string;
  hqLocation?: string;
  industry?: string;
  employeeEstimateMin?: number;
  employeeEstimateMax?: number;
  fundingStage?: string;
  origin?: RecordOrigin;
  notes?: string;
  aliases?: string[];
}

export function resolveCompany(campaignId: number, input: CompanyUpsertInput): {
  company: GrowthCompany;
  created: boolean;
  matchedBy: "domain" | "normalized_name" | "alias" | "new";
} {
  const displayName = input.displayName.trim();
  if (!displayName) throw new Error("Company displayName is required");
  const normName = normalizeCompanyName(displayName) || displayName.toLowerCase().trim();
  const domain = normalizeDomain(input.canonicalDomain ?? input.websiteUrl);
  const d = growthDb();

  return withGrowthTx(() => {
    let row: Record<string, any> | undefined;
    let matchedBy: "domain" | "normalized_name" | "alias" | "new" = "new";

    if (domain) {
      row = d.prepare(
        "SELECT * FROM growth_companies WHERE campaign_id = ? AND lower(canonical_domain) = lower(?)",
      ).get(campaignId, domain) as Record<string, any> | undefined;
      if (row) matchedBy = "domain";
    }
    if (!row) {
      row = d.prepare(
        "SELECT * FROM growth_companies WHERE campaign_id = ? AND normalized_name = ?",
      ).get(campaignId, normName) as Record<string, any> | undefined;
      if (row) matchedBy = "normalized_name";
    }
    if (!row) {
      row = d.prepare(`
        SELECT c.* FROM growth_companies c
        JOIN growth_company_aliases a ON a.company_id = c.id
        WHERE c.campaign_id = ? AND a.normalized_alias = ?
        LIMIT 1
      `).get(campaignId, normName) as Record<string, any> | undefined;
      if (row) matchedBy = "alias";
    }

    const t = nowIso();
    if (!row) {
      const ins = d.prepare(`
        INSERT INTO growth_companies (
          campaign_id, canonical_domain, normalized_name, display_name, website_url,
          hq_location, industry, employee_min, employee_max, funding_stage, origin,
          conflict_flags_json, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
      `).run(
        campaignId,
        domain ?? null,
        normName,
        displayName,
        input.websiteUrl ?? (domain ? `https://${domain}` : null),
        input.hqLocation ?? null,
        input.industry ?? null,
        input.employeeEstimateMin ?? null,
        input.employeeEstimateMax ?? null,
        input.fundingStage ?? null,
        input.origin ?? "discovered",
        input.notes ?? null,
        t,
        t,
      );
      const company = rowToCompany(d.prepare("SELECT * FROM growth_companies WHERE id = ?").get(ins.lastInsertRowid) as Record<string, any>);
      insertAlias(company.id, displayName, normName, "name");
      if (domain) insertAlias(company.id, domain, domain, "domain");
      for (const a of input.aliases ?? []) {
        const na = normalizeCompanyName(a);
        if (na) insertAlias(company.id, a, na, "manual");
      }
      recordAudit({
        campaignId,
        entityType: "company",
        entityId: company.id,
        action: "create_company",
        details: { displayName: company.displayName, domain: company.canonicalDomain, origin: company.origin },
      });
      return { company, created: true, matchedBy: "new" };
    }

    const existing = rowToCompany(row);
    const conflicts = [...existing.conflictFlags];
    if (domain && existing.canonicalDomain && domain !== existing.canonicalDomain) {
      const flag = `Domain conflict: existing=${existing.canonicalDomain}, observed=${domain}`;
      if (!conflicts.includes(flag)) conflicts.push(flag);
    }
    if (
      input.hqLocation &&
      existing.hqLocation &&
      normalizeCompanyName(input.hqLocation) !== normalizeCompanyName(existing.hqLocation) &&
      !input.hqLocation.toLowerCase().includes(existing.hqLocation.toLowerCase()) &&
      !existing.hqLocation.toLowerCase().includes(input.hqLocation.toLowerCase())
    ) {
      const flag = `HQ conflict: existing=${existing.hqLocation}, observed=${input.hqLocation}`;
      if (!conflicts.includes(flag)) conflicts.push(flag);
    }

    d.prepare(`
      UPDATE growth_companies SET
        canonical_domain = COALESCE(canonical_domain, ?),
        website_url = COALESCE(website_url, ?),
        hq_location = COALESCE(hq_location, ?),
        industry = COALESCE(industry, ?),
        employee_min = COALESCE(employee_min, ?),
        employee_max = COALESCE(employee_max, ?),
        funding_stage = COALESCE(funding_stage, ?),
        conflict_flags_json = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      domain ?? null,
      input.websiteUrl ?? null,
      input.hqLocation ?? null,
      input.industry ?? null,
      input.employeeEstimateMin ?? null,
      input.employeeEstimateMax ?? null,
      input.fundingStage ?? null,
      JSON.stringify(conflicts),
      t,
      existing.id,
    );

    if (normalizeCompanyName(displayName) !== existing.normalizedName) {
      insertAlias(existing.id, displayName, normName, "name");
    }
    for (const a of input.aliases ?? []) {
      const na = normalizeCompanyName(a);
      if (na) insertAlias(existing.id, a, na, "manual");
    }

    const updated = rowToCompany(d.prepare("SELECT * FROM growth_companies WHERE id = ?").get(existing.id) as Record<string, any>);
    if (conflicts.length > existing.conflictFlags.length) {
      recordAudit({
        campaignId,
        entityType: "company",
        entityId: updated.id,
        action: "entity_conflict_detected",
        details: { conflicts },
      });
    }
    return { company: updated, created: false, matchedBy };
  });
}

function insertAlias(companyId: number, alias: string, normalizedAlias: string, aliasType: GrowthCompanyAlias["aliasType"]): void {
  growthDb().prepare(`
    INSERT OR IGNORE INTO growth_company_aliases (company_id, alias, normalized_alias, alias_type, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(companyId, alias.trim(), normalizedAlias, aliasType, nowIso());
}

export function listAliases(companyId: number): GrowthCompanyAlias[] {
  const rows = growthDb().prepare("SELECT * FROM growth_company_aliases WHERE company_id = ? ORDER BY id ASC").all(companyId) as Record<string, any>[];
  return rows.map(rowToAlias);
}

export function listCompanies(campaignId: number): GrowthCompany[] {
  const rows = growthDb().prepare("SELECT * FROM growth_companies WHERE campaign_id = ? ORDER BY id ASC").all(campaignId) as Record<string, any>[];
  return rows.map(rowToCompany);
}

export function getCompany(companyId: number): GrowthCompany | undefined {
  const row = growthDb().prepare("SELECT * FROM growth_companies WHERE id = ?").get(companyId) as Record<string, any> | undefined;
  return row ? rowToCompany(row) : undefined;
}
