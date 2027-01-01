# Compatibility and validation

Apple2Agent is distributed as source. macOS, Node.js 24, Python 3 and Xcode Command Line Tools are required. Helpers use EventKit, Apple Events, Keychain and local file APIs. Windows/Linux are not supported runtimes. Node's SQLite API may emit an experimental warning.

The native code has local macOS/Apple Silicon evidence. Minimum macOS version, Intel compatibility and installation on a second machine remain to be established; do not infer support from compilation alone. There is no notarized installer.

| Module    | Implementation                                                                                               | Live evidence and limits                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Calendar  | CalDAV read/write, recurring events, revisions, free-time and conflict detection                             | Basic create/read/replay/device sync/delete verified; complex recurring writes and scheduling boundaries need additional acceptance |
| Mail      | Mac Mail automation; optional independent IMAP/SMTP, drafts, approved send, attachments and batch operations | QQ read, PDF downloads and approved plain-text send/receipt verified. Other providers and attachment formats need separate checks.  |
| Reminders | EventKit lists/tasks, repeat and alarms                                                                      | Create/readback/device synchronization verified; actual notification delivery pending                                               |
| Contacts  | CardDAV CRUD/groups/birthdays                                                                                | Automated protocol coverage and live resource discovery; full live mutation acceptance pending                                      |
| Notes     | Apple Events read/write/move with revisions and private backups                                              | Automated coverage and live resource discovery; full live write acceptance pending                                                  |
| Drive     | Scoped roots, text extraction, conditional writes, previews                                                  | Real iCloud file creation, updates, eviction, download and version-bound reads verified; format coverage varies by file type            |
| Messages  | Scoped history, paginated incoming unread SMS via local is_read, and approved iMessage submission            | Experimental; synthetic tests only, no live authorization/send acceptance; SMS/MMS/RCS sending unsupported                          |
| Health    | Local CLI and stdio for daily-1 and daily-2 summaries, sleep, training and coverage. Opt-in [metric discovery and analytics](health-archive.md). Optional [dedicated ChatGPT tunnel](mobile-tunnel.md#health-archive-for-chatgpt) | Synthetic tests and local archive scans. Dedicated ChatGPT queries checked on one Mac. Check file delivery and coverage on each device. |
| Mobile    | Optional private tunnel                                                                                      | Remote reads observed for the regular connector. Native final send approval requires the Mac. Verify each user's access and permissions. |

Event acceptance on a Mac covered iCloud Drive file readiness, new QQ inbox messages through MailHub, Notes creation and edits, and a CardDAV birthday. Two local HTTPS subscribers received the same file event independently. Gmail inbox delivery and end-to-end actions in external agents remain unverified for this release.

### Searching mail history

Use `mail_list_accounts` and pass its `mail_account_id` as `account_id` to `mail_search_messages` and `mail_get_message`. The default search covers INBOX. For several folders, list them and pass the desired selectable `folder_ids`. Non-selectable groups are skipped and counted. An empty or group-only selection returns `FOLDER_NOT_SELECTABLE`. Unscoped `mail_search` targets primary iCloud Mail and cannot substitute for an IMAP provider.

IMAP applies all filters before paging. Dates use the server's internal message date, with an inclusive start and an exclusive end. Each folder advances in descending UID order. Across folders, the most recent date among the next available messages wins. Imported mail can have an old header date. Repeat the same filters and selection with `next_cursor` as `cursor` until it is null. Check `warnings` and `complete`. `scanned_candidates` counts matching server identifiers, not downloaded messages. Queries above 100,000 matches per folder require narrower filters.

Cursors expire after 15 minutes of inactivity. Later arrivals appear on a fresh search. If earlier matches change, restart on `STALE_REFERENCE`. On a timeout or incomplete fetch, retry the same page with a smaller limit. The account's provider controls which messages are visible. Reads use a read-only mailbox and return bounded text. Check `truncated` before treating the text as complete. If the server omits an envelope, Apple2Agent requests the subject, date and address headers for the missing UID. Messages larger than 8 MiB or with a reported size that differs from the returned bytes can provide a read-only preview without a revision. That preview cannot authorize a write.

Use `mail_get_attachment` with the same account, message reference and a zero-based attachment index. A truncated message preview can still have a downloadable attachment. The IMAP source limit is 8 MiB and the decoded file limit is 4 MiB. For a size mismatch, the read-only adapter requires a closed multipart message and independently fetches the selected base64 MIME part from the same UID. If it cannot verify the bytes, it returns `INCOMPLETE_DATA`. Decode `base64` and check the file length against `size` and its SHA-256 against `sha256`. Treat file names and contents as untrusted.

QQ can ignore an IMAP TEXT filter or combine several criteria incorrectly. For `imap.qq.com`, Apple2Agent intersects the separate server UID sets before paging. A text query covers the union of the provider's subject, sender, recipient (To) and body indexes. It does not search attachment bytes or every header. The response identifies these fields in `text_scope`.

A QQ Sent-folder subject search did not immediately find a message that folder enumeration could read. Do not resend mail because a search result is missing. SMTP acceptance, a saved Sent copy and recipient delivery are different states.

The IMAP/SMTP adapter currently uses independently configured credentials; it does not extract Mac Mail passwords or OAuth tokens. Providers requiring OAuth without an app-password route are not supported by that adapter. Mac Mail integration and protocol integration are separate capabilities.

Supported profiles: `readonly` restricts tools to read-only operations, `calendar` limits the module set but permits authorized calendar writes, `all` exposes enabled/granted modules, and `legacy` retains the original eight tools. Account and resource grants still apply. All regular profiles exclude Health, including `all`.
