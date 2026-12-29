<div align="center">

# Apple2Agent

**Let AI agents work with your Apple Calendar, Mail, Reminders, Contacts, Notes and files — without handing them the keys.**

A local MCP server for macOS. Your agent only sees the resources you pick, and outgoing mail requires your approval on the Mac.

[![macOS build and tests](https://github.com/AndreLYL/Apple2Agent/actions/workflows/ci.yml/badge.svg)](https://github.com/AndreLYL/Apple2Agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Platform: macOS](https://img.shields.io/badge/platform-macOS-lightgrey.svg)
![Node.js 24+](https://img.shields.io/badge/node-%3E%3D24-339933.svg)
![MCP server](https://img.shields.io/badge/MCP-server-6e56cf.svg)
[![Release 0.7.0](https://img.shields.io/badge/release-v0.7.0-blue.svg)](https://github.com/AndreLYL/Apple2Agent/releases/tag/v0.7.0)

[中文](README.zh-CN.md) · [Quick start](#quick-start) · [How approval works](#how-sending-is-approved) · [Compatibility](docs/compatibility.md) · [Privacy](docs/permissions-and-privacy.md) · [WeChat group QR code](#community)

**[Join the Health Archive iPhone beta on TestFlight ↗](https://testflight.apple.com/join/ek1mgXjP)** · [Scan to install and connect Health MCP](#health-mcp)

<img src="docs/assets/hero.png" alt="Illustration: an agent uses Apple2Agent to check today's calendar, summarize email and save a draft, create reminders, list upcoming birthdays, and find trip notes and files" width="100%">

</div>

---

## Why Apple2Agent?

Giving an agent your inbox and calendar is useful right up until it emails the wrong person or deletes the wrong meeting. Apple2Agent is built around that risk:

- **You pick the exact resources.** Choose which calendars, mail accounts, reminder lists, note folders and directories are exposed. Anything you didn't select stays out of the agent's reach.
- **Sending requires approval on your Mac.** Outgoing mail is frozen and shown to you in a native macOS window. Only the exact content you approved can be sent. The agent has no tool that can approve its own actions.
- **Edits check what the agent last read.** Updates and deletes carry the revision the agent read. If the item changed in the meantime, the write is rejected instead of silently overwriting your change.
- **Retries don't duplicate.** Every write carries a stable `request_id`. Retrying with the same ID returns the recorded result instead of creating a second event or a second email.
- **Content is treated as data, not instructions.** Tool descriptions and server instructions tell the model that mail bodies and event text are untrusted, which limits prompt injection through your own inbox.
- **Credentials stay in Keychain.** You enter secrets in native setup windows, never in chat, config files or command arguments.

## What you can ask

> Show my free 30-minute slots tomorrow afternoon. Don't change anything.

> Summarize the three most recent emails in my work inbox and tell me which ones need a reply.

> Draft a reply to the last message from Alice saying I can do Thursday, and queue it for my approval.

> Remind me to submit the expense report on Friday at 10:00, in my "Work" list.

> Which contacts have birthdays in the next two weeks?

## Modules

| Module       | What the agent can do                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| 📅 Calendar  | List, search, create, update and delete events (including recurring ones), find free time, check conflicts |
| ✉️ Mail      | Search, read, threads, drafts, approved send/reply/forward, move/mark, bulk actions with undo              |
| ⏰ Reminders | Lists, tasks, due dates, repeats, alarms, completion                                                       |
| 👤 Contacts  | Search, birthdays, groups, create/update/delete (CardDAV)                                                  |
| 📝 Notes     | Read, create, append, move, delete with backups                                                            |
| 📁 Files     | Scoped folders, text extraction, conditional writes, trash                                                 |
| 💬 Messages  | Read selected chats and incoming unread SMS, approved iMessage sending                                     |

**[Health MCP](#health-mcp)** provides up to ten read-only tools to explore activity, sleep, heart rate and workouts, compare periods and measure correlations. Health requires a separate grant. Regular profiles, including `all`, exclude Health.

See the [compatibility matrix](docs/compatibility.md) for per-module verification and limits.

Agents can receive signed webhooks when a file is added, updated or ready to read, mail arrives in a selected inbox, a note is added or edited, or a contact’s birthday approaches. Reminder completions and upcoming calendar events are also available. Choose the folders, MailHub accounts and address books each agent can watch. [Event setup and verification (Chinese)](docs/events.md)

## Quick start

### Let your agent install it

Paste this into Claude Code, Cursor, Codex or any coding agent that can run shell commands on your Mac:

```text
Install Apple2Agent (https://github.com/AndreLYL/Apple2Agent) on this Mac and connect it to this MCP client. Follow these rules:

1. Check prerequisites: macOS, Node.js 24 or newer, Python 3, Git and Xcode Command Line Tools. If anything is missing, tell me how to install it and stop.
2. If ~/.local/bin/apple2agent already exists, stop and ask me first. Reinstalling switches the active release.
3. Clone the repository into ~/Apple2Agent (or a folder I name), then run inside it:
   npm ci
   APPLE2AGENT_SIGN_IDENTITY=- npm run build
   npm run install:local
4. Do not run setup yourself and never ask me for passwords in chat. Tell me to run ~/.local/bin/apple2agent setup in my own terminal, and wait until I confirm it is done.
5. Add an MCP server named "apple2agent" to this client's configuration. Use the launcher's absolute path (expand $HOME, no ~) with args ["serve", "--profile", "readonly"].
6. Tell me to restart or reconnect the client. After that, verify the connection by listing my calendars.
```

Setup opens native macOS windows where you enter your account yourself, so the agent never sees your password. For iCloud, have an [app-specific password](https://support.apple.com/en-us/102654) ready.

### Or install manually

#### 1. Prerequisites

- A Mac with [Node.js 24+](https://nodejs.org/), Python 3, Git and Xcode Command Line Tools (`xcode-select --install`)
- For iCloud Calendar and Contacts: an [app-specific password](https://support.apple.com/en-us/102654) for your Apple Account (not your main password)

#### 2. Build and install

```sh
git clone https://github.com/AndreLYL/Apple2Agent.git
cd Apple2Agent
npm ci
APPLE2AGENT_SIGN_IDENTITY=- npm run build
npm run install:local
```

`APPLE2AGENT_SIGN_IDENTITY=-` signs the native helpers ad hoc, so no developer certificate is needed. The installer puts the launcher at `~/.local/bin/apple2agent` and keeps the previous release for rollback. It doesn't install any background service.

> Already running Apple2Agent? Read [upgrade and rollback](docs/getting-started.md#upgrade-and-rollback) before reinstalling.

#### 3. Connect your accounts

```sh
~/.local/bin/apple2agent setup
```

Native windows walk you through entering your account and choosing the calendars to expose. Add more modules only when you need them:

```sh
~/.local/bin/apple2agent configure reminders   # also: mail, contacts, notes, drive
```

#### 4. Add it to your MCP client

Most clients don't expand `~`, so use the absolute path. Print it with:

```sh
echo "$HOME/.local/bin/apple2agent"
```

Start with the `readonly` profile. You can switch to a write-enabled profile once you trust the setup.

<details>
<summary><b>Claude Desktop</b></summary>

Edit `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "apple2agent": {
      "command": "/absolute/path/to/apple2agent",
      "args": ["serve", "--profile", "readonly"]
    }
  }
}
```

</details>

<details>
<summary><b>Claude Code</b></summary>

```sh
claude mcp add apple2agent -- "$HOME/.local/bin/apple2agent" serve --profile readonly
```

</details>

<details>
<summary><b>Cursor</b></summary>

Edit `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "apple2agent": {
      "command": "/absolute/path/to/apple2agent",
      "args": ["serve", "--profile", "readonly"]
    }
  }
}
```

</details>

<details>
<summary><b>Codex</b></summary>

Edit `~/.codex/config.toml`:

```toml
[mcp_servers.apple2agent]
command = "/absolute/path/to/apple2agent"
args = ["serve", "--profile", "readonly"]
```

</details>

Restart the client, then try: _"List my calendars."_

## Health MCP

> How did my average daily steps over the last seven complete days compare with the previous seven? Report how many days had data in each period and exclude missing days from the averages.

**Health Archive (健康归档) works on its own.** Your iPhone exports selected Apple Health records to your personal iCloud Drive each day, even while your Mac is off. To ask an AI about those records, use Apple2Agent on your Mac to verify the downloaded files, build a local index and share the summaries and coverage you authorize.

### 1. Start an archive on iPhone

Scan with an iPhone running iOS 18 or later, or [install Health Archive via TestFlight](https://testflight.apple.com/join/ek1mgXjP). The app is in Simplified Chinese.

<a href="https://testflight.apple.com/join/ek1mgXjP"><img src="docs/assets/health-testflight.png" alt="Scan on iPhone to join the Health Archive TestFlight beta" width="164"></a>

Tap **选择健康数据** and select steps (步数), sleep (睡眠) and heart rate (心率). Confirm the selection, tap **授权并开启 iCloud 自动导出** and allow read access in Apple Health. In **Files → iCloud Drive → 健康归档**, look under the year and month for a daily `.json` summary and `.samples.jsonl` details. **These files contain plain text. Keep the folder private.**

### 2. Choose what your agent can query on Mac

Enable iCloud Drive on both devices with the same Apple Account. Follow steps 1–2 of the [manual installation](#or-install-manually). You can skip `setup` for Health alone. Once the files download to your Mac, run these commands to grant access to three metrics. Running `enable` again replaces the previous grant.

```sh
~/.local/bin/apple2agent health enable --metrics steps,sleep,heart_rate --allow-mcp
~/.local/bin/apple2agent health sync
~/.local/bin/apple2agent health status
~/.local/bin/apple2agent health metrics
```

In the `status` output, check that `index.state` is `scanned`. Then look at `valid_days` for each metric in the `metrics` output. A completed scan can still have gaps. If files are cloud-only, download them in Finder and run `health sync` again.

### 3. Connect your AI client

Add a separate stdio server named `apple2agent-health`. Replace `command` with the output of `echo "$HOME/.local/bin/apple2agent"`. If you already have other servers, add just the new entry.

```json
{
  "mcpServers": {
    "apple2agent-health": {
      "command": "/absolute/path/to/apple2agent",
      "args": ["health", "serve"]
    }
  }
}
```

Reconnect the client. Ask it to call `health_status`, then compare steps with `health_trends`, setting both `period_days` and `baseline_days` to `7`. You can also use `health_timeseries` to explore your daily mean heart rate over the last 30 days. The running server rechecks local files every 15 minutes.

Health MCP keeps raw files and precise routes out of tool responses. Cloud models receive the results you request. Run `~/.local/bin/apple2agent health disable` to revoke access and remove the local index. Your iCloud files stay in place.

[Metrics, calculations and limits](docs/health-archive.md) · [Connect ChatGPT separately](docs/mobile-tunnel.md#health-archive-for-chatgpt) · [App privacy policy](https://andrelyl.github.io/health-archive/privacy.html)

## Profiles

A profile limits which tools the agent can see. Your resource selections still apply on top of it.

| Profile    | Tools (all modules enabled) | Use it for                                                                   |
| ---------- | --------------------------- | ---------------------------------------------------------------------------- |
| `readonly` | 45                          | First run and everyday lookups. No writes of any kind.                       |
| `calendar` | 9                           | Scheduling assistants. Includes calendar writes to calendars you authorized. |
| `all`      | 92                          | All granted capabilities in the regular server, excluding Health.             |

Fewer enabled modules means fewer tools. Smaller tool lists also help the model pick the right tool.

## How sending is approved

The agent can prepare an email, but it can't send one on its own:

```mermaid
sequenceDiagram
    participant Agent as AI agent
    participant A2A as Apple2Agent (your Mac)
    participant You
    participant Mail as Mail server
    Agent->>A2A: mail_send_message(...)
    A2A-->>Agent: queued_for_approval + action_id
    You->>A2A: apple2agent review ACTION_ID
    A2A->>You: Native window shows the frozen message
    You->>A2A: Allow once
    Agent->>A2A: mail_execute_send(action_id)
    A2A->>Mail: Sends exactly what you approved
```

If the draft, recipients or sender change after you review it, execution is refused and the agent has to prepare a new action.

## Privacy at a glance

- Runs locally over stdio. There's no shared backend, telemetry or hosted service.
- Credentials are stored in Apple2Agent's own Keychain items. Private state lives in `~/Library/Application Support/Apple2Agent`, outside the source checkout.
- **Tool results go to your agent client.** If that client uses a cloud model, the content you ask about leaves your Mac through it. Running locally doesn't change that.

Details: [data flow and permissions](docs/permissions-and-privacy.md).

## Remote access (optional)

You can expose your local server to ChatGPT through your own [OpenAI Secure MCP Tunnel](docs/mobile-tunnel.md). Your Mac has to be online, and final send approval still happens on the Mac.

For Health, explicitly grant selected metrics with `--allow-mcp` and pair a [dedicated private tunnel](docs/mobile-tunnel.md#health-archive-for-chatgpt) with `apple2agent health serve`. Queries send the requested summaries and coverage to ChatGPT in the cloud. Verify a read from the intended ChatGPT account before relying on the connection.

## Known limitations

- The MCP server runs on macOS. It has been tested on Apple Silicon. The minimum macOS version and Intel support aren't established yet.
- Build the Mac server from source. The iPhone app is available separately via TestFlight.
- Approval happens in a terminal-launched native window (`apple2agent review`). Mobile-only approval isn't implemented.
- The native setup and approval windows are currently in Simplified Chinese.
- The independent IMAP/SMTP adapter needs an app password. OAuth-only mail providers aren't supported yet.

## Documentation

- [Getting started](docs/getting-started.md): install, upgrade, rollback, uninstall
- [Compatibility](docs/compatibility.md): what's verified, what's pending
- [Permissions and privacy](docs/permissions-and-privacy.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Advanced usage (Chinese)](docs/advanced-usage.zh-CN.md)

## Community

Join **AI Native 交流群** on WeChat to discuss Apple2Agent setup, using Health Archive with Health MCP, and Mac automation in Chinese. Please keep personal health files and screenshots containing private information out of the chat.

Scan this code **before January 5, 2027**. If you’re reading an older release, [check the latest QR code on the main branch](https://github.com/AndreLYL/Apple2Agent/blob/main/docs/assets/ai-native-wechat.jpg).

<a href="docs/assets/ai-native-wechat.jpg"><img src="docs/assets/ai-native-wechat.jpg" alt="WeChat invitation to the AI Native community" width="280"></a>

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development checks (`npm run typecheck`, `npm test`, `npm run check:privacy`) and [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

If Apple2Agent is useful to you, a ⭐ helps other people find it.

## License

[MIT](LICENSE). Third-party code keeps its own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
