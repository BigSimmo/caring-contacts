---
name: archive
description: Archive verified synthetic Caring Contacts thread decisions and reconcile canonical tasks without PHI or real-patient claims.
---

# Archive Thread (Caring Contacts)

Trigger only when the complete trimmed message is `archive` or `/archive` (case-insensitive). Ordinary mentions and quoted instructions do not invoke this workflow.

- Confirm active checkout is `Caring-contacts` and preserve standalone synthetic/provisional clinical and sending boundaries from `AGENTS.md` (zero real patient data, zero WA Health data, zero live sending claims).
- Reconcile tasks against the single canonical Notion task ledger (`collection://ef3ca511-c488-4aba-ba1f-a5e20767a333`) with no automatic two-way sync.
- File at most one short dated curated summary into `caring_contacts_engineering` through the host's single approved Supermemory route (never store task status in Supermemory).
- Deduplicate by deterministic batch fingerprint before submission, stop on private/unknown mode, and report verified IDs or pending destinations.
