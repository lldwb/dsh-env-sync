# 版本历史

本插件的版本号同时出现在 `package.json` 与 `index.js` 的 `PLUGIN_VERSION`（测试会断言两者一致），
设置页「状态」里显示的版本号来自后者。

## 1.1.1 — 2026-12-28

### 适配 DSH 0.4.0-rc.1：客户端关联服务键改为 `remote:credentials`

- `client.js` 的浏览器半 `inject` 数组把旧关联服务键 `remote.credentials` 改为 0.4.0 起的
  `remote:credentials`（`ctx.remote.credentials` 属性访问写法不变，`describe` / `set`
  调用逻辑与凭据域行为不变）；同步更新 `test/client-slots.test.mjs` 断言与 `client.js`
  注释。`docs` / CHANGELOG 中历史 `ctx.remote.credentials` 是属性访问，不改。
- Host 半复核 rc.1 后无其它破坏面：`apply(ctx, config)` / `Config`、`ctx.settings.configure`、
  `ctx.get('credentials')`、`webServer.register`（`auth: 'required'` 仍为显式路由级认证，
  默认也为 required）在 rc.1 均保持；未改 Host 逻辑。
- 验证：`node --test "test/**/*.test.mjs"` **118 通过 / 0 失败**；rc.1 隔离 web profile
  中插件包显示 `运行中`、行配置页「配置 环境同步与整合包」可打开并渲染全部字段，
  `POST /dsh-env-sync/status` 返回 200 且 `version=1.1.1`（Host RPC 路由已注册）。
- 版本：1.1.0 → 1.1.1（补丁档；`index.js` 的 `PLUGIN_VERSION` 同步）。

## 1.1.0 — 2026-12-28

### 功能改造：按开发复盘补齐上限可配/可见、旧错误清理与身份契约测试

- **`maxPluginFiles` 成为正式配置**：新增 Config 字段 / `resolveOptions` 解析（默认 10000，非正整数回退默认）/
  `cordis.patch.yml` 默认值 / README 表格；`buildLocalSnapshot`、上传、下载重建、导出、自动同步五处统一传入；
  文件数超限报错改为指向真正生效的 `maxPluginFiles`（`maxPluginBytes` 仍只控制字节数）。
- **上限可见**：`buildStatus()` 新增 `limits: { maxPluginBytes, maxPluginFiles, maxArtifactBytes }`
  （使用 `resolveOptions` 后的有效值，包含旧默认迁移结果）；设置页状态区新增「插件包上限」行
  （如 `128 MB / 10000 个文件`），调参或迁移后不必翻 YAML 猜测当前生效值。
- **清掉过期错误**：新增共享清理片段 `CLEARED_ERROR_STATE` / `CLEARED_SKIP_STATE`；自动同步因
  `REMOTE_AHEAD` 主动跳过时清 `lastError / lastErrorAt / lastErrorSource`，上传成功时连错误来源一并清，
  下载成功也清旧错误与 skip 标记。修复真实状态中「20 MiB 失败后下一次同步只是跳过，界面仍红字显示旧错误」。
- **身份契约测试**：新增 `test/identity-contract.test.mjs`，以 `package.json` 与 `index.js` 导出为源交叉核对
  `cordis.patch.yml` 行 id/name、client module id / `SETTINGS_NS` / `ROW_CONFIG_KEY` / `RPC_CHANNEL` /
  密码引用 / 插画键 / 词典命名空间、locale 中英文标题与仓库三件套、上限默认值，并单独锁住兼容面
  （远端协议 format、凭据引用、数据目录）。防止后续改名再出现只改一半的漂移。
- **文档**：新增 `docs/LESSONS.md`（开发经验与教训，含真实体量证据、上限/默认值迁移、改名身份契约、
  外部制品真实 E2E、状态机清旧错误、真实 Loader/Windows 细节与 9 条迁移清单），`files` 收录 `docs/*.md`；
  README 开发段给出指针。
- **测试**：`test/size-limits.test.mjs` 扩展 `maxPluginFiles` 默认/自定义/非法值/patch 防漂移/错误字段；
  `test/e2e.test.mjs` 增加跳过清旧 error、成功清 errorSource、`buildStatus.limits` 断言；全量 `node --test`
  **118 项通过 / 0 失败**；真实 web 沙箱 UI 验证状态区「插件包上限」行与导出流程。
- **版本**：1.0.1 → 1.1.0（功能改造档）。

## 1.0.1 — 2026-12-27

### 修复：插件包上限默认 20 MiB 过低导致自动同步 / 导出报 `PLUGIN_TOO_LARGE`

- **现象**：设置页状态与错误提示「插件包总大小超过上限（20 MiB），已放弃本次同步」，
  自动同步持续失败；导出整合包同样被拦。
- **根因**：默认 `maxPluginBytes` 为 20 MiB、`PLUGIN_MAX_FILES` 为 2,000，是只含少数插件时的旧值；
  当前 real profile 有 24 个本地插件，原始文件合计 **25,215,940 字节（约 24.05 MiB）/ 1,373 个文件**
  （压缩后的 `plugins.zip` 为 11,170,420 字节），仅因原始体积超过 20 MiB 就被拒绝。且按 id 定向的
  profile patch 把旧默认值 20 MiB / 64 MiB 写死，单改代码默认值对已有 profile 也不生效。
- **修复**：
  - `maxPluginBytes` 默认 20 MiB → **128 MiB**；`maxArtifactBytes` 默认 64 MiB → **128 MiB**（避免
    上限高于下载上限）；`PLUGIN_MAX_FILES` 2,000 → **10,000**；`cordis.patch.yml` 默认值与代码同步。
  - **旧默认迁移**：`resolveOptions()` 中等于旧默认 `20971520` / `67108864` 的值按新默认 128 MiB 处理，
    其它自定义值原样保留（`effectivePluginMaxBytes` / `effectiveArtifactMaxBytes` 可单测）；
    旧 profile patch 不再把同步卡死。本机 desktop profile 的 `env-sync` 行也同步改为 `134217728`。
  - 报错可判读：大小超限显示「当前 N 字节 / 上限 M 字节（约 M MiB）」；文件数超限显示「当前 N 个 /
    上限 M 个」，不再错误提示调大 `maxPluginBytes`（它控制字节数，不控制文件数）。
  - 自动同步启动后约 1.5 秒补一次检查（原仅 60 秒轮询 / 文件变化触发），失败状态在重启后更快重试清除。
- **测试**：新增 `test/size-limits.test.mjs` 5 项（新默认常量、旧默认自动迁移、自定义保留、
  21 MiB 真实文件在默认上限下打包成功、超限字节/文件数报错原文、`cordis.patch.yml` 防漂移）；
  全量 `node --test` **113 项通过 / 0 失败**；静态门禁与发布门禁通过。版本 1.0.0 → 1.0.1（补丁档）。

## 1.0.0 — 2026-12-27

### 整体变化：插件更名为「环境同步与整合包」（`dsh-env-sync`）

扩展为「WebDAV 云同步 + 环境整合包（EXE）导出/自恢复」后，旧名 `WebDAV 云同步` 已不能覆盖能力，
按约定 §2「整体变化」升为 `1.0.0` 并完成全链路更名：

- **包与仓库**：`dsh-webdav-sync` → `dsh-env-sync`；仓库 `lldwb/dsh-webdav-sync` → `lldwb/dsh-env-sync`；
  显示名「WebDAV 云同步」→「环境同步与整合包」（英文 `Environment sync & packs`）；本地工作目录改为
  `E:\dsh-plugins\dsh-env-sync`。`description` / `meta` / `locale` 同步更新。
- **运行时标识**：Loader 行 id `webdav-sync` → `env-sync`；设置命名空间 `env-sync`；RPC 通道
  `/dsh-webdav-sync` → `/dsh-env-sync`；client `ModuleLoader` id → `dsh-env-sync`；行配置槽位 key →
  `dsh-env-sync#env-sync`；插画兼容注册键 → `env-sync`；设置页 DOM id `webdav-sync-*` → `env-sync-*`；
  词典命名空间 `settings.envSync`；Host 日志/诊断前缀 `[env-sync]`。
- **刻意保留的兼容面**（避免已有数据/凭据失效）：
  - WebDAV 远端 `manifest.json` 的 `format` 仍为 `dsh-webdav-sync`（`protocolVersion: 1`），已有远端同步数据与 0.3.0 导出的 EXE 仍兼容；
  - WebDAV 密码凭据引用仍为 `DSH_WEBDAV_SYNC_PASSWORD`，已有凭据无需重填；
  - 数据目录仍为 `$DSH_HOME/webdav-sync`（同步状态、备份、导出目录、`last-pack-restore.json` 沿用），已有备份与状态不迁移、不删除。
- **迁移（破坏性）**：旧包 `dsh-webdav-sync` 不能再与行 id `webdav-sync` 配套加载；必须停用/移除旧 bundle，
  安装并启用 `dsh-env-sync`。旧 profile 里针对 `id: webdav-sync` 的定向覆盖需改为 `id: env-sync`；
  旧设置页槽位 key `dsh-webdav-sync#webdav-sync` 不再匹配。本机 desktop profile 已迁移到新包并验证登记。
- **测试与静态门禁**：全量 `node --test` 仍为 **108 项通过 / 0 失败**（仅断言/夹具名称更新，脱敏、导出、
  EXE 与恢复逻辑不变）；`check-client-bundle`、`check-plugin-locale`、`check-tool-names`、`check-plugin-lint`、
  `check-plugin-release --remote --github` 全绿；真实 Loader web 沙箱验证新显示名、卡片与设置页。

## 0.3.0 — 2026-12-26

### 功能改造：导出环境整合包（EXE），支持完整/脱敏两种模式与新机自恢复

- **环境整合包导出**：`exportEnvironmentPack()` / RPC `export` 在设置页「环境整合包（EXE）」区构建单个自解压 EXE
  （`dsh-env-share-*.exe` 脱敏包 / `dsh-env-full-*.exe` 完整包）。EXE = 现场用 .NET Framework `csc.exe` 编译的
  C# 引导器 + `payload.zip` + 56 字节校验尾部（payload SHA-256、长度、引导器偏移、magic `DSHENV01`）。
  `payload.zip` 含 `pack.meta`、`pack.json`、`snapshot/{manifest.json,config.zip,plugins.zip}` 与离线恢复引擎
  （`engine/{apply,snapshot,zip,restore-core,restore-cli}.mjs`，零 npm 依赖）。引导器源码在
  `bootstrap/restore-launcher.cs`，不签入二进制；新增配置字段 `exportDir`（留空 = `$DSH_HOME/webdav-sync/exports`）。
- **脱敏导出**：`lib/sanitize.mjs` + `prepareExportArtifacts()` 在分享包中剔除 `home/.credentials.yaml`、
  `.env*` / 私钥 / `.npmrc` 等敏感文件；YAML/JSON 敏感字段（password/secret/token/apiKey/authorization 等）替换为
  `REDACTED`；高置信度令牌（`sk-…`、GitHub/GitLab/npm/AWS/Google/JWT、Bearer、URL 口令、PEM 私钥）与配置类文件
  中的邮箱、`C:\Users\<用户>` / `/home/<用户>` 路径脱敏；manifest 设备名改为 `Shared Pack`，`_plugins.json` 的
  `originalDir` 清空，profile `package.json` 的本地插件依赖改为 `link:./plugins/<包名>` 并移除无法归档的本地依赖；
  锁文件里的用户路径/邮箱一并中性化；脱敏后文件被删光的插件从依赖、bundles 与 `_plugins.json` 一起移除，避免
  目标机留下悬空 `link:`。依赖映射里的包名（如 `jsonwebtoken`）与 `passwordRef`/`syncCredentials`/`maxTokens`
  不误伤。完整包保留凭据与原始插件文件（仅移除无法归档的本地依赖）。
- **EXE 引导器流程**：校验载荷 SHA-256；检测注册表/默认路径的 DSH 与版本；未安装时下载/使用 `--installer`
  官方安装包静默安装（`/S`）；版本不一致时弹窗三选一（覆盖安装 / 保留现版本继续恢复 / 取消）；版本匹配时
  不重装；要求 DSH 已退出后用 DSH 自带 Node 运行引擎；恢复成功启动 DSH。支持 `--silent`、`--yes`、`--no`、
  `--dry-run`、`--installer`、`--dsh-home`、`--workdir`、`--extract`、`--no-launch`、`--skip-process-check`。
- **离线恢复引擎**：`lib/restore-core.mjs` + `lib/restore-cli.mjs` 校验 pack/manifest/两个 artifact 哈希；
  复用 `applySnapshot()`（`trustedDependencies` 传空 Map，统一把插件恢复到 `<profile>/plugins/<包名>` 并改写
  profile 相对依赖，不覆盖来源/目标机原有源码仓库，覆盖前备份到 `webdav-sync/backups/`）；补齐 Desktop
  profile 所需 `dsh-web-app`/`dsh-desktop-host` bundles 与最小 `cordis.patch.yml`/`pnpm-workspace.yaml`；
  用 DSH 自带 Node + pnpm 安装 profile 与各插件目录依赖；结果写 `webdav-sync/last-pack-restore.json`。
- **设置页**：新增导出目录输入框、脱敏/完整导出按钮、脱敏计数结果、成功/错误提示与「在文件夹中显示」
  （RPC `reveal` 只允许最近一次导出文件）；表单保存后再导出，导出与同步动作共用互斥锁。
- **测试**：新增 `test/environment-pack.test.mjs`（16 项）覆盖脱敏规则（含完整包反例）、敏感文件剔除、
  安装包清单解析与回退、便携化 package.json、真实编译 EXE 的解包/决策矩阵（版本匹配、不一致提示、`--yes`/`--no`/
  `--silent`、未安装）、载荷与 artifact 篡改拒绝、真实 EXE 的已安装匹配导入（脱敏包）、未安装安装后导入（完整包）、
  版本不一致 `--yes` 覆盖 + `/D=` 与 `--no` 保留、覆盖前备份；同一文件还覆盖 RPC `export`/`reveal`/`status`
  端点接线；`test/client-slots.test.mjs` 增加导出区渲染与导出 RPC 调用（sanitized/full/reveal）接线用例；
  另覆盖带空格安装目录下 `dsh.cmd --version` 兜底（修复 `shell:true` 不给路径加引号导致检测为空）、
  脱敏后空插件移除。
- **验证**：`node --test "test/**/*.test.mjs"` **108 项通过 / 0 失败**（含真实编译出的 EXE 在
  临时假 DSH 安装根上跑版本匹配导入、未安装调假安装器、版本不一致 `--yes` 覆盖 + `--no` 保留、
  脱敏/完整两种模式、载荷与 artifact 篡改拒绝）；devkit 静态门禁 `devkit_lint`、
  `check-client-bundle`、`check-plugin-locale`、`check-tool-names`、`check-plugin-lint` 全部通过；
  真实 Loader 回归（devkit web 沙箱 + 真实客户端）：在插件页打开 `webdav-sync` 配置页，点击
  「导出脱敏整合包（可分享）」与「导出完整整合包（含凭据）」均成功生成 EXE（约 237 KB），界面显示
  路径、大小、脱敏计数与「在文件夹中显示」；脱敏包含 stable-feed 记录的官方安装包 SHA-512 与
  `home/.credentials.yaml` 被剔除，载荷通过引导器 `--dry-run` 与 `--extract` 校验。沙箱已销毁。

## 0.2.0 — 2026-12-18

### 功能改造：同步 home 级 `cordis.patch.yml`；设置页迁入官方行配置槽位

- **同步 `$DSH_HOME/cordis.patch.yml`**：`index.js` 的 `HOME_CONFIG_FILES` 与 `lib/apply.mjs` 的 `ALLOWED_HOME_FILES` 加入 `cordis.patch.yml`；`collectConfigEntries` / 自动同步监听（`shouldTriggerForPath` 按 `HOME_CONFIG_FILES` 精确匹配单层文件名）随快照采集该文件，下载时写入并备份到 `backups/<时间戳>/home/cordis.patch.yml`。只允许 `$DSH_HOME` 根下这个单文件，`home/cordis.yml`、`home/子目录/...`、`..` 路径与 zip 其它越权条目继续被拒绝；下载路径校验（规范化 + `resolveInsideRoot` + `realpath`）不变。
- **README**：补充 home 级配置层说明——DSH 的应用顺序为 bundle patch → profile `cordis.patch.yml` → home `cordis.patch.yml` → `--patch`，后者对同名行整块替换 `config`（不深合并），因此 home 层优先于 profile patch，且影响本机所有 profile；写明下载覆盖、自动备份、回滚步骤、多设备最后上传者为准的冲突风险与单文件白名单边界。
- **UI 槽位迁移**：`client.js` 的配置页从旧内置插件列表槽位迁到官方插件页的 `plugins.row.config`（key 为 `dsh-webdav-sync#webdav-sync`），按 `PluginConfigViewProps` 的 `view: 'summary' | 'page'` 分别返回一句摘要与带保存/动作的完整表单（`WebdavSyncCard` 已有视图分支）；删除旧槽位的 `id` / `order: 42` / `label` 注册，`client.js` 不残留旧槽位名。保留 `SETTINGS_NS = 'webdav-sync'`、`configForms.whileServed([SETTINGS_NS])`、凭据引用更新订阅、轮询/表单/effect 生命周期与注入动作；`__DSH_PLUGIN_ITEM_ARTWORK__` 兼容登记保留（`test/client-artwork.test.mjs` 仍依赖，图标仍由包根 `icon.svg` 提供）。
- **测试**：`test/e2e.test.mjs` 扩展：快照/zip 采集包含 `home/cordis.patch.yml`（含内容）、上传/下载 round-trip（恢复原内容 + 备份被覆盖内容）、home 白名单只放行 `cordis.patch.yml` 并拒绝其它 home 路径与穿越、`HOME_CONFIG_FILES` / `ALLOWED_HOME_FILES` 单一来源防漂移、备份失败时在任何写入前中止、RPC 并发下载第二个请求返回 `BUSY` 且首个完成后释放；新增 `test/client-slots.test.mjs`（vm 加载真实 `client.js`）验证槽位名/key/无旧槽位残留/`whileServed`/凭据订阅注入，以及 `summary` 与 `page` 视图渲染和卸载 cleanup；`test/client-artwork.test.mjs` 更新注释措辞。
- **版本**：`package.json` 0.1.12 → 0.2.0；`index.js` 的 `PLUGIN_VERSION` 同步为 0.2.0。
- **验证**：全量 `node --test "test/**/*.test.mjs"` **91 项通过 / 0 失败**；devkit 静态门禁 `check-client-bundle`、`check-plugin-locale`、`check-tool-names`、`check-plugin-lint` 全部通过。真实 Loader/UI 沙箱回归与安装留给统一发布验收。

## 0.1.12 — 2026-12-12

### 适配 DSH 0.3.0-rc.1：RPC 通道改用路由级认证，去掉 handler 内的 `connection.admit`

0.3.0-rc.1 的 `WebRoute` 新增 `auth?: WebAuthenticationRule`，**缺省即 `'required'`**，且
`authorize()` 在调用 handler **之前**执行。同一版本里 `connection.admit()` 会去读**调用方上下文**
的服务 `connection.authentication`；插件没有 inject 它时 Cordis 直接抛
`cannot get property "connection.authentication" without inject`。

旧实现在 handler 里调 `admit()`，于是**已通过前置认证的同源请求被回 500**：

```
POST /dsh-webdav-sync/status → 500
admission failed: Error: cannot get property "connection.authentication" without inject
```

- RPC 路由显式声明 `auth: 'required'`（不再依赖缺省值）；
- 删除 handler 内的 `connection.admit(req)` 及其 401/403 分支——准入已由 webServer 前置完成；
- `createRpcHandler()` 的第四个参数（原 `admission.peer`）随之去掉，handler 本来就不消费它；
- 新增 `test/rpc-channel.test.mjs`（3 条）：路由 `auth === 'required'`、**handler 不再调 admit**
  （夹具的 `admit` 一调就抛，正常请求必须仍 200）、未准入请求由前置认证拦下。

验证：`node --test` 85 项全过；真实 web 沙箱（devkit `rc1-client-ui`，web 模板）重启后：
同源 `POST /dsh-webdav-sync/status` → **200** 且返回真实状态（`version 0.1.11`、`remotePath /dsh-sync/v1/default`）；
不带凭据 `curl` 同端点 → **401**（不是 500）。

## 0.1.11 — 2026-12-01

### 修：版本号重写后 `PLUGIN_VERSION` 未同步

- 历史版本号按 §2 档位规则重写后，`index.js` 里硬编码的 `PLUGIN_VERSION` 仍停在旧号，
  自报版本与 `package.json` 不一致（e2e 用例会失败）；已同步为 `0.1.11`。

## 0.1.10 — 2026-11-26

### 文档：README 配置表去掉未来计划语汇（复核修复）

纯文档改动，无行为变化：配置表里 `provider` 的说明原为「同步方式；当前只有 WebDAV（保留字段方便
将来扩展）」，删掉括号里的未来计划语汇，改为「同步方式；当前只有 WebDAV」。`index.js` 的
`PLUGIN_VERSION` 同步升级（测试断言两者一致）。

## 0.1.9 — 2026-11-26

### 文档：README 整理为只描述当前版本

纯文档改动，无行为变化：README 去掉「兼容性与回归记录」（含两段按版本分节的回归记录、日期与沙箱
明细）与顶部过期的版本行，改为陈述当前版本的功能、安装、配置（补齐 13 个配置字段表）、同步范围、
工作原理、安全须知、限制与故障排查；补上缺失的仓库地址与可见性/许可证（§1）。`index.js` 的
`PLUGIN_VERSION` 同步升级（测试断言两者一致）。复核清单仓库字段（`repository` / `homepage` /
`bugs`，本包此前已具备）并补发版 tag。

## 0.1.8 — 2026-11-25

### 文档：README 补「加载方式」标记（devkit 约定 §10.0）

纯文档改动，无行为变化：按约定 §10.0 判定本包为 **常驻（UI + 后台）**，并在 README 顶部写明。
标记行原文：

```text
加载方式：常驻（理由：UI 类 + 后台同步——设置页与定时同步，零工具；同步要进程常驻才会跑）
```


## 0.1.7

**适配 DSH 0.1.2-rc.5：删除 RPC 路由上的 master-only `auth` 键，准入由 handler 内 `connection.admit` 保证。**

- **变更**：`webServer.register()` 的 `/dsh-webdav-sync` prefix 路由对象删掉 `auth: 'required'`。
  该键只存在于 master 基线：`dsh-v0.1.2-rc.5` 的 `WebRoute` 只有 `kind` / `path` / `handler`
  （`packages/host/webserver/src/index.ts`），`register()` 只做 kind/path 去重后
  `table.set(path, route)`，没有路由级准入逻辑，多出的 `auth` 键被静默忽略、不产生任何认证
  效果。留着它会让人误以为「路由级认证」存在，故本次删除；这是纯清理，**行为不变**。
- **准入不变**：handler 内继续用 `connection.admit(req)`，**这是 rc.5 上唯一的准入**。
  rc.5 的 `admit(request: ConnectionTrustRequest): PeerAdmission`，
  `PeerAdmission` 只有 `{ peer }` 或 `{ rejection: 401 | 403 }`（没有 503）；
  本插件在 `'rejection' in admission` 时按该值写 401/403。**`admit` 未删、也不能删。**
- **验证**：
  - `git show dsh-v0.1.2-rc.5:packages/host/webserver/src/index.ts` → `WebRoute` 只有
    `kind` / `path` / `handler`；
  - `git grep "auth:" dsh-v0.1.2-rc.5 -- packages/host/webserver` → 零命中；
  - 单测 `node --test` **82/82**。测试无需改：没有任何用例断言路由 `auth` 字段
    （`test/webdav.test.mjs` 里的 `auth` 是 WebDAV Basic Auth、`503` 是 WebDAV 服务端
    错误码语义，与路由准入无关）。

## 0.1.6

**适配 DSH 0.1.2-rc.3：RPC 路由显式声明 `auth: 'required'`，向后兼容 rc.2。**

- **变更**：设置页的 `/dsh-webdav-sync` prefix 路由在 `webServer.register()` 里显式声明
  `auth: 'required'`。目标版本 WebServer 新增 `auth: 'anonymous' | 'required' | 'deny'`
  （默认 `required`，`packages/host/webserver/src/index.ts` 的 `authPolicy()`），官方
  `client-connection` 的 `/api` 路由也显式写 `'required'`。本插件的路由只给**已登录的
  设置页**用，语义就是 required；显式写出来让「必须认证」成为注册契约的一部分，不再
  依赖默认值（默认值一旦变化，缺省写法会让这条通道静默失去认证）。
- **认证语义不变**：handler 内继续用 `connection.admit(req)`。这不是冗余——rc.2 的
  WebServer **完全不做路由准入**（rc.2 `lib/index.js` 的 `handle()` 直接
  `responder.handler(req, res)`，没有 authorize 步骤），所以 `admit()` 是 rc.2 上唯一的
  认证。目标版本两者都在（WebServer 先准入 + handler 再 admit，`admit()` 仍在且
  `PeerAdmission` 形状不变），保留它是双保险。
- **向后兼容 rc.2**：rc.2 的 `register(route)` 只做 `(kind, path)` 去重后 `table.set()`，
  多出的 `auth` 键被静默忽略（已从本机 `app.asar` 里 rc.2 的
  `@deepseek-ai/dsh-host-webserver/lib/index.js` 核实），因此可无条件写。
- **核对无其它破坏点**：`configForms.get/whileServed`、`plugins.item` 槽位、
  `ctx.remote.credentials.describe/set`（`describe([ref])` → `value[ref].{configured,writable}`）、
  `ctx.connection.rpc.call`、`credentials.resolve`、`settings.configure({auto:false}, fiber)`、
  `profileContext` 在目标版本均未变；未使用 `ctx.root`、`Service.config`、`rankByName`、
  删除的包子路径等 0.1.2-rc.3 破坏点。
- 单测 `node --test` **82/82**。

## 0.1.5

**适配 DSH 0.1.2-rc.2：真实 Loader + 设置页 UI 回归通过，无代码改动。**

- **核对**：`configForms.get()` / `configForms.whileServed()`、`plugins.item`、
  `plugins.bundle.config` 槽位、`ctx.remote.credentials.describe/set`、自建 prefix 路由
  （`ctx.webServer.register` + `connection.admit`）在 rc.2 均未变；rc.2 对
  `plugins.tab` 只新增可选 `update` 能力（加法）。
- **回归**：devkit web 沙箱 `b-webdav-sync`（真实 Chrome + 真实 Loader）：client 半进页面
  清单、打开时控制台 0 错误；侧边栏「插件」页出现「WebDAV 云同步」卡片；点开详情页后
  标题/描述/图标、同步方式、服务商、服务器地址、账户、密码（`type=password`，「未配置」）、
  远程根目录、同步配置名、两个开关、状态区（来自 RPC）与四个动作按钮全部渲染。
- **仓库卫生**：删除本地工具（pnpm）生成的杂散 `pnpm-lock.yaml`（本仓库锁文件是
  `package-lock.json`），并在 `.gitignore` 里忽略它，避免以后误提交。
- 单测 `node --test` **81/81**。

## 0.1.4

**变更**

- **图标按官方矢量语言重绘**：36×36 青绿渐变云 + 上下一对 periwinkle（`#658EFF`）箭头，
  表达「云端与本地双向同步」；配色只用官方 artwork 调色板。
- **「内置插件配置」卡片插画**：client 半新增 `ITEM_ARTWORK_ID` / `ITEM_ARTWORK_URI` /
  `registerItemArtwork()`，在 `apply()` 里把 `icon.svg` 的 data URI 登记进
  `globalThis.__DSH_PLUGIN_ITEM_ARTWORK__['webdav-sync']`；新增 `test/client-artwork.test.mjs`
  断言常量与 `icon.svg` 逐字节一致。
- `node --test` → 81/81 通过。

## 0.1.3

**变更**

- 适配 **DSH 0.1.2-rc.1**。**无代码改动**——用到的 Host / Client 契约在 0.1.2 未发生破坏性变化，
  本次只补回归证据与版本记录。`node --test` → 75/75 通过。
- 回归证据：devkit web 沙箱（`ui-webdav`）合成树含 `- id: webdav-sync`；client 半进入页面清单；
  设置页完整渲染（服务商 / 地址 / 账户 / 密码密文字段「未配置」/ 远程根目录 / 同步配置名 / 两个开关 /
  状态区），状态区数据来自 RPC，证明通道可达；控制台 **0 错误**。沙箱未配置 WebDAV 密码，故未做真实上传/下载。

## 0.1.2

**变更**

- 插件图标改为手绘 SVG（`icon.svg`，替换上一轮的 PNG 位图），对齐 dsh 官方插件图标的矢量语言（36×36、透明底、官方蓝色渐变、同一描边与留白）。

## 0.1.1

**变更**

- 插件图标换成 gpt-image-2.5 生成的 PNG 图标（256×256，圆角透明）。

## 0.1.0

首个可日常使用的版本，包含从 0.0.1 起在多设备真实使用中修掉的一批问题。

**修复**

- **设置页动作全部 405**：改用自建 prefix 路由 + Connection 的 `admit()` 认证，绕开
  `connection.rpc.handle` 对调用方 ctx 同时 inject `webServer` 的隐式要求（`/api` 正常但自定义
  通道 405 就是这个特征）。
- **选了「服务商」却报「尚未配置 WebDAV 服务器地址」**：服务商下拉只在手动切换时写入地址，
  重启后恢复的表单地址栏是空的。现在 Host 侧按预设兜底（坚果云 → `https://dav.jianguoyun.com/dav/`），
  设置页恢复表单时也会自动补地址。
- **未配置时自动同步往状态里写错误**：配置不完整（缺地址/账户/密码）时静默跳过，不再报错。
- 下载后重建本地快照，跨机恢复不会让自动同步把本机适配版误传回远端。

**新增**

- **跨机恢复自动装依赖**：插件原目录不存在时回退到 `<profile>/plugins/<包名>`，并自动用 DSH 自带的
  node + pnpm 跑 profile 与插件自身的依赖安装（实测约 1 秒）；失败才提示手动命令。
- **自动同步不再覆盖其它设备的新上传**：上传前比对远端 `snapshotId` 与本地记录的
  `lastRemoteSnapshotId`（CC Switch 的 `lastRemoteHash` 语义）。自动同步发现远端更新过就跳过，
  记 `REMOTE_AHEAD` 并在设置页显示「远端有更新的上传，来自 <设备>」；手动上传仍覆盖，但会报告
  覆盖了谁的版本。
- 下载结果返回 `requiresInstall` / `installHint`，设置页直接显示要跑的依赖安装命令（失败时）。

**安全**

- 插件恢复目标只信「下载前」本地 `package.json` 的依赖声明（远端 `package.json` / `_plugins.json`
  都是远端可控数据）；配置文件与 home 文件走白名单；拒绝 Windows 怪物文件名与系统目录；
  上传前读远端 manifest 失败时 fail-closed，不覆盖。

## 0.0.1

初始版本：CC Switch 风格的远端布局（`<baseUrl>/<remoteRoot>/v1/<syncProfile>/`，
`manifest.json` + `config.zip` + `plugins.zip`）、确定性 ZIP 与 snapshotId、设置页（服务商预设 /
地址 / 账户 / 密码走凭据域 / 远程根目录 / 同步配置名 / 自动同步 / 同步凭据文件）、
测试连接 / 上传 / 下载 / 状态轮询、自动同步（防抖 1.5 秒、上限 10 秒、60 秒兜底轮询）、
下载前备份与状态记录。
