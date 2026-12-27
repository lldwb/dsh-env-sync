# dsh-env-sync

> 通过 WebDAV 在多台设备之间同步 **DeepSeek Harness（DSH）的配置与插件**（**不同步会话**），
> 并把当前环境导出成可自恢复 / 可脱敏分享的 **环境整合包（EXE）**。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

DSH 的配置分散在 profile 的 `package.json` / `cordis.patch.yml` / `cordis.yml` / lockfile、home 的
`cordis.patch.yml` / `settings.yaml` 与 `.credentials.yaml`，以及一批 `link:` 的本地插件源码目录里。换一台机器要么手动重配，
要么整份目录拷来拷去。本插件把这些内容打包成快照上传到 WebDAV，在另一台机器上一键下载恢复；
会话、附件、缓存、日志、设备身份一律不同步。

换一台电脑时，除了 WebDAV 下载，还可以直接导出单个自解压 EXE：没装 DSH 的机器会先安装 DSH，
版本不一致会询问是否覆盖，已有 DSH 的机器会把插件与对应配置装进去并启动。

同步协议参考 [CC Switch](https://github.com/farion1231/cc-switch) 的 WebDAV 云同步机制：远端只放
`manifest.json` + `config.zip` + `plugins.zip`，manifest 记录每个 artifact 的 SHA-256 与整体快照 id；
上传时 artifact 先传、manifest 最后传，下载时先校验再落盘。

- 形态：bundle + Host 插件 + 设置页（client 半）
- 可见性：公开仓库 · MIT 许可证

## 加载方式

加载方式：常驻（理由：UI 类 + 后台同步——设置页与定时同步，零工具；同步要进程常驻才会跑）

本插件**不注册任何工具**，只有设置页、后台自动同步与一条 Host RPC 通道，所以对模型上下文零开销；
常驻是它唯一可行的形态（同步要随进程活着才会发生）。

## 功能

- **配置与插件一起同步**：profile 的 `package.json` / `cordis.patch.yml` / `cordis.yml` /
  `pnpm-lock.yaml` / `pnpm-workspace.yaml`，home 的 `cordis.patch.yml` / `settings.yaml` /
  `settings.json` / `.credentials.yaml`，以及所有 `link:` / `file:` 本地插件包的源码目录。
- **不同步会话**：`sessions/`、`attachments/`、`cache/`、日志、`.anonymous-user-id` 等一律不碰。
- **WebDAV 服务商预设**：坚果云（Jianguo Cloud / Nutstore）、Nextcloud、群晖（Synology）与自定义地址。
- **手动上传 / 下载**：设置页一键「上传到云端」「从云端下载」，下载前自动备份本地将被覆盖的文件。
- **自动同步**：开启后，profile 配置或 home 配置文件（含 `$DSH_HOME/cordis.patch.yml`）变化约 1.5 秒后自动上传（同一内容不会重复上传）。
- **多套配置**：「同步配置名」用于在同一 WebDAV 上并存多套快照（例如 `default`、`work`）。
- **密码不进配置文件**：WebDAV 密码保存在 DSH 凭据库（凭据引用 `DSH_WEBDAV_SYNC_PASSWORD`），
  不写进 `cordis.patch.yml`。
- **环境整合包（EXE）**：设置页可导出完整包与脱敏分享包。完整包含 `.credentials.yaml`，只供自己恢复；
  脱敏包剔除凭据、敏感字段、配置文件里的邮箱与本机路径，可分享给朋友。
- **自恢复引导器**：EXE 在 Windows 10/11 x64 上无需预装 DSH 或 Node 即可运行；自动检测已安装的
  DSH 与版本，负责安装/覆盖询问、配置与插件恢复、依赖安装，最后启动 DSH。

## 安装

插件目录需要能被 DSH profile 解析。任选一种：

**方式一：`plugin_manager` 安装本地目录**（推荐，DSH 会处理 link 与 profile 清单）

```text
plugin_manager install_bundle <本仓库目录的绝对路径>
```

**方式二：手动 link**

1. 在 profile 的 `package.json` 的 `dependencies` 里加 `"dsh-env-sync": "link:<本仓库绝对路径>"`，
   并把 `dsh-env-sync` 加进 `dsh.profile.bundles`；
2. 在 profile 目录运行一次 `pnpm install`；
3. 重启 DSH。

本插件有一个运行时依赖 `@deepseek-ai/schemastery`（声明 `Config` schema 用），**装上插件后需要在插件
目录执行一次依赖安装**：

```bash
npm install     # 或 pnpm install
```

装好后打开「设置 → 插件」，应能看到「环境同步与整合包」组合包卡片；进入该卡片，在组件行
`env-sync` 上点「配置」进入设置页。

## 生效方式

| 改了什么 | 怎么生效 |
|---|---|
| 设置页里的地址 / 账号 / 密码引用 / 超时 / 自动同步开关 | 下一次操作或下一个自动同步周期即按新值工作（Host 每次现读配置） |
| Host 半（`index.js`、`lib/**`、`cordis.patch.yml`） | **重启 DSH 应用**（插件模块被 Loader 缓存）；根 `cordis.patch.yml` 还改了行结构，更必须重启 |
| 浏览器半（`client.js`） | 桌面版按 **F12** 打开 DevTools，在 Console 执行 `location.reload()`（只重载渲染进程，不中断会话/子代理）；`dsh web` 直接刷新页面 |
| 环境整合包导出 | 点击导出后立即生成 EXE；修改导出目录字段并保存后，下一次导出即按新目录写入 |

重启会 dispose 正在跑的子代理（那一轮以 aborted/disposed 收场、不产生完成通知），重启前先确认没有在跑的回合。

## 配置

设置页：**设置 → 插件 → 环境同步与整合包 → 组件行 `env-sync` → 配置**。页面注册在官方插件页的
`plugins.row.config` 槽位（key 为 `dsh-env-sync#env-sync`），按本包导出的 schemastery
`Config` 字段自定义绘制（Host 已关闭自动生成页）。也可以直接改 `cordis.patch.yml`：

| 字段 | 默认 | 含义 |
|---|---|---|
| `provider` | `webdav` | 同步方式；当前只有 WebDAV |
| `providerPreset` | `custom` | 服务商预设：`jianguoyun` / `nextcloud` / `synology` / `custom` |
| `baseUrl` | 空 | WebDAV 服务器地址（含路径，例如 `https://dav.jianguoyun.com/dav/`） |
| `username` | 空 | WebDAV 账户 |
| `passwordRef` | `DSH_WEBDAV_SYNC_PASSWORD` | 密码的**凭据引用名**（不是密码本身，密码存凭据库） |
| `remoteRoot` | `dsh-sync` | 远程根目录，可写多级（如 `backup/dsh`） |
| `syncProfile` | `default` | 同步配置名：同一 WebDAV 上可并存多套快照 |
| `autoSync` | `true` | 配置变化后自动上传 |
| `syncCredentials` | `true` | 是否把 `.credentials.yaml`（含 API 密钥）一起同步 |
| `timeoutMs` | `30000` | HTTP 超时（毫秒，最小 1000） |
| `maxArtifactBytes` | `134217728`（128 MiB） | 单个 artifact 的下载上限（字节）；旧默认 64 MiB 自动跟随新默认 |
| `maxPluginBytes` | `134217728`（128 MiB） | 插件包**原始文件**总大小上限（字节）；WebDAV 同步与整合包导出共用；旧默认 20 MiB 自动跟随新默认 |
| `maxPluginFiles` | `10000` | 插件包文件数上限；与 `maxPluginBytes` 分开配置 |
| `backupKeep` | `5` | 本地下载备份保留份数 |
| `exportDir` | 空 | 环境整合包导出目录；留空 = `$DSH_HOME/webdav-sync/exports`，`~` 或相对路径相对用户主目录 |

配置步骤：

1. **服务商**：选坚果云会自动填入 `https://dav.jianguoyun.com/dav/`；Nextcloud / 群晖会填占位模板，
   改成自己的地址即可；自定义则完全手填。
2. **WebDAV 服务器地址**：必须指向可写的 WebDAV 目录。
3. **WebDAV 账户 / 密码**：坚果云请在网页端「账户信息 → 安全选项 → 第三方应用管理」生成
   **第三方应用密码**，**不要填登录密码**。密码保存在 DSH 凭据库中；输入后点表单的「保存」即写入。
4. **远程根目录 / 同步配置名**：默认 `dsh-sync` / `default`，不同名字对应远端不同目录。
5. **自动同步**：默认开启。
6. 依次点「测试连接」→「上传到云端」。换设备时点「从云端下载」，**重启 DSH 后生效**。

插件包上限说明：默认允许 128 MiB 原始文件 / 10,000 个文件（`maxPluginFiles` 可配；压缩后的 `plugins.zip` 另受
`maxArtifactBytes` 下载上限约束），足够覆盖本地源码 + 测试文件的多个插件仓库。旧版本按行
覆盖写进 profile patch 的旧默认 `maxPluginBytes: 20971520` 与 `maxArtifactBytes: 67108864`
会被视作遗留默认并自动按 128 MiB 生效；如需更小限额，请在 `cordis.patch.yml` 显式写入其它数值
（不要写旧默认值）。自动同步在插件加载后约 1.5 秒也会检查一次，失败后重启无需等满轮询间隔。
设置页「状态」区会显示当前生效的插件包上限；最近一次同步成功或主动跳过时旧的失败提示会被清除。

## 同步了什么

| 内容 | 是否同步 | 说明 |
| --- | --- | --- |
| `$DSH_HOME/cordis.patch.yml` | ✅（存在才同步） | home 级用户补丁层；**优先于 profile 的 `cordis.patch.yml`**，见下一节 |
| `$DSH_HOME/profiles/<profile>/package.json` | ✅ | 插件依赖与 bundle 清单 |
| `$DSH_HOME/profiles/<profile>/cordis.patch.yml` | ✅ | 用户补丁层（模型、插件配置等） |
| `$DSH_HOME/profiles/<profile>/cordis.yml` | ✅ | profile 根配置 |
| `$DSH_HOME/profiles/<profile>/pnpm-lock.yaml`、`pnpm-workspace.yaml` | ✅ | 依赖锁定 |
| `$DSH_HOME/.credentials.yaml` | ✅（默认，可关） | **含 API 密钥等凭据**，见「安全须知」 |
| `$DSH_HOME/settings.yaml`、`settings.json` | ✅（存在才同步） | 全局设置 |
| profile 里 `link:` / `file:` 的本地插件包 | ✅ | 源码目录（排除 `node_modules/`、`.git/`、`.scratch/`、`*.log`） |
| `sessions/`、`attachments/`、`cache/`、`logs/` | ❌ | 会话与缓存，不同步 |
| `.plugin-manager/`、`node_modules/`、`dsh-runtimes/`、`storages/`、`.anonymous-user-id` | ❌ | 本机运行时 / 安装产物 / 设备身份 |
| registry 安装的插件源码 | ❌ | 只同步 profile 清单与 lockfile，重装即可 |

### home 级配置层与优先级

`$DSH_HOME/cordis.patch.yml` 是 profile-boot 读取的机器本地配置层（同一台机器上的所有
profile 共享）。启动时的补丁应用顺序是：

1. profile manifest 里 `dsh.profile.bundles` 各组合包的 patch；
2. profile 自己的 `cordis.patch.yml`；
3. **`$DSH_HOME/cordis.patch.yml`**；
4. 命令行 `--patch` 覆盖层（若有）。

后面的层优先：对同一配置行，home 层会**整行替换** profile 层的 `config`（patch 不做深合并；也可以
插入新行）。因此：

- 下载云端快照会覆盖本机整份 `$DSH_HOME/cordis.patch.yml`。其它设备写入的 home 层会影响本机
  **所有** profile，并可能压过本机 profile 自己的 override。
- 本机特有的行（本机路径、仅某台机器可用的 provider/账号/插件配置）如果写进 home 层，会随快照
  同步到别的机器。
- 多台设备同时改配置时以「最后上传者」为准（自动同步只上传，不自动下载；手动下载覆盖本地），
  不会合并。需要保留的本地差异请先备份，或不要把机器特定配置放进 home 层。
- 下载前会先把将被覆盖的文件备份到 `$DSH_HOME/webdav-sync/backups/<时间戳>/`（含
  `home/cordis.patch.yml`）；下载后重启 DSH 生效。要回滚，就把备份里的 `home/cordis.patch.yml` /
  `profile/...` 原样复制回对应位置，再重启 DSH。
- 同步范围严格限定为 `$DSH_HOME` 根下的这个单文件：其它 home 路径（`cordis.yml`、子目录里的
  `cordis.patch.yml`、`sessions/` 等）既不采集也不允许远端写回。zip 条目仍经过路径规范化与
  `realpath` 根校验，`..`、绝对路径、junction/symlink 逃逸都会被拒绝。

## 环境整合包（EXE）

设置页底部「环境整合包（EXE）」区提供两个导出动作和一个导出目录输入框（对应配置 `exportDir`）：

| 导出动作 | 文件 | 内容 | 用途 |
|---|---|---|---|
| 导出脱敏整合包（可分享） | `dsh-env-share-<时间>-<profile>.exe` | 去掉凭据、敏感字段、配置文件邮箱、本机路径与敏感文件 | 给朋友分享；对方恢复后自行登录 / 填 API 密钥 |
| 导出完整整合包（含凭据） | `dsh-env-full-<时间>-<profile>.exe` | 含 `.credentials.yaml` 与原始插件文件 | 只给自己迁移 / 快速恢复，**不要分享** |

导出完成后界面显示文件路径、大小与脱敏计数；「在文件夹中显示」会定位到最近一次导出的 EXE。
导出不需要配置 WebDAV，也不会上传任何内容。

### 引导器在目标机上做什么

EXE 由一个小型 C# 引导器 + `payload.zip` + 校验尾部组成；引导器只依赖 Windows 自带的 .NET Framework 4.x。

1. **校验载荷**：读取自身尾部，校验 `payload.zip` 的 SHA-256；任何字节被篡改都会拒绝运行。
   载荷内还带有 manifest、`config.zip`、`plugins.zip` 的 SHA-256，恢复引擎会再次校验。
2. **检测 DSH**：查注册表卸载项与默认安装目录（`%LOCALAPPDATA%\Programs\DeepSeek Harness` 等），
   读取安装版本；不依赖目标机已有 Node。
3. **未安装 DSH → 先安装**：下载整合包对应版本的官方桌面端安装包并静默安装（`/S`）。
   导出时若从官方稳定通道取到了该版本清单，会记录 URL 与 SHA-512 并在目标机校验；
   否则目标机运行时会再尝试读取官方清单，仍取不到哈希时给出提示后按版本化 URL 下载。
   安装后重新检测版本，必须等于整合包记录的 DSH 版本。
4. **版本不一致 → 询问是否覆盖**：弹窗说明已安装版本与整合包版本，提供三个选择：
   - **是**：覆盖安装为整合包对应版本（静默 `/S`，已有安装目录时带 `/D=<原目录>`），再恢复插件与配置；
   - **否**：保留现有 DSH 版本，继续恢复插件与配置（可能因版本差异导致部分插件不兼容）；
   - **取消**：退出，不改任何东西。
5. **版本匹配的已安装 DSH → 不重装**：直接进入恢复流程。
6. **恢复前要求 DSH 已退出**：检测到 `DeepSeek Harness` 进程会提示先完全退出（含托盘），避免运行时改 profile；
   静默模式下直接失败退出，不会强杀用户进程。
7. **恢复配置与插件**：
   - 配置写回 `$DSH_HOME`（home 级文件与 `profiles/desktop/`）；被覆盖的文件先备份到
     `$DSH_HOME/webdav-sync/backups/<时间戳>/`（同时应用 `backupKeep`）。
   - 整合包里的本地插件统一落到 `<DSH_HOME>/profiles/desktop/plugins/<包名>/`，profile 依赖改写为
     `link:./plugins/<包名>`；**不会覆盖来源机 / 目标机原有的插件源码目录**。
   - 用 DSH 自带的 Node + pnpm 在 profile 与每个恢复的插件目录执行 `pnpm install`，把依赖装齐。
   - 恢复结果写到 `$DSH_HOME/webdav-sync/last-pack-restore.json`（引导器也在解包目录保留一份）。
8. **启动 DSH**：恢复成功后启动 `DeepSeek Harness.exe`（`--no-launch` 可关闭）。脱敏包会提醒补填密钥。

### 引导器命令行选项

双击即为完整交互流程；自动化 / 排障可加参数：

| 选项 | 作用 |
|---|---|
| `--silent` | 无弹窗；版本不一致时默认保留现有 DSH（等价 `--no`），DSH 运行中则失败退出 |
| `--yes` / `--no` | 版本不一致时直接选择覆盖安装 / 保留现有版本并继续恢复 |
| `--dry-run` | 只输出 `installed`、`installedVersion`、`action`、`overwrite` 等检测与决策，不下载、不安装、不写 DSH_HOME |
| `--installer <exe>` | 使用本地官方 DSH 安装包（离线或由管理员预先下载），不联网下载 |
| `--dsh-home <dir>` | 指定目标 DSH_HOME（默认环境变量 `DSH_HOME` 或 `%USERPROFILE%\.dsh`） |
| `--workdir <dir>` | 固定解包目录并在结束后保留（默认临时目录，结束后清理） |
| `--extract <dir>` | 仅校验并解包 payload 到指定目录 |
| `--node <exe>` | 指定执行恢复引擎的 Node |
| `--no-launch` | 恢复后不启动 DSH |
| `--skip-process-check` | 跳过「DSH 正在运行」检测 |
| `--help` | 显示帮助 |

### 脱敏范围

脱敏导出（`sanitized`）只影响分享包；完整包保持原样（除移除无法归档的本地依赖声明外）。

- **整文件剔除**：
  - `home/.credentials.yaml`（DSH 凭据库，含 API 密钥与 WebDAV 密码）；
  - 插件包里的 `.env` / `.env.*`（`.env.example`、`.env.sample`、`.env.template` 保留）、
    `.credentials*`、`credentials.*`、`secrets.*`、`auth.json`、`cookies.json`、`.npmrc`、`.netrc`、
    `.git-credentials`、`.pypirc`、`.ssh/` / `.gnupg/` / `.aws/` 目录、`*.pem` / `*.key` / `*.p12` /
    `*.pfx` / `*.jks` / `*.keystore` / `*.ppk`、`id_rsa*` / `id_ed25519*` 等。
- **配置字段脱敏**：`cordis.patch.yml` / `cordis.yml` / `settings.yaml` / 插件 JSON 配置中的
  `password`、`passwd`、`secret`、`token`、`apiKey`、`api_key`、`accessKey`、`privateKey`、
  `clientSecret`、`authorization`、`credentials`、`cookie` 等字段的值替换为 `REDACTED`；
  依赖映射里的包名（如 `jsonwebtoken`）与 `passwordRef` / `syncCredentials` / `maxTokens` 不误伤。
  YAML 敏感键下的整个子块会被替换；`Authorization: Bearer …` 等内联写法同步脱敏。
- **高置信度令牌**：`sk-…`、`ghp_…` / `github_pat_…`、`glpat-…`、`npm_…`、Slack `xox…`、Google `AIza…`、
  AWS `AKIA…`/`ASIA…`、HuggingFace `hf_…`、DigitalOcean `dop_v1_…`、JWT、`Bearer <token>`、
  URL 里的 `user:password@`、PEM 私钥块，在插件源码 / 文档 / 配置中统一替换。
- **配置类文件里的邮箱与用户路径**：邮箱替换为 `REDACTED_EMAIL`；`C:\Users\<用户名>`、`/home/<用户名>`、
  `/Users/<用户名>` 替换为 `REDACTED_USER`。
- **路径与设备中性化**：manifest 设备名改为 `Shared Pack`；`_plugins.json` 的 `originalDir` 清空；
  profile `package.json` 中的本地插件依赖改写为 `link:./plugins/<包名>`，无法归档的本地依赖与 bundles 条目被移除。

**脱敏边界（如实说明）**：

- 插件源码与文档只做高置信度令牌替换与配置类 JSON/YAML 的字段脱敏；README / 注释里的普通邮箱、
  自述文字不会改写；二进制文件不扫描内容（敏感文件名仍剔除）。
- 若插件把秘密塞在非敏感字段名（例如名为 `note` 的字段里放明文口令），导出端无法可靠识别；
  分享前请自行检查插件源码，或用完整包之外的方式确认。
- 脱敏包不包含 API 密钥、WebDAV 密码、登录态；朋友恢复后需自行登录并在设置页补填凭据。

### 安装包来源与限制

- **目标机网络**：没有 DSH 的机器需要能访问 `download.deepseek.com` 下载官方安装包
  （约 313 MB）；离线时用 `--installer <本地安装包>`。恢复插件依赖需要能访问 npm registry
  （或目标机已有 pnpm store 缓存）。
- **仅 Windows x64**：EXE 在 Windows 10/11 x64 上构建与运行；其他平台可使用设置页的「从云端下载」
  或手动迁移。
- **未签名**：导出的 EXE 由本插件现场编译，没有代码签名证书，Windows SmartScreen 可能提示；
  请只运行自己或可信来源生成的整合包。
- **覆盖安装的影响**：覆盖安装会替换 DSH 程序文件；DSH 的用户数据与会话在 `$DSH_HOME`，
  本插件不删除会话/附件/缓存。是否覆盖由用户在弹窗中决定；拒绝覆盖时保留现有 DSH，但旧版本
  可能无法加载来自较新版本的插件/配置。
- **恢复会覆盖同名配置**：目标 profile 的 `package.json`、`cordis.patch.yml`、`cordis.yml`、
  锁文件与 home 配置会被整合包内容替换（原文件在 `webdav-sync/backups/` 中留备份）。
- **不打包 DSH 安装器**：EXE 只带配置、插件与恢复引擎，DSH 安装包按需下载或由 `--installer` 指定。

## 工作原理

远端目录（`{服务器地址}/{远程根目录}/v1/{同步配置名}/`）：

```text
manifest.json     # 最后上传；记录 artifact 的 sha256/大小与 snapshotId
config.zip        # 配置快照（profile/... 与 home/... 两个前缀）
plugins.zip       # 插件包快照（<包名>/... + _plugins.json 记录原路径）
```

- **快照 id**：`sha256("config.zip:<sha>|plugins.zip:<sha>")`。zip 打包是确定性的（固定条目时间、
  排序），所以同样的内容在任何机器上重建都会得到同一个 id —— 自动同步靠它判断「本地是否真的变了」。
- **上传顺序**：`config.zip` → `plugins.zip` → `manifest.json`。下载方只认 manifest，所以不会读到
  半新半旧的状态。
- **下载流程**：读 manifest → 校验协议版本 → 下载两个 zip → 逐个校验大小与 SHA-256 → 解包 →
  备份将被覆盖的本地文件到 `$DSH_HOME/webdav-sync/backups/<时间戳>/` → 原子写入 → 记录状态。
- **插件恢复位置**：优先写回快照里记录的原路径；原路径不可用（换机器 / 盘符不存在）时写到
  `<profile>/plugins/<包名>`，并把 profile `package.json` 的依赖改写为 `link:./plugins/<包名>`
  （此时需要重启 DSH 并重新安装依赖）。
- **状态文件**：`$DSH_HOME/webdav-sync/state.json`（上次同步时间、成功动作、错误、快照 id）。

## 安全须知

- 默认会把 `.credentials.yaml` 一起同步（否则换机后所有 API 密钥都要重填）。它包含**明文凭据**，
  WebDAV 服务端可以看到。如果你的 WebDAV 服务不可信，请把 `syncCredentials` 设为 `false`。
- WebDAV 密码存在 DSH 凭据库（`.credentials.yaml`）中，**不会**写进 profile 的 `cordis.patch.yml`，
  也不会出现在日志里。注意它仍会随 `syncCredentials` 被同步到云端（这是「配置」的一部分）。
- 下载会覆盖本地配置；下载前会自动备份，备份目录见上。**重启 DSH 后生效。**
- **下载端有路径防护**：
  - 只允许恢复白名单内的配置文件（profile 的 5 个配置文件，home 的 `.credentials.yaml` /
    `settings.yaml` / `settings.json` / `cordis.patch.yml`）；home 只认这 4 个单层文件名，`home/cordis.yml`、
    `home/子目录/...` 等其它路径一律忽略并记 warning；zip 里其它路径（`sessions/`、`node_modules/` 等）同样忽略。
  - 目标父目录用 `realpath` 做二次校验，Windows junction / symlink 无法把写入引出目标根。
  - 插件包写回位置**只信「下载前」本地 profile 的依赖声明**（`link:` / `file:`），远端快照里的
    `package.json` 与 `_plugins.json` 都不能决定写入位置；系统目录与用户敏感目录（桌面 / 文档 /
    下载 / 启动项等）一律拒绝，无法写回时回退到 `<profile>/plugins/<包名>` 并改写依赖。
  - 拒绝含 `:`（ADS）、以 `.` / 空格结尾、以及 Windows 保留设备名（`CON` / `NUL` 等）的 zip 条目名。
  - 本机 `syncCredentials: false` 时，下载会忽略远端快照里的 `.credentials.yaml`，不会覆盖本地凭据。
- 上传前会先读远端 `manifest.json`：协议版本不兼容时**拒绝覆盖**并给出提示。
- 建议使用 WebDAV 的专用应用密码（坚果云等），不要使用主账号密码。
- **完整整合包包含 `.credentials.yaml` 等明文凭据**，只用于自己恢复；给朋友请使用「导出脱敏整合包」。
  脱敏包的识别边界见上面「环境整合包（EXE）→ 脱敏边界」，不要把未检查过的第三方插件源码当成绝对安全。
- 导出的 EXE 未做代码签名；`sha256` 会在导出结果和状态里给出，接收方可自行核对来源。

## 限制与已知问题

- **下载后需要重启 DSH 才生效**：下载恢复的配置（含 `$DSH_HOME/cordis.patch.yml`）在启动时读取，
  运行中的进程不会重读被覆盖的配置文件（即使 DSH 开启 HMR，跨机恢复也可能同时改变插件/行结构，
  统一按重启生效）。
- **自动同步只上传、不自动下载**：多台设备同时改配置时以「最后上传者」为准，不会合并。
  要拉取另一台设备的改动，请手动点「从云端下载」。
- **只监听 profile 与 home 配置的变化**（home 里包含 `cordis.patch.yml` 与其它已同步的 home 配置文件）：`link:` 插件包的源码目录可能在本机其他位置，且 Windows 的
  `fs.watch` 不跟随 junction / 符号链接，这类改动不会即时触发自动同步，最多等 60 秒兜底轮询，
  或手动点「上传到云端」。
- **跨机器恢复插件包**：若原插件目录不存在（换机器 / 换盘符），插件会回退到
  `<profile>/plugins/<包名>`，依赖改写成 `link:./plugins/<包名>`。此时**还要在目标机器上装一次依赖**，
  否则插件管理器会显示「包不可用 / cannot resolve profile bundle」：

  ```powershell
  # 1) 建立 profile 的依赖链接（DSH 自带 pnpm，无需另装）
  & "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop install

  # 2) 给每个恢复到 profile 内的插件装它自己的依赖（例如需要 schemastery 的插件）
  Get-ChildItem "$env:USERPROFILE\.dsh\profiles\desktop\plugins" -Directory | ForEach-Object {
    Push-Location $_.FullName; npm install; Pop-Location
  }
  ```

  然后重启 DSH。下载结果里也会显示第一条命令（`requiresInstall` / `installHint`），设置页会把它
  直接写在成功提示里。
- **同一时刻只允许一个同步动作**（上传 / 下载 / 测试 / 自动同步互斥）。
- **解压上限独立于下载上限**：zip 解压有固定的单条目 / 总量上限（防压缩炸弹），调大
  `maxArtifactBytes` 不会放大解压上限。
- 远端协议版本不匹配时会明确报错，不会覆盖。
- 坚果云等部分服务对顶层目录删除有限制；本插件不会删除远端目录，只覆盖三个文件。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 提示「没有找到 WebDAV 密码」 | 设置页密码框输入后点「保存」写进凭据库；或设置环境变量 `DSH_WEBDAV_SYNC_PASSWORD` |
| 401 / 403 | 坚果云请用「第三方应用密码」；确认地址在 `/dav/` 下且可写 |
| MKCOL 409 / 顶层目录创建失败 | 在 WebDAV 网页端手动创建「远程根目录」后重试 |
| 下载后界面没变化 | 重启 DSH |
| 插件列表里出现「异常 / 包不可用」（跨机恢复后） | 见「跨机器恢复插件包」：先在目标机器跑 `dsh plugin --profile <profile> install`，再给 `<profile>/plugins/*` 里的插件各跑一次 `npm install`，然后重启 |
| 想回滚一次下载 | 把 `$DSH_HOME/webdav-sync/backups/<时间戳>/` 里的文件复制回去 |
| 配置文件写坏了 | 同上，或从备份目录恢复后重启 |

## 图标

包根 `icon.svg`（36×36、透明底、官方 artwork 调色板）在插件页卡片、详情页头图与「包含的组件」行生效
（`package.json` 的 `"icon": "./icon.svg"`）。client 半还把同一份字节以 data URI 登记进
`globalThis.__DSH_PLUGIN_ITEM_ARTWORK__['env-sync']`，以兼容查询该注册表的插件页实现；官方插件页的
卡片/行图标由包根 `icon.svg` 提供。

改图标的顺序：改 `icon.svg` → `node <devkit>/scripts/embed-plugin-artwork.mjs .`（同步 `client.js` 的
`ITEM_ARTWORK_URI`）→ 跑本包测试。图标规范见 dsh-plugin-devkit 的 skill
`dsh-plugin-development/references/icon-design-language.md`。

## 开发

```bash
# 单元测试 + 端到端测试（本地 mock WebDAV，不联网）
node --test

# 语法检查
node --check index.js
node --check client.js
```

开发经验与可迁移教训见 [docs/LESSONS.md](docs/LESSONS.md)。

目录结构：

```text
dsh-env-sync/
├── index.js            # Host 半：Config、同步编排、RPC 通道、自动同步
├── client.js           # 浏览器半：设置页（手写 ModuleLoader bundle）
├── bootstrap/
│   └── restore-launcher.cs # EXE 引导器源码（导出时用 .NET Framework csc.exe 现场编译）
├── lib/
│   ├── zip.mjs         # 确定性 ZIP 读写（store/deflate，CRC32，UTF-8 文件名）
│   ├── webdav.mjs      # fetch 实现的 WebDAV 客户端（PROPFIND/MKCOL/PUT/GET/HEAD）
│   ├── snapshot.mjs    # manifest、sha256、snapshotId、zip 打包
│   ├── apply.mjs       # 把快照写回本地（备份、路径遍历防护、原子写）
│   ├── sanitize.mjs    # 脱敏导出：字段 / 令牌 / 邮箱 / 用户路径 / 敏感文件规则
│   ├── export.mjs      # 整合包构建：payload、pack.meta、引导器编译、自解压 EXE 拼接与校验
│   ├── restore-core.mjs # 离线恢复引擎：校验、写回、统一插件目录、pnpm 安装
│   └── restore-cli.mjs # 恢复引擎命令行入口（打进 payload，由引导器调用）
├── cordis.patch.yml    # Loader 补丁：插入本插件的行
├── locale/{zh,en}.json # 插件卡片标题/描述
└── test/               # node --test 用例（含本地 mock WebDAV 的 e2e）
```

运行时要求：Node ≥ 20（`engines` 声明）。

## 仓库

- 仓库：<https://github.com/lldwb/dsh-env-sync>（**公开**，MIT 许可证）
- 问题反馈：<https://github.com/lldwb/dsh-env-sync/issues>
- 变更历史见 [CHANGELOG.md](CHANGELOG.md)

参考项目：[cc-switch](https://github.com/farion1231/cc-switch)（WebDAV 同步协议与设置页交互的灵感来源）。
