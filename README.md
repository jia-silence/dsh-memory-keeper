# dsh-memory-keeper

[English](README.en.md) · 当前版本 1.0.0

## 功能简介

把每日记忆维护做成一个带定时、水位线、失败重试和可见回执的 DSH 插件：不需要模型判断的部分在宿主后台跑，只有扫到新文本才唤醒专用会话「记忆整理」做内容判断。

- **定时与补跑**：按 profile 配置的本地时间每日跑一拍（本机配置为 23:30 America/Toronto），DSH 没开或机器休眠错过的拍只补最近一拍；同一拍处理过不重复跑。
- **确定性四步**：调用工作区里的备份、重建索引、每日自检、近 24 小时扫描脚本；任一步失败按 15 分钟 × 已失败次数退避，最多 3 次；卸载/重载打断不记失败、不推进水位线；没有新文本时只记 `no-new-material`，不唤醒模型。
- **记忆快照与分层体检（v1.0）**：只读扫描 `core.md` 与 `topics/*.md`，记录字节数、行数、二级标题和 SHA-256 指纹；对 core 超 64 KB、单个 topic 超 32 KB、core 二级标题重复给出警告。警告只作参考，不自动删改记忆。
- **整理回执（v1.0）**：唤醒时保存整理前快照；专用会话空闲后自动再拍一次，生成前后差异（新增/修改/删除的文件、总字节与 core 行数变化）及体检结果，写入 `reports/` 的 JSON、Markdown 与 `latest.*`，默认保留最近 30 份。模型仍通过 `memory_rewrite` 等工具整理记忆，插件不代写、不评断内容质量。
- **工具 `memory_keeper`**：`status`（下一拍、水位线、最近运行、当前快照、回执）、`audit`（只读体检）、`receipt`（看最近整理回执）、`test`（只跑确定性四步并出自检回执，不唤醒模型、不动水位线）、`test-delivery`（投递通道测试，不改记忆）、`run`（手动真实整理，会唤醒模型、可能改记忆）。

## 如何安装和卸载

**安装**

1. 准备 DSH 桌面端（本版要求 `^0.3.0-rc.4`）与 Node.js 20.18+；插件自身无第三方 npm 依赖。
2. 克隆到本地：

   ```powershell
   git clone https://github.com/jia-silence/dsh-memory-keeper.git
   ```

3. 在 DSH 插件管理里把这个本地目录作为 bundle 安装并启用；手工方式是在 profile 的 `package.json` 的 `dependencies` 里加入 `"dsh-memory-keeper": "file:D:/你的路径/dsh-memory-keeper"` 并启用该 bundle。
4. 在 profile 的 `cordis.patch.yml` 里按需配置 `memory-keeper` 的 `config`：`workspace`、`timezone`、`hour`、`minute`、`scanHours`、`maxAttempts`、`retryDelayMinutes`、`sessionTitle`，以及 `corePath`、`topicsDir`、`reportsDir`、`scripts.backup/index/dailyCheck/scan` 等路径。省略时：`workspace` 取 `DSH_WORKSPACE` 再退回 `D:\DSH_DATA`，定时默认 03:00 America/Toronto，核心记忆默认 `%USERPROFILE%\.dsh\soul-md\memory\global\core.md`，状态与回执放在 `<workspace>\03-工具\记忆维护\`，四个脚本默认取该工作区里既有的备份/索引/自检/扫描脚本。第一次启用只记当前水位线，不补跑已过的拍。
5. 重启或重载插件，确认工具列表里出现 `memory_keeper`。建议先用只读的 `status` / `audit` 检查配置，再用 `test` 验证确定性四步（它会真实刷新备份、索引、自检日志与扫描文件，但不会唤醒模型或改记忆内容）。

**卸载**

1. 在 DSH 插件管理里停用并移除 `dsh-memory-keeper`（手工安装则从 profile 的依赖与 bundle 列表里去掉），重启 DSH。
2. 删除克隆下来的插件目录。
3. 可选：删除 `<workspace>\03-工具\记忆维护\` 下的 `state.json`、`runs.jsonl`、`reports\` 以清掉本插件的状态、日志和回执。卸载不会删除记忆文件（`core.md`、`topics/`）、扫描输出或备份，需要的话请自行处理。
