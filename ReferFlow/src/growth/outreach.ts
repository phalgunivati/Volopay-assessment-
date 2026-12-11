import { growthDb, nowIso, recordAudit, rowToOutreachDraft } from "./db.js";
import type {
  GrowthCompany,
  GrowthContact,
  GrowthOutreachDraft,
  GrowthSignal,
  OutreachChannel,
  OutreachDraftKind,
  RecordOrigin,
} from "./types.js";

function signalHook(sig?: GrowthSignal): { clause: string; verified: boolean } {
  if (!sig) return { clause: "your team's recent growth in Bengaluru", verified: false };
  const verified = sig.evidenceStatus === "verified_fact";
  const prefix = verified ? "Noticed" : "Saw unverified mention regarding";
  switch (sig.signalType) {
    case "funding":
      return { clause: `${prefix} ${sig.companyId ? sig.excerpt.slice(0, 140) : sig.summary}`, verified };
    case "hiring":
      return { clause: `${prefix} hiring activity around ${sig.excerpt.slice(0, 130)}`, verified };
    case "expansion":
      return { clause: `${prefix} your recent market expansion (${sig.excerpt.slice(0, 120)})`, verified };
    case "new_offices":
      return { clause: `${prefix} your Bengaluru office growth (${sig.excerpt.slice(0, 120)})`, verified };
    case "leadership_change":
      return { clause: `${prefix} the recent finance/ops leadership addition (${sig.excerpt.slice(0, 120)})`, verified };
    default:
      return { clause: `${prefix} ${sig.excerpt.slice(0, 130)}`, verified };
  }
}

function valueAngleForRole(roleCategory?: string): string {
  switch (roleCategory) {
    case "CFO":
    case "Head of Finance":
      return "consolidating corporate cards, automated AP/reimbursements, and multi-currency payouts into real-time ledger visibility";
    case "Finance Operations":
      return "eliminating manual receipt chasing, multi-entity month-end reconciliations, and vendor approval bottlenecks";
    case "COO":
    case "Founder":
      return "giving finance and operations teams automated spend controls and global vendor payouts without adding accounting headcount";
    default:
      return "automating B2B spend controls, multi-currency vendor payouts, and expense close workflows";
  }
}

/**
 * Generate a strictly draft-only personalized outreach message backed by verified company evidence.
 * ReferFlow Growth Mode never automatically dispatches emails or social messages.
 */
export function createOutreachDraft(input: {
  campaignId: number;
  company: GrowthCompany;
  contact?: GrowthContact;
  signals: GrowthSignal[];
  draftKind: OutreachDraftKind;
  channel: OutreachChannel;
  origin?: RecordOrigin;
}): GrowthOutreachDraft {
  const { campaignId, company, contact, signals, draftKind, channel } = input;
  const validSignals = signals.filter(s => s.isValid && s.evidenceStatus !== "invalidated");
  const verifiedSignals = validSignals.filter(s => s.evidenceStatus === "verified_fact");
  const bestSignal = verifiedSignals[0] ?? validSignals[0];
  const hook = signalHook(bestSignal);
  const evidenceIds = bestSignal ? [bestSignal.evidenceId] : [];

  const firstName = contact?.fullName ? contact.fullName.split(/\s+/)[0] : "there";
  const angle = valueAngleForRole(contact?.roleCategory);
  const warnings: string[] = ["DRAFT-ONLY: Review facts and send manually; automated sending is disabled."];
  if (!verifiedSignals.length) {
    warnings.push("No verified_fact signal present; confirm claim before sending.");
  }
  if (contact && contact.verificationStatus !== "verified") {
    warnings.push(`Contact "${contact.fullName}" verification is "${contact.verificationStatus}"; confirm title/channel before sending.`);
  }

  let subject: string | undefined;
  let body: string;

  if (draftKind === "first_touch") {
    subject = channel === "email" ? `${company.displayName} spend & finance ops note` : undefined;
    body = channel === "linkedin"
      ? `Hi ${firstName} — ${hook.clause}. As ${company.displayName} scales, teams often hit friction ${angle}. Open to sharing a 2-minute benchmark from Bengaluru B2B SaaS peers using Volopay?`
      : `Hi ${firstName},\n\n${hook.clause} (source: ${bestSignal?.sourceUrl ?? company.websiteUrl ?? "company record"}).\n\nAt this stage of B2B SaaS growth, finance teams frequently tell us manual reconciliations and multi-currency payouts slow down month-end close. At Volopay, we focus on ${angle}.\n\nWorth a brief 15-minute exchange this week to compare notes?\n\nBest,\n[Your Name]`;
  } else if (draftKind === "five_day_followup") {
    subject = channel === "email" ? `Re: ${company.displayName} finance ops workflows` : undefined;
    body = channel === "linkedin"
      ? `Hi ${firstName}, following up on my note 5 days ago regarding ${company.displayName}'s growth. Happy to send a short checklist on automating AP + multi-currency SaaS spend if helpful—no call needed.`
      : `Hi ${firstName},\n\nQuick 5-day follow-up on my earlier note regarding ${company.displayName}.\n\nEven if evaluating a platform isn't immediate, teams scaling around ${company.hqLocation ?? "Bengaluru"} often use our 1-page month-end close & vendor payout automation checklist to spot approval bottlenecks.\n\nShould I send that over?\n\nBest,\n[Your Name]`;
  } else {
    subject = channel === "email" ? `Quick follow-up on existing finance stack at ${company.displayName}` : undefined;
    body = `Hi ${firstName},\n\nTotally understand having an existing card or ERP setup in place.\n\nMost ${contact?.roleCategory ?? "finance"} leaders we work with in B2B SaaS didn't replace their core ERP—they layered automated pre-spend approvals, INR/FX vendor payouts, and receipt capture directly on top of their accounting ledger.\n\nHappy to share a 3-bullet comparison showing how it sits alongside existing workflows whenever timing makes sense.\n\nBest,\n[Your Name]`;
  }

  const d = growthDb();
  const t = nowIso();
  const r = d.prepare(`
    INSERT INTO growth_outreach_drafts (
      campaign_id, company_id, contact_id, draft_kind, channel, subject, body,
      evidence_ids_json, status, origin, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)
  `).run(
    campaignId,
    company.id,
    contact?.id ?? null,
    draftKind,
    channel,
    subject ?? null,
    body,
    JSON.stringify(evidenceIds),
    input.origin ?? (bestSignal ? "discovered" : "imported"),
    warnings.join(" | "),
    t,
    t,
  );
  const draft = rowToOutreachDraft(d.prepare("SELECT * FROM growth_outreach_drafts WHERE id = ?").get(r.lastInsertRowid) as Record<string, any>);
  recordAudit({
    campaignId,
    entityType: "outreach_draft",
    entityId: draft.id,
    action: "create_outreach_draft",
    details: { companyId: company.id, draftKind, channel, status: draft.status },
  });
  return draft;
}

export function listOutreachDrafts(campaignId: number, companyId?: number): GrowthOutreachDraft[] {
  const d = growthDb();
  const rows = (companyId == null
    ? d.prepare("SELECT * FROM growth_outreach_drafts WHERE campaign_id = ? ORDER BY id DESC").all(campaignId)
    : d.prepare("SELECT * FROM growth_outreach_drafts WHERE campaign_id = ? AND company_id = ? ORDER BY id DESC").all(campaignId, companyId)) as Record<string, any>[];
  return rows.map(rowToOutreachDraft);
}
