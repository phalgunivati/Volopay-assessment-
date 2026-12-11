import type { IncomingMessage, ServerResponse } from "node:http";
import { listAuditLogs } from "./db.js";
import { listGrowthContacts, saveGrowthContact, verifyGrowthContact } from "./contacts.js";
import {
  createCampaign,
  exportCampaignReport,
  getCampaign,
  getCompanyDetailView,
  importStructuredRecords,
  listCampaigns,
  listRankedCompanies,
  listScanRuns,
  reprocessCampaign,
  rescoreCampaign,
  runCampaignScan,
} from "./engine.js";
import { getCompany } from "./entities.js";
import { GrowthFetchError } from "./http.js";
import { createOutreachDraft, listOutreachDrafts } from "./outreach.js";
import { listCompanySignals, reviewEvidenceStatus } from "./signals.js";
import { listSources, registerSource } from "./sources.js";
import { ensureVolopayCampaign, ensureVolopayDemoSeed } from "./volopay.js";
import type {
  EvidenceStatus,
  GrowthSourceType,
  OutreachChannel,
  OutreachDraftKind,
  RecordOrigin,
  VerificationStatus,
} from "./types.js";

export interface RouteCtx {
  method: string;
  segs: string[]; // starts after /api/growth -> segs[2..]
  q: URLSearchParams;
  req: IncomingMessage;
  res: ServerResponse;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<any>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
  sendRaw: (status: number, headers: Record<string, string>, body: string) => void;
  httpError: (status: number, msg: string) => Error;
}

function posInt(raw: string | undefined, label: string, ctx: RouteCtx): number {
  if (!raw || !/^\d+$/.test(raw)) throw ctx.httpError(400, `${label} must be a positive integer`);
  return Number(raw);
}

const VALID_SOURCE_TYPES = new Set<GrowthSourceType>([
  "rss_feed", "atom_feed", "company_announcements", "company_careers",
  "company_website", "user_url", "csv_import", "json_import",
]);

export async function handleGrowthRoute(ctx: RouteCtx): Promise<void> {
  const { method, segs, q, req, res, readBody, send, sendRaw, httpError } = ctx;
  const [, , sub, idStr, resource, subIdStr, action] = segs;

  try {
    // GET/POST /api/growth/campaigns
    if (sub === "campaigns" && !idStr) {
      if (method === "GET") {
        ensureVolopayDemoSeed();
        return send(res, 200, { campaigns: listCampaigns() });
      }
      if (method === "POST") {
        const body = await readBody(req);
        if (body.preset === "volopay") {
          const seeded = ensureVolopayDemoSeed();
          const out = ensureVolopayCampaign();
          return send(res, out.created || seeded.seeded ? 201 : 200, out);
        }
        if (typeof body.slug !== "string" || typeof body.name !== "string") {
          throw httpError(400, "slug and name are required");
        }
        const out = createCampaign({
          slug: body.slug,
          name: body.name,
          description: typeof body.description === "string" ? body.description : undefined,
          origin: body.origin === "fixture" ? "fixture" : "imported",
          config: body.config && typeof body.config === "object" ? body.config : { targetRegions: [], industries: [], targetRoles: [] },
        });
        return send(res, out.created ? 201 : 200, out);
      }
    }

    if (sub === "campaigns" && idStr) {
      const campaignId = posInt(idStr, "campaignId", ctx);
      const campaign = getCampaign(campaignId);
      if (!campaign) throw httpError(404, `Unknown growth campaign: ${campaignId}`);

      if (method === "GET" && !resource) {
        const sources = listSources(campaignId);
        const companies = listRankedCompanies(campaignId);
        const runs = listScanRuns(campaignId, 5);
        return send(res, 200, { campaign, counts: { sources: sources.length, companies: companies.length, runs: runs.length }, latestRun: runs[0] ?? null });
      }

      // Sources
      if (resource === "sources" && !subIdStr) {
        if (method === "GET") return send(res, 200, listSources(campaignId));
        if (method === "POST") {
          const body = await readBody(req);
          if (typeof body.name !== "string" || !body.name.trim()) throw httpError(400, "Source name is required");
          if (!VALID_SOURCE_TYPES.has(body.sourceType)) throw httpError(400, `Unsupported sourceType: ${body.sourceType}`);
          const src = registerSource({
            campaignId,
            name: body.name,
            sourceType: body.sourceType,
            url: typeof body.url === "string" ? body.url : undefined,
            origin: body.origin === "imported" || body.origin === "fixture" ? body.origin : "discovered",
            enabled: body.enabled !== false,
            config: body.config && typeof body.config === "object" ? body.config : {},
          });
          return send(res, 201, src);
        }
      }

      // Scan execution & status
      if (resource === "scan" && method === "POST" && !subIdStr) {
        const body = await readBody(req);
        const sourceIds = Array.isArray(body.sourceIds) ? body.sourceIds.filter((n: unknown) => typeof n === "number") : undefined;
        const run = await runCampaignScan(campaignId, { trigger: "manual", sourceIds });
        return send(res, 200, run);
      }
      if (resource === "runs" && method === "GET" && !subIdStr) {
        return send(res, 200, listScanRuns(campaignId));
      }

      // Structured CSV/JSON import
      if (resource === "import" && method === "POST" && !subIdStr) {
        const body = await readBody(req, 5_000_000);
        const format = body.format === "csv" ? "csv" : body.format === "json" ? "json" : undefined;
        if (!format) throw httpError(400, "format must be 'csv' or 'json'");
        const origin: RecordOrigin = body.origin === "fixture" ? "fixture" : body.origin === "discovered" ? "discovered" : "imported";
        const out = importStructuredRecords({
          campaignId,
          format,
          sourceName: typeof body.sourceName === "string" && body.sourceName.trim() ? body.sourceName : `${format.toUpperCase()} import`,
          payload: body.payload,
          origin,
        });
        return send(res, 201, out);
      }

      // Companies list & detail
      if (resource === "companies" && !subIdStr && method === "GET") {
        const minScore = q.get("minScore") ? Number(q.get("minScore")) : undefined;
        const originParam = q.get("origin") as RecordOrigin | null;
        return send(res, 200, listRankedCompanies(campaignId, {
          origin: originParam ?? undefined,
          minScore: Number.isFinite(minScore) ? minScore : undefined,
          signalType: q.get("signalType") || undefined,
          query: q.get("q") || undefined,
          scoringVersion: q.get("version") || undefined,
        }));
      }
      if (resource === "companies" && subIdStr && !action && method === "GET") {
        const companyId = posInt(subIdStr, "companyId", ctx);
        const detail = getCompanyDetailView(campaignId, companyId, q.get("version") || undefined);
        if (!detail) throw httpError(404, `Unknown company ${companyId} in campaign ${campaignId}`);
        const drafts = listOutreachDrafts(campaignId, companyId);
        return send(res, 200, { ...detail, drafts });
      }

      // Safe v2 reprocessing (preserves growth-v1 history) & rescore
      if (resource === "reprocess" && method === "POST" && !subIdStr) {
        return send(res, 200, reprocessCampaign(campaignId));
      }
      if (resource === "rescore" && method === "POST" && !subIdStr) {
        return send(res, 200, rescoreCampaign(campaignId));
      }

      // Evidence human review
      if (resource === "evidence" && subIdStr && action === "review" && method === "POST") {
        const evidenceId = posInt(subIdStr, "evidenceId", ctx);
        const body = await readBody(req);
        const status = body.status as EvidenceStatus;
        if (!["verified_fact", "hypothesis", "unverified", "invalidated"].includes(status)) {
          throw httpError(400, `Invalid evidence status: ${status}`);
        }
        const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "operator";
        const ev = reviewEvidenceStatus(evidenceId, status, actor, typeof body.reason === "string" ? body.reason : undefined);
        rescoreCampaign(campaignId);
        return send(res, 200, ev);
      }

      // Contacts
      if (resource === "contacts" && !subIdStr) {
        if (method === "GET") {
          const cid = q.get("companyId") ? posInt(q.get("companyId")!, "companyId", ctx) : undefined;
          return send(res, 200, listGrowthContacts(campaignId, cid));
        }
        if (method === "POST") {
          const body = await readBody(req);
          const companyId = posInt(String(body.companyId ?? ""), "companyId", ctx);
          if (!getCompany(companyId)) throw httpError(404, `Unknown company: ${companyId}`);
          if (typeof body.fullName !== "string" || !body.fullName.trim()) throw httpError(400, "fullName is required");
          const out = saveGrowthContact({
            campaignId,
            companyId,
            fullName: body.fullName,
            roleTitle: typeof body.roleTitle === "string" ? body.roleTitle : undefined,
            publicProfileUrl: typeof body.publicProfileUrl === "string" ? body.publicProfileUrl : undefined,
            publicEmail: typeof body.publicEmail === "string" ? body.publicEmail : undefined,
            location: typeof body.location === "string" ? body.location : undefined,
            sourceUrl: typeof body.sourceUrl === "string" ? body.sourceUrl : undefined,
            verificationStatus: body.verificationStatus as VerificationStatus | undefined,
            verificationEvidence: typeof body.verificationEvidence === "string" ? body.verificationEvidence : undefined,
            origin: body.origin === "imported" || body.origin === "fixture" ? body.origin : "discovered",
            notes: typeof body.notes === "string" ? body.notes : undefined,
          });
          rescoreCampaign(campaignId);
          return send(res, out.created ? 201 : 200, out);
        }
      }
      if (resource === "contacts" && subIdStr && action === "verify" && method === "POST") {
        const contactId = posInt(subIdStr, "contactId", ctx);
        const body = await readBody(req);
        const status = body.verificationStatus as VerificationStatus;
        if (!["verified", "unverified", "needs_review", "rejected"].includes(status)) {
          throw httpError(400, `Invalid verificationStatus: ${status}`);
        }
        const contact = verifyGrowthContact(
          contactId,
          status,
          String(body.verificationEvidence ?? ""),
          typeof body.sourceUrl === "string" ? body.sourceUrl : undefined,
          typeof body.actor === "string" ? body.actor : "operator",
        );
        rescoreCampaign(campaignId);
        return send(res, 200, contact);
      }

      // Outreach drafts (strictly draft-only)
      if (resource === "drafts" && !subIdStr) {
        if (method === "GET") {
          const cid = q.get("companyId") ? posInt(q.get("companyId")!, "companyId", ctx) : undefined;
          return send(res, 200, listOutreachDrafts(campaignId, cid));
        }
        if (method === "POST") {
          const body = await readBody(req);
          const companyId = posInt(String(body.companyId ?? ""), "companyId", ctx);
          const company = getCompany(companyId);
          if (!company || company.campaignId !== campaignId) throw httpError(404, `Unknown company: ${companyId}`);
          const draftKind: OutreachDraftKind = body.draftKind === "five_day_followup" || body.draftKind === "objection_handling"
            ? body.draftKind
            : "first_touch";
          const channel: OutreachChannel = body.channel === "linkedin" || body.channel === "other" ? body.channel : "email";
          const contact = body.contactId != null
            ? listGrowthContacts(campaignId, companyId).find(c => c.id === Number(body.contactId))
            : listGrowthContacts(campaignId, companyId).find(c => c.verificationStatus === "verified");
          const signals = listCompanySignals(companyId);
          const draft = createOutreachDraft({ campaignId, company, contact, signals, draftKind, channel });
          return send(res, 201, draft);
        }
      }

      // Audit logs
      if (resource === "audit" && method === "GET" && !subIdStr) {
        return send(res, 200, listAuditLogs(campaignId, Number(q.get("limit")) || 100));
      }

      // Export
      if (resource === "export" && method === "GET" && !subIdStr) {
        const fmt = q.get("format") === "csv" ? "csv" : q.get("format") === "markdown" ? "markdown" : "json";
        const exp = exportCampaignReport(campaignId, fmt);
        return sendRaw(200, {
          "content-type": exp.contentType,
          "content-disposition": `attachment; filename="${exp.filename}"`,
          "cache-control": "no-store",
        }, exp.body);
      }
    }
  } catch (e) {
    if (e instanceof GrowthFetchError) {
      throw httpError(e.code === "SSRF_BLOCKED" || e.code === "UNSAFE_URL" || e.code === "LINKEDIN_BLOCKED" ? 400 : 502, `${e.code}: ${e.message}`);
    }
    if (e instanceof Error && /^(Campaign |Company |Contact |Cannot |Invalid |Unknown |Policy violation)/.test(e.message)) {
      throw httpError(400, e.message);
    }
    throw e;
  }

  throw httpError(404, "Growth endpoint not found");
}
