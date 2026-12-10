# Apple2Agent 主动事件

Apple2Agent 可以在授权的 Apple 数据发生变化或到达指定时间时，主动向订阅端发送签名 Webhook。MCP 服务处理发现、订阅和退订。一个独立的只读工作进程负责扫描数据和投递，即使订阅时的 MCP 会话关闭也能继续工作。

| 事件 | 订阅参数 | 产生条件 |
| --- | --- | --- |
| `reminder.completed` | `list_id`（从 `reminders_list_lists` 取得） | 指定列表的提醒事项在订阅生效后完成，并且扫描时仍为完成状态。载荷含提醒引用、列表引用、完成和观测时间。 |
| `calendar.upcoming` | `calendar_id`（从 `calendar_list` 取得）、`lead_minutes`（1–1440 整数） | 某个有明确开始时间的日程实例在订阅生效后进入提前量窗口。载荷含事件引用、日历引用、开始时间、提前量和观测时间。 |

## 启用与运行

在已构建并完成 Apple 账户设置的项目目录操作。将示例主机名换为订阅方提供、且你允许接收这些数据的确切 HTTPS 回调主机。回调的路径和签名密钥由订阅协议交换。

```sh
node dist/cli.js events-configure receiver.example.com
node dist/cli.js events-run
```

`events-run` 是前台工作进程，默认使用 readonly profile。保持此进程运行，并重新连接使用同一数据目录的 MCP 服务。客户端通过 `initialize` 发现 `events`，以 `events/list` 取得当前 profile 可读的事件，并调用 `events/subscribe`。收到并验证签名挑战后，服务才激活订阅。协议与回调格式见 [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)。

工作进程每轮结束后等待 15 秒。用另一个终端检查最近一轮扫描的时间、失败数及投递计数。投递记录中的 `accepted` 表示接收端返回 HTTP 2xx。

```sh
node dist/cli.js events-status
```

订阅端用原事件名、参数和回调 URL 调用 `events/unsubscribe`。要在本机停止全部事件，运行 `node dist/cli.js events-configure --off` 并重新连接 MCP 服务。更换允许的主机集合也会建立新的授权范围，需要重新订阅。其他 Apple2Agent 配置改动后，重新启动工作进程以加载最新授权。停止工作进程、稍后用同一配置重新启动，会继续处理仍有效的订阅。本版提供前台命令，开机启动由本机的进程管理器安排。

## 投递和恢复

- 默认订阅有效期 24 小时，单次最长 7 天。订阅端按返回的 `refreshBefore` 续订。续订与退订均可重复请求；换签名密钥时，新旧签名有 5 分钟重叠期。
- SQLite 持久化待投递事件和稳定的 `eventId`。暂时性错误按指数退避，最多尝试 12 次。接收端按 `eventId` 去重。410 会终止订阅，413 将结束该事件的投递。
- 每次重试前都要重新取得当前授权范围的扫描结果。改期、取消、已开始的日程和全天日程均不会触发旧时刻提醒。完成事项最多回查 7 天，只投递订阅生效后的完成记录。跨设备同步及 Mac 休眠会增加检测延迟，两次扫描之间完成又重新打开的事项可能观察不到。
- 公开协议的 `cursor` 为 `null`。本地队列支持有效期内的失败重试。订阅失效期间的历史事件不会重放。
- 目的地限于本地配置的确切主机，使用 HTTPS 默认端口，投递时校验并固定解析地址。事件不包含标题和备注；签名引用仍应按个人数据处理。回调 URL 和签名密钥加密保存在数据目录的 `events.sqlite`，状态命令仅显示汇总。

## 关注项与独立消费者

本机所有者先从已有授权中选择资源。目录用 `drive_list_roots` 的 `root_id`，邮箱用 `mail_list_accounts` 的 `mail_account_id` 和 `mail_list_folders` 的 `folder_id`，备忘录用 `notes_list_folders` 的文件夹标识，联系人用 `contacts_list_addressbooks` 的通讯录标识。通过对应的只读身份连接 MCP 即可取得这些标识。

| 来源 | 本机关注项 JSON 的主要字段 | 可订阅事件 |
| --- | --- | --- |
| `drive` | `root_id`、可选相对子目录 `path`、`recursive`（默认 false）、`extensions`、`exclude`（相对目录） | `file.added`、`file.updated`、`file.ready`。订阅可用 `extensions` 缩小范围。 |
| `mail` | `account_id`、`folder_id`，选择该账户的收件箱 | `mail.inbox_added`。订阅可用 `from` 匹配完整邮件地址。 |
| `notes` | `folder_id`、可选 `note_id` | `note.added`、`note.updated`，等待连续两次采样及安静窗口。 |
| `contacts` | `addressbook_id`、可选 `contact_id`、`time_zone`、`local_time`（HH:mm）、`lead_days` | `contact.birthday_upcoming`，在所选时区的提醒日内复核。 |

以下命令使用已构建的 CLI。每条关注项都需要 `source` 和供用户辨识的 `label`。

```sh
spec='{"source":"drive","label":"待处理报告","root_id":"<授权根引用>","path":"待处理","extensions":["pdf"],"recursive":true,"exclude":["摘要"]}'
node dist/cli.js events-watch preview "$spec"
watch_id=$(node dist/cli.js events-watch add "$spec" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).watch_id')
node dist/cli.js events-watch grant "$watch_id" dot
node dist/cli.js events-watch grant "$watch_id" indexer
```

在**受信任的宿主配置**里为两个连接分别固定启动参数 `serve --watch-client dot` 和 `serve --watch-client indexer`。连接只具有所分配关注项的事件协议和资源读取工具。身份来自宿主绑定的 stdio 进程，回调地址只用于投递。该模式适用于由可信宿主管理启动参数的连接。现有完整权限连接继续使用原启动方式。

消费者通过 `events_list_watches` 取得 `watch_id`，用 `events/list` 发现已分配来源的事件，然后按现有协议调用 `events/subscribe`。例如订阅 `file.ready` 时使用 `{"watch_id":"<watch_id>","extensions":["pdf"]}`。Webhook 的 `data` 含 `source_event_id`、`watch_id`、`resource_ref`、`revision`、`resource_sequence` 和原因。每个订阅有独立的 `eventId`。同一消费者按规则和源事件 ID 实现动作幂等。需要内容时调用 `events_read_resource`，传入资源引用、`expected_revision` 和 `representation`（`metadata` 或 `content`）。返回状态为 `ok`、`stale_revision`、`not_ready` 或 `unavailable`。

`events-watch list` 显示观测状态、最近完整核对时间、订阅及投递计数。`edit WATCH_ID JSON` 会预扫新范围，历史项只建基线。`pause WATCH_ID` 暂停采集和投递，`resume WATCH_ID` 重建基线。`revoke WATCH_ID CLIENT` 撤销单个连接的订阅和读取资格，`remove WATCH_ID` 移除整个关注项。

### 各来源的观测边界

- 文件通过 macOS 目录变化唤醒和定期扫描核对。新增及更新记录可补投。就绪事件需要本机普通文件、大小不超过 4 MiB、两次采样及至少 2 秒稳定时间，投递前复核。占位文件等待本地化。权限变化、卷断开或根目录替换会暂停成功核对。轮询之间短暂出现又消失的对象可能无法观测。
- Gmail、QQ 及其他已接入邮箱共用 Apple2Agent MailHub。IMAP 采用文件夹 UID 和 UIDVALIDITY，Mac Mail 按用户所选收件箱在本机已同步的成员核对。`mail.inbox_added` 表示首次观察到进入所选收件箱；已读状态和星标变化不会单独触发。首次采样和失效检查点恢复时仅建立基线。Mac Mail 的观测范围随本机同步变化。当前目录仅公布有来源证据的事件类型。
- 备忘录列表受现有查询窗口限制。覆盖不完整时，仅对已观察到的笔记处理可确认的版本变化。读取前检查当前文件夹、版本和锁定状态。生日采用授权通讯录中的有明确版本的联系人，沿用现有闰日规则。
- 事件 worker 继续使用现有本地数据库和签名投递方式。新来源的快照、源事件、投递记录在同一事务推进。人工暂停、来源身份变更及超过七天的恢复窗口都会重新建立基线。健康状态和覆盖范围可从关注项列表查看。
- 关注项从来源不可达或扫描不完整中恢复后，`last_gap` 保留原因及恢复时间。两次成功采样相隔超过扫描租约的 90 秒，也会记录观测间隔。恢复时核对当前可见资源；间隔中出现又消失的变化可能无法找回。

## 本地验证

```sh
node --import tsx --test tests/events.test.ts tests/watch-events.test.ts
node --import tsx tests/watch-benchmark.ts
```

测试使用隔离数据库、Apple 数据替身和本机 TLS 接收端，覆盖订阅、过滤、撤销、改期、重启重试、签名轮换与 CLI 工作进程。iPhone 同步及云端订阅者的实际运行另行验收。
