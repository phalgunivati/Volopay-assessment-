# VOLOPAY — FINAL TASK 2: WORKING BUILD DEMO & REPRODUCIBILITY PACK

**Application Build:** Frozen Windows MVP (`ReferFlow v0.1.0`, Node.js `v24.13.0`, Playwright Chromium installed, SQLite state at `%USERPROFILE%\.referflow\referflow.db`).  
**Important Environment Note:** All `http://127.0.0.1:4646/...` links below are **local Windows demonstration URLs running on Phalguni A's machine only** — they are **not** publicly hosted reviewer links.  
**Data Separation Rule:** Live `referflow.db` holds the **`15` pre-freeze engineering benchmark companies** (`2026-12-10T13:57:52Z` import + `growth-v2` reprocess at `2026-12-10T15:07:02Z`). The **`5` Phase 4.2 externally researched targets** (**Gnani.ai**, **SatSure**, **Sarvam AI**, **Reo.Dev**, **Superleap**) live strictly in Phase 4.2 / Task 3 research files and were never injected into the frozen database.

---

## 1. Local Demonstration Walkthrough (`127.0.0.1:4646` — Localhost Only)

Start/inspect locally (`node .\dist\cli.js ui --market india`):
1. **Local Operator UI:** `http://127.0.0.1:4646/#/growth` (local machine only) — displays the `"Volopay — Bengaluru B2B SaaS Growth Assignment"` campaign (`id=1`, `volopay-bengaluru-b2b-saas`), `growth-v2` company ranking, `30` registered sources, signal evidence excerpts, contact verification status, and draft-only outreach viewer (`0` emails sent).
2. **Local Verified API Endpoints (`HTTP 200 OK` on localhost):**
   - `GET http://127.0.0.1:4646/api/growth/campaigns`
   - `GET http://127.0.0.1:4646/api/growth/campaigns/1/companies`
   - `GET http://127.0.0.1:4646/api/growth/campaigns/1/sources`
   - `GET http://127.0.0.1:4646/api/growth/campaigns/1/audit?limit=5` (**audit trail** — note: SQLite `growth_audit_logs` uses append-only helper calls in code without database triggers enforcing technical immutability)
   - `GET http://127.0.0.1:4646/api/growth/campaigns/1/export?format=json`

---

## 2. Three Strongest Database Benchmark Demonstrations (`referflow.db`, Pre-Freeze Set)

Inspected directly from `GET /api/growth/campaigns/1/companies/:id` (`2026-12-10`, read-only):

### Demo 1 — **TrueFoundry** (`truefoundry.com`, DB ID `10`, Rank #1 in `referflow.db`)
- **Local API Endpoint:** `http://127.0.0.1:4646/api/growth/campaigns/1/companies/10`
- **Stored DB Score (`growth-v2`):** **`51.5`** (`icpFit: 21, signalStrength: 8.5, recency: 12, evidenceConfidence: 13, decisionMakerVerification: 7`)
- **Critical Audit & Isolated Recalculation (Single-Event Duplication Check):**
  - Inspecting `growth_signals` (`company_id = 10`, `signals-v2`) revealed **three** `operational_growth` rows (`id = 56, 57, 58`) drawn from **three pages on a single domain** (`https://www.truefoundry.com/`, `/about`, and `/careers`) all quoting the **exact same single event**: *"TrueFoundry is named a Leader in The Forrester Wave™: Agentic Control Plane Solutions, Q4 2026."*
  - **These are NOT three independent confirmations.** Because `src/growth/scoring.ts` applies `repeatFactor = Math.min(1.2, 1 + (list.length - 1) * 0.1)` and scales `evidenceConfidence` by `verified_fact` count, those three single-event pages inflated TrueFoundry's score by **`+2.8` points** (`signalStrength: 7.7 -> 8.5`, `evidenceConfidence: 11 -> 13`).
  - **Isolated Recalculation Result (zero mutation to `referflow.db`):** Replaying `computeCompanyScore()` in memory after collapsing the three single-domain Forrester copies into **1 event** yields **`48.7`** (`icpFit: 21, signalStrength: 7.7, recency: 12, evidenceConfidence: 11, decisionMakerVerification: 7`). Even after deduplication, TrueFoundry remains Rank #1 in the 15-company DB ahead of SpotDraft (`40.3`).
- **Additional Honest Penalties Retained:** `[-4]` (`5` noisy footer/nav signals rejected) and `[-6] COMPANY_CONFLICTS` (`HQ conflict: existing=Hyderabad, observed=Bengaluru`), while **Anuraag Gutgutia (Co-Founder & COO)** stays scored as `operations_stakeholder` (`dm = 7`, explicitly NOT auto-classified as Finance DM).

### Demo 2 — **SpotDraft** (`spotdraft.com`, DB ID `8`, Rank #2 in `referflow.db`)
- **Local API Endpoint:** `http://127.0.0.1:4646/api/growth/campaigns/1/companies/8`
- **Score (`growth-v1 -> growth-v2`):** **`100.0 -> 40.3`** (`icpFit: 30, signalStrength: 4.3, recency: 0, evidenceConfidence: 12, decisionMakerVerification: 1`)
- **What It Proves:** Stored Series B & global expansion records (`ev_id=58`, `spotdraft.com/newsroom`, date `2025-02-13`, hash `cce0fe040059ea29b6852c12`) are `>365 days` old. `signals-v2` marks `isOutdated = true` and `growth-v2` drops `recency` to **`0`** (*"historical context only"*), plus penalizes `[-4]` rejected noise and `[-3]` unverified COO contact (`Akshay Verma`).

### Demo 3 — **SigNoz** (`signoz.io`, DB ID `6`, Rank #3) *(and **Zluri**, DB ID `3`, Rank #4)*
- **Local API Endpoints:** `http://127.0.0.1:4646/api/growth/campaigns/1/companies/6` and `/companies/3`
- **What SigNoz (`83.0 -> 34.4`) Proves:** Imported Seed funding (`ev_id=75`, `published_at: null`, `discovered_at: 2026-12-10T15:07:02.645Z`) stays **`hypothesis`**; `growth-v2` bans `discovered_at` substitution so `recency = 0` (`[-4] UNKNOWN_PUBLICATION_DATES`, `[-4] UNCORROBORATED_GENERIC_EVIDENCE`).
- **What Zluri (`94.0 -> 32.5`) Proves:** HTTP `404` on `https://www.zluri.com/about` (`ev_id=48`, hash `broken-8`) triggers `[-5] BROKEN_SOURCE_PAGES` rather than silently counting dead links.

---

## 3. Evidence Traceability & `growth-v1` vs `growth-v2` Summary

Every score row connects deterministically across SQLite tables (`growth_companies` -> `growth_sources` -> `growth_evidence` -> `growth_signals` -> `growth_company_scores` + `growth_audit_logs` audit trail). Both `growth-v1` and `growth-v2` rows remain stored side by side:

| DB Company (ID) | `growth-v1` | `growth-v2` (Stored) | Key Evidence Traceability & Adjustment |
|---|---:|---:|---|
| **TrueFoundry** (`10`) | `84.7` | **`51.5`** *(recalc deduplicated: **`48.7`**)* | `ev_id=61` `/about` hash `9120f4f62b9bf509c9cc4100`; HQ conflict (`-6`); 3 single-domain Forrester copies inflated stored score by `+2.8` |
| **SpotDraft** (`8`) | `100.0` | **`40.3`** | `ev_id=58` `/newsroom` `2025-02-13` hash `cce0fe040059ea29b6852c12`; aged `>365d -> recency = 0` |
| **SigNoz** (`6`) | `83.0` | **`34.4`** | `ev_id=75` `hypothesis`; null `published_at` -> `recency = 0` (`discovered_at` banned) |
| **Zluri** (`3`) | `94.0` | **`32.5`** | `ev_id=48` `/about` `HTTP 404` (`-5`); `4` noisy signals rejected (`-4`); COO unverified (`-3`) |
| **Atomicwork** (`1`) | `92.0` | **`20.4`** | `3` 404 sources (`-5`), null publication dates (`-4`), uncorroborated (`-4`), unverified contacts (`-3`) |

---

## 4. Genuine False-Positive Detection & Correction

`signals-v1` produced **`51` `verified_fact` signals** heavily polluted by website boilerplate. Reprocessing via `ReferFlow/src/growth/signals.ts` (`signals-v2`) reduced surviving signals to **`17` rows** (`5` current `verified_fact`, `2` historical `verified_fact`, `10` `hypothesis`), catching real noise in `referflow.db`:
- **Navigation `"Careers"` Link Misclassified as `hiring`:** `Zluri` (`signals-v1` `id=9`, `zluri.com/careers`, hash `9956d2ad157b143b17eb8e32`) extracted `"Active hiring indicator: 'Careers'"`. Corrected in `signals.ts` via `BOILERPLATE_SEGMENT_RE` & `NAV_MENU_CHAIN_RE` requiring specific active finance/engineering openings or job counts.
- **Compliance Badge Lists (`SOC 2`, `ISO 27001`, `HIPAA`) Misclassified as `operational_growth`:** `Zluri` (`signals-v1` `id=10`) & `TrueFoundry` (`signals-v1` `id=30`) extracted `"SOC 2 ISO 27001..."` security menu items as growth events. Rejected in `signals-v2` via `rejectIf: COMPLIANCE_BADGE_ONLY_RE` (`line 19, 60`).
- **Sales Testimonials (`"deal closed"`, `"pipeline"`) Misclassified as `funding`:** Filtered via `rejectIf: CUSTOMER_CASE_STUDY_RE` (`line 20, 29`).

---

## 5. Supporting Research Appendices (External Discovery Funnel)

Phase 4 external research sits separately from the 15-company database benchmark:
- **Supporting Appendix A — Phase 4 Research Report:** [VOLOPAY_PHASE4_RESEARCH_REPORT.md](./VOLOPAY_PHASE4_RESEARCH_REPORT.md) — Investigated `40` candidate Bengaluru/India startups -> filtered to `23` core/edge ICP matches -> selected a **`12`-company shortlisted tier** (`6` Tier 1 + `6` Tier 2) with explicit `Fact vs Hypothesis` discipline and `28` documented exclusions.
- **Supporting Appendix B — 12-Company Shortlist CSV:** [VOLOPAY_PHASE4_VERIFIED_PROSPECTS.csv](./VOLOPAY_PHASE4_VERIFIED_PROSPECTS.csv) (`SpotDraft`, `Gnani.ai`, `Atomicwork`, `Zluri`, `TrueFoundry`, `Sarvam AI`, `FinBox`, `Neutrinos`, `Sprinto`, `Composio`, `HyperVerge`, `Murf AI`).
- **Phase 4.1 -> Phase 4.2 Narrowing:** Applying the strict 365-day rule (`>= 2025-12-10`), live ATS checks (`0/4` TrueFoundry CareerPuck finance jobs, `0/15` Zluri Keka finance jobs), and removing single departures (`FinBox`) or product-only releases (`Atomicwork`) yielded the **Final Five** (`Gnani.ai`, `SatSure`, `Sarvam AI`, `Reo.Dev`, `Superleap`).

---

## 6. Reproducible Monthly Claude Prompt Pack for Volopay GTM

### Prompt 1 — Monthly Candidate Discovery & Gate Filtering
```text
Act as a B2B FinTech Research Analyst for Volopay in Bengaluru.
Target: Bengaluru-linked B2B SaaS, enterprise AI, or justified adjacent B2B decision-tech scaling commercial operations (Seed–Series B core).
Rules:
1. Investigate 20–30 candidates with dated events in the LAST 365 DAYS from [YYYY-MM-DD]: CFO/Finance-overseeing CBO hires, live ATS Finance Controller/Ops openings, or Seed–Series B closes paired with global GTM/entity expansion.
2. Mark employee headcount "unknown" unless substantiated on an official page or credible third-party dataset clearly labeled as third-party. NEVER count enterprise customers as employees.
3. Reject immediately: events >365d old (historical watchlist only), executive departures alone without an expansion trigger, routine product releases, and post-unicorn late-stage firms (>300 emp).
Output a verification table with exact URLs, publication dates, event age (days), and category fit justification.
```

### Prompt 2 — Primary-Source Buyer, Role & Route Verification
```text
Audit Prompt 1 candidates against official pages (/about, /leadership, /careers, /newsroom, /contact-us) and live investor/ATS boards without scraping behind LinkedIn login.
Rules:
1. Separate verified roles strictly: CFO/Controller vs CBO/VP explicitly assigned Finance vs COO (never assume finance ownership) vs Founder/CEO (early-stage scale justification only).
2. Disclose any discrepancy between official leadership pages and third-party CFO bios verbatim.
3. Separate Recommended Channel from Verified Contact Route. NEVER guess email formats.
4. Do NOT treat Grievance Officer, privacy, or legal emails as send-ready commercial routes. Mark unverified personal routes HOLD — MANUAL VERIFICATION REQUIRED.
```

### Prompt 3 — Hypothesis-Safe Draft-Only Multi-Channel Outreach
```text
Write draft-only outreach (up to 5 qualifying companies across >=2 genuinely usable channels) citing ONLY verified facts from Prompts 1–2.
Rules:
- Cite exact verified role title, source URL, and event date.
- Frame every inferred internal spend, FX, or close-cycle bottleneck strictly as an open hypothesis or discovery question — never assert unverified internal pain as fact.
- Never claim absence of a publicly listed CFO page equals absence of internal finance personnel.
- Include 1 five-day follow-up and 1 objection reply to: "We already use bank cards and Tally. We are fine."
- Stamp every message DRAFT-ONLY (UNSENT — HUMAN APPROVAL REQUIRED).
```
