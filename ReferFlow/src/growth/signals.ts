import { growthDb, nowIso, recordAudit, rowToEvidence, rowToSignal } from "./db.js";
import { toIso } from "../text.js";
import type { RawDiscoveredItem } from "./sources.js";
import type { DateState, EvidenceStage, EvidenceStatus, GrowthEvidence, GrowthSignal, GrowthSignalType } from "./types.js";

export const EXTRACTION_VERSION_V1 = "signals-v1";
export const EXTRACTION_VERSION = "signals-v2";

interface SignalPattern {
  type: GrowthSignalType;
  regex: RegExp;
  label: string;
  baseConfidence: number;
  rejectIf?: RegExp;
}

const BOILERPLATE_SEGMENT_RE = /^(?:skip to content|menu|products?\b|solutions?\b|resources?\b|privacy(?:\s+policy)?|terms(?:\s+of\s+service)?|cookie\s+preferences|©\s*\d{4}|all rights reserved|join our team:\s*careers\s+at|explore career opportunities|join the\s+\w+\s+tribe|\+?\d+(?:\.\d+)?s\s+(?:facebook|clarity|bing|linkedin))/i;
const NAV_MENU_CHAIN_RE = /(?:^|\s)-\s*(?:about\s+us|careers|partners|privacy|terms|blog|pricing|security|contact\s+us)(?:\s+-|$)/i;
const COMPLIANCE_BADGE_ONLY_RE = /\b(soc\s*2(?:\s+type\s*(?:ii|i|2|1))?|iso\s*27001|gdpr|hipaa|pci\s*dss|csa\s*star)\b/i;
const CUSTOMER_CASE_STUDY_RE = /\b(deal\s+closed|avg\s+deal\s+size|sales\s+cycle|more\s+sqls|pipeline|win\s+rate|customer\s+stor(?:y|ies)|roi)\b/i;
const INVALIDATION_MARKERS = /\b(retracted|false\s+claim|did\s+not\s+raise|hoax|placeholder|lorem\s+ipsum|rumor\s+only|unconfirmed\s+rumor)\b/i;

const SIGNAL_PATTERNS: SignalPattern[] = [
  {
    type: "funding",
    regex: /\b(?:(?:raised|secured|closed)\s+(?:a\s+|an\s+)?(?:\$\d+(?:\.\d+)?\s*(?:m|million|mn|k|b)?|₹\s*\d+(?:\.\d+)?\s*cr(?:ore)?|pre-?series\s*[a-f]|series\s*[a-f]|seed(?:\s+round)?|funding|financing|round)|(?:pre-?series\s*[a-f]|series\s*[a-f]|seed)\s+(?:funding|round|financing|investment|extension)\b|funding\s+round\s+(?:led|spearheaded)\s+by)\b/i,
    label: "Explicit financing / funding event",
    baseConfidence: 0.9,
    rejectIf: CUSTOMER_CASE_STUDY_RE,
  },
  {
    type: "hiring",
    regex: /\b(?:(?:is\s+|are\s+|actively\s+)?(?:hiring|recruiting|looking\s+for|seeking)\s+(?:a\s+|an\s+|for\s+|our\s+|multiple\s+|the\s+)?(?:[\w-]+\s+){0,3}(?:cfo|chief\s+financial\s+officer|head\s+of\s+finance|finance\s+(?:manager|operations|controller|director|lead)|financial\s+controller|controller|accountant|vp\s+finance|engineer|developer|manager|director|analyst|designer|product|architect|coo|founder)|\d+\s+open\s+(?:roles|positions|jobs)|open\s+(?:roles|positions)\s+(?:in|for|:)\s+[A-Za-z])/i,
    label: "Specific active hiring requirement",
    baseConfidence: 0.85,
  },
  {
    type: "expansion",
    regex: /\b(?:expanding\s+in(?:to)?\s+(?:apac|us|europe|india|southeast\s+asia|uk|singapore|global|[A-Z][a-z]+)|international\s+expansion|global\s+expansion|entered\s+(?:the\s+)?(?:us|europe|apac|southeast\s+asia|uk)\s+market|launch(?:ed|ing)\s+(?:operations\s+)?in\s+[A-Z][a-z]+)\b/i,
    label: "Explicit market or geographic expansion",
    baseConfidence: 0.8,
  },
  {
    type: "new_offices",
    regex: /\b(?:opened\s+(?:a\s+|an\s+|new\s+|[A-Z][a-z]+\s+){0,2}(?:office|hub|center|campus)|opening\s+(?:a\s+)?(?:new\s+)?office|relocated\s+(?:its\s+)?(?:hq|headquarters|office)\s+to|new\s+(?:bengaluru|bangalore|mumbai|us|singapore|hyderabad)\s+office)\b/i,
    label: "Verified office opening / relocation",
    baseConfidence: 0.85,
  },
  {
    type: "leadership_change",
    regex: /\b(?:appointed|named|welcomes?|joined\s+as|hired\s+(?:a\s+)?new)\s+(?:as\s+)?(?:[A-Z][\w-]+\s+){0,3}(?:new\s+)?(?:chief\s+financial\s+officer|cfo|head\s+of\s+finance|vp\s+finance|controller|coo|chief\s+operating\s+officer|vp\s+engineering|cto)\b/i,
    label: "Executive leadership appointment",
    baseConfidence: 0.85,
  },
  {
    type: "operational_growth",
    regex: /\b(?:doubled\s+(?:arr|revenue|headcount|customers)|tripled\s+(?:arr|revenue|headcount|customers)|arr\s+growth\s+of\s+\d+|scaled\s+to\s+\d+|surpassed\s+\d+|(?:named|recognized)\s+(?:as\s+)?(?:a\s+)?leader\s+in\s+(?:the\s+)?(?:forrester|gartner)|forrester\s+wave.{0,45}leader|gartner.{0,45}leader|joins\s+[A-Z][A-Za-z0-9&-]+(?:\s+as\s+a|\s*\.\s*Read|\s+to\s+build)|acquired\s+by\s+[A-Z][A-Za-z0-9&-]+|cross-border\s+payments|multi-currency\s+(?:treasury|spend))\b/i,
    label: "Concrete operational milestone / M&A / scale",
    baseConfidence: 0.8,
    rejectIf: COMPLIANCE_BADGE_ONLY_RE,
  },
];

const MONTHS: Record<string, string> = {
  jan: "01", january: "01", feb: "02", february: "02", mar: "03", march: "03",
  apr: "04", april: "04", may: "05", jun: "06", june: "06", jul: "07", july: "07",
  aug: "08", august: "08", sep: "09", sept: "09", september: "09",
  oct: "10", october: "10", nov: "11", november: "11", dec: "12", december: "12",
};

export function extractApproximateDateFromText(text: string): string | undefined {
  // Strip copyright banners so "© 2026" footers never become publication dates
  const cleaned = text.replace(/(?:©|\(c\)|copyright)\s*20\d{2}/gi, " ");

  const mdy = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s+(20\d{2})\b/i.exec(cleaned);
  if (mdy) {
    const mm = MONTHS[mdy[1].toLowerCase()];
    const dd = mdy[2].padStart(2, "0");
    if (mm) return `${mdy[3]}-${mm}-${dd}T00:00:00.000Z`;
  }

  const iso = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(cleaned);
  if (iso) return toIso(iso[1]) ?? undefined;

  const quarter = /\bQ([1-4])\s+(20\d{2})\b/i.exec(cleaned);
  if (quarter) {
    const startMonth = quarter[1] === "1" ? "01" : quarter[1] === "2" ? "04" : quarter[1] === "3" ? "07" : "10";
    return `${quarter[2]}-${startMonth}-15T00:00:00.000Z`;
  }

  const my = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(20\d{2})\b/i.exec(cleaned);
  if (my) {
    const mm = MONTHS[my[1].toLowerCase()];
    if (mm) return `${my[2]}-${mm}-01T00:00:00.000Z`;
  }

  return undefined;
}

export function resolveSignalDateState(
  publishedAt?: string,
  text?: string,
  nowMs = Date.now(),
): {
  dateState: DateState;
  effectiveDate?: string;
  isHistorical: boolean;
  reason: string;
} {
  if (publishedAt) {
    const parsed = Date.parse(publishedAt);
    if (!Number.isNaN(parsed)) {
      const ageDays = (nowMs - parsed) / 86_400_000;
      const isHistorical = ageDays > 365;
      return {
        dateState: "verified_publication_date",
        effectiveDate: new Date(parsed).toISOString(),
        isHistorical,
        reason: isHistorical
          ? `Verified publication date ${publishedAt.slice(0, 10)} (>365 days old -> historical context)`
          : `Verified publication date ${publishedAt.slice(0, 10)} (${Math.max(0, Math.round(ageDays))} day(s) old)`,
      };
    }
  }

  const approx = text ? extractApproximateDateFromText(text) : undefined;
  if (approx) {
    const parsed = Date.parse(approx);
    if (!Number.isNaN(parsed)) {
      const ageDays = (nowMs - parsed) / 86_400_000;
      const isHistorical = ageDays > 365;
      return {
        dateState: "approximate_publication_date",
        effectiveDate: approx,
        isHistorical,
        reason: isHistorical
          ? `Approximate text date ${approx.slice(0, 10)} (>365 days old -> historical context)`
          : `Approximate text date ${approx.slice(0, 10)} (${Math.max(0, Math.round(ageDays))} day(s) old)`,
      };
    }
  }

  return {
    dateState: "unknown_publication_date",
    effectiveDate: undefined,
    isHistorical: false,
    reason: "Unknown publication date (discoveredAt is never substituted for missing event date)",
  };
}

export function isSignalOutdated(publishedAt?: string, nowMs = Date.now(), text?: string): boolean {
  return resolveSignalDateState(publishedAt, text, nowMs).isHistorical;
}

export function isBoilerplateSegment(segment: string): boolean {
  const s = segment.trim();
  if (!s) return true;
  if (s.length < 18 && !extractApproximateDateFromText(s)) return true;
  if (BOILERPLATE_SEGMENT_RE.test(s)) return true;
  if (NAV_MENU_CHAIN_RE.test(s)) return true;
  // Pure link/menu cluster with high dash density and few verbs
  const dashes = (s.match(/\s[-|•]\s/g) ?? []).length;
  if (dashes >= 4 && !/\b(raised|secured|hiring|expanded|opened|appointed|joins)\b/i.test(s)) return true;
  return false;
}

function segmentTextForSignals(text: string): string[] {
  const raw = text
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map(s => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return raw.filter(seg => !isBoilerplateSegment(seg));
}

export function determineEvidenceStatus(
  item: RawDiscoveredItem,
  authorDomain?: string,
  opts: { sourceHttpStatus?: number; hasValidSignal?: boolean } = {},
): { status: EvidenceStatus; stage: EvidenceStage } {
  if (INVALIDATION_MARKERS.test(item.text) || !item.excerpt.trim()) {
    return { status: "invalidated", stage: "claim_rejected" };
  }
  if (item.origin === "fixture") {
    return { status: "unverified", stage: "needs_manual_review" };
  }
  if (opts.sourceHttpStatus != null && opts.sourceHttpStatus >= 400) {
    return { status: "unverified", stage: "needs_manual_review" };
  }
  const srcHost = (() => {
    try { return new URL(item.canonicalUrl).hostname.toLowerCase().replace(/^www\./, ""); } catch { return undefined; }
  })();
  const sameOwnerDomain = !!(authorDomain && srcHost && (srcHost === authorDomain || srcHost.endsWith(`.${authorDomain}`)));
  const isFetchedWeb = item.origin === "discovered" && item.rawMetadata?.sourceType !== "csv_import" && item.rawMetadata?.sourceType !== "json_import";
  const explicitlyVerified = item.rawMetadata?.verifiedSource === true || item.rawMetadata?.evidenceStatus === "verified_fact";

  // Imported secondary summaries cannot self-certify as verified_fact unless explicitly verified
  if (item.origin === "imported" && !explicitlyVerified) {
    return {
      status: opts.hasValidSignal ? "hypothesis" : "unverified",
      stage: "needs_manual_review",
    };
  }
  if ((sameOwnerDomain && isFetchedWeb) || explicitlyVerified) {
    return {
      status: "verified_fact",
      stage: opts.hasValidSignal ? "claim_extracted" : "source_fetched",
    };
  }
  if (item.rawMetadata?.evidenceStatus === "hypothesis") {
    return { status: "hypothesis", stage: "needs_manual_review" };
  }
  return { status: "unverified", stage: "needs_manual_review" };
}

/**
 * Guard: an LLM claim must never independently self-upgrade to `verified_fact`.
 */
export function reviewEvidenceStatus(
  evidenceId: number,
  nextStatus: EvidenceStatus,
  actor: string,
  reason?: string,
): GrowthEvidence {
  if (actor.toLowerCase().includes("llm") && nextStatus === "verified_fact") {
    throw new Error("Policy violation: an LLM cannot independently mark a claim as verified_fact");
  }
  const d = growthDb();
  const existing = d.prepare("SELECT * FROM growth_evidence WHERE id = ?").get(evidenceId) as Record<string, any> | undefined;
  if (!existing) throw new Error(`Unknown evidence id: ${evidenceId}`);

  d.prepare("UPDATE growth_evidence SET evidence_status = ? WHERE id = ?").run(nextStatus, evidenceId);
  const valid = nextStatus === "invalidated" ? 0 : 1;
  d.prepare("UPDATE growth_signals SET evidence_status = ?, is_valid = ?, validation_notes = COALESCE(?, validation_notes) WHERE evidence_id = ?")
    .run(nextStatus, valid, reason ?? null, evidenceId);

  recordAudit({
    campaignId: Number(existing.campaign_id),
    entityType: "evidence",
    entityId: evidenceId,
    action: "review_evidence_status",
    actor,
    details: { previousStatus: existing.evidence_status, nextStatus, reason },
  });
  return rowToEvidence(d.prepare("SELECT * FROM growth_evidence WHERE id = ?").get(evidenceId) as Record<string, any>);
}

export function extractSignalCandidates(item: RawDiscoveredItem): Array<{
  signalType: GrowthSignalType;
  summary: string;
  matchedSegment: string;
  confidence: number;
  dateState: DateState;
  effectivePublishedAt?: string;
  isHistorical: boolean;
}> {
  if (INVALIDATION_MARKERS.test(item.text)) {
    // Preserve extraction candidate trace so persistence marks is_valid=0 invalidated claim
    return [{
      signalType: "funding",
      summary: `Invalidated claim marker detected in text`,
      matchedSegment: item.excerpt.slice(0, 220),
      confidence: 0,
      dateState: resolveSignalDateState(item.publishedAt, item.text).dateState,
      effectivePublishedAt: item.publishedAt,
      isHistorical: false,
    }];
  }

  const segments = segmentTextForSignals(item.text);
  const out: Array<{
    signalType: GrowthSignalType;
    summary: string;
    matchedSegment: string;
    confidence: number;
    dateState: DateState;
    effectivePublishedAt?: string;
    isHistorical: boolean;
  }> = [];

  for (const p of SIGNAL_PATTERNS) {
    let matchedSeg: string | undefined;
    let nextSeg = "";
    let matchText = "";
    for (let i = 0; i < segments.length; i++) {
      const rawSeg = segments[i];
      const next = segments[i + 1] ?? "";
      const seg = /^read\s+the\s+announcement/i.test(next) ? `${rawSeg} ${next}` : rawSeg;
      if (p.rejectIf && p.rejectIf.test(seg)) continue;
      // Reject compliance-only operational blurbs even if mixed with general words
      if (p.type === "operational_growth" && COMPLIANCE_BADGE_ONLY_RE.test(seg) && !/\b(doubled|tripled|forrester|gartner|joins|acquired)\b/i.test(seg)) {
        continue;
      }
      const m = p.regex.exec(seg);
      if (m) {
        matchedSeg = seg.slice(0, 220);
        nextSeg = next;
        matchText = m[0];
        break;
      }
    }
    if (!matchedSeg) continue;
    const dateInfo = resolveSignalDateState(item.publishedAt, `${matchedSeg} ${nextSeg} ${item.excerpt}`);
    out.push({
      signalType: p.type,
      summary: `${p.label}: "${matchText}" — ${matchedSeg}`,
      matchedSegment: matchedSeg,
      confidence: p.baseConfidence,
      dateState: dateInfo.dateState,
      effectivePublishedAt: dateInfo.effectiveDate,
      isHistorical: dateInfo.isHistorical,
    });
  }
  return out;
}

/** Audit a legacy signals-v1 signal against signals-v2 rules without mutating v1 history. */
export function evaluateV1SignalAgainstV2(sig: GrowthSignal): {
  verdict: "retained" | "rejected" | "downgraded_historical" | "needs_manual_review";
  reason: string;
} {
  if (!sig.isValid || sig.evidenceStatus === "invalidated") {
    return { verdict: "rejected", reason: "Claim already invalidated" };
  }
  const summary = sig.summary ?? "";
  if (sig.signalType === "hiring" && (NAV_MENU_CHAIN_RE.test(summary) || /"Careers"/i.test(summary) || /"Join Our Team"/i.test(summary))) {
    return { verdict: "rejected", reason: "Generic Careers navbar link or intro copy does not establish active role hiring" };
  }
  if (sig.signalType === "operational_growth" && COMPLIANCE_BADGE_ONLY_RE.test(summary) && !/\b(forrester|gartner|joins|acquired|doubled)\b/i.test(summary)) {
    return { verdict: "rejected", reason: "Compliance badge (SOC 2 / ISO 27001 / GDPR) alone is not operational growth" };
  }
  if (sig.signalType === "operational_growth" && /"enterprise customers"/i.test(summary) && !/\b(doubled|tripled|scaled to)\b/i.test(summary)) {
    return { verdict: "rejected", reason: "Incidental 'enterprise customers' phrase in employee bio is not operational growth" };
  }
  if (sig.signalType === "funding" && CUSTOMER_CASE_STUDY_RE.test(summary)) {
    return { verdict: "rejected", reason: "Customer sales story ('deal closed') falsely triggered funding regex" };
  }
  if (sig.signalType === "new_offices" && /"headquartered in/i.test(summary)) {
    return { verdict: "rejected", reason: "Static 'headquartered in ...' bio statement is not a new office opening" };
  }
  const dateInfo = resolveSignalDateState(sig.publishedAt, `${sig.summary} ${sig.excerpt}`);
  if (dateInfo.isHistorical) {
    return { verdict: "downgraded_historical", reason: dateInfo.reason };
  }
  if (dateInfo.dateState === "unknown_publication_date") {
    return { verdict: "needs_manual_review", reason: "Missing publication date; secondary or undated mention requires corroboration" };
  }
  return { verdict: "retained", reason: "Valid contextual signal with verifiable/approximate date" };
}

/**
 * Persist evidence and extracted business signals idempotently with full provenance.
 */
export function persistEvidenceAndSignals(input: {
  campaignId: number;
  companyId: number;
  sourceId?: number;
  companyDomain?: string;
  item: RawDiscoveredItem;
  extractionVersion?: string;
  sourceHttpStatus?: number;
  nowMs?: number;
}): { evidence: GrowthEvidence; evidenceCreated: boolean; signalsCreated: number; signals: GrowthSignal[] } {
  const d = growthDb();
  const discoveredAt = nowIso();
  const item = input.item;
  const version = input.extractionVersion ?? EXTRACTION_VERSION;
  const candidates = extractSignalCandidates(item);
  const { status, stage } = determineEvidenceStatus(item, input.companyDomain, {
    sourceHttpStatus: input.sourceHttpStatus,
    hasValidSignal: candidates.length > 0 && !INVALIDATION_MARKERS.test(item.text),
  });
  const evDate = resolveSignalDateState(item.publishedAt, item.text, input.nowMs);
  const metaWithProvenance: Record<string, unknown> = {
    ...(item.rawMetadata ?? {}),
    dateState: evDate.dateState,
    dateReason: evDate.reason,
    evidenceStage: stage,
    sourceHttpStatus: input.sourceHttpStatus ?? (item.origin === "imported" ? undefined : 200),
  };

  let evidenceRow = d.prepare(
    "SELECT * FROM growth_evidence WHERE campaign_id = ? AND canonical_url = ? AND content_hash = ? AND extraction_version = ?",
  ).get(input.campaignId, item.canonicalUrl, item.contentHash, version) as Record<string, any> | undefined;

  let evidenceCreated = false;
  if (!evidenceRow) {
    const ins = d.prepare(`
      INSERT INTO growth_evidence (
        campaign_id, company_id, source_id, source_url, canonical_url, title, excerpt,
        published_at, discovered_at, evidence_status, extraction_version, origin,
        content_hash, raw_metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.campaignId,
      input.companyId,
      input.sourceId ?? null,
      item.sourceUrl,
      item.canonicalUrl,
      item.title ?? null,
      item.excerpt || "(empty excerpt)",
      evDate.effectiveDate ?? item.publishedAt ?? null,
      discoveredAt,
      status,
      version,
      item.origin,
      item.contentHash,
      JSON.stringify(metaWithProvenance),
      discoveredAt,
    );
    evidenceCreated = true;
    evidenceRow = d.prepare("SELECT * FROM growth_evidence WHERE id = ?").get(ins.lastInsertRowid) as Record<string, any>;
  }

  const evidence = rowToEvidence(evidenceRow);
  const signals: GrowthSignal[] = [];
  let signalsCreated = 0;

  // Never emit valid signals from HTTP 404 / error sources
  if (input.sourceHttpStatus != null && input.sourceHttpStatus >= 400) {
    return { evidence, evidenceCreated, signalsCreated: 0, signals: [] };
  }

  for (const c of candidates) {
    const existingSig = d.prepare(
      "SELECT * FROM growth_signals WHERE company_id = ? AND evidence_id = ? AND signal_type = ?",
    ).get(input.companyId, evidence.id, c.signalType) as Record<string, any> | undefined;
    if (existingSig) {
      signals.push(rowToSignal(existingSig));
      continue;
    }

    const isValid = status !== "invalidated" ? 1 : 0;
    const notes = status === "invalidated"
      ? "Invalidated claim marker detected during extraction"
      : `${c.dateState}${c.isHistorical ? "; historical context (>365 days)" : ""}; stage=${stage}`;

    const r = d.prepare(`
      INSERT INTO growth_signals (
        campaign_id, company_id, evidence_id, signal_type, summary, excerpt, source_url,
        published_at, discovered_at, evidence_status, extraction_version, confidence,
        is_outdated, is_valid, validation_notes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.campaignId,
      input.companyId,
      evidence.id,
      c.signalType,
      c.summary,
      c.matchedSegment || evidence.excerpt,
      evidence.sourceUrl,
      c.effectivePublishedAt ?? null,
      evidence.discoveredAt,
      status,
      version,
      c.confidence,
      c.isHistorical ? 1 : 0,
      isValid,
      notes,
      discoveredAt,
    );
    signalsCreated++;
    signals.push(rowToSignal(d.prepare("SELECT * FROM growth_signals WHERE id = ?").get(r.lastInsertRowid) as Record<string, any>));
  }

  return { evidence, evidenceCreated, signalsCreated, signals };
}

export function listCompanySignals(companyId: number, opts: { extractionVersion?: string } = {}): GrowthSignal[] {
  const d = growthDb();
  const rows = (opts.extractionVersion
    ? d.prepare(
        "SELECT * FROM growth_signals WHERE company_id = ? AND extraction_version = ? ORDER BY COALESCE(published_at, discovered_at) DESC, id DESC",
      ).all(companyId, opts.extractionVersion)
    : d.prepare(
        "SELECT * FROM growth_signals WHERE company_id = ? ORDER BY COALESCE(published_at, discovered_at) DESC, id DESC",
      ).all(companyId)) as Record<string, any>[];
  return rows.map(rowToSignal);
}

export function listCompanyEvidence(companyId: number, opts: { extractionVersion?: string } = {}): GrowthEvidence[] {
  const d = growthDb();
  const rows = (opts.extractionVersion
    ? d.prepare("SELECT * FROM growth_evidence WHERE company_id = ? AND extraction_version = ? ORDER BY id DESC").all(companyId, opts.extractionVersion)
    : d.prepare("SELECT * FROM growth_evidence WHERE company_id = ? ORDER BY id DESC").all(companyId)) as Record<string, any>[];
  return rows.map(rowToEvidence);
}
