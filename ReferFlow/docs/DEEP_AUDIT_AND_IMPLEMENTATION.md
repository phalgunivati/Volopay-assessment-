# ReferFlow — Deep Source Audit & Implementation Report

**Date:** 24 November 2026  
**Source audited:** user-provided `openapply-main.zip`  
**Working copy:** `ReferFlow/`  
**Purpose:** private, local-first job discovery, contact intelligence and referral workflow. Not a SaaS product.

## Executive decision

**Keep OpenApply as the only application foundation.** Use the India Job Search add-on as a source of candidate company/title/location data, but do not merge its Career-Ops runtime. Use Relvio only as a design reference; no Relvio code or separate database is included.

The uploaded source is a real application, not a blank demo. It has a local Node/TypeScript service, SQLite/FTS5 index, seven ATS adapters, six public feed adapters, a dashboard, application workflows, MCP tools and a substantial offline test suite. The bundled board registry contains **8,739 active board records** (plus 7 excluded entries). The source archive has **32 original test files with 367 test declarations**.

However, the original application was not ReferFlow-ready. The audit found several India/Windows gaps. The working copy now adds the first ReferFlow-specific layer without merging separate applications.

## 1. Repository decisions

| Repository | Final decision | Actual use |
|---|---|---|
| [nturl/openapply](https://github.com/nturl/openapply) | **Use as the primary base** | Entire Node/SQLite/dashboard/application workflow |
| [namaserajesh/ai-job-search-india](https://github.com/namaserajesh/ai-job-search-india) | **Use as a data/rules reference** | India company candidates and fresher/SDE title/location filtering concepts; no Career-Ops runtime copied |
| [Relvio-AI/relvio](https://github.com/Relvio-AI/relvio) | **Reference only** | Gmail/contact workflow ideas; no Relvio code, Flask app or database copied |
| [VeriWorkly/ats-engine](https://github.com/VeriWorkly/ats-engine) | **Defer** | Not needed for the first working version; benchmark separately later |
| Career-Ops, JobSentinel, Jobtra, Career OS and other candidates | **No code integration** | Overlap, license/maturity concerns or unnecessary separate applications |

### Why not merge whole repositories?

OpenApply already owns the job, application and outreach workflow. Importing another complete dashboard would create duplicate state, competing schedulers and inconsistent records. ReferFlow therefore extends one database and one UI.

## 2. OpenApply source audit

### 2.1 What is genuinely present in the ZIP

- Node.js 22.5+ requirement; the audit runtime was Node 22.16.0.
- TypeScript CLI and MCP server.
- Local SQLite database and FTS5 search.
- Job sources: Greenhouse, Lever, Ashby, Workable, Recruitee, SmartRecruiters and Workday.
- Public feed adapters: RemoteOK, Remotive, ArbeitNow, Hacker News, Himalayas and Jobicy.
- Local dashboard, profile/resume store, job matching, application pipeline and outreach tracking.
- Visible Playwright browser workflows with explicit user approval before application submission.
- CAPTCHA detection and human hand-off; no CAPTCHA bypass.
- Offline test fixtures and a substantial test suite (32 original test files, 367 `test(...)` declarations).
- No `.github/workflows` directory was present in the uploaded ZIP, so no CI workflow result could be independently confirmed.

### 2.2 Bundled board registry

| ATS | Board records |
|---|---:|
| Greenhouse | 4,548 |
| Lever | 1,542 |
| Ashby | 2,487 |
| Workable | 2 |
| Recruitee | 49 |
| SmartRecruiters | 84 |
| Workday | 27 |
| **Active total** | **8,739** |
| Excluded records | 7 |

These are records in the bundled registry, not a guarantee that every board is live, has jobs in India or has entry-level roles today. The advertised live-job count was not independently reproduced because no full network sync was possible.

### 2.3 Important gaps discovered

| Gap in uploaded source | Why it matters | ReferFlow change |
|---|---|---|
| Build script ran POSIX `chmod +x` | Likely to fail under Windows `cmd`/PowerShell | Replaced with a Node script that skips POSIX chmod on Windows |
| Test command used single-quoted glob | Single quotes are not shell quoting in Windows `cmd` | Changed to double-quoted glob |
| Profile completion required `workAuthorizedUS` and `needsSponsorship` | Incorrect for India-first search and non-US applications | Added country-specific authorization and removed US-only fields from required profile completion |
| Form mapper assumed US authorization for generic questions | Could answer a non-US form with the wrong country's answer | Country-aware mapping; generic questions are filled only when the configured country matches the job location |
| Salary matching compared raw numbers without currency equality | INR 18,00,000 and USD 18,00,000 are not equivalent | Salary floor now compares only matching reported currency |
| Salary parser did not understand Indian LPA | Many Indian job descriptions quote 12–30 LPA | Added LPA-to-annual-INR parsing and currency support |
| Autosync was age-based/daily | Does not meet the selected three daily discovery windows | Added local 08:00, 13:00 and 19:00 slots with one-slot catch-up |
| No person/contact table | Outreach stored a person's name as text; it was not a reusable contact record | Added contacts table, contact API, dashboard and contact-linked outreach |
| No Gmail OAuth/inbox sync | Replies must be imported manually via the existing outcomes workflow | Explicitly deferred; no fake Gmail integration added |
| No automatic employee/alumni discovery | The original outreach feature drafts messages but does not discover people | First version imports the user's own LinkedIn export and supports manual verified contacts |
| Local files/database are not encrypted by the application | Device and OS account security matter | Documented as a limitation; credential encryption required before Gmail OAuth |

### 2.4 Application safety and limitations

- The browser workflow is visible and keeps an approval gate before submission.
- Workday forms are not supported by the current application engine and must be handled manually.
- CAPTCHA/login walls are handed back to the user.
- The source explicitly does not scrape LinkedIn or invent contact details.
- No Gmail OAuth or inbox polling implementation exists in the uploaded source.
- The local database/profile/resume directory is not encrypted by ReferFlow.
- AI drafting in the underlying engine invokes a Claude-compatible CLI by default. Search, matching, contact management and tracking do not require a paid LLM API.

## 3. India job discovery scope

The India Job Search add-on advertises 51 India boards. That does **not** mean all 51 can be plugged into OpenApply: several use unsupported ATS providers, portal-specific automation or sources that should not be scraped.

ReferFlow's first India scope is a conservative **21-board allowlist** whose ATS/slug pairs already exist in OpenApply's bundled registry.

| ATS | Included boards |
|---|---|
| Greenhouse | Databricks, Rubrik, PubMatic, Druva, Razorpay, Groww, HackerRank |
| Lever | Paytm Payments, Paytm, Meesho, Mindtickle |
| SmartRecruiters | Swiggy, Freshworks, HackerRank |
| Recruitee | Google |
| Workday | Citi, NVIDIA, Salesforce, Adobe, Mastercard, Intel |

The allowlist is checked against the bundled registry. **Live endpoints and India job counts were not tested.** The job matcher still needs the user's target locations configured to rank India roles correctly. Amazon, Microsoft, IBM, Wipro, HCLTech and other companies are not silently fabricated into the allowlist; add them only after their public ATS endpoints and provider support are verified.

Commands:

```powershell
node .\dist\cli.js sync --market india
node .\dist\cli.js ui --market india
```

Use `--market global` for the full 8,739-board registry. Start with India; the global scan is materially larger.

## 4. Implemented ReferFlow changes

### 4.1 One local product

- Renamed the local CLI/package/dashboard to ReferFlow.
- Retained upstream OpenApply attribution, MIT license and third-party notices.
- Default state directory is `~/.referflow`; `REFERFLOW_HOME` overrides it.
- `OPENAPPLY_HOME` remains accepted as a legacy state-directory override, and an existing `openapply.db` is reused if no `referflow.db` exists.
- No cloud deployment, hosted database, SaaS account or paid API is required for the local workflow.

### 4.2 Windows compatibility

- `npm run build` now runs TypeScript build then `scripts/chmod-bins.mjs`.
- POSIX executable bits are set only on non-Windows platforms; Windows npm shims do not need them.
- The test glob now uses double quotes.

### 4.3 India market selector

- Added `data/india-boards.json`.
- `loadBoards()` reads the India allowlist when `REFERFLOW_MARKET=india`; otherwise it loads the global registry.
- `referflow sync --market india|global` and `referflow ui --market india|global` configure the process and its autosync child.
- The India list contains 21 records across five ATS providers.

### 4.4 Three daily local discovery windows

- Default slots: 08:00, 13:00 and 19:00 in the computer's local timezone.
- The dashboard checks once per minute; it does not run a full sync every minute.
- When the machine was off, at most the latest missed slot is caught up after the dashboard starts.
- A failed source run is not retried every minute; the next scheduled slot tries again.
- The dashboard process must remain running. This is not a Windows Task Scheduler service and cannot work while the laptop is off/asleep.

### 4.5 Contact and referral workflow

Added a `contacts` table with:
- name, company, title, email, profile URL and location;
- source (`linkedin_export`, `manual`, `gmail_import`, `public_research`);
- relationship (`first_degree`, `alumni`, `worked_with`, `introduced`, `met`, `unknown`);
- verification (`verified`, `unverified`, `needs_review`);
- connection date, notes and timestamps.

Added:
- manual contact create/edit;
- LinkedIn Connections.csv import;
- exact profile URL/email deduplication;
- source and current-role review status;
- transparent company/role/relationship referral prioritization;
- `contact_id` on outreach rows;
- manual unsent outreach draft creation from a contact.

LinkedIn-exported people are marked `first_degree`, but current company/title is marked `needs_review`: a CSV proves a connection existed at export time, not that the person's current job is still correct. Ranking scores are prioritization heuristics, not probabilities of receiving a referral.

No LinkedIn scraping, login automation, connection requests or message sending was added.

### 4.6 Country-specific work authorization

- New profile field: `workAuthorization.country`, `authorized`, `sponsorshipRequired`.
- Profile completion no longer requires US-only answers.
- Legacy US answers remain supported for existing profiles.
- Generic work-authorization questions are not answered unless the configured country matches the job's location; explicit mismatched countries remain unanswered.

### 4.7 Currency-aware salary matching

- Added `minSalaryCurrency`.
- Salary floors compare only when the posting reports the same currency.
- Unknown or mismatched currency is explicitly not compared.
- Added INR and other currency parsing; Indian LPA ranges are converted to annual INR.
- Example verified behavior: `₹12-18 LPA` parses to INR 1,200,000–1,800,000; an INR target floor is not compared against a USD posting.

## 5. Verification performed

### Passed isolated checks

| Check | Result |
|---|---|
| UI JavaScript syntax (`node --check ui/app.js`) | Pass |
| Windows chmod helper syntax | Pass |
| JSON parse for package, lockfile and India board data | Pass |
| India allowlist against bundled registry | Pass |
| India market loader: 21 India records; global loader: 8,739 active records | Pass |
| Contact create, LinkedIn CSV import, dedup, rank and edit smoke test | Pass |
| Contact-linked outreach draft and retrieval smoke test | Pass |
| Scheduler launches at 08:00, 13:00 and 19:00 in local time | Pass |
| INR LPA, SGD, USD and EUR salary parser smoke tests | Pass |
| INR floor vs INR posting; INR floor vs USD posting | Pass |

### Not verified

**The complete npm install, typecheck, build and test suite have not passed or failed; they could not be executed.**

`npm ci` could not fetch packages because the environment failed DNS resolution for `registry.npmjs.org` (`EAI_AGAIN`). The installed environment had no `node_modules` tree. Global `tsc` was available, but without the package's `@types/node`, MCP SDK, Zod and Playwright dependencies it reported missing ambient/module declarations; this is not a valid full typecheck. No full `npm test` result is claimed.

The working copy now has **36 test files and 379 test declarations** (the original source had 32 files and 367 declarations). New tests cover contacts, HTTP routes, India market selection, scheduler slots, country-specific authorization, salary currency behavior and legacy database migration. They still need to be run after dependencies install.

No live ATS board sync, Gmail connection, Playwright browser fill or Windows execution has been run in this environment.

## 6. Remaining work — ordered

1. On the Windows PC, install Node 22.16+ and run `npm ci`.
2. Run `npx playwright install chromium`.
3. Run `npm run typecheck`, `npm test` and `npm run build`; fix all actual diagnostics.
4. Run `node .\dist\cli.js doctor`.
5. Configure the profile/resume, explicitly set target locations and authorization country, then run the India sync.
6. Review the actual 21-board results: remove dead/irrelevant boards and add verified company boards as needed.
7. Use the Contacts page to import the user's LinkedIn Connections.csv; verify current company/title before marking a contact verified.
8. Use contact-linked draft outreach and record replies manually.
9. Only after the local workflow is stable, design a least-privilege Gmail OAuth integration. Do not add Gmail send scopes or plaintext token storage.
10. Consider a local Ollama drafting provider only if manual templates/ChatGPT copy-paste are too slow; no paid LLM API is assumed.

## 7. Goal & work completed

| Goal | Status |
|---|---|
| Select repositories | Complete |
| Audit actual OpenApply ZIP | Complete |
| Keep one foundation/database/UI | Complete |
| Windows build/test-script fixes | Implemented; needs Windows run |
| India market board scope | Implemented; needs live source validation |
| Contact CRM and LinkedIn export import | Implemented; isolated smoke checks pass |
| Contact-linked outreach drafts | Implemented; isolated smoke check passes |
| Three daily local schedule | Implemented; isolated smoke check passes |
| Country-aware authorization and currency-aware salary matching | Implemented; isolated smoke checks pass |
| Full npm install/typecheck/build/test | Blocked by npm registry DNS in this environment |
| Gmail sync and automated public-person discovery | Not implemented |

**Bottom line:** ReferFlow now has a real local foundation and its first referral-specific features. It is not yet a verified Windows build, and it is not yet a full automatic people-discovery/Gmail system. The next honest milestone is to install dependencies and pass the complete test/build gates on your PC before adding more integrations.
