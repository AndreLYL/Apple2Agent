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

## 本地验证

```sh
node --import tsx --test tests/events.test.ts
```

测试使用隔离数据库、Apple 数据替身和本机 TLS 接收端，覆盖订阅、过滤、撤销、改期、重启重试、签名轮换与 CLI 工作进程。iPhone 同步及云端订阅者的实际运行另行验收。
