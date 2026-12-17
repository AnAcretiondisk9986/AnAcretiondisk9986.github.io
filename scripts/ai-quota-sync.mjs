// 从已登录的本机读取 Codex，仅将额度窗口和采集时间写入 Cloudflare KV。
// 参数为已安装的 wrangler/bin/wrangler.js 路径，避免计划任务临时下载依赖。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readCodexLimits } from './ai-quota-codex.mjs';

const wrangler = process.argv[2];
if (!wrangler) throw new Error('请提供 wrangler/bin/wrangler.js 的路径');
const config = fileURLToPath(new URL('../deploy/ai-quota-worker/wrangler.toml', import.meta.url));
const snapshot = await readCodexLimits();
await promisify(execFile)(process.execPath, [
  wrangler, 'kv', 'key', 'put', 'codex', JSON.stringify(snapshot),
  '--binding', 'QUOTA_KV', '--remote', '--ttl', '604800', '--config', config,
], {
  windowsHide: true, timeout: 60_000,
  env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', CI: '1' },
});
console.log('Codex 额度已同步', snapshot.updatedAt);
