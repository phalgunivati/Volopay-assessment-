# ReferFlow — Final Repository Selection & Architecture

**Decision date:** 24 November 2026  
**Scope:** private, local-first job discovery and referral workflow.

## Final repository decisions

| Repository | Decision | What we use |
|---|---|---|
| [nturl/openapply](https://github.com/nturl/openapply) | **Primary codebase** | One Node/TypeScript app, SQLite, job discovery, applications, dashboard, outreach workflow |
| [namaserajesh/ai-job-search-india](https://github.com/namaserajesh/ai-job-search-india) | **Data/rules reference** | India company candidates, fresher/SDE title and location filters; no Career-Ops runtime copied |
| [Relvio-AI/relvio](https://github.com/Relvio-AI/relvio) | **Reference only** | Gmail/contact workflow concepts; no Relvio code or database copied |
| [VeriWorkly/ats-engine](https://github.com/VeriWorkly/ats-engine) | **Deferred** | Optional future deterministic resume/JD requirement matching |
| Career-Ops, JobSentinel, Jobtra, Career OS and other candidates | **No code integration** | Overlap, unnecessary separate runtimes or license/maturity concerns |

We will integrate capabilities, not entire applications. One UI, one API, one database and one scheduler.

## What the uploaded OpenApply source contained

- 8,739 active bundled ATS board records across Greenhouse, Lever, Ashby, Workable, Recruitee, SmartRecruiters and Workday.
- Six public feed adapters.
- SQLite/FTS5, CLI/MCP, local dashboard, job matching, application tracking and visible application workflows.
- 32 original test files with 367 test declarations.
- No Gmail OAuth/inbox sync and no reusable contacts table; outreach stored a person's name as text.
- Work authorization defaults were US-specific; salary scoring ignored currency; build used POSIX chmod; autosync was daily.

## ReferFlow implementation added

- Windows-safe build helper and Windows-compatible test glob.
- ReferFlow branding and `~/.referflow` state directory, with legacy OpenApply state compatibility.
- India market selector with 21 board records already present in the upstream bundled registry.
- Three local schedule windows: 08:00, 13:00 and 19:00; one-slot catch-up after the computer resumes.
- Local contacts table, manual create/edit, LinkedIn Connections.csv import, URL/email deduplication, relationship and verification evidence.
- Explainable contact ranking for a target company.
- Outreach rows linked to `contact_id`; manual unsent drafts can be created from a contact.
- Country-specific work authorization instead of requiring US-only answers.
- Currency-aware salary floors and Indian LPA parsing.

## Current architecture

```mermaid
flowchart TD
  UI[ReferFlow dashboard] --> API[Node local API]
  CLI[CLI] --> CORE[Shared application modules]
  API --> CORE
  CORE --> SCHED[Local scheduler]
  SCHED --> ATS[ATS adapters and public feeds]
  CORE --> CONTACTS[Contacts and relationship evidence]
  CORE --> MATCH[Job and referral ranking]
  CORE --> OUTREACH[Drafts and follow-ups]
  ATS --> DB[(One SQLite database)]
  CONTACTS --> DB
  MATCH --> DB
  OUTREACH --> DB
  DB --> UI
  UI --> HUMAN[User review and manual send]
```

### India discovery

The India list contains 21 board records across five ATS families:
- Greenhouse: Databricks, Rubrik, PubMatic, Druva, Razorpay, Groww, HackerRank
- Lever: Paytm Payments, Paytm, Meesho, Mindtickle
- SmartRecruiters: Swiggy, Freshworks, HackerRank
- Recruitee: Google
- Workday: Citi, NVIDIA, Salesforce, Adobe, Mastercard, Intel

These slugs were checked against the bundled OpenApply registry. Live ATS endpoints and current India job counts were **not** validated. The full global registry has 8,739 active records; start with India mode.

### Contact/referral workflow

1. Import the user's own LinkedIn Connections.csv or manually add a person.
2. Store relationship/source evidence.
3. Mark LinkedIn-exported current employer/title as `needs_review`.
4. Verify current role before outreach.
5. Rank saved contacts for a target company with visible reasons.
6. Create an unsent draft linked to the contact.
7. User reviews and sends manually.

The score is a prioritization heuristic, not a probability of referral. No LinkedIn scraping, login automation, message sending or Gmail sync is implemented.

## Verification status

Isolated smoke checks passed for:
- contacts create/import/dedup/ranking/edit;
- contact-linked outreach draft persistence;
- India board selection (21 India records vs 8,739 global active records);
- scheduler launches at all three daily slots;
- INR LPA/SGD/USD/EUR salary parsing;
- currency-aware INR salary matching;
- UI JavaScript syntax and JSON parsing.

The full npm install/typecheck/build/test suite remains **unverified**. `npm ci` failed because the environment could not resolve `registry.npmjs.org` (`EAI_AGAIN`). Do not interpret that as a test pass or source-code failure. The working copy has 36 test files and 379 test declarations, but they must run on the Windows PC after dependencies install.

## Next gates

1. On Windows, run `npm ci`.
2. Run `npx playwright install chromium`.
3. Run `npm run typecheck`, `npm test`, `npm run build`.
4. Run `node .\\dist\\cli.js doctor`.
5. Run India sync and inspect the real job results.
6. Import and verify contacts.
7. Use manual outreach drafts and track replies.
8. Design Gmail read-only integration only after the local app passes its gates.

Full findings: [ReferFlow deep audit and implementation report](ReferFlow_Deep_Audit_and_Implementation_Report.md).
