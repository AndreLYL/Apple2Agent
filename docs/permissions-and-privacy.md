# Permissions and privacy

## Data flow

Local: agent client ↔ stdio MCP server on your Mac ↔ authorized Apple services or mail provider.

Optional remote: remote client ↔ OpenAI Secure MCP Tunnel ↔ your Mac's tunnel client ↔ local MCP server.

The server returns requested content to the agent client. That client and its model/service may process it remotely. Local hosting does not guarantee that retrieved content stays on the Mac. Apple and mail-provider protocols also contact their respective servers.

## Optional Health Archive

[Health Archive](health-archive.md) requires a separate local metric grant. Its private SQLite index holds selected derived data and hashed sample references. Integrity checks stream complete mixed files on the Mac. Only the dedicated stdio command with explicit MCP permission returns selected summaries and coverage. Any client you connect can request those metrics for multiple dates and may send them to an external model.

For [ChatGPT access](mobile-tunnel.md#health-archive-for-chatgpt), pair a separate private tunnel with `apple2agent health serve` only after enabling `--allow-mcp` for the intended metrics. The additional analytics grant can include hourly aggregates, category codes, health assessment scores and sensitive event counts. A one-observation bucket can reveal the measurement. Use an explicit metric list to minimize disclosure. The regular server profiles and connector exclude Health. The tunnel sends query results to ChatGPT in the cloud. Dates, missing days, sleep stages, activity totals and workout summaries can reveal sensitive patterns. Keep the audience private. The tools provide no raw file or SQL access and cannot change the local grant.

To remove remote access, disconnect the Health app in ChatGPT, stop the dedicated tunnel runtime and revoke its key. To remove the underlying Health grant, run `apple2agent health disable` under the same Mac user and data directory used to enable it. This removes that grant’s index. Custom archive paths stay excluded from Drive to protect remaining originals. Revocation cannot recall results that a client has already received.

## Credentials and private state

Default private directory: `~/Library/Application Support/Apple2Agent`. `APPLE2AGENT_DATA_DIR` can select a separate directory; never point it inside a public checkout.

- Mail/account credentials: Apple2Agent's own macOS Keychain items.
- Optional tunnel runtime key: a private file in the connector directory, not a Keychain item.
- config.json: account metadata, resource grants, references and signing material; private even without a mailbox password.
- operations.sqlite: replay receipts, operation/approval metadata and snapshots; never publish it. Approval content is encrypted using a Keychain-protected key.
- backups: previous calendar/note/file content retained for recovery. Treat all backups as personal data.

Configuration/key files use restricted permissions. This does not make them safe to upload. No release should contain the private directory, certificates, runtime logs or screenshots of real resources.

## Grants and native permissions

Configure only needed modules and select exact resources in the local windows. Reminders needs EventKit access; Mail/Notes/Messages automation needs macOS Automation permission. Messages history additionally needs Full Disk Access for the actual runtime host. A terminal grant does not prove a background tunnel host is authorized.

Ad-hoc signing supports local source builds but updates may require reauthorization. Stable signing identities are optional and belong to the individual developer; do not share their certificates or keys.

Calendar defaults and writable scope are separate. `calendar-access all-writable` broadens access to all server-confirmed writable calendars, including newly discovered ones; do not enable it merely to get past a setup error. `calendar-access selected` retains the selected scope.

Sending follows: frozen request → native human review → execute the same action. Do not automate approval clicks. An uncertain send result requires reconciliation, not a new request ID.

## Sharing diagnostics

Share only versions, error codes and synthetic reproductions. Do not upload config, signed resource references, operation databases, raw protocol traces, account screenshots or content backups. Review all output before posting it.

## Unread SMS

`imessage_list_unread_sms` is available in `readonly` and `all` when Messages is enabled. It reads incoming records labeled SMS within the configured read scope on this Mac, using `message.is_read = 0`. It does not send, mark messages as read, or grant access to new chats. No sender allowlist is needed for reading. The local picker includes short-code, local-number and alphanumeric SMS chats under the read-chat choices. Selecting a chat does not grant sending rights; existing iMessage recipient choices remain separate. The default is selected chats. To include SMS from new numbers as they sync, run `apple2agent sms-read-access all-sms` locally, then reconnect the server once. New SMS are included on subsequent queries without another configuration change. For automatically included chats, history and search expose only records labeled SMS, including in mixed-service chats. Explicitly selected chats retain their full read scope. The setting grants no send capability or recipient permissions. Run `apple2agent sms-read-access selected` and reconnect to restore selection-only access.

The query defaults to 50 messages (maximum 100), newest first. Follow `next_cursor` until it is null; `complete=false` can also indicate unknown read states, unsupported bodies or truncated text. Results reflect local state, not a live query of the iPhone. Pagination is not a frozen snapshot: restart without a cursor for new arrivals or changed read states. Cursors expire after 15 minutes and are invalidated by changed chat grants. Missing `is_read` produces `SCHEMA_UNSUPPORTED`; zero authorized chats produces `NOT_CONFIGURED`, not an empty inbox claim. Neither delivery nor read-receipt timestamps are used to infer unread state.
