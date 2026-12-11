import { auditContactsProvenance, listGrowthContacts } from "./contacts.js";
import {
  growthDb,
  nowIso,
  recordAudit,
  rowToCampaign,
  rowToScanRun,
} from "./db.js";
import { getCompany, listAliases, listCompanies, resolveCompany } from "./entities.js";
import { extractDomain, type SafeFetchDeps } from "./http.js";
import {
  computeCompanyScore,
  getCompanyScore,
  listCompanyScoreHistory,
  persistCompanyScore,
  SCORING_VERSION,
  SCORING_VERSION_V1,
} from "./scoring.js";
import {
  evaluateV1SignalAgainstV2,
  EXTRACTION_VERSION,
  EXTRACTION_VERSION_V1,
  listCompanyEvidence,
  listCompanySignals,
  persistEvidenceAndSignals,
  resolveSignalDateState,
} from "./signals.js";
import {
  extractWebPageItems,
  fetchSourceItems,
  listSources,
  normalizeImportedRows,
  parseCsvRows,
  parseRssOrAtom,
  registerSource,
  type RawDiscoveredItem,
} from "./sources.js";
import type {
  GrowthCampaign,
  GrowthCampaignConfig,
  GrowthCompany,
  GrowthCompanyScore,
  GrowthScanRun,
  GrowthSignal,
  RecordOrigin,
} from "./types.js";

export function createCampaign(input: {
  slug: string;
  name: string;
  description?: string;
  origin?: RecordOrigin;
  config: GrowthCampaignConfig;
}): { campaign: GrowthCampaign; created: boolean } {
  const slug = input.slug.trim().toLowerCase().replace(/[^a-z0-9-_]+/g, "-");
  if (!slug) throw new Error("Campaign slug is required");
  const d = growthDb();
  const existing = d.prepare("SELECT * FROM growth_campaigns WHERE slug = ?").get(slug) as Record<string, any> | undefined;
  if (existing) {
    return { campaign: rowToCampaign(existing), created: false };
  }
  const t = nowIso();
  const r = d.prepare(`
    INSERT INTO growth_campaigns (slug, name, description, origin, config_json, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `).run(slug, input.name.trim(), input.description ?? null, input.origin ?? "imported", JSON.stringify(input.config), t, t);
  const campaign = rowToCampaign(d.prepare("SELECT * FROM growth_campaigns WHERE id = ?").get(r.lastInsertRowid) as Record<string, any>);
  recordAudit({
    campaignId: campaign.id,
    entityType: "campaign",
    entityId: campaign.id,
    action: "create_campaign",
    details: { slug: campaign.slug, name: campaign.name },
  });
  return { campaign, created: true };
}

export function listCampaigns(): GrowthCampaign[] {
  const rows = growthDb().prepare("SELECT * FROM growth_campaigns ORDER BY id ASC").all() as Record<string, any>[];
  return rows.map(rowToCampaign);
}

export function getCampaign(campaignId: number): GrowthCampaign | undefined {
  const row = growthDb().prepare("SELECT * FROM growth_campaigns WHERE id = ?").get(campaignId) as Record<string, any> | undefined;
  return row ? rowToCampaign(row) : undefined;
}

export function getCampaignBySlug(slug: string): GrowthCampaign | undefined {
  const row = growthDb().prepare("SELECT * FROM growth_campaigns WHERE slug = ?").get(slug) as Record<string, any> | undefined;
  return row ? rowToCampaign(row) : undefined;
}

function inferCompanyFromItem(item: RawDiscoveredItem, sourceName: string): {
  displayName: string;
  canonicalDomain?: string;
  websiteUrl?: string;
  hqLocation?: string;
  industry?: string;
  employeeEstimateMin?: number;
  employeeEstimateMax?: number;
  fundingStage?: string;
} {
  let displayName = item.companyName?.trim();
  if (!displayName && item.title) {
    // Headlines often follow "Acme Corp raises $10M Series A..." or "Acme Corp: New Bengaluru Hub"
    const m = /^([A-Z][A-Za-z0-9&.'-]{1,40}(?:\s+[A-Z][A-Za-z0-9&.'-]{1,25}){0,3})\s+(?:raises|secures|closes|announces|expands|opens|launches|appoints|hires|named|welcomes)\b/.exec(item.title);
    if (m) displayName = m[1].trim();
  }
  if (!displayName) displayName = sourceName.replace(/\s+(RSS|Atom|Feed|Website|Careers|Announcements).*$/i, "").trim();

  const text = item.text;
  const hqMatch = /\b(Bengaluru|Bangalore|Mumbai|Gurugram|Delhi\s*NCR|Hyderabad|Pune|Chennai|Singapore)\b/i.exec(text);
  const stageMatch = /\b(Pre-?Series\s*A|Series\s*[A-C]|Seed\s*round|Seed\b)/i.exec(text);
  const indMatch = /\b(B2B\s+SaaS|SaaS|FinTech|Cloud\s+Infrastructure|DevTools|Enterprise\s+Software)\b/i.exec(text);
  const empRange = /\b(\d{2,4})\s*[-–to]+\s*(\d{2,4})\s+employees\b/i.exec(text);

  return {
    displayName,
    canonicalDomain: item.companyDomain,
    websiteUrl: item.websiteUrl,
    hqLocation: item.hqLocation ?? hqMatch?.[1],
    industry: item.industry ?? indMatch?.[1],
    employeeEstimateMin: item.employeeEstimateMin ?? (empRange ? Number(empRange[1]) : undefined),
    employeeEstimateMax: item.employeeEstimateMax ?? (empRange ? Number(empRange[2]) : undefined),
    fundingStage: (item.fundingStage ?? stageMatch?.[1])?.replace(/\s+/g, " ").trim(),
  };
}

function companyMetricsForScoring(campaignId: number, company: GrowthCompany): {
  activeSignals: GrowthSignal[];
  brokenSourcesCount: number;
  rejectedSignalsCount: number;
  corroboratedSignalsCount: number;
} {
  const allSigs = listCompanySignals(company.id);
  const v2Sigs = allSigs.filter(s => s.extractionVersion === EXTRACTION_VERSION);
  const v1Sigs = allSigs.filter(s => s.extractionVersion === EXTRACTION_VERSION_V1);
  const hasV2Evidence = listCompanyEvidence(company.id, { extractionVersion: EXTRACTION_VERSION }).length > 0;
  // Once a company has been extracted/reprocessed under signals-v2, score strictly on signals-v2
  // (keeping signals-v1 untouched in SQLite for historical auditability).
  const activeSignals = hasV2Evidence ? v2Sigs : allSigs;

  const sources = listSources(campaignId).filter(s => s.lastStatus === "error" && s.url);
  const brokenSourcesCount = sources.filter(s => {
    const dom = extractDomain(s.url!);
    return !!(dom && company.canonicalDomain && (dom === company.canonicalDomain || dom.endsWith(`.${company.canonicalDomain}`)));
  }).length;

  let rejectedSignalsCount = v2Sigs.filter(s => !s.isValid || s.evidenceStatus === "invalidated").length;
  if (hasV2Evidence) {
    for (const s of v1Sigs) {
      if (evaluateV1SignalAgainstV2(s).verdict === "rejected") rejectedSignalsCount++;
    }
  }

  // Corroboration: valid signalType appearing across >=2 distinct source URLs or domains
  const domainsByType = new Map<string, Set<string>>();
  for (const s of activeSignals) {
    if (!s.isValid || s.evidenceStatus === "invalidated") continue;
    const set = domainsByType.get(s.signalType) ?? new Set<string>();
    set.add(s.sourceUrl.toLowerCase().replace(/\/$/, ""));
    domainsByType.set(s.signalType, set);
  }
  const corroboratedSignalsCount = [...domainsByType.values()].filter(set => set.size >= 2).length;

  return { activeSignals, brokenSourcesCount, rejectedSignalsCount, corroboratedSignalsCount };
}

export function rescoreCampaign(
  campaignId: number,
  nowMs = Date.now(),
  scoringVersion = SCORING_VERSION,
): GrowthCompanyScore[] {
  const campaign = getCampaign(campaignId);
  if (!campaign) throw new Error(`Unknown campaign id: ${campaignId}`);
  const companies = listCompanies(campaignId);
  const results: GrowthCompanyScore[] = [];
  for (const company of companies) {
    const contacts = listGrowthContacts(campaignId, company.id);
    if (scoringVersion === SCORING_VERSION_V1) {
      const v1Sigs = listCompanySignals(company.id, { extractionVersion: EXTRACTION_VERSION_V1 });
      const sigs = v1Sigs.length > 0 ? v1Sigs : listCompanySignals(company.id);
      const breakdown = computeCompanyScore({ company, config: campaign.config, signals: sigs, contacts, scoringVersion: SCORING_VERSION_V1, nowMs });
      results.push(persistCompanyScore(campaignId, company.id, breakdown));
    } else {
      const metrics = companyMetricsForScoring(campaignId, company);
      const breakdown = computeCompanyScore({
        company,
        config: campaign.config,
        signals: metrics.activeSignals,
        contacts,
        scoringVersion,
        brokenSourcesCount: metrics.brokenSourcesCount,
        rejectedSignalsCount: metrics.rejectedSignalsCount,
        corroboratedSignalsCount: metrics.corroboratedSignalsCount,
        nowMs,
      });
      results.push(persistCompanyScore(campaignId, company.id, breakdown));
    }
  }
  return results.sort((a, b) => b.totalScore - a.totalScore || a.companyId - b.companyId);
}

export function ingestItemsIntoCampaign(input: {
  campaignId: number;
  sourceId?: number;
  sourceName: string;
  items: RawDiscoveredItem[];
  nowMs?: number;
}): { companiesCreated: number; evidenceCreated: number; signalsCreated: number; touchedCompanyIds: number[] } {
  let companiesCreated = 0;
  let evidenceCreated = 0;
  let signalsCreated = 0;
  const touched = new Set<number>();

  for (const item of input.items) {
    const meta = inferCompanyFromItem(item, input.sourceName);
    const resolved = resolveCompany(input.campaignId, {
      ...meta,
      origin: item.origin,
    });
    if (resolved.created) companiesCreated++;
    touched.add(resolved.company.id);

    const persisted = persistEvidenceAndSignals({
      campaignId: input.campaignId,
      companyId: resolved.company.id,
      sourceId: input.sourceId,
      companyDomain: resolved.company.canonicalDomain,
      item,
      nowMs: input.nowMs,
    });
    if (persisted.evidenceCreated) evidenceCreated++;
    signalsCreated += persisted.signalsCreated;
  }

  return {
    companiesCreated,
    evidenceCreated,
    signalsCreated,
    touchedCompanyIds: [...touched],
  };
}

export async function runCampaignScan(
  campaignId: number,
  opts: { trigger?: GrowthScanRun["trigger"]; sourceIds?: number[]; fetchDeps?: SafeFetchDeps; nowMs?: number } = {},
): Promise<GrowthScanRun> {
  const campaign = getCampaign(campaignId);
  if (!campaign) throw new Error(`Unknown campaign id: ${campaignId}`);
  const d = growthDb();
  const startedAt = nowIso();
  const allSources = listSources(campaignId).filter(s => s.enabled && (!opts.sourceIds || opts.sourceIds.includes(s.id)));

  const ins = d.prepare(`
    INSERT INTO growth_scan_runs (campaign_id, trigger, status, sources_total, started_at)
    VALUES (?, ?, 'running', ?, ?)
  `).run(campaignId, opts.trigger ?? "manual", allSources.length, startedAt);
  const runId = Number(ins.lastInsertRowid);

  let succeeded = 0;
  let failed = 0;
  let companiesDiscovered = 0;
  let signalsCreated = 0;
  let evidenceCreated = 0;
  const errors: GrowthScanRun["errors"] = [];

  for (const src of allSources) {
    const scanAt = nowIso();
    try {
      const items = await fetchSourceItems(src, opts.fetchDeps);
      const res = ingestItemsIntoCampaign({
        campaignId,
        sourceId: src.id,
        sourceName: src.name,
        items,
        nowMs: opts.nowMs,
      });
      companiesDiscovered += res.companiesCreated;
      evidenceCreated += res.evidenceCreated;
      signalsCreated += res.signalsCreated;
      succeeded++;
      d.prepare("UPDATE growth_sources SET last_scan_at = ?, last_status = 'ok', last_error = NULL, updated_at = ? WHERE id = ?")
        .run(scanAt, scanAt, src.id);
    } catch (e) {
      failed++;
      const msg = e instanceof Error ? e.message : String(e);
      const code = (e as { code?: string })?.code ?? "FETCH_FAILED";
      errors.push({ sourceId: src.id, url: src.url, error: msg, code });
      d.prepare("UPDATE growth_sources SET last_scan_at = ?, last_status = 'error', last_error = ?, updated_at = ? WHERE id = ?")
        .run(scanAt, `${code}: ${msg}`, scanAt, src.id);
    }
  }

  rescoreCampaign(campaignId, opts.nowMs);

  const status: GrowthScanRun["status"] = allSources.length === 0
    ? "completed"
    : failed === 0
      ? "completed"
      : succeeded > 0
        ? "partial_failure"
        : "failed";
  const endedAt = nowIso();
  d.prepare(`
    UPDATE growth_scan_runs SET
      status = ?, sources_succeeded = ?, sources_failed = ?,
      companies_discovered = ?, signals_created = ?, evidence_created = ?,
      errors_json = ?, ended_at = ?
    WHERE id = ?
  `).run(status, succeeded, failed, companiesDiscovered, signalsCreated, evidenceCreated, JSON.stringify(errors), endedAt, runId);

  recordAudit({
    campaignId,
    entityType: "scan_run",
    entityId: runId,
    action: "complete_scan",
    details: { status, succeeded, failed, companiesDiscovered, signalsCreated, evidenceCreated },
  });

  return rowToScanRun(d.prepare("SELECT * FROM growth_scan_runs WHERE id = ?").get(runId) as Record<string, any>);
}

export function listScanRuns(campaignId: number, limit = 25): GrowthScanRun[] {
  const rows = growthDb().prepare(
    "SELECT * FROM growth_scan_runs WHERE campaign_id = ? ORDER BY id DESC LIMIT ?",
  ).all(campaignId, Math.min(Math.max(1, limit), 200)) as Record<string, any>[];
  return rows.map(rowToScanRun);
}

export function importStructuredRecords(input: {
  campaignId: number;
  format: "csv" | "json";
  sourceName: string;
  payload: string | Array<Record<string, unknown>>;
  origin?: RecordOrigin;
}): { sourceId: number; companiesCreated: number; evidenceCreated: number; signalsCreated: number } {
  const rows = input.format === "csv"
    ? parseCsvRows(String(input.payload ?? ""))
    : (Array.isArray(input.payload) ? input.payload : JSON.parse(String(input.payload ?? "[]")));
  if (!Array.isArray(rows)) throw new Error("Import payload must be a list of records");

  const origin = input.origin ?? "imported";
  const src = registerSource({
    campaignId: input.campaignId,
    name: input.sourceName,
    sourceType: input.format === "csv" ? "csv_import" : "json_import",
    origin,
    config: input.format === "csv" ? { csv: String(input.payload) } : { records: rows },
  });

  const items = normalizeImportedRows(rows, origin);
  const res = ingestItemsIntoCampaign({
    campaignId: input.campaignId,
    sourceId: src.id,
    sourceName: src.name,
    items,
  });
  rescoreCampaign(input.campaignId);
  growthDb().prepare("UPDATE growth_sources SET last_scan_at = ?, last_status = 'ok', updated_at = ? WHERE id = ?")
    .run(nowIso(), nowIso(), src.id);
  recordAudit({
    campaignId: input.campaignId,
    entityType: "import",
    entityId: src.id,
    action: `import_${input.format}`,
    details: { companiesCreated: res.companiesCreated, signalsCreated: res.signalsCreated, origin },
  });
  return {
    sourceId: src.id,
    companiesCreated: res.companiesCreated,
    evidenceCreated: res.evidenceCreated,
    signalsCreated: res.signalsCreated,
  };
}

export interface ReprocessReport {
  campaignId: number;
  extractionVersion: string;
  scoringVersion: string;
  v2EvidenceCreated: number;
  v2SignalsCreated: number;
  v1Audited: {
    total: number;
    retained: number;
    rejected: number;
    downgradedHistorical: number;
    needsManualReview: number;
  };
  v2DateBreakdown: {
    totalValid: number;
    corroborated: number;
    current: number;
    historical: number;
    unknownDate: number;
    invalidOrRejected: number;
  };
  contactsSummary: ReturnType<typeof auditContactsProvenance>;
  scoresV2: GrowthCompanyScore[];
}

/**
 * Safely reprocess an existing campaign with signals-v2 & growth-v2 without deleting
 * historical signals-v1 evidence or growth-v1 scores. Uses cached HTTP bodies & imported
 * payloads cleanly so broken 404 sources are preserved as errors and downgraded.
 */
export function reprocessCampaign(
  campaignId: number,
  opts: { nowMs?: number } = {},
): ReprocessReport {
  const campaign = getCampaign(campaignId);
  if (!campaign) throw new Error(`Unknown campaign id: ${campaignId}`);
  const d = growthDb();
  const sources = listSources(campaignId);
  const cacheRows = d.prepare("SELECT canonical_url, status, body, content_type FROM growth_fetch_cache").all() as Array<{
    canonical_url: string;
    status: number;
    body: string;
    content_type?: string;
  }>;
  const cacheByNorm = new Map<string, { status: number; body: string; contentType?: string }>();
  for (const cr of cacheRows) {
    cacheByNorm.set(cr.canonical_url.toLowerCase().replace(/\/$/, ""), {
      status: Number(cr.status),
      body: cr.body,
      contentType: cr.content_type,
    });
  }

  let v2EvidenceCreated = 0;
  let v2SignalsCreated = 0;
  const companies = listCompanies(campaignId);

  for (const src of sources) {
    if (src.sourceType === "csv_import" || src.sourceType === "json_import") {
      const rows = src.sourceType === "csv_import"
        ? parseCsvRows(String(src.config?.csv ?? ""))
        : (Array.isArray(src.config?.records) ? (src.config.records as Array<Record<string, unknown>>) : []);
      const items = normalizeImportedRows(rows, src.origin);
      for (const item of items) {
        const meta = inferCompanyFromItem(item, src.name);
        const resolved = resolveCompany(campaignId, { ...meta, origin: item.origin });
        const p = persistEvidenceAndSignals({
          campaignId,
          companyId: resolved.company.id,
          sourceId: src.id,
          companyDomain: resolved.company.canonicalDomain,
          item,
          extractionVersion: EXTRACTION_VERSION,
          nowMs: opts.nowMs,
        });
        if (p.evidenceCreated) v2EvidenceCreated++;
        v2SignalsCreated += p.signalsCreated;
      }
      continue;
    }

    if (!src.url) continue;
    const normUrl = src.url.toLowerCase().replace(/\/$/, "");
    const cached = cacheByNorm.get(normUrl) ?? cacheByNorm.get(normUrl.replace("://www.", "://"));
    if (src.lastStatus === "error" || !cached || cached.status >= 400) {
      // Match company by source domain and record broken source evidence status (0 signals created)
      const dom = extractDomain(src.url);
      const comp = companies.find(c => dom && c.canonicalDomain && (dom === c.canonicalDomain || dom.endsWith(`.${c.canonicalDomain}`)));
      if (comp) {
        const brokenItem: RawDiscoveredItem = {
          sourceUrl: src.url,
          canonicalUrl: src.url,
          title: `Source error (${src.lastError ?? `HTTP ${cached?.status ?? 404}`})`,
          companyName: comp.displayName,
          companyDomain: comp.canonicalDomain,
          text: "",
          excerpt: src.lastError ?? `Source unavailable (${cached?.status ?? 404})`,
          contentHash: `broken-${src.id}`,
          origin: src.origin,
          rawMetadata: { sourceType: src.sourceType, brokenSource: true },
        };
        const p = persistEvidenceAndSignals({
          campaignId,
          companyId: comp.id,
          sourceId: src.id,
          companyDomain: comp.canonicalDomain,
          item: brokenItem,
          extractionVersion: EXTRACTION_VERSION,
          sourceHttpStatus: cached?.status ?? 404,
          nowMs: opts.nowMs,
        });
        if (p.evidenceCreated) v2EvidenceCreated++;
      }
      continue;
    }

    const items = (src.sourceType === "rss_feed" || src.sourceType === "atom_feed")
      ? parseRssOrAtom(cached.body, src.url, src.origin)
      : extractWebPageItems(cached.body, src.url, src.sourceType, src.origin);
    for (const item of items) {
      const meta = inferCompanyFromItem(item, src.name);
      const resolved = resolveCompany(campaignId, { ...meta, origin: item.origin });
      const p = persistEvidenceAndSignals({
        campaignId,
        companyId: resolved.company.id,
        sourceId: src.id,
        companyDomain: resolved.company.canonicalDomain,
        item,
        extractionVersion: EXTRACTION_VERSION,
        sourceHttpStatus: cached.status,
        nowMs: opts.nowMs,
      });
      if (p.evidenceCreated) v2EvidenceCreated++;
      v2SignalsCreated += p.signalsCreated;
    }
  }

  // Upgrade corroborated evidence stage where first-party + second source agree on same signalType
  for (const company of listCompanies(campaignId)) {
    const v2Sigs = listCompanySignals(company.id, { extractionVersion: EXTRACTION_VERSION }).filter(s => s.isValid);
    const urlsByType = new Map<string, Set<string>>();
    for (const s of v2Sigs) {
      const set = urlsByType.get(s.signalType) ?? new Set<string>();
      set.add(s.sourceUrl.toLowerCase().replace(/\/$/, ""));
      urlsByType.set(s.signalType, set);
    }
    for (const [sigType, set] of urlsByType) {
      if (set.size >= 2) {
        d.prepare("UPDATE growth_signals SET validation_notes = COALESCE(validation_notes, '') || '; corroborated=true' WHERE company_id = ? AND extraction_version = ? AND signal_type = ? AND validation_notes NOT LIKE '%corroborated=true%'")
          .run(company.id, EXTRACTION_VERSION, sigType);
      }
    }
  }

  // Audit contacts & downgrade 404 / uncorroborated contacts
  const contactsSummary = auditContactsProvenance(campaignId);

  // Audit v1 history without deleting old rows
  const v1Rows = d.prepare("SELECT * FROM growth_signals WHERE campaign_id = ? AND extraction_version = ? ORDER BY id ASC")
    .all(campaignId, EXTRACTION_VERSION_V1) as Array<Record<string, any>>;
  let v1Retained = 0;
  let v1Rejected = 0;
  let v1Hist = 0;
  let v1Manual = 0;
  for (const r of v1Rows) {
    const ev = evaluateV1SignalAgainstV2({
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
    });
    if (ev.verdict === "retained") v1Retained++;
    else if (ev.verdict === "rejected") v1Rejected++;
    else if (ev.verdict === "downgraded_historical") v1Hist++;
    else v1Manual++;
  }

  // Rescore strictly under growth-v2 while preserving growth-v1
  const scoresV2 = rescoreCampaign(campaignId, opts.nowMs, SCORING_VERSION);

  let corroborated = 0;
  let current = 0;
  let historical = 0;
  let unknownDate = 0;
  let invalidOrRejected = 0;
  let totalValid = 0;
  const checkNowMs = opts.nowMs ?? Date.now();
  for (const comp of listCompanies(campaignId)) {
    const metrics = companyMetricsForScoring(campaignId, comp);
    corroborated += metrics.corroboratedSignalsCount;
    for (const s of metrics.activeSignals) {
      if (!s.isValid || s.evidenceStatus === "invalidated") { invalidOrRejected++; continue; }
      totalValid++;
      const ds = resolveSignalDateState(s.publishedAt, `${s.summary} ${s.excerpt}`, checkNowMs);
      if (ds.dateState === "unknown_publication_date") unknownDate++;
      else if (ds.isHistorical) historical++;
      else current++;
    }
  }

  recordAudit({
    campaignId,
    entityType: "campaign",
    entityId: campaignId,
    action: "reprocess_campaign_v2",
    details: {
      v2EvidenceCreated,
      v2SignalsCreated,
      v1Audited: { total: v1Rows.length, retained: v1Retained, rejected: v1Rejected, downgradedHistorical: v1Hist, needsManualReview: v1Manual },
      contactsSummary,
    },
  });

  return {
    campaignId,
    extractionVersion: EXTRACTION_VERSION,
    scoringVersion: SCORING_VERSION,
    v2EvidenceCreated,
    v2SignalsCreated,
    v1Audited: { total: v1Rows.length, retained: v1Retained, rejected: v1Rejected, downgradedHistorical: v1Hist, needsManualReview: v1Manual },
    v2DateBreakdown: { totalValid, corroborated, current, historical, unknownDate, invalidOrRejected: invalidOrRejected + v1Rejected },
    contactsSummary,
    scoresV2,
  };
}

export interface RankedCompanyView {
  company: GrowthCompany;
  score: GrowthCompanyScore;
  scoreHistory?: GrowthCompanyScore[];
  aliases: ReturnType<typeof listAliases>;
  signals: ReturnType<typeof listCompanySignals>;
  evidence: ReturnType<typeof listCompanyEvidence>;
  contacts: ReturnType<typeof listGrowthContacts>;
}

export function listRankedCompanies(campaignId: number, filters: {
  origin?: RecordOrigin;
  minScore?: number;
  signalType?: string;
  query?: string;
  scoringVersion?: string;
} = {}): RankedCompanyView[] {
  const companies = listCompanies(campaignId);
  const campaign = getCampaign(campaignId)!;
  const targetVersion = filters.scoringVersion === SCORING_VERSION_V1 ? SCORING_VERSION_V1 : SCORING_VERSION;
  const out: RankedCompanyView[] = [];
  for (const company of companies) {
    if (filters.origin && company.origin !== filters.origin) continue;
    const metrics = companyMetricsForScoring(campaignId, company);
    const v1Sigs = listCompanySignals(company.id, { extractionVersion: EXTRACTION_VERSION_V1 });
    const signals = targetVersion === SCORING_VERSION_V1 && v1Sigs.length > 0 ? v1Sigs : metrics.activeSignals;

    if (filters.signalType && !signals.some(s => s.signalType === filters.signalType && s.isValid)) continue;
    if (filters.query?.trim()) {
      const q = filters.query.trim().toLowerCase();
      const hay = `${company.displayName} ${company.canonicalDomain ?? ""} ${company.hqLocation ?? ""} ${company.industry ?? ""}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    const contacts = listGrowthContacts(campaignId, company.id);
    const savedScore = getCompanyScore(campaignId, company.id, targetVersion);
    const score = savedScore ?? persistCompanyScore(
      campaignId,
      company.id,
      computeCompanyScore({
        company,
        config: campaign.config,
        signals,
        contacts,
        scoringVersion: targetVersion,
        brokenSourcesCount: metrics.brokenSourcesCount,
        rejectedSignalsCount: metrics.rejectedSignalsCount,
        corroboratedSignalsCount: metrics.corroboratedSignalsCount,
      }),
    );
    if (filters.minScore != null && score.totalScore < filters.minScore) continue;
    out.push({
      company,
      score,
      scoreHistory: listCompanyScoreHistory(campaignId, company.id),
      aliases: listAliases(company.id),
      signals,
      evidence: listCompanyEvidence(company.id),
      contacts,
    });
  }
  return out.sort((a, b) => b.score.totalScore - a.score.totalScore || a.company.id - b.company.id);
}

export function getCompanyDetailView(campaignId: number, companyId: number, scoringVersion = SCORING_VERSION): RankedCompanyView | undefined {
  const company = getCompany(companyId);
  if (!company || company.campaignId !== campaignId) return undefined;
  const campaign = getCampaign(campaignId);
  if (!campaign) return undefined;
  const metrics = companyMetricsForScoring(campaignId, company);
  const targetVersion = scoringVersion === SCORING_VERSION_V1 ? SCORING_VERSION_V1 : SCORING_VERSION;
  const v1Sigs = listCompanySignals(company.id, { extractionVersion: EXTRACTION_VERSION_V1 });
  const signals = targetVersion === SCORING_VERSION_V1 && v1Sigs.length > 0 ? v1Sigs : metrics.activeSignals;
  const contacts = listGrowthContacts(campaignId, company.id);
  const score = getCompanyScore(campaignId, company.id, targetVersion) ?? persistCompanyScore(
    campaignId,
    company.id,
    computeCompanyScore({
      company,
      config: campaign.config,
      signals,
      contacts,
      scoringVersion: targetVersion,
      brokenSourcesCount: metrics.brokenSourcesCount,
      rejectedSignalsCount: metrics.rejectedSignalsCount,
      corroboratedSignalsCount: metrics.corroboratedSignalsCount,
    }),
  );
  return {
    company,
    score,
    scoreHistory: listCompanyScoreHistory(campaignId, company.id),
    aliases: listAliases(company.id),
    signals,
    evidence: listCompanyEvidence(company.id),
    contacts,
  };
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportCampaignReport(
  campaignId: number,
  format: "csv" | "json" | "markdown",
): { contentType: string; filename: string; body: string } {
  const campaign = getCampaign(campaignId);
  if (!campaign) throw new Error(`Unknown campaign id: ${campaignId}`);
  const ranked = listRankedCompanies(campaignId);

  if (format === "json") {
    const payload = {
      exportedAt: nowIso(),
      campaign,
      scoringVersion: ranked[0]?.score.scoringVersion ?? SCORING_VERSION,
      disclaimer: "Scores reflect documented evidence and ICP fit only; not conversion probability.",
      companies: ranked,
    };
    return {
      contentType: "application/json; charset=utf-8",
      filename: `${campaign.slug}-growth-export.json`,
      body: JSON.stringify(payload, null, 2),
    };
  }

  if (format === "csv") {
    const headers = [
      "company_id", "display_name", "canonical_domain", "origin", "hq_location", "industry",
      "employees_min", "employees_max", "funding_stage", "total_score", "icp_fit",
      "signal_strength", "recency", "evidence_confidence", "decision_maker_verification",
      "valid_signals", "verified_contacts", "source_urls",
    ];
    const lines = [headers.join(",")];
    for (const r of ranked) {
      const validSigs = r.signals.filter(s => s.isValid);
      const verifiedContacts = r.contacts.filter(c => c.verificationStatus === "verified");
      const urls = [...new Set(r.evidence.map(e => e.sourceUrl))].join(" ; ");
      lines.push([
        r.company.id,
        r.company.displayName,
        r.company.canonicalDomain ?? "",
        r.company.origin,
        r.company.hqLocation ?? "",
        r.company.industry ?? "",
        r.company.employeeEstimateMin ?? "",
        r.company.employeeEstimateMax ?? "",
        r.company.fundingStage ?? "",
        r.score.totalScore,
        r.score.icpFit,
        r.score.signalStrength,
        r.score.recency,
        r.score.evidenceConfidence,
        r.score.decisionMakerVerification,
        validSigs.map(s => `${s.signalType}(${s.evidenceStatus})`).join(" ; "),
        verifiedContacts.map(c => `${c.fullName} [${c.roleTitle ?? ""}]`).join(" ; "),
        urls,
      ].map(csvCell).join(","));
    }
    return {
      contentType: "text/csv; charset=utf-8",
      filename: `${campaign.slug}-growth-export.csv`,
      body: lines.join("\n"),
    };
  }

  const md: string[] = [
    `# Growth Intelligence Export — ${campaign.name}`,
    ``,
    `- Campaign slug: \`${campaign.slug}\``,
    `- Exported at: ${nowIso()}`,
    `- Companies ranked: ${ranked.length}`,
    `- Disclaimer: Priority scores reflect ICP fit and documented evidence only, not conversion probability.`,
    ``,
    `| Rank | Company | Origin | Domain | HQ | Stage | Score | ICP | Signals | Recency | Evid | DM |`,
    `|---:|---|---|---|---|---|---:|---:|---:|---:|---:|---:|`,
  ];
  ranked.forEach((r, idx) => {
    md.push(
      `| ${idx + 1} | ${r.company.displayName} | ${r.company.origin} | ${r.company.canonicalDomain ?? "-"} | ${r.company.hqLocation ?? "-"} | ${r.company.fundingStage ?? "-"} | ${r.score.totalScore} | ${r.score.icpFit} | ${r.score.signalStrength} | ${r.score.recency} | ${r.score.evidenceConfidence} | ${r.score.decisionMakerVerification} |`,
    );
  });
  return {
    contentType: "text/markdown; charset=utf-8",
    filename: `${campaign.slug}-growth-export.md`,
    body: md.join("\n") + "\n",
  };
}
