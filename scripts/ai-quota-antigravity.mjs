// 只取官方 usage 命令中的分组额度，不保存原始 CLI 输出。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export function parseAntigravityLimits(doc) {
  const groups = doc?.command?.data?.groups;
  if (doc?.status !== 'SUCCESS' || doc.command?.name !== 'usage' || !Array.isArray(groups)) {
    throw new Error('Antigravity 没有返回额度');
  }
  const buckets = groups.flatMap(group => Array.isArray(group?.buckets) ? group.buckets : []);
  const windows = [];
  for (const model of ['gemini', '3p']) {
    for (const period of ['5h', 'weekly']) {
      const bucket = buckets.find(b => b?.id === model + '-' + period && b.window === period);
      const fraction = bucket?.remaining_fraction;
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const reset = Date.parse(bucket.reset_time);
      windows.push({
        model, minutes: period === '5h' ? 300 : 10080,
        used: Math.round((1 - fraction) * 1000) / 10,
        reset: Number.isFinite(reset) ? Math.floor(reset / 1000) : null,
      });
    }
  }
  if (!windows.length) throw new Error('Antigravity 没有可用窗口');
  return { updatedAt: new Date().toISOString(), windows };
}

export async function readAntigravityLimits() {
  const { stdout } = await promisify(execFile)(process.env.AGY_BIN || 'agy', ['usage', '--json'], {
    timeout: 25_000, windowsHide: true,
  });
  return parseAntigravityLimits(JSON.parse(stdout));
}
