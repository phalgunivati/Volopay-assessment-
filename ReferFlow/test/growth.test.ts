import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempHome = mkdtempSync(join(tmpdir(), "rf-growth-"));
process.env.OPENAPPLY_HOME = tempHome;

const careersDb = await import("../src/db.js");
const gDb = await import("../src/growth/db.js");
const gHttp = await import("../src/growth/http.js");
const gSources = await import("../src/growth/sources.js");
const gEntities = await import("../src/growth/entities.js");
const gSignals = await import("../src/growth/signals.js");
const gScoring = await import("../src/growth/scoring.js");
const gContacts = await import("../src/growth/contacts.js");
const gOutreach = await import("../src/growth/outreach.js");
const gEngine = await import("../src/growth/engine.js");
const gSched = await import("../src/growth/scheduler.js");
const { ensureVolopayCampaign } = await import("../src/growth/volopay.js");
const { startServer } = await import("../src/server/http.js");

const uiDir = join(process.cwd(), "ui");
const H = { "x-referflow": "1", "content-type": "application/json" };

test("additive migration preserves Careers Mode records and enforces Growth FK/unique integrity", () => {
  careersDb.upsertJobs([{
    id: "greenhouse:acme:career-1",
    ats: "greenhouse",
    boardSlug: "acme",
    company: "Acme Corp",
    title: "Software Engineer",
    location: "Bengaluru",
    remote: false,
    description: "Build backend systems.",
    url: "https://acme.example/job/1",
    applyUrl: "https://acme.example/job/1",
  }]);
  const d = gDb.growthDb();
  const tables = (d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'growth_%'").all() as any[])
    .map(r => r.name)
    .sort();
  for (const reqTable of [
    "growth_audit_logs", "growth_campaigns", "growth_companies", "growth_company_aliases",
    "growth_company_scores", "growth_contacts", "growth_evidence", "growth_fetch_cache",
    "growth_outreach_drafts", "growth_scan_runs", "growth_signals", "growth_sources",
  ]) {
    assert.ok(tables.includes(reqTable), `Missing table: ${reqTable}`);
  }
  assert.equal(careersDb.jobStats().open, 1, "Careers Mode jobs table must stay untouched");

  // Transaction rollback safety
  assert.throws(() => {
    gDb.withGrowthTx(() => {
      gEngine.createCampaign({
        slug: "rollback-camp",
        name: "Rollback Camp",
        config: { targetRegions: ["Bengaluru"], industries: ["B2B SaaS"], targetRoles: ["CFO"] },
      });
      throw new Error("Simulated failure");
    });
  }, /Simulated failure/);
  assert.equal(gEngine.getCampaignBySlug("rollback-camp"), undefined, "Rolled-back campaign must not persist");

  // Foreign key cascade on campaign delete
  const { campaign } = gEngine.createCampaign({
    slug: "fk-camp",
    name: "FK Camp",
    config: { targetRegions: ["Bengaluru"], industries: ["B2B SaaS"], targetRoles: ["CFO"] },
  });
  const { company } = gEntities.resolveCompany(campaign.id, { displayName: "TempCo Pvt. Ltd.", websiteUrl: "https://tempco.example.com" });
  d.prepare("DELETE FROM growth_campaigns WHERE id = ?").run(campaign.id);
  assert.equal(gEntities.getCompany(company.id), undefined, "Deleting campaign must cascade-delete child companies");
});

test("URL validation, SSRF defense, DNS rebinding guard, redirect blocking, and robots/auth barriers", async () => {
  gHttp.clearHttpCaches();
  const publicLookup = async () => [{ address: "93.184.216.34" }];

  for (const unsafe of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "http://user:pass@example.com/feed.xml",
    "http://localhost:4646/api/stats",
    "http://127.0.0.1:8080/secret",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.1.5/internal",
    "http://172.16.5.4/internal",
    "http://192.168.1.1/router",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://printer.local/",
    "https://www.linkedin.com/in/someone",
  ]) {
    await assert.rejects(() => gHttp.assertSafePublicUrl(unsafe, { lookup: publicLookup }), (err: any) => {
      assert.ok(err instanceof gHttp.GrowthFetchError);
      assert.ok(["UNSAFE_URL", "SSRF_BLOCKED", "LINKEDIN_BLOCKED"].includes(err.code), `${unsafe} -> ${err.code}`);
      return true;
    });
  }

  // DNS rebinding lookup returning internal IP
  await assert.rejects(
    () => gHttp.assertSafePublicUrl("https://evil-rebind.example.com/news", { lookup: async () => [{ address: "10.20.30.40" }] }),
    (err: any) => err instanceof gHttp.GrowthFetchError && err.code === "SSRF_BLOCKED",
  );

  // Redirect SSRF into localhost must fail before hitting target
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow: /private/\n", { status: 200 });
    if (url.includes("/redir")) return new Response("", { status: 302, headers: { location: "http://127.0.0.1:4646/secret" } });
    if (url.includes("/blocked-wall")) return new Response("Verify you are human <div class='cf-turnstile'></div>", { status: 403 });
    return new Response("ok", { status: 200 });
  };
  await assert.rejects(
    () => gHttp.safeFetchText("https://safe-host.example/redir", { fetch: fakeFetch, lookup: publicLookup, minDomainGapMs: 0, sleep: async () => {} }),
    (err: any) => err.code === "SSRF_BLOCKED",
  );

  // Robots disallow compliance
  await assert.rejects(
    () => gHttp.safeFetchText("https://safe-host.example/private/data", { fetch: fakeFetch, lookup: publicLookup, minDomainGapMs: 0, sleep: async () => {} }),
    (err: any) => err.code === "ROBOTS_BLOCKED",
  );

  // Anti-bot / auth wall must stop cleanly without bypassing
  await assert.rejects(
    () => gHttp.safeFetchText("https://safe-host.example/blocked-wall", { fetch: fakeFetch, lookup: publicLookup, minDomainGapMs: 0, sleep: async () => {} }),
    (err: any) => err.code === "AUTH_OR_BOT_WALL",
  );
});

test("entity resolution, alias deduplication, conflict detection, and signal/evidence provenance", () => {
  const { campaign } = gEngine.createCampaign({
    slug: "ent-test",
    name: "Entity Test",
    config: { targetRegions: ["Bengaluru"], industries: ["B2B SaaS"], employeeMin: 30, employeeMax: 300, stageHypothesis: "Series A", targetRoles: ["CFO"] },
  });

  const a1 = gEntities.resolveCompany(campaign.id, {
    displayName: "Khatabook Tech Pvt. Ltd.",
    websiteUrl: "https://careers.khatabook.example.in/jobs",
    hqLocation: "Bengaluru",
    industry: "B2B SaaS",
  });
  const a2 = gEntities.resolveCompany(campaign.id, {
    displayName: "Khatabook Tech",
    websiteUrl: "https://khatabook.example.in",
  });
  assert.equal(a1.created, true);
  assert.equal(a2.created, false);
  assert.equal(a1.company.id, a2.company.id, "Canonical domain & legal suffix stripping must deduplicate");

  // Conflicting domain on same normalized name flags conflict rather than silent overwrite
  const a3 = gEntities.resolveCompany(campaign.id, {
    displayName: "Khatabook Tech Limited",
    canonicalDomain: "different-domain.example.org",
    hqLocation: "Mumbai",
  });
  assert.equal(a3.company.id, a1.company.id);
  assert.ok(a3.company.conflictFlags.some(f => f.includes("Domain conflict")));
  assert.ok(a3.company.conflictFlags.some(f => f.includes("HQ conflict")));

  // Evidence provenance, repeated signal idempotency, LLM verification guard, outdated & invalid claims
  const nowMs = Date.parse("2026-12-10T00:00:00Z");
  const item = {
    sourceUrl: "https://khatabook.example.in/blog/series-a?utm_source=hn",
    canonicalUrl: "https://khatabook.example.in/blog/series-a",
    title: "Khatabook Tech raises $15M Series A",
    publishedAt: "2026-11-25T00:00:00Z",
    text: "Khatabook Tech raises $15M Series A and is hiring a Head of Finance in Bengaluru.",
    excerpt: "Khatabook Tech raises $15M Series A and is hiring a Head of Finance in Bengaluru.",
    contentHash: "hash-1",
    origin: "discovered" as const,
    rawMetadata: {},
  };
  const p1 = gSignals.persistEvidenceAndSignals({ campaignId: campaign.id, companyId: a1.company.id, companyDomain: a1.company.canonicalDomain, item, nowMs });
  const p2 = gSignals.persistEvidenceAndSignals({ campaignId: campaign.id, companyId: a1.company.id, companyDomain: a1.company.canonicalDomain, item, nowMs });
  assert.equal(p1.evidenceCreated, true);
  assert.equal(p2.evidenceCreated, false, "Repeated scan must not duplicate evidence");
  assert.equal(p2.signalsCreated, 0, "Repeated scan must not duplicate signals");
  assert.equal(p1.evidence.evidenceStatus, "verified_fact", "First-party domain evidence qualifies as verified_fact");

  // Third-party unverified claim cannot be promoted to verified_fact by an LLM
  const rumorItem = {
    ...item,
    sourceUrl: "https://thirdparty-aggregator.example.net/khatabook",
    canonicalUrl: "https://thirdparty-aggregator.example.net/khatabook",
    contentHash: "hash-rumor",
    text: "Unconfirmed: hiring Finance Operations Lead.",
    excerpt: "Unconfirmed: hiring Finance Operations Lead.",
  };
  const rumorRes = gSignals.persistEvidenceAndSignals({ campaignId: campaign.id, companyId: a1.company.id, companyDomain: a1.company.canonicalDomain, item: rumorItem, nowMs });
  assert.equal(rumorRes.evidence.evidenceStatus, "unverified");
  assert.throws(() => gSignals.reviewEvidenceStatus(rumorRes.evidence.id, "verified_fact", "llm-claude"), /LLM cannot independently/);

  // Outdated & invalidated claims
  const oldItem = {
    ...item,
    canonicalUrl: "https://khatabook.example.in/old-2023",
    publishedAt: "2023-01-01T00:00:00Z",
    contentHash: "hash-old",
    text: "Opened Bengaluru hub in 2023.",
    excerpt: "Opened Bengaluru hub in 2023.",
  };
  const oldRes = gSignals.persistEvidenceAndSignals({ campaignId: campaign.id, companyId: a1.company.id, companyDomain: a1.company.canonicalDomain, item: oldItem, nowMs });
  assert.equal(oldRes.signals[0].isOutdated, true);

  const badItem = {
    ...item,
    canonicalUrl: "https://khatabook.example.in/retracted",
    contentHash: "hash-retracted",
    text: "Correction: retracted false claim, did not raise Series B.",
    excerpt: "Correction: retracted false claim, did not raise Series B.",
  };
  const badRes = gSignals.persistEvidenceAndSignals({ campaignId: campaign.id, companyId: a1.company.id, companyDomain: a1.company.canonicalDomain, item: badItem, nowMs });
  assert.equal(badRes.evidence.evidenceStatus, "invalidated");
  assert.equal(badRes.signals.every(s => !s.isValid), true);
});

test("partial source failure, HTTP 503 retry, caching, deterministic scoring, contacts, draft outreach, export", async () => {
  gHttp.clearHttpCaches();
  const { campaign } = gEngine.createCampaign({
    slug: "scan-test",
    name: "Scan & Score Test",
    config: {
      targetRegions: ["Bengaluru", "India"],
      industries: ["B2B SaaS"],
      employeeMin: 30,
      employeeMax: 300,
      stageHypothesis: "Seed to Series B",
      targetRoles: ["CFO", "Head of Finance", "Founder"],
    },
  });

  let feedHits = 0;
  let retryHits = 0;
  const pubLookup = async () => [{ address: "93.184.216.34" }];
  const rssXml = `<?xml version="1.0"?><rss><channel><item>
    <title>FinLedger Cloud raises $12M Series A</title>
    <link>https://finledger.example.com/news/series-a</link>
    <pubDate>Tue, 08 Dec 2026 10:00:00 GMT</pubDate>
    <description>Bengaluru B2B SaaS startup FinLedger Cloud (120-180 employees) raised $12M Series A and is hiring a Head of Finance in Bengaluru.</description>
  </item></channel></rss>`;
  const atomXml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry>
    <title>SpendStack SaaS</title>
    <link rel="alternate" href="https://spendstack.example.io/careers"/>
    <updated>2026-12-05T08:00:00Z</updated>
    <summary>Bengaluru SaaS team SpendStack SaaS expanding into APAC and hiring Finance Operations manager.</summary>
  </entry></feed>`;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nAllow: /\n", { status: 200 });
    if (url.includes("/rss.xml")) { feedHits++; return new Response(rssXml, { status: 200, headers: { "content-type": "application/xml" } }); }
    if (url.includes("/atom.xml")) {
      retryHits++;
      if (retryHits === 1) return new Response("busy", { status: 503 });
      return new Response(atomXml, { status: 200, headers: { "content-type": "application/atom+xml" } });
    }
    if (url.includes("/broken")) return new Response("forbidden", { status: 403 });
    return new Response("not found", { status: 404 });
  };

  gSources.registerSource({ campaignId: campaign.id, name: "RSS Source", sourceType: "rss_feed", url: "https://finledger.example.com/rss.xml", origin: "discovered" });
  gSources.registerSource({ campaignId: campaign.id, name: "Atom Retry Source", sourceType: "atom_feed", url: "https://spendstack.example.io/atom.xml", origin: "discovered" });
  gSources.registerSource({ campaignId: campaign.id, name: "Broken Source", sourceType: "company_website", url: "https://blocked.example.org/broken", origin: "discovered" });

  const run = await gEngine.runCampaignScan(campaign.id, {
    fetchDeps: { fetch: mockFetch, lookup: pubLookup, minDomainGapMs: 0, retries: 2, sleep: async () => {} },
    nowMs: Date.parse("2026-12-10T12:00:00Z"),
  });
  assert.equal(run.status, "partial_failure");
  assert.equal(run.sourcesSucceeded, 2);
  assert.equal(run.sourcesFailed, 1);
  assert.equal(retryHits, 2, "503 must trigger retry once");
  assert.equal(run.errors.length, 1);

  // Caching verification: second fetch hits SQLite growth_fetch_cache instead of mockFetch
  const cachedRes = await gHttp.safeFetchText("https://finledger.example.com/rss.xml", { fetch: mockFetch, lookup: pubLookup, minDomainGapMs: 0 });
  assert.equal(cachedRes.fromCache, true);
  assert.equal(feedHits, 1);

  // Contact verification rules
  const rankedBefore = gEngine.listRankedCompanies(campaign.id);
  const fin = rankedBefore.find(r => r.company.displayName.includes("FinLedger"))!;
  assert.throws(
    () => gContacts.saveGrowthContact({ campaignId: campaign.id, companyId: fin.company.id, fullName: "Asha Rao", verificationStatus: "verified" }),
    /Cannot mark contact as verified without/,
  );
  const { contact } = gContacts.saveGrowthContact({
    campaignId: campaign.id,
    companyId: fin.company.id,
    fullName: "Asha Rao",
    roleTitle: "Head of Finance",
    publicEmail: "asha@finledger.example.com",
    sourceUrl: "https://finledger.example.com/team",
    verificationStatus: "verified",
    verificationEvidence: "Listed as Head of Finance on FinLedger team page",
  });
  assert.equal(contact.roleCategory, "Head of Finance");

  // Scoring determinism: identical inputs + same nowMs must yield identical breakdowns
  const fixedNow = Date.parse("2026-12-10T12:00:00Z");
  const sigs = gSignals.listCompanySignals(fin.company.id);
  const contacts = gContacts.listGrowthContacts(campaign.id, fin.company.id);
  const sA = gScoring.computeCompanyScore({ company: fin.company, config: campaign.config, signals: sigs, contacts, nowMs: fixedNow });
  const sB = gScoring.computeCompanyScore({ company: fin.company, config: campaign.config, signals: sigs, contacts, nowMs: fixedNow });
  assert.deepEqual(sA, sB);
  assert.equal(sA.scoringVersion, gScoring.SCORING_VERSION_V2);
  assert.equal(sA.decisionMakerVerification, 15);
  assert.ok(sA.disclaimers.some(d => /NOT conversion probability/i.test(d)));

  // Draft-only outreach (all 3 kinds + LinkedIn)
  const d1 = gOutreach.createOutreachDraft({ campaignId: campaign.id, company: fin.company, contact, signals: sigs, draftKind: "first_touch", channel: "email" });
  const d2 = gOutreach.createOutreachDraft({ campaignId: campaign.id, company: fin.company, contact, signals: sigs, draftKind: "five_day_followup", channel: "email" });
  const d3 = gOutreach.createOutreachDraft({ campaignId: campaign.id, company: fin.company, contact, signals: sigs, draftKind: "objection_handling", channel: "linkedin" });
  assert.equal(d1.status, "draft");
  assert.equal(d2.status, "draft");
  assert.equal(d3.status, "draft");
  assert.match(d1.notes ?? "", /DRAFT-ONLY/);
  assert.match(d2.body, /5-day follow-up/i);

  // Exports (CSV, JSON, Markdown)
  const csv = gEngine.exportCampaignReport(campaign.id, "csv");
  const jsonExp = gEngine.exportCampaignReport(campaign.id, "json");
  const mdExp = gEngine.exportCampaignReport(campaign.id, "markdown");
  assert.match(csv.body, /FinLedger Cloud/);
  assert.match(jsonExp.body, /NOT conversion probability/i);
  assert.match(mdExp.body, /\| Rank \| Company \| Origin \|/);
});

test("Growth scheduler isolation from Careers autosync", async () => {
  assert.equal(gSched.growthAutoScanWanted({}), false);
  assert.equal(gSched.growthAutoScanWanted({ REFERFLOW_GROWTH_AUTOSCAN: "1" }), true);

  const scannedIds: number[] = [];
  let tickMs = Date.parse("2026-12-10T09:05:00");
  const { campaign } = ensureVolopayCampaign();
  assert.ok(campaign.id > 0);
  const activeCount = gEngine.listCampaigns().filter((c) => c.active).length;

  const sched = gSched.startGrowthScheduler({
    intervalMs: 60_000,
    scheduleTimes: ["09:00", "16:00"],
    now: () => tickMs,
    runScan: async (cid) => { scannedIds.push(cid); },
  });
  try {
    assert.equal(await sched.tick(), true);
    assert.equal(scannedIds.length, activeCount);
    assert.ok(scannedIds.includes(campaign.id));
    assert.equal(await sched.tick(), false, "Same 09:00 slot must not re-fire");
    assert.equal(scannedIds.length, activeCount);
    assert.equal(careersDb.kvGet("autosync:lastScheduledSlot"), undefined, "Careers autosync KV keys must stay untouched");
  } finally {
    sched.stop();
  }

  // Verify scheduler releases its in-flight lock even if a scan throws
  tickMs = Date.parse("2026-12-10T16:05:00");
  let failOnce = true;
  let recovered = 0;
  const schedErr = gSched.startGrowthScheduler({
    intervalMs: 60_000,
    scheduleTimes: ["09:00", "16:00"],
    now: () => tickMs,
    runScan: async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("Transient failure");
      }
      recovered++;
    },
  });
  try {
    await schedErr.tick();
    tickMs = Date.parse("2026-12-10T16:10:00");
    // Advance clock to next day 09:00 to confirm lock is released and next slot fires
    tickMs = Date.parse("2026-12-11T09:05:00");
    assert.equal(await schedErr.tick(), true);
    assert.equal(recovered, activeCount);
  } finally {
    schedErr.stop();
  }
});

test("/api/growth/* HTTP endpoints work cleanly alongside Careers Mode API", async () => {
  const srv = await startServer(0, { uiDir });
  try {
    // Careers mode check remains intact
    const jobsRes = await fetch(`${srv.url}/api/jobs`);
    assert.equal(jobsRes.status, 200);

    // Preset Volopay campaign via HTTP
    const campRes = await (await fetch(`${srv.url}/api/growth/campaigns`, {
      method: "POST", headers: H, body: JSON.stringify({ preset: "volopay" }),
    })).json() as any;
    const cid = campRes.campaign.id;

    // Import fixture CSV & test origin separation
    const impRes = await (await fetch(`${srv.url}/api/growth/campaigns/${cid}/import`, {
      method: "POST", headers: H, body: JSON.stringify({
        format: "csv",
        origin: "fixture",
        sourceName: "Fixture Test CSV",
        payload: `company,website,location,industry,employees,stage,signal\n"TestFin SaaS",https://testfin.example.com,"Bengaluru","B2B SaaS",90,"Series A","Hiring CFO and expanding in Bengaluru"`,
      }),
    })).json() as any;
    assert.equal(impRes.companiesCreated, 1);

    // Reject SSRF URL at API boundary
    const badSrc = await fetch(`${srv.url}/api/growth/campaigns/${cid}/sources`, {
      method: "POST", headers: H, body: JSON.stringify({ name: "Bad SSRF", sourceType: "rss_feed", url: "http://127.0.0.1:4646/api/stats" }),
    });
    // Registration stores URL, scanning blocks SSRF with structured error in scan run
    assert.equal(badSrc.status, 201);
    const scanRes = await (await fetch(`${srv.url}/api/growth/campaigns/${cid}/scan`, {
      method: "POST", headers: H, body: JSON.stringify({}),
    })).json() as any;
    assert.equal(scanRes.sourcesFailed, 1);
    assert.ok(scanRes.errors[0].error.includes("127.0.0.1") || scanRes.errors[0].code === "SSRF_BLOCKED");

    const companies = await (await fetch(`${srv.url}/api/growth/campaigns/${cid}/companies?origin=fixture`)).json() as any[];
    assert.equal(companies.length, 1);
    assert.equal(companies[0].company.origin, "fixture");

    // Detail + Draft + Export
    const compId = companies[0].company.id;
    const draftRes = await fetch(`${srv.url}/api/growth/campaigns/${cid}/drafts`, {
      method: "POST", headers: H, body: JSON.stringify({ companyId: compId, draftKind: "first_touch", channel: "email" }),
    });
    assert.equal(draftRes.status, 201);

    const expCsv = await fetch(`${srv.url}/api/growth/campaigns/${cid}/export?format=csv`);
    assert.equal(expCsv.status, 200);
    assert.match(await expCsv.text(), /TestFin SaaS/);

    // Verify ui/growth.js is served
    const gUi = await fetch(`${srv.url}/growth.js`);
    assert.equal(gUi.status, 200);
  } finally {
    await srv.close();
  }
});

test("Phase 3 remediation: signals-v2 false-positive filtering, date states, COO/contact separation, growth-v2 scoring, and safe v2 reprocessing", () => {
  const fixedNow = Date.parse("2026-12-10T12:00:00Z");

  // 1. False-positive rejections: Careers nav, SOC 2 / ISO 27001, and 'deal closed' in customer case study
  const noiseItem = {
    sourceUrl: "https://noisysaaS.example.com/",
    canonicalUrl: "https://noisesaas.example.com/",
    title: "NoisySaaS",
    text: [
      "Company - About Us - Careers - Partners - Privacy - Terms",
      "Explore our security: AICPA SOC 2 Type II certified and ISO 27001 GDPR HIPAA compliant.",
      "Customer ROI story: 30% more SQLs and a $45k deal closed in 15 days!",
      "Join Our Team: Careers at NoisySaaS.",
    ].join("\n"),
    excerpt: "Security SOC 2 Type II & Careers nav.",
    contentHash: "noise-1",
    origin: "discovered" as const,
    rawMetadata: {},
  };
  assert.equal(gSignals.extractSignalCandidates(noiseItem).length, 0, "Navbar Careers, SOC 2, and deal closed must extract 0 signals");

  // 2. Genuine funding + genuine active hiring role + approximate text date
  const validItem = {
    sourceUrl: "https://realsaas.example.com/news",
    canonicalUrl: "https://realsaas.example.com/news",
    title: "RealSaaS News",
    text: "February 13, 2025: RealSaaS raised $18M Series A led by Peak XV and is actively hiring a Financial Controller in Bengaluru.",
    excerpt: "February 13, 2025: RealSaaS raised $18M Series A...",
    contentHash: "valid-1",
    origin: "discovered" as const,
    rawMetadata: {},
  };
  const validSigs = gSignals.extractSignalCandidates(validItem);
  assert.ok(validSigs.some(s => s.signalType === "funding"), "Genuine funding round must be extracted");
  assert.ok(validSigs.some(s => s.signalType === "hiring"), "Specific active role hiring must be extracted");
  assert.equal(validSigs[0].dateState, "approximate_publication_date");
  assert.equal(validSigs[0].isHistorical, true, "Feb 2025 relative to Dec 2026 (>365d) must be historical context");

  // 3. Missing publication dates NEVER substitute discoveredAt
  const undatedDate = gSignals.resolveSignalDateState(undefined, "Marketing copy © 2026 All rights reserved", fixedNow);
  assert.equal(undatedDate.dateState, "unknown_publication_date");
  assert.equal(undatedDate.effectiveDate, undefined);

  // 4. Contact separation: COO is operations_stakeholder, never finance_decision_maker
  assert.equal(gContacts.classifyDecisionMakerRole("COO"), "COO");
  assert.equal(gContacts.classifyContactClass("COO", "verified"), "operations_stakeholder");
  assert.equal(gContacts.classifyContactClass("Head of Finance", "verified"), "finance_decision_maker");
  assert.equal(gContacts.classifyContactClass("Co-Founder & CEO", "verified"), "company_leadership");
  assert.equal(gContacts.classifyContactClass("CFO", "needs_review"), "unknown_or_unverified");

  // 5. Campaign with v1 history, 404 broken URL, HQ conflict, and high ICP with 0 valid signals -> safe v2 reprocessing
  const { campaign } = gEngine.createCampaign({
    slug: "phase3-reprocess-test",
    name: "Phase 3 Reprocess Test",
    config: {
      targetRegions: ["Bengaluru", "India"],
      industries: ["B2B SaaS"],
      employeeMin: 30,
      employeeMax: 300,
      stageHypothesis: "Seed to Series B",
      targetRoles: ["CFO", "Head of Finance", "COO", "Founder"],
    },
  });

  const cBad = gEntities.resolveCompany(campaign.id, {
    displayName: "ZeroSignalICP",
    canonicalDomain: "zerosignal.example.com",
    hqLocation: "Bengaluru",
    industry: "B2B SaaS",
    employeeEstimateMin: 120,
    employeeEstimateMax: 160,
    fundingStage: "Series A",
    origin: "discovered",
  }).company;

  // Register broken 404 source and uncorroborated contact pointing to it
  const brokenSrc = gSources.registerSource({
    campaignId: campaign.id,
    name: "Broken About Page",
    sourceType: "company_website",
    url: "https://zerosignal.example.com/about",
    origin: "discovered",
  });
  careersDb.getDb().prepare("UPDATE growth_sources SET last_status = 'error', last_error = 'HTTP_ERROR: HTTP 404' WHERE id = ?").run(brokenSrc.id);

  // Simulate legacy v1 false-positive signal + v1 score persisted beforehand
  const v1Res = gSignals.persistEvidenceAndSignals({
    campaignId: campaign.id,
    companyId: cBad.id,
    sourceId: brokenSrc.id,
    companyDomain: cBad.canonicalDomain,
    extractionVersion: gSignals.EXTRACTION_VERSION_V1,
    item: noiseItem,
    nowMs: fixedNow,
  });
  gContacts.saveGrowthContact({
    campaignId: campaign.id,
    companyId: cBad.id,
    fullName: "Ravi Kumar",
    roleTitle: "COO",
    sourceUrl: "https://zerosignal.example.com/about",
    verificationStatus: "verified",
    verificationEvidence: "Legacy entry pointing to /about",
  });

  // Insert fake v1 noise row + compute v1 baseline
  careersDb.getDb().prepare(`
    INSERT INTO growth_signals (campaign_id, company_id, evidence_id, signal_type, summary, excerpt, source_url, published_at, discovered_at, evidence_status, extraction_version, confidence, is_outdated, is_valid, validation_notes, created_at)
    VALUES (?, ?, ?, 'funding', 'Funding / capital event: "closed" — A $45k deal closed in 15 days', 'deal closed', 'https://zerosignal.example.com/', NULL, '2026-12-10T10:00:00Z', 'verified_fact', 'signals-v1', 0.9, 0, 1, NULL, '2026-12-10T10:00:00Z')
  `).run(campaign.id, cBad.id, v1Res.evidence.id);
  gEngine.rescoreCampaign(campaign.id, fixedNow, gScoring.SCORING_VERSION_V1);

  // Second company with genuine dated historical signal + HQ conflict + verified COO on cached HTML
  const cHist = gEntities.resolveCompany(campaign.id, {
    displayName: "HistCloud",
    canonicalDomain: "histcloud.example.com",
    hqLocation: "Hyderabad",
    industry: "B2B SaaS",
    employeeEstimateMin: 150,
    employeeEstimateMax: 200,
    fundingStage: "Series B",
    origin: "discovered",
  }).company;
  gEntities.resolveCompany(campaign.id, { displayName: "HistCloud", canonicalDomain: "histcloud.example.com", hqLocation: "Bengaluru" });

  gSources.registerSource({
    campaignId: campaign.id,
    name: "HistCloud News",
    sourceType: "company_announcements",
    url: "https://histcloud.example.com/news",
    origin: "discovered",
  });
  careersDb.getDb().prepare(`
    INSERT OR REPLACE INTO growth_fetch_cache (canonical_url, status, body, fetched_at, expires_at)
    VALUES ('https://histcloud.example.com/news', 200, '<html><body><h1>HistCloud News</h1><p>February 13, 2025: HistCloud raised $20M Series B led by Lightspeed. Priya Nair serves as COO.</p></body></html>', '2026-12-10T10:00:00Z', '2026-12-11T10:00:00Z')
  `).run();
  gContacts.saveGrowthContact({
    campaignId: campaign.id,
    companyId: cHist.id,
    fullName: "Priya Nair",
    roleTitle: "COO",
    sourceUrl: "https://histcloud.example.com/news",
    verificationStatus: "verified",
    verificationEvidence: "Listed on HistCloud news page as COO",
  });

  // Reprocess cleanly under signals-v2 / growth-v2
  const rep = gEngine.reprocessCampaign(campaign.id, { nowMs: fixedNow });
  assert.ok(rep.v1Audited.rejected >= 1, "Legacy v1 false-positive funding signal must be audited as rejected");
  assert.ok(rep.contactsSummary.downgraded >= 1, "Broken 404 contact must be downgraded to needs_review");

  // Preserve both growth-v1 and growth-v2 independently
  const sBadV1 = gScoring.getCompanyScore(campaign.id, cBad.id, gScoring.SCORING_VERSION_V1)!;
  const sBadV2 = gScoring.getCompanyScore(campaign.id, cBad.id, gScoring.SCORING_VERSION_V2)!;
  assert.ok(sBadV1.totalScore > sBadV2.totalScore, "growth-v2 score must drop sharply relative to inflated growth-v1");
  assert.ok(sBadV2.totalScore <= 45, "Zero valid buying signals must cap high-ICP company <= 45");
  assert.equal(sBadV2.recency, 0, "Missing publication date must give 0 recency");
  assert.ok((sBadV2.breakdown.penalties ?? []).some(p => p.code === "BROKEN_SOURCE_PAGES"));

  const sHistV2 = gScoring.getCompanyScore(campaign.id, cHist.id, gScoring.SCORING_VERSION_V2)!;
  assert.equal(sHistV2.recency, 0, "Historical (>365d) announcement must get 0 recency");
  assert.equal(sHistV2.decisionMakerVerification, 7, "COO must score as operations_stakeholder (7), not Finance DM (15)");
  assert.ok((sHistV2.breakdown.penalties ?? []).some(p => p.code === "COMPANY_CONFLICTS"));
  assert.equal(gScoring.listCompanyScoreHistory(campaign.id, cBad.id).length, 2, "Both growth-v1 and growth-v2 histories must remain stored");

  // Deterministic reproducibility
  const detA = gEngine.listRankedCompanies(campaign.id);
  const detB = gEngine.listRankedCompanies(campaign.id);
  assert.deepEqual(detA.map(x => x.score.totalScore), detB.map(x => x.score.totalScore));
});

test("ensureVolopayDemoSeed is gated behind cloud/demo env and idempotently seeds companies, scores, contacts, and drafts", async () => {
  const { execFileSync } = await import("node:child_process");
  const { ensureVolopayDemoSeed } = await import("../src/growth/volopay.js");
  // Default env: strict no-op
  assert.deepEqual(ensureVolopayDemoSeed({}), { seeded: false, companies: 0 });

  // Cloud/demo env in a fresh isolated home (including when preset campaign already exists with 0 companies)
  const freshHome = mkdtempSync(join(tmpdir(), "rf-seed-"));
  const script = `
    import assert from "node:assert/strict";
    import { ensureVolopayCampaign, ensureVolopayDemoSeed } from "./src/growth/volopay.ts";
    import { listRankedCompanies } from "./src/growth/engine.ts";
    import { listOutreachDrafts } from "./src/growth/outreach.ts";
    import { SCORING_VERSION_V2 } from "./src/growth/scoring.ts";
    const { campaign } = ensureVolopayCampaign();
    const s1 = ensureVolopayDemoSeed({ RENDER: "true" });
    assert.equal(s1.seeded, true);
    assert.equal(s1.campaignId, campaign.id);
    assert.equal(s1.companies, 15);
    const ranked = listRankedCompanies(campaign.id);
    assert.equal(ranked.length, 15);
    assert.ok(ranked.every(r => r.score.scoringVersion === SCORING_VERSION_V2));
    assert.equal(listOutreachDrafts(campaign.id).length, 6);
    const s2 = ensureVolopayDemoSeed({ RENDER: "true" });
    assert.equal(s2.seeded, false);
    assert.equal(s2.companies, 15);
  `;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    env: { ...process.env, OPENAPPLY_HOME: freshHome },
    stdio: "pipe",
  });
});
