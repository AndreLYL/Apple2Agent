# Health Archive · 健康归档

**[Install 健康归档 on iPhone via TestFlight](https://testflight.apple.com/join/ek1mgXjP)** · [Connect Health MCP](../README.md#health-mcp) · [扫码安装与中文接入指南](../README.zh-CN.md#health-mcp)

Apple2Agent can index an existing `health-archive/daily-2` archive and earlier `daily-1` documents on a Mac. Run `apple2agent health --help` after building. This feature is off by default and independent of Mail, Calendar, the regular profiles and the standard remote connector. It works with the local CLI alone. Adding `--allow-mcp` explicitly permits a separate stdio client to receive the selected summaries and coverage. For [ChatGPT access](mobile-tunnel.md#health-archive-for-chatgpt), explicitly pair a dedicated private tunnel. ChatGPT receives requested health summaries in the cloud. Keep the private index on the Mac.

## v0.7 分析工具

新版保留原有五个工具。按指标授权后可以再开启五个只读分析工具。已建立的授权不会自动扩大。先用 `apple2agent health catalog` 查看本版本支持的指标，再决定允许 AI 读取哪些汇总。

```sh
apple2agent health catalog
apple2agent health enable --metrics heart_rate,resting_heart_rate,heart_rate_variability_sdnn,oxygen_saturation,sleep,steps --allow-mcp
apple2agent health sync
apple2agent health metrics
apple2agent health timeseries '{"metric":"heart_rate","interval":"hour","from":"2024-02-01","to":"2024-02-07"}'
apple2agent health statistics '{"metric":"heart_rate_variability_sdnn","from":"2024-01-01","to":"2024-12-31"}'
apple2agent health compare '{"metric":"resting_heart_rate","from":"2024-02-01","to":"2024-02-29","baseline_from":"2023-02-01","baseline_to":"2023-02-28"}'
apple2agent health correlation '{"metric_x":"sleep","metric_y":"resting_heart_rate","lag_days":0,"from":"2024-01-01","to":"2024-12-31"}'
```

- 只授权原来的指标时，用 `--analytics` 明确启用分析工具。只需命令行时省略 `--allow-mcp`。新授权会替换该目录的旧授权，使用自选归档时要带原来的 `--root`。修改后重新同步，并在客户端重新连接或刷新工具列表。
- `apple2agent health enable --metrics all --allow-mcp` 在执行时展开为当前目录中的全部 232 个指标。包含敏感的生殖健康、用药、临床记录计数、心理量表分数及部分小时汇总。只在明确接受这些数据会被相连客户端查询时使用。后续版本新增指标需要重新授权。普通服务器的 `--profile all` 仍不含健康能力。
- 232 个查询指标来自 222 个归档类型，另有七个活动圆环字段、心电图平均心率、心跳序列声明的搏动数及路线点数。并非每个指标都有数值。部分资料仅报告出现的记录条数。药物名称、临床和处方文本、出生日期、问卷原始回答、精确坐标、波形、设备标识、原始文件均不会返回。小时内若只有一个观测值，其汇总可等于该值。

| 工具 | 参数及范围 |
| --- | --- |
| `health_metrics` | 默认查最近 3660 天，含今天。可用 `metrics` 过滤最多 24 个 ID。默认只列归档中出现过的项目，`include_empty: true` 也列没有数据的已授权指标。先看 `observed_days`、`verified_observation_days` 和 `valid_days`。 |
| `health_timeseries` | 单指标。按日最多 366 天；按周、月最多 3660 天；按小时最多 31 天，仅列有记录的小时。小时带本地 UTC 偏移，支持夏令时重复小时。周从周一开始，首尾窗口按请求日期截断。合并日合计、圆环、主睡眠和训练总时长不拆成小时。 |
| `health_statistics` | 单指标，统计有效日值的均值、最小值、最大值、P05、P25、中位数、P75 和 P95。每天权重相同，线性插值。明确区分日值分布和样本极值。 |
| `health_compare` | 比较已经结束的两个时段的有效日均值。默认使用紧邻的前一段等长日期，也可指定两个更早的基线日期。覆盖不足一半或跨时区时不给差异。基线非正时不给相对百分比。 |
| `health_correlation` | 在请求区间内按日期配对，`lag_days` 可为 −31 至 31，正数表示 Y 晚于 X。只使用已结束日期。配对不足七天、少于可能配对的一半、混合时区或常量序列均不返回 Pearson 系数。该系数只描述样本的线性关联。 |

日期含首尾，最长跨度 3660 天。默认时间序列、描述统计和相关分析取最近 30 天，相关分析默认截止昨天。扫描未完成时返回 `scan_not_complete`，不会将尚未检查的日期视作没有记录。使用原版 `health_daily` 时只能请求已授权的原五项。新增指标通过以上接口查询。

### 如何解读数值

- `healthkit_daily_total` 只采用 HealthKit 给出的三项合并日合计。仅摘要日可以贡献这三项数据，其他指标须通过明细验证。看 `valid_summary_only_days` 了解实际采用了多少个仅摘要日。
- `sample_mean` 是可见子样本的算术平均值，保留归档单位。百分数已经由导出程序转换；分贝均值只描述记录的算术平均，不能作为等效声级。多个来源一起观测时会标记 `multiple_sources`，没有模拟系统设备排序或按持续时间加权。
- 按子样本起点和归档时区计算。含多个子样本时只使用子样本，缺少序列或单位不符时保留缺口。次日明细也通过核验后才会接纳跨午夜的数据。合并已有分布时只能精确恢复计数、均值、最值，无法精确还原的样本分位数为空。缺少相邻日期可能导致边界观测不全。
- `observed_sum` 为单一可识别来源的归档样本和，多来源或来源未知会留空。这类和不保证与 Apple 健康的去重合计相同。`record_count`、`category_count` 表示记录条数，分类码分布见 `categories`，不等同于发生次数、持续时长或诊断。主睡眠及训练复用下文的原有规则。
- 私有索引额外保存已授权的每日及小时汇总和标志。任何客户端均不能通过工具扩大授权、读取任意文件或获得精确路线。用户自行管理客户端已接收的结果。

## Upgrading

This source release reads files already on the Mac. The iPhone exporter is separate. Run `apple2agent health sync` after upgrading a preview index. The first pass checks all files again. A previously rejected date needs a valid full pair or embedded file to return to service.

Update and restart regular Drive clients and watchers, too. Even with Health disabled, this version blocks an entire Drive root that overlaps the default archive or its private Health directory. Choose a narrower Drive root for ordinary files. Custom exclusions belong to one `APPLE2AGENT_DATA_DIR`. Separate installations do not share these lists. Remove overlapping grants in each installation before granting any client access.

升级预览版后，请执行一次 `apple2agent health sync` 全量复核。普通 Drive 服务和监控也需要更新并重启。即使健康功能关闭，与默认归档或健康私有目录重叠的整个 Drive 授权根仍会停用。请改用范围更小的普通文件目录。自选目录的排除清单只在同一个 `APPLE2AGENT_DATA_DIR` 中生效。如果有多个数据目录，请分别移除重叠授权。

## 第一次使用

在 iPhone 上通过 [TestFlight 安装「健康归档」](https://testflight.apple.com/join/ek1mgXjP)，选择要读取的项目并开启 iCloud 自动导出。使用同一 Apple 账户的 Mac 在 Finder 里打开「iCloud 云盘 → 健康归档」，确认所需日期的摘要和明细已下载。iPhone 的读取权限和 Mac 的 AI 查询权限分开设置。

只使用健康功能时，可以跳过 Apple2Agent 的 `setup` 及其他模块配置。本文使用安装后的 `apple2agent`，在源码目录完成 `npm run build` 后也可以换成 `node dist/cli.js`。

先在 Mac 终端选定允许分析的指标。以下示例只启用步数和睡眠。

```sh
apple2agent health enable --metrics steps,sleep
apple2agent health sync
apple2agent health status
apple2agent health trends '{"metric":"steps"}'
apple2agent health sleep
```

- `enable` 授权在本机读取混合文件做完整性校验。索引只保留所选指标所需的数据。原有指标为 `steps`、`active_energy`、`walk_run_distance`、`sleep`、`workouts`。
- 默认自动定位专用 iCloud 云盘容器。在旧版用户自选路径中，给 `enable` 添加 `--root "/绝对路径/健康归档"`，路径应直接包含年份目录。授权会绑定到该目录的文件系统身份。检测到目录替换时停止查询，核实账号和文件后再重新授权。
- `sync` 按从新到旧的顺序检查所有已落地文件。第一次会扫描整个目录。后续复用摘要和明细均未变化的日期。CLI 的查询读取最近一次本地索引快照，查询前可主动运行 `sync`。
- 默认不主动下载占位文件。需要查询多年记录时，在 Finder 中为对应日期或目录选择下载，再运行 `sync`。Mac 离线时 iPhone 仍可继续归档，Mac 上的答案要等文件同步到本机并完成新一轮扫描。
- 当 `health status` 显示 `enabled: false` 时没有授权。更改指标、来源或 MCP 开关将清除旧索引，需要重新同步和连接。原文件始终只读。

## 给一个本地 AI 客户端授权

授权前，请先通过 CLI 查看要提供的摘要字段。客户端可以对获授权指标重复查询不同日期，可能把结果传给云端模型。请仅把此入口配置给你信任的客户端。以下示例明确开启原有五项指标并允许本地 MCP 访问。如果原来使用自选目录，需再次指定相同的 `--root`。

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

`health serve` 会在连接时启动独立扫描进程，并在服务运行期间每 15 分钟复查。原有工具按 1、7、35 个新校验日逐步提供结果，新增分析工具等待扫描结束。该命令不安装系统守护程序，也不会自动开通远程访问、网页或事件订阅。普通 `all`、`readonly`、`calendar`、`legacy` 连接均不含健康工具。

可以让 AI 先查覆盖率，再回答“上周比我过去四周走得多吗？”或“最近几晚睡了多久，有几晚记录不够？”。模型只接收派生结果和覆盖信息，不能传入文件路径、任意 SQL、原始标识或更改授权。

## 单独向 ChatGPT 提供健康汇总

**远程查询会把日期、所选健康指标的汇总和覆盖信息发给云端 ChatGPT。** 即使只返回汇总，客户端仍可以按不同日期多次查询。请将访问范围限制为自己的账户。只想本机使用时，保留 CLI 即可。

1. 在本机预览计划分享的指标，按需开启 `--allow-mcp`，然后完成同步。例如只分享步数和睡眠时，使用 `apple2agent health enable --metrics steps,sleep --allow-mcp` 和 `apple2agent health sync`。使用自选目录时请带上原有 `--root`。
2. 按 [OpenAI 官方指南](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) 和[健康专用连接说明](mobile-tunnel.md#health-archive-for-chatgpt)，为健康单独准备私有 Tunnel 和运行密钥。Tunnel 配置和密钥存放在独立的本机私有目录，避开云盘与代码仓库。将专用别名（例如 `apple2agent-health`）指向 `apple2agent health serve`。启动命令使用可执行文件绝对路径。健康授权、同步和服务使用同一个 Mac 用户和同一 Apple2Agent 数据目录。
3. 在目标 ChatGPT 账户中显式配对健康连接。已开启分析时，先用 `health_metrics` 核对指定区间的扫描状态与覆盖，再选一个有值的已结束日期，用 `health_timeseries` 查询该日。原有工具分别用 `health_status` 与 `health_daily`。将日期、单位和数值与 Mac 本机结果核对。仅看到连接在线或工具列表时，仍需这次实际查询。Mac 必须在线且处于唤醒状态。

例如，已授权步数时，可以在 ChatGPT 中这样验证。

> 请只通过健康归档连接调用 `health_status`，找到最近一个有步数且已经结束的日期。再对这一天调用 `health_daily`，只请求 `steps`。告诉我日期、步数、单位与校验状态。无法调用时请说明。

若只关闭远程访问，请断开 ChatGPT 中的健康连接，停止健康专用 Tunnel 进程并撤销对应运行密钥。若还需撤销本机授权，使用原授权目录运行 `apple2agent health disable`。客户端已经收到的结果可能仍有副本。

## 原有五个工具

| MCP | CLI 示例 | 计算范围 |
| --- | --- | --- |
| `health_status` | `health status` | 默认含今天的 35 天，最多 366 天。逐指标返回区间内有效天数、最近有值日和缺失日期 |
| `health_daily` | `health daily '{"day":"2024-02-29","metrics":["steps"]}'` | 指定一天，省略 metrics 时返回原五项中已授权的指标。今天仍可能更新 |
| `health_trends` | `health trends '{"metric":"steps","period_days":7,"baseline_days":28}'` | 仅三项活动合计。默认截止昨天，可传 end，两个相邻窗口各 1–366 天 |
| `health_sleep` | `health sleep '{"from":"2024-02-23","to":"2024-02-29"}'` | 按醒来日，默认含今天的 7 天，最多 93 天 |
| `health_workouts` | `health workouts` | 按训练开始日、运动类型分组，默认含今天的 7 天，最多 93 天 |

日期采用 YYYY-MM-DD，区间两端均包含。默认“今天”使用 Mac 当前时区。归档日和合计时区保留手机写入的口径。趋势窗口均至少一半日期有值、时区一致才计算差异。分母为零时不返回相对变化率。缺项保持空值，HealthKit 明确返回的零值保留。

睡眠会读取相邻日期的片段，合并睡着时间的并集，清醒和卧床单列。相隔不超过 90 分钟的片段归入同一次睡眠，间隔本身不计入睡着时长。最长且至少 120 分钟的一次作为主睡眠，其余睡眠单列。不同睡眠阶段冲突会隐藏阶段小计。同来源清醒区间从未分期的睡眠中扣除。清醒与明确分期冲突时保留异常。相邻日缺失、夜班和分段睡眠可能影响结果，应查看 flags。这是描述性分组规则，不适合诊断。训练以 durationSeconds 为准，重叠训练暂不合计。没有训练记录时不能推断没有运动。

每个来源先独立计算睡眠，绝不把多个设备的分钟数相加。只有一个来源能给出主睡眠时使用该来源。多个来源必须使用相同时区，主睡眠窗口交集至少覆盖较长窗口的 80%，实际睡着时间的交集也要覆盖较短睡着时间的 80%。分期覆盖至少 80% 的睡着时间，且分期和清醒合计覆盖至少 80% 的主窗口时，可优先使用该分期记录。同等级候选还需要在睡着区间上完全一致，否则返回空值。返回的 `source_count`、`source_selection` 和 `flags` 不含来源标识。遇到 `possible_earlier_sleep` 应说明可能少算，遇到 `source_timing_disagreement` 应说明不同来源计时有分歧。

## 如何判断历史是否齐全

先看 `index.state` 和 `scan_finished`，再看全库的 `index.days`。回答活动趋势时，同时说明有效天数和其中仅依据摘要的天数。

| 统计 | 含义 |
| --- | --- |
| `verified_days` | 区间内通过文件配对校验或旧版内嵌校验的天数 |
| `summary_only_days` | 区间内只有合格摘要、尚无可校验明细的天数 |
| `metrics.*.valid_days` | 指定指标实际有值的天数，含可用的单独活动摘要 |
| `metrics.*.summary_only_days` | 该指标有效天数里仅靠摘要的天数。睡眠和训练始终为 0 |

新版 `daily-2` 的明细尚未到达或仅有占位时，`summary_only` 只接受符合归档结构、单位、时区和 HealthKit 合并统计方法的步数、活动能量与步行跑步距离。每个趋势窗口都返回实际采用的 `summary_only_days`。例如 7 天中有 4 天完整配对，2 天仅有合格的步数摘要，1 天文件冲突，就按 6 天计算步数均值，注明其中 2 天未核验明细。睡眠和训练只能用有明细的日期。

- `checking` 正在检查文件变化或检查中断，此时不展示旧结果。`importing` 仅可用本轮已确认的部分数据。长时间没有进展可重新执行 `sync`。`failed` 和 `unavailable` 不提供旧健康值。
- `scanned` 表示扫描结束。请另看各日期状态。`verified` 表示当前索引中该日通过对应格式的校验。结果的 `integrity` 区分 `paired_sha256`（双文件）和 `embedded_counts`（旧版内嵌明细）天数。`pending` 表示缺文件或迁移中，`not_downloaded` 仍是占位，`changed` 表示读取时发生变化，`invalid` 表示格式、容量或完整性校验失败，`unavailable` 表示本机暂时无法读取，`conflict` 表示授权记录跨日重复。异常日不参与当前计算。让云盘完成同步后再次扫描，持续异常时检查 App 导出情况。
- 同一天只有摘要发生变化也会重新导入。合法的零条摘要配空明细会清除旧投影。明细到达后重新走完整校验。摘要提供时间范围时，配对会核对每类记录的最早起点和最晚终点。已判定无效的日期须重新通过完整校验才能解除隔离，单独更新摘要不解除隔离。跨日重复证据保留到对应文件通过重新校验。
- App 的“累计写入”和“系统已确认”分别表示本机回读与设备端上传状态。Mac 需要另行检查文件配对。`history_complete` 始终为 null。归档看不到的日期可能没有样本、未同步、权限不足或尚未完成导出。文件校验只能检查一致性，不能证明来源真实性或 HealthKit 已读完。
- 建议选取普通日、多设备活动日、跨午夜睡眠日，对照 iPhone 健康中的同一天和相同时区核查步数、活动能量、距离、睡眠区间和训练时长。222 个归档类型对应 232 个查询指标。可用范围以本次授权、有效天数和计算口径为准。

## 文件与隐私边界

默认目录为 `~/Library/Mobile Documents/iCloud~com~andrelyl~HealthArchive/Documents`。新版每个日期对应 `YYYY/MM/YYYY-MM-DD.json` 与同目录的 `YYYY-MM-DD.samples.jsonl`。接受 `health-archive/daily-2`，核对日期、文件名、字节数、明细 SHA-256、逐类型条数、重复记录以及读取前后的修订。摘要限 2 MiB，单行限 32 MiB，每日限 25 万条。旧版 `health-archive/daily-1` 把明细内嵌在同一 JSON 的 `samples` 数组中，整份文件限 32 MiB。可核对归档日、记录数、类型、重复标识和读取期间的版本，但旧格式不含可独立核验的明细 SHA-256。遇到旧摘要与单独的明细并存时，等待迁移完成。活动合计仅读取经过单位、时区与方法检查的 `dailyTotal`。不能通过累加原始设备样本补齐合计。

本机私有目录下的 `health/` 保存授权、目录保护清单和 SQLite 索引。索引包括活动合计、必要睡眠与训练时间段、来源及样本标识摘要、文件状态和获准的每日与小时统计。校验时会在内存中读取混合明细，包括未选项；不在索引中保存原始文件、精确路线、附件、临床文档或其他指标的样本。索引使用本机用户权限保护，未另加应用层加密。勿将数据目录放入云盘、版本库或共享目录。

```sh
apple2agent health disable
```

该命令使现有连接失去权限并删除派生索引。已收到结果的客户端可能保留副本。默认容器和私有目录与普通 Drive 隔离，重叠的整个 Drive 授权根会停用。为防止撤权后普通文件读取或旧事件订阅接触健康资料，旧自选目录的路径会留在本地排除清单。如果确认原目录已不含私人资料且希望恢复原先的普通 Drive 权限，才在本机执行 `apple2agent health release-root --root "/原目录绝对路径"`。这不会清除原文件。

## 开发验证

运行 `npm run build` 和 `node --import tsx --test tests/health-*.test.ts`。自动化测试使用临时目录、Swift 测试样本和合成记录，覆盖授权隔离、索引修订、睡眠去重和 stdio 客户端。真实 iCloud 设备间同步和个人数据完整性需要单独验证。
