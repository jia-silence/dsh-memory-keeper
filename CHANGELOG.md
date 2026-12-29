# Changelog

## 2.2.2 — 2026-12-29

- **详情页主按钮对比度修复**：DSH 主题里的 `--dsw-alias-brand-primary` 在深色模式下接近白色，直接当按钮底色会让「手动更新」「保存设置」等主按钮变成白底白字。面板现在改用 `--dsw-alias-brand-primary-new-colorprimary-new-color`（缺省 `#4176e6`）作填充、`--dsw-alias-label-on-color` 作文字，主按钮保持蓝底白字；按钮悬停边框与输入框聚焦边框同步改用这套颜色变量。

## 2.2.1 — 2026-12-28

- **桌面端设置面板热重载后不再失联**：DSH 桌面端的页面注入（`__DSH_MEMORY_KEEPER_SETTINGS__`）只在应用启动时采集一次，此前每次插件热重载都会重新生成随机 token，已打开的页面拿着旧 token 一直收到 401“设置接口的会话已失效”，只能重启整个应用。现在 token 改为进程内稳定（`Symbol.for` 挂在 `globalThis` 上，不落盘、不暴露），热重载后旧页面持有的 token 仍然有效；进程重启后会重新随机生成。保存配置触发的插件重启同样受益。
- **测试**：`test/settings.test.mjs` 增加跨实例复用 token 的回归用例（模拟启动时注入的旧 token 请求新实例返回 200）。
- **文档**：中英文 README 补充桌面端遇到“设置接口的会话已失效”时的处理方式（完全退出并重新打开 DSH）。

## 2.2.0 — 2026-12-28

- **手动更新与手动更新记录**：
  - 插件详情页新增「手动更新」按钮，调用 `POST /api/manual-run` 走真实整理入口（会唤醒模型、可能写入长期记忆；页面文案已写明，不暴露任何 token 或密钥），结果与最新状态随后回填到面板。它等同于 `memory_keeper run`，但不需要用户在对话里手动调用工具。
  - 每次 `trigger=manual` 的整理确认并归档后，在 `state.json` 的 `manualUpdates` 追加一条手动更新记录：批次号、拍、完成时间、摘要，以及本批实际整理的暂存条目（id / 指纹 / 来源文件）。
  - 读取待整理暂存时先扣除手动更新记录已覆盖的条目（即使账本里仍是 `pending`，例如当天热稿），`readPendingDaily` 返回 `manualRecords` / `manualSkippedEntries`；整理提示里向模型说明已读取的手动记录，只整理剩下未记录的临时记忆。
  - 到 23:30 自动整理时先读手动更新记录：有记录就只整理剩下没被记录的暂存，没有记录就按日常方式处理全部待整理暂存；手动记录不会让热稿提前归档。23:30 手动触发闭档文件仍走正常归档并写入手动记录。
  - 收口后的手动确认批次由定时扫描守卫（`sweepConfirmedClosed`）收尾归档，未确认不改原文、不归档。
  - 回执 JSON 增加 `trigger`（`manual` / `auto`）与 `manualUpdate`（本次写入手动记录时的摘要），Markdown 回执增加「触发方式」和「手动更新记录」两行。
  - 修复桌面端 `dsh-app://app` 页面的设置/状态接口请求：配置客户端统一走页面同源相对路径（由桌面外壳带认证转发到宿主随机端口），不再跨源直连 `127.0.0.1` 被 CORS 拦成 `Failed to fetch`。
  - 新增 `test/manual.test.mjs` 10 项端到端测试（手动更新纳入热稿、记录过滤、次日自动只整理剩余、热稿不提前归档、手动/自动收口、回执与 GUI 状态）；`test/settings.test.mjs` 补充手动更新接口与同源 base 校验，共 20 项。

## 2.1.0 — 2026-12-28

- 插件详情页新增「记忆整理」配置页（`plugins.bundle.config` 插槽，`client.js` + `settings.js`）：
  - **运行状态**：下一拍、水位线、待执行/重试、专用会话、最近正式运行与步骤、最近确定性自检、最近投递测试、待确认整理批次、最近回执、记忆快照、白天暂存与注入开关。
  - **环境自检**：官方 memory 联动、工作区目录、四支脚本是否存在、备份清单是否可解析且无失败项、状态文件、core.md；缺什么直接标出路径与修复提示，不替用户改配置。
  - **常用设置**：时区、每日整理时间（时/分）、扫描窗口小时数、白天暂存注入上限，共 5 项。保存走官方 `configEditor`（不直接改 `cordis.patch.yml`），服务端白名单校验；保存后插件自动重启，页面随后刷新。其余高级项仍留在 profile 配置。
- 设置接口挂在 DSH `webServer` 的带 token 路由后：GET 只读状态、POST 只改上述 5 项；不返回任何密钥，不触发整理、不调用模型。
- 新增 `test/settings.test.mjs` 覆盖参数校验、白名单拒绝、token 校验、只读状态与 mock configEditor 保存。

## 2.0.5 — 2026-12-28

- 备份步骤不再只看脚本退出码：现在会校验 `MANIFEST.json` 可解析、`files > 0`、`syncedAt` 有效且是本次启动后刷新的（允许 5 秒时钟误差），并继续拒绝非空 `failedItems`。脚本吞错退出、清单写错位置或残留旧清单都会明确报 `backup 产物校验失败`，不推进水位线。
- README 补充工作区迁移与 Windows PowerShell 5.1 兼容提示：归档工作区脚本后要同步改 `scripts.*` 与 `manifestFile`；含中文的 `.ps1` 需 UTF-8 BOM；写入 JSON 的字符串显式转 `[string]`，避免 PowerShell 扩展属性被序列化。
- 单测新增备份清单有效性/新鲜度覆盖。

## 2.0.4 — 2026-12-28

- `memory_keeper run` 接受可选 `slot`（`YYYY-MM-DD HH:mm`）：手动整理可把当天尚未归档的热稿纳入本批；手动失败后的自动重试沿用同一范围，常规自动拍仍只取已收口日期。
- 专用会话忙判定改为只看真实运行状态，不再把收件箱里的策略变更 notice 误判为未完成的整理。
- 失败重试记录 `trigger`；schemas 与文档说明同步。
- 补齐 README 的版本、DSH 引擎 `^0.4.0-rc.1` 兼容声明、工作区脚本依赖说明，以及 npm 包元数据。

## 2.0.0 — 2026-12-26

- 把 `dsh-soul-md-staging` 的白天暂存能力并入 keeper 自有库，官方 `dsh-soul-md` 保持原样（适配 0.18.x）。
- 新增 `daily-store.js`：`daily\YYYY-MM-DD.md` 只追加原文，稳定编号 `kd-…` / 旧格式 `kl-…`，`daily-ledger\` 指纹账本，`pending → confirmed → archived`。
- 新增 `memory_daily_append` / `memory_daily_read` 与当日未完暂存的 `systemPrompt` 动态注入（`dailyInjectMaxChars`，可关）。
- 新增 `official.js`：经 DSH `configEditor` 只读检查官方插件的存在、启用、版本与记忆路径；缺失或不兼容时夜间整理停手、零唤醒、不推进水位线。
- 新增显式确认门控：`memory_keeper { action: "confirm-curation" }` 只接受发起本批的会话；确认且该会话空闲后，才校验指纹、把原文字节移入自有 `archive/` 并写 `curation-receipt`；未确认/被改/指纹不符时保留 pending 重试。
- 修复投递提示里批次号在生成后才分配的问题：现在先分配 `batchId`，提示、`pendingReceipt` 与确认共用同一个。
- 退役并删除 `daily-staging.js`（旧版依赖被改过的 `dsh-soul-md` 分支）；旧版 1.1.0-daily.1 的 `state.json` 可直接继承。

## 1.1.0-daily.1 — 2026-12-25

- 白天原始暂存试运行原型：读取被改造的 `dsh-soul-md` 写出的 `daily/`，整理后归档；依赖非官方分支。

## 1.0.0 — 2026-12-23

- 每日定时确定性四步、失败重试与水位线、专用会话唤醒、记忆快照/体检、整理前后差异回执、`memory_keeper` 工具。
