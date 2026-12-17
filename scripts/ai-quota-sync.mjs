// 从已登录的本机读取 Codex 与 Antigravity，仅将额度窗口和采集时间写入 Cloudflare KV。
// 参数为已安装的 wrangler/bin/wrangler.js 路径，避免计划任务临时下载依赖。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readCodexLimits } from './ai-quota-codex.mjs';
import { readAntigravityLimits } from './ai-quota-antigravity.mjs';

const wrangler = process.argv[2];
if (!wrangler) throw new Error('请提供 wrangler/bin/wrangler.js 的路径');
const config = fileURLToPath(new URL('../deploy/ai-quota-worker/wrangler.toml', import.meta.url));
// 并行读取，分别写入。单项失败保留该项上次有效读数，不妨碍另一项更新。
const sources = { codex: readCodexLimits, antigravity: readAntigravityLimits };
const readings = await Promise.allSettled(Object.values(sources).map(read => read()));
for (const [i, key] of Object.keys(sources).entries()) {
  const result = readings[i];
  try {
    if (result.status === 'rejected') throw result.reason;
    await promisify(execFile)(process.execPath, [
      wrangler, 'kv', 'key', 'put', key, JSON.stringify(result.value),
      '--binding', 'QUOTA_KV', '--remote', '--ttl', '604800', '--config', config,
    ], {
      windowsHide: true, timeout: 40_000,
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', CI: '1' },
    });
    console.log(key, '额度已同步', result.value.updatedAt);
  } catch {
    console.error(key, result.status === 'rejected' ? '额度读取失败' : '写入 KV 失败');
    process.exitCode = 1;
  }
}
