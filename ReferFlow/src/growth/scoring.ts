import { growthDb, nowIso, rowToScore } from "./db.js";
import { resolveSignalDateState } from "./signals.js";
import type {
  GrowthCampaignConfig,
  GrowthCompany,
  GrowthCompanyScore,
  GrowthContact,
  GrowthScoreBreakdown,
  GrowthSignal,
  ScorePenalty,
} from "./types.js";

export const SCORING_VERSION_V1 = "growth-v1";
export const SCORING_VERSION_V2 = "growth-v2";
export const SCORING_VERSION = SCORING_VERSION_V2;

const DEFAULT_WEIGHTS: Record<string, number> = {
  funding: 8,
  hiring: 7,
  expansion: 6,
  new_offices: 5,
  leadership_change: 6,
  operational_growth: 5,
};

function overlapRange(aMin?: number, aMax?: number, bMin?: number, bMax?: number): boolean {
  if (aMin == null && aMax == null) return false;
  if (bMin == null && bMax == null) return true;
  const loA = aMin ?? aMax!;
  const hiA = aMax ?? aMin!;
  const loB = bMin ?? 0;
  const hiB = bMax ?? Number.POSITIVE_INFINITY;
  return loA <= hiB && hiA >= loB;
}

function effectiveContactClass(c: GrowthContact): NonNullable<GrowthContact["contactClass"]> {
  if (c.contactClass) return c.contactClass;
  if (c.verificationStatus !== "verified") return "unknown_or_unverified";
  const t = `${c.roleTitle ?? ""} ${c.roleCategory ?? ""}`.toLowerCase();
  if (/\b(cfo|chief financial officer|head of finance|vp finance|director of finance|finance director|finance operations|finops|financial controller|controller|accounts payable)\b/.test(t)) {
    return "finance_decision_maker";
  }
  if (/\b(coo|chief operating officer|head of operations|vp operations)\b/.test(t)) {
    return "operations_stakeholder";
  }
  if (/\b(co-?founder|founder|ceo|chief executive)\b/.test(t)) {
    return "company_leadership";
  }
  return "unknown_or_unverified";
}

function isFinanceTitle(c: GrowthContact): boolean {
  const t = `${c.roleTitle ?? ""} ${c.roleCategory ?? ""}`.toLowerCase();
  return /\b(cfo|chief financial officer|head of finance|vp finance|director of finance|finance director|finance operations|finops|financial controller|controller|accounts payable)\b/.test(t);
}

/**
 * Pure deterministic scoring function.
 * Supports SCORING_VERSION_V2 ("growth-v2", default) and SCORING_VERSION_V1 ("growth-v1", legacy replay).
 * Identical inputs + scoringVersion + nowMs always yield identical breakdowns.
 */
export function computeCompanyScore(input: {
  company: GrowthCompany;
  config: GrowthCampaignConfig;
  signals: GrowthSignal[];
  contacts: GrowthContact[];
  scoringVersion?: string;
  brokenSourcesCount?: number;
  rejectedSignalsCount?: number;
  corroboratedSignalsCount?: number;
  nowMs?: number;
}): GrowthScoreBreakdown {
  const version = input.scoringVersion === SCORING_VERSION_V1 ? SCORING_VERSION_V1 : SCORING_VERSION_V2;
  if (version === SCORING_VERSION_V1) {
    return computeCompanyScoreV1(input);
  }
  return computeCompanyScoreV2(input);
}

function computeCompanyScoreV2(input: {
  company: GrowthCompany;
  config: GrowthCampaignConfig;
  signals: GrowthSignal[];
  contacts: GrowthContact[];
  brokenSourcesCount?: number;
  rejectedSignalsCount?: number;
  corroboratedSignalsCount?: number;
  nowMs?: number;
}): GrowthScoreBreakdown {
  const { company, config, signals, contacts } = input;
  const nowMs = input.nowMs ?? Date.now();
  const brokenSourcesCount = input.brokenSourcesCount ?? 0;
  const rejectedSignalsCount = input.rejectedSignalsCount ?? 0;
  const reasons: string[] = [];
  const penalties: ScorePenalty[] = [];
  const disclaimers: string[] = [
    `Priority score (${SCORING_VERSION_V2}) measures ICP fit, verifiable evidence quality, date recency, and contact relevance only — NOT conversion probability.`,
  ];

  const excluded = (config.excludedDomains ?? []).some(d => company.canonicalDomain?.includes(d.toLowerCase()));
  if (excluded) {
    return {
      scoringVersion: SCORING_VERSION_V2,
      icpFit: 0,
      signalStrength: 0,
      recency: 0,
      evidenceConfidence: 0,
      decisionMakerVerification: 0,
      totalScore: 0,
      penalties: [],
      recencyReason: "Company excluded by campaign domain filter",
      signalDateSummary: { currentCount: 0, historicalCount: 0, unknownDateCount: 0 },
      reasons: ["Company domain is in campaign excludedDomains"],
      disclaimers,
    };
  }

  // 1. ICP Fit (0..30)
  let icpFit = 0;
  const hqLow = (company.hqLocation ?? "").toLowerCase();
  const regions = (config.targetRegions ?? []).map(r => r.toLowerCase());
  if (regions.length && regions.some(r => hqLow.includes(r))) {
    icpFit += 9;
    reasons.push(`HQ matches target region (${company.hqLocation})`);
  }
  const indLow = (company.industry ?? "").toLowerCase();
  const inds = (config.industries ?? []).map(i => i.toLowerCase());
  if (inds.length && inds.some(i => indLow.includes(i) || (i.includes(indLow) && indLow))) {
    icpFit += 8;
    reasons.push(`Industry matches target ICP (${company.industry})`);
  }
  if (overlapRange(company.employeeEstimateMin, company.employeeEstimateMax, config.employeeMin, config.employeeMax)) {
    icpFit += 7;
    reasons.push(`Headcount estimate aligns with target band (${company.employeeEstimateMin ?? "?"}-${company.employeeEstimateMax ?? "?"})`);
  }
  if (config.stageHypothesis && company.fundingStage) {
    if (/seed|pre-?series|series\s*[ab]\b/i.test(company.fundingStage.toLowerCase())) {
      icpFit += 6;
      reasons.push(`Funding stage (${company.fundingStage}) aligns with hypothesis (${config.stageHypothesis})`);
    }
  }
  icpFit = Math.min(30, Math.round(icpFit * 10) / 10);

  // Separate valid signals from invalid / rejected signals
  const validSignals = signals.filter(s => s.isValid && s.evidenceStatus !== "invalidated");
  const invalidSignals = signals.filter(s => !s.isValid || s.evidenceStatus === "invalidated");

  // Resolve explicit date state for each valid signal (NEVER substituting discoveredAt)
  let currentCount = 0;
  let historicalCount = 0;
  let unknownDateCount = 0;
  const resolvedDates = validSignals.map(s => {
    const info = resolveSignalDateState(s.publishedAt, `${s.summary} ${s.excerpt}`, nowMs);
    if (info.dateState === "unknown_publication_date") unknownDateCount++;
    else if (info.isHistorical) historicalCount++;
    else currentCount++;
    return { signal: s, info };
  });

  // 2. Buying Signal Strength (0..25)
  const byType = new Map<string, Array<{ signal: GrowthSignal; info: ReturnType<typeof resolveSignalDateState> }>>();
  for (const item of resolvedDates) {
    const arr = byType.get(item.signal.signalType) ?? [];
    arr.push(item);
    byType.set(item.signal.signalType, arr);
  }
  let signalStrength = 0;
  const weights: Record<string, number | undefined> = { ...DEFAULT_WEIGHTS, ...(config.signalWeights ?? {}) };
  for (const [type, list] of [...byType.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const base = (weights[type] ?? 5) * 0.85;
    const hasCurrentVerified = list.some(x => !x.info.isHistorical && x.info.dateState === "verified_publication_date" && x.signal.evidenceStatus === "verified_fact");
    const hasCurrent = list.some(x => !x.info.isHistorical && x.info.dateState !== "unknown_publication_date");
    const hasUnknownDateOnly = list.every(x => x.info.dateState === "unknown_publication_date");
    const qualityMult = hasCurrentVerified ? 1.0 : hasCurrent ? 0.8 : hasUnknownDateOnly ? 0.45 : 0.30; // historical context capped at 0.30x
    const repeatFactor = Math.min(1.2, 1 + (list.length - 1) * 0.1);
    signalStrength += base * qualityMult * repeatFactor;
  }
  signalStrength = Math.min(25, Math.round(signalStrength * 10) / 10);
  if (byType.size > 0) {
    reasons.push(`Valid signals (${byType.size} type(s)): ${[...byType.keys()].sort().join(", ")} [current=${currentCount}, historical=${historicalCount}, unknown_date=${unknownDateCount}]`);
  } else {
    reasons.push("No valid non-generic buying signals remain after filtering");
  }

  // 3. Recency (0..15) — strict date state enforcement; discoveredAt is NEVER used
  let recency = 0;
  let recencyReason = "No valid signals available; recency = 0";
  const currentDated = resolvedDates
    .filter(x => x.info.dateState !== "unknown_publication_date" && !x.info.isHistorical && x.info.effectiveDate)
    .map(x => ({
      ts: Date.parse(x.info.effectiveDate!),
      state: x.info.dateState,
      reason: x.info.reason,
    }))
    .filter(x => !Number.isNaN(x.ts))
    .sort((a, b) => b.ts - a.ts);

  if (currentDated.length > 0) {
    const newest = currentDated[0];
    const ageDays = Math.max(0, (nowMs - newest.ts) / 86_400_000);
    const verifiedPts = ageDays <= 30 ? 15 : ageDays <= 90 ? 12 : ageDays <= 180 ? 8 : ageDays <= 365 ? 4 : 0;
    const approxPts = ageDays <= 30 ? 11 : ageDays <= 90 ? 9 : ageDays <= 180 ? 6 : ageDays <= 365 ? 3 : 0;
    recency = newest.state === "verified_publication_date" ? verifiedPts : approxPts;
    recencyReason = `Newest current signal: ${Math.round(ageDays)} day(s) old (${newest.state})`;
    reasons.push(recencyReason);
  } else if (historicalCount > 0) {
    recency = 0;
    recencyReason = `All dated signals (${historicalCount}) are >365 days old (historical context only; recency = 0)`;
    reasons.push(recencyReason);
  } else if (unknownDateCount > 0) {
    recency = 0;
    recencyReason = `All valid signals (${unknownDateCount}) have unknown_publication_date (discoveredAt excluded; recency = 0)`;
    reasons.push(recencyReason);
  }

  // 4. Evidence Quality / Confidence (0..15)
  let evidenceConfidence = 0;
  const verifiedFacts = validSignals.filter(s => s.evidenceStatus === "verified_fact").length;
  const distinctDomains = new Set(
    validSignals.map(s => {
      try { return new URL(s.sourceUrl).hostname.toLowerCase().replace(/^www\./, ""); } catch { return s.sourceUrl; }
    }),
  ).size;
  const distinctTypesFromFetched = validSignals.filter(s => s.evidenceStatus === "verified_fact").length;
  const corroborated = (input.corroboratedSignalsCount ?? 0) > 0 || (distinctDomains >= 2 && verifiedFacts >= 1) || (distinctTypesFromFetched >= 1 && validSignals.some(s => s.evidenceStatus !== "verified_fact"));

  if (validSignals.length === 0) {
    evidenceConfidence = 0;
    disclaimers.push("Zero valid evidence signals; manual research required before outreach.");
  } else if (verifiedFacts > 0 && corroborated) {
    evidenceConfidence = Math.min(15, 10 + Math.min(5, verifiedFacts));
    reasons.push(`Corroborated evidence (${verifiedFacts} verified_fact signal(s))`);
  } else if (verifiedFacts > 0) {
    evidenceConfidence = Math.min(10, 6 + verifiedFacts);
    reasons.push(`Single-source verified_fact evidence (${verifiedFacts} signal(s); needs corroboration)`);
  } else {
    evidenceConfidence = Math.min(5, 2 + validSignals.length);
    disclaimers.push("Only hypothesis/unverified secondary evidence exists; manual verification required before outreach.");
  }

  // 5. Decision-Maker Relevance & Verification (0..15)
  let decisionMakerVerification = 0;
  const verifiedFinance = contacts.filter(c => effectiveContactClass(c) === "finance_decision_maker");
  const verifiedOps = contacts.filter(c => effectiveContactClass(c) === "operations_stakeholder");
  const verifiedLeadership = contacts.filter(c => effectiveContactClass(c) === "company_leadership");
  const unverifiedOrReview = contacts.filter(c => c.verificationStatus !== "verified" && c.verificationStatus !== "rejected");

  const smallTeam = company.employeeEstimateMax != null ? company.employeeEstimateMax <= 80 : false;

  if (verifiedFinance.length > 0) {
    decisionMakerVerification = 15;
    reasons.push(`${verifiedFinance.length} verified finance decision-maker (${verifiedFinance[0].fullName}, ${verifiedFinance[0].roleTitle ?? verifiedFinance[0].roleCategory})`);
  } else if (verifiedOps.length > 0) {
    decisionMakerVerification = 7;
    reasons.push(`${verifiedOps.length} verified operations stakeholder (${verifiedOps[0].fullName}, ${verifiedOps[0].roleTitle ?? "COO"}) — not auto-classified as Finance DM`);
  } else if (verifiedLeadership.length > 0) {
    decisionMakerVerification = smallTeam ? 7 : 4;
    reasons.push(`${verifiedLeadership.length} verified company leadership contact (${verifiedLeadership[0].fullName}; ${smallTeam ? "<=80 emp Seed sponsor" : ">80 emp executive sponsor only — Finance DM missing"})`);
  } else if (unverifiedOrReview.some(c => isFinanceTitle(c))) {
    decisionMakerVerification = 2;
    reasons.push(`Finance-titled contact (${unverifiedOrReview.find(isFinanceTitle)!.fullName}) requires manual source verification (needs_review)`);
  } else if (unverifiedOrReview.length > 0) {
    decisionMakerVerification = 1;
    reasons.push(`${unverifiedOrReview.length} contact(s) require source verification (needs_review); Finance DM missing`);
  } else {
    disclaimers.push("No verified contact recorded; decisionMakerVerification = 0.");
  }

  // 6. Explicit Penalties for Weak / Broken / Conflicting Intelligence
  if (invalidSignals.length > 0 || rejectedSignalsCount > 0) {
    const pts = invalidSignals.length > 0 ? 4 : Math.min(4, rejectedSignalsCount);
    penalties.push({
      code: "INVALID_OR_REJECTED_SIGNALS",
      points: pts,
      reason: `${invalidSignals.length} invalidated + ${rejectedSignalsCount} rejected noisy/false-positive signal(s) detected`,
    });
  }
  if (validSignals.length > 0 && currentCount === 0 && historicalCount === 0) {
    penalties.push({
      code: "UNKNOWN_PUBLICATION_DATES",
      points: 4,
      reason: "All valid signals lack verifiable or approximate publication dates",
    });
  }
  if (brokenSourcesCount > 0) {
    penalties.push({
      code: "BROKEN_SOURCE_PAGES",
      points: 5,
      reason: `${brokenSourcesCount} registered source URL(s) returned HTTP errors (e.g. 404)`,
    });
  }
  if (verifiedFinance.length === 0 && unverifiedOrReview.length > 0) {
    penalties.push({
      code: "UNVERIFIED_CONTACTS",
      points: 3,
      reason: `${unverifiedOrReview.length} contact(s) unverified/needs_review and no verified Finance decision-maker`,
    });
  }
  if (validSignals.length > 0 && verifiedFacts === 0) {
    penalties.push({
      code: "UNCORROBORATED_GENERIC_EVIDENCE",
      points: 4,
      reason: "No first-party verified_fact signals backing claims (secondary import/hypothesis only)",
    });
  }
  if (company.conflictFlags.length > 0) {
    penalties.push({
      code: "COMPANY_CONFLICTS",
      points: 6,
      reason: `Entity conflict(s) require resolution: ${company.conflictFlags.join("; ")}`,
    });
  }

  const rawSum = icpFit + signalStrength + recency + evidenceConfidence + decisionMakerVerification;
  const penaltySum = penalties.reduce((acc, p) => acc + p.points, 0);
  let totalScore = Math.max(0, Math.min(100, Math.round((rawSum - penaltySum) * 10) / 10));

  // Hard integrity caps: ICP alone cannot create a high score without corroborated/valid buying triggers
  if (validSignals.length === 0 && totalScore > 45) {
    totalScore = 45;
    reasons.push("Score capped at 45: ICP fit alone cannot produce a high score when 0 valid buying signals exist");
  } else if (currentCount === 0 && verifiedFinance.length === 0 && totalScore > 62) {
    totalScore = 62;
    reasons.push("Score capped at 62: no current (<365d) buying signal and no verified Finance decision-maker");
  }

  for (const p of penalties) {
    reasons.push(`Penalty [-${p.points}] ${p.code}: ${p.reason}`);
  }

  return {
    scoringVersion: SCORING_VERSION_V2,
    icpFit,
    signalStrength,
    recency,
    evidenceConfidence,
    decisionMakerVerification,
    totalScore,
    penalties,
    recencyReason,
    signalDateSummary: { currentCount, historicalCount, unknownDateCount },
    reasons,
    disclaimers,
  };
}

function computeCompanyScoreV1(input: {
  company: GrowthCompany;
  config: GrowthCampaignConfig;
  signals: GrowthSignal[];
  contacts: GrowthContact[];
  nowMs?: number;
}): GrowthScoreBreakdown {
  const { company, config, signals, contacts } = input;
  const nowMs = input.nowMs ?? Date.now();
  const reasons: string[] = [];
  const disclaimers: string[] = [
    `Priority score (${SCORING_VERSION_V1}) measures ICP fit and signal evidence only — NOT conversion probability.`,
  ];

  const excluded = (config.excludedDomains ?? []).some(d => company.canonicalDomain?.includes(d.toLowerCase()));
  if (excluded) {
    return {
      scoringVersion: SCORING_VERSION_V1,
      icpFit: 0, signalStrength: 0, recency: 0, evidenceConfidence: 0, decisionMakerVerification: 0, totalScore: 0,
      reasons: ["Company domain is in campaign excludedDomains"],
      disclaimers,
    };
  }

  let icpFit = 0;
  const hqLow = (company.hqLocation ?? "").toLowerCase();
  const regions = (config.targetRegions ?? []).map(r => r.toLowerCase());
  if (regions.length && regions.some(r => hqLow.includes(r))) { icpFit += 10; reasons.push(`HQ matches target region (${company.hqLocation})`); }
  const indLow = (company.industry ?? "").toLowerCase();
  const inds = (config.industries ?? []).map(i => i.toLowerCase());
  if (inds.length && inds.some(i => indLow.includes(i) || (i.includes(indLow) && indLow))) { icpFit += 10; reasons.push(`Industry matches target ICP (${company.industry})`); }
  if (overlapRange(company.employeeEstimateMin, company.employeeEstimateMax, config.employeeMin, config.employeeMax)) {
    icpFit += 8; reasons.push(`Headcount estimate aligns with target band (${company.employeeEstimateMin ?? "?"}-${company.employeeEstimateMax ?? "?"})`);
  }
  if (config.stageHypothesis && company.fundingStage && /seed|pre-?series|series\s*[ab]\b/i.test(company.fundingStage.toLowerCase())) {
    icpFit += 7; reasons.push(`Funding stage (${company.fundingStage}) aligns with hypothesis (${config.stageHypothesis})`);
  }
  icpFit = Math.min(35, Math.round(icpFit * 10) / 10);

  const validSignals = signals.filter(s => s.isValid && s.evidenceStatus !== "invalidated");
  const byType = new Map<string, GrowthSignal[]>();
  for (const s of validSignals) {
    const arr = byType.get(s.signalType) ?? [];
    arr.push(s);
    byType.set(s.signalType, arr);
  }
  let signalStrength = 0;
  const weights: Record<string, number | undefined> = { ...DEFAULT_WEIGHTS, ...(config.signalWeights ?? {}) };
  for (const [type, list] of [...byType.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const base = weights[type] ?? 5;
    const freshBonus = list.some(s => !s.isOutdated) ? 1 : 0.35;
    const repeatFactor = Math.min(1.35, 1 + (list.length - 1) * 0.15);
    signalStrength += base * freshBonus * repeatFactor;
  }
  signalStrength = Math.min(30, Math.round(signalStrength * 10) / 10);
  if (byType.size > 0) reasons.push(`Active valid signals: ${[...byType.keys()].sort().join(", ")}`);

  let recency = 0;
  const freshDates = validSignals.filter(s => !s.isOutdated).map(s => Date.parse(s.publishedAt ?? s.discoveredAt)).filter(n => !Number.isNaN(n)).sort((a, b) => b - a);
  if (freshDates.length > 0) {
    const newestAgeDays = (nowMs - freshDates[0]) / 86_400_000;
    recency = newestAgeDays <= 30 ? 15 : newestAgeDays <= 90 ? 11 : newestAgeDays <= 180 ? 7 : newestAgeDays <= 365 ? 3 : 0;
    reasons.push(`Newest valid signal age: ${Math.max(0, Math.round(newestAgeDays))} day(s)`);
  } else if (validSignals.length > 0) {
    reasons.push("All valid signals are outdated (>365 days); recency = 0");
  }

  let evidenceConfidence = 0;
  const verifiedFacts = validSignals.filter(s => s.evidenceStatus === "verified_fact").length;
  const hypotheses = validSignals.filter(s => s.evidenceStatus === "hypothesis" || s.evidenceStatus === "unverified").length;
  if (verifiedFacts > 0) { evidenceConfidence = Math.min(10, 5 + verifiedFacts * 2); reasons.push(`${verifiedFacts} verified-fact signal(s) backing score`); }
  else if (hypotheses > 0) { evidenceConfidence = Math.min(4, 2 + hypotheses); disclaimers.push("Only unverified/hypothesis evidence exists; manual verification required before outreach."); }

  let decisionMakerVerification = 0;
  const verifiedContacts = contacts.filter(c => c.verificationStatus === "verified");
  if (verifiedContacts.length > 0) {
    const targetRoles = (config.targetRoles ?? []).map(r => r.toLowerCase());
    const roleMatch = verifiedContacts.some(c => {
      const title = `${c.roleTitle ?? ""} ${c.roleCategory ?? ""}`.toLowerCase();
      return targetRoles.some(r => title.includes(r));
    });
    decisionMakerVerification = roleMatch ? 10 : 6;
    reasons.push(`${verifiedContacts.length} verified contact(s) (${roleMatch ? "matches target decision-maker role" : "non-target role"})`);
  } else if (contacts.length > 0) {
    disclaimers.push(`${contacts.length} contact(s) recorded but none verified; decisionMakerVerification = 0.`);
  }

  const totalScore = Math.max(0, Math.min(100, Math.round((icpFit + signalStrength + recency + evidenceConfidence + decisionMakerVerification) * 10) / 10));
  return {
    scoringVersion: SCORING_VERSION_V1,
    icpFit, signalStrength, recency, evidenceConfidence, decisionMakerVerification, totalScore,
    reasons, disclaimers,
  };
}

export function persistCompanyScore(
  campaignId: number,
  companyId: number,
  breakdown: GrowthScoreBreakdown,
): GrowthCompanyScore {
  const d = growthDb();
  const computedAt = nowIso();
  d.prepare(`
    INSERT INTO growth_company_scores (
      campaign_id, company_id, scoring_version, icp_fit, signal_strength, recency,
      evidence_confidence, decision_maker_verification, total_score, breakdown_json, computed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(campaign_id, company_id, scoring_version) DO UPDATE SET
      icp_fit=excluded.icp_fit,
      signal_strength=excluded.signal_strength,
      recency=excluded.recency,
      evidence_confidence=excluded.evidence_confidence,
      decision_maker_verification=excluded.decision_maker_verification,
      total_score=excluded.total_score,
      breakdown_json=excluded.breakdown_json,
      computed_at=excluded.computed_at
  `).run(
    campaignId,
    companyId,
    breakdown.scoringVersion,
    breakdown.icpFit,
    breakdown.signalStrength,
    breakdown.recency,
    breakdown.evidenceConfidence,
    breakdown.decisionMakerVerification,
    breakdown.totalScore,
    JSON.stringify(breakdown),
    computedAt,
  );
  return rowToScore(d.prepare(
    "SELECT * FROM growth_company_scores WHERE campaign_id = ? AND company_id = ? AND scoring_version = ?",
  ).get(campaignId, companyId, breakdown.scoringVersion) as Record<string, any>);
}

export function getCompanyScore(campaignId: number, companyId: number, version = SCORING_VERSION): GrowthCompanyScore | undefined {
  const row = growthDb().prepare(
    "SELECT * FROM growth_company_scores WHERE campaign_id = ? AND company_id = ? AND scoring_version = ?",
  ).get(campaignId, companyId, version) as Record<string, any> | undefined;
  return row ? rowToScore(row) : undefined;
}

export function listCompanyScoreHistory(campaignId: number, companyId: number): GrowthCompanyScore[] {
  const rows = growthDb().prepare(
    "SELECT * FROM growth_company_scores WHERE campaign_id = ? AND company_id = ? ORDER BY computed_at DESC, id DESC",
  ).all(campaignId, companyId) as Record<string, any>[];
  return rows.map(rowToScore);
}
