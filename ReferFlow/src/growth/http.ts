import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { growthDb, nowIso } from "./db.js";

export const GROWTH_USER_AGENT = "ReferFlow-Growth/0.1 (+https://github.com/nturl/openapply; polite local research)";

export type FetchErrorCode =
  | "UNSAFE_URL"
  | "SSRF_BLOCKED"
  | "LINKEDIN_BLOCKED"
  | "ROBOTS_BLOCKED"
  | "AUTH_OR_BOT_WALL"
  | "HTTP_ERROR"
  | "TIMEOUT"
  | "SIZE_LIMIT"
  | "NETWORK_ERROR";

export class GrowthFetchError extends Error {
  constructor(
    public readonly code: FetchErrorCode,
    message: string,
    public readonly url?: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "GrowthFetchError";
  }
}

const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id",
  "gclid", "fbclid", "mc_cid", "mc_eid", "ref", "gh_src",
]);

const BLOCKED_HOSTS = new Set(["localhost", "localhost.localdomain", "metadata.google.internal", "metadata"]);
const BLOCKED_SUFFIXES = [".local", ".internal", ".localhost", ".arpa", ".lan", ".home", ".corp"];

/** Canonicalize an external HTTP(S) URL for deduplication and caching. */
export function canonicalizeUrl(raw: string): string {
  const u = new URL(raw.trim());
  u.hash = "";
  u.hostname = u.hostname.toLowerCase();
  if ((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) {
    u.port = "";
  }
  for (const k of [...u.searchParams.keys()]) {
    if (TRACKING_PARAMS.has(k.toLowerCase())) u.searchParams.delete(k);
  }
  u.searchParams.sort();
  if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
    u.pathname = u.pathname.slice(0, -1);
  }
  return u.toString();
}

export function extractDomain(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

/** True for private, loopback, link-local, CGNAT, metadata, multicast, or unspecified IPv4/IPv6 addresses. */
export function isPrivateOrReservedIp(ipRaw: string): boolean {
  const ip = ipRaw.toLowerCase().trim().replace(/^\[|\]$/g, "");
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local & cloud IMDS 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 192 && b === 0) return true; // 192.0.0.0/24 & TEST-NET-1
    if (a >= 224) return true; // multicast & reserved
    return false;
  }
  if (v === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(ip) || ip.startsWith("fe80")) return true; // link-local fe80::/10
    if (ip.startsWith("ff")) return true; // multicast
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (mapped) return isPrivateOrReservedIp(mapped[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrReservedIp(v4);
    }
    return false;
  }
  return true;
}

export type LookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

export interface SafeFetchDeps {
  fetch?: typeof globalThis.fetch;
  lookup?: LookupFn;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  retries?: number;
  cacheTtlMs?: number;
  minDomainGapMs?: number;
  maxBytes?: number;
  respectRobots?: boolean;
  bypassCache?: boolean;
}

const defaultLookup: LookupFn = async (hostname) => {
  const res = await dnsLookup(hostname, { all: true, verbatim: true });
  return res.map(r => ({ address: r.address }));
};

/**
 * Validate scheme, host, credentials, LinkedIn scraping restriction, and DNS-resolved IPs (SSRF barrier).
 */
export async function assertSafePublicUrl(rawUrl: string, deps: { lookup?: LookupFn } = {}): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw new GrowthFetchError("UNSAFE_URL", `Malformed URL: ${rawUrl}`, rawUrl);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new GrowthFetchError("UNSAFE_URL", `Blocked URL scheme "${u.protocol}" (only http/https permitted)`, rawUrl);
  }
  if (u.username || u.password) {
    throw new GrowthFetchError("UNSAFE_URL", "Blocked URL containing embedded credentials", rawUrl);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) throw new GrowthFetchError("UNSAFE_URL", "Missing hostname", rawUrl);
  if (host === "linkedin.com" || host.endsWith(".linkedin.com")) {
    throw new GrowthFetchError("LINKEDIN_BLOCKED", "Automated LinkedIn fetching is disabled (use explicit CSV export or public company pages)", rawUrl);
  }
  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some(s => host.endsWith(s))) {
    throw new GrowthFetchError("SSRF_BLOCKED", `Blocked internal/local host: ${host}`, rawUrl);
  }
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new GrowthFetchError("SSRF_BLOCKED", `Blocked private or reserved IP address: ${host}`, rawUrl);
    }
    return u;
  }
  const lookup = deps.lookup ?? defaultLookup;
  let addrs: Array<{ address: string }>;
  try {
    addrs = await lookup(host);
  } catch (e) {
    throw new GrowthFetchError("NETWORK_ERROR", `DNS lookup failed for ${host}: ${e instanceof Error ? e.message : String(e)}`, rawUrl);
  }
  if (!addrs.length) {
    throw new GrowthFetchError("NETWORK_ERROR", `No DNS records for host: ${host}`, rawUrl);
  }
  for (const a of addrs) {
    if (isPrivateOrReservedIp(a.address)) {
      throw new GrowthFetchError("SSRF_BLOCKED", `Host ${host} resolved to private/reserved IP ${a.address}`, rawUrl);
    }
  }
  return u;
}

interface RobotsPolicy {
  rules: Array<{ allow: boolean; path: string }>;
  crawlDelayMs: number;
  fetchedAt: number;
}

const robotsCache = new Map<string, RobotsPolicy>();
const domainLastRequest = new Map<string, number>();

export function parseRobotsTxt(txt: string): RobotsPolicy {
  const lines = txt.split(/\r?\n/);
  let inStar = false;
  let inSpecific = false;
  const starRules: Array<{ allow: boolean; path: string }> = [];
  const specRules: Array<{ allow: boolean; path: string }> = [];
  let crawlDelayMs = 0;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) { continue; }
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === "user-agent") {
      const ua = val.toLowerCase();
      if (ua === "*") { inStar = true; inSpecific = false; }
      else if (ua.includes("referflow")) { inSpecific = true; inStar = false; }
      else { inStar = false; inSpecific = false; }
      continue;
    }
    if (!inStar && !inSpecific) continue;
    const target = inSpecific ? specRules : starRules;
    if (key === "disallow" && val) target.push({ allow: false, path: val });
    else if (key === "allow") target.push({ allow: true, path: val });
    else if (key === "crawl-delay") {
      const sec = Number(val);
      if (Number.isFinite(sec) && sec > 0) crawlDelayMs = Math.min(sec * 1000, 10_000);
    }
  }
  return { rules: specRules.length ? specRules : starRules, crawlDelayMs, fetchedAt: Date.now() };
}

export function isPathAllowedByRobots(policy: RobotsPolicy, pathWithSearch: string): boolean {
  let bestLen = -1;
  let allowed = true;
  for (const r of policy.rules) {
    if (!r.path) continue;
    if (pathWithSearch.startsWith(r.path) && r.path.length >= bestLen) {
      if (r.path.length > bestLen || r.allow) {
        bestLen = r.path.length;
        allowed = r.allow;
      }
    }
  }
  return allowed;
}

async function waitDomainSlot(host: string, minGapMs: number, sleepFn: (ms: number) => Promise<void>): Promise<void> {
  if (minGapMs <= 0) return;
  const prev = domainLastRequest.get(host) ?? 0;
  const wait = prev + minGapMs - Date.now();
  if (wait > 0) await sleepFn(wait);
  domainLastRequest.set(host, Date.now());
}

async function getRobotsPolicy(origin: string, deps: SafeFetchDeps): Promise<RobotsPolicy | undefined> {
  const cached = robotsCache.get(origin);
  if (cached && Date.now() - cached.fetchedAt < 3_600_000) return cached;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  try {
    const res = await fetchFn(`${origin}/robots.txt`, {
      headers: { "User-Agent": GROWTH_USER_AGENT },
      redirect: "error",
      signal: AbortSignal.timeout(Math.min(deps.timeoutMs ?? 12_000, 5000)),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const empty = { rules: [], crawlDelayMs: 0, fetchedAt: Date.now() };
      robotsCache.set(origin, empty);
      return empty;
    }
    const text = (await res.text()).slice(0, 65_536);
    const parsed = parseRobotsTxt(text);
    robotsCache.set(origin, parsed);
    return parsed;
  } catch {
    return undefined;
  }
}

export function looksLikeAuthOrBotBlock(status: number, body: string): boolean {
  if (status === 401 || status === 403 || status === 407 || status === 451) return true;
  const head = body.slice(0, 6000);
  return /(cf-turnstile|g-recaptcha|hcaptcha|verify you are human|just a moment\.\.\.|attention required! \| cloudflare|enable cookies and reload)/i.test(head);
}

export interface SafeFetchResult {
  url: string;
  canonicalUrl: string;
  status: number;
  contentType: string;
  body: string;
  fromCache: boolean;
}

/**
 * Safely fetch text/HTML/XML/JSON from an external URL with SSRF checks on every hop,
 * robots.txt compliance, domain rate-limiting, SQLite response caching, timeout, and retries.
 */
export async function safeFetchText(rawUrl: string, deps: SafeFetchDeps = {}): Promise<SafeFetchResult> {
  const sleepFn = deps.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const retries = deps.retries ?? 2;
  const cacheTtlMs = deps.cacheTtlMs ?? 6 * 3_600_000;
  const minGapBase = deps.minDomainGapMs ?? 600;
  const maxBytes = deps.maxBytes ?? 2_500_000;

  let current = await assertSafePublicUrl(rawUrl, deps);
  const initialCanon = canonicalizeUrl(current.toString());

  if (!deps.bypassCache) {
    const cached = growthDb().prepare(
      "SELECT canonical_url, content_type, status, body, expires_at FROM growth_fetch_cache WHERE canonical_url = ?",
    ).get(initialCanon) as { canonical_url: string; content_type: string | null; status: number; body: string; expires_at: string } | undefined;
    if (cached && cached.expires_at > nowIso()) {
      return {
        url: cached.canonical_url,
        canonicalUrl: cached.canonical_url,
        status: cached.status,
        contentType: cached.content_type ?? "text/plain",
        body: cached.body,
        fromCache: true,
      };
    }
  }

  let hop = 0;
  while (hop < 3) {
    current = await assertSafePublicUrl(current.toString(), deps);
    let minGapMs = minGapBase;
    if (deps.respectRobots !== false) {
      const policy = await getRobotsPolicy(current.origin, deps);
      if (policy) {
        if (!isPathAllowedByRobots(policy, current.pathname + current.search)) {
          throw new GrowthFetchError("ROBOTS_BLOCKED", `Blocked by robots.txt on ${current.origin}`, current.toString());
        }
        if (policy.crawlDelayMs > minGapMs) minGapMs = policy.crawlDelayMs;
      }
    }

    let lastErr: unknown;
    let redirectTo: string | undefined;
    for (let attempt = 0; attempt <= retries; attempt++) {
      await waitDomainSlot(current.hostname.toLowerCase(), minGapMs, sleepFn);
      let waitMs = 600 * 2 ** attempt;
      try {
        const res = await fetchFn(current.toString(), {
          headers: { "User-Agent": GROWTH_USER_AGENT, Accept: "application/rss+xml, application/atom+xml, application/xml, application/json, text/html, text/plain;q=0.8" },
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          await res.body?.cancel().catch(() => {});
          if (!loc) throw new GrowthFetchError("HTTP_ERROR", `Redirect ${res.status} missing Location`, current.toString(), res.status);
          redirectTo = new URL(loc, current).toString();
          break;
        }
        if (res.status === 429 || res.status >= 500) {
          const ra = Number(res.headers.get("retry-after"));
          if (Number.isFinite(ra) && ra > 0) waitMs = Math.min(ra * 1000, 10_000);
          await res.body?.cancel().catch(() => {});
          lastErr = new GrowthFetchError("HTTP_ERROR", `HTTP ${res.status} from ${current.hostname}`, current.toString(), res.status);
        } else {
          const contentLen = Number(res.headers.get("content-length") ?? 0);
          if (contentLen > maxBytes) {
            await res.body?.cancel().catch(() => {});
            throw new GrowthFetchError("SIZE_LIMIT", `Response exceeds ${maxBytes} bytes (${contentLen})`, current.toString(), res.status);
          }
          const body = await res.text();
          if (Buffer.byteLength(body, "utf8") > maxBytes) {
            throw new GrowthFetchError("SIZE_LIMIT", `Response body exceeds ${maxBytes} bytes`, current.toString(), res.status);
          }
          if (looksLikeAuthOrBotBlock(res.status, body)) {
            throw new GrowthFetchError("AUTH_OR_BOT_WALL", `Blocked by auth/anti-bot protection (HTTP ${res.status})`, current.toString(), res.status);
          }
          if (!res.ok) {
            throw new GrowthFetchError("HTTP_ERROR", `HTTP ${res.status} from ${current.toString()}`, current.toString(), res.status);
          }
          const finalCanon = canonicalizeUrl(current.toString());
          const ct = res.headers.get("content-type") ?? "text/plain";
          const fetchedAt = nowIso();
          const expiresAt = new Date(Date.now() + cacheTtlMs).toISOString();
          growthDb().prepare(`
            INSERT INTO growth_fetch_cache (canonical_url, etag, last_modified, content_type, status, body, fetched_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(canonical_url) DO UPDATE SET etag=excluded.etag, last_modified=excluded.last_modified,
              content_type=excluded.content_type, status=excluded.status, body=excluded.body,
              fetched_at=excluded.fetched_at, expires_at=excluded.expires_at
          `).run(finalCanon, res.headers.get("etag"), res.headers.get("last-modified"), ct, res.status, body, fetchedAt, expiresAt);
          return { url: current.toString(), canonicalUrl: finalCanon, status: res.status, contentType: ct, body, fromCache: false };
        }
      } catch (e) {
        if (e instanceof GrowthFetchError && e.code !== "HTTP_ERROR") throw e;
        if (e instanceof Error && e.name === "TimeoutError") {
          lastErr = new GrowthFetchError("TIMEOUT", `Request timed out after ${timeoutMs}ms`, current.toString());
        } else if (e instanceof GrowthFetchError) {
          lastErr = e;
        } else {
          lastErr = new GrowthFetchError("NETWORK_ERROR", e instanceof Error ? e.message : String(e), current.toString());
        }
      }
      if (attempt < retries) await sleepFn(waitMs);
    }

    if (redirectTo) {
      current = new URL(redirectTo);
      hop++;
      continue;
    }
    throw lastErr instanceof Error ? lastErr : new GrowthFetchError("NETWORK_ERROR", String(lastErr), current.toString());
  }

  throw new GrowthFetchError("HTTP_ERROR", "Too many redirects (>3)", rawUrl);
}

/** Test utility to reset in-memory robots and domain timing caches between test files. */
export function clearHttpCaches(): void {
  robotsCache.clear();
  domainLastRequest.clear();
}
