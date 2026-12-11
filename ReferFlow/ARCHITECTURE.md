# ReferFlow Architecture — Current Implementation

## Product boundary

A single private local application. No SaaS, public deployment, hosted database, automated mass outreach or paid LLM API is required.

## Runtime

```mermaid
flowchart TD
  UI[ReferFlow local dashboard] --> API[Node.js local HTTP API]
  CLI[ReferFlow CLI] --> API
  MCP[Optional MCP server] --> CORE[Shared TypeScript modules]
  API --> CORE
  CORE --> SCHED[Local scheduler]
  SCHED --> DISC[Job discovery]
  DISC --> ATS[Greenhouse / Lever / Ashby / Workable / Recruitee / SmartRecruiters / Workday]
  DISC --> FEEDS[RemoteOK / Remotive / ArbeitNow / HN / Himalayas / Jobicy]
  CORE --> CONTACTS[Contacts and relationship evidence]
  CORE --> MATCH[Job and referral prioritization]
  CORE --> OUTREACH[Drafts, touch history and follow-ups]
  CORE --> DB[(One SQLite database)]
  CONTACTS --> DB
  MATCH --> DB
  OUTREACH --> DB
  DB --> UI
  UI --> HUMAN[User review and manual send]
```

## Data model

Existing OpenApply tables are retained and extended.

### `contacts`

- `id`
- `name`, `company`, `title`
- `email`, `profile_url`, `location`
- `source`
- `relationship`
- `verification`
- `connected_on`, `notes`
- `created_at`, `updated_at`

Unique partial indexes exist for normalized profile URL and email. Exact URL/email are deduplication keys; name-only fuzzy merges are intentionally avoided.

### `outreach`

Existing outreach table gains `contact_id` so a message draft and its follow-up history can point to one reusable person record.

### Existing core tables

The upstream schema continues to own jobs, boards, applications, application events, outreach, runs and key/value sync state. This avoids two competing sources of truth.

## Discovery markets

- `global`: all 8,739 active bundled board records.
- `india`: 21 allowlisted records across Greenhouse, Lever, SmartRecruiters, Recruitee and Workday.
- User-added boards remain merged in either market.
- Market selection is process-scoped via `REFERFLOW_MARKET`, set by `--market india|global`.

## Scheduler

- Local wall-clock slots: 08:00, 13:00 and 19:00.
- The dashboard checks once per minute and launches a detached sync child only when a slot is due.
- The slot key is persisted to prevent duplicate attempts.
- After an offline period, the scheduler catches up at most one latest missed slot.
- A scheduled attempt is not repeated every minute if sources fail; the next slot retries.
- The laptop and dashboard process must be running.

## Contact-to-outreach flow

1. Import the user's own LinkedIn Connections.csv or add a person manually.
2. Store source and relationship evidence.
3. Mark imported current employment as `needs_review`.
4. User checks current employer/title and updates verification.
5. Rank contacts for a target company using company match, relationship, role relevance, verification and contact route.
6. Draft a message linked to `contact_id`.
7. User reviews, copies and sends it manually.
8. Update the outreach status and follow-up history.

The score is an explainable prioritization heuristic, not a referral probability. Current-role verification is distinct from the existence of a first-degree connection.

## Profile and compensation matching

- Work authorization is stored by country and is not inferred from the user's current location.
- Form mapping answers a generic authorization question only when the configured country matches the job location; explicit country mismatches remain unanswered.
- Salary floors include a currency code. Salary is compared only when the posting reports the same currency.
- Indian LPA ranges are normalized to annual INR before comparison.

## Privacy and security boundaries

- Local-only state by default under `~/.referflow`.
- LinkedIn import is a user-supplied CSV; no LinkedIn scraping or login automation.
- No automated sending.
- Gmail OAuth is not yet implemented.
- Application submission retains the upstream explicit user approval gate.
- Local files and SQLite are not encrypted by ReferFlow; device and OS account protection remain necessary.

## Current non-goals

- Gmail inbox polling/reply classification.
- Automatic discovery of employees not already in the user's contacts or manually researched.
- Second-degree graph inference without evidence.
- Auto-sending email or LinkedIn messages.
- Automatic application submission without explicit approval.
- Cloud hosting or multi-user accounts.
