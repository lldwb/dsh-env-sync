/**
 * 身份契约测试（更名/扩展后的防漂移门禁）。
 *
 * 本插件历史上从 `dsh-webdav-sync / WebDAV 云同步 / webdav-sync` 更名为
 * `dsh-env-sync / 环境同步与整合包 / env-sync`，一次更名牵涉包名、Loader 行 id/name、
 * 设置命名空间、RPC 通道、client module id、行配置槽位 key、插画键、locale 标题、
 * DOM id 与 profile patch 行。任何一处漏改都不会在单文件测试里报错，只会静默回落。
 *
 * 这里把「会一起变」与「必须保持稳定」的两类标识分成两组锁住：
 * - 可改名的一组以 package.json / index.js 的导出为源，交叉核对 cordis.patch.yml、client.js、locale；
 * - 兼容面（远端协议 format、凭据引用、数据目录）单独断言保持不变，避免改名连带丢掉旧数据。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ARTIFACT_MAX_BYTES,
  DEFAULT_PASSWORD_REF,
  PLUGIN_MAX_BYTES,
  PLUGIN_MAX_FILES,
  PLUGIN_VERSION,
  RPC_CHANNEL,
  name as ROW_ID,
  syncDataDir,
} from '../index.js';
import { PROTOCOL_FORMAT, PROTOCOL_VERSION } from '../lib/snapshot.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');
const pkg = JSON.parse(read('package.json'));
const patch = read('cordis.patch.yml');
const client = read('client.js');
const zh = JSON.parse(read('locale/zh.json'));
const en = JSON.parse(read('locale/en.json'));

test('包名 / 版本 / Loader 行 id 与 cordis.patch.yml、index.js 导出一致', () => {
  assert.equal(pkg.name, 'dsh-env-sync');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/u);
  assert.equal(PLUGIN_VERSION, pkg.version);
  assert.equal(ROW_ID, 'env-sync');
  assert.equal(RPC_CHANNEL, '/dsh-env-sync');
  assert.equal(DEFAULT_PASSWORD_REF, 'DSH_WEBDAV_SYNC_PASSWORD');

  const rowId = /^\s+- id:\s*(\S+)\s*$/mu.exec(patch)?.[1];
  const rowName = /^\s+name:\s*(\S+)\s*$/mu.exec(patch)?.[1];
  assert.equal(rowId, ROW_ID, 'cordis.patch.yml 的行 id 必须等于 index.js 的 name（设置命名空间）');
  assert.equal(rowName, pkg.name, 'cordis.patch.yml 的 name 必须等于包名');
});

test('client.js 的 module id / 设置命名空间 / 槽位 key / RPC / 插画键 / 密码引用全部一致', () => {
  const moduleId = /__ModuleLoader__\.load\(\{\s*\n\s*id:\s*'([^']+)'/u.exec(client)?.[1];
  const settingsNs = /const SETTINGS_NS = '([^']+)';/u.exec(client)?.[1];
  const rowKey = /const ROW_CONFIG_KEY = '([^']+)';/u.exec(client)?.[1];
  const rpc = /const RPC_CHANNEL = '([^']+)';/u.exec(client)?.[1];
  const passwordRef = /const PASSWORD_REF = '([^']+)';/u.exec(client)?.[1];
  const artworkId = /const ITEM_ARTWORK_ID = '([^']+)';/u.exec(client)?.[1];
  const localeNs = /const NS = '([^']+)';/u.exec(client)?.[1];
  assert.equal(moduleId, pkg.name);
  assert.equal(settingsNs, ROW_ID);
  assert.equal(rowKey, `${pkg.name}#${ROW_ID}`);
  assert.equal(rpc, RPC_CHANNEL);
  assert.equal(passwordRef, DEFAULT_PASSWORD_REF);
  assert.equal(artworkId, ROW_ID);
  assert.equal(localeNs, 'settings.envSync');
  assert.match(client, /hooks: \{ envSync: this\.store \}/u);

  // 旧身份不能在运行时代码里残留（只允许数据目录兼容面里的 webdav-sync 字面量）。
  for (const stale of ['dsh-webdav-sync', '/dsh-webdav-sync', 'webdavSync', 'WebdavSync']) {
    assert.equal(client.includes(stale), false, `client.js 残留旧标识 ${stale}`);
  }
});

test('显示名中英文与 locale 一致；locale 仍由包根 meta 嵌套提供', () => {
  assert.equal(zh.meta.title, '环境同步与整合包');
  assert.equal(en.meta.title, 'Environment sync & packs');
  assert.equal(zh.settings.title, zh.meta.title);
  assert.equal(en.settings.title, en.meta.title);
  assert.ok(zh.meta.description.length > 0);
  assert.ok(en.meta.description.length > 0);
  assert.ok(client.includes(`title: '${en.meta.title}'`), 'client 英文 title 必须与 locale/en.json 一致');
  assert.ok(client.includes(`title: '${zh.meta.title}'`), 'client 中文 title 必须与 locale/zh.json 一致');
  assert.match(pkg.repository.url, /github\.com\/lldwb\/dsh-env-sync\.git$/u);
  assert.match(pkg.homepage, /github\.com\/lldwb\/dsh-env-sync#readme$/u);
  assert.match(pkg.bugs.url, /github\.com\/lldwb\/dsh-env-sync\/issues$/u);
});

test('上限默认值：代码常量、cordis.patch.yml 与文档声称的 128 MiB / 10000 一致', () => {
  assert.equal(PLUGIN_MAX_BYTES, 128 * 1024 * 1024);
  assert.equal(ARTIFACT_MAX_BYTES, 128 * 1024 * 1024);
  assert.equal(PLUGIN_MAX_FILES, 10_000);
  const numberDefault = (key) => {
    const match = new RegExp(`^\\s*${key}:\\s*(\\d+)\\s*$`, 'mu').exec(patch);
    return match === null ? undefined : Number(match[1]);
  };
  assert.equal(numberDefault('maxArtifactBytes'), ARTIFACT_MAX_BYTES);
  assert.equal(numberDefault('maxPluginBytes'), PLUGIN_MAX_BYTES);
  assert.equal(numberDefault('maxPluginFiles'), PLUGIN_MAX_FILES);
  assert.match(client, /exportDirHint/u);
});

test('兼容面保持稳定：远端协议 format、凭据引用、数据目录不随改名变化', () => {
  assert.equal(PROTOCOL_FORMAT, 'dsh-webdav-sync');
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(DEFAULT_PASSWORD_REF, 'DSH_WEBDAV_SYNC_PASSWORD');
  assert.equal(syncDataDir(path.join('X:', 'dsh-home')), path.join('X:', 'dsh-home', 'webdav-sync'));
  assert.match(client, /PASSWORD_REF = 'DSH_WEBDAV_SYNC_PASSWORD'/u);
  assert.match(client, /\$DSH_HOME\/webdav-sync\/exports/u);
});
