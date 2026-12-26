/**
 * 环境整合包（EXE）的构建模块。
 *
 * 产物格式（Windows 自解压 exe）：
 *
 * ```text
 * [ 编译出来的 C# 引导器 PE ][ payload.zip ][ 56 字节尾部 ]
 * ```
 *
 * 尾部：32 字节 payload 的 SHA-256 + 8 字节 payload 长度 + 8 字节引导器长度
 * （即 payload 偏移）+ 8 字节 magic `DSHENV01`（均为小端）。
 *
 * `payload.zip` 内含 `pack.meta`（引导器读取的扁平元数据）、`pack.json`（完整清单）、
 * `snapshot/{manifest.json,config.zip,plugins.zip}` 与 `engine/**`（离线恢复引擎，
 * 只用 Node 内置模块运行，不需要安装 npm 依赖）。引导器只负责校验载荷、判断/安装 DSH、
 * 询问版本覆盖，然后把恢复工作交给 DSH 安装包自带的 Node 执行 `engine/restore-cli.mjs`。
 *
 * 引导器不签入仓库：导出时用 Windows 自带的 .NET Framework `csc.exe` 从
 * `bootstrap/restore-launcher.cs` 现场编译（约 1 秒）；产物是单个 exe，可拷给朋友。
 *
 * @module dsh-webdav-sync/lib/export
 */

import { spawnSync } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildManifest, buildZipArtifact, sha256Hex } from './snapshot.mjs';
import {
  SHARED_DEVICE_NAME,
  accumulateFileStats,
  createSanitizeStats,
  decodeTextIfSafe,
  normalizeProfileManifest,
  redactJsonText,
  redactTextContent,
  sanitizePluginFile,
} from './sanitize.mjs';

/** 整合包格式标识。 */
export const PACK_FORMAT = 'dsh-env-pack';
/** 整合包格式版本。 */
export const PACK_FORMAT_VERSION = 1;
/** 完整包：保留凭据和原始配置（仍会重建可移植的依赖声明）。 */
export const EXPORT_MODE_FULL = 'full';
/** 脱敏包：剔除凭据与敏感字段，可分享。 */
export const EXPORT_MODE_SANITIZED = 'sanitized';
/** 自解压 exe 尾部 magic。 */
export const SFX_MAGIC = 'DSHENV01';
/** 自解压 exe 尾部长度：sha256(32) + size(8) + offset(8) + magic(8)。 */
export const SFX_FOOTER_BYTES = 56;
/** 引导器读取的扁平元数据文件名。 */
export const PACK_META_NAME = 'pack.meta';
/** 完整清单文件名。 */
export const PACK_JSON_NAME = 'pack.json';
/** 官方桌面端更新清单。 */
export const OFFICIAL_STABLE_FEED_URL = 'https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml';
/** 官方桌面端安装包固定下载根。 */
export const OFFICIAL_INSTALLER_BASE = 'https://download.deepseek.com/dsh-desk/bin/win-x64';
/** 官方安装包允许的下载域名。 */
export const OFFICIAL_INSTALLER_HOST = 'download.deepseek.com';
/** 引导器源码（相对包根）。 */
export const BOOTSTRAP_SOURCE_PATH = 'bootstrap/restore-launcher.cs';
/** 打进载荷的恢复引擎文件（同目录复制，保持相对 import 不变）。 */
export const ENGINE_FILES = ['apply.mjs', 'snapshot.mjs', 'zip.mjs', 'restore-core.mjs', 'restore-cli.mjs'];

/** 导出/构建整合包时的稳定错误。 */
export class ExportError extends Error {
  /**
   * @param {string} message 面向用户的中文错误。
   * @param {string} code 稳定错误码。
   */
  constructor(message, code) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
  }
}

/** 导出模式是否合法。 */
export function normalizeExportMode(mode) {
  if (mode === EXPORT_MODE_FULL || mode === EXPORT_MODE_SANITIZED) return mode;
  throw new ExportError(`未知的导出模式：${JSON.stringify(mode)}（只支持 full / sanitized）`, 'EXPORT_BAD_MODE');
}

/** 是否是官方允许的安装包 URL。 */
export function isAllowedInstallerUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === OFFICIAL_INSTALLER_HOST;
  } catch {
    return false;
  }
}

/** 根据版本拼官方安装包地址；版本只允许安全字符。 */
export function officialInstallerUrl(version) {
  const text = typeof version === 'string' ? version.trim() : '';
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/u.test(text)) {
    throw new ExportError(`DSH 版本号不合法，无法生成官方安装包地址：${JSON.stringify(version)}`, 'DSH_VERSION_INVALID');
  }
  return `${OFFICIAL_INSTALLER_BASE}/deepseek-harness-${text}-win-x64.exe`;
}

/** 读取 YAML 里的标量；支持 `>-` / `|` 折行值（只覆盖 official feed 的已知形状）。 */
function readYamlScalar(text, key) {
  const pattern = new RegExp(`^${key}:\\s*(.*)$`, 'mu');
  const match = pattern.exec(text);
  if (match === null) return '';
  let value = match[1].trim();
  if (/^[>|][+-]?\d*$/u.test(value)) value = '';
  if (value.length === 0) {
    const lines = text.slice(match.index + match[0].length).split(/\r?\n/u);
    const parts = [];
    for (const line of lines) {
      if (line.trim() === '') continue;
      if (/^\s/u.test(line)) {
        parts.push(line.trim());
      } else {
        break;
      }
    }
    value = parts.join('');
  }
  return value.replace(/^['"]|['"]$/gu, '').trim();
}

/**
 * 解析官方 `stable.yml` 更新清单。
 *
 * @param {string} text
 * @returns {{version: string, url: string, sha512: string, size: number}}
 */
export function parseStableFeed(text) {
  const body = String(text);
  const version = readYamlScalar(body, 'version');
  const url = readYamlScalar(body, 'path') || readYamlScalar(body, 'url');
  const sha512 = readYamlScalar(body, 'sha512');
  const sizeMatch = /^\s*size:\s*(\d+)\s*$/mu.exec(body);
  return {
    version,
    url,
    sha512,
    size: sizeMatch === null ? 0 : Number(sizeMatch[1]),
  };
}

/**
 * 获取某个 DSH 版本对应的安装包元数据。
 *
 * 先读官方稳定通道清单：版本一致时采用清单里的 URL 与 SHA-512（可校验）；
 * 清单读不到或版本不一致时退回版本化 URL（无哈希，引导器会在目标机再尝试取哈希并提示）。
 *
 * @param {string} dshVersion 导出端正在运行的 DSH 版本。
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number, feedUrl?: string}} [options]
 * @returns {Promise<{version: string, url: string, sha512: string, size: number, source: string, verified: boolean, feedVersion?: string, feedError?: string}>}
 */
export async function resolveInstallerInfo(dshVersion, options = {}) {
  const version = typeof dshVersion === 'string' ? dshVersion.trim() : '';
  const fallbackUrl = officialInstallerUrl(version);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 8000;
  const feedUrl = options.feedUrl ?? OFFICIAL_STABLE_FEED_URL;
  if (typeof fetchImpl !== 'function') {
    return { version, url: fallbackUrl, sha512: '', size: 0, source: 'versioned-url', verified: false, feedError: 'no-fetch' };
  }
  try {
    const response = await fetchImpl(feedUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'dsh-webdav-sync/env-pack' },
    });
    if (!response?.ok) throw new Error(`HTTP ${response?.status ?? 'unknown'}`);
    const feed = parseStableFeed(await response.text());
    if (feed.url.length === 0 || !isAllowedInstallerUrl(feed.url)) {
      throw new Error('feed 中的安装包地址不在官方域名下');
    }
    if (feed.version === version && feed.sha512.length > 0) {
      return {
        version,
        url: feed.url,
        sha512: feed.sha512,
        size: feed.size,
        source: 'stable-feed',
        verified: true,
        feedVersion: feed.version,
      };
    }
    return {
      version,
      url: fallbackUrl,
      sha512: '',
      size: 0,
      source: 'versioned-url',
      verified: false,
      feedVersion: feed.version,
      feedError: feed.version === version ? 'feed-sha-missing' : 'version-not-in-stable-feed',
    };
  } catch (error) {
    return {
      version,
      url: fallbackUrl,
      sha512: '',
      size: 0,
      source: 'versioned-url',
      verified: false,
      feedError: error?.message ?? String(error),
    };
  }
}

/** 导出文件名里使用的安全时间戳（UTC）。 */
function exportStamp(now = new Date()) {
  return now.toISOString().replace(/[-:]/gu, '').replace(/\.\d+Z$/u, 'Z').replace('T', '-');
}

/** 生成整合包文件名。 */
export function exportFileName(mode, profileName, now = new Date()) {
  const shortMode = mode === EXPORT_MODE_SANITIZED ? 'share' : 'full';
  const profile = String(profileName ?? 'desktop')
    .replace(/[^A-Za-z0-9_.-]/gu, '-')
    .replace(/^\.+$/u, 'desktop') || 'desktop';
  return `dsh-env-${shortMode}-${exportStamp(now)}-${profile}.exe`;
}

/** 把对象序列化为 pack.meta 的扁平 key=value 文本（引导器免 JSON 解析）。 */
export function serializePackMeta(meta) {
  const order = [
    'format',
    'formatVersion',
    'mode',
    'dshVersion',
    'profileName',
    'installerUrl',
    'installerSha512',
    'installerSize',
  ];
  const lines = [];
  for (const key of order) {
    const raw = meta[key];
    const value = raw === undefined || raw === null ? '' : String(raw);
    lines.push(`${key}=${value.replace(/[\r\n]/gu, '')}`);
  }
  return `${lines.join('\n')}\n`;
}

/** 解析 pack.meta。 */
export function parsePackMeta(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/u)) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    out[line.slice(0, index)] = line.slice(index + 1);
  }
  return out;
}

/**
 * 把原始本地快照整理成导出用的两个 artifact 与 manifest。
 *
 * 完整模式保留凭据与原始插件路径，只做「未归档本地依赖」的移除；
 * 脱敏模式剔除 `.credentials.yaml`、整文件敏感文件与敏感字段，并中性化设备名/插件路径。
 *
 * @param {object} rawSnapshot `buildLocalSnapshot` 的返回值
 * @param {{mode: string, packages?: Array<{name: string, originalDir?: string}>, deviceName: string, dshVersion: string, profileName: string}} options
 * @returns {object}
 */
export function prepareExportArtifacts(rawSnapshot, options) {
  const mode = normalizeExportMode(options.mode);
  const sanitize = mode === EXPORT_MODE_SANITIZED;
  const packages = Array.isArray(options.packages)
    ? options.packages
    : Array.isArray(rawSnapshot.packages)
      ? rawSnapshot.packages
      : [];
  const packageNames = new Set(packages.map((item) => item?.name).filter((name) => typeof name === 'string'));
  const stats = createSanitizeStats();
  const warnings = [...(rawSnapshot.warnings ?? [])];
  const rawConfigFiles = Array.isArray(rawSnapshot.configFiles) ? rawSnapshot.configFiles : [];
  const rawPluginFiles = Array.isArray(rawSnapshot.pluginFiles) ? rawSnapshot.pluginFiles : [];
  const configFiles = [];

  for (const file of rawConfigFiles) {
    const filePath = file.path;
    let bytes = file.bytes instanceof Uint8Array ? file.bytes : Buffer.from(file.bytes);
    if (sanitize && filePath === 'home/.credentials.yaml') {
      stats.removedFiles.push(filePath);
      stats.removedReasons['credential-file'] = (stats.removedReasons['credential-file'] ?? 0) + 1;
      continue;
    }
    if (filePath === 'profile/package.json') {
      const normalized = normalizeProfileManifest(bytes, { packageNames, sanitize });
      warnings.push(...normalized.warnings);
      bytes = normalized.bytes;
      if (sanitize) {
        const fileStats = { fields: 0, patterns: {} };
        const next = redactJsonText(Buffer.from(bytes).toString('utf8'), fileStats, { emails: false });
        accumulateFileStats(stats, filePath, fileStats);
        bytes = Buffer.from(next, 'utf8');
      }
      configFiles.push({ path: filePath, bytes });
      continue;
    }
    if (sanitize) {
      const text = decodeTextIfSafe(bytes);
      if (text !== null) {
        const fileStats = { fields: 0, patterns: {} };
        const next = redactTextContent(text, fileStats, { kind: 'config', fileName: filePath, emails: true });
        accumulateFileStats(stats, filePath, fileStats);
        bytes = Buffer.from(next, 'utf8');
      }
    }
    configFiles.push({ path: filePath, bytes });
  }

  const pluginFiles = [];
  for (const file of rawPluginFiles) {
    const filePath = file.path;
    let bytes = file.bytes instanceof Uint8Array ? file.bytes : Buffer.from(file.bytes);
    if (filePath === '_plugins.json') {
      if (sanitize) {
        let list;
        try {
          list = JSON.parse(Buffer.from(bytes).toString('utf8'));
        } catch (error) {
          throw new ExportError(`_plugins.json 不是合法 JSON：${error?.message ?? error}`, 'EXPORT_BAD_PLUGIN_LIST');
        }
        if (!Array.isArray(list)) throw new ExportError('_plugins.json 必须是数组', 'EXPORT_BAD_PLUGIN_LIST');
        const redacted = list.map((item) =>
          item !== null && typeof item === 'object'
            ? { name: typeof item.name === 'string' ? item.name : '', originalDir: '' }
            : { name: '', originalDir: '' },
        );
        bytes = Buffer.from(`${JSON.stringify(redacted, null, 2)}\n`, 'utf8');
      }
      pluginFiles.push({ path: filePath, bytes });
      continue;
    }
    if (sanitize) {
      const output = sanitizePluginFile({ path: filePath, bytes }, stats);
      if (output === null) continue;
      bytes = output.bytes;
    }
    pluginFiles.push({ path: filePath, bytes });
  }

  // 极端情况：某个插件包在敏感文件剔除后一个文件都不剩（例如只有 .env 的畸形包）。
  // 这时不能继续把它留在 profile 依赖里（link:./plugins/<空目录> 会让目标机 pnpm install 失败）。
  const survivingPackageNames = new Set();
  for (const file of pluginFiles) {
    if (file.path === '_plugins.json') continue;
    const slash = file.path.indexOf('/');
    if (slash > 0) survivingPackageNames.add(file.path.slice(0, slash));
  }
  const droppedPackages = [...packageNames].filter((name) => !survivingPackageNames.has(name));
  if (droppedPackages.length > 0) {
    for (const name of droppedPackages) {
      warnings.push(`插件 ${name} 脱敏后没有任何可恢复文件，已从依赖、bundles 与 _plugins.json 中移除`);
    }
    const manifestEntry = configFiles.find((file) => file.path === 'profile/package.json');
    if (manifestEntry !== undefined) {
      const normalized = normalizeProfileManifest(manifestEntry.bytes, { packageNames: survivingPackageNames, sanitize });
      let bytes = normalized.bytes;
      if (sanitize) {
        const fileStats = { fields: 0, patterns: {} };
        const next = redactJsonText(Buffer.from(bytes).toString('utf8'), fileStats, { emails: false });
        accumulateFileStats(stats, 'profile/package.json', fileStats);
        bytes = Buffer.from(next, 'utf8');
      }
      manifestEntry.bytes = bytes;
    }
    const listEntry = pluginFiles.find((file) => file.path === '_plugins.json');
    if (listEntry !== undefined) {
      try {
        const list = JSON.parse(Buffer.from(listEntry.bytes).toString('utf8'));
        if (Array.isArray(list)) {
          const dropped = new Set(droppedPackages);
          listEntry.bytes = Buffer.from(
            `${JSON.stringify(list.filter((item) => !dropped.has(item?.name)), null, 2)}\n`,
            'utf8',
          );
        }
      } catch {
        // _plugins.json 格式问题在上面已报错；这里保持原样
      }
    }
  }

  const configZip = buildZipArtifact(configFiles);
  const pluginsZip = buildZipArtifact(pluginFiles);
  const artifacts = {
    'config.zip': { sha256: configZip.sha256, size: configZip.size },
    'plugins.zip': { sha256: pluginsZip.sha256, size: pluginsZip.size },
  };
  const built = buildManifest({
    artifacts,
    deviceName: sanitize ? SHARED_DEVICE_NAME : options.deviceName,
    dshVersion: typeof options.dshVersion === 'string' ? options.dshVersion : '',
    profileName: typeof options.profileName === 'string' ? options.profileName : '',
    fileCount: configFiles.length + pluginFiles.length,
  });
  const packageCounts = new Map();
  for (const file of pluginFiles) {
    if (file.path === '_plugins.json') continue;
    const slash = file.path.indexOf('/');
    if (slash <= 0) continue;
    const name = file.path.slice(0, slash);
    const item = packageCounts.get(name) ?? { name, files: 0, bytes: 0 };
    item.files += 1;
    item.bytes += file.bytes.length;
    packageCounts.set(name, item);
  }
  const packageSummaries = [...packageCounts.values()].sort((left, right) => left.name.localeCompare(right.name));
  if (sanitize) {
    const listed = new Set(packages.map((item) => item?.name).filter(Boolean));
    for (const item of packageSummaries) listed.add(item.name);
    for (const name of listed) {
      if (!packageCounts.has(name)) {
        warnings.push(`脱敏后插件 ${name} 已不包含任何文件，恢复时会被跳过`);
      }
    }
  }
  return {
    mode,
    sanitized: sanitize,
    configZip,
    pluginsZip,
    manifest: built.manifest,
    manifestBytes: built.bytes,
    manifestSha256: built.sha256,
    snapshotId: built.manifest.snapshotId,
    configFiles,
    pluginFiles,
    packages: packageSummaries,
    warnings,
    redaction: sanitize ? stats : null,
  };
}

/** 脱敏统计的对外摘要（只有计数与规则名，不含被脱敏的原值）。 */
export function summarizeRedaction(stats) {
  if (!stats || typeof stats !== 'object') return null;
  return {
    fields: Number.isFinite(stats.fields) ? stats.fields : 0,
    patterns: { ...(stats.patterns ?? {}) },
    removedFiles: Array.isArray(stats.removedFiles) ? stats.removedFiles.length : 0,
    redactedFiles: Array.isArray(stats.redactedFiles) ? stats.redactedFiles.length : 0,
    removedReasons: { ...(stats.removedReasons ?? {}) },
  };
}

/** 读取引擎源码文件（作为 payload 的一部分）。 */
export function readEngineSources() {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const files = [];
  for (const name of ENGINE_FILES) {
    const absPath = path.join(baseDir, name);
    let bytes;
    try {
      bytes = readFileSync(absPath);
    } catch (error) {
      throw new ExportError(`读取恢复引擎文件失败（${name}）：${error?.message ?? error}`, 'EXPORT_ENGINE_MISSING');
    }
    files.push({ path: `engine/${name}`, bytes });
  }
  return files;
}

/**
 * 构建整合包元数据对象与 pack.meta 文本。
 */
export function buildPackMetadata(options) {
  const { mode, prepared, dshVersion, profileName, deviceName, installer, createdAt } = options;
  const normalizedMode = normalizeExportMode(mode);
  const sanitized = normalizedMode === EXPORT_MODE_SANITIZED;
  const installerInfo = {
    version: typeof installer?.version === 'string' ? installer.version : dshVersion,
    url: typeof installer?.url === 'string' ? installer.url : '',
    sha512: typeof installer?.sha512 === 'string' ? installer.sha512 : '',
    size: Number.isInteger(installer?.size) && installer.size >= 0 ? installer.size : 0,
    source: typeof installer?.source === 'string' ? installer.source : '',
    verified: installer?.verified === true,
  };
  const pack = {
    format: PACK_FORMAT,
    formatVersion: PACK_FORMAT_VERSION,
    mode: normalizedMode,
    sanitized,
    createdAt: createdAt ?? new Date().toISOString(),
    dshVersion,
    profileName: typeof profileName === 'string' && profileName.length > 0 ? profileName : 'desktop',
    deviceName: sanitized ? SHARED_DEVICE_NAME : deviceName,
    snapshot: {
      snapshotId: prepared.snapshotId,
      manifestSha256: prepared.manifestSha256,
      fileCount: prepared.manifest.fileCount,
      artifacts: prepared.manifest.artifacts,
    },
    packages: prepared.packages,
    installer: installerInfo,
    redaction: prepared.redaction,
    engine: { format: 1, entry: 'engine/restore-cli.mjs' },
  };
  const meta = serializePackMeta({
    format: pack.format,
    formatVersion: pack.formatVersion,
    mode: pack.mode,
    dshVersion: pack.dshVersion,
    profileName: pack.profileName,
    installerUrl: installerInfo.url,
    installerSha512: installerInfo.sha512,
    installerSize: installerInfo.size,
  });
  return { pack, meta };
}

/**
 * 构建 payload.zip 的字节。
 *
 * @param {{prepared: object, pack: object, meta: string, engineFiles?: Array<{path: string, bytes: Uint8Array}>}} options
 * @returns {{bytes: Uint8Array, sha256: string, size: number}}
 */
export function buildPayloadZip(options) {
  const { prepared, pack, meta } = options;
  const engineFiles = Array.isArray(options.engineFiles) ? options.engineFiles : readEngineSources();
  const entries = [
    { path: PACK_META_NAME, bytes: Buffer.from(meta, 'utf8') },
    { path: PACK_JSON_NAME, bytes: Buffer.from(`${JSON.stringify(pack, null, 2)}\n`, 'utf8') },
    { path: 'snapshot/manifest.json', bytes: Buffer.from(prepared.manifestBytes) },
    { path: 'snapshot/config.zip', bytes: Buffer.from(prepared.configZip.bytes) },
    { path: 'snapshot/plugins.zip', bytes: Buffer.from(prepared.pluginsZip.bytes) },
    ...engineFiles,
  ];
  return buildZipArtifact(entries);
}

/** 找到可用的 C# 编译器（.NET Framework 4.x 自带的 csc.exe）。 */
export function findCscExecutable() {
  if (process.platform !== 'win32') {
    throw new ExportError('环境整合包（EXE）只能在 Windows 上构建', 'EXPORT_UNSUPPORTED_PLATFORM');
  }
  const candidates = [];
  if (typeof process.env.DSH_RESTORE_CSC === 'string' && process.env.DSH_RESTORE_CSC.length > 0) {
    candidates.push(process.env.DSH_RESTORE_CSC);
  }
  const winDir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  candidates.push(
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  );
  for (const candidate of candidates) {
    try {
      readFileSync(candidate, { flag: 'r' });
      return candidate;
    } catch {
      // 继续下一个候选
    }
  }
  throw new ExportError(
    '找不到 C# 编译器（.NET Framework 4.x 的 csc.exe）。请在 Windows 10/11 上构建环境整合包，或通过 DSH_RESTORE_CSC 指定 csc.exe 路径。',
    'EXPORT_TOOLCHAIN_MISSING',
  );
}

/**
 * 从源码编译引导器 stub（每次导出约 1 秒）。
 *
 * @param {{cscPath?: string, sourcePath?: string}} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function compileLauncherStub(options = {}) {
  const csc = options.cscPath ?? findCscExecutable();
  const sourcePath =
    options.sourcePath ?? fileURLToPath(new URL(`../${BOOTSTRAP_SOURCE_PATH}`, import.meta.url));
  try {
    await fs.access(sourcePath);
  } catch (error) {
    throw new ExportError(
      `缺少整合包引导器源码 ${BOOTSTRAP_SOURCE_PATH}：${error?.message ?? error}`,
      'EXPORT_BOOTSTRAP_MISSING',
    );
  }
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-sfx-build-'));
  const outPath = path.join(tempDir, 'restore-launcher.exe');
  try {
    const args = [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      '/utf8output',
      '/codepage:65001',
      `/out:${outPath}`,
      '/reference:System.dll',
      '/reference:System.Core.dll',
      '/reference:System.Drawing.dll',
      '/reference:System.Windows.Forms.dll',
      '/reference:System.IO.Compression.dll',
      '/reference:System.IO.Compression.FileSystem.dll',
      sourcePath,
    ];
    const result = spawnSync(csc, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    });
    if (result.error) {
      throw new ExportError(`编译整合包引导器失败：${result.error.message}`, 'EXPORT_TOOLCHAIN_FAILED');
    }
    if (result.status !== 0) {
      const detail = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().slice(-2000);
      throw new ExportError(`编译整合包引导器失败（csc 退出码 ${result.status}）：${detail}`, 'EXPORT_TOOLCHAIN_FAILED');
    }
    const stub = await fs.readFile(outPath);
    if (stub.length < 2 || stub[0] !== 0x4d || stub[1] !== 0x5a) {
      throw new ExportError('编译器产物不是有效的 PE 可执行文件', 'EXPORT_TOOLCHAIN_FAILED');
    }
    return new Uint8Array(stub);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 把 stub 与 payload 拼成自解压 exe 字节（含尾部与校验哈希）。
 *
 * @param {Uint8Array} stubBytes
 * @param {Uint8Array} payloadBytes
 * @returns {Uint8Array}
 */
export function assembleSfx(stubBytes, payloadBytes) {
  if (!(stubBytes instanceof Uint8Array) || stubBytes.length < 2 || stubBytes[0] !== 0x4d || stubBytes[1] !== 0x5a) {
    throw new ExportError('引导器不是有效的 PE 文件（缺少 MZ 头）', 'EXPORT_BAD_STUB');
  }
  if (!(payloadBytes instanceof Uint8Array) || payloadBytes.length === 0) {
    throw new ExportError('整合包 payload 不能为空', 'EXPORT_BAD_PAYLOAD');
  }
  const footer = Buffer.alloc(SFX_FOOTER_BYTES);
  Buffer.from(sha256Hex(payloadBytes), 'hex').copy(footer, 0);
  footer.writeBigUInt64LE(BigInt(payloadBytes.length), 32);
  footer.writeBigUInt64LE(BigInt(stubBytes.length), 40);
  footer.write(SFX_MAGIC, 48, 'ascii');
  return new Uint8Array(Buffer.concat([Buffer.from(stubBytes), Buffer.from(payloadBytes), footer]));
}

/**
 * 校验并拆开一个自解压 exe（测试与自检用）。
 *
 * @param {Uint8Array} exeBytes
 * @returns {{stubBytes: Uint8Array, payloadBytes: Uint8Array, payloadSha256: string, payloadSize: number, stubSize: number}}
 */
export function inspectSfxExecutable(exeBytes) {
  if (!(exeBytes instanceof Uint8Array)) throw new TypeError('inspectSfxExecutable 需要 Uint8Array');
  if (exeBytes.length < SFX_FOOTER_BYTES + 2) throw new ExportError('EXE 过短，不是环境整合包', 'EXPORT_BAD_EXE');
  const buffer = Buffer.from(exeBytes.buffer, exeBytes.byteOffset, exeBytes.byteLength);
  const footer = buffer.subarray(buffer.length - SFX_FOOTER_BYTES);
  if (footer.subarray(48, 56).toString('ascii') !== SFX_MAGIC) {
    throw new ExportError('EXE 尾部缺少整合包标记', 'EXPORT_BAD_EXE');
  }
  const expectedSha = footer.subarray(0, 32).toString('hex');
  const payloadSize = Number(footer.readBigUInt64LE(32));
  const stubSize = Number(footer.readBigUInt64LE(40));
  if (
    !Number.isSafeInteger(payloadSize) ||
    !Number.isSafeInteger(stubSize) ||
    stubSize < 2 ||
    stubSize + payloadSize + SFX_FOOTER_BYTES !== buffer.length
  ) {
    throw new ExportError('EXE 尾部记录的偏移/长度与实际文件不符', 'EXPORT_BAD_EXE');
  }
  const stubBytes = new Uint8Array(buffer.subarray(0, stubSize));
  const payloadBytes = new Uint8Array(buffer.subarray(stubSize, stubSize + payloadSize));
  if (stubBytes[0] !== 0x4d || stubBytes[1] !== 0x5a) throw new ExportError('引导器缺少 MZ 头', 'EXPORT_BAD_EXE');
  const actualSha = sha256Hex(payloadBytes);
  if (actualSha !== expectedSha) throw new ExportError('EXE 载荷 SHA-256 校验失败', 'EXPORT_BAD_EXE');
  return { stubBytes, payloadBytes, payloadSha256: actualSha, payloadSize, stubSize };
}

/**
 * 原子写入文件（同目录临时文件 + rename）。
 */
async function writeFileAtomic(target, bytes) {
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true });
  const temp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    await fs.writeFile(temp, bytes);
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * 端到端构建一个自解压 exe 文件。
 *
 * @param {{outputPath: string, stubBytes: Uint8Array, payloadBytes: Uint8Array}} options
 * @returns {Promise<{path: string, fileName: string, bytes: number, sha256: string, payloadSha256: string, payloadSize: number, stubSize: number}>}
 */
export async function writeRestoreExe(options) {
  const { outputPath, stubBytes, payloadBytes } = options;
  const sfx = assembleSfx(stubBytes, payloadBytes);
  await writeFileAtomic(outputPath, sfx);
  return {
    path: outputPath,
    fileName: path.basename(outputPath),
    bytes: sfx.length,
    sha256: sha256Hex(sfx),
    payloadSha256: sha256Hex(payloadBytes),
    payloadSize: payloadBytes.length,
    stubSize: stubBytes.length,
  };
}
