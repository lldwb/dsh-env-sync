/**
 * 浏览器半的官方配置槽位契约测试。
 *
 * DSH 0.3.0-rc.4 的插件页把第三方配置页从 `plugins.item`（只列随附官方插件）迁到
 * `plugins.row.config`（key = `<包名>#<行 id>`）与 `plugins.bundle.config`（key = 包名）。
 * 本包只有一行 Host 插件（包名 `dsh-webdav-sync`、行 id `webdav-sync`），因此：
 *
 * 1. 注册在 `plugins.row.config`，key 固定为 `dsh-webdav-sync#webdav-sync`；
 * 2. 只在 Host 提供 `webdav-sync` 设置命名空间期间注册（`configForms.whileServed`）；
 * 3. `PluginConfigViewProps` 的 `view: 'summary'` 返回一句话，`view: 'page'` 渲染带保存/动作
 *    的完整表单（使用 controller 注入的 face，不依赖旧 `plugins.item` 的 id/label/order）；
 * 4. 旧 `plugins.item` 注册与字面量不再残留。
 *
 * 测试用 vm 加载真实 `client.js`（只替换 `react/jsx-runtime` 与 ui-primitives 两个静态模块），
 * 驱动真实 `apply(ctx)` 并调用真实组件函数。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const clientPath = path.join(testDir, '..', 'client.js');
const clientSource = readFileSync(clientPath, 'utf8');

/** 读取 client.js 并返回加载好的 factory 导出与沙箱。 */
function loadClientModule() {
  const forms = [];
  const P = {
    SettingsForm: function SettingsForm() {},
    SettingsValueField: function SettingsValueField() {},
    SettingsSecretField: function SettingsSecretField() {},
    settingsTextField: (field) => ({ field }),
    SettingsFormModel: class FakeSettingsFormModel {
      constructor(scope, fields, secrets) {
        this.scope = scope;
        this.fields = fields;
        this.secrets = secrets;
        this.disposed = false;
        forms.push(this);
      }
      bind(compute) {
        this.compute = compute;
        this.storeValue = compute();
        return {
          get: () => this.storeValue,
          set: (value) => {
            this.storeValue = value;
          },
          subscribe: () => () => {},
        };
      }
      actions() {
        return { edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} };
      }
      shell() {
        return { writable: true, saving: false, invalid: false, failed: false, dirty: false };
      }
      field() {
        return { text: '', overridden: false, invalid: false };
      }
      dispose() {
        this.disposed = true;
      }
    },
  };
  const jsxRuntime = {
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
    Fragment: Symbol.for('Fragment'),
  };

  let loaded;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(record) {
          loaded = record;
        },
      },
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(clientSource, sandbox, { filename: 'client.js' });
  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load()');
  assert.equal(loaded.id, 'dsh-webdav-sync');

  const exports = loaded.factory((specifier) => {
    if (specifier === 'react/jsx-runtime') return jsxRuntime;
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return P;
    throw new Error(`client.js 不应 require 其它模块: ${specifier}`);
  });
  return { exports, P, forms, sandbox };
}

/** 构造驱动 `apply(ctx)` 的最小 client 上下文并返回观测记录。 */
function mountClient(options = {}) {
  const loaded = loadClientModule();
  const registrations = [];
  const slotInjects = [];
  const whileServedCalls = [];
  const effectLabels = [];
  const disposers = [];
  const remoteEvents = [];
  const localeRegisters = [];
  const rpcCalls = [];
  let unsubscribed = 0;
  const scope = {
    getSnapshot: () => ({ value: {} }),
    subscribe: () => () => {
      unsubscribed += 1;
    },
  };
  const ctx = {
    locale: {
      bind: () => (key) => `T:${key}`,
      register: (ns, dictionaries) => {
        localeRegisters.push({ ns, dictionaries });
        return () => {};
      },
    },
    effect: (execute, label) => {
      effectLabels.push(label);
      const dispose = execute();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    slots: {
      inject: (name, register) => {
        slotInjects.push(name);
        return register();
      },
      register: (options, component) => {
        registrations.push({ options, component });
        return () => {};
      },
    },
    configForms: {
      get: (ns) => {
        assert.equal(ns, 'webdav-sync');
        return scope;
      },
      whileServed: (namespaces, register) => {
        whileServedCalls.push([...namespaces]);
        return register();
      },
    },
    remote: {
      credentials: {
        describe: async () => ({ ok: true, value: {} }),
        set: async () => ({ ok: true }),
      },
      $on: (event, listener) => {
        remoteEvents.push({ event, listener });
        return () => {};
      },
    },
    connection: {
      rpc: {
        call: async (channel, endpoint, payload) => {
          rpcCalls.push({ channel, endpoint, payload });
          if (typeof options.rpcCall === 'function') return options.rpcCall(channel, endpoint, payload);
          return { ok: false, error: { code: 'TEST', message: 'test' } };
        },
      },
    },
  };

  loaded.exports.apply(ctx);
  return {
    ...loaded,
    registrations,
    slotInjects,
    whileServedCalls,
    effectLabels,
    disposers,
    remoteEvents,
    localeRegisters,
    rpcCalls,
    getUnsubscribed: () => unsubscribed,
  };
}

test('client.js 注册到官方 plugins.row.config 槽位，不残留 plugins.item', (tCtx) => {
  assert.equal(clientSource.includes('plugins.item'), false, 'client.js 不得残留旧 plugins.item 槽位');
  assert.equal(clientSource.includes('order: 42'), false, '旧 order: 42 应随 plugins.item 注册移除');

  const mounted = mountClient();
  tCtx.after(() => {
    for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
  });
  const { exports, registrations, slotInjects, whileServedCalls, remoteEvents, localeRegisters } = mounted;
  assert.equal(registrations.length, 1);
  const [{ options }] = registrations;
  assert.equal(options.name, 'plugins.row.config');
  assert.equal(options.key, 'dsh-webdav-sync#webdav-sync');
  assert.equal(options.key, exports.ROW_CONFIG_KEY);
  assert.equal(options.locale, 'settings.webdavSync');
  assert.equal('id' in options, false, 'row.config 是 keyed 槽位，不应带旧 id');
  assert.equal('order' in options, false, 'row.config 不使用 order');
  assert.equal('label' in options, false, 'row 标题由插件页自己解析');
  assert.deepEqual(slotInjects, ['plugins.row.config']);
  assert.deepEqual(whileServedCalls, [['webdav-sync']], '仍在 Host 提供 SETTINGS_NS 期间注册');
  assert.equal(exports.SETTINGS_NS, 'webdav-sync');
  assert.deepEqual([...exports.inject], ['slots', 'locale', 'remote', 'remote.credentials', 'configForms', 'connection']);
  assert.equal(localeRegisters.length, 1);
  assert.equal(localeRegisters[0].ns, 'settings.webdavSync');
  assert.deepEqual(remoteEvents.map((item) => item.event), ['credentials/reference-updated']);
  assert.ok(mounted.sandbox.__DSH_PLUGIN_ITEM_ARTWORK__?.['webdav-sync']?.startsWith('data:image/svg+xml;base64,'), '兼容插画登记仍保留');

  // 注释/文档明确记录了新键与槽位含义。
  assert.ok(clientSource.includes('dsh-webdav-sync#webdav-sync'));

  // 释放 effect，避免 controller 的状态轮询 timer 让测试进程保持存活。
  for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
});

test('summary 视图返回一句描述，page 视图渲染完整 SettingsForm 并保留注入动作', async (tCtx) => {
  const mounted = mountClient();
  tCtx.after(() => {
    for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
  });
  const [{ options, component }] = mounted.registrations;
  const face = options.inject();
  for (const key of ['save', 'test', 'upload', 'download', 'exportFull', 'exportSanitized', 'reveal', 'edit', 'resetField', 'discard']) {
    assert.equal(typeof face[key], 'function', `注入面缺少 ${key}`);
  }
  assert.equal(typeof face.hooks?.webdavSync?.set, 'function');

  const selected = [];
  const useWebdavSync = (selector) => {
    selected.push(true);
    return selector(state);
  };
  const t = (key) => `T:${key}`;
  const state = {
    writable: true,
    saving: false,
    action: null,
    message: null,
    status: null,
    statusError: '',
    providerPreset: { text: 'custom', overridden: false, invalid: false },
    baseUrl: { text: '', overridden: false, invalid: false },
    username: { text: '', overridden: false, invalid: false },
    remoteRoot: { text: 'dsh-sync', overridden: false, invalid: false },
    syncProfile: { text: 'default', overridden: false, invalid: false },
    autoSync: { text: 'true', overridden: false, invalid: false },
    syncCredentials: { text: 'true', overridden: false, invalid: false },
    exportDir: { text: '', overridden: false, invalid: false },
    password: { text: '', overridden: false, invalid: false },
    passwordConfigured: false,
    passwordWritable: true,
    exportMessage: null,
    lastExportPath: '',
  };

  const summary = component({ view: 'summary', t, useWebdavSync });
  assert.equal(summary, 'T:description');

  const page = component({ view: 'page', t, useWebdavSync, ...face });
  assert.equal(page.type, mounted.P.SettingsForm);
  assert.equal(page.props.state, state);
  assert.equal(typeof page.props.onSave, 'function');
  assert.equal(typeof page.props.onDiscard, 'function');
  assert.equal(selected.length, 2, 'summary 与 page 都通过注入 store 取快照');
  const panel = page.props.children;
  assert.equal(panel.type, 'div');
  assert.ok(Array.isArray(panel.props.children));

  // 环境整合包导出区：两个导出按钮 + 导出目录输入框 + 警告文案（不依赖表单外的状态）。
  const exportVNode = panel.props.children.find(
    (child) => child && typeof child === 'object' && child.props && typeof child.props.onExportSanitized === 'function',
  );
  assert.ok(exportVNode, 'page 视图应包含环境整合包导出区');
  assert.equal(typeof exportVNode.props.onExportFull, 'function');
  assert.equal(typeof exportVNode.props.onReveal, 'function');
  const exportTree = exportVNode.type(exportVNode.props);
  const exportChildren = exportTree.props.children;
  // 按钮在 BUTTON_ROW 的 div 里，递归收集便于断言（不依赖具体层数）。
  const collectButtons = (nodes) => {
    const out = [];
    for (const node of Array.isArray(nodes) ? nodes : [nodes]) {
      if (!node || typeof node !== 'object') continue;
      if (node.type === 'button') out.push(node);
      if (node.props && node.props.children !== undefined) out.push(...collectButtons(node.props.children));
    }
    return out;
  };
  const buttons = collectButtons(exportChildren);
  assert.deepEqual(
    buttons.map((button) => button.props.children),
    ['T:exportSanitized', 'T:exportFull'],
  );
  const dirField = exportChildren.find((child) => child && child.props && child.props.id === 'webdav-sync-export-dir');
  assert.ok(dirField, '导出区必须包含导出目录输入框');
  assert.equal(typeof dirField.props.onEdit, 'function');
  assert.equal(typeof dirField.props.onReset, 'function');
  const exportTexts = exportChildren
    .filter((child) => child && child.type === 'p')
    .map((child) => child.props.children);
  assert.ok(exportTexts.includes('T:exportHint'));
  assert.ok(exportTexts.includes('T:exportFullWarning'));
  assert.ok(exportTexts.includes('T:exportSanitizedHint'));
  assert.ok(exportTexts.includes('T:exportTargetNote'));

  // 释放所有 effect：轮询 timer、订阅与表单控制器都清理。
  for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
  await Promise.resolve();
  assert.equal(mounted.getUnsubscribed(), 1, 'unsubscribe 应被调用');
  assert.equal(mounted.forms[0].disposed, true, 'controller.dispose() 应释放设置表单模型');
});

test('导出动作：先保存表单再调用 export RPC（sanitized / full），记录路径并可 reveal', async (tCtx) => {
  const exportedValues = [];
  const mounted = mountClient({
    rpcCall: async (_channel, endpoint, payload) => {
      if (endpoint === 'status') return { ok: true, value: { state: { lastExport: null } } };
      if (endpoint === 'export') {
        exportedValues.push(payload);
        return {
          ok: true,
          value: {
            mode: payload.mode,
            path: payload.mode === 'sanitized' ? 'E:\\packs\\share.exe' : 'E:\\packs\\full.exe',
            bytes: 2048,
            plugins: 2,
            files: 10,
            redaction: payload.mode === 'sanitized' ? { fields: 3, removedFiles: 1 } : null,
            warnings: [],
          },
        };
      }
      if (endpoint === 'reveal') return { ok: true, value: { revealed: true, path: payload.path } };
      return { ok: false, error: { code: 'TEST', message: 'test' } };
    },
  });
  tCtx.after(() => {
    for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
  });
  const [{ options }] = mounted.registrations;
  const face = options.inject();

  await face.exportSanitized();
  assert.equal(exportedValues.length, 1);
  assert.equal(JSON.stringify(exportedValues[0]), JSON.stringify({ mode: 'sanitized' }));
  let snapshot = face.hooks.webdavSync.get();
  assert.equal(snapshot.action, null);
  assert.equal(snapshot.lastExportPath, 'E:\\packs\\share.exe');
  assert.equal(snapshot.exportMessage.tone, 'success');
  assert.match(snapshot.exportMessage.text, /T:exportSanitizedSuccess/u);
  assert.match(snapshot.exportMessage.text, /E:\\packs\\share\.exe/u);
  assert.match(snapshot.exportMessage.text, /T:exportRedaction 3 T:exportRemovedFiles 1/u);

  await face.reveal();
  const revealCall = mounted.rpcCalls.find((call) => call.endpoint === 'reveal');
  assert.equal(JSON.stringify(revealCall.payload), JSON.stringify({ path: 'E:\\packs\\share.exe' }));

  await face.exportFull();
  assert.equal(exportedValues.length, 2);
  assert.equal(JSON.stringify(exportedValues[1]), JSON.stringify({ mode: 'full' }));
  snapshot = face.hooks.webdavSync.get();
  assert.equal(snapshot.lastExportPath, 'E:\\packs\\full.exe');
  assert.match(snapshot.exportMessage.text, /T:exportFullSuccess/u);
  assert.match(snapshot.exportMessage.text, /E:\\packs\\full\.exe/u);
  assert.equal(mounted.rpcCalls.filter((call) => call.endpoint === 'export').length, 2);
  for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
});
