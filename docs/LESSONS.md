# dsh-env-sync 开发经验与教训

> 面向维护者。这里总结本插件从「WebDAV 云同步」扩展为「环境同步与整合包（EXE）」、
> 更名 `dsh-webdav-sync` → `dsh-env-sync`、修复 20 MiB 上限与旧错误残留的完整过程。
> 每条都按「现象 → 根因 → 正确做法 → 反例」整理；可迁移到其它 DSH 插件。

## 1. 先量真实环境，再定默认值与上限

**现象**：自动同步与整合包导出同时报 `PLUGIN_TOO_LARGE`：
「插件包总大小超过上限（20 MiB），已放弃本次同步」。

**根因**：`maxPluginBytes` 默认 20 MiB / 文件数上限 2,000 是少量插件时代的估值；
真实 profile 有 24 个本地插件，源码原始文件合计 **25,215,940 字节（约 24.05 MiB）/ 1,378 个文件**，
而 `plugins.zip` 压缩后只有约 **11.2 MB**。上限按未压缩体积计算，所以压缩率再高也会被拦。
同时，profile 的 id 定向 patch 整块复制了当时的默认值 `20971520` / `67108864`，
只改代码默认值对已有 profile 根本不生效。

**正确做法**：

- 用真实 profile 量一次 `buildLocalSnapshot`：包数、原始字节、文件数、压缩后大小、耗时；
- 默认上限按真实语料留合理余量：`maxPluginBytes = 128 MiB`、`maxArtifactBytes = 128 MiB`
  （避免下载上限反而低于打包上限）、`PLUGIN_MAX_FILES = 10,000`；
- 代码常量、包内 `cordis.patch.yml`、README 表格、报错文案保持同一事实源，并用测试防漂移；
- 报错写清「当前值 / 上限 / 对应配置字段」；字节上限与文件数上限是两种配置，不能混指
  （`maxPluginBytes` 不控制文件数，文件数由 `maxPluginFiles` 控制）。

**反例**：凭历史经验写默认值；只跑只有 2 个小插件的单测/沙箱；报错只说「超限」或指错字段。

## 2. 默认值会被 profile 固化：改默认值必须做旧默认迁移

**现象**：把默认 `maxPluginBytes` 改成 128 MiB 后，本机 profile 仍写死 `20971520`，
下次加载继续按 20 MiB 失败。

**根因**：DSH 按 id 定向 patch 时 `config` 整块替换；插件要求所有字段写全，于是旧默认被复制进
用户 profile，升级代码不会覆盖它。

**正确做法**：

- 新默认只改代码/包内默认不够；在 `resolveOptions` 显式迁移旧默认：
  值等于旧默认（20 MiB / 64 MiB）时按新默认处理，其它自定义值原样保留，并在 README 说明；
- 新增上限（如 `maxPluginFiles`）从第一天就做成可配置字段，并提供 `effectivePluginMaxFiles`
  这类纯函数便于单测；
- 在本机 profile 里把旧默认显式改成新默认（先备份），同时保留兼容迁移让其它旧 profile 也能恢复；
- 默认值/旧值/新值写测试：默认、旧默认映射、自定义保留、非法值回退、`cordis.patch.yml` 防漂移。

**反例**：只改常量；或反过来直接忽略用户所有显式配置（应只迁移「等于旧默认」的值）。

## 3. 能力扩张触发更名：按整体变化处理，列身份契约与兼容面

**现象**：功能从 WebDAV 同步扩展到环境整合包导出/恢复后，`WebDAV 云同步` / `dsh-webdav-sync`
已不能描述能力；一次更名同时牵涉包名、仓库、显示名、Loader 行 id、设置命名空间、RPC、
client module id、配置槽位 key、插画键、DOM id、profile 文件与 devkit 清单。

**正确做法**：

- 更名属于整体变化 → `1.0.0`；旧用法不再兼容时在 CHANGELOG 写清用户要做什么；
- 先列**身份契约表**：`package.json name`、仓库与 URL、locale 中英文标题、client 词典标题、
  `cordis.patch.yml` 的 `id/name`、`index.js` 的 `name/RPC_CHANNEL/PLUGIN_VERSION`、
  `client.js` 的 ModuleLoader id / `SETTINGS_NS` / `ROW_CONFIG_KEY` / `RPC_CHANNEL` / 插画键；
- 同时列**兼容面清单**：远端 manifest `format`（`dsh-webdav-sync`）、凭据引用
  （`DSH_WEBDAV_SYNC_PASSWORD`）、数据目录（`$DSH_HOME/webdav-sync`）保持不动，旧远端数据、
  旧凭据、旧备份与 0.3.0 导出的 EXE 继续可用；
- 本地目录、GitHub 仓库、`origin`、profile 的 `package.json` / `cordis.patch.yml` / lockfile /
  `node_modules` junction 一并迁移；迁移前备份，`check-profile-links` 与 `plugin_manager list_bundles` 验证；
- 工作区规范与测试清单（devkit 的 `conventions.md`、`test/15`）同步新名字；
- 加**身份契约测试**：以 package/index 导出为源，交叉核对 patch、client 常量、locale、仓库 URL；
  另断言兼容面字符串未变（见 `test/identity-contract.test.mjs`）；
- 生效方式按改动所在半边说明：Host/组合改动必须完全重启 DSH；F12 只重载渲染进程。

**反例**：只改包名不改行 id/设置命名空间（设置页静默消失）；改名时顺手改掉协议 format 或数据目录
（旧数据/凭据丢失）；profile 只改 dependency 不改 bundles/lockfile；只自身仓 grep，漏掉 devkit 引用。

## 4. 生成外部制品（EXE/安装器）要做真实产物与反向测试

**做法**：

- EXE 由 C# 引导器 + `payload.zip` + 校验尾部组成；导出时现场用 Windows 自带 `csc.exe` 编译，
  仓库不签入二进制；引导器只依赖 .NET Framework 4.x；
- 对生成的**真实 EXE** 做测试：`--extract` 校验解包、`--dry-run` 覆盖版本决策矩阵
  （匹配 / 版本不一致 / `--yes` 覆盖 / `--no` 保留 / `--silent` / 未安装）；
- 用临时假安装根、假 pnpm、假安装器跑完整流程（已安装匹配只导入、未安装先安装、`--yes` 带
  `/D=` 覆盖），**不碰真实安装**；不实际运行官方 313 MB 安装器，并在 CHANGELOG 如实写明；
- 反向测试：改一个载荷字节必须触发 SHA-256 拒绝；改 artifact 字节恢复引擎必须拒绝且不写目标目录；
- 脱敏包：在夹具里埋入多种秘密（凭据文件、API Key、Bearer、私钥、邮箱、用户路径、`.env`），
  断言脱敏后所有字节与解包文件都不包含；完整包作为反例必须保留凭据；同时在 README 写清脱敏边界
  （例如插件 README 普通邮箱不改、二进制不扫描、非敏感字段名下明文可能漏检）；
- 安装包源校验：优先用官方 stable feed 的 URL+SHA-512，取不到时退回版本化 URL 并给出明确 warning。

**反例**：只测 `prepareExportArtifacts` 不跑编译出的 EXE；只测正常路径不测篡改；声称脱敏绝对安全。

## 5. 状态机：成功与主动跳过都要清旧错误

**现象**：20 MiB 失败后，自动同步下一次其实只是因「远端有其它设备更新（REMOTE_AHEAD）」跳过，
但设置页仍一直显示旧的 `PLUGIN_TOO_LARGE` 红色失败。

**根因**：跳过分支持久化了 skip 字段，却保留旧的 `lastError`；界面优先显示 `lastError`，
所以「本次已得出结论」被旧错误掩盖。

**正确做法**：

- 上传成功、下载成功、**主动跳过**都清 `lastError / lastErrorAt / lastErrorSource`；
  成功上传/下载同时清 skip 字段；
- 重置状态用共享片段（`CLEARED_ERROR_STATE` / `CLEARED_SKIP_STATE`），避免每个分支手写漏字段；
- 启动后约 1.5 秒补一次自动同步检查（原仅 60 秒轮询 / 文件变化），失败重启后能尽快重试并刷新状态；
- 测试用真实状态序列：先写旧 `lastError` → 触发跳过 → 断言 skip 原因在、旧错误清；再写旧错误 →
  成功上传 → 断言错误与来源都清；
- 设置页「状态」显示当前生效的插件包上限（大小 / 文件数），用户能直接判断是否接近上限；
- 改 UI/状态必须真实 Loader + 浏览器截图验收，不能只看 mock。

**反例**：只在成功分支清错误；跳过分支只写 skip 字段；状态栏把旧错误永远显示。

## 6. 真实 Loader / Windows 才暴露的细节

- **带空格路径的 `.cmd`**：`spawnSync(dshCmd, ['--version'], { shell: true })` 在
  `C:\...\DeepSeek Harness\...` 上因不引用路径而失败，版本检测返回空；改用
  `cmd.exe /d /s /c ""<path>" --version"` + `windowsVerbatimArguments: true`。该问题只有真实
  DSH 安装目录（有空格）里才会暴露，mock ctx 单测全绿也看不到。
- **测试清理**：Windows 刚退出/正在扫描的 `node.exe` 会短暂占用临时目录（`EBUSY`），
  测试清理用重试，不让清理抖动变成失败；同时不要因为清理失败掩盖真实断言。
- **错误状态成功动作**：导出成功后只更新 `lastExport` 会留下之前的 `lastError`；
  导出成功也要清旧错误。
- **profile 改动风险**：运行中直接改 `cordis.patch.yml` 可能触发 HMR 重合成；
  迁移 profile 前备份、尽量合并为一次改动并在重启前完成，告知用户完全重启。

## 7. 可迁移到后续插件的检查清单

1. **上限/默认值**：真实语料测过吗？单位（原始字节/压缩后字节/文件数）写清了吗？
   旧默认迁移了吗？报错有当前值、上限、对应配置字段吗？代码/patch/README/测试同源吗？
2. **改名**：身份契约表完整吗？兼容面（协议/凭据/数据目录）保住了吗？
   profile（package/patch/lock/junction）迁移并验证了吗？跨仓库引用改了吗？有身份契约测试吗？
3. **状态机**：成功、跳过、导出、下载都会清旧错误吗？启动/失败后的下一次重试时机合理吗？
4. **外部制品**：真实构建、真实产物 E2E、替身安装根、反向输入、脱敏埋点、未验证边界都写了吗？
5. **真实环境**：至少在真实 Loader 沙箱走一次 UI/流程并截图；不要只信 mock；
   带空格路径/Windows 编码/权限等平台差异单独测。
6. **文档**：README 只写当前版本；CHANGELOG 写清根因/修复/证据/破坏性影响；
   本文件这类经验文档记录「为什么」和可复用判据。

## 8. 已落地对照

| 版本 | 变更 | 对应教训 |
|---|---|---|
| 0.2.0 → 0.3.0 | 环境整合包（EXE）、完整/脱敏导出、恢复引擎、真实 EXE 回归 | §4、§6 |
| 0.3.0 → 1.0.0 | 更名 `dsh-env-sync` /「环境同步与整合包」，身份契约与兼容面，profile 迁移 | §3 |
| 1.0.0 → 1.0.1 | 128 MiB / 10,000 文件默认上限、旧默认迁移、报错口径、启动补检查 | §1、§2 |
| 1.0.1 → 1.1.0 | `maxPluginFiles` 可配置、设置页显示上限、跳过/成功清旧错误、身份契约测试、本文件 | §1、§3、§5 |

仍保留的边界：

- 脱敏包不是「绝对安全」的通用 DLP：不做任意内容识别；分享前请自行审查第三方插件源码；
- 未在本机实际运行官方安装器/覆盖安装；用假安装根与假安装器验证了调用、参数与版本校验；
- 覆盖安装 DSH 的影响由用户选择；工具不删除会话/附件/缓存；
- 自动同步以本地 snapshotId 去重；远端领先时仍会跳过，需用户先下载或手动上传覆盖。
