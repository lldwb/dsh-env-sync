/**
 * 离线恢复引擎（被打进整合包 payload，由引导器用 DSH 自带的 Node 运行）。
 *
 * 它不依赖任何 npm 包：只 import 同目录的 `apply.mjs` / `snapshot.mjs` / `zip.mjs`。
 * 职责：
 *   1. 校验 payload 的 pack.json、manifest、config.zip、plugins.zip 的哈希与格式；
 *   2. 把配置写回 `$DSH_HOME`（备份已有文件），把归档插件统一恢复到
 *      `<profile>/plugins/<包名>` 并改写 profile 依赖为相对 link（不覆盖来源机的插件源码仓库）；
 *   3. 用 DSH 自带的 pnpm 安装 profile 依赖与各插件目录依赖（node_modules 不入包）；
 *   4. 写 `$DSH_HOME/webdav-sync/last-pack-restore.json` 结果，供排查与界面展示。
 *
 * 恢复目标 profile 默认是 `desktop`（桌面版 DSH 固定使用它），与来源 profile 名无关。
 *
 * @module dsh-webdav-sync/lib/restore-core
 */

import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';

import { applySnapshot, readPluginList, writeFileAtomic } from './apply.mjs';
import { parseManifest, sha256Hex, verifyArtifact } from './snapshot.mjs';
import { zipRead } from './zip.mjs';

/** 整合包格式标识（与 lib/export.mjs 保持一致；引擎被单独打包，不能 import export.mjs）。 */
export const PACK_FORMAT = 'dsh-env-pack';
export const PACK_FORMAT_VERSION = 1;
export const MODE_FULL = 'full';
export const MODE_SANITIZED = 'sanitized';
/** 单次 pnpm install 的超时（毫秒）。 */
export const PNPM_INSTALL_TIMEOUT_MS = 300_000;
/** 状态输出文件（位于 `$DSH_HOME/webdav-sync/`）。 */
export const LAST_RESTORE_FILE = 'last-pack-restore.json';

/** 带稳定错误码和阶段的恢复错误。 */
export class RestoreError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {string} stage
   */
  constructor(message, code, stage) {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
    this.stage = stage;
  }
}

/** 校验 profile 名，拒绝路径分隔符与 `..`。 */
export function validateProfileName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(name) || name.includes('..')) {
    throw new RestoreError(`profile 名不合法：${JSON.stringify(raw)}`, 'RESTORE_BAD_PROFILE', 'validate');
  }
  return name;
}

/** 默认的 DSH 用户主目录。 */
export function resolveRestoreDshHome(env = process.env, homeDir = process.env.USERPROFILE || process.env.HOME) {
  const fromEnv = env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return path.resolve(fromEnv.trim());
  return path.join(homeDir || '.', '.dsh');
}

/** 找到 DSH 自带的 Node 与 pnpm（按 rc.5 的实际安装布局，并兼容旧布局）。 */
export function resolveRestoreToolchain(input = {}) {
  if (input.toolchain?.nodeExe && input.toolchain?.pnpmMjs) {
    return { ...input.toolchain, kind: input.toolchain.kind ?? 'provided' };
  }
  const root = typeof input.dshInstallRoot === 'string' ? path.resolve(input.dshInstallRoot) : '';
  const isWindows = process.platform === 'win32';
  const nodeRel = path.join('dependencies', 'node', 'bin', isWindows ? 'node.exe' : 'node');
  const pnpmRel = path.join('dependencies', 'pnpm', 'bin', 'pnpm.mjs');
  const runtimeRoots = [];
  if (root.length > 0) {
    runtimeRoots.push(path.join(root, 'resources', 'runtime', 'primary-runtime'));
    runtimeRoots.push(path.join(root, 'resources', 'primary-runtime'));
  }
  if (typeof process.env.DSH_PRIMARY_RUNTIME === 'string' && process.env.DSH_PRIMARY_RUNTIME.length > 0) {
    runtimeRoots.push(process.env.DSH_PRIMARY_RUNTIME);
  }
  for (const runtimeRoot of runtimeRoots) {
    const nodeExe = path.join(runtimeRoot, nodeRel);
    const pnpmMjs = path.join(runtimeRoot, pnpmRel);
    if (existsSync(nodeExe) && existsSync(pnpmMjs)) {
      return { nodeExe, pnpmMjs, kind: 'bundled-node' };
    }
  }
  if (root.length > 0) {
    const electron = path.join(root, 'DeepSeek Harness.exe');
    for (const runtimeRoot of runtimeRoots) {
      const pnpmMjs = path.join(runtimeRoot, pnpmRel);
      if (existsSync(electron) && existsSync(pnpmMjs)) {
        return { nodeExe: electron, pnpmMjs, kind: 'electron-as-node', env: { ELECTRON_RUN_AS_NODE: '1' } };
      }
    }
  }
  return undefined;
}

/** 读取并校验 payload。 */
export async function loadPackPayload(payloadDir) {
  const dir = path.resolve(payloadDir);
  let pack;
  try {
    pack = JSON.parse(await fs.readFile(path.join(dir, 'pack.json'), 'utf8'));
  } catch (error) {
    throw new RestoreError(`读取 pack.json 失败：${error?.message ?? error}`, 'RESTORE_PACK_UNREADABLE', 'validate');
  }
  if (pack === null || typeof pack !== 'object' || Array.isArray(pack)) {
    throw new RestoreError('pack.json 必须是对象', 'RESTORE_PACK_INVALID', 'validate');
  }
  if (pack.format !== PACK_FORMAT) {
    throw new RestoreError(`整合包格式不匹配：${JSON.stringify(pack.format)}`, 'RESTORE_PACK_INVALID', 'validate');
  }
  if (pack.formatVersion !== PACK_FORMAT_VERSION) {
    throw new RestoreError(`整合包格式版本不兼容：${JSON.stringify(pack.formatVersion)}`, 'RESTORE_PACK_INVALID', 'validate');
  }
  if (pack.mode !== MODE_FULL && pack.mode !== MODE_SANITIZED) {
    throw new RestoreError(`未知的整合包模式：${JSON.stringify(pack.mode)}`, 'RESTORE_PACK_INVALID', 'validate');
  }
  if (typeof pack.dshVersion !== 'string' || pack.dshVersion.trim().length === 0) {
    throw new RestoreError('pack.json 缺少 dshVersion', 'RESTORE_PACK_INVALID', 'validate');
  }
  let manifestBytes;
  let manifest;
  try {
    manifestBytes = new Uint8Array(await fs.readFile(path.join(dir, 'snapshot', 'manifest.json')));
    manifest = parseManifest(manifestBytes);
  } catch (error) {
    throw new RestoreError(`读取或解析 snapshot/manifest.json 失败：${error?.message ?? error}`, 'RESTORE_MANIFEST_INVALID', 'validate');
  }
  const expectedManifestSha = pack.snapshot?.manifestSha256;
  if (typeof expectedManifestSha === 'string' && sha256Hex(manifestBytes) !== expectedManifestSha) {
    throw new RestoreError('snapshot/manifest.json 的 SHA-256 与 pack.json 不一致', 'RESTORE_INTEGRITY_FAILED', 'validate');
  }
  if (typeof pack.snapshot?.snapshotId === 'string' && manifest.snapshotId !== pack.snapshot.snapshotId) {
    throw new RestoreError('快照 ID 与 pack.json 不一致', 'RESTORE_INTEGRITY_FAILED', 'validate');
  }
  const readArtifact = async (name) => {
    const meta = manifest.artifacts[name];
    if (meta === undefined) throw new RestoreError(`manifest 缺少 artifact：${name}`, 'RESTORE_MANIFEST_INVALID', 'validate');
    let bytes;
    try {
      bytes = new Uint8Array(await fs.readFile(path.join(dir, 'snapshot', name)));
    } catch (error) {
      throw new RestoreError(`读取 snapshot/${name} 失败：${error?.message ?? error}`, 'RESTORE_ARTIFACT_MISSING', 'validate');
    }
    try {
      verifyArtifact(bytes, meta);
    } catch (error) {
      throw new RestoreError(`snapshot/${name} 校验失败：${error?.message ?? error}`, 'RESTORE_INTEGRITY_FAILED', 'validate');
    }
    return bytes;
  };
  const configBytes = await readArtifact('config.zip');
  const pluginsBytes = await readArtifact('plugins.zip');
  let configEntries;
  let pluginEntries;
  try {
    configEntries = zipRead(configBytes);
    pluginEntries = zipRead(pluginsBytes);
  } catch (error) {
    throw new RestoreError(`解包失败：${error?.message ?? error}`, 'RESTORE_UNZIP_FAILED', 'validate');
  }
  let pluginList;
  try {
    pluginList = readPluginList(pluginEntries);
  } catch (error) {
    throw new RestoreError(`_plugins.json 无效：${error?.message ?? error}`, 'RESTORE_PLUGIN_LIST_INVALID', 'validate');
  }
  if (!configEntries.some((entry) => entry.name === 'profile/package.json')) {
    throw new RestoreError('整合包缺少 profile/package.json，无法恢复环境', 'RESTORE_PACK_INVALID', 'validate');
  }
  return { dir, pack, manifest, configEntries, pluginEntries, pluginList };
}

/**
 * 确保 profile 具备 Desktop 启动所需的最小文件与 bundles。
 *
 * 出厂 profile 的 `package.json` 由桌面端首次启动时初始化；这里提前恢复到
 * `profiles/desktop`，所以补上 `dsh-desktop-host` 等底座 bundle（顺序与官方一致）。
 */
async function ensureProfileBasics(profileDir, profileName, warnings) {
  const manifestPath = path.join(profileDir, 'package.json');
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw new RestoreError(`恢复后的 profile/package.json 不可读：${error?.message ?? error}`, 'RESTORE_PROFILE_INVALID', 'apply');
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new RestoreError('恢复后的 profile/package.json 不是对象', 'RESTORE_PROFILE_INVALID', 'apply');
  }
  let changed = false;
  if (manifest.dsh === null || typeof manifest.dsh !== 'object' || Array.isArray(manifest.dsh)) {
    manifest.dsh = {};
    changed = true;
  }
  if (manifest.dsh.profile === null || typeof manifest.dsh.profile !== 'object' || Array.isArray(manifest.dsh.profile)) {
    manifest.dsh.profile = {};
    changed = true;
  }
  const bundles = Array.isArray(manifest.dsh.profile.bundles) ? [...manifest.dsh.profile.bundles] : [];
  if (!Array.isArray(manifest.dsh.profile.bundles)) {
    manifest.dsh.profile.bundles = bundles;
    changed = true;
  }
  if (profileName === 'desktop') {
    const required = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host'];
    for (const name of required) {
      if (manifest.dsh.profile.bundles.includes(name)) continue;
      if (name === '@deepseek-ai/dsh-base') {
        manifest.dsh.profile.bundles.unshift(name);
      } else if (name === '@deepseek-ai/dsh-web-app') {
        const baseIndex = manifest.dsh.profile.bundles.indexOf('@deepseek-ai/dsh-base');
        manifest.dsh.profile.bundles.splice(baseIndex >= 0 ? baseIndex + 1 : 0, 0, name);
      } else {
        const webIndex = manifest.dsh.profile.bundles.indexOf('@deepseek-ai/dsh-web-app');
        manifest.dsh.profile.bundles.splice(webIndex >= 0 ? webIndex + 1 : manifest.dsh.profile.bundles.length, 0, name);
      }
      changed = true;
      warnings.push(`profile 的 bundles 缺少 ${name}，已补上以便桌面端启动`);
    }
  }
  if (changed) {
    await writeFileAtomic(manifestPath, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
  }
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  if (!existsSync(patchPath)) {
    await writeFileAtomic(
      patchPath,
      Buffer.from('# Your patch layer for this dsh profile, applied after every bundle layer:\n[]\n', 'utf8'),
    );
    warnings.push('profile 缺少 cordis.patch.yml，已创建空补丁层');
  }
  const rootConfigPath = path.join(profileDir, 'cordis.yml');
  if (!existsSync(rootConfigPath)) {
    await writeFileAtomic(
      rootConfigPath,
      Buffer.from('# dsh profile root — an empty entry list patched by bundle layers and cordis.patch.yml.\n[]\n', 'utf8'),
    );
    warnings.push('profile 缺少 cordis.yml，已创建空根配置');
  }
  const workspacePath = path.join(profileDir, 'pnpm-workspace.yaml');
  if (!existsSync(workspacePath)) {
    await writeFileAtomic(
      workspacePath,
      Buffer.from('packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n', 'utf8'),
    );
    warnings.push('profile 缺少 pnpm-workspace.yaml，已创建默认配置');
  }
  if (!manifest.dsh.profile.bundles.includes('@deepseek-ai/dsh-desktop-host') && profileName === 'desktop') {
    throw new RestoreError('profile 仍未包含 @deepseek-ai/dsh-desktop-host', 'RESTORE_PROFILE_INVALID', 'apply');
  }
}

/**
 * 运行一个子进程并收集输出（带超时）。
 */
function spawnCapture(command, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: -1, output: String(error?.message ?? error) });
      return;
    }
    let output = '';
    const append = (chunk) => {
      output = (output + chunk.toString('utf8')).slice(-4000);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 忽略
      }
    }, options.timeoutMs ?? PNPM_INSTALL_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, output: `${output}\n${error?.message ?? error}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: typeof code === 'number' ? code : -1, output });
    });
  });
}

/**
 * 用 DSH 自带的 pnpm 安装依赖。
 *
 * @param {{toolchain: object, targets: Array<{label: string, dir: string}>, timeoutMs?: number, log?: Function}} options
 */
export async function installRestoredDependencies(options) {
  const { toolchain } = options;
  const results = [];
  for (const target of options.targets) {
    const startedAt = Date.now();
    options.log?.(`安装依赖：${target.label} ...`);
    const env = { ...process.env, ...(toolchain.env ?? {}) };
    const outcome = await spawnCapture(toolchain.nodeExe, [toolchain.pnpmMjs, 'install'], {
      cwd: target.dir,
      env,
      timeoutMs: options.timeoutMs ?? PNPM_INSTALL_TIMEOUT_MS,
    });
    const item = {
      target: target.label,
      dir: target.dir,
      ok: outcome.code === 0,
      code: outcome.code,
      durationMs: Date.now() - startedAt,
      outputTail: outcome.output.slice(-800),
    };
    results.push(item);
    options.log?.(
      `依赖安装 ${target.label}：${item.ok ? `完成（${Math.round(item.durationMs / 1000)}s）` : `失败（退出码 ${outcome.code}）`}`,
    );
  }
  return { attempted: true, ok: results.every((item) => item.ok), results };
}

/**
 * 把整合包恢复进 DSH 环境。
 *
 * @param {{
 *   payloadDir: string,
 *   dshHome: string,
 *   profileName?: string,
 *   dshInstallRoot?: string,
 *   toolchain?: {nodeExe?: string, pnpmMjs?: string, env?: Record<string,string>},
 *   backupKeep?: number,
 *   skipInstall?: boolean,
 *   log?: (line: string) => void,
 * }} input
 * @returns {Promise<object>} 恢复结果（`ok` 表示全流程成功；安装依赖失败会返回 `ok:false` 而非抛出）
 */
export async function restoreEnvironmentPack(input = {}) {
  const log = typeof input.log === 'function' ? input.log : () => {};
  if (typeof input.payloadDir !== 'string' || input.payloadDir.length === 0) {
    throw new RestoreError('缺少 payloadDir', 'RESTORE_BAD_INPUT', 'validate');
  }
  if (typeof input.dshHome !== 'string' || input.dshHome.length === 0) {
    throw new RestoreError('缺少 dshHome', 'RESTORE_BAD_INPUT', 'validate');
  }
  const payloadDir = path.resolve(input.payloadDir);
  const dshHome = path.resolve(input.dshHome);
  const profileName = validateProfileName(input.profileName ?? 'desktop');
  const profileDir = path.join(dshHome, 'profiles', profileName);
  const loaded = await loadPackPayload(payloadDir);
  const { pack, manifest, configEntries, pluginEntries, pluginList } = loaded;
  const sanitized = pack.mode === MODE_SANITIZED;
  const warnings = [];
  log(`校验通过：${sanitized ? '脱敏分享包' : '完整包'}，DSH ${pack.dshVersion}，目标 profile ${profileName}`);

  let applied;
  try {
    applied = await applySnapshot({
      configEntries,
      pluginEntries,
      pluginList,
      // 永远不信任目标机上的原插件路径、也不信包里的 originalDir：归档插件统一落到
      // <profile>/plugins/<name>；这样能恢复插件，又不会覆盖目标机原有源码仓库。
      trustedDependencies: new Map(),
      allowCredentials: !sanitized,
      profileDir,
      dshHome,
      backupsRoot: path.join(dshHome, 'webdav-sync', 'backups'),
      backupKeep: Number.isInteger(input.backupKeep) && input.backupKeep > 0 ? input.backupKeep : 5,
    });
  } catch (error) {
    if (error instanceof RestoreError) throw error;
    throw new RestoreError(`写入配置/插件失败：${error?.message ?? error}`, error?.code ?? 'RESTORE_APPLY_FAILED', 'apply');
  }
  warnings.push(...(applied.warnings ?? []));
  await ensureProfileBasics(profileDir, profileName, warnings);
  log(`已写入 ${applied.written} 个文件（覆盖前备份 ${applied.backedUp} 个），归档插件 ${applied.plugins.length} 个`);

  const pluginDirs = applied.plugins.map((plugin) => plugin.dir).filter((dir) => typeof dir === 'string');
  const install = { attempted: false, ok: true, skipped: false, results: [] };
  if (input.skipInstall === true) {
    install.skipped = true;
    warnings.push('已跳过依赖安装（skipInstall=true），启动 DSH 前需要自行运行 pnpm install');
  } else {
    const toolchain =
      input.toolchain?.nodeExe && input.toolchain?.pnpmMjs
        ? { ...input.toolchain, kind: 'provided' }
        : resolveRestoreToolchain({ dshInstallRoot: input.dshInstallRoot, toolchain: input.toolchain });
    if (toolchain === undefined) {
      install.attempted = false;
      install.ok = false;
      install.error = '未找到 DSH 自带的 Node 与 pnpm（resources/runtime/primary-runtime/...），无法安装依赖';
      warnings.push(install.error);
    } else {
      const targets = [{ label: 'profile', dir: profileDir }];
      for (const plugin of applied.plugins) {
        if (existsSync(path.join(plugin.dir, 'package.json'))) {
          targets.push({ label: `plugin:${plugin.name}`, dir: plugin.dir });
        }
      }
      install.attempted = true;
      const outcome = await installRestoredDependencies({ toolchain, targets, timeoutMs: input.timeoutMs, log });
      install.ok = outcome.ok;
      install.results = outcome.results;
      if (!outcome.ok) {
        const failed = outcome.results.filter((item) => !item.ok).map((item) => item.target);
        warnings.push(`依赖安装失败：${failed.join('、')}（可查看上面的 pnpm 输出，或稍后重新运行整合包）`);
      }
    }
  }
  if (sanitized) warnings.push('脱敏分享包不含 .credentials.yaml 与本机凭据，启动 DSH 后请在设置中重新填写 API 密钥/登录信息');

  const ok = applied.failed.length === 0 && install.ok;
  const stage = !install.ok ? 'install' : applied.failed.length > 0 ? 'apply' : 'done';
  const finishedAt = new Date().toISOString();
  const result = {
    ok,
    stage,
    mode: pack.mode,
    sanitized,
    dshVersion: pack.dshVersion,
    profileName,
    profileDir,
    dshHome,
    backupDir: applied.backupDir,
    backedUp: applied.backedUp,
    written: applied.written,
    plugins: applied.plugins,
    pluginDirs,
    failed: applied.failed,
    install,
    warnings,
    credentialsIncluded: !sanitized,
    redaction: pack.redaction
      ? {
          fields: Number(pack.redaction.fields) || 0,
          patterns: pack.redaction.patterns ?? {},
          removedFiles: Array.isArray(pack.redaction.removedFiles) ? pack.redaction.removedFiles.length : 0,
          removedReasons: pack.redaction.removedReasons ?? {},
        }
      : null,
    snapshotId: manifest.snapshotId,
    finishedAt,
  };
  const statePath = path.join(dshHome, 'webdav-sync', LAST_RESTORE_FILE);
  try {
    await writeFileAtomic(statePath, Buffer.from(`${JSON.stringify(result, null, 2)}\n`, 'utf8'));
  } catch (error) {
    warnings.push(`写入恢复状态文件失败：${error?.message ?? error}`);
  }
  return result;
}
