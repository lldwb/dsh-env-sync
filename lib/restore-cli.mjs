#!/usr/bin/env node
/**
 * 离线恢复引擎的命令行入口（被打进整合包 payload，由引导器调用）。
 *
 * 用法：
 *   node restore-cli.mjs --payload <解包目录> --dsh-install <DSH 安装根> \
 *        --dsh-home <DSH_HOME> [--profile desktop] [--result <结果 JSON>] [--skip-install]
 *
 * 退出码：0 成功；1 失败（结果 JSON 里带 ok:false 与错误信息）；2 参数错误。
 *
 * @module dsh-webdav-sync/lib/restore-cli
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { restoreEnvironmentPack, resolveRestoreDshHome } from './restore-core.mjs';

/** 解析 `--flag value` 形式的参数。 */
function parseArgs(argv) {
  const out = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      out._.push(token);
      continue;
    }
    const key = token.slice(2);
    if (key === 'help') {
      out.help = true;
      continue;
    }
    if (key === 'skip-install') {
      out.skipInstall = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`参数 --${key} 缺少值`);
    }
    out[key.replace(/-([a-z])/gu, (_m, c) => c.toUpperCase())] = value;
    index += 1;
  }
  return out;
}

const HELP = `用法:
  node restore-cli.mjs --payload <dir> --dsh-home <dir> [options]

选项:
  --dsh-install <dir>   已安装 DSH 的根目录（用于定位自带 Node/pnpm）
  --profile <name>      目标 profile，默认 desktop
  --result <file>       把结果 JSON 写到该文件
  --skip-install        跳过 pnpm install（仅调试用）
  --backup-keep <n>     备份保留份数，默认 5
  --help                显示本帮助
`;

/** 原子写结果 JSON。 */
async function writeResultFile(filePath, value) {
  if (typeof filePath !== 'string' || filePath.length === 0) return;
  const target = path.resolve(filePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`[restore] 参数错误：${error?.message ?? error}`);
    return 2;
  }
  if (args.help === true) {
    console.log(HELP);
    return 0;
  }
  if (typeof args.payload !== 'string' || args.payload.length === 0) {
    console.error('[restore] 缺少 --payload');
    console.error(HELP);
    return 2;
  }
  const dshHome = typeof args.dshHome === 'string' && args.dshHome.length > 0 ? args.dshHome : resolveRestoreDshHome();
  const resultFile = typeof args.result === 'string' ? args.result : '';
  const backupKeep = args.backupKeep === undefined ? 5 : Number(args.backupKeep);
  let result;
  try {
    result = await restoreEnvironmentPack({
      payloadDir: args.payload,
      dshInstallRoot: typeof args.dshInstall === 'string' ? args.dshInstall : '',
      dshHome,
      profileName: typeof args.profile === 'string' && args.profile.length > 0 ? args.profile : 'desktop',
      backupKeep: Number.isFinite(backupKeep) && backupKeep >= 1 ? Math.trunc(backupKeep) : 5,
      skipInstall: args.skipInstall === true,
      log: (line) => console.log(`[restore] ${line}`),
    });
  } catch (error) {
    const failure = {
      ok: false,
      stage: error?.stage ?? 'error',
      code: error?.code ?? 'RESTORE_FAILED',
      error: error?.message ?? String(error),
      dshHome,
    };
    console.error(`[restore] 恢复失败（${failure.code}）：${failure.error}`);
    try {
      await writeResultFile(resultFile, failure);
    } catch (writeError) {
      console.error(`[restore] 写入结果文件失败：${writeError?.message ?? writeError}`);
    }
    return 1;
  }
  try {
    await writeResultFile(resultFile, result);
  } catch (error) {
    console.error(`[restore] 写入结果文件失败：${error?.message ?? error}`);
    result.ok = false;
    result.stage = 'result';
  }
  if (result.ok) {
    const redaction = result.redaction
      ? `；脱敏字段 ${result.redaction.fields} 处，剔除文件 ${result.redaction.removedFiles} 个`
      : '';
    console.log(
      `[restore] 完成：写入 ${result.written} 个文件，备份 ${result.backedUp} 个，插件 ${result.plugins.length} 个${redaction}`,
    );
    const install = result.install;
    if (install?.attempted === true) {
      console.log(`[restore] 依赖安装完成：${install.results.filter((item) => item.ok).length}/${install.results.length} 个目录`);
    }
    if (Array.isArray(result.warnings) && result.warnings.length > 0) {
      for (const warning of result.warnings) console.log(`[restore] 提示：${warning}`);
    }
    return 0;
  }
  console.error(`[restore] 恢复未完全成功（阶段 ${result.stage}）：${(result.warnings ?? []).join('；') || '见上方日志'}`);
  if (result.install?.results) {
    for (const item of result.install.results) {
      if (!item.ok) {
        console.error(`[restore] ${item.target} 依赖安装失败（退出码 ${item.code}）：`);
        console.error(item.outputTail || '(无输出)');
      }
    }
  }
  return 1;
}

const isMain = (() => {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  try {
    const resolved = path.resolve(entry);
    const own = path.resolve(fileURLToPath(import.meta.url));
    return resolved.toLowerCase() === own.toLowerCase();
  } catch {
    return false;
  }
})();

if (isMain) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`[restore] 未捕获异常：${error?.stack ?? error}`);
      process.exitCode = 1;
    });
}
