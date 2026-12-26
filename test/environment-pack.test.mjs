/**
 * 环境整合包（EXE）与脱敏导出测试。
 *
 * 覆盖：脱敏规则（含反例：完整包必须保留凭据）、便携化 package.json、
 * 自解压格式与哈希校验、真实编译出的 EXE 的检测/版本决策矩阵、
 * 已安装（版本匹配）只导入插件与配置、未安装时调用安装器再导入、
 * 版本不一致选择覆盖时带 /D= 覆盖安装、以及载荷篡改必须被拒绝。
 *
 * 所有写盘都在临时目录；真实 DSH 安装目录只读不写（通过
 * DSH_ENV_RESTORE_INSTALL_ROOT 指向临时假安装根）。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  EXPORT_MODES,
  buildStatus,
  buildLocalSnapshot,
  createRpcHandler,
  exportEnvironmentPack,
  resolveDshVersion,
  resolveExportDir,
} from '../index.js';
import { zipRead } from '../lib/zip.mjs';
import {
  ExportError,
  buildPackMetadata,
  buildPayloadZip,
  compileLauncherStub,
  exportFileName,
  findCscExecutable,
  inspectSfxExecutable,
  officialInstallerUrl,
  parsePackMeta,
  parseStableFeed,
  prepareExportArtifacts,
  resolveInstallerInfo,
  writeRestoreExe,
} from '../lib/export.mjs';
import {
  createSanitizeStats,
  isSecretKey,
  redactJsonText,
  redactUserPaths,
  redactYamlText,
} from '../lib/sanitize.mjs';
import { restoreEnvironmentPack } from '../lib/restore-core.mjs';

const FAKE_DSH_VERSION = '0.3.0-rc.5';
const OLD_DSH_VERSION = '0.2.0';
const NOW = new Date('2026-12-26T12:00:00Z');
const DEVICE_NAME = 'SECRET-DESKTOP-PC';

const PLANTED = {
  credentialsKey: 'sk-credential-1234567890abcdefghijkl',
  credentialsWebdav: 'super-secret-webdav-password-9f2c',
  profileApiKey: 'profile-api-key-secret-value-71a3',
  bearer: 'abcdefghijklmnopqrstuvwxyz0123456789',
  homeToken: 'home-level-token-value-88bc',
  pluginSk: 'sk-plugin1234567890abcdefghijkl',
  readmeSk: 'sk-readme1234567890abcdefghijkl',
  settingsToken: 'tok-settings-xyz-123',
  settingsApiKey: 'plugin-config-api-key-555',
  envSecret: 'ENV_SECRET_DO_NOT_LEAK_4c8d',
  privateKey: 'PRIVATE-KEY-MATERIAL-DO-NOT-LEAK',
  existingCredential: 'existing-target-credential-8f8f',
  email: 'alice@example.com',
  userPath: 'C:\\Users\\alice\\secret-project',
};

const FAKE_INSTALLER = {
  version: FAKE_DSH_VERSION,
  url: officialInstallerUrl(FAKE_DSH_VERSION),
  sha512: 'ZmFrZS1zaGE1MTItZm9yLXRlc3Rz',
  size: 123456,
  source: 'stable-feed',
  verified: true,
};

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

/** 建一份带凭据 / 敏感字段 / 缺失本地插件的临时 DSH 环境。 */
async function buildFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-env-pack-test-'));
  // Windows 上刚退出/被杀软扫描的测试用 node.exe 可能短暂占用，清理时重试，不让清理抖动变成测试失败。
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }).catch(() => {}));
  const home = path.join(root, 'home');
  const profileDir = path.join(home, 'profiles', 'desktop');
  const pluginDir = path.join(root, 'src', 'demo-plugin');
  const missingDir = path.join(root, 'src', 'missing-plugin');
  const exportDir = path.join(root, 'exports');
  await mkdir(profileDir, { recursive: true });
  await mkdir(path.join(pluginDir, 'config'), { recursive: true });

  const profileManifest = {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {
      'demo-plugin': `link:${pluginDir.replace(/\\/gu, '/')}`,
      'missing-plugin': `link:${missingDir.replace(/\\/gu, '/')}`,
      'jsonwebtoken': '^9.0.0',
    },
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-web-app',
          '@deepseek-ai/dsh-desktop-host',
          'demo-plugin',
          'missing-plugin',
        ],
      },
    },
  };
  await writeFile(path.join(profileDir, 'package.json'), `${JSON.stringify(profileManifest, null, 2)}\n`);
  await writeFile(
    path.join(profileDir, 'cordis.patch.yml'),
    [
      '# profile patch',
      '- id: webdav-sync',
      '  config:',
      '    baseUrl: https://dav.example.com/dav/',
      `    username: ${PLANTED.email}`,
      `    apiKey: ${PLANTED.profileApiKey}`,
      `    workspaceRoot: ${PLANTED.userPath}`,
      '    syncCredentials: true',
      '  headers:',
      `    Authorization: Bearer ${PLANTED.bearer}`,
      'own:',
      '  passwordRef: DSH_WEBDAV_SYNC_PASSWORD',
      '  maxTokens: 8192',
      '',
    ].join('\n'),
  );
  await writeFile(path.join(profileDir, 'cordis.yml'), '[]\n');
  await writeFile(
    path.join(profileDir, 'pnpm-lock.yaml'),
    [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      demo-plugin:',
      '        specifier: link:C:/Users/alice/src/demo-plugin',
      '        version: link:C:/Users/alice/src/demo-plugin',
      '',
    ].join('\n'),
  );
  await writeFile(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\n');
  await writeFile(
    path.join(home, 'cordis.patch.yml'),
    `- id: shared-home\n  config:\n    token: ${PLANTED.homeToken}\n    cacheDir: ${PLANTED.userPath}\n`,
  );
  await writeFile(
    path.join(home, '.credentials.yaml'),
    `version: 1\nkeys:\n  DEEPSEEK_API_KEY: ${PLANTED.credentialsKey}\n  DSH_WEBDAV_SYNC_PASSWORD: ${PLANTED.credentialsWebdav}\n`,
  );
  await writeFile(
    path.join(pluginDir, 'package.json'),
    `${JSON.stringify({ name: 'demo-plugin', version: '1.0.0', dependencies: { jsonwebtoken: '^9.0.0' } }, null, 2)}\n`,
  );
  await writeFile(path.join(pluginDir, 'index.js'), `export const key = ${JSON.stringify(PLANTED.pluginSk)};\n`);
  await writeFile(path.join(pluginDir, 'README.md'), `Demo plugin. Token sample: ${PLANTED.readmeSk}\n`);
  await writeFile(
    path.join(pluginDir, 'config', 'settings.json'),
    `${JSON.stringify(
      {
        token: PLANTED.settingsToken,
        deepseekApiKey: PLANTED.settingsApiKey,
        maxTokens: 4096,
        username: PLANTED.email,
        workspace: PLANTED.userPath,
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(pluginDir, '.env'), `SECRET=${PLANTED.envSecret}\n`);
  await writeFile(path.join(pluginDir, 'release.key'), `${PLANTED.privateKey}\n`);
  await writeFile(path.join(pluginDir, 'binary.bin'), Buffer.from([0, 1, 2, 255, 0]));
  return { root, home, profileDir, pluginDir, missingDir, exportDir, rawOptions: {
    profileDir, dshHome: home, profileName: 'desktop', deviceName: DEVICE_NAME,
    dshVersion: FAKE_DSH_VERSION, syncCredentials: true, maxPluginBytes: 20 * 1024 * 1024,
  } };
}

function exportOptions(exportDir) {
  return {
    provider: 'webdav', providerPreset: 'custom', baseUrl: '', username: '',
    passwordRef: 'DSH_WEBDAV_SYNC_PASSWORD', remoteRoot: 'dsh-sync', syncProfile: 'default',
    autoSync: false, syncCredentials: true, timeoutMs: 5000,
    maxArtifactBytes: 64 * 1024 * 1024, maxPluginBytes: 20 * 1024 * 1024,
    backupKeep: 3, exportDir,
  };
}

async function exportFixturePack(fx, mode, control = {}) {
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = fx.home;
  try {
    const ctx = {
      get(name) {
        if (name === 'profileContext') return { dir: fx.profileDir, name: 'desktop' };
        return undefined;
      },
      logger: quietLogger,
    };
    return await exportEnvironmentPack(ctx, exportOptions(fx.exportDir), {
      mode,
      dshVersion: FAKE_DSH_VERSION,
      installerInfo: FAKE_INSTALLER,
      now: NOW,
      ...control,
    });
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
}

function runExe(exePath, args, env = {}) {
  return spawnSync(exePath, args, {
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, ...env },
  });
}

const FAKE_PNPM_SOURCE = `
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
const log = process.env.FAKE_PNPM_LOG;
if (log) appendFileSync(log, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), node: process.execPath }) + '\\n');
mkdirSync(path.join(process.cwd(), 'node_modules'), { recursive: true });
`;

/** 造一个假 DSH 安装根：可检测版本、带假 Node 与假 pnpm。 */
async function makeFakeInstall(root, version) {
  await mkdir(path.join(root, 'resources', 'runtime', 'cli', 'bin'), { recursive: true });
  await mkdir(path.join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin'), { recursive: true });
  await mkdir(path.join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin'), { recursive: true });
  await writeFile(path.join(root, 'DeepSeek Harness.exe'), 'fake dsh exe');
  await writeFile(path.join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'), `@echo ${version}\r\n`);
  const nodeTarget = path.join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');
  try {
    await link(process.execPath, nodeTarget);
  } catch {
    await copyFile(process.execPath, nodeTarget);
  }
  await writeFile(path.join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'), FAKE_PNPM_SOURCE);
  return root;
}

async function compileCSharp(t, source, name) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-env-cs-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }).catch(() => {}));
  const sourcePath = path.join(dir, `${name}.cs`);
  const outPath = path.join(dir, `${name}.exe`);
  await writeFile(sourcePath, source);
  const result = spawnSync(
    findCscExecutable(),
    ['/nologo', '/target:exe', '/platform:x64', '/codepage:65001', `/out:${outPath}`, sourcePath],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 },
  );
  assert.equal(result.status, 0, `编译测试用 C# 程序失败：${result.stdout}\n${result.stderr}`);
  return outPath;
}

const FAKE_INSTALLER_SOURCE = `
using System;
using System.IO;
class FakeInstaller {
  static int Main(string[] args) {
    string root = null;
    foreach (string a in args) {
      if (a.StartsWith("/D=")) root = a.Substring(3);
    }
    if (string.IsNullOrEmpty(root)) root = Environment.GetEnvironmentVariable("DSH_ENV_RESTORE_INSTALL_ROOT");
    if (string.IsNullOrEmpty(root)) return 9;
    string log = Environment.GetEnvironmentVariable("FAKE_INSTALLER_LOG");
    if (!string.IsNullOrEmpty(log)) File.AppendAllText(log, string.Join(" ", args) + " | root=" + root + "\\n");
    string version = Environment.GetEnvironmentVariable("FAKE_INSTALLER_VERSION");
    string nodeSrc = Environment.GetEnvironmentVariable("FAKE_NODE_SRC");
    string pnpmSrc = Environment.GetEnvironmentVariable("FAKE_PNPM_SRC");
    Directory.CreateDirectory(root);
    File.WriteAllText(Path.Combine(root, "DeepSeek Harness.exe"), "fake installed exe");
    string cliDir = Path.Combine(root, "resources", "runtime", "cli", "bin");
    Directory.CreateDirectory(cliDir);
    File.WriteAllText(Path.Combine(cliDir, "dsh.cmd"), "@echo " + version + "\\r\\n");
    string nodeDir = Path.Combine(root, "resources", "runtime", "primary-runtime", "dependencies", "node", "bin");
    Directory.CreateDirectory(nodeDir);
    string nodeTarget = Path.Combine(nodeDir, "node.exe");
    if (!File.Exists(nodeTarget)) File.Copy(nodeSrc, nodeTarget, true);
    string pnpmDir = Path.Combine(root, "resources", "runtime", "primary-runtime", "dependencies", "pnpm", "bin");
    Directory.CreateDirectory(pnpmDir);
    string pnpmTarget = Path.Combine(pnpmDir, "pnpm.mjs");
    if (!File.Exists(pnpmTarget)) File.Copy(pnpmSrc, pnpmTarget, true);
    return 0;
  }
}
`;

async function readPayload(payloadDir) {
  const pack = JSON.parse(await readFile(path.join(payloadDir, 'pack.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(path.join(payloadDir, 'snapshot', 'manifest.json'), 'utf8'));
  const configEntries = zipRead(new Uint8Array(await readFile(path.join(payloadDir, 'snapshot', 'config.zip'))));
  const pluginEntries = zipRead(new Uint8Array(await readFile(path.join(payloadDir, 'snapshot', 'plugins.zip'))));
  return {
    pack,
    manifest,
    configEntries,
    pluginEntries,
    configText(name) {
      const entry = configEntries.find((item) => item.name === name);
      return entry === undefined ? undefined : Buffer.from(entry.bytes).toString('utf8');
    },
    pluginText(name) {
      const entry = pluginEntries.find((item) => item.name === name);
      return entry === undefined ? undefined : Buffer.from(entry.bytes).toString('utf8');
    },
  };
}

function assertNoPlantedSecrets(text, where) {
  for (const [key, value] of Object.entries(PLANTED)) {
    if (key === 'email' || key === 'userPath' || key === 'existingCredential') continue;
    assert.equal(text.includes(value), false, `${where} 不应包含敏感值 ${key}`);
  }
}

// ─── 脱敏规则单元测试 ────────────────────────────────────────

test('脱敏规则：秘密字段判定不误伤 passwordRef / syncCredentials / maxTokens', () => {
  for (const key of ['password', 'apiKey', 'DEEPSEEK_API_KEY', 'token', 'authToken', 'clientSecret', 'authorization', 'x-api-key', 'credentials', 'cookie']) {
    assert.equal(isSecretKey(key), true, `${key} 应判定为秘密字段`);
  }
  for (const key of ['passwordRef', 'syncCredentials', 'maxTokens', 'tokenLimit', 'tokenizer', 'baseUrl', 'username', 'enabled']) {
    assert.equal(isSecretKey(key), false, `${key} 不是秘密值字段，不应脱敏`);
  }
});

test('脱敏规则：YAML 行/嵌套块与 JSON 依赖映射、用户路径', () => {
  const stats = createSanitizeStats();
  const yaml = redactYamlText(
    [
      'config:',
      '  apiKey: raw-api-value-1',
      '  syncCredentials: true',
      '  maxTokens: 4096',
      'credentials:',
      '  user: alice',
      '  secret: raw-secret-value-2',
      'headers:',
      '  Authorization: Bearer abcdefghijklmnop',
      'username: someone@example.com',
      `path: ${PLANTED.userPath}`,
      'other: keep-me',
    ].join('\n'),
    stats,
    { emails: true },
  );
  assert.match(yaml, /apiKey: 'REDACTED'/u);
  assert.match(yaml, /syncCredentials: true/u);
  assert.match(yaml, /maxTokens: 4096/u);
  assert.match(yaml, /other: keep-me/u);
  assert.match(yaml, /username: REDACTED_EMAIL/u);
  assert.match(yaml, /path: C:\\Users\\REDACTED_USER\\secret-project/u);
  for (const secret of ['raw-api-value-1', 'raw-secret-value-2', 'alice', 'abcdefghijklmnop', 'someone@example.com', 'C:\\Users\\alice']) {
    assert.equal(yaml.includes(secret), false, `YAML 仍含 ${secret}`);
  }
  const jsonStats = createSanitizeStats();
  const json = redactJsonText(
    JSON.stringify({
      dependencies: { jsonwebtoken: '^9.0.0', '@scope/token': '1.0.0' },
      token: 'raw-token',
      maxTokens: 2048,
      nested: { ghp_token: 'raw', workspace: PLANTED.userPath },
    }),
    jsonStats,
    { emails: true },
  );
  const parsed = JSON.parse(json);
  assert.equal(parsed.dependencies.jsonwebtoken, '^9.0.0', '依赖映射的键是包名，不能按秘密字段脱敏');
  assert.equal(parsed.dependencies['@scope/token'], '1.0.0');
  assert.equal(parsed.token, 'REDACTED');
  assert.equal(parsed.maxTokens, 2048);
  assert.equal(parsed.nested.ghp_token, 'REDACTED');
  assert.match(parsed.nested.workspace, /REDACTED_USER/u);
  const pathStats = createSanitizeStats();
  assert.equal(redactUserPaths('/home/alice/work', pathStats), '/home/REDACTED_USER/work');
  assert.equal(pathStats.patterns['user-path'], 1);
});

test('脱敏规则：敏感文件判定（.env / 私钥 / .npmrc 剔除，文档示例保留）', async (t) => {
  const fx = await buildFixture(t);
  const raw = await buildLocalSnapshot(fx.rawOptions);
  const sanitized = prepareExportArtifacts(raw, {
    mode: 'sanitized', packages: raw.packages, deviceName: DEVICE_NAME, dshVersion: FAKE_DSH_VERSION, profileName: 'desktop',
  });
  const names = sanitized.pluginFiles.map((file) => file.path);
  assert.ok(!names.includes('demo-plugin/.env'));
  assert.ok(!names.includes('demo-plugin/release.key'));
  assert.ok(names.includes('demo-plugin/binary.bin'), '非敏感二进制文件应保留');
  assert.ok(names.includes('demo-plugin/README.md'));
  assert.ok(names.includes('_plugins.json'));
  assert.equal(names.includes('home/.credentials.yaml'), false);
});

test('prepareExportArtifacts：脱敏后文件被删光的插件不得残留在依赖/bundles/_plugins.json 里', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-env-empty-plugin-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => {}));
  const home = path.join(root, 'home');
  const profileDir = path.join(home, 'profiles', 'desktop');
  const pluginDir = path.join(root, 'src', 'env-only-plugin');
  await mkdir(profileDir, { recursive: true });
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    path.join(pluginDir, '.env'),
    'ONLY=sk-this-plugin-is-only-an-env-file-1234567890\n',
  );
  await writeFile(
    path.join(profileDir, 'package.json'),
    `${JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'env-only-plugin': `link:${pluginDir.replace(/\\/gu, '/')}`, 'keep-plugin': '^1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'env-only-plugin', 'keep-plugin'] } },
    }, null, 2)}\n`,
  );
  const raw = await buildLocalSnapshot({
    profileDir, dshHome: home, profileName: 'desktop', deviceName: 'PC',
    dshVersion: FAKE_DSH_VERSION, syncCredentials: true, maxPluginBytes: 20 * 1024 * 1024,
  });
  const sanitized = prepareExportArtifacts(raw, {
    mode: 'sanitized', packages: raw.packages, deviceName: 'PC', dshVersion: FAKE_DSH_VERSION, profileName: 'desktop',
  });
  assert.equal(sanitized.pluginFiles.some((file) => file.path.startsWith('env-only-plugin/')), false);
  const manifest = JSON.parse(sanitized.configFiles.find((file) => file.path === 'profile/package.json').bytes.toString('utf8'));
  assert.equal('env-only-plugin' in manifest.dependencies, false);
  assert.equal(manifest.dsh.profile.bundles.includes('env-only-plugin'), false);
  assert.equal(manifest.dependencies['keep-plugin'], '^1.0.0');
  const list = JSON.parse(sanitized.pluginFiles.find((file) => file.path === '_plugins.json').bytes.toString('utf8'));
  assert.deepEqual(list, []);
  assert.equal(sanitized.packages.length, 0);
  assert.ok(sanitized.warnings.some((line) => line.includes('env-only-plugin') && line.includes('移除')));
  assert.ok(sanitized.redaction.removedFiles.includes('env-only-plugin/.env'));
});

// ─── 安装包源与导出目录 ────────────────────────────────────────

test('resolveExportDir：留空 / ~ / 相对路径 / 绝对路径', () => {
  const dshHome = path.join('X:', 'dsh-home');
  assert.equal(resolveExportDir('', dshHome), path.join(dshHome, 'webdav-sync', 'exports'));
  assert.equal(resolveExportDir('   ', dshHome), path.join(dshHome, 'webdav-sync', 'exports'));
  assert.equal(resolveExportDir('~', dshHome), os.homedir());
  assert.equal(resolveExportDir('Desktop/packs', dshHome), path.resolve(os.homedir(), 'Desktop', 'packs'));
  assert.equal(resolveExportDir('E:\\packs', dshHome), path.resolve('E:\\packs'));
  assert.deepEqual(EXPORT_MODES, { full: 'full', sanitized: 'sanitized' });
});

test('resolveInstallerInfo：读取官方清单校验哈希，失败/版本不一致时退回版本化 URL', async () => {
  const feedText = [
    `version: ${FAKE_DSH_VERSION}`,
    'files:',
    '  - url: >-',
    '      https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.5-win-x64.exe',
    '    size: 312752944',
    '    sha512: >-',
    '      Zm9vYmFyU0hBNTEy',
    'path: >-',
    '  https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.5-win-x64.exe',
    'sha512: >-',
    '  Zm9vYmFyU0hBNTEy',
  ].join('\n');
  const parsed = parseStableFeed(feedText);
  assert.equal(parsed.version, FAKE_DSH_VERSION);
  assert.equal(parsed.url, 'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.5-win-x64.exe');
  assert.equal(parsed.sha512, 'Zm9vYmFyU0hBNTEy');
  assert.equal(parsed.size, 312752944);

  const matching = await resolveInstallerInfo(FAKE_DSH_VERSION, {
    feedUrl: 'https://feed.test/stable.yml',
    fetchImpl: async () => ({ ok: true, text: async () => feedText }),
  });
  assert.equal(matching.verified, true);
  assert.equal(matching.source, 'stable-feed');
  assert.equal(matching.sha512, 'Zm9vYmFyU0hBNTEy');
  assert.equal(matching.url, parsed.url);

  const different = await resolveInstallerInfo('0.2.9', {
    fetchImpl: async () => ({ ok: true, text: async () => feedText }),
  });
  assert.equal(different.verified, false);
  assert.equal(different.source, 'versioned-url');
  assert.equal(different.url, officialInstallerUrl('0.2.9'));
  assert.match(different.feedError, /version-not-in-stable-feed/u);

  const offline = await resolveInstallerInfo(FAKE_DSH_VERSION, {
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(offline.verified, false);
  assert.equal(offline.source, 'versioned-url');
  assert.match(offline.feedError, /offline/u);

  const badUrl = await resolveInstallerInfo(FAKE_DSH_VERSION, {
    fetchImpl: async () => ({ ok: true, text: async () => feedText.replaceAll('download.deepseek.com', 'evil.example') }),
  });
  assert.equal(badUrl.verified, false, '非官方域名的 feed 地址不能被信任');
  assert.throws(() => officialInstallerUrl('../evil'), (error) => error instanceof ExportError && error.code === 'DSH_VERSION_INVALID');
});

// ─── 脱敏 / 完整快照内容 ──────────────────────────────────────

test('prepareExportArtifacts：脱敏包无泄漏、完整包保留凭据且两种包都便携化', async (t) => {
  const fx = await buildFixture(t);
  const raw = await buildLocalSnapshot(fx.rawOptions);
  assert.ok(raw.configFiles.some((file) => file.path === 'home/.credentials.yaml'));

  const sanitized = prepareExportArtifacts(raw, {
    mode: 'sanitized', packages: raw.packages, deviceName: DEVICE_NAME, dshVersion: FAKE_DSH_VERSION, profileName: 'desktop',
  });
  const configNames = sanitized.configFiles.map((file) => file.path);
  assert.equal(configNames.includes('home/.credentials.yaml'), false, '脱敏包不得包含 .credentials.yaml');
  assert.ok(configNames.includes('profile/cordis.patch.yml'));
  assert.equal(sanitized.manifest.deviceName, 'Shared Pack');
  assert.equal(sanitized.redaction.fields > 0, true);
  assert.equal(sanitized.redaction.removedReasons['credential-file'], 1);
  assert.equal(sanitized.redaction.removedReasons['env-file'], 1);
  assert.equal(sanitized.redaction.removedReasons['private-key-file'], 1);

  const pkg = JSON.parse(sanitized.configFiles.find((file) => file.path === 'profile/package.json').bytes.toString('utf8'));
  assert.equal(pkg.dependencies['demo-plugin'], 'link:./plugins/demo-plugin');
  assert.equal('missing-plugin' in pkg.dependencies, false, '未归档的本地插件必须从依赖中移除');
  assert.equal(pkg.dsh.profile.bundles.includes('missing-plugin'), false);
  assert.ok(pkg.dsh.profile.bundles.includes('demo-plugin'));
  assert.equal(pkg.dependencies.jsonwebtoken, '^9.0.0', 'registry 依赖应保留');

  for (const file of sanitized.configFiles) {
    const text = file.bytes.toString('utf8');
    assertNoPlantedSecrets(text, file.path);
    assert.equal(text.includes(PLANTED.email), false, `${file.path} 不应含邮箱`);
    assert.equal(text.includes('C:\\Users\\alice'), false, `${file.path} 不应含本机用户路径`);
    assert.equal(text.includes('C:/Users/alice'), false, `${file.path} 不应含正斜杠形式的本机用户路径`);
  }
  for (const file of sanitized.pluginFiles) {
    const text = file.bytes.toString('utf8');
    if (file.path === 'demo-plugin/binary.bin') continue;
    assertNoPlantedSecrets(text, file.path);
  }
  const pluginList = JSON.parse(sanitized.pluginFiles.find((file) => file.path === '_plugins.json').bytes.toString('utf8'));
  assert.deepEqual(pluginList, [{ name: 'demo-plugin', originalDir: '' }], '_plugins.json 不得保留本机插件路径');
  const settings = JSON.parse(sanitized.pluginFiles.find((file) => file.path === 'demo-plugin/config/settings.json').bytes.toString('utf8'));
  assert.equal(settings.token, 'REDACTED');
  assert.equal(settings.deepseekApiKey, 'REDACTED');
  assert.equal(settings.maxTokens, 4096);
  assert.equal(settings.username, 'REDACTED_EMAIL');
  assert.match(settings.workspace, /REDACTED_USER/u);
  const pluginPkg = JSON.parse(sanitized.pluginFiles.find((file) => file.path === 'demo-plugin/package.json').bytes.toString('utf8'));
  assert.equal(pluginPkg.dependencies.jsonwebtoken, '^9.0.0');
  const patch = sanitized.configFiles.find((file) => file.path === 'profile/cordis.patch.yml').bytes.toString('utf8');
  assert.match(patch, /maxTokens: 8192/u);
  assert.match(patch, /syncCredentials: true/u);
  assert.match(patch, /passwordRef: DSH_WEBDAV_SYNC_PASSWORD/u);
  assert.equal(sanitized.snapshotId.length, 64);

  const full = prepareExportArtifacts(raw, {
    mode: 'full', packages: raw.packages, deviceName: DEVICE_NAME, dshVersion: FAKE_DSH_VERSION, profileName: 'desktop',
  });
  assert.equal(full.redaction, null);
  assert.ok(full.configFiles.some((file) => file.path === 'home/.credentials.yaml'));
  const fullCreds = full.configFiles.find((file) => file.path === 'home/.credentials.yaml').bytes.toString('utf8');
  assert.ok(fullCreds.includes(PLANTED.credentialsKey));
  assert.ok(full.pluginFiles.some((file) => file.path === 'demo-plugin/.env'));
  assert.ok(full.pluginFiles.some((file) => file.path === 'demo-plugin/release.key'));
  assert.equal(full.manifest.deviceName, DEVICE_NAME);
  const fullList = JSON.parse(full.pluginFiles.find((file) => file.path === '_plugins.json').bytes.toString('utf8'));
  assert.equal(fullList[0].originalDir, fx.pluginDir);
  const fullPkg = JSON.parse(full.configFiles.find((file) => file.path === 'profile/package.json').bytes.toString('utf8'));
  assert.equal('missing-plugin' in fullPkg.dependencies, false, '未归档本地依赖在完整包里也要移除，否则目标机 pnpm 无法安装');
  assert.equal(fullPkg.dependencies['demo-plugin'], `link:${fx.pluginDir.replace(/\\/gu, '/')}`);
  assert.ok(full.warnings.some((line) => line.includes('missing-plugin')));
});

// ─── exportEnvironmentPack 与 EXE 决策矩阵 ────────────────────

test('exportEnvironmentPack：生成真实 EXE、可解包、无脱敏泄漏，且重复导出不覆盖', async (t) => {
  const fx = await buildFixture(t);
  const first = await exportFixturePack(fx, 'sanitized');
  assert.equal(first.mode, 'sanitized');
  assert.equal(first.sanitized, true);
  assert.equal(first.secretsIncluded, false);
  assert.equal(first.dshVersion, FAKE_DSH_VERSION);
  assert.match(first.fileName, /^dsh-env-share-20261226-120000Z-desktop\.exe$/u);
  assert.equal(fs_exists(first.path), true);
  assert.ok(first.bytes > 20_000);
  assert.equal(first.plugins, 1);
  assert.ok(first.redaction.fields > 0);
  assert.equal(first.installer.verified, true);
  const exeBytes = new Uint8Array(await readFile(first.path));
  assert.equal(exeBytes[0], 0x4d);
  assert.equal(exeBytes[1], 0x5a);
  const sfx = inspectSfxExecutable(exeBytes);
  assert.equal(sfx.payloadSize, first.payloadBytes);
  assert.equal(sfx.stubSize, first.stubBytes);
  assert.equal(sfx.payloadSha256, first.payloadSha256);
  // 重复导出同一秒：自动改名，不覆盖已有文件
  const second = await exportFixturePack(fx, 'sanitized', { now: NOW });
  assert.equal(path.basename(second.path), 'dsh-env-share-20261226-120000Z-desktop-2.exe');
  assert.notEqual(second.sha256, first.sha256);

  // 用真正的编译引导器解包 payload（这一步同时验证 C# 解包与 pack.meta 读取）
  const extractDir = path.join(fx.root, 'extracted-payload');
  const extracted = runExe(first.path, ['--extract', extractDir]);
  assert.equal(extracted.status, 0, `${extracted.stdout}\n${extracted.stderr}`);
  const payload = await readPayload(extractDir);
  assert.equal(payload.pack.format, 'dsh-env-pack');
  assert.equal(payload.pack.formatVersion, 1);
  assert.equal(payload.pack.mode, 'sanitized');
  assert.equal(payload.pack.sanitized, true);
  assert.equal(payload.pack.deviceName, 'Shared Pack');
  assert.equal(payload.pack.installer.verified, true);
  const meta = parsePackMeta(await readFile(path.join(extractDir, 'pack.meta'), 'utf8'));
  assert.equal(meta.mode, 'sanitized');
  assert.equal(meta.dshVersion, FAKE_DSH_VERSION);
  assert.equal(meta.installerUrl, FAKE_INSTALLER.url);
  assert.equal(meta.installerSha512, FAKE_INSTALLER.sha512);
  assert.equal(existsSync(path.join(extractDir, 'engine', 'restore-cli.mjs')), true);
  assert.equal(existsSync(path.join(extractDir, 'engine', 'apply.mjs')), true);
  // 解包后的所有文件与元数据不能含凭据/令牌/设备名/邮箱/本机用户路径
  const allText = [
    await readFile(path.join(extractDir, 'pack.json'), 'utf8'),
    await readFile(path.join(extractDir, 'pack.meta'), 'utf8'),
    ...payload.configEntries.map((entry) => Buffer.from(entry.bytes).toString('utf8')),
    ...payload.pluginEntries.map((entry) => Buffer.from(entry.bytes).toString('utf8')),
  ].join('\n');
  assertNoPlantedSecrets(allText, '解包后的整合包');
  assert.equal(allText.includes(DEVICE_NAME), false, '脱敏包不应出现来源设备名');
  assert.equal(allText.includes('\\Users\\alice'), false, '脱敏包不应出现来源用户名路径');
  assert.equal(payload.configEntries.some((entry) => entry.name === 'home/.credentials.yaml'), false);

  // 状态里记录最近一次导出，供设置页显示与「在文件夹中显示」使用
  const state = JSON.parse(await readFile(path.join(fx.home, 'webdav-sync', 'state.json'), 'utf8'));
  assert.equal(state.lastExport.mode, 'sanitized');
  assert.equal(path.basename(state.lastExport.path), 'dsh-env-share-20261226-120000Z-desktop-2.exe');
  assert.equal(exportFileName('full', 'desktop', NOW), 'dsh-env-full-20261226-120000Z-desktop.exe');
});

test('RPC 接线：export 端点读取配置、返回可下载文件并写状态；未知模式与打开非最近导出文件被拒', async (t) => {
  const fx = await buildFixture(t);
  const installDir = path.join(fx.root, 'dsh-install-anchor');
  await mkdir(installDir, { recursive: true });
  await writeFile(path.join(installDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: FAKE_DSH_VERSION }));
  const previousHome = process.env.DSH_HOME;
  const previousInstall = process.env.DSH_INSTALL_DIR;
  const previousNodeExe = process.env.DSH_NODE_EXECUTABLE;
  const previousVersion = process.env.DSH_VERSION;
  const previousFetch = globalThis.fetch;
  process.env.DSH_HOME = fx.home;
  process.env.DSH_INSTALL_DIR = installDir;
  const feedText = [
    `version: ${FAKE_DSH_VERSION}`,
    'files:',
    '  - url: >-',
    `      ${FAKE_INSTALLER.url}`,
    '    size: 123456',
    '    sha512: >-',
    `      ${FAKE_INSTALLER.sha512}`,
    'path: >-',
    `  ${FAKE_INSTALLER.url}`,
    'sha512: >-',
    `  ${FAKE_INSTALLER.sha512}`,
  ].join('\n');
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => feedText });
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    if (previousInstall === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = previousInstall;
    if (previousNodeExe === undefined) delete process.env.DSH_NODE_EXECUTABLE;
    else process.env.DSH_NODE_EXECUTABLE = previousNodeExe;
    if (previousVersion === undefined) delete process.env.DSH_VERSION;
    else process.env.DSH_VERSION = previousVersion;
  });
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { dir: fx.profileDir, name: 'desktop' };
      if (name === 'credentials') return { resolve: async () => undefined };
      return undefined;
    },
    logger: quietLogger,
  };
  const config = exportOptions(fx.exportDir);
  await mkdir(path.join(fx.home, 'webdav-sync'), { recursive: true });
  await writeFile(
    path.join(fx.home, 'webdav-sync', 'state.json'),
    JSON.stringify({ lastError: 'old-export-error', lastErrorAt: 1, lastErrorSource: 'export' }),
  );
  const runtime = { busy: false };
  const handler = createRpcHandler(ctx, config, runtime);
  const response = await handler('export', { mode: 'sanitized' }, undefined);
  assert.equal(response.ok, true, JSON.stringify(response.error ?? {}));
  assert.equal(runtime.busy, false, '导出结束必须释放互斥锁');
  const value = response.value;
  assert.equal(value.mode, 'sanitized');
  assert.equal(value.sanitized, true);
  assert.equal(value.secretsIncluded, false);
  assert.equal(existsSync(value.path), true);
  assert.ok(value.installer.verified, '应经 RPC 内部读取官方清单并记录已校验的安装包');
  assert.equal(value.path.startsWith(fx.exportDir), true);
  const status = await buildStatus(ctx, config, runtime);
  assert.equal(status.platform.exportDir, fx.exportDir);
  assert.equal(status.state.lastExport.mode, 'sanitized');
  assert.equal(status.state.lastExport.path, value.path);
  assert.equal(status.state.lastExport.dshVersion, FAKE_DSH_VERSION);
  assert.equal(status.state.lastError, null, '导出成功后应清掉上一次导出/操作留下的旧错误，避免状态区显示过期失败');

  const badMode = await handler('export', { mode: 'something-else' }, undefined);
  assert.equal(badMode.ok, false);
  assert.equal(badMode.error.code, 'EXPORT_BAD_MODE');
  const badReveal = await handler('reveal', { path: path.join(fx.root, 'other.exe') }, undefined);
  assert.equal(badReveal.ok, false);
  assert.equal(badReveal.error.code, 'EXPORT_NOT_FOUND');
  // 导出目录不可写 / 无 DSH 版本时返回可读错误码，而不是异常穿透
  delete process.env.DSH_INSTALL_DIR;
  delete process.env.DSH_NODE_EXECUTABLE;
  process.env.DSH_VERSION = '';
  const noVersion = await handler('export', { mode: 'sanitized' }, undefined);
  assert.equal(noVersion.ok, false);
  assert.equal(noVersion.error.code, 'DSH_VERSION_UNKNOWN');
});

test('resolveDshVersion：桌面版 DSH 位于带空格目录时也能通过 dsh.cmd 兜底读出（真实乱码/空串回归）', async (t) => {
  const fx = await buildFixture(t);
  const fakeExeDir = path.join(fx.root, 'DeepSeek Harness');
  const cliDir = path.join(fakeExeDir, 'resources', 'runtime', 'cli', 'bin');
  await mkdir(cliDir, { recursive: true });
  const cmd = path.join(cliDir, 'dsh.cmd');
  await writeFile(cmd, '@echo off\r\necho 0.3.0-rc.5\r\n');
  const saved = {
    install: process.env.DSH_INSTALL_DIR,
    nodeExe: process.env.DSH_NODE_EXECUTABLE,
    version: process.env.DSH_VERSION,
  };
  t.after(() => {
    for (const [key, value] of [['DSH_INSTALL_DIR', saved.install], ['DSH_NODE_EXECUTABLE', saved.nodeExe], ['DSH_VERSION', saved.version]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.DSH_INSTALL_DIR;
  delete process.env.DSH_VERSION;
  // 只需要 dirname(fakeExe)；文件本身不要求存在
  process.env.DSH_NODE_EXECUTABLE = path.join(fakeExeDir, 'DeepSeek Harness.exe');
  const version = await resolveDshVersion({ get: () => undefined });
  assert.equal(version, '0.3.0-rc.5');
});

function fs_exists(filePath) {
  return existsSync(filePath);
}

test('引导器版本决策矩阵：已安装匹配 / 不一致提示或覆盖 / 保留 / 未安装', async (t) => {
  const fx = await buildFixture(t);
  const exported = await exportFixturePack(fx, 'sanitized');
  const matchingRoot = await makeFakeInstall(path.join(fx.root, 'install-match'), FAKE_DSH_VERSION);
  const oldRoot = await makeFakeInstall(path.join(fx.root, 'install-old'), OLD_DSH_VERSION);
  const absentRoot = path.join(fx.root, 'install-absent');
  const baseEnv = { DSH_HOME: fx.home };

  const dry = (args, installRoot) =>
    runExe(exported.path, ['--dry-run', ...args], {
      ...baseEnv,
      DSH_ENV_RESTORE_INSTALL_ROOT: installRoot,
    });

  const match = dry([], matchingRoot);
  assert.equal(match.status, 0, match.stderr);
  assert.match(match.stdout, /^installed=true$/mu);
  assert.match(match.stdout, /^installedVersion=0\.3\.0-rc\.5$/mu);
  assert.match(match.stdout, /^action=apply-only$/mu);
  assert.match(match.stdout, /^overwrite=false$/mu);
  assert.match(match.stdout, /^requiresPrompt=false$/mu);

  // 版本不一致、非交互默认：必须走“询问是否覆盖”分支
  const mismatch = dry([], oldRoot);
  assert.equal(mismatch.status, 0, mismatch.stderr);
  assert.match(mismatch.stdout, /^installed=true$/mu);
  assert.match(mismatch.stdout, /^installedVersion=0\.2\.0$/mu);
  assert.match(mismatch.stdout, /^action=prompt$/mu);
  assert.match(mismatch.stdout, /^overwrite=false$/mu);
  assert.match(mismatch.stdout, /^requiresPrompt=true$/mu);
  // 交互弹窗代码在源码中锁住：三按钮 YesNoCancel（是=覆盖，否=保留继续，取消=退出）
  const launcherSource = await readFile(new URL('../bootstrap/restore-launcher.cs', import.meta.url), 'utf8');
  assert.match(launcherSource, /MessageBoxButtons\.YesNoCancel/u);
  assert.match(launcherSource, /是否覆盖安装/u);
  assert.match(launcherSource, /保留现有 DSH 版本，继续恢复插件与配置/u);

  const overwrite = dry(['--yes'], oldRoot);
  assert.equal(overwrite.status, 0, overwrite.stderr);
  assert.match(overwrite.stdout, /^action=overwrite$/mu);
  assert.match(overwrite.stdout, /^overwrite=true$/mu);
  assert.match(overwrite.stdout, /^requiresPrompt=false$/mu);

  const keepNo = dry(['--no'], oldRoot);
  assert.equal(keepNo.status, 0, keepNo.stderr);
  assert.match(keepNo.stdout, /^action=apply-only$/mu);
  assert.match(keepNo.stdout, /^overwrite=false$/mu);

  // --silent 且没有 --yes：默认保留现有版本并继续恢复
  const keepSilent = dry(['--silent'], oldRoot);
  assert.equal(keepSilent.status, 0, keepSilent.stderr);
  assert.match(keepSilent.stdout, /^action=apply-only$/mu);

  // 未安装：不询问，直接安装
  const absent = dry([], absentRoot);
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /^installed=false$/mu);
  assert.match(absent.stdout, /^installedVersion=$/mu);
  assert.match(absent.stdout, /^action=install$/mu);
  assert.match(absent.stdout, /^requiresPrompt=false$/mu);
  const absentNone = dry([], '__none__');
  assert.match(absentNone.stdout, /^installed=false$/mu);
  assert.match(absentNone.stdout, /^action=install$/mu);
});

test('引导器拒绝被篡改的 EXE 载荷与 pack.json（反向证据）', async (t) => {
  const fx = await buildFixture(t);
  const exported = await exportFixturePack(fx, 'sanitized');
  const good = await readFile(exported.path);
  const corrupted = Buffer.from(good);
  const payloadStart = good.length - 56 - exported.payloadBytes;
  corrupted[payloadStart + Math.floor(exported.payloadBytes / 2)] ^= 0xff;
  const corruptedPath = path.join(fx.root, 'tampered.exe');
  await writeFile(corruptedPath, corrupted);
  const result = runExe(corruptedPath, ['--silent', '--extract', path.join(fx.root, 'tampered-out')]);
  assert.equal(result.status, 1);
  assert.match(`${result.stdout}\n${result.stderr}`, /SHA-256 校验失败|校验失败/u);
  assert.equal(existsSync(path.join(fx.root, 'tampered-out')), false, '校验失败时不应解出任何文件');

  // payload 内部被改写（重新打包 footer 哈希以绕过外层）：恢复引擎自己校验 manifest/artifact 哈希
  const extractDir = path.join(fx.root, 'payload-for-tamper');
  assert.equal(runExe(exported.path, ['--extract', extractDir]).status, 0);
  const configPath = path.join(extractDir, 'snapshot', 'config.zip');
  const configBytes = Buffer.from(await readFile(configPath));
  configBytes[Math.floor(configBytes.length / 2)] ^= 0x01;
  await writeFile(configPath, configBytes);
  const targetHome = path.join(fx.root, 'tamper-home');
  await assert.rejects(
    restoreEnvironmentPack({
      payloadDir: extractDir,
      dshHome: targetHome,
      profileName: 'desktop',
      skipInstall: true,
    }),
    (error) => /校验失败|manifest|解包/u.test(error.message) && /RESTORE_/u.test(error.code),
  );
  assert.equal(existsSync(path.join(targetHome, 'profiles')), false, '校验失败时不应写入目标 DSH_HOME');
});

// ─── 真实 EXE 的端到端恢复 ───────────────────────────────────

test('真实 EXE：已安装且版本匹配 → 不重装，只添加插件并写好配置（脱敏包）', async (t) => {
  const fx = await buildFixture(t);
  const exported = await exportFixturePack(fx, 'sanitized');
  const installRoot = await makeFakeInstall(path.join(fx.root, 'fake-install'), FAKE_DSH_VERSION);
  const targetHome = path.join(fx.root, 'target-home');
  const pnpmLog = path.join(fx.root, 'pnpm.log');
  const workdir = path.join(fx.root, 'work');
  const run = runExe(
    exported.path,
    ['--silent', '--no-launch', '--skip-process-check', '--workdir', workdir],
    {
      DSH_HOME: targetHome,
      DSH_ENV_RESTORE_INSTALL_ROOT: installRoot,
      FAKE_PNPM_LOG: pnpmLog,
    },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /检测到已安装 DeepSeek Harness 0\.3\.0-rc\.5/u);
  assert.match(run.stdout, /配置与插件恢复完成/u);
  const result = JSON.parse(await readFile(path.join(workdir, 'restore-result.json'), 'utf8'));
  assert.equal(result.ok, true);
  assert.equal(result.stage, 'done');
  assert.equal(result.mode, 'sanitized');
  assert.equal(result.sanitized, true);
  assert.equal(result.credentialsIncluded, false);
  assert.equal(result.install.ok, true);
  assert.deepEqual(result.install.results.map((item) => item.target).sort(), ['plugin:demo-plugin', 'profile']);
  assert.equal(result.install.results.every((item) => item.ok), true);
  assert.equal(result.plugins.length, 1);
  assert.equal(result.plugins[0].name, 'demo-plugin');

  const targetProfile = path.join(targetHome, 'profiles', 'desktop');
  const targetPlugin = path.join(targetProfile, 'plugins', 'demo-plugin');
  assert.equal(existsSync(path.join(targetPlugin, 'index.js')), true);
  assert.equal(existsSync(path.join(targetPlugin, '.env')), false, '脱敏包不应恢复 .env');
  assert.equal(existsSync(path.join(targetHome, '.credentials.yaml')), false, '脱敏包不应写入凭据');
  assert.equal(existsSync(path.join(targetProfile, 'cordis.yml')), true);
  assert.equal(existsSync(path.join(targetProfile, 'pnpm-workspace.yaml')), true);
  const targetPkg = JSON.parse(await readFile(path.join(targetProfile, 'package.json'), 'utf8'));
  assert.equal(targetPkg.dependencies['demo-plugin'], 'link:./plugins/demo-plugin');
  assert.equal('missing-plugin' in targetPkg.dependencies, false);
  assert.equal(targetPkg.dependencies.jsonwebtoken, '^9.0.0');
  assert.ok(targetPkg.dsh.profile.bundles.includes('@deepseek-ai/dsh-desktop-host'));
  assert.ok(targetPkg.dsh.profile.bundles.includes('demo-plugin'));
  // 不覆盖来源机上的插件源码仓库
  assert.equal(existsSync(path.join(fx.pluginDir, '.env')), true, '恢复不得动来源插件目录');
  const targetSettings = JSON.parse(await readFile(path.join(targetPlugin, 'config', 'settings.json'), 'utf8'));
  assert.equal(targetSettings.token, 'REDACTED');
  assert.equal(targetSettings.maxTokens, 4096);
  const targetProfilePatch = await readFile(path.join(targetProfile, 'cordis.patch.yml'), 'utf8');
  assertNoPlantedSecrets(targetProfilePatch, '恢复后的 profile patch');
  assert.equal(targetProfilePatch.includes(PLANTED.email), false);
  assert.equal(targetProfilePatch.includes('\\Users\\alice'), false);
  const targetHomePatch = await readFile(path.join(targetHome, 'cordis.patch.yml'), 'utf8');
  assertNoPlantedSecrets(targetHomePatch, '恢复后的 home patch');
  assert.equal(targetHomePatch.includes(PLANTED.homeToken), false);

  const installs = (await readFile(pnpmLog, 'utf8')).trim().split(/\r?\n/u).map((line) => JSON.parse(line));
  assert.equal(installs.length, 2);
  assert.equal(installs.some((item) => item.cwd === targetProfile), true);
  assert.equal(installs.some((item) => item.cwd === targetPlugin), true);
  assert.ok(installs.every((item) => item.args.join(' ') === 'install'));
  assert.equal(existsSync(path.join(targetHome, 'webdav-sync', 'last-pack-restore.json')), true);
});

test('真实 EXE：未安装 DSH → 调安装器装好后导入完整包（含凭据）', async (t) => {
  const fx = await buildFixture(t);
  const exported = await exportFixturePack(fx, 'full');
  assert.equal(exported.mode, 'full');
  assert.equal(exported.secretsIncluded, true);
  const installer = await compileCSharp(t, FAKE_INSTALLER_SOURCE, 'fake-installer');
  const pnpmTemplate = path.join(fx.root, 'pnpm-template.mjs');
  await writeFile(pnpmTemplate, FAKE_PNPM_SOURCE);
  const installRoot = path.join(fx.root, 'fresh-install');
  const targetHome = path.join(fx.root, 'target-home');
  const pnpmLog = path.join(fx.root, 'pnpm.log');
  const installerLog = path.join(fx.root, 'installer.log');
  const workdir = path.join(fx.root, 'work');
  assert.equal(existsSync(installRoot), false);
  const run = runExe(
    exported.path,
    ['--silent', '--no-launch', '--skip-process-check', '--installer', installer, '--workdir', workdir],
    {
      DSH_HOME: targetHome,
      DSH_ENV_RESTORE_INSTALL_ROOT: installRoot,
      FAKE_INSTALLER_LOG: installerLog,
      FAKE_INSTALLER_VERSION: FAKE_DSH_VERSION,
      FAKE_NODE_SRC: process.execPath,
      FAKE_PNPM_SRC: pnpmTemplate,
      FAKE_PNPM_LOG: pnpmLog,
    },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /未检测到已安装的 DeepSeek Harness/u);
  assert.match(run.stdout, /安装完成/u);
  const installerCalls = (await readFile(installerLog, 'utf8')).trim().split(/\r?\n/u);
  assert.equal(installerCalls.length, 1);
  assert.match(installerCalls[0], /^\/S \| root=/u, '全新安装应静默调用安装器且不传 /D=');
  assert.equal(existsSync(path.join(installRoot, 'DeepSeek Harness.exe')), true);
  const result = JSON.parse(await readFile(path.join(workdir, 'restore-result.json'), 'utf8'));
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'full');
  assert.equal(result.credentialsIncluded, true);
  const restoredCreds = await readFile(path.join(targetHome, '.credentials.yaml'), 'utf8');
  assert.ok(restoredCreds.includes(PLANTED.credentialsKey), '完整包必须恢复凭据文件');
  const targetPlugin = path.join(targetHome, 'profiles', 'desktop', 'plugins', 'demo-plugin');
  assert.equal(existsSync(path.join(targetPlugin, '.env')), true, '完整包恢复的插件保留原文件');
  assert.equal(existsSync(path.join(targetPlugin, 'release.key')), true);
  const installs = (await readFile(pnpmLog, 'utf8')).trim().split(/\r?\n/u).map((line) => JSON.parse(line));
  assert.equal(installs.length, 2);
});

test('真实 EXE：已安装但版本不一致 → --yes 覆盖安装（/D=原目录）再导入；--no 保留旧版并恢复', async (t) => {
  const fx = await buildFixture(t);
  const exported = await exportFixturePack(fx, 'sanitized');
  const installer = await compileCSharp(t, FAKE_INSTALLER_SOURCE, 'fake-installer');
  const pnpmTemplate = path.join(fx.root, 'pnpm-template.mjs');
  await writeFile(pnpmTemplate, FAKE_PNPM_SOURCE);
  const installRoot = await makeFakeInstall(path.join(fx.root, 'old-install'), OLD_DSH_VERSION);
  const targetHome = path.join(fx.root, 'target-home-overwrite');
  const pnpmLog = path.join(fx.root, 'pnpm-overwrite.log');
  const installerLog = path.join(fx.root, 'installer-overwrite.log');
  const workdir = path.join(fx.root, 'work-overwrite');
  const run = runExe(
    exported.path,
    ['--silent', '--yes', '--no-launch', '--skip-process-check', '--installer', installer, '--workdir', workdir],
    {
      DSH_HOME: targetHome,
      DSH_ENV_RESTORE_INSTALL_ROOT: installRoot,
      FAKE_INSTALLER_LOG: installerLog,
      FAKE_INSTALLER_VERSION: FAKE_DSH_VERSION,
      FAKE_NODE_SRC: process.execPath,
      FAKE_PNPM_SRC: pnpmTemplate,
      FAKE_PNPM_LOG: pnpmLog,
    },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /版本不一致（已安装 0\.2\.0，整合包 0\.3\.0-rc\.5）：将覆盖安装/u);
  const installerCalls = (await readFile(installerLog, 'utf8')).trim().split(/\r?\n/u);
  assert.equal(installerCalls.length, 1);
  assert.ok(installerCalls[0].startsWith('/S /D='), `覆盖安装必须带 /D= 原安装目录：${installerCalls[0]}`);
  assert.ok(installerCalls[0].includes(installRoot));
  const installedVersion = (await readFile(path.join(installRoot, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'), 'utf8')).trim();
  assert.ok(installedVersion.includes(FAKE_DSH_VERSION), '覆盖安装后版本应变为整合包对应版本');
  const result = JSON.parse(await readFile(path.join(workdir, 'restore-result.json'), 'utf8'));
  assert.equal(result.ok, true);
  assert.equal(result.sanitized, true);
  assert.equal(existsSync(path.join(targetHome, 'profiles', 'desktop', 'plugins', 'demo-plugin', 'index.js')), true);

  // 选择 --no：不调用安装器，保留旧版本并继续恢复插件与配置
  const fx2 = await buildFixture(t);
  const exported2 = await exportFixturePack(fx2, 'sanitized');
  const oldRoot2 = await makeFakeInstall(path.join(fx2.root, 'old-install'), OLD_DSH_VERSION);
  const keepInstallerLog = path.join(fx2.root, 'installer-keep.log');
  const keepHome = path.join(fx2.root, 'target-home-keep');
  const keepPnpmLog = path.join(fx2.root, 'pnpm-keep.log');
  const keepWork = path.join(fx2.root, 'work-keep');
  const keepRun = runExe(
    exported2.path,
    ['--silent', '--no', '--no-launch', '--skip-process-check', '--installer', installer, '--workdir', keepWork],
    {
      DSH_HOME: keepHome,
      DSH_ENV_RESTORE_INSTALL_ROOT: oldRoot2,
      FAKE_INSTALLER_LOG: keepInstallerLog,
      FAKE_INSTALLER_VERSION: FAKE_DSH_VERSION,
      FAKE_PNPM_LOG: keepPnpmLog,
    },
  );
  assert.equal(keepRun.status, 0, `${keepRun.stdout}\n${keepRun.stderr}`);
  assert.match(keepRun.stdout, /选择保留现有版本 0\.2\.0，继续恢复插件与配置/u);
  assert.equal(existsSync(keepInstallerLog), false, '选择不覆盖时不应调用安装器');
  const keepVersion = (await readFile(path.join(oldRoot2, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'), 'utf8')).trim();
  assert.ok(keepVersion.includes(OLD_DSH_VERSION), '不覆盖时旧版本保持不变');
  const keepResult = JSON.parse(await readFile(path.join(keepWork, 'restore-result.json'), 'utf8'));
  assert.equal(keepResult.ok, true);
  assert.equal(existsSync(path.join(keepHome, 'profiles', 'desktop', 'plugins', 'demo-plugin', 'index.js')), true);
  assert.equal(existsSync(path.join(keepHome, '.credentials.yaml')), false, '脱敏包即使对旧版本也不写凭据');
});

test('真实 EXE：已安装环境下覆盖恢复前先备份，完整包写回凭据且插件落到 profile/plugins 并写相对依赖', async (t) => {
  const fx = await buildFixture(t);
  const exported = await exportFixturePack(fx, 'full');
  const installRoot = await makeFakeInstall(path.join(fx.root, 'fake-install'), FAKE_DSH_VERSION);
  const targetHome = path.join(fx.root, 'target-home');
  const targetProfile = path.join(targetHome, 'profiles', 'desktop');
  await mkdir(targetProfile, { recursive: true });
  await writeFile(path.join(targetProfile, 'package.json'), '{"name":"old-profile","dependencies":{},"dsh":{"profile":{"bundles":[]}}}\n');
  await writeFile(path.join(targetProfile, 'cordis.patch.yml'), '- id: old\n  config:\n    enabled: false\n');
  await writeFile(path.join(targetHome, '.credentials.yaml'), `old: ${PLANTED.existingCredential}\n`);
  const pnpmLog = path.join(fx.root, 'pnpm.log');
  const workdir = path.join(fx.root, 'work');
  const run = runExe(
    exported.path,
    ['--silent', '--no-launch', '--skip-process-check', '--workdir', workdir],
    { DSH_HOME: targetHome, DSH_ENV_RESTORE_INSTALL_ROOT: installRoot, FAKE_PNPM_LOG: pnpmLog },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const result = JSON.parse(await readFile(path.join(workdir, 'restore-result.json'), 'utf8'));
  assert.equal(result.ok, true);
  assert.ok(result.backedUp >= 3, `应备份被覆盖的 profile 文件与旧凭据（实际 ${result.backedUp}）`);
  assert.equal(existsSync(path.join(result.backupDir, 'profile', 'package.json')), true);
  assert.equal(existsSync(path.join(result.backupDir, 'home', '.credentials.yaml')), true);
  const backupCreds = await readFile(path.join(result.backupDir, 'home', '.credentials.yaml'), 'utf8');
  assert.ok(backupCreds.includes(PLANTED.existingCredential));
  const currentCreds = await readFile(path.join(targetHome, '.credentials.yaml'), 'utf8');
  assert.ok(currentCreds.includes(PLANTED.credentialsKey));
  const targetPkg = JSON.parse(await readFile(path.join(targetProfile, 'package.json'), 'utf8'));
  assert.equal(targetPkg.dependencies['demo-plugin'], 'link:./plugins/demo-plugin');
  assert.equal(targetPkg.name, 'dsh-profile-desktop');
  assert.ok(targetPkg.dsh.profile.bundles.includes('@deepseek-ai/dsh-desktop-host'));
  const installs = (await readFile(pnpmLog, 'utf8')).trim().split(/\r?\n/u).map((line) => JSON.parse(line));
  assert.equal(installs.length, 2);
});
