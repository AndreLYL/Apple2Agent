# Optional private mobile access

First make local MCP work. Mobile access is optional and requires your own OpenAI Secure MCP Tunnel, runtime key and permitted ChatGPT workspace. Follow the current [official guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) and your installed tunnel client's help.

Platform Tunnel permissions and ChatGPT custom MCP permissions are separate. A published GitHub repository does not grant either permission or provide a shared account. The Mac must be online, awake and in the correct user session.

## Regular server

The standard connector profiles exclude Health. To share only Health summaries with ChatGPT, skip this section and follow [the dedicated setup](#health-archive-for-chatgpt).

After obtaining the official tunnel client and your own tunnel, run these commands on your Mac.

```sh
apple2agent connector-configure
apple2agent connector-connect
apple2agent connector-status
```

The local setup window accepts the key. Do not paste it into chat, shell history, issue reports or client examples. Choose the smallest useful profile; `calendar` includes calendar writes where separately authorized. Verify a read-only query from the intended client before enabling write workflows.

The current connector uses the official client's managed runtime commands. Client versions must support those commands; check `tunnel-client runtimes --help`. A healthy process or successful discovery is not proof of a completed real operation.

A remote send request can be prepared, but final approval still requires the native window on the Mac. Mobile-only approval is not implemented. Messages is experimental. WeChat requires a separately configured bridge and is not included here.

The source installer does not install a login daemon or change launchd settings. Automatic recovery and reboot behavior are not part of the source installation contract.

## Health Archive for ChatGPT

The [Health Archive](health-archive.md) CLI works on its own. Pair a private OpenAI Secure MCP Tunnel only if you want **ChatGPT to receive selected health summaries and coverage in the cloud**. Repeated queries can cover different dates. Limit access to your own account. If your workspace cannot restrict access appropriately, keep using the CLI.

1. Preview the fields locally with `apple2agent health status` and the relevant local queries. Explicitly grant just the metrics you want to share. For example, `apple2agent health enable --metrics steps,sleep --allow-mcp` grants steps and sleep. Repeat the original `--root` for a custom archive location. Run `apple2agent health sync` and confirm the available dates. Changing the grant replaces the previous index in that data directory.
2. Follow the [OpenAI Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) to provision a dedicated private tunnel and runtime key. Keep its client configuration and key in a private local directory separate from the regular connector and outside the source tree and iCloud. Keep credentials out of chat, shell history and examples.
3. Configure a dedicated alias such as `apple2agent-health` to launch the installed executable by absolute path with arguments `["health", "serve"]`. Run it as the Mac user who granted access, using the same Apple2Agent data directory for authorization, sync and serving. The regular `serve --profile all` endpoint has no health tools. Enabling `--allow-mcp` grants local stdio access only. The tunnel and the ChatGPT connection each require separate setup.
4. Pair the private Health connection in the intended ChatGPT workspace with that tunnel and alias. Check which account can use it. Expect only the permitted read-only Health tools, up to ten. After changing the local grant, restart this dedicated server and refresh the tool list in the connected client. The regular connector, mail, calendar and Drive grants are unnecessary.

### Verify a read

For an analytics grant, start with `health_metrics` using a narrow date range and one granted ID. Compare `valid_days`, the unit and the basis with the local result. For example, with heart rate enabled, use `{"metrics":["heart_rate"],"from":"2024-02-01","to":"2024-02-29"}`. Request `health_statistics` with the same dates and `"metric":"heart_rate"` to verify an aggregate. A zero day count leaves the numeric check open. Pick a window with coverage.

For the original activity, sleep or training metrics, ask the Health connection to call `health_status` for a short date range. Check the returned scan state and coverage against the local CLI for the same dates. Then request `health_daily` for one completed day and **one** permitted metric with a known value. Match its value, unit and date to the local result. A running process and a tool listing leave the actual read unverified. An unavailable Mac or incomplete scan can leave gaps.

### Revoke access

Disconnect the Health app in ChatGPT, stop its dedicated tunnel runtime and revoke its runtime key. Other local clients may still use the same Health grant. To revoke the grant and remove its derived index, run `apple2agent health disable` under the same Mac user and data directory. The archive files remain intact. If you still need CLI access, enable the intended metrics again without `--allow-mcp` and sync. Verify that the old ChatGPT connection can no longer read results. Previously returned content may remain with the client.
