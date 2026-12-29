# dsh-memory-keeper

[English](README.en.md) · 当前版本 2.2.2 · [更新记录](CHANGELOG.md)

## 一、插件功能

`dsh-memory-keeper` 是面向 DeepSeek Harness（DSH）的**白天暂存库 + 每日记忆整理联动插件**。它不改官方 `dsh-soul-md`（当前适配 `0.18.x`）的源码和记忆目录：keeper 自己保存白天粗稿，夜间做确定性的备份、索引、自检和扫描，再让专用整理会话把值得留下的内容写入官方长期记忆。

- **白天暂存**：各会话用 `memory_daily_append` 把偏好、决定、进展、琐事追加到 keeper 自有库（默认在 `<workspace>/03-工具/记忆维护/daily/YYYY-MM-DD.md`）。原文只追加不改写，每条带稳定编号；旁边的 `daily-ledger/` 记录指纹和 `pending → confirmed → archived` 状态。
- **读取暂存**：`memory_daily_read` 按日期读取原文，可选按条目编号、条数、长度过滤；不会把暂存直接当长期记忆。
- **当日上下文注入**：通过 DSH `systemPrompt` 动态注入当天未收口的暂存摘要，上限由 `dailyInjectMaxChars` 控制（设为 0 可关闭）。旧日待整理内容只在夜间任务中出现，不常驻上下文。
- **官方联动预检**：定时整理前只读检查官方 `dsh-soul-md` 是否存在、启用、版本是否匹配、记忆路径是否可解析；不满足就停手，不跑脚本、不唤醒模型、不推进水位线。
- **夜间确定性四步**：按 profile 配置的本地时间依次运行工作区里的备份、重建索引、每日自检、近 24 小时扫描脚本；失败按退避策略重试，最多 `maxAttempts` 次。重载或卸载打断不记失败、不推进水位线。
- **唤醒与确认门控**：只有扫描到新文本，或 keeper 自有库存在已收口且仍有 `pending` 条目的日期，才唤醒专用整理会话；没有材料就不唤醒、不花生成额度。整理会话必须显式调用 `memory_keeper { action: "confirm-curation", batchId, slot, summary }`，且只有发起本批的同一会话能确认；确认后还要等会话空闲，插件才校验原文指纹、把原文移入 `daily/archive/`、拍记忆快照、写完成回执。未确认、原文被改或指纹不符都不会归档。
- **手动更新与手动更新记录**：插件详情页有「手动更新」按钮，走与 `memory_keeper run` 相同的真实整理入口（会唤醒模型并可能写入长期记忆）。每次手动整理确认归档后，会在状态里追加一条手动更新记录，包含批次号、拍、完成时间、摘要和实际整理的暂存条目。之后到 23:30 自动整理会先读取这些记录：**有记录就只整理剩下没被记录的暂存，没有记录就按日常方式整理全部待整理暂存**；手动记录不会提前关闭当天热稿。
- **回执与体检**：`curation-receipt` 记录整理前后差异（新增/修改/删除、字节数、core 行数）、体检警告、暂存归档来源与指纹、确认摘要；JSON/Markdown/latest 写入 `reports/`，默认保留最近 30 份。core 超 64 KB、单 topic 超 32 KB、core 二级标题重复只警告，不自动改记忆。
- **插件详情页**：显示运行状态、下一拍、水位线、待确认批次、最近回执、记忆快照、暂存与注入开关、手动更新记录；提供环境自检清单（官方联动、工作区、四支脚本、备份清单、状态文件、core），并允许修改 5 个常用设置：`timezone`、`hour`/`minute`、`scanHours`、`dailyInjectMaxChars`。读状态和改设置不会唤醒模型或触碰记忆。

## 二、如何安装

### 前置条件

1. DSH 桌面端，`dsh` 引擎 `^0.4.0-rc.1`；Node.js `>= 20.18`。
2. 已安装并启用官方 `dsh-soul-md` `0.18.x`，且不要修改它的源码或官方长期记忆目录（`core.md`、`topics/`）。
3. **工作区里已经准备好四支记忆维护脚本**：备份、重建索引、每日自检、近 24 小时扫描。它们**不随本插件分发**，默认路径是 `迁移/sync-core.ps1`、`03-工具/工具输出/rebuild_index.js`、`03-工具/工具输出/daily-check.js`、`03-工具/工具输出/scan24h.js`，可用配置项 `scripts.backup`、`scripts.index`、`scripts.dailyCheck`、`scripts.scan` 指向你自己的脚本（相对 `workspace` 或绝对路径）。脚本需遵循源码中的输出约定；缺失或输出格式不符时运行会报错并保留水位线，不会假装成功。
4. 备份脚本还必须写出一份符合校验的 `manifestFile`（默认 `MANIFEST.json`）：存在、可解析、`files > 0`、`syncedAt` 不早于本次启动（允许 5 秒误差）、`failedItems` 为空；否则即使退出码为 0 也判备份失败。若你的备份脚本输出到别处，请同时配置 `manifestFile` 和自检脚本里的备份目录。
5. 本插件没有第三方 npm 依赖，但**不是装完即用的通用记忆模块**：没有上述工作区脚本时，请先补齐或改造脚本。

### 下载与安装

1. 获取代码，任选一种：
   - 从 [GitHub Releases](https://github.com/jia-silence/dsh-memory-keeper/releases) 下载当前版本 `v2.2.2` 的源码压缩包（zip / tar.gz）并解压到本地目录，例如 `D:/（xxxx）/dsh-memory-keeper`；
   - 或执行 `git clone https://github.com/jia-silence/dsh-memory-keeper.git`（需要 Git）。
2. 在 DSH 插件管理里安装并启用这个本地目录（推荐）。
3. 手工安装（插件管理不可用时）：在 profile 目录（Windows 通常是 `%USERPROFILE%\.dsh\profiles\desktop`，即 `（xxxx）` 对应的你的 profile）：
   - 在 `package.json` 的 `dependencies` 加入 `"dsh-memory-keeper": "file:D:/（xxxx）/dsh-memory-keeper"`；
   - 把 `dsh-memory-keeper` 加入 `dsh.profile.bundles`；
   - 在 `cordis.patch.yml` 的 `memory-keeper` 条目下配置你的 `workspace`、`scripts.*`、`manifestFile` 等，保留已有条目；
   - 在 profile 目录重新解析依赖（例如按平时方式运行 `pnpm install` / `npm install`）。
4. 完全退出并重新打开 DSH。启动后确认工具列表出现 `memory_keeper`、`memory_daily_append`、`memory_daily_read`。
5. 先做只读检查：`memory_keeper status` 看版本、官方联动、工作区和脚本；`memory_keeper audit` 做只读体检。`memory_keeper test` 会真实刷新备份/索引/自检/扫描文件并写测试回执，但不唤醒模型、不推进水位线、不归档，仍建议先确认配置再运行。
6. 首次启用且状态里没有 `lastHandledSlot` 时，插件只记录当前水位线，不补跑安装前已经过去的拍。升级自 v1 会保留原有 `state.json`（`lastHandledSlot`、`sessionId`、历史回执）；旧 v1 暂存文件不会自动归档。

### 安装后的配置和操作

在 profile 的 `cordis.patch.yml` 里 `memory-keeper` 条目下配置；本文中 `（xxxx）` 表示需要替换成你自己的路径、时区或账号信息。常用的 5 项也可以直接在插件详情页改（保存通过 DSH `configEditor`，插件自动重启，页面随后刷新）。

```yaml
memory-keeper:
  workspace: D:/（xxxx）            # 必填：你的 DSH 工作区
  timezone: （xxxx）                # 你的 IANA 时区，例如按所在地填写；不填走源码默认值
  hour: 23
  minute: 30
  scanHours: 24
  scripts:
    backup: 迁移/sync-core.ps1       # 可改成你的脚本路径（相对 workspace 或绝对路径）
    index: 03-工具/工具输出/rebuild_index.js
    dailyCheck: 03-工具/工具输出/daily-check.js
    scan: 03-工具/工具输出/scan24h.js
  manifestFile: 05-归档/迁移/备份/.dsh/MANIFEST.json
```

常用项：`workspace`（取配置值，其次环境变量 `DSH_WORKSPACE`，都没有时有内置默认值，**其他人的目录请显式配置**）、`timezone`、`hour`/`minute`（缺省 03:00）、`scanHours`（24）、`dailyInjectMaxChars`（3200，0 关闭）、`dailyInjectOrder`（0.51）、`maxAttempts`（3）、`retryDelayMinutes`（15）、`sessionTitle`（记忆整理）、`maxReports`（30）、`coreWarnBytes`、`topicWarnBytes`、`nodePath`、`powershellPath`。路径默认值：`stateDir=<workspace>/03-工具/记忆维护`，其下依次为 `daily/`、`daily/archive/`、`daily-ledger/`、`reports/`；`corePath` 默认在用户目录的 `.dsh/soul-md/memory/global/core.md`，`topicsDir` 同级 `topics`。这些及 `dailyDir`、`dailyArchiveDir`、`dailyLedgerDir`、`dailyMaxBytes`（1048576）、`scripts.*`、`scanOut`、`indexOut`、`selectedPath`、`backupDir`、`manifestFile` 都可在配置里覆盖。

工具速查：

- `memory_keeper`：`status` 只读状态；`audit` 只读体检；`receipt` 最近完成回执；`test` 只跑确定性四步；`test-delivery` 测会话通道；`run` 手动真实整理（可带 `slot: "YYYY-MM-DD HH:mm"`，会唤醒模型、可能写长期记忆，并先扣除手动更新记录覆盖的条目）；`confirm-curation` 仅整理会话确认本批用。
- `memory_daily_append`：追加白天暂存，参数 `content`、可选 `section`、`topic`、`sessionId`；空正文、伪造标记或超过 `dailyMaxBytes` 会被拒绝。
- `memory_daily_read`：按 `date` 读取，可选 `entryId`、`maxChars`、`maxEntries`。

### 让其他 AI 帮你安装和卸载

把下面这段发给能读写本机文件和终端的 AI 助手（它应能读取本仓库的 README 和 Releases）：

```text
请帮我把 dsh-memory-keeper（https://github.com/jia-silence/dsh-memory-keeper）安装到本机的 DeepSeek Harness。先只读检查，把缺的前置条件列给我看，再动手；不确定的路径问我，不要猜，也不要碰我的长期记忆内容。

我的环境信息（请向我确认或替换成实际值）：
- DSH profile 目录：%USERPROFILE%\.dsh\profiles\desktop（或（xxxx））
- 我的工作区：D:/（xxxx）
- 我的四支记忆维护脚本路径：备份（xxxx）、重建索引（xxxx）、每日自检（xxxx）、扫描（xxxx）
- 我的时区：（xxxx）

前置条件：
1. DSH 桌面端，dsh 引擎 ^0.4.0-rc.1；Node.js >= 20.18。
2. 已安装并启用官方 dsh-soul-md 0.18.x（不要修改它的源码或记忆目录）。
3. 我的工作区里已有四支记忆维护脚本；如果我没有，先告诉我缺什么，不要伪造脚本，也不要假装能运行。
4. 备份脚本写出的 MANIFEST.json 必须满足 README 中“前置条件”的校验要求。

安装步骤：
- 优先从 GitHub Releases 下载当前版本源码包，或 git clone 仓库到本地目录，不要覆盖我已有的记忆数据。
- 优先用 DSH 插件管理把该本地目录作为 bundle 安装并启用；若手工安装，则在 profile 的 package.json dependencies 加入 file: 路径、把 dsh-memory-keeper 加入 dsh.profile.bundles，并在 cordis.patch.yml 的 memory-keeper 条目中配置 workspace、timezone、scripts.*、manifestFile 等，保留已有配置，然后重新解析依赖。
- 完全退出并重新打开 DSH（不要只刷新页面）。

安装后验证：
- 确认 memory_keeper、memory_daily_append、memory_daily_read 三个工具出现。
- 只运行只读的 memory_keeper status / audit 并把结果告诉我；不要自动运行 run 或点击“手动更新”，除非我明确要求。
- 打开 DSH 插件管理里“记忆整理”的详情页，确认状态、环境自检、常用设置和“手动更新”按钮正常显示。

卸载时：
- 在 DSH 插件管理停用并移除 dsh-memory-keeper（手工安装则从 dependencies、dsh.profile.bundles、cordis.patch.yml 条目去掉），完全重启后确认三个工具不再出现。
- 不要删除官方长期记忆（core.md、topics/）。keeper 的 daily/、daily/archive/、daily-ledger/、state.json、runs.jsonl、reports/ 等我决定去留；先告诉我位置。
- 删除克隆目录或任何备份前先问我。
```

### 完全卸载

1. 在 DSH 插件管理里停用并移除 `dsh-memory-keeper`；手工安装时，从 profile 的 `package.json` `dependencies`、`dsh.profile.bundles` 以及 `cordis.patch.yml` 的 `memory-keeper` 条目中去掉，并重新解析依赖。
2. 完全退出并重新打开 DSH，确认 `memory_keeper`、`memory_daily_append`、`memory_daily_read` 三个工具都不再出现。
3. 删除本地克隆或解压出来的插件目录；如果你之前保留了旧版本目录，一并删除。
4. 按需清理本插件留下的数据（不会自动删除）：`<workspace>/03-工具/记忆维护/` 下的 `daily/`、`daily/archive/`、`daily-ledger/`、`reports/`、`state.json`、`runs.jsonl`（如果用了自定义 `stateDir` 等路径，按你的配置清理）。`daily/archive/` 是已整理粗稿的留档，不是垃圾；确认不再需要再删。
5. **不要删除官方长期记忆**（`core.md`、`topics/`）；它们是官方 `dsh-soul-md` 的数据，不属于 keeper。
6. 可选：删除四支工作区脚本中只为本插件使用的部分；删除前先确认没有别的插件或脚本依赖它们。

### 本地测试（可选）

```powershell
npm test   # node --test test/core.test.mjs test/daily.test.mjs test/official.test.mjs test/daily-runreal.test.mjs test/settings.test.mjs test/manual.test.mjs
```

测试覆盖调度/备份校验/提示词/回执、自有暂存库与确认门控、官方联动预检、隔离端到端整理、设置接口和手动更新记录。

## 三、问题修复指南

### 1. 安装/更新后工具还是旧版，或插件管理提示需要重启（package-moved）

- **症状**：更新或启用插件后状态显示 `restart-required` / 原因 `package-moved`，或者版本号、工具行为还是旧的；只停用再启用也没变。
- **原因**：DSH 插件管理在包被移动或被替换后不会热加载新包，需要重启整个应用；桌面端的页面注入也只在应用启动时采集一次。
- **修复/验证**：在 DSH 插件管理里确认插件已启用；**完全退出 DSH 桌面端（包括托盘/后台进程）再重新打开**，不要只刷新页面或切换插件。启动后确认版本号和工具列表。Windows 上可查看插件操作日志 `%APPDATA%\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl`（你的系统配置目录可能不同），最近记录里若 `application` 是 `restart-required`，就必须完整重启。

### 2. 插件详情页显示“没有拿到插件设置接口”或“设置接口的会话已失效”

- **症状**：打开详情页后设置区域报“没有拿到插件设置接口：请刷新页面，或重新启用…后再试”，或提示“设置接口的会话已失效”。
- **原因**：当前页面加载时没有拿到插件注入的设置入口/token，或拿到的是应用上次启动时的旧会话。DSH 桌面端的页面注入只在应用启动时采集一次。
- **修复/验证**：先按浏览器刷新（如 `Ctrl+R`）或退出详情页重新打开；若仍失败，确认插件已启用且版本为 `2.2.1+`（同进程内 token 跨插件重载复用），然后**完全退出并重新打开 DSH**。升级到 `2.2.2+` 还能修复深色主题下按钮文字看不清的问题。

### 3. 详情页显示 `Failed to fetch`

- **原因**：旧版在桌面端 `dsh-app://app` 页面跨源请求 `127.0.0.1`，被 CORS 拦截。
- **修复/验证**：升级到 `2.2.0+`（设置接口已改为页面同源相对路径，由桌面外壳认证转发）。升级后完全重启 DSH；若仍失败，查看 DSH 主进程是否正常、插件是否在运行。

### 4. `status` 报官方联动检查失败

- **症状**：官方联动显示缺失、未启用、版本不符或记忆路径无法解析，夜间任务停手。
- **修复/验证**：确认 profile 里已启用官方 `dsh-soul-md` `0.18.x`，其 `memory.dir` 可读（或能从 `DSH_HOME` 推导）。不要通过改官方源码绕过；修好后重跑 `memory_keeper status`/`audit`，确认前不要期待夜间自动整理。

### 5. 四支脚本缺失、输出格式不符或备份校验失败

- **症状**：运行报脚本不存在、退出码非零，或 `backup 产物校验失败`，水位线不推进。
- **原因**：四支脚本不随本仓库分发；或 `MANIFEST.json` 不存在、是旧清单（`syncedAt` 早于本次启动 5 秒以上）、`files` 为 0、`failedItems` 非空。
- **修复/验证**：在配置里把 `scripts.backup/index/dailyCheck/scan` 和 `manifestFile` 指向你的真实脚本和清单；备份脚本必须刷新同一份清单，自检脚本读取同一个备份目录。改完先运行 `memory_keeper test`（会刷新文件但不整理记忆），再看 `status` 的步骤结果。

### 6. Windows PowerShell 脚本编码/JSON 异常

- **症状**：含中文的 `.ps1` 被 PowerShell 5.1 解析出乱码；或 `MANIFEST.json` 异常膨胀到几百 KB。
- **修复**：含中文的 `.ps1` 保存为 **UTF-8 with BOM**；写入 JSON 的字符串先显式转成 `[string]`（例如 `dshAppVersion`），避免把 PowerShell 扩展属性一起序列化。移动工作区后要同步更新 `scripts.*` 和 `manifestFile`，并确保 `daily-check.js` 指向新的备份目录。

### 7. 整理跑完却没有归档、或回执没有出现

- **原因**：整理会话没有调用 `confirm-curation`，或者不是发起本批的同一会话；也可能原文在投递后被修改导致指纹不符；确认后会话尚未空闲时也会等待。
- **修复/验证**：在日志里确认整理会话发出了带正确 `batchId` 的 `confirm-curation`。用 `memory_keeper status` 查看 `pendingReceipt`/最近回执；未确认或被改的批次会保留待重试，不会提前归档原文或写完成回执。不要手工改账本状态。

### 8. 手动更新后，23:30 整理没有再次处理同一条暂存

- **这是预期行为**：手动整理确认归档后写入了手动更新记录，23:30 自动整理先读取记录，有记录就只处理剩下未被记录的暂存；没有记录才按日常方式处理全部待整理暂存。当天热稿不会因手动记录提前关闭。可用 `memory_keeper status`/详情页查看手动更新记录摘要，用 `memory_keeper receipt` 核对触发方式和记录。

## 许可证

MIT License。
