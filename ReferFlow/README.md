# ReferFlow

**ReferFlow is a private, local-first job-search and referral workflow.** It is a personal fork built on the MIT-licensed OpenApply engine. It is not a SaaS product and has no hosted account or public deployment.

It keeps the useful job-search engine and adds a contact database, LinkedIn Connections CSV import, and explainable referral-contact prioritization.

## Current scope

- Search public ATS job boards and supported job feeds.
- Match jobs against a locally stored profile and resume.
- Prepare application packs with a resume truth-check.
- Keep application submission behind the existing explicit approval gate.
- Store contacts locally and import the user's own LinkedIn `Connections.csv`.
- Rank contacts at a target company using relationship, role, verification and contact-route evidence.
- Draft outreach for the user to review and send manually.
- Track outreach and follow-ups.

**Not implemented yet:** Gmail OAuth/inbox sync, automatic public-person discovery, second-degree network graph, or automatic messaging. The contact importer reads only a CSV that the user exports. It does not sign in to LinkedIn, scrape profiles or send connection requests.

## Project documents

- [Deep source audit and implementation report](docs/DEEP_AUDIT_AND_IMPLEMENTATION.md)
- [Current architecture](docs/ARCHITECTURE.md)

## Requirements

- Node.js **22.5+** (Node 22.16+ recommended; the app uses `node:sqlite`).
- npm.
- Playwright Chromium for browser workflows.
- Windows, macOS or Linux. Windows is supported by the build script; use PowerShell or Windows Terminal.

## Install on Windows

From the extracted `ReferFlow` folder:

```powershell
npm ci
npx playwright install chromium
npm run build
```

Initialize the local profile and resume:

```powershell
node .\dist\cli.js init C:\path\to\your\resume.pdf
```

Start with the India-focused board list:

```powershell
node .\dist\cli.js sync --market india
node .\dist\cli.js ui --market india
```

Open `http://127.0.0.1:4646`.

To use the full global board index instead:

```powershell
node .\dist\cli.js sync --market global
node .\dist\cli.js ui --market global
```

The market flag selects the board list for the process. The India list currently contains **21 boards already present in OpenApply's bundled board registry** across Greenhouse, Lever, SmartRecruiters, Recruitee and Workday. It is a focused starting set, not a claim to cover every Indian employer or every job portal. Additional board slugs must be verified against their public ATS endpoints before being added.

The full global registry is much larger (the upstream data snapshot was generated 12 October 2026). A global sync can take longer and use more network requests.

## Contacts and referrals

Open the **Contacts** section in the dashboard.

You can:
1. Add a person manually.
2. Import your own LinkedIn `Connections.csv` export.
3. Search contacts by name, company, title or email.
4. Rank contacts for a target company.

The ranking is an explainable prioritization heuristic, **not a probability of receiving a referral**. LinkedIn-exported contacts are marked `first_degree` based on the export, while their current employer/title are marked `needs_review` because connection exports can be stale. Verify current employment before contacting someone.

MCP tools are also available:
- `create_contact`
- `list_contacts`
- `import_linkedin_connections`
- `recommend_referral_contacts`
- `update_contact`

Outreach entries can link to a saved `contact_id`, so the contact record and conversation history stay connected.

## Scheduled local discovery

When the dashboard runs on the default port, it checks for scheduled syncs at **08:00, 13:00 and 19:00 in the computer's local timezone**. If the computer was off during a slot, it performs at most one catch-up sync after the dashboard starts. It does not run while the computer is off or asleep.

Keep the dashboard process running if you want scheduled discovery. `OPENAPPLY_AUTOSYNC=0` disables it. Manual sync remains available.

## Data and privacy

Local state lives in `~/.referflow` by default (override with `REFERFLOW_HOME`; `OPENAPPLY_HOME` remains supported as a legacy state-directory override; an existing `openapply.db` is reused if no `referflow.db` exists). It includes the SQLite database, profile, resume, application packs, screenshots and browser profile. The directory is not encrypted by ReferFlow; protect your Windows account and device.

No contact messages are sent by ReferFlow. The user reviews and sends outreach. The application engine retains its explicit approval gate before submitting an application.

## AI drafting

The underlying OpenApply dashboard's drafting workflow invokes a Claude-compatible CLI by default. Job discovery, matching, contact management and tracking do not require a paid LLM API. A future ReferFlow iteration can add an optional local Ollama provider; it is not wired into this version.

## Build and test

```powershell
npm run typecheck
npm test
npm run build
```

Live-source checks are opt-in in the upstream project. Do not run them repeatedly against every board; use the normal sync and respect each provider's published rate limits and terms.

## Provenance and licensing

ReferFlow is based on [OpenApply](https://github.com/nturl/openapply) by Noel Turlington, licensed under MIT. Existing upstream copyright notices and `THIRD_PARTY_NOTICES.md` are retained. The contact-management and India-market additions are new ReferFlow changes.

See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
