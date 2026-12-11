import { createHash } from "node:crypto";
import { decodeEntities, htmlToText, toIso, truncateWords } from "../text.js";
import { growthDb, nowIso, recordAudit, rowToSource } from "./db.js";
import { canonicalizeUrl, extractDomain, GrowthFetchError, safeFetchText, type SafeFetchDeps } from "./http.js";
import type { GrowthSource, GrowthSourceType, RecordOrigin } from "./types.js";

export interface RawDiscoveredItem {
  sourceUrl: string;
  canonicalUrl: string;
  title?: string;
  companyName?: string;
  companyDomain?: string;
  websiteUrl?: string;
  hqLocation?: string;
  industry?: string;
  employeeEstimateMin?: number;
  employeeEstimateMax?: number;
  fundingStage?: string;
  publishedAt?: string;
  text: string;
  excerpt: string;
  contentHash: string;
  origin: RecordOrigin;
  rawMetadata: Record<string, unknown>;
}

const HASH = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);

function unwrapCdata(s: string): string {
  return s.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i, "$1");
}

function xmlTag(block: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i").exec(block);
  return m ? decodeEntities(unwrapCdata(m[1])).trim() : undefined;
}

function atomLink(block: string): string | undefined {
  const alt = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block)
    ?? /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  return alt ? decodeEntities(alt[1]).trim() : undefined;
}

/** Parse RSS 2.0 or Atom XML feeds into structured candidate records. */
export function parseRssOrAtom(xml: string, feedUrl: string, origin: RecordOrigin = "discovered"): RawDiscoveredItem[] {
  const isAtom = /<feed[\s>]/i.test(xml) && /<entry[\s>]/i.test(xml);
  const blocks = isAtom
    ? [...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)].map(m => m[0])
    : [...xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)].map(m => m[0]);

  const out: RawDiscoveredItem[] = [];
  for (const b of blocks) {
    const title = xmlTag(b, "title");
    const linkRaw = isAtom ? atomLink(b) : xmlTag(b, "link");
    const resolved = linkRaw ? (() => { try { return new URL(linkRaw, feedUrl).toString(); } catch { return feedUrl; } })() : feedUrl;
    let canon = resolved;
    try { canon = canonicalizeUrl(resolved); } catch { /* keep resolved */ }
    const rawBody = xmlTag(b, "content:encoded") ?? xmlTag(b, "content") ?? xmlTag(b, "description") ?? xmlTag(b, "summary") ?? "";
    const text = htmlToText(rawBody) || (title ?? "");
    if (!text && !title) continue;
    const pubRaw = xmlTag(b, "pubDate") ?? xmlTag(b, "published") ?? xmlTag(b, "updated") ?? xmlTag(b, "dc:date");
    const publishedAt = toIso(pubRaw) ?? undefined;
    const excerpt = truncateWords(`${title ? `${title}. ` : ""}${text}`.trim(), 360);
    out.push({
      sourceUrl: resolved,
      canonicalUrl: canon,
      title,
      publishedAt,
      text: `${title ? `${title}\n` : ""}${text}`.trim(),
      excerpt,
      contentHash: HASH(`${canon}|${title ?? ""}|${excerpt}`),
      origin,
      rawMetadata: { feedUrl, feedType: isAtom ? "atom" : "rss" },
    });
  }
  return out;
}

/** Extract clean text, metadata, JSON-LD, and internal career/news signals from HTML. */
export function extractWebPageItems(
  html: string,
  pageUrl: string,
  sourceType: GrowthSourceType,
  origin: RecordOrigin = "discovered",
): RawDiscoveredItem[] {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeEntities(htmlToText(titleMatch[1])) : undefined;
  const metaDesc = (/<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i.exec(html)
    ?? /<meta\b[^>]*content=["']([^"']+)["'][^>]*name=["']description["']/i.exec(html))?.[1];
  const ogSite = (/<meta\b[^>]*property=["']og:site_name["'][^>]*content=["']([^"']+)["']/i.exec(html))?.[1];

  const jsonLd: Record<string, unknown>[] = [];
  for (const m of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1]);
      if (Array.isArray(parsed)) jsonLd.push(...parsed);
      else if (parsed && typeof parsed === "object") jsonLd.push(parsed as Record<string, unknown>);
    } catch { /* ignore malformed ld+json */ }
  }

  let publishedAt: string | undefined;
  let ldOrgName: string | undefined;
  for (const obj of jsonLd) {
    const d = (obj as any).datePublished ?? (obj as any).dateModified;
    if (d && !publishedAt) publishedAt = toIso(d) ?? undefined;
    const t = String((obj as any)["@type"] ?? "").toLowerCase();
    if ((t.includes("organization") || t.includes("website")) && typeof (obj as any).name === "string" && !ldOrgName) {
      ldOrgName = String((obj as any).name).trim();
    }
    if (Array.isArray((obj as any)["@graph"])) {
      for (const g of (obj as any)["@graph"]) {
        if (!publishedAt && (g?.datePublished || g?.dateModified)) publishedAt = toIso(g.datePublished ?? g.dateModified) ?? undefined;
        const gt = String(g?.["@type"] ?? "").toLowerCase();
        if (!ldOrgName && (gt.includes("organization") || gt.includes("website")) && typeof g?.name === "string") {
          ldOrgName = String(g.name).trim();
        }
      }
    }
  }
  if (!publishedAt) {
    const metaTime = (/<meta\b[^>]*property=["']article:published_time["'][^>]*content=["']([^"']+)["']/i.exec(html)
      ?? /<time\b[^>]*datetime=["']([^"']+)["']/i.exec(html))?.[1];
    if (metaTime) publishedAt = toIso(metaTime) ?? undefined;
  }

  const bodyText = htmlToText(html);
  const fullText = [title, metaDesc ? decodeEntities(metaDesc) : "", bodyText].filter(Boolean).join("\n");
  const canon = (() => { try { return canonicalizeUrl(pageUrl); } catch { return pageUrl; } })();
  const domain = extractDomain(canon);
  const domainStem = domain?.split(".")[0]?.toLowerCase() ?? "";
  const titleParts = (title ?? "").split(/\s+[|\-–—]\s+|:\s+/).map(p => p.trim()).filter(Boolean);
  const domainMatchedTitle = domainStem.length >= 3
    ? titleParts.find(p => p.toLowerCase().replace(/[^a-z0-9]/g, "") === domainStem)
      ?? titleParts.find(p => p.toLowerCase().includes(domainStem) && p.length <= 36)
    : undefined;
  const cleanOg = ogSite ? decodeEntities(ogSite).replace(/\s+/g, " ").trim() : undefined;
  const trimmedOg = cleanOg && cleanOg.length > 28 && domainStem.length >= 3 && cleanOg.toLowerCase().includes(domainStem)
    ? cleanOg.split(/\s*[:|\-–—]\s*/)[0]?.trim()
    : cleanOg;
  const companyGuess = (trimmedOg && trimmedOg.length <= 36 ? trimmedOg : undefined)
    || domainMatchedTitle
    || (ldOrgName && ldOrgName.length <= 48 ? ldOrgName : undefined)
    || titleParts[0]
    || trimmedOg
    || domain;

  return [{
    sourceUrl: pageUrl,
    canonicalUrl: canon,
    title,
    companyName: companyGuess,
    companyDomain: domain,
    websiteUrl: (() => { try { return new URL(canon).origin; } catch { return undefined; } })(),
    publishedAt,
    text: fullText.slice(0, 25_000),
    excerpt: truncateWords(bodyText || metaDesc || title || "", 360),
    contentHash: HASH(`${canon}|${truncateWords(fullText, 500)}`),
    origin,
    rawMetadata: { sourceType, ogSite, metaDesc, jsonLdCount: jsonLd.length },
  }];
}

/** RFC-4180 CSV parser returning lowercase header keys -> string rows. */
export function parseCsvRows(csvText: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"' && csvText[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && csvText[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some(x => x.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    if (row.some(x => x.trim() !== "")) rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => h.trim().toLowerCase());
  return rows.slice(1).map(cols => {
    const out: Record<string, string> = {};
    headers.forEach((h, idx) => { if (h) out[h] = (cols[idx] ?? "").trim(); });
    return out;
  });
}

function empBound(v: unknown, bound: "min" | "max"): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : undefined;
  const s = String(v).replace(/[~,+]/g, " ").trim();
  const range = /(\d+)\s*[-–to]+\s*(\d+)/i.exec(s);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    if (Number.isFinite(a) && Number.isFinite(b)) return bound === "min" ? Math.min(a, b) : Math.max(a, b);
  }
  const single = /(\d+)/.exec(s);
  if (single) {
    const n = Number(single[1]);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

export function normalizeImportedRows(
  rows: Array<Record<string, unknown>>,
  origin: RecordOrigin = "imported",
): RawDiscoveredItem[] {
  const out: RawDiscoveredItem[] = [];
  for (const r of rows) {
    const companyName = String(r.company ?? r.companyName ?? r.name ?? "").trim();
    const websiteRaw = String(r.website ?? r.websiteUrl ?? r.domain ?? "").trim();
    const websiteUrl = websiteRaw ? (/^https?:\/\//i.test(websiteRaw) ? websiteRaw : `https://${websiteRaw}`) : undefined;
    const sourceUrl = String(r.sourceUrl ?? r.source_url ?? r.url ?? websiteUrl ?? "").trim();
    if (!companyName || !sourceUrl) continue;
    let canon = sourceUrl;
    try { canon = canonicalizeUrl(sourceUrl); } catch { /* leave as supplied if non-http */ }
    const summary = String(r.signal ?? r.summary ?? r.excerpt ?? r.description ?? r.notes ?? "").trim();
    const title = String(r.title ?? `${companyName} import`).trim();
    const text = [companyName, title, summary, r.hqLocation ?? r.location, r.industry, r.fundingStage ?? r.stage]
      .filter(Boolean).map(String).join("\n");
    out.push({
      sourceUrl,
      canonicalUrl: canon,
      title,
      companyName,
      companyDomain: extractDomain(websiteUrl ?? canon),
      websiteUrl,
      hqLocation: String(r.hqLocation ?? r.hq_location ?? r.location ?? "").trim() || undefined,
      industry: String(r.industry ?? "").trim() || undefined,
      employeeEstimateMin: empBound(r.employeeMin ?? r.employee_min ?? r.employeesMin ?? r.employees, "min"),
      employeeEstimateMax: empBound(r.employeeMax ?? r.employee_max ?? r.employeesMax ?? r.employees, "max"),
      fundingStage: String(r.fundingStage ?? r.funding_stage ?? r.stage ?? "").trim() || undefined,
      publishedAt: toIso(r.publishedAt ?? r.published_at ?? r.date) ?? undefined,
      text,
      excerpt: truncateWords(summary || `${companyName} (${websiteUrl ?? "imported record"})`, 360),
      contentHash: HASH(`${companyName}|${canon}|${summary}`),
      origin: (r.origin === "fixture" || r.origin === "imported" || r.origin === "discovered") ? r.origin : origin,
      rawMetadata: { ...r },
    });
  }
  return out;
}

export function registerSource(input: {
  campaignId: number;
  name: string;
  sourceType: GrowthSourceType;
  url?: string;
  origin?: RecordOrigin;
  enabled?: boolean;
  config?: Record<string, unknown>;
}): GrowthSource {
  const d = growthDb();
  const t = nowIso();
  const url = input.url?.trim() || undefined;
  const domain = url ? extractDomain(url) : undefined;
  if (url) {
    const existing = d.prepare(
      "SELECT * FROM growth_sources WHERE campaign_id = ? AND source_type = ? AND lower(url) = lower(?)",
    ).get(input.campaignId, input.sourceType, url) as Record<string, any> | undefined;
    if (existing) return rowToSource(existing);
  }
  const r = d.prepare(`
    INSERT INTO growth_sources (campaign_id, name, source_type, url, domain, origin, enabled, config_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.campaignId,
    input.name.trim(),
    input.sourceType,
    url ?? null,
    domain ?? null,
    input.origin ?? "discovered",
    input.enabled === false ? 0 : 1,
    JSON.stringify(input.config ?? {}),
    t,
    t,
  );
  const created = rowToSource(d.prepare("SELECT * FROM growth_sources WHERE id = ?").get(r.lastInsertRowid) as Record<string, any>);
  recordAudit({
    campaignId: input.campaignId,
    entityType: "source",
    entityId: created.id,
    action: "register_source",
    details: { name: created.name, sourceType: created.sourceType, url: created.url, origin: created.origin },
  });
  return created;
}

export function listSources(campaignId?: number): GrowthSource[] {
  const d = growthDb();
  const rows = (campaignId == null
    ? d.prepare("SELECT * FROM growth_sources ORDER BY id ASC").all()
    : d.prepare("SELECT * FROM growth_sources WHERE campaign_id = ? ORDER BY id ASC").all(campaignId)) as Record<string, any>[];
  return rows.map(rowToSource);
}

/** Fetch and extract candidate items for one registered source without throwing past its caller boundary. */
export async function fetchSourceItems(source: GrowthSource, deps: SafeFetchDeps = {}): Promise<RawDiscoveredItem[]> {
  if (source.sourceType === "csv_import") {
    const csv = String(source.config?.csv ?? "");
    return normalizeImportedRows(parseCsvRows(csv), source.origin);
  }
  if (source.sourceType === "json_import") {
    const items = Array.isArray(source.config?.records) ? (source.config.records as Array<Record<string, unknown>>) : [];
    return normalizeImportedRows(items, source.origin);
  }
  if (!source.url) {
    throw new GrowthFetchError("UNSAFE_URL", `Source "${source.name}" requires a URL`);
  }
  const res = await safeFetchText(source.url, deps);
  if (source.sourceType === "rss_feed" || source.sourceType === "atom_feed") {
    return parseRssOrAtom(res.body, res.url, source.origin);
  }
  return extractWebPageItems(res.body, res.url, source.sourceType, source.origin);
}
