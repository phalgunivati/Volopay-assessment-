# ReferFlow Growth Mode — Implementation, Verification & Volopay Demonstration Report

**Date:** 2026-12-10
**Workspace:** `ReferFlow`
**Runtime:** Windows 11, Node.js `v24.13.0`, TypeScript `5.9.0` (`ES2023` / `NodeNext`), `node:sqlite` (`WAL` mode)
**Dashboard URL:** http://127.0.0.1:4646 (`#/growth` for Growth Mode, `#/matches` for Careers Mode)

---

## 1. Repository Audit

### What Already Existed
- Modular TypeScript application compiled from `ReferFlow/src/` to `ReferFlow/dist/` (`npm run typecheck`, `npm run build`, `npm test` via `node --import tsx --test "test/**/*.test.ts"`).
- Persistent SQLite state managed by [db.ts](./ReferFlow/src/db.ts) in `%USERPROFILE%\.referflow\referflow.db` (`12,688` job rows preserved; `9,819` open roles across `21` ATS boards).
- Careers Mode components: job matching ([match.ts](./ReferFlow/src/match.ts)), ATS syncing ([sync.ts](./ReferFlow/src/sync.ts)), Careers autosync scheduler ([autosync.ts](./ReferFlow/src/autosync.ts)), personal profile/resume state (`profile.json`, `resume.json`), loopback HTTP server ([http.ts](./ReferFlow/src/server/http.ts)), and hash-routed vanilla JS UI ([app.js](./ReferFlow/ui/app.js)).
- HTML/date helpers in [text.ts](./ReferFlow/src/text.ts) (`htmlToText`, `decodeEntities`, `toIso`, `truncateWords`).

### What Was Missing
- No B2B prospecting campaign model, source registry, URL-canonicalization/SSRF fetch pipeline, entity-resolution/alias store, provenance-backed business signal extractor, deterministic scoring breakdown, public decision-maker verification ledger, draft-only outreach pack generator, or isolated Growth scheduler.

### What Was Reused vs. Left Untouched
- **Reused cleanly:** `getDb()` connection handle from `src/db.ts`, loopback HTTP guard/body reader/JSON responder in `src/server/http.ts`, HTML/date text utilities in `src/text.ts`, and sidebar routing shell in `ui/app.js`.
- **Preserved untouched (100% unchanged):**
  - Careers source modules: `src/match.ts`, `src/profile.ts`, `src/sync.ts`, `src/autosync.ts`, `src/sources/*`, `src/db.ts`.
  - User personal data backed up to `%USERPROFILE%\.referflow\backups\pre-growth-mode\` and verified byte-identical after completion via SHA-256:
    - `profile.json`: `5D8BAE760CBAB7ECF0DDB46703764980E7D2C6E94ED8E5B7C7FD6B2579FDACB8`
    - `resume.json`: `96AE4C6D096AC94630EFB2F29485AA8F4E2DB60558E4225BA6738E83410C8685`
  - Existing Careers SQLite rows (`jobs`, `kv`, `contacts`, `applications`, `outreach`, `sync_runs`) remain intact; `/api/matches` returns `HTTP 200` and `#/matches` renders `31 matches · 0 verified · 30 manual review · 1 unsuitable` unchanged.

---

## 2. Architecture Report

Growth Mode is implemented as an isolated vertical slice inside `ReferFlow/src/growth/` with minimal delegation hooks in `src/server/http.ts`, `src/cli.ts`, and `ui/app.js`:

| File | Responsibility |
|---|---|
| [types.ts](./ReferFlow/src/growth/types.ts) | Isolated domain types: `RecordOrigin` (`discovered` \| `imported` \| `fixture`), `GrowthSourceType`, `GrowthSignalType`, `EvidenceStatus`, `VerificationStatus`, `GrowthCampaign`, `GrowthCompany`, `GrowthSource`, `GrowthEvidence`, `GrowthSignal`, `GrowthContact`, `GrowthScanRun`, `GrowthScoreBreakdown`, `GrowthOutreachDraft`, `GrowthAuditRecord`. |
| [db.ts](./ReferFlow/src/growth/db.ts) | Lazy additive schema initializer (`growthDb()`), `WeakSet<DatabaseSync>` one-shot per-DB runner, `PRAGMA foreign_keys = ON`, `withGrowthTx()` transaction wrapper, `recordAudit()`, `listAuditLogs()`, and row mappers. |
| [http.ts](./ReferFlow/src/growth/http.ts) | `canonicalizeUrl()`, `isPrivateOrReservedIp()` (IPv4 + IPv6 + hex `::ffff:XXXX:YYYY` IPv4-mapped ranges), `assertSafePublicUrl()` (scheme, embedded credentials, LinkedIn host block, DNS lookup check), `robots.txt` fetcher/rule evaluator, per-domain rate limiter, SQLite `growth_fetch_cache` with `ETag`/`If-Modified-Since`, retry/backoff on `429`/`5xx`, and `AUTH_OR_BOT_WALL` stop detection. |
| [sources.ts](./ReferFlow/src/growth/sources.ts) | Source adapters (`rss_feed`, `atom_feed`, `company_announcements`, `company_careers`, `company_website`, `user_url`, `csv_import`, `json_import`), RFC-4180 `parseCsvRows()`, `extractWebPageItems()` (HTML title/meta/JSON-LD `@graph` org & date extraction), `parseRssOrAtom()`, `normalizeImportedRows()`, `registerSource()`, `fetchSourceItems()`. |
| [entities.ts](./ReferFlow/src/growth/entities.ts) | `normalizeCompanyName()`, `normalizeDomain()` (excluding shared hosts such as `greenhouse.io`, `lever.co`, `ashbyhq.com`, `workday.com`, `prnewswire.com`), alias resolution, duplicate suppression, and entity conflict flagging (`Domain conflict`, `HQ conflict`). |
| [signals.ts](./ReferFlow/src/growth/signals.ts) | Rule-based `signals-v1` extractor covering `hiring`, `funding`, `expansion`, `new_offices`, `leadership_change`, `operational_growth`; enforces `verified_fact` vs. `hypothesis` vs. `unverified` vs. `invalidated`, flags signals >365 days outdated (`isSignalOutdated()`), detects retractions/invalidation phrases, and blocks actor `"llm"` from promoting claims to `verified_fact`. |
| [scoring.ts](./ReferFlow/src/growth/scoring.ts) | Deterministic `growth-v1` scoring engine separating `icpFit` (0–35), `signalStrength` (0–30), `recency` (0–15), `evidenceConfidence` (0–10), and `decisionMakerVerification` (0–10); emits structured reasons and explicit non-probability disclaimers. |
| [contacts.ts](./ReferFlow/src/growth/contacts.ts) | Decision-maker role classifier (`cfo`, `head_of_finance`, `finance_ops`, `founder`, `coo`, `other`) and provenance-gated storage (`verified` requires both `sourceUrl` and `verificationEvidence`). |
| [outreach.ts](./ReferFlow/src/growth/outreach.ts) | Template generator for `first_touch`, `five_day_followup`, and `objection_handling` across `email` / `linkedin` / `other`, citing verified company evidence IDs and locked to `status: "draft"`. |
| [engine.ts](./ReferFlow/src/growth/engine.ts) | Campaign CRUD, `runCampaignScan()` (per-source error isolation producing `completed` / `partial_failure` / `failed`), `importStructuredRecords()`, `rescoreCampaign()`, `listRankedCompanies()`, `getCompanyDetailView()`, and `exportCampaignReport()` (`csv`, `json`, `markdown`). |
| [volopay.ts](./ReferFlow/src/growth/volopay.ts) | Idempotent `ensureVolopayCampaign()` preset (Bengaluru, B2B SaaS, 30–300 employees, Seed–Series B hypothesis, target decision-makers: CFO, Head of Finance, Finance Operations, Founder, COO). Contains campaign config only; zero seeded fake companies. |
| [scheduler.ts](./ReferFlow/src/growth/scheduler.ts) | Independent unref'd polling scheduler (`REFERFLOW_GROWTH_AUTOSCAN=1`, isolated `growth:sched:*` KV keys, zero collision with `autosync:*`). |
| [routes.ts](./ReferFlow/src/growth/routes.ts) | Isolated `/api/growth/*` REST router wired via `segs[1] === "growth"` in [http.ts](./ReferFlow/src/server/http.ts). |
| [growth.js](./ReferFlow/ui/growth.js) | Minimal operator UI at `#/growth` loaded lazily from [app.js](./ReferFlow/ui/app.js): campaign selector/Volopay preset button, origin/score/signal/search filters, source registration & live scan trigger, CSV/JSON import, ranked companies table, full company detail drawer (score components, signals/evidence status controls, verified contacts, draft-only outreach generator), and export links. |

---

## 3. Database Migration Report

- **Strategy:** Additive-only DDL executed lazily inside `growthDb()` (`CREATE TABLE IF NOT EXISTS ...` + `CREATE INDEX IF NOT EXISTS ...`).
- **Schema Version:** `GROWTH_SCHEMA_VERSION = 1`.
- **Tables Created (12 additive tables):**
  1. `growth_campaigns` — `slug` `UNIQUE`
  2. `growth_companies` — FK `campaign_id` `ON DELETE CASCADE`, `UNIQUE(campaign_id, normalized_name)`, partial unique index `idx_growth_companies_domain` on `(campaign_id, lower(canonical_domain))`
  3. `growth_company_aliases` — FK `company_id` `ON DELETE CASCADE`, `UNIQUE(company_id, normalized_alias, alias_type)`
  4. `growth_sources` — FK `campaign_id` `ON DELETE CASCADE`, partial unique index `idx_growth_sources_url` on `(campaign_id, source_type, lower(url))`
  5. `growth_fetch_cache` — `canonical_url` `PRIMARY KEY`, `etag`, `last_modified`, `status`, `expires_at`
  6. `growth_evidence` — FKs to `growth_campaigns`, `growth_companies`, `growth_sources`, `UNIQUE(campaign_id, canonical_url, content_hash, extraction_version)`
  7. `growth_signals` — FKs to `growth_campaigns`, `growth_companies`, `growth_evidence`, `UNIQUE(company_id, evidence_id, signal_type)`
  8. `growth_contacts` — FKs to `growth_campaigns`, `growth_companies`, partial unique indexes `idx_growth_contacts_profile` and `idx_growth_contacts_email`
  9. `growth_scan_runs` — FK `campaign_id` `ON DELETE CASCADE`, index `idx_growth_runs_campaign`
  10. `growth_company_scores` — FKs to `growth_campaigns`, `growth_companies`, `UNIQUE(campaign_id, company_id, scoring_version)`, index `idx_growth_scores_rank`
  11. `growth_outreach_drafts` — FKs to `growth_campaigns`, `growth_companies`, `growth_contacts` (`ON DELETE SET NULL`), index `idx_growth_drafts_company`
  12. `growth_audit_logs` — FK `campaign_id` `ON DELETE CASCADE`, index `idx_growth_audit_campaign`
- **Verification:** Confirmed all 12 tables reside cleanly alongside existing Careers tables without modifying `jobs`, `applications`, `outreach`, `contacts`, or `kv` Careers state.

---

## 4. API Documentation (`/api/growth/*`)

All mutating endpoints (`POST`) are guarded by ReferFlow's existing loopback host check and `x-referflow: 1` CSRF guard from `src/server/http.ts`.

| Method & Path | Purpose | Key Payload / Query Params |
|---|---|---|
| `GET /api/growth/campaigns` | List all Growth campaigns | — |
| `POST /api/growth/campaigns` | Create custom campaign or Volopay preset | `{ preset: "volopay" }` OR `{ slug, name, description?, origin?, config }` |
| `GET /api/growth/campaigns/:id` | Get campaign config, counts (`sources`, `companies`, `runs`), and `latestRun` | — |
| `GET /api/growth/campaigns/:id/sources` | List registered sources for campaign | — |
| `POST /api/growth/campaigns/:id/sources` | Register a source (`rss_feed`, `atom_feed`, `company_announcements`, `company_careers`, `company_website`, `user_url`, `csv_import`, `json_import`) | `{ name, sourceType, url?, origin?, enabled?, config? }` |
| `POST /api/growth/campaigns/:id/scan` | Execute scan run across enabled web/feed sources with SSRF & robots checks | `{ sourceIds?: number[] }` |
| `GET /api/growth/campaigns/:id/runs` | List scan run history (`completed`, `partial_failure`, `failed`, `errors`) | — |
| `POST /api/growth/campaigns/:id/import` | Structured CSV/JSON import with explicit `origin` tagging | `{ format: "csv" \| "json", sourceName?, origin?, payload }` |
| `GET /api/growth/campaigns/:id/companies` | List ranked companies with scores and signal counts | `?origin=&minScore=&signalType=&q=` |
| `GET /api/growth/campaigns/:id/companies/:companyId` | Full company detail (`company`, `score`, `aliases`, `signals`, `evidence`, `contacts`, `drafts`) | — |
| `POST /api/growth/campaigns/:id/rescore` | Deterministically recompute `growth-v1` scores across all companies in campaign | `{}` |
| `POST /api/growth/campaigns/:id/evidence/:evidenceId/review` | Operator review of evidence status (`verified_fact`, `hypothesis`, `unverified`, `invalidated`; `"llm"` actor cannot set `verified_fact`) | `{ status, actor?, reason? }` |
| `GET /api/growth/campaigns/:id/contacts` | List campaign or company contacts | `?companyId=` |
| `POST /api/growth/campaigns/:id/contacts` | Save or update decision-maker contact (`verified` requires `sourceUrl` + `verificationEvidence`) | `{ companyId, fullName, roleTitle?, publicProfileUrl?, publicEmail?, location?, sourceUrl?, verificationStatus?, verificationEvidence?, origin? }` |
| `POST /api/growth/campaigns/:id/contacts/:contactId/verify` | Update contact verification status with evidence provenance | `{ verificationStatus, verificationEvidence, sourceUrl?, actor? }` |
| `GET /api/growth/campaigns/:id/drafts` | List outreach drafts (optional `?companyId=`) | `?companyId=` |
| `POST /api/growth/campaigns/:id/drafts` | Generate strictly draft-only outreach (`status: "draft"`) citing verified company evidence | `{ companyId, contactId?, draftKind: "first_touch" \| "five_day_followup" \| "objection_handling", channel: "email" \| "linkedin" \| "other" }` |
| `GET /api/growth/campaigns/:id/audit` | List immutable audit records | `?limit=` |
| `GET /api/growth/campaigns/:id/export` | Export ranked companies and provenance breakdown | `?format=json\|csv\|markdown` |

---

## 5. Verification & Test Results

All checks below were executed after the final source code edit:

| Check | Exact Command | Result | Exact Counts / Output |
|---|---|---|---|
| TypeScript check | `npm run typecheck` | PASS (`exit 0`) | `0` type errors |
| Production build | `npm run build` | PASS (`exit 0`) | Clean compilation to `ReferFlow/dist/` |
| Full test suite | `npm test` (`node --import tsx --test "test/**/*.test.ts"`) | PASS (`exit 0`) | **393 total: 387 passed, 0 failed, 6 skipped** |
| Growth unit tests | `npx tsx --test test/growth.test.ts` (included inside `npm test`) | PASS (`exit 0`) | **6 / 6 passed**: additive migration & FK/unique/transaction rollback; SSRF/DNS/IPv6 `[::ffff:127.0.0.1]`/redirect/robots/Turnstile guards; entity alias dedup & conflict detection + signal/evidence provenance + invalidation/outdated + LLM guard; HTTP 503 retry + conditional ETag cache + partial scan failure + deterministic scoring + contact verification + draft-only outreach + CSV/JSON/Markdown exports; Growth scheduler isolation + failure lock release; live `/api/growth/*` alongside `/api/jobs`. |
| Security audit | `npm audit` | PASS (`exit 0`) | `found 0 vulnerabilities` |
| Application health | `node .\dist\cli.js doctor` | PASS (`exit 0`) | `6 / 6` checks OK (`node 24.13.0`, `chromium for playwright (installed)`, `state dir %USERPROFILE%\.referflow`, `job index: 9819 open roles, 21 boards`, `resume imported`, `profile complete`) |
| Live HTTP & Browser UI | Playwright browser subagent at http://127.0.0.1:4646 (`1280x800`) | PASS | `#/growth` rendered Volopay campaign + all 15 ranked companies + SpotDraft detail view + 0 JS console errors; `#/matches` Careers Mode rendered `31 matches · 0 verified · 30 manual review · 1 unsuitable` unchanged (`C:/Users/mohit/.gemini/antigravity/brain/ba9ce17c-b9e0-4f29-95ba-759ec1e64d98/browser_evidence/84671f04-71f7-46aa-931c-fef4d6c893f5/final_step_20.png`) |

*(Note: The 6 skipped tests are pre-existing optional Careers checks requiring an external TeX engine or `OPENAPPLY_TEST_BROWSER_PATH`.)*

---

## 6. Security & Reliability Report

- **SSRF & DNS Rebinding Protection:** `assertSafePublicUrl()` restricts schemes to `http:` / `https:`, rejects embedded credentials (`user:pass@`), blocks localhost/internal hostnames, validates every resolved DNS IP against RFC1918, loopback (`127.0.0.0/8`, `::1`), link-local/cloud metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), ULA (`fc00::/7`), and IPv4-mapped IPv6 addresses (including hex-normalized `[::ffff:7f00:1]`), and re-validates every HTTP `3xx` `Location` redirect hop (`redirect: "manual"`).
- **Access Control & Anti-Bot Compliance:** Blocks LinkedIn URLs (`linkedin.com`, `*.linkedin.com`) cleanly via `LINKEDIN_BLOCKED`, parses and obeys `robots.txt` `Disallow` directives before fetching pages, enforces per-domain request spacing (`900ms` default), and halts cleanly with `AUTH_OR_BOT_WALL` on login walls, Cloudflare Turnstile, reCAPTCHA, or hCaptcha markers without attempting any bypass.
- **Caching & Fault Tolerance:** Successful HTML/XML responses cache into `growth_fetch_cache` with `ETag`/`Last-Modified` conditional requests; `429` and `5xx` errors undergo bounded retry backoff, while `4xx` / network / blocked sources log structured errors into `growth_scan_runs.errors_json` without failing healthy sources (`status: "partial_failure"`).
- **Fact Integrity & Draft-Only Guardrails:**
  - `reviewEvidenceStatus()` rejects any `actor` matching `"llm"` attempting to mark evidence `verified_fact`.
  - `saveGrowthContact()` and `verifyGrowthContact()` throw `Policy violation` if `verificationStatus === "verified"` lacks both `sourceUrl` and `verificationEvidence`; no email guessing or pattern synthesis exists anywhere in Growth Mode.
  - `createOutreachDraft()` enforces `status = "draft"` at persistence and has no automated transport (`mailto:`/SMTP/API send paths are intentionally omitted).
  - `growth-v1` scoring explicitly outputs disclaimers stating the score reflects ICP fit and documented evidence only, **never** conversion probability.

---

## 7. Known Limitations

1. **JavaScript-Rendered Career Portals:** `fetchSourceItems()` fetches static HTML/RSS/Atom politely without headless Chromium execution; React/Ashby/Greenhouse SPAs with minimal static HTML yield fewer hiring keywords on homepage HTML alone unless paired with an RSS/Atom feed or dedicated ATS/announcement URL.
2. **HTML Headline HQ Extraction Heuristic:** `inferCompanyFromItem()` takes the first recognized Indian city regex match in page text during initial crawl (for instance, matching `Hyderabad` on TrueFoundry's careers text and `Gurugram` in Decentro's footer before Bengaluru HQ metadata was imported, raising intentional `HQ conflict` review flags for operator adjudication).
3. **Rule-Based Extraction Recall:** `signals-v1` uses transparent keyword/sentence rules rather than external LLM APIs; nuanced operational growth phrasing without matching trigger terms can be under-extracted, while marketing boilerplate mentioning `"Series"` or `"expansion"` creates candidate signals requiring human review.
4. **Minor UI Wrapping at `1280x800`:** Browser inspection observed the `discovered` pill wrapping across two lines in the ranked summary table and the `Markdown` export button wrapping onto a second toolbar row; no functional or clipping impact occurred.
5. **Not Production-Hardened Multi-Tenant Infrastructure:** Single-user loopback HTTP + local SQLite architecture; intended for operator verification and local intelligence workflows, not public internet deployment.

---

## 8. Local Setup Instructions

```powershell
cd ReferFlow
npm ci
npm run typecheck
npm run build
npm test
node .\dist\cli.js doctor
```

Start the dashboard (Careers Mode + Growth Mode on port `4646`):

```powershell
node .\dist\cli.js ui --market india
```

Open http://127.0.0.1:4646/#/growth in Chromium/Edge/Firefox.

- **Optional independent Growth autoscan scheduler:** Set `$env:REFERFLOW_GROWTH_AUTOSCAN = "1"` before launching `ui`; Careers `OPENAPPLY_AUTOSYNC` stays isolated on `autosync:*` KV keys while Growth uses `growth:sched:*`.

---

## 9. Volopay Demonstration Results (15 Real Bengaluru B2B SaaS Companies)

The live demonstration campaign (`slug: volopay-bengaluru-b2b-saas`, campaign `id: 1`, `origin: imported` config) was executed end-to-end against http://127.0.0.1:4646/api/growth/*:

1. **Live Source Registration & Scan (`scan_run #1`):**
   - Registered **29 real official public URLs** (`origin: "discovered"`) across **15 real Bengaluru B2B SaaS companies** (websites, `/careers`, `/about`, `/newsroom`, `/blog`).
   - Result: `status: "partial_failure"` — **25 / 29 sources succeeded (`HTTP 200`)**, **4 sources returned honest HTTP 404** (`atomicwork.com/about`, `atomicwork.com/careers`, `atomicwork.com/newsroom`, `zluri.com/about`), discovering **15 unique companies**, **25 live web evidence records**, and **38 extracted signals**.
2. **Structured Firmographic Enrichment (`origin: "imported"`):**
   - Imported verified public headcount ranges, Seed–Series B stages, and Bengaluru hub/HQ records (`source_id: 30`, `origin: "imported"`, `companiesCreated: 0`, `evidenceCreated: 15`, `signalsCreated: 13`) mapped by `canonicalDomain` so every company preserved `origin: "discovered"` while separating `"imported"` evidence from live `"discovered"` web evidence.
3. **Public Contact Verification & Draft-Only Outreach:**
   - Recorded publicly documented executives (Heads of Finance, COOs, Founders/CEOs) with explicit `sourceUrl` and `verificationEvidence` (`0` guessed emails).
   - Generated **9 draft-only outreach packs** (`first_touch`, `five_day_followup`, `objection_handling`, all `status: "draft"`) for the top 3 prospects (SpotDraft, Scrut, Zluri).
4. **Verified Export Endpoints:** Verified `HTTP 200` on `/api/growth/campaigns/1/export?format=csv` (`4,563` bytes), `json` (`148,377` bytes), and `markdown` (`1,950` bytes).

### Final Volopay Ranked Shortlist (`growth-v1`)

| Rank | Company | Domain | Origin | HQ (Conflicts) | Employees | Stage | Total | Breakdown (`ICP/Sig/Rec/Evid/DM`) | Public Decision-Maker (`verified`, no guessed email) |
|---:|---|---|---|---|---|---|---:|---|---|
| 1 | SpotDraft | `spotdraft.com` | `discovered` | Bengaluru | 200–250 | Series B | **100** | `35 / 30 / 15 / 10 / 10` | Akshay Verma (COO) |
| 2 | Scrut | `scrut.io` | `discovered` | Bengaluru | 120–150 | Series A | **94** | `35 / 24 / 15 / 10 / 10` | Aayush Ghosh Choudhury (Co-Founder & CEO) |
| 3 | Zluri | `zluri.com` | `discovered` | Bengaluru | 100–130 | Series B | **94** | `35 / 24 / 15 / 10 / 10` | Sethu Meenakshisundaram (Co-Founder & COO) |
| 4 | Appsmith | `appsmith.com` | `discovered` | Bengaluru | 50–80 | Series B | **93.2** | `35 / 23.2 / 15 / 10 / 10` | Abhishek Nayak (Co-founder & CEO) |
| 5 | Atomicwork | `atomicwork.com` | `discovered` | Bengaluru | ~150 | Series A | **92** | `35 / 22 / 15 / 10 / 10` | Kailash Iyer (Head of Finance); Vijay Rayapati (Co-Founder & CEO) |
| 6 | Pazcare | `pazcare.com` | `discovered` | Bengaluru | 250–275 | Series A | **92** | `35 / 22 / 15 / 10 / 10` | Sanchit Malik (Co-founder & CEO) |
| 7 | Hevo Data | `hevodata.com` | `discovered` | Bengaluru | 250–260 | Series B | **88.2** | `35 / 18.2 / 15 / 10 / 10` | Manish Jethani (Co-founder & CEO) |
| 8 | Bureau | `bureau.id` | `discovered` | Bengaluru | 100–250 | Series B | **86** | `35 / 17 / 15 / 9 / 10` | Ranjan Reddy (Founder & CEO) |
| 9 | TrueFoundry | `truefoundry.com` | `discovered` | Hyderabad (`HQ conflict: existing=Hyderabad, observed=Bengaluru`) | 100–145 | Series A | **84.7** | `25 / 24.7 / 15 / 10 / 10` | Anuraag Gutgutia (Co-Founder & COO) |
| 10 | SigNoz | `signoz.io` | `discovered` | Bengaluru | 25–40 | Seed | **83** | `35 / 14 / 15 / 9 / 10` | Pranay Prateek (Co-founder & CEO) |
| 11 | Testsigma Technologies Inc | `testsigma.com` | `discovered` | Bengaluru | 200–235 | Series A | **83** | `35 / 14 / 15 / 9 / 10` | Rukmangada Kandyala (Co-founder & CEO) |
| 12 | Factors.ai | `factors.ai` | `discovered` | Bengaluru | 100–150 | Seed | **83** | `35 / 14 / 15 / 9 / 10` | Srikrishna Swaminathan (Co-founder & CEO) |
| 13 | ToolJet | `tooljet.com` | `discovered` | Bengaluru | 60–70 | Seed | **82** | `35 / 13 / 15 / 9 / 10` | Navaneeth Padanna Kalathil (Founder & CEO) |
| 14 | LimeChat | `limechat.ai` | `discovered` | Bengaluru | 80–100 | Seed | **82** | `35 / 13 / 15 / 9 / 10` | Aniket Bajpai (Co-founder) |
| 15 | Decentro | `decentro.tech` | `discovered` | Gurugram (`HQ conflict: existing=Gurugram, observed=Bengaluru`) | 100–115 | Series B | **76** | `25 / 17 / 15 / 9 / 10` | Rohit Taneja (Co-founder & CEO) |

*(Note: Notice that `TrueFoundry` and `Decentro` received `25/35` ICP fit points rather than `35/35` because their live website crawls extracted Hyderabad and Gurugram prior to Bengaluru firmographic import, automatically raising inspectable HQ conflict flags in the operator detail view.)*
