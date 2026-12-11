import { growthDb, nowIso, recordAudit, rowToContact } from "./db.js";
import type { ContactClass, GrowthContact, RecordOrigin, VerificationStatus } from "./types.js";

const VERIFICATIONS: VerificationStatus[] = ["verified", "unverified", "needs_review", "rejected"];

export function classifyDecisionMakerRole(roleTitle?: string): string {
  const t = (roleTitle ?? "").toLowerCase();
  if (/\b(cfo|chief financial officer)\b/.test(t)) return "CFO";
  if (/\b(head of finance|vp finance|vice president.*finance|finance head|director of finance|finance director)\b/.test(t)) return "Head of Finance";
  if (/\b(finance operations|finops|financial controller|controller|accounting|accounts payable)\b/.test(t)) return "Finance Operations";
  if (/\b(coo|chief operating officer|head of operations|vp operations)\b/.test(t)) return "COO";
  if (/\b(co-?founder|founder|ceo|chief executive)\b/.test(t)) return "Founder";
  return "Other";
}

export function classifyRoleClass(roleTitle?: string, roleCategory?: string): Exclude<ContactClass, "unknown_or_unverified"> | "unknown" {
  const cat = roleCategory ?? classifyDecisionMakerRole(roleTitle);
  if (cat === "CFO" || cat === "Head of Finance" || cat === "Finance Operations" || cat === "Finance Director" || cat === "Controller") {
    return "finance_decision_maker";
  }
  if (cat === "COO") return "operations_stakeholder";
  if (cat === "Founder") return "company_leadership";
  return "unknown";
}

/**
 * Separate effective contact classification:
 * - Finance decision-maker (only CFO / Head of Finance / Finance Director / Finance Ops / Controller)
 * - Operations stakeholder (COO — never auto-promoted to Finance DM)
 * - Company leadership (Founder / CEO)
 * - Unknown or unverified (any contact not currently verified or lacking target role classification)
 */
export function classifyContactClass(
  roleTitle?: string,
  verificationStatus: VerificationStatus = "unverified",
  roleCategory?: string,
): ContactClass {
  if (verificationStatus !== "verified") return "unknown_or_unverified";
  const rc = classifyRoleClass(roleTitle, roleCategory);
  return rc === "unknown" ? "unknown_or_unverified" : rc;
}

function cleanEmail(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const e = raw.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error(`Invalid public email format: ${raw}`);
  return e;
}

function cleanPublicUrl(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error(`Invalid URL: ${raw}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("URL must use http or https");
  return u.toString();
}

export interface GrowthContactInput {
  campaignId: number;
  companyId: number;
  fullName: string;
  roleTitle?: string;
  publicProfileUrl?: string;
  publicEmail?: string;
  location?: string;
  sourceUrl?: string;
  verificationStatus?: VerificationStatus;
  verificationEvidence?: string;
  origin?: RecordOrigin;
  notes?: string;
}

/**
 * Save a publicly verifiable contact without inventing email patterns or unverified claims.
 * A contact can only be marked `verified` when both `sourceUrl` and `verificationEvidence` exist.
 */
export function saveGrowthContact(input: GrowthContactInput): { contact: GrowthContact; created: boolean } {
  const fullName = input.fullName.trim();
  if (!fullName) throw new Error("Contact fullName is required");
  const email = cleanEmail(input.publicEmail);
  const profileUrl = cleanPublicUrl(input.publicProfileUrl);
  const sourceUrl = cleanPublicUrl(input.sourceUrl);
  const roleCategory = classifyDecisionMakerRole(input.roleTitle);

  let verification: VerificationStatus = input.verificationStatus ?? "unverified";
  if (!VERIFICATIONS.includes(verification)) throw new Error(`Invalid verificationStatus: ${verification}`);
  if (verification === "verified" && (!sourceUrl || !input.verificationEvidence?.trim())) {
    throw new Error("Cannot mark contact as verified without both public sourceUrl and verificationEvidence");
  }

  const d = growthDb();
  const existing = (profileUrl
    ? d.prepare("SELECT * FROM growth_contacts WHERE company_id = ? AND lower(public_profile_url) = lower(?)").get(input.companyId, profileUrl)
    : undefined)
    ?? (email
      ? d.prepare("SELECT * FROM growth_contacts WHERE company_id = ? AND lower(public_email) = lower(?)").get(input.companyId, email)
      : undefined) as Record<string, any> | undefined;

  const t = nowIso();
  if (existing) {
    d.prepare(`
      UPDATE growth_contacts SET
        full_name = COALESCE(NULLIF(?, ''), full_name),
        role_title = COALESCE(?, role_title),
        role_category = COALESCE(?, role_category),
        public_profile_url = COALESCE(?, public_profile_url),
        public_email = COALESCE(?, public_email),
        location = COALESCE(?, location),
        source_url = COALESCE(?, source_url),
        verification_status = ?,
        verification_evidence = COALESCE(?, verification_evidence),
        notes = COALESCE(?, notes),
        updated_at = ?
      WHERE id = ?
    `).run(
      fullName,
      input.roleTitle?.trim() ?? null,
      roleCategory,
      profileUrl ?? null,
      email ?? null,
      input.location?.trim() ?? null,
      sourceUrl ?? null,
      verification,
      input.verificationEvidence?.trim() ?? null,
      input.notes?.trim() ?? null,
      t,
      existing.id,
    );
    return {
      contact: rowToContact(d.prepare("SELECT * FROM growth_contacts WHERE id = ?").get(existing.id) as Record<string, any>),
      created: false,
    };
  }

  const r = d.prepare(`
    INSERT INTO growth_contacts (
      campaign_id, company_id, full_name, role_title, role_category,
      public_profile_url, public_email, location, source_url, verification_status,
      verification_evidence, origin, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.campaignId,
    input.companyId,
    fullName,
    input.roleTitle?.trim() ?? null,
    roleCategory,
    profileUrl ?? null,
    email ?? null,
    input.location?.trim() ?? null,
    sourceUrl ?? null,
    verification,
    input.verificationEvidence?.trim() ?? null,
    input.origin ?? "discovered",
    input.notes?.trim() ?? null,
    t,
    t,
  );
  const contact = rowToContact(d.prepare("SELECT * FROM growth_contacts WHERE id = ?").get(r.lastInsertRowid) as Record<string, any>);
  recordAudit({
    campaignId: input.campaignId,
    entityType: "contact",
    entityId: contact.id,
    action: "create_contact",
    details: { fullName: contact.fullName, roleCategory: contact.roleCategory, verificationStatus: contact.verificationStatus },
  });
  return { contact, created: true };
}

export function verifyGrowthContact(
  contactId: number,
  verificationStatus: VerificationStatus,
  verificationEvidence: string,
  sourceUrl?: string,
  actor = "operator",
): GrowthContact {
  const d = growthDb();
  const row = d.prepare("SELECT * FROM growth_contacts WHERE id = ?").get(contactId) as Record<string, any> | undefined;
  if (!row) throw new Error(`Unknown contact id: ${contactId}`);
  const nextSource = cleanPublicUrl(sourceUrl) ?? row.source_url;
  if (verificationStatus === "verified" && (!nextSource || !verificationEvidence.trim())) {
    throw new Error("Verifying a contact requires a public sourceUrl and verificationEvidence");
  }
  const t = nowIso();
  d.prepare(`
    UPDATE growth_contacts SET verification_status = ?, verification_evidence = ?, source_url = ?, updated_at = ?
    WHERE id = ?
  `).run(verificationStatus, verificationEvidence.trim(), nextSource ?? null, t, contactId);
  recordAudit({
    campaignId: Number(row.campaign_id),
    entityType: "contact",
    entityId: contactId,
    action: "verify_contact",
    actor,
    details: { verificationStatus, sourceUrl: nextSource },
  });
  return rowToContact(d.prepare("SELECT * FROM growth_contacts WHERE id = ?").get(contactId) as Record<string, any>);
}

/**
 * Audit stored contacts against broken source URLs (HTTP 404/error) and cached page HTML.
 * Re-normalizes role_category (so COO never masquerades as Finance/Founder) and downgrades
 * broken or uncorroborated `verified` contacts to `needs_review` without deleting records.
 */
export function auditContactsProvenance(campaignId: number): {
  total: number;
  downgraded: number;
  roleUpdated: number;
  verifiedFinanceCount: number;
  verifiedOpsCount: number;
  verifiedLeadershipCount: number;
  needsReviewCount: number;
} {
  const d = growthDb();
  const rows = d.prepare("SELECT * FROM growth_contacts WHERE campaign_id = ? ORDER BY id ASC").all(campaignId) as Array<Record<string, any>>;
  const brokenUrls = new Set(
    (d.prepare("SELECT url FROM growth_sources WHERE campaign_id = ? AND last_status = 'error' AND url IS NOT NULL").all(campaignId) as Array<{ url: string }>)
      .map(r => r.url.toLowerCase().replace(/\/$/, "")),
  );
  const cacheRows = d.prepare("SELECT canonical_url, status, body FROM growth_fetch_cache").all() as Array<{
    canonical_url: string;
    status: number;
    body: string;
  }>;
  const cacheByNorm = new Map<string, { status: number; body: string }>();
  for (const cr of cacheRows) {
    cacheByNorm.set(cr.canonical_url.toLowerCase().replace(/\/$/, ""), { status: cr.status, body: cr.body });
  }

  let downgraded = 0;
  let roleUpdated = 0;
  const t = nowIso();

  for (const r of rows) {
    const expectedCategory = classifyDecisionMakerRole(r.role_title ?? undefined);
    const srcNorm = String(r.source_url ?? "").toLowerCase().replace(/\/$/, "");
    const evText = String(r.verification_evidence ?? "");
    let nextStatus = r.verification_status as VerificationStatus;
    let auditReason: string | undefined;

    if (r.role_category !== expectedCategory) {
      roleUpdated++;
    }

    if (nextStatus === "verified") {
      const isBrokenUrl = !srcNorm || brokenUrls.has(srcNorm);
      const cached = srcNorm ? (cacheByNorm.get(srcNorm) ?? cacheByNorm.get(srcNorm.replace("://www.", "://"))) : undefined;
      const parts = String(r.full_name ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
      const nameConfirmed = cached && cached.status >= 200 && cached.status < 400 && parts.length >= 2
        ? cached.body.toLowerCase().includes(parts[0]) && cached.body.toLowerCase().includes(parts[parts.length - 1])
        : false;
      const citesExternalOnly = /\b(tracxn|inc42|blume|external)\b/i.test(evText) && !nameConfirmed;

      if (isBrokenUrl) {
        nextStatus = "needs_review";
        auditReason = `Source URL failed or missing (${r.source_url ?? "none"}); downgraded to needs_review`;
      } else if (cached && !nameConfirmed) {
        nextStatus = "needs_review";
        auditReason = citesExternalOnly
          ? "Verification evidence cites third-party directory while stored sourceUrl HTML lacks contact name; requires primary URL"
          : "Contact full name not verified in stored sourceUrl HTML; downgraded to needs_review";
      } else if (!cached && citesExternalOnly) {
        nextStatus = "needs_review";
        auditReason = "Stored sourceUrl has no cached 200 HTML and evidence relies on third-party citation; requires direct source";
      }
    }

    if (nextStatus !== r.verification_status || r.role_category !== expectedCategory) {
      if (nextStatus !== r.verification_status) downgraded++;
      const nextNotes = auditReason
        ? `${r.notes ? `${r.notes} | ` : ""}[Phase 3 Audit ${t}] ${auditReason}`
        : r.notes;
      d.prepare("UPDATE growth_contacts SET role_category = ?, verification_status = ?, notes = ?, updated_at = ? WHERE id = ?")
        .run(expectedCategory, nextStatus, nextNotes ?? null, t, r.id);
      recordAudit({
        campaignId,
        entityType: "contact",
        entityId: r.id,
        action: "audit_contact_provenance",
        details: {
          previousCategory: r.role_category,
          nextCategory: expectedCategory,
          previousStatus: r.verification_status,
          nextStatus,
          reason: auditReason,
        },
      });
    }
  }

  const finalContacts = listGrowthContacts(campaignId);
  return {
    total: finalContacts.length,
    downgraded,
    roleUpdated,
    verifiedFinanceCount: finalContacts.filter(c => c.contactClass === "finance_decision_maker").length,
    verifiedOpsCount: finalContacts.filter(c => c.contactClass === "operations_stakeholder").length,
    verifiedLeadershipCount: finalContacts.filter(c => c.contactClass === "company_leadership").length,
    needsReviewCount: finalContacts.filter(c => c.verificationStatus !== "verified").length,
  };
}

export function listGrowthContacts(campaignId: number, companyId?: number): GrowthContact[] {
  const d = growthDb();
  const rows = (companyId == null
    ? d.prepare("SELECT * FROM growth_contacts WHERE campaign_id = ? ORDER BY verification_status = 'verified' DESC, id DESC").all(campaignId)
    : d.prepare("SELECT * FROM growth_contacts WHERE campaign_id = ? AND company_id = ? ORDER BY verification_status = 'verified' DESC, id DESC").all(campaignId, companyId)) as Record<string, any>[];
  return rows.map(rowToContact);
}
