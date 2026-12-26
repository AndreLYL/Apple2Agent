# Health Archive · 健康归档

Apple2Agent can index an existing `health-archive/daily-2` archive and earlier `daily-1` documents on a Mac. Run `apple2agent health --help` after building. This feature is off by default and independent of Mail, Calendar, the regular profiles and the remote connector. It works with the local CLI alone. Adding `--allow-mcp` explicitly permits a separate stdio client to receive the selected summaries and coverage. Check where that client sends data. Keep the private index on the Mac.

## 第一次使用

准备好已经同步到 Mac 的「健康归档」文件。只使用健康功能时，可以跳过 Apple 账号及其他模块配置。本文使用安装后的 `apple2agent`，在源码目录完成 `npm run build` 后也可以换成 `node dist/cli.js`。

先在 Mac 终端选定允许分析的指标。以下示例只启用步数和睡眠。

```sh
apple2agent health enable --metrics steps,sleep
apple2agent health sync
apple2agent health status
apple2agent health trends '{"metric":"steps"}'
apple2agent health sleep
```

- `enable` 授权在本机读取混合文件做完整性校验。索引只保留所选指标所需的数据。可选项为 `steps`、`active_energy`、`walk_run_distance`、`sleep`、`workouts`。
- 默认自动定位专用 iCloud 云盘容器。在旧版用户自选路径中，给 `enable` 添加 `--root "/绝对路径/健康归档"`，路径应直接包含年份目录。授权会绑定到该目录的文件系统身份。检测到目录替换时停止查询，核实账号和文件后再重新授权。
- `sync` 按从新到旧的顺序检查所有已落地文件。第一次会扫描整个目录。后续复用摘要和明细均未变化的日期。CLI 的查询读取最近一次本地索引快照，查询前可主动运行 `sync`。
- 默认不主动下载占位文件。需要查询多年记录时，在 Finder 中为对应日期或目录选择下载，再运行 `sync`。Mac 离线时 iPhone 仍可继续归档，Mac 上的答案要等文件同步到本机并完成新一轮扫描。
- 当 `health status` 显示 `enabled: false` 时没有授权。更改指标、来源或 MCP 开关将清除旧索引，需要重新同步和连接。原文件始终只读。

## 给一个本地 AI 客户端授权

授权前，请先通过 CLI 查看要提供的摘要字段。客户端可以对获授权指标重复查询不同日期，可能把结果传给云端模型。请仅把此入口配置给你信任的客户端。以下示例明确开启所有五项指标并允许本地 MCP 访问。如果原来使用自选目录，需再次指定相同的 `--root`。

```sh
apple2agent health enable --metrics steps,active_energy,walk_run_distance,sleep,workouts --allow-mcp
apple2agent health sync
```

在支持 stdio 的客户端添加独立服务器。将示例的 `command` 替换为 `command -v apple2agent` 所示的绝对路径。若从源码运行，使用 Node 的绝对路径，把构建出的 `dist/cli.js` 的绝对路径放在 `args` 首位。确保与授权时使用相同的系统用户和数据目录。

```json
{
  "mcpServers": {
    "apple2agent-health": {
      "command": "apple2agent",
      "args": ["health", "serve"]
    }
  }
}
```

`health serve` 会在连接时启动独立扫描进程，并在服务运行期间每 15 分钟复查。首批结果按 1、7、35 个新校验日逐步可用。没有单独安装系统守护程序。没有为健康开放网页、远程 Tunnel 或事件订阅。普通 `all`、`readonly`、`calendar`、`legacy` 连接均不含健康工具。

可以让 AI 先查覆盖率，再回答“上周比我过去四周走得多吗？”或“最近几晚睡了多久，有几晚记录不够？”。模型只接收派生结果和覆盖信息，不能传入文件路径、任意 SQL、原始标识或更改授权。

## 五个工具

| MCP | CLI 示例 | 计算范围 |
| --- | --- | --- |
| `health_status` | `health status` | 默认含今天的 35 天，最多 366 天。逐指标返回区间内有效天数、最近有值日和缺失日期 |
| `health_daily` | `health daily '{"day":"2024-02-29","metrics":["steps"]}'` | 指定一天，省略 metrics 时返回已授权的全部指标。今天仍可能更新 |
| `health_trends` | `health trends '{"metric":"steps","period_days":7,"baseline_days":28}'` | 仅三项活动合计。默认截止昨天，可传 end，两个相邻窗口各 1–366 天 |
| `health_sleep` | `health sleep '{"from":"2024-02-23","to":"2024-02-29"}'` | 按醒来日，默认含今天的 7 天，最多 93 天 |
| `health_workouts` | `health workouts` | 按训练开始日、运动类型分组，默认含今天的 7 天，最多 93 天 |

日期采用 YYYY-MM-DD，区间两端均包含。默认“今天”使用 Mac 当前时区。归档日和合计时区保留手机写入的口径。趋势窗口均至少一半日期有值、时区一致才计算差异。分母为零时不返回相对变化率。缺项保持空值，HealthKit 明确返回的零值保留。

睡眠会读取相邻日期的片段，合并睡着时间的并集，清醒和卧床单列。相隔不超过 90 分钟的片段归入同一次睡眠，间隔本身不计入睡着时长。最长且至少 120 分钟的一次作为主睡眠，其余睡眠单列。不同睡眠阶段冲突会隐藏阶段小计。多来源重叠、清醒和睡着矛盾、无法判断主睡眠时会给出原因。相邻日缺失、夜班和分段睡眠可能影响结果，应查看 flags。这是描述性分组规则，不适合诊断。训练以 durationSeconds 为准，重叠训练暂不合计。没有训练记录时不能推断没有运动。

## 如何判断历史是否齐全

首次核对时，先看 `index.state` 和 `scan_finished`，再分别看全库的 `index.days`、所查询区间的 `verified_days` 和各指标的 `valid_days`。三者统计口径不同。

- `checking` 正在检查文件变化或检查中断，此时不展示旧结果。`importing` 仅可用本轮已确认的部分数据。长时间没有进展可重新执行 `sync`。`failed` 和 `unavailable` 不提供旧健康值。
- `scanned` 表示扫描结束。请另看各日期状态。`verified` 表示当前索引中该日通过对应格式的校验。结果的 `integrity` 区分 `paired_sha256`（双文件）和 `embedded_counts`（旧版内嵌明细）天数。`pending` 表示缺文件或迁移中，`not_downloaded` 仍是占位，`changed` 表示读取时发生变化，`invalid` 表示格式、容量或完整性校验失败，`unavailable` 表示本机暂时无法读取，`conflict` 表示授权记录跨日重复。异常日不参与当前计算。让云盘完成同步后再次扫描，持续异常时检查 App 导出情况。
- 同一天只有摘要发生变化也会重新导入。合法的零条摘要配空明细会清除旧投影。单边缺失只隔离该日，等待新的配对。
- Build 7 没有全库完成证明。`history_complete` 始终为 null。归档看不到的日期可能没有样本、未同步、权限不足或尚未完成导出。文件校验只能检查一致性，不能证明来源真实性或 HealthKit 已读完。
- 建议选取普通日、多设备活动日、跨午夜睡眠日，对照 iPhone 健康中的同一天和相同时区核查步数、活动能量、距离、睡眠区间和训练时长。不要把 222 种已知文件标识视为 222 个可查询指标。

## 文件与隐私边界

默认目录为 `~/Library/Mobile Documents/iCloud~com~andrelyl~HealthArchive/Documents`。新版每个日期对应 `YYYY/MM/YYYY-MM-DD.json` 与同目录的 `YYYY-MM-DD.samples.jsonl`。接受 `health-archive/daily-2`，核对日期、文件名、字节数、明细 SHA-256、逐类型条数、重复记录以及读取前后的修订。摘要限 2 MiB，单行限 32 MiB，每日限 25 万条。旧版 `health-archive/daily-1` 把明细内嵌在同一 JSON 的 `samples` 数组中，整份文件限 32 MiB。可核对归档日、记录数、类型、重复标识和读取期间的版本，但旧格式不含可独立核验的明细 SHA-256。遇到旧摘要与单独的明细并存时，等待迁移完成。活动合计仅读取经过单位、时区与方法检查的 `dailyTotal`。不能通过累加原始设备样本补齐合计。

本机私有目录下的 `health/` 保存授权、目录保护清单和 SQLite 索引。索引包括活动合计、必要睡眠与训练时间段、来源及样本标识摘要、文件状态。校验时会在内存中读取混合明细，包括未选项；不在索引中保存原始文件、精确路线、附件、临床文档或其他指标的样本。索引使用本机用户权限保护，未另加应用层加密。勿将数据目录放入云盘、版本库或共享目录。

```sh
apple2agent health disable
```

该命令使现有连接失去权限并删除派生索引。已收到结果的客户端可能保留副本。默认容器和私有目录与普通 Drive 隔离，重叠的整个 Drive 授权根会停用。为防止撤权后普通文件读取或旧事件订阅接触健康资料，旧自选目录的路径会留在本地排除清单。如果确认原目录已不含私人资料且希望恢复原先的普通 Drive 权限，才在本机执行 `apple2agent health release-root --root "/原目录绝对路径"`。这不会清除原文件。

## 开发验证

运行 `npm run build` 和 `node --import tsx --test tests/health-*.test.ts`。自动化测试使用临时目录、Swift 测试样本和合成记录，覆盖授权隔离、索引修订、睡眠去重和 stdio 客户端。真实 iCloud 设备间同步和个人数据完整性需要单独验证。
