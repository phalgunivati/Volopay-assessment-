# ReferFlow change log

## 0.1.0 — 24 November 2026

Forked the MIT-licensed OpenApply codebase into a private, local-first ReferFlow working tree.

### Added
- India market board allowlist with 21 ATS board records present in the bundled registry.
- Local contacts table and contact API.
- LinkedIn Connections.csv import with profile URL/email deduplication.
- Relationship and current-role verification fields.
- Explainable referral-contact ranking.
- Contact-linked outreach drafts and follow-up records.
- Three local discovery windows: 08:00, 13:00 and 19:00.
- Country-specific work authorization and currency-aware salary matching.
- Indian LPA parsing.

### Changed
- ReferFlow package/CLI/dashboard branding.
- Windows-safe build helper and Windows-compatible test glob.
- Local state defaults to `~/.referflow`, with legacy state support.
- Outreach and contact API use the ReferFlow request header while accepting the old OpenApply header for compatibility.

### Not included
- Gmail OAuth/inbox synchronization.
- Automatic public employee discovery.
- LinkedIn scraping or automated messaging.
- Automatic application submission without the upstream approval gate.
