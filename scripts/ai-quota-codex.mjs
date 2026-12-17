// 只通过已登录的 Codex App Server 读订阅窗口，不读取或复制登录文件。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function readCodexLimits() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.CODEX_BIN || 'codex', ['app-server', '--listen', 'stdio://'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(), 12_000);
    let done = false;
    function finish(result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.kill();
      const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
      if (!limits || (limits.limitId && limits.limitId !== 'codex') || limits.planType !== 'plus') {
        reject(new Error('无法读取 Codex Plus 额度，请检查 Codex CLI 及 ChatGPT 登录状态'));
        return;
      }
      // 只带走数值。忽略其他模型、账户、积分与通知。
      const windows = [limits.primary, limits.secondary]
        .filter(w => Number.isFinite(w?.usedPercent) && Number.isSafeInteger(w.windowDurationMins))
        .map(w => ({
          minutes: w.windowDurationMins,
          used: w.usedPercent,
          reset: Number.isSafeInteger(w.resetsAt) ? w.resetsAt : null,
        }));
      if (!windows.length) reject(new Error('Codex 未返回可用的额度窗口'));
      else resolve({ updatedAt: new Date().toISOString(), windows });
    }
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    child.once('error', () => finish());
    child.stdin.once('error', () => finish());
    child.once('close', () => finish());
    lines.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === 1 && msg.result) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (msg.id === 2 || msg.id === 1) {
        finish(msg.result);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'blog_quota', version: '1.0.0' } } });
  });
}
