// AI 额度查询核心：各平台的取数与归一化。
// 数据契约唯一权威：docs/ai-quota-contract.md。
// 这个文件必须保持「零 Node 依赖」：本地 admin-server 直接 import，Cloudflare Worker 由 wrangler 打包同一个文件，
// 两边因此不会各写一份逻辑而慢慢跑偏（此前的教训：worker 里少了一次 GLM 资源包改动）。
// 密钥永不进入返回值、日志或错误信息。

const UPSTREAM_TIMEOUT_MS = 8_000;

const OPENCODE_URL = 'https://opencode.ai/zen/go/v1/usage';
const DEEPSEEK_URL = 'https://api.deepseek.com/user/balance';
// 智谱两条域名：境外出口（Cloudflare 等）访问 open.bigmodel.cn 的 /api/biz|monitor 会被 WAF 回 405，
// 同一账号在 bigmodel.cn 上正常；国内直连两者都通。按顺序试，403/405/451 时换下一个。
const GLM_HOSTS = ['https://bigmodel.cn', 'https://open.bigmodel.cn'];
const GLM_BALANCE_PATH = '/api/biz/account/query-customer-account-report';
const GLM_PLAN_PATH = '/api/monitor/usage/quota/limit';
const GLM_TOKEN_PACKAGES_PATH = '/api/biz/tokenAccounts/list/my?pageNum=1&pageSize=100';

const OPENCODE_WINDOW_LABELS = { rolling: '滚动 5 小时', weekly: '每周', monthly: '每月' };
// 上游只给 resetsAt，没有窗口起点：按已知周期反推，供「匀速用完」参考线使用
const OPENCODE_WINDOW_PERIOD_MS = { rolling: 5 * 3_600_000, weekly: 7 * 86_400_000 };
const GLM_WINDOW_LABELS = { session: '会话', weekly: '每周', monthly: '每月', daily: '每日', rolling: '滚动窗口' };

const PROVIDER_DEFS = [
  { id: 'opencode-go', label: 'OpenCode GO', group: 'subscription', load: loadOpencodeGo },
  { id: 'deepseek', label: 'DeepSeek', group: 'platform', load: loadDeepseek },
  { id: 'glm', label: '智谱 GLM', group: 'platform', load: loadGlm },
];

// ── 基础工具 ────────────────────────────────────────────────────────────────

class QuotaError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'QuotaError';
    this.kind = kind;
  }
}

function str(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clampPercent(value) {
  const n = num(value);
  if (n == null) return null;
  return Math.min(100, Math.max(0, n));
}

function isoOrNull(value) {
  if (value == null || value === '') return null;
  let ms = null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    ms = value > 1e12 ? value : value * 1000;
  } else {
    const text = String(value).trim();
    if (!text) return null;
    if (/^\d{10,13}$/.test(text)) {
      const n = Number(text);
      ms = text.length === 13 ? n : n * 1000;
    } else {
      const parsed = Date.parse(text);
      ms = Number.isNaN(parsed) ? null : parsed;
    }
  }
  if (ms == null || !Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function httpError(status) {
  if (status === 401 || status === 403) return new QuotaError('auth', 'API Key 无效或已失效');
  if (status === 429) return new QuotaError('upstream', '上游限流，请稍后再试');
  if (status === 0) return new QuotaError('network', '无法连接上游服务');
  if (status >= 500) return new QuotaError('upstream', `上游服务异常（HTTP ${status}）`);
  return new QuotaError('upstream', `上游返回异常（HTTP ${status}）`);
}

function transportError(err, timeoutMs) {
  const name = err && err.name;
  const message = String((err && err.message) || err || '');
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|timed out|aborted/i.test(message)) {
    return new QuotaError('timeout', `上游响应超时（${Math.round(timeoutMs / 1000)} 秒）`);
  }
  return new QuotaError('network', '无法连接上游服务');
}

function makeSignal(timeoutMs) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(timeoutMs);
    }
  } catch {
    // 运行时不支持 AbortSignal.timeout 时退化为无超时信号
  }
  return undefined;
}

/** 上游取数：只读取 text 再自行 JSON.parse，方便把解析失败归为 upstream 而不是抛异常。 */
async function requestJson(ctx, url, headers) {
  let res;
  try {
    res = await ctx.fetch(url, { headers, signal: makeSignal(ctx.timeoutMs) });
  } catch (err) {
    throw transportError(err, ctx.timeoutMs);
  }
  let text = '';
  try {
    text = typeof res.text === 'function' ? await res.text() : '';
  } catch (err) {
    throw transportError(err, ctx.timeoutMs);
  }
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  const status = Number(res.status) || 0;
  const ok = typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300;
  return { status, ok, json };
}

export function baseProvider(def, { status = 'ok', message = null, updatedAt = null } = {}) {
  return {
    id: def.id,
    label: def.label,
    group: def.group,
    status,
    message,
    updatedAt,
    currency: null,
    balance: null,
    quota: null,
    windows: null,
    usage: null,
    series: null,
    meta: {},
  };
}

async function runProvider(def, ctx, entry) {
  try {
    const patch = await def.load(ctx, entry && typeof entry === 'object' ? entry : {});
    return {
      ...baseProvider(def, { updatedAt: ctx.isoNow }),
      ...patch,
      id: def.id,
      label: def.label,
      group: def.group,
      status: patch.status || 'ok',
      message: patch.message == null ? null : patch.message,
      updatedAt: ctx.isoNow,
      meta: patch.meta && typeof patch.meta === 'object' ? patch.meta : {},
    };
  } catch (err) {
    const kind = err instanceof QuotaError ? err.kind : 'upstream';
    const message = err instanceof QuotaError ? err.message : '上游返回内容无法解析';
    return baseProvider(def, { status: kind, message, updatedAt: ctx.isoNow });
  }
}

/** 按日历月平移 ISO 时间（月末自动收敛到该月最后一天） */
function shiftMonths(iso, delta) {
  const base = new Date(iso);
  if (!Number.isFinite(base.getTime())) return null;
  const day = base.getUTCDate();
  const cursor = new Date(base.getTime());
  cursor.setUTCDate(1);
  cursor.setUTCMonth(cursor.getUTCMonth() + delta);
  const lastDay = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0)).getUTCDate();
  cursor.setUTCDate(Math.min(day, lastDay));
  return cursor.toISOString();
}

/**
 * 反推窗口起点。上游只回 resetsAt：rolling/weekly 用固定周期相减，
 * monthly 取「上一个自然月同日」，即 resetsAt 往前推一个日历月。
 */
function opencodeWindowStart(windowKey, resetsAt) {
  if (!resetsAt) return null;
  if (windowKey === 'monthly') return shiftMonths(resetsAt, -1);
  const period = OPENCODE_WINDOW_PERIOD_MS[windowKey];
  if (!period) return null;
  return new Date(Date.parse(resetsAt) - period).toISOString();
}

async function loadOpencodeGo(ctx, entry) {
  const key = str(entry.apiKey);
  if (!key) return { status: 'missing-key', message: '未配置 OpenCode GO API Key' };

  const res = await requestJson(ctx, OPENCODE_URL, {
    Authorization: `Bearer ${key}`,
    'x-opencode-session': ctx.uuid(),
    accept: 'application/json',
  });
  if (!res.ok) throw httpError(res.status);
  if (!res.json) throw new QuotaError('upstream', '上游返回内容无法解析');

  const usageDoc = res.json.usage;
  if (!usageDoc || typeof usageDoc !== 'object') throw new QuotaError('upstream', '上游未返回用量窗口');

  const windows = [];
  for (const windowKey of ['rolling', 'weekly', 'monthly']) {
    const raw = usageDoc[windowKey];
    if (!raw || typeof raw !== 'object') continue;
    const resetsAt = isoOrNull(raw.resetsAt);
    windows.push({
      key: windowKey,
      label: OPENCODE_WINDOW_LABELS[windowKey] || windowKey,
      percent: clampPercent(raw.percent),
      resetsAt,
      // 起点只用于前端画「匀速参考线」，上游没有这个字段
      startAt: opencodeWindowStart(windowKey, resetsAt),
      status: str(raw.status) || 'unknown',
    });
  }
  if (!windows.length) throw new QuotaError('upstream', '上游未返回用量窗口');

  return {
    windows,
    meta: { plan: 'go', windowCount: windows.length },
  };
}

async function loadDeepseek(ctx, entry) {
  const key = str(entry.apiKey);
  if (!key) return { status: 'missing-key', message: '未配置 DeepSeek API Key' };

  const res = await requestJson(ctx, DEEPSEEK_URL, {
    Authorization: `Bearer ${key}`,
    accept: 'application/json',
  });
  if (!res.ok) throw httpError(res.status);
  if (!res.json) throw new QuotaError('upstream', '上游返回内容无法解析');

  const infos = Array.isArray(res.json.balance_infos) ? res.json.balance_infos : [];
  const first = infos[0];
  if (!first || typeof first !== 'object') throw new QuotaError('upstream', '上游未返回余额信息');

  const currency = str(first.currency);
  const normalizedCurrency = currency === 'USD' || currency === 'CNY' ? currency : null;

  return {
    currency: normalizedCurrency,
    balance: num(first.total_balance),
    usage: {
      todayRequests: null,
      todayCost: null,
      totalCost: null,
      isValid: typeof res.json.is_available === 'boolean' ? res.json.is_available : null,
      mode: null,
    },
    meta: {
      grantedBalance: num(first.granted_balance),
      toppedUpBalance: num(first.topped_up_balance),
      upstreamCurrency: currency,
    },
  };
}

// ── 智谱 GLM（中国站：Authorization 放裸 key，业务错误是 200 + body.code）────

/** 智谱双域名回退：见 GLM_HOSTS 注释。返回最后一个响应，由调用方判定。 */
async function glmRequest(ctx, path, headers) {
  let last = null;
  for (const host of GLM_HOSTS) {
    const startedAt = Date.now();
    const res = await requestJson(ctx, `${host}${path}`, headers);
    if (res.ok) return res;
    if (typeof console !== 'undefined' && console.warn) {
      console.warn('[ai-quota] glm', new URL(host).host, path, res.status, `${Date.now() - startedAt}ms`);
    }
    last = res;
    if (![403, 405, 451].includes(res.status)) return res;
  }
  return last;
}

function glmBusinessError(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.success === false) return str(json.msg) || '上游返回业务错误';
  const code = json.code;
  if (code !== undefined && code !== null && code !== '') {
    const n = Number(String(code).trim());
    if (Number.isFinite(n) ? n !== 0 && n !== 200 : true) return str(json.msg) || '上游返回业务错误';
  }
  return null;
}

function glmWindows(limits) {
  if (!Array.isArray(limits)) return null;
  const windows = [];
  for (let index = 0; index < limits.length; index += 1) {
    const item = limits[index];
    if (!item || typeof item !== 'object') continue;
    const type = str(item.type);
    windows.push({
      key: type || `limit-${index + 1}`,
      label: (type && GLM_WINDOW_LABELS[type]) || type || `限额 ${index + 1}`,
      percent: clampPercent(item.percentage != null ? item.percentage : item.percent),
      resetsAt: isoOrNull(item.nextResetTime != null ? item.nextResetTime : item.resetsAt != null ? item.resetsAt : item.resetTime),
      status: str(item.status) || 'active',
    });
  }
  return windows.length ? windows : null;
}

/** 智谱资源包：只统计还有余量且未过期的包，列表按剩余量降序取前 5 个。 */
function glmTokenPackages(doc) {
  const rows = doc && Array.isArray(doc.rows) ? doc.rows : [];
  const nowMs = Date.now();
  const items = [];
  let total = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const balance = num(row.tokenBalance);
    if (balance == null || balance <= 0) continue;
    const expiry = str(row.packageExpirationTime || row.expirationTime);
    if (expiry) {
      const at = Date.parse(expiry.replace(' ', 'T'));
      if (Number.isFinite(at) && at < nowMs) continue;
    }
    total += balance;
    items.push({ name: str(row.resourcePackageName), balance, expiresAt: isoOrNull(expiry) });
  }
  items.sort((a, b) => b.balance - a.balance);
  return { total: total > 0 ? total : null, items: items.slice(0, 5) };
}

async function loadGlm(ctx, entry) {
  const key = str(entry.apiKey);
  if (!key) return { status: 'missing-key', message: '未配置智谱 GLM API Key' };

  // 中国站按裸 key 鉴权（不加 Bearer）
  const headers = { Authorization: key, accept: 'application/json' };
  const [balRes, planRes, packRes] = await Promise.allSettled([
    glmRequest(ctx, GLM_BALANCE_PATH, headers),
    glmRequest(ctx, GLM_PLAN_PATH, headers),
    glmRequest(ctx, GLM_TOKEN_PACKAGES_PATH, headers),
  ]);

  const errors = [];
  let planMissing = false;

  /**
   * 计划接口对没订阅 Coding Plan 的账号回 `{code:500,msg:"当前用户不存在coding plan"}`：
   * 这是"没有套餐"，不是鉴权失败，不能判成 auth。
   */
  const inspect = (settled, { allowNoPlan = false } = {}) => {
    if (settled.status === 'rejected') {
      errors.push(settled.reason);
      return null;
    }
    const res = settled.value;
    if (!res.ok) {
      errors.push(httpError(res.status));
      return null;
    }
    if (!res.json) {
      errors.push(new QuotaError('upstream', '上游返回内容无法解析'));
      return null;
    }
    const businessError = glmBusinessError(res.json);
    if (businessError) {
      if (allowNoPlan && /coding\s*plan/i.test(businessError)) {
        planMissing = true;
        return null;
      }
      throw new QuotaError('auth', businessError);
    }
    return res.json;
  };

  const balanceDoc = inspect(balRes);
  const planDoc = inspect(planRes, { allowNoPlan: true });
  const packDoc = inspect(packRes);
  if (!balanceDoc && !planDoc && !packDoc) throw errors[0] || new QuotaError('upstream', '上游均不可用');

  const data = balanceDoc && balanceDoc.data && typeof balanceDoc.data === 'object' ? balanceDoc.data : null;
  const planData = planDoc && planDoc.data && typeof planDoc.data === 'object' ? planDoc.data : null;
  const windows = glmWindows(planData && planData.limits);
  const packages = glmTokenPackages(packDoc);

  const available = data
    ? num(data.availableBalance) != null
      ? num(data.availableBalance)
      : num(data.balance)
    : null;
  const todaySpend = data ? num(data.todaySpendAmount) : null;

  const messages = [];
  if (!balanceDoc) messages.push('余额接口不可用');
  if (planMissing) messages.push('未开通 Coding Plan');
  if (!packDoc) messages.push('资源包接口不可用');

  return {
    status: 'ok',
    message: messages.length ? messages.join('；') : null,
    currency: 'CNY',
    balance: available,
    quota: null,
    windows,
    usage: {
      todayRequests: null,
      todayCost: todaySpend,
      totalCost: data ? num(data.totalSpendAmount) : null,
      isValid: null,
      mode: null,
      todayTokens: null,
      totalTokens: packages.total,
    },
    series: null,
    meta: {
      rechargeAmount: data ? num(data.rechargeAmount) : null,
      totalSpendAmount: data ? num(data.totalSpendAmount) : null,
      giveAmount: data ? num(data.giveAmount) : null,
      frozenBalance: data ? num(data.frozenBalance) : null,
      planAvailable: Boolean(planData) && !planMissing,
      tokenBalanceTotal: packages.total,
      tokenPackages: packages.items,
      rawLimits: planData && Array.isArray(planData.limits) ? planData.limits : null,
      ...(errors.length ? { partialError: errors[0].message } : {}),
    },
  };
}

// 本地取数与 Worker 中的缓存共用同一份转换。只允许发布窗口读数。
const PLUS = { id: 'chatgpt-plus', label: 'ChatGPT Plus', group: 'subscription' };

const GOOGLE = { id: 'google-ai-pro', label: 'Google AI Pro', group: 'subscription' };

async function subscriptionProvider(def, readLimits, nowMs) {
  const google = def === GOOGLE;
  const snapshot = await Promise.resolve().then(readLimits).catch(() => null);
  const updated = Date.parse(snapshot?.updatedAt);
  const windows = [];
  if (Number.isFinite(updated) && Array.isArray(snapshot?.windows)) {
    for (const w of snapshot.windows.slice(0, google ? 4 : 2)) {
      const mins = w?.minutes;
      if (!Number.isSafeInteger(mins) || mins <= 0 || !Number.isFinite(w.used)) continue;
      if (google && (!['gemini', '3p'].includes(w.model) || ![300, 10080].includes(mins))) continue;
      const label = mins === 10080 ? '每周' : mins % 60 === 0 ? (mins / 60) + ' 小时' : mins + ' 分钟';
      const resetsAt = Number.isSafeInteger(w.reset) ? isoOrNull(w.reset) : null;
      if (resetsAt && Date.parse(resetsAt) <= nowMs) continue;
      const model = google ? (w.model === 'gemini' ? 'Gemini' : 'Claude / GPT') : '';
      windows.push({
        key: google ? w.model + '-' + mins : String(mins),
        label: model ? model + ' · ' + label : label,
        percent: clampPercent(w.used), resetsAt,
      });
    }
  }
  if (!windows.length) {
    return baseProvider(def, { status: 'unavailable', message: '等待同步订阅额度', updatedAt: null });
  }
  return { ...baseProvider(def, { updatedAt: new Date(updated).toISOString() }), windows };
}

// ── 对外唯一入口 ────────────────────────────────────────────────────────────

/**
 * 并发查询各平台，返回契约里的 provider 数组（顺序与 PROVIDER_DEFS 一致）。
 * 任一上游失败只影响自己：runProvider 内部已把异常收敛成 status/message。
 * @param {object} options
 * @param {Function} options.fetch   fetch 兼容实现（Worker 与 Node 共用）
 * @param {object} options.keys      .ai-quota.keys.json 内容
 * @param {Function} options.readLimits 读取本机或 KV 中的 Codex 窗口
 * @param {Function} options.readGoogle 读取本机或 KV 中的 Antigravity 窗口
 * @param {number} [options.timeoutMs]
 * @param {number} [options.nowMs]
 * @param {Function} [options.uuid]  仅 OpenCode GO 需要 x-opencode-session
 * @returns {Promise<Array<object>>}
 */
export async function collectProviders(options = {}) {
  const {
    fetch: fetchImpl,
    keys = {},
    timeoutMs = UPSTREAM_TIMEOUT_MS,
    nowMs = Date.now(),
    uuid = () => '00000000-0000-4000-8000-000000000000',
  } = options;

  const ctx = {
    fetch: fetchImpl,
    timeoutMs,
    uuid,
    isoNow: new Date(nowMs).toISOString(),
  };

  return Promise.all([
    subscriptionProvider(PLUS, options.readLimits, nowMs),
    ...PROVIDER_DEFS.map(def => keys
      ? runProvider(def, ctx, keys[def.id])
      : baseProvider(def, { status: 'config-error', message: '密钥文件读取失败或格式错误', updatedAt: ctx.isoNow })),
    subscriptionProvider(GOOGLE, options.readGoogle, nowMs),
  ]);
}

export { PROVIDER_DEFS, UPSTREAM_TIMEOUT_MS };
