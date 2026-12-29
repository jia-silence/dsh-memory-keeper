# dsh-memory-keeper

[English](README.en.md) · 当前版本 2.2.2

## 功能简介

面向 DSH 的**白天暂存库 + 每日记忆整理联动插件**。官方 `dsh-soul-md`（当前适配 `0.18.x`）保持原样，不改源码、不改它的目录；keeper 自己保存白天粗稿，夜间做确定性维护，再让整理会话把值得留下的内容写入官方长期记忆。

- **白天暂存 `memory_daily_append`**：各会话白天把偏好、决定、进展、琐事等粗稿追加到 keeper 自有库（默认 `<workspace>\03-工具\记忆维护\daily\YYYY-MM-DD.md`）。原文只追加不改写，每条带稳定编号 `kd-…` 和注释标记；旁边的 `daily-ledger\YYYY-MM-DD.json` 记录指纹与状态 `pending → confirmed → archived`。同一天的粗稿由配置的时区和定时唯一决定如何换日。
- **读取 `memory_daily_read`**：按日期读取暂存原文（可选编号、条数/长度上限），也可以直接读原文文件。整理会话和日常查询都用它看粗稿，不把暂存当长期记忆。
- **当日上下文注入**：插件通过 DSH `systemPrompt` 动态注入当天未完的暂存摘要（受 `dailyInjectMaxChars` 限制，设 0 可关）。注入只读当天热稿；已收口的旧日待整理原文只在夜间整理任务里出现，不常驻上下文。
- **整理联动**：定时唤醒前只读检查官方 `dsh-soul-md` 是否存在、启用、版本是否为 `0.18.x`、记忆路径是否能从 profile 配置解析。不满足就明确失败并停手：不跑脚本、不唤醒模型、不推进水位线。
- **确定性四步**：按 profile 配置的本地时间（例如每日 23:30 America/Toronto）调用工作区备份、重建索引、每日自检、近 24 小时扫描脚本；失败按 `retryDelayMinutes × 已尝试次数` 退避，最多 `maxAttempts` 次。卸载/重载打断不记失败、不推进水位线。
- **唤醒条件与整理**：扫描窗口有新文本，或 keeper 自有库有已收口（日期早于当前热稿日）且仍有 `pending` 条目的暂存日，才唤醒专用会话「记忆整理」。两者都没有只记 `no-new-material`，不花生成额度。整理任务附扫描结果、长期记忆快照、待整理暂存日/编号/批次号，要求只用官方 `memory_*` 或记忆文件写长期记忆，逐条对照编号合并，不重复记两遍，不改暂存原文或账本。
- **显式确认门控**：投递后记 `pendingReceipt`（批次号、发起会话、待归档文件指纹）。整理会话全部完工后必须调用 `memory_keeper { action: "confirm-curation", batchId, slot, summary }`；只有发起本批的同一会话能确认。确认只给账本条目和 pending 盖章，**必须等该会话空闲后**插件才校验原文指纹、把整份原文逐字节移入 `daily\archive\`，再拍整理后快照，写完成回执并清 pending。模型停了却没确认、原文投递后被改、指纹不符：都不归档、不写完成回执，保留待下一拍重试。归档是移动原件而非删除，未确认的条目不归档。
- **手动更新与手动更新记录（v2.2）**：插件详情页里有「手动更新」按钮，调用 `POST /api/manual-run` 走与 `memory_keeper run` 相同的真实整理入口（会唤醒模型并可能写入长期记忆，按钮旁已写明；接口不返回也不接收密钥）。每次手动整理确认并归档后，插件在 `state.json` 的 `manualUpdates` 里追加一条**手动更新记录**：批次号、拍、完成时间、摘要，以及本批实际整理的暂存条目（编号、指纹、来源文件）。之后读取待整理暂存时会先扣除这些已记录的条目（即使它们因为当天热稿还没收口、在账本里仍是 `pending`）。到 23:30 自动整理时先读取手动更新记录：**有记录就只整理剩下没被记录过的临时记忆，没有记录就按日常方式整理全部待整理暂存**。手动记录不会提前关闭当天热稿；23:30 手动触发闭档文件仍会正常归档并写入手动记录，收口后的手动确认批次由定时扫描守卫收尾归档，未确认不改原文、不归档。
- **回执与体检**：`curation-receipt` 回执含整理前后差异（新增/修改/删除、总字节、core 行数）、体检警告、本批暂存从哪移到哪及其指纹、整理会话的确认摘要；JSON/Markdown/latest 写在 `reports/`，默认留最近 30 份。core 超 64 KB、单 topic 超 32 KB、core 二级标题重复只给警告，不自动改记忆。旧的 v1 回执仍可读。
- **插件详情页状态、设置与手动更新（v2.1 起，v2.2 扩展）**：在 DSH 插件详情页里显示运行状态（下一拍、水位线、待执行/重试、专用会话、最近正式运行与每步结果、最近自检/投递测试、待确认批次、最近回执、记忆快照、白天暂存与注入开关、手动更新记录摘要）、环境自检清单（官方联动、工作区、四支脚本、备份清单、状态文件、core 是否存在，缺项直接给出路径与修复提示），允许修改 5 个常用设置：`timezone`、`hour`/`minute`、`scanHours`、`dailyInjectMaxChars`，并提供「手动更新」按钮。保存走 DSH `configEditor` 并重启插件，页面随后自动刷新；除「手动更新」按钮会真实触发一次整理外，读状态和改设置都不会唤醒模型或触碰记忆，也不回传任何密钥。其余高级项仍在 profile 配置里改。若面板提示“设置接口的会话已失效”，请完全退出并重新打开 DSH 桌面端（桌面版的页面注入只在应用启动时采集一次；2.2.1+ 的令牌在同一进程内跨插件重载复用，之后热更新不必再重启）。

## 工具

- `memory_keeper`：`status`（官方联动状态、版本、下一拍、水位线、最近运行、当前快照、自有暂存库摘要、手动更新记录摘要、注入开关、最近错误）、`audit`（只读体检）、`receipt`（最近完成回执）、`test`（只跑确定性四步并出自检回执，不唤醒、不动水位线、不归档）、`test-delivery`（只测通道，不碰记忆）、`run`（手动真实整理，会唤醒模型、可能改长期记忆；先扣除手动更新记录已覆盖的条目，只整理剩下未记录的暂存；可带 `slot: "YYYY-MM-DD HH:mm"` 指定拍，并把当天尚未归档的热稿一并纳入）、`confirm-curation`（**只供整理会话**显式确认本批；手动批次确认归档后会写入手动更新记录）。
- `memory_daily_append`：追加一条白天原始暂存，参数 `content`、可选 `section`、`topic`、`sessionId`。返回编号、日期、文件路径、字节数；空正文、伪装标记或超 `dailyMaxBytes`（默认 1 MiB）拒绝写入。
- `memory_daily_read`：按 `date`（YYYY-MM-DD，默认当前热稿日）读原文；可选 `entryId` 只读某条、`maxChars`/`maxEntries` 限长。坏日期返回错误，不越目录读取。

## 配置

在 profile 的 `cordis.patch.yml` 的 `memory-keeper` 条目下配置。按需设置 `workspace`、`timezone`、`hour`、`minute`、`sessionTitle` 等；未设置的项走默认值。常用的时区/时间/扫描窗口/注入上限也可以直接在插件详情页里改（等价于写同一份配置，保存后插件重启）。

- 通用：`workspace`（取配置值，其次环境变量 `DSH_WORKSPACE`，都没有时退回作者的 `D:\DSH_DATA`，其他目录请显式配置）、`timezone`（默认 `America/Toronto`）、`hour`/`minute`（代码缺省 03:00，可按需设 23:30 等）、`scanHours`（24）、`maxAttempts`（3）、`retryDelayMinutes`（15）、`sessionTitle`（记忆整理）、`maxReports`（30）、`coreWarnBytes`、`topicWarnBytes`、`nodePath`、`powershellPath`。
- 路径默认：`stateDir=<workspace>\03-工具\记忆维护`；`dailyDir=<stateDir>\daily`；`dailyArchiveDir=<dailyDir>\archive`；`dailyLedgerDir=<stateDir>\daily-ledger`；`reportsDir=<stateDir>\reports`；`corePath=%USERPROFILE%\.dsh\soul-md\memory\global\core.md`，`topicsDir` 是 core 同级的 `topics`。可用 `dailyDir`、`dailyArchiveDir`、`dailyLedgerDir`、`dailyMaxBytes`（1048576）、`dailyInjectMaxChars`（3200，0 关闭）、`dailyInjectOrder`（0.51）、`corePath`、`topicsDir`、`reportsDir`、`scripts.backup/index/dailyCheck/scan`、`scanOut`、`indexOut`、`selectedPath`、`backupDir`、`manifestFile` 覆盖。
- **官方插件要求**：profile 里启用 `dsh-soul-md` `0.18.x`，且 `configEditor` 能读到包信息与 `memory.dir`（或可从 `DSH_HOME` 推导）。不满足时 `status` 会报 `官方联动：…` 的原因。
- **工作区脚本要求（重要）**：确定性的四步由使用方工作区已有的脚本完成，**不随本仓库分发**。默认路径是 `迁移\sync-core.ps1`、`03-工具\工具输出\rebuild_index.js`、`03-工具\工具输出\daily-check.js`、`03-工具\工具输出\scan24h.js`，分别可用 `scripts.backup`、`scripts.index`、`scripts.dailyCheck`、`scripts.scan` 改成自己的脚本路径（相对 `workspace` 或绝对路径）。这些脚本需符合本 README 与源码里的输出约定；文件缺失或格式不符时运行会报错并保留水位线，不会偷偷当作成功。备份步骤还会核对 `manifestFile`：`MANIFEST.json` 必须存在且可解析、`files > 0`、`syncedAt` 不早于本次启动（允许 5 秒误差）且 `failedItems` 为空，否则即使脚本退出码为 0 也判备份失败。它面向已经在 DSH 工作区里准备好记忆维护脚本的用户，不是安装即用的通用记忆模块。
- **迁移与 Windows 兼容提示**：归档或移动工作区后，记得同步更新 `scripts.*` 和 `manifestFile`；自检里的 `daily-check.js` 也应读同一个备份目录。若用 Windows PowerShell 5.1 跑 `.ps1`，含中文的脚本要保存为 **UTF-8 with BOM**；写入 JSON 的字符串先显式转 `[string]`（如 `dshAppVersion`），否则 PowerShell 的扩展属性会被一起序列化，清单会异常膨胀。

## 安装与卸载

**安装**

1. DSH 桌面端（`dsh` 引擎 `^0.4.0-rc.1`）与 Node.js 20.18+；插件无第三方 npm 依赖，并依赖官方 `dsh-soul-md@0.18.x`。还需按上面的「工作区脚本要求」准备四支脚本。
2. 从插件市场安装 `dsh-memory-keeper`（已收录时），或克隆后本地安装：`git clone https://github.com/jia-silence/dsh-memory-keeper.git`；手工方式是在 profile 的 `package.json` `dependencies` 写 `"dsh-memory-keeper": "file:D:/你的路径/dsh-memory-keeper"`（开发时可用 `link:`），并把 `dsh-memory-keeper` 加入 `dsh.profile.bundles`、在 `cordis.patch.yml` 里启用 `memory-keeper` 条目。
3. 重载/重启 DSH 后确认工具列表出现 `memory_keeper`、`memory_daily_append`、`memory_daily_read`。先看 `memory_keeper status`（只读）确认版本、官方联动、自有库与注入；`test` 会真实刷新备份/索引/自检/扫描文件但不碰记忆。
4. 首次启动若状态里没有 `lastHandledSlot`，只记当前水位线，不补跑安装前已过的拍。升级自 v1 时保留原有 `state.json`：`lastHandledSlot`、`sessionId`、历史 `lastReceipt` 继续有效；v1 的旧日暂存文件不会被自动归档。

**卸载**

1. 在 DSH 插件管理里停用并移除 `dsh-memory-keeper`（或从 profile 依赖/bundle 去掉），重启 DSH。
2. 可选：删除本插件目录。
3. 卸载不会动官方长期记忆（`core.md`、`topics/`）。keeper 自己的 `<workspace>\03-工具\记忆维护\daily\`、`daily-ledger\`、`state.json`、`runs.jsonl`、`reports\` 也不会被自动删除，确认不再需要后自行处理；`archive\` 是已整理粗稿的留档，不是遗忘。

## 让其他 AI 帮你安装和卸载

可以把下面这段直接发给别人的 AI 助手（它需要能读写本机文件与终端，并且能看到本 README；中文或英文环境均可）：

```text
请帮我安装 dsh-memory-keeper（https://github.com/jia-silence/dsh-memory-keeper）到本机的 DeepSeek Harness。先只读检查、把缺的前置条件列给我看，再动手；不确定的路径问我，不要猜，也不要碰我的长期记忆内容。

前置条件：
1. DSH 桌面端，dsh 引擎 ^0.4.0-rc.1；Node.js >= 20.18。
2. 已安装并启用官方 dsh-soul-md 0.18.x（不要改它的源码或记忆目录）。
3. 我的工作区里已有四支记忆维护脚本：备份、重建索引、每日自检、扫描近 24 小时会话（默认路径见 README「工作区脚本要求」；我自己的脚本路径可以覆盖 scripts.backup/index/dailyCheck/scan 和 manifestFile）。如果我没有这些脚本，先告诉我缺什么，不要伪造脚本或假装能跑。
4. 确认我的 profile 目录（通常是 %USERPROFILE%\.dsh\profiles\desktop）和插件安装方式；若插件市场里已有就直接用插件管理安装，否则克隆仓库后按 README 把它登记进 profile 的 dependencies / dsh.profile.bundles，并在 cordis.patch.yml 的 memory-keeper 条目里配置 workspace、scripts.*、manifestFile 等，保留已有配置。

安装后验证：
- 重载/重启 DSH，确认 memory_keeper、memory_daily_append、memory_daily_read 三个工具出现；
- 先用只读的 memory_keeper status / audit 看版本、官方联动、脚本和备份清单是否正常，把结果告诉我；不要自动运行会真实整理或改长期记忆的 run / 手动更新。
- 在 DSH 插件管理打开“记忆整理”详情页，确认状态、环境自检、常用设置和“手动更新”按钮能正常显示（桌面端若提示 Failed to fetch，检查是否已更新到 v2.2+）。

卸载时：
- 在 DSH 插件管理停用并移除 dsh-memory-keeper（手工安装则从 profile 的依赖、bundles、cordis.patch.yml 条目去掉），重启后确认三个工具不再出现；
- 不要删除官方长期记忆（core.md、topics/）；keeper 的 daily/、daily-ledger/、state.json、reports/ 等按 README 说明先保留并告诉我位置，是否删除由我决定；
- 去掉 git clone 的插件目录前先跟我确认。
```

## 测试

```powershell
npm test   # node --test test/core.test.mjs test/daily.test.mjs test/official.test.mjs test/daily-runreal.test.mjs test/settings.test.mjs test/manual.test.mjs
```

- `core.test.mjs`：调度/补跑/回退、四步解析、快照体检、提示词、回执、v1 状态兼容。
- `daily.test.mjs`：自有库只追加、编号/指纹/账本、旧格式导入、注入截断、确认门控、归档校验、边界。
- `official.test.mjs`：官方插件发现、版本/路径校验、停手原因。
- `daily-runreal.test.mjs`：隔离沙箱端到端；假官方包 + 假会话控制器走真实 `runReal`/`confirmCuration`/`finalizePendingReceipt`/`apply`，验证投递带批次号、未确认不归档、他人不能确认、原文字节不变、归档与回执、幂等、注入动态读、零材料不唤醒、联动失败零副作用。
- `settings.test.mjs`：设置页参数校验（时区/范围/白名单）、状态接口 token 校验、只读状态输出不含其他配置字段，以及用 mock `configEditor` 验证保存只合并白名单字段、无改动不写入。
- `manual.test.mjs`：模拟真实环境的端到端沙箱，覆盖白天手动更新纳入热稿、手动更新记录过滤、次日 23:30 自动整理只投递剩余未记录条目、热稿不提前归档、手动/自动收口与回执、GUI 状态接口的手动更新记录摘要。

## 版本说明

- **2.2.0**：插件详情页新增「手动更新」按钮与真实运行接口 `POST /api/manual-run`；新增手动更新记录（`manualUpdates`），23:30 自动整理先读取记录、只整理尚未记录的暂存条目，热稿不提前归档；回执增加触发方式与手动记录摘要；修复桌面端同源 API 请求；新增 `manual.test.mjs`，设置测试增至 20 项。
- **2.1.0**：插件详情页新增状态、环境自检与 5 项常用设置面板（`client.js` + `settings.js`，`plugins.bundle.config` 插槽）；保存走 `configEditor` 且白名单校验；新增 `settings.test.mjs`。
- **2.0.5**：备份后校验 `MANIFEST.json` 存在、非空、可解析且为本次刷新，识别脚本吞错/旧清单残留；README 补充工作区迁移与 Windows PowerShell 5.1 编码/JSON 提示。
- **2.0.4**：手动整理 `run` 支持可选 `slot`，可把当天未归档热稿纳入本批，手动失败后的自动重试沿用同一范围；专用会话忙判定只以真实运行状态为准，不再被收件箱里的策略变更通知误伤；重试记录保留 `trigger`；README 补齐版本、兼容引擎与工作区脚本依赖。
- **2.0.0**：并入 `dsh-soul-md-staging` 的白天暂存能力为 keeper 自有库；官方 `dsh-soul-md` 可保持原样；新增注入、显式确认门控、自有 archive/ledger；删除旧 `daily-staging.js`。旧的 1.1.0-daily.1 原型依赖改过的 `dsh-soul-md` 分支，已退役。

MIT License。
