/**
 * 插件包大小 / 文件数上限回归。
 *
 * 真实环境的 24 个本地插件约 24 MiB（1,373 个文件），旧默认 20 MiB 会让自动同步与导出
 * 全部以 PLUGIN_TOO_LARGE 中止（界面显示「插件包总大小超过上限（20 MiB）」）。
 * 这里锁住：新默认 128 MiB、旧默认自动跟随、自定义上限保留、超限报错带当前值与上限、
 * 文件数超限不再错误地提示调大 maxPluginBytes，以及清单与 patch 的默认值防漂移。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ARTIFACT_MAX_BYTES,
  LEGACY_ARTIFACT_MAX_BYTES,
  LEGACY_PLUGIN_MAX_BYTES,
  PLUGIN_MAX_BYTES,
  PLUGIN_MAX_FILES,
  buildLocalSnapshot,
  effectiveArtifactMaxBytes,
  effectivePluginMaxFiles,
  effectivePluginMaxBytes,
  resolveOptions,
} from '../index.js';

async function makeFixture(t, { indexBytes = 2048, fileCount = 2 } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-env-sync-limit-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => {}));
  const home = path.join(root, 'home');
  const profileDir = path.join(home, 'profiles', 'desktop');
  const pluginDir = path.join(root, 'src', 'demo-plugin');
  await mkdir(profileDir, { recursive: true });
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    path.join(profileDir, 'package.json'),
    `${JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'demo-plugin': `link:${pluginDir.replace(/\\/gu, '/')}` },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'demo-plugin'] } },
    }, null, 2)}\n`,
  );
  await writeFile(path.join(pluginDir, 'index.js'), 'a'.repeat(indexBytes));
  if (fileCount > 1) await writeFile(path.join(pluginDir, 'package.json'), '{}');
  if (fileCount > 2) await writeFile(path.join(pluginDir, 'extra.txt'), 'extra');
  return { root, home, profileDir, pluginDir };
}

const baseOptions = (fx) => ({
  profileDir: fx.profileDir,
  dshHome: fx.home,
  profileName: 'desktop',
  deviceName: 'test',
  dshVersion: '0.3.0-rc.5',
  syncCredentials: false,
});

test('新默认上限 128 MiB / 文件 10000；旧默认 20 MiB 与 64 MiB 自动跟随新默认；自定义值保留', () => {
  assert.equal(PLUGIN_MAX_BYTES, 128 * 1024 * 1024);
  assert.equal(ARTIFACT_MAX_BYTES, 128 * 1024 * 1024);
  assert.equal(PLUGIN_MAX_FILES, 10_000);
  assert.equal(LEGACY_PLUGIN_MAX_BYTES, 20 * 1024 * 1024);
  assert.equal(LEGACY_ARTIFACT_MAX_BYTES, 64 * 1024 * 1024);

  const legacy = resolveOptions({}, {
    maxPluginBytes: { get: () => LEGACY_PLUGIN_MAX_BYTES },
    maxArtifactBytes: { get: () => LEGACY_ARTIFACT_MAX_BYTES },
  });
  assert.equal(legacy.maxPluginBytes, PLUGIN_MAX_BYTES, '旧 profile 里写死的 20 MiB 默认必须自动按 128 MiB 处理');
  assert.equal(legacy.maxArtifactBytes, ARTIFACT_MAX_BYTES, '旧 profile 里写死的 64 MiB 默认必须自动按 128 MiB 处理');

  const defaults = resolveOptions({}, {});
  assert.equal(defaults.maxPluginBytes, PLUGIN_MAX_BYTES);
  assert.equal(defaults.maxArtifactBytes, ARTIFACT_MAX_BYTES);
  assert.equal(defaults.maxPluginFiles, PLUGIN_MAX_FILES);

  const custom = resolveOptions({}, {
    maxPluginBytes: { get: () => 5 * 1024 * 1024 },
    maxArtifactBytes: { get: () => 7 * 1024 * 1024 },
    maxPluginFiles: { get: () => 42 },
  });
  assert.equal(custom.maxPluginBytes, 5 * 1024 * 1024, '非旧默认的自定义上限必须保留');
  assert.equal(custom.maxArtifactBytes, 7 * 1024 * 1024);
  assert.equal(custom.maxPluginFiles, 42);
  assert.equal(effectivePluginMaxBytes(LEGACY_PLUGIN_MAX_BYTES + 1), LEGACY_PLUGIN_MAX_BYTES + 1);
  assert.equal(effectiveArtifactMaxBytes(LEGACY_ARTIFACT_MAX_BYTES + 1), LEGACY_ARTIFACT_MAX_BYTES + 1);
  assert.equal(effectivePluginMaxBytes(0), PLUGIN_MAX_BYTES);
  assert.equal(effectiveArtifactMaxBytes(Number.NaN), ARTIFACT_MAX_BYTES);
  assert.equal(effectivePluginMaxFiles(42), 42);
  assert.equal(effectivePluginMaxFiles(0), PLUGIN_MAX_FILES);
  assert.equal(effectivePluginMaxFiles(1.5), PLUGIN_MAX_FILES);
});

test('cordis.patch.yml 的默认值与代码常量一致（防漂移）', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.match(patch, new RegExp(`^\\s*maxArtifactBytes: ${ARTIFACT_MAX_BYTES}$`, 'mu'));
  assert.match(patch, new RegExp(`^\\s*maxPluginBytes: ${PLUGIN_MAX_BYTES}$`, 'mu'));
  assert.match(patch, new RegExp(`^\\s*maxPluginFiles: ${PLUGIN_MAX_FILES}$`, 'mu'));
});

test('默认上限允许超过旧 20 MiB 的插件包（21 MiB 真实文件不再触发 PLUGIN_TOO_LARGE）', async (t) => {
  const fx = await makeFixture(t, { indexBytes: 21 * 1024 * 1024, fileCount: 1 });
  const snapshot = await buildLocalSnapshot({
    ...baseOptions(fx),
    maxPluginBytes: PLUGIN_MAX_BYTES,
  });
  assert.equal(snapshot.packages.length, 1);
  assert.equal(snapshot.pluginsZip.size < 30 * 1024 * 1024, true, '21 MiB 重复字符压缩后应很小');
  assert.equal(snapshot.pluginFiles.some((file) => file.path === 'demo-plugin/index.js'), true);
});

test('超过显式 maxPluginBytes：报错带当前字节数 / 上限字节数并提示可调 maxPluginBytes', async (t) => {
  const fx = await makeFixture(t, { indexBytes: 2048 });
  await assert.rejects(
    buildLocalSnapshot({ ...baseOptions(fx), maxPluginBytes: 1024 }),
    (error) => {
      assert.equal(error.code, 'PLUGIN_TOO_LARGE');
      assert.match(error.message, /当前 2048 字节 \/ 上限 1024 字节/u);
      assert.match(error.message, /maxPluginBytes/u);
      return true;
    },
  );
});

test('文件数超限：报错区分当前/上限文件数，并指向真正生效的 maxPluginFiles', async (t) => {
  const fx = await makeFixture(t, { indexBytes: 100, fileCount: 2 });
  await assert.rejects(
    buildLocalSnapshot({ ...baseOptions(fx), maxPluginFiles: 1, maxPluginBytes: PLUGIN_MAX_BYTES }),
    (error) => {
      assert.equal(error.code, 'PLUGIN_TOO_LARGE');
      assert.match(error.message, /当前 2 个 \/ 上限 1 个/u);
      assert.equal(error.message.includes('maxPluginBytes'), false, '文件数上限不受 maxPluginBytes 控制');
      assert.match(error.message, /maxPluginFiles/u);
      return true;
    },
  );
  assert.equal(effectivePluginMaxBytes(LEGACY_PLUGIN_MAX_BYTES), PLUGIN_MAX_BYTES);
});
