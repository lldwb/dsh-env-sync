/**
 * 脱敏导出用的纯函数集合。
 *
 * 目标：给朋友分享的环境整合包不带任何凭据 / API Key / 令牌 / 个人邮箱、
 * 本机设备名和本机插件路径。规则分成四层，宁可多脱敏也不漏：
 *
 * 1. **整文件剔除**：`.credentials.yaml`、`.env*`、私钥 / 证书、npm / netrc 凭据等；
 * 2. **配置字段脱敏**：YAML / JSON 中密码、secret、token、apiKey、authorization 等字段的值；
 * 3. **高置信度令牌**：`sk-…`、GitHub / GitLab / npm / AWS / Google / JWT / Bearer、URL 内口令、PEM 私钥；
 * 4. **配置类文件里的邮箱**：替换为 `REDACTED_EMAIL`；插件依赖名、包名等标识符不参与字段脱敏。
 *
 * 返回值只带「路径 + 计数」，绝不把被脱敏的原值放进报告里。
 *
 * @module dsh-webdav-sync/lib/sanitize
 */

import path from 'node:path';

/** 字段值替换占位符。 */
export const REDACTED = 'REDACTED';
/** 邮箱替换占位符。 */
export const REDACTED_EMAIL = 'REDACTED_EMAIL';
/** 脱敏后的整合包使用的设备名。 */
export const SHARED_DEVICE_NAME = 'Shared Pack';

/** 精确等于这些键名（去掉分隔符、小写）的字段视为敏感。 */
const SECRET_KEYS_EXACT = new Set([
  'password',
  'passwd',
  'passphrase',
  'pass',
  'secret',
  'token',
  'apikey',
  'authorization',
  'auth',
  'cookie',
  'cookies',
  'credential',
  'credentials',
  'privatekey',
  'accesskey',
  'secretkey',
  'clientsecret',
  'bearer',
  'sessionkey',
  'encryptionkey',
  'masterkey',
  'refreshtoken',
  'accesstoken',
  'authtoken',
]);

/** 以这些后缀结尾的键名也视为敏感（例如 `DEEPSEEK_API_KEY`、`x-auth-token`）。 */
const SECRET_KEY_SUFFIXES = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'apikey',
  'privatekey',
  'accesskey',
  'secretkey',
  'clientsecret',
  'refreshtoken',
  'accesstoken',
  'authtoken',
  'sessiontoken',
  'idtoken',
  'bearerToken'.toLowerCase(),
  'apitoken',
  'token',
];

/** 依赖映射的键是包名，绝不能按秘密字段处理（比如 `jsonwebtoken`、`@scope/token`）。 */
const DEPENDENCY_MAP_KEYS = new Set([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'bundleDependencies',
  'bundledDependencies',
  'overrides',
  'pnpm',
]);

/**
 * 判断一个字段名是否像秘密字段。
 *
 * `passwordRef`、`syncCredentials`、`maxTokens`、`tokenLimit` 这些不是秘密值，不会被命中。
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isSecretKey(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  const normalized = raw
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, '');
  if (normalized.length === 0) return false;
  if (SECRET_KEYS_EXACT.has(normalized)) return true;
  for (const suffix of SECRET_KEY_SUFFIXES) {
    if (normalized.endsWith(suffix)) return true;
  }
  return false;
}

/** 生成一个全新的高置信度令牌匹配规则数组（每次调用独立，避免全局正则 lastIndex 串扰）。 */
function inlineRules() {
  return [
    {
      name: 'private-key-block',
      re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
      replace: () => 'REDACTED_PRIVATE_KEY',
    },
    {
      name: 'url-credentials',
      re: /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gu,
      replace: (_match, scheme) => `${scheme}${REDACTED}@`,
    },
    {
      name: 'bearer-token',
      re: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/giu,
      replace: (_match, scheme) => `${scheme} ${REDACTED}`,
    },
    {
      name: 'provider-token',
      re: /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{24,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|hf_[A-Za-z0-9]{20,}|dop_v1_[a-f0-9]{24,})\b/gu,
      replace: () => REDACTED,
    },
    {
      name: 'jwt',
      re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
      replace: () => REDACTED,
    },
  ];
}

/** 生成配置文本里的内联 `key: value` / `key=value` 规则。 */
function inlineKeyValueRule() {
  return {
    name: 'secret-field',
    re: /(\b(?:api[_-]?key|apikey|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|access[_-]?key|authorization)\b["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]#]+)/giu,
    replace: (match, prefix, value) => {
      const text = String(value ?? '');
      if (text.includes(REDACTED) || text === REDACTED_EMAIL) return match;
      return `${prefix}${REDACTED}`;
    },
  };
}

/** 邮箱正则（仅配置类文件使用）。 */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;

/** 记录一条脱敏计数（`stats.patterns` 为按规则名计数）。 */
function bump(stats, pattern) {
  stats.patterns[pattern] = (stats.patterns[pattern] ?? 0) + 1;
}

/**
 * 对文本应用高置信度令牌规则（所有文本文件可用）。
 *
 * @param {string} text
 * @param {{patterns: Record<string, number>}} stats
 * @returns {string}
 */
export function redactInlineSecrets(text, stats) {
  let next = text;
  for (const rule of inlineRules()) {
    next = next.replace(rule.re, (...args) => {
      bump(stats, rule.name);
      const match = args[0];
      const groups = args.slice(1, -2);
      return rule.replace(match, ...groups);
    });
  }
  return next;
}

/**
 * 替换文本里的邮箱（仅用于配置类内容，避免把代码 / 文档里的示例全部改写）。
 *
 * @param {string} text
 * @param {{patterns: Record<string, number>}} stats
 * @returns {string}
 */
export function redactEmails(text, stats) {
  return text.replace(EMAIL_RE, () => {
    bump(stats, 'email');
    return REDACTED_EMAIL;
  });
}

/**
 * 中性化配置文本里的用户主目录路径（`C:\Users\alice` / `/home/alice` / `/Users/alice`），
 * 避免把本机用户名随整合包分享出去。只作用于配置类内容，不改插件源码与文档。
 *
 * @param {string} text
 * @param {{patterns: Record<string, number>}} stats
 * @returns {string}
 */
export function redactUserPaths(text, stats) {
  let next = text.replace(/\b([A-Za-z]):\\Users\\([^\\/\s"'`<>|]+)/gu, (_match, drive) => {
    bump(stats, 'user-path');
    return `${drive}:\\Users\\REDACTED_USER`;
  });
  next = next.replace(/\b([A-Za-z]):\/Users\/([^/\s"'`<>|]+)/gu, (_match, drive) => {
    bump(stats, 'user-path');
    return `${drive}:/Users/REDACTED_USER`;
  });
  next = next.replace(/(^|[\s"'(])\/home\/([^/\s"'`<>]+)/gu, (_match, prefix) => {
    bump(stats, 'user-path');
    return `${prefix}/home/REDACTED_USER`;
  });
  next = next.replace(/(^|[\s"'(])\/Users\/([^/\s"'`<>]+)/gu, (_match, prefix) => {
    bump(stats, 'user-path');
    return `${prefix}/Users/REDACTED_USER`;
  });
  return next;
}

/** 对配置类文本做内联 `key: value` 脱敏（YAML flow map / TOML / INI / 纯文本配置）。 */
function redactInlineKeyValues(text, stats) {
  const rule = inlineKeyValueRule();
  return text.replace(rule.re, (...args) => {
    const result = rule.replace(args[0], args[1], args[2]);
    if (result !== args[0]) bump(stats, rule.name);
    return result;
  });
}

/**
 * YAML 文本脱敏：按行处理 `key: value`、`- key: value` 与敏感键下面的嵌套块。
 *
 * @param {string} text
 * @param {{patterns: Record<string, number>, fields: number}} stats
 * @param {{emails?: boolean}} [options]
 * @returns {string}
 */
export function redactYamlText(text, stats, options = {}) {
  const lines = String(text).split(/\r?\n/u);
  let blockIndent = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (blockIndent !== null) {
      if (line.trim() === '') continue;
      const indent = /^(\s*)/u.exec(line)[1].length;
      if (indent > blockIndent) {
        // 父键已经被替换成标量占位符，子块不能继续留缩进内容（会变成非法 YAML），整行删除。
        lines[index] = '';
        stats.fields += 1;
        bump(stats, 'secret-field');
        continue;
      }
      blockIndent = null;
    }
    // 注释行与纯列表项不按字段处理。
    if (/^\s*#/u.test(line)) continue;
    const match = /^(\s*(?:-\s+)?)(["']?)([A-Za-z0-9_./-]+)\2\s*:\s*(.*)$/u.exec(line);
    if (match === null) continue;
    const prefix = match[1];
    const quote = match[2];
    const key = match[3];
    if (!isSecretKey(key)) continue;
    const indent = /^(\s*)/u.exec(prefix)[1].length;
    lines[index] = `${prefix}${quote}${key}${quote}: '${REDACTED}'`;
    stats.fields += 1;
    bump(stats, 'secret-field');
    // 敏感键通常跟着子映射或块标量：把整个子块一起替换掉（子块缩进必须大于键所在行）。
    blockIndent = indent;
  }
  let next = lines.join('\n');
  next = redactInlineSecrets(next, stats);
  next = redactInlineKeyValues(next, stats);
  if (options.emails !== false) next = redactEmails(next, stats);
  if (options.emails !== false) next = redactUserPaths(next, stats);
  return next;
}

/**
 * 递归脱敏 JSON 值。
 *
 * @param {any} value
 * @param {{patterns: Record<string, number>, fields: number}} stats
 * @param {{emails?: boolean, dependencyMap?: boolean}} [options]
 * @returns {any}
 */
export function redactJsonValue(value, stats, options = {}) {
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, stats, { ...options, dependencyMap: false }));
  }
  if (value !== null && typeof value === 'object') {
    const next = {};
    for (const [key, child] of Object.entries(value)) {
      if (options.dependencyMap === true) {
        next[key] = redactJsonValue(child, stats, { ...options, dependencyMap: false });
        continue;
      }
      if (isSecretKey(key)) {
        next[key] = REDACTED;
        stats.fields += 1;
        bump(stats, 'secret-field');
        continue;
      }
      next[key] = redactJsonValue(child, stats, {
        ...options,
        dependencyMap: DEPENDENCY_MAP_KEYS.has(key),
      });
    }
    return next;
  }
  if (typeof value === 'string') {
    let next = redactInlineSecrets(value, stats);
    if (options.emails !== false) next = redactEmails(next, stats);
    if (options.emails !== false) next = redactUserPaths(next, stats);
    return next;
  }
  return value;
}

/**
 * JSON 文本脱敏。解析失败时退回文本级脱敏（不抛错）。
 *
 * @param {string} text
 * @param {{patterns: Record<string, number>, fields: number}} stats
 * @param {{emails?: boolean}} [options]
 * @returns {string}
 */
export function redactJsonText(text, stats, options = {}) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return redactTextContent(text, stats, { kind: 'config', emails: options.emails });
  }
  const redacted = redactJsonValue(parsed, stats, options);
  return `${JSON.stringify(redacted, null, 2)}\n`;
}

/** 文件扩展名是否是 JSON / YAML 配置。 */
function configKind(fileName) {
  const base = path.basename(fileName).toLowerCase();
  if (base.endsWith('.json')) return 'json';
  if (base.endsWith('.yaml') || base.endsWith('.yml')) return 'yaml';
  if (base.endsWith('.toml') || base.endsWith('.ini') || base.endsWith('.conf') || base.endsWith('.properties')) {
    return 'kv';
  }
  return '';
}

/**
 * 对一段文本内容做脱敏。
 *
 * @param {string} text
 * @param {{patterns: Record<string, number>, fields: number}} stats
 * @param {{kind?: 'config'|'plugin'|'text', fileName?: string, emails?: boolean}} [options]
 * @returns {string}
 */
export function redactTextContent(text, stats, options = {}) {
  const fileName = typeof options.fileName === 'string' ? options.fileName : '';
  const base = path.basename(fileName).toLowerCase();
  const emails = options.emails !== false;
  // 锁文件 / workspace 配置里的键名是包名或构建项，不能做字段级脱敏。
  const isManifestLike =
    base === 'package.json' ||
    base === 'pnpm-lock.yaml' ||
    base === 'pnpm-workspace.yaml' ||
    base === 'package-lock.json' ||
    base === 'npm-shrinkwrap.json';
  const kind = options.kind === 'config' ? configKind(fileName) || 'text' : configKind(fileName);
  if (kind === 'json' && !isManifestLike) {
    return redactJsonText(text, stats, { emails });
  }
  if (kind === 'json' && base === 'package.json') {
    return redactJsonText(text, stats, { emails: false });
  }
  if (base === 'pnpm-lock.yaml' || base === 'pnpm-workspace.yaml' || base === 'package-lock.json') {
    let next = redactInlineSecrets(text, stats);
    // 锁文件里也会出现本机路径（link:file: 指向用户目录）；不按字段脱敏，但路径/邮箱要中性化。
    next = redactEmails(next, stats);
    next = redactUserPaths(next, stats);
    return next;
  }
  if (kind === 'yaml') {
    return redactYamlText(text, stats, { emails });
  }
  let next = redactInlineSecrets(text, stats);
  if (options.kind === 'config') {
    next = redactInlineKeyValues(next, stats);
    if (emails) next = redactEmails(next, stats);
    if (emails) next = redactUserPaths(next, stats);
  }
  return next;
}

/**
 * 插件包里应在脱敏导出时整份剔除的文件；返回原因（稳定码），否则 null。
 *
 * @param {string} relativePath 插件包内相对路径（正斜杠）。
 * @returns {string|null}
 */
export function sensitivePluginFileReason(relativePath) {
  const segments = String(relativePath).split('/');
  const base = (segments[segments.length - 1] ?? '').toLowerCase();
  if (base === '_plugins.json') return null;
  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  if (lowerSegments.some((segment) => ['.ssh', '.gnupg', '.aws'].includes(segment))) return 'private-key-file';
  if (/^\.credentials(?:\.|$)/u.test(base)) return 'credential-file';
  if (['credentials.json', 'credentials.yaml', 'credentials.yml', 'secrets.json', 'secrets.yaml', 'secrets.yml', 'auth.json', 'cookies.json'].includes(base)) {
    return 'credential-file';
  }
  if (/^\.env(?:\.|$)/u.test(base) && !/^\.env\.(?:example|sample|template)$/u.test(base)) return 'env-file';
  if (/\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/u.test(base)) return 'private-key-file';
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/u.test(base)) return 'private-key-file';
  if (['.npmrc', '.netrc', '_netrc', '.git-credentials', '.pypirc'].includes(base)) return 'credential-file';
  if (lowerSegments.length >= 2 && base === 'config.json' && lowerSegments[lowerSegments.length - 2] === '.docker') {
    return 'credential-file';
  }
  return null;
}

/**
 * 尝试按 UTF-8 解码文本；二进制（含 NUL 或非法 UTF-8）返回 null。
 *
 * @param {Uint8Array} bytes
 * @returns {string|null}
 */
export function decodeTextIfSafe(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
  if (sample.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * 创建一个空的脱敏统计对象。
 * @returns {{removedFiles: string[], removedReasons: Record<string, number>, redactedFiles: Array<{path: string, fields: number, patterns: Record<string, number>}>, fields: number, patterns: Record<string, number>}}
 */
export function createSanitizeStats() {
  return { removedFiles: [], removedReasons: {}, redactedFiles: [], fields: 0, patterns: {} };
}

/** 把单文件统计合并进总统计并记录文件名。 */
export function accumulateFileStats(total, filePath, fileStats) {
  if (fileStats.fields > 0 || Object.keys(fileStats.patterns).length > 0) {
    total.redactedFiles.push({
      path: filePath,
      fields: fileStats.fields,
      patterns: { ...fileStats.patterns },
    });
  }
  total.fields += fileStats.fields;
  for (const [pattern, count] of Object.entries(fileStats.patterns)) {
    total.patterns[pattern] = (total.patterns[pattern] ?? 0) + count;
  }
}

/**
 * 脱敏单个插件文件（返回替换后的字节；整文件剔除时返回 null）。
 *
 * @param {{path: string, bytes: Uint8Array}} file `path` 为插件包内相对路径
 * @param {{removedFiles: string[], removedReasons: Record<string, number>, redactedFiles: Array<object>, fields: number, patterns: Record<string, number>}} total
 * @returns {{path: string, bytes: Uint8Array}|null}
 */
export function sanitizePluginFile(file, total) {
  const reason = sensitivePluginFileReason(file.path);
  if (reason !== null) {
    total.removedFiles.push(file.path);
    total.removedReasons[reason] = (total.removedReasons[reason] ?? 0) + 1;
    return null;
  }
  const text = decodeTextIfSafe(file.bytes);
  if (text === null) return file;
  const fileStats = { fields: 0, patterns: {} };
  const next = redactTextContent(text, fileStats, { kind: 'plugin', fileName: file.path });
  accumulateFileStats(total, file.path, fileStats);
  return next === text ? file : { path: file.path, bytes: Buffer.from(next, 'utf8') };
}

/**
 * 整理 profile `package.json`：保证便携性。
 *
 * - 本地 `link:` / `file:` 依赖若不在归档插件列表里：从 dependencies 与 bundles 里移除（否则目标机安装必失败）；
 * - 归档插件：脱敏模式下改写为 `link:./plugins/<包名>`，彻底去掉本机盘符路径
 *   （完整模式保留原声明，恢复引擎会把落盘位置统一改写到 profile 内并重写依赖）。
 *
 * @param {Uint8Array|string} bytes
 * @param {{packageNames: Set<string>, sanitize: boolean}} options
 * @returns {{bytes: Uint8Array, warnings: string[], changed: boolean}}
 */
export function normalizeProfileManifest(bytes, options) {
  const warnings = [];
  let manifest;
  try {
    manifest = JSON.parse(typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8'));
  } catch (error) {
    throw new Error(`profile/package.json 不是合法 JSON：${error?.message ?? error}`);
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('profile/package.json 必须是 JSON 对象');
  }
  const packageNames = options.packageNames instanceof Set ? options.packageNames : new Set(options.packageNames ?? []);
  let changed = false;
  const dependencies = manifest.dependencies;
  const removedDeps = [];
  if (dependencies !== null && typeof dependencies === 'object' && !Array.isArray(dependencies)) {
    for (const [name, spec] of Object.entries(dependencies)) {
      if (typeof spec !== 'string') continue;
      if (!/^(?:link|file):/u.test(spec.trim())) continue;
      if (!packageNames.has(name)) {
        delete dependencies[name];
        removedDeps.push(name);
        changed = true;
      } else if (options.sanitize === true) {
        const nextSpec = `link:./plugins/${name}`;
        if (spec !== nextSpec) {
          dependencies[name] = nextSpec;
          changed = true;
        }
      }
    }
  }
  const bundles = manifest?.dsh?.profile?.bundles;
  if (Array.isArray(bundles) && removedDeps.length > 0) {
    const removedSet = new Set(removedDeps);
    const filtered = bundles.filter((name) => !removedSet.has(name));
    if (filtered.length !== bundles.length) {
      manifest.dsh.profile.bundles = filtered;
      changed = true;
    }
  }
  for (const name of removedDeps) {
    warnings.push(`profile 中本地插件 ${name} 未进入整合包（目录缺失或未归档），已从依赖与 bundles 中移除`);
  }
  const output = changed ? `${JSON.stringify(manifest, null, 2)}\n` : Buffer.from(bytes).toString('utf8');
  return { bytes: Buffer.from(output, 'utf8'), warnings, changed };
}
