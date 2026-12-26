# Changelog

## 0.7.0 — 2026-12-26

- Add five opt-in read-only [Health Archive analytics tools](docs/health-archive.md) alongside the existing five. Discover granted metrics, query hourly and calendar series, compute daily-value statistics, compare periods and check lagged Pearson correlations.
- Check units and child series, keep summary-only activity separate and withhold ambiguous sums. Old grants retain their original scope. Upgrade and run `apple2agent health sync` to rebuild the local index.

## 0.6.0 — 2026-12-26

- Read [Health Archive](docs/health-archive.md) daily-1 and daily-2 files through an opt-in local CLI and separate read-only MCP server. Query coverage, daily summaries, activity trends, sleep and workouts. Distinguish standalone activity summaries from verified pairs, quarantine mismatches and reconcile overlapping sleep sources. Ordinary Drive grants and watches exclude protected health folders.
- Check per-type time bounds and require full validation before releasing an invalid date from quarantine. The first sync revalidates indexes created by preview versions.
- Update mail parsing, HTML parsing and HTTP dependencies. Use a patched DOM utility through an htmlparser2 override for html-to-text.

The iPhone exporter is separate. Upgrade and restart existing Drive processes before relying on folder exclusions. Review overlapping Drive grants in every data directory. See [upgrade notes](docs/health-archive.md#upgrading).

## 0.5.0 — 2026-12-11

- Subscribe to reminder completions, upcoming calendar events, file additions and edits, readable file versions, inbox arrivals, note additions and edits, and upcoming birthdays through signed webhooks.
- Grant watches to individual agents. Each subscriber can read the referenced version, retry deliveries and unsubscribe independently. Watch diagnostics report observation gaps after outages.
- Watch authorized inboxes through the existing MailHub account selection. Live acceptance covered QQ through both Mac Mail and IMAP. Gmail inbox delivery is pending field verification.
- Query incoming unread SMS in the local read scope. Select individual chats, including short codes, or opt in to reading SMS from new conversations.

See [event setup](docs/events.md) and [compatibility and validation](docs/compatibility.md) for configuration and acceptance details.

## 0.5.0-alpha.1 — 2026-11-17

First public source alpha.

- Calendar, mail, reminders, contacts, notes, selected files and Messages modules.
- Scoped resource grants, revisions, stable request IDs and frozen native send approval.
- Optional private mobile connector; no shared backend or credentials.
- Portable configuration examples, synthetic test data and public installation/privacy documentation.
- README with an agent install prompt and an illustrated module overview.
- macOS build/test workflow and publication privacy checks.

Install from source; no prebuilt or notarized binaries are provided. See [compatibility](docs/compatibility.md) for the difference between implemented, automated-tested and live-verified capabilities.
