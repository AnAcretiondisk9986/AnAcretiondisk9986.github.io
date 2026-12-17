// AI 额度代理契约测试（node:test，注入假 fetch，不联网）
// 覆盖：全部成功 / 单点 401 / 超时 / 缺 key / 缓存命中与 force / 密钥不泄漏 / Codex 独立取数。

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import { parseAntigravityLimits } from './ai-quota-antigravity.mjs';
import { createQuotaService } from './ai-quota-proxy.mjs';

const EXPECTED_IDS = ['chatgpt-plus', 'opencode-go', 'deepseek', 'glm', 'google-ai-pro'];

const KEYS = {
  'opencode-go': { apiKey: 'oc_sk_TEST_openode_0001' },
  deepseek: { apiKey: 'sk-TEST-deepseek-0005' },
  glm: { apiKey: '' },
};

const SECRET_VALUES = Object.values(KEYS)
  .map((entry) => entry.apiKey)
  .filter(Boolean);

const OPENCODE_BODY = {
  usage: {
    rolling: { status: 'ok', percent: 0, resetsAt: '2026-11-01T12:33:25.000Z' },
    weekly: { status: 'ok', percent: 0, resetsAt: '2026-11-02T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 0, resetsAt: '2026-12-01T07:24:37.000Z' },
  },
};

const readLimits = async () => ({
  updatedAt: '2026-12-17T11:00:00.000Z',
  user: 'PRIVATE-ACCOUNT',
  windows: [
    { minutes: 300, used: 19, reset: 1797522389 },
    { minutes: 10080, used: 70, reset: 1798109189 },
  ],
});

const agyDoc = {
  status: 'SUCCESS', response: 'PRIVATE-GOOGLE',
  command: { name: 'usage', data: { groups: [
    { name: 'PRIVATE-NAME', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.62, reset_time: '2026-12-20T04:00:51Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.72335, reset_time: '2026-12-17T15:55:07Z' },
    ] },
    { buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0 },
      { id: '3p-5h', window: '5h', remaining_fraction: 1 },
      { id: 'unknown-5h', window: '5h', remaining_fraction: 0.9 },
    ] },
  ] } },
};
const readGoogle = async () => ({ ...parseAntigravityLimits(agyDoc), updatedAt: '2026-12-17T11:00:00Z' });

const DEEPSEEK_BODY = {
  is_available: true,
  balance_infos: [
    { currency: 'CNY', total_balance: '13.16', granted_balance: '0.00', topped_up_balance: '13.16' },
  ],
};

let tempDir = null;
afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

async function writeKeysFile(keys) {
  tempDir = await mkdtemp(join(tmpdir(), 'ai-quota-proxy-'));
  const file = join(tempDir, 'keys.json');
  await writeFile(file, JSON.stringify(keys, null, 2), 'utf8');
  return file;
}

/** 假 fetch：rules = [[匹配串或正则, { status, body } | 函数]，首个匹配生效。 */
function makeFetch(rules) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const target = String(url);
    const headers = init.headers || {};
    calls.push({ url: target, headers });
    const rule = rules.find(([matcher]) =>
      typeof matcher === 'string' ? target.startsWith(matcher) : matcher.test(target),
    );
    if (!rule) throw new Error(`未预期的上游请求：${target}`);
    const reply = typeof rule[1] === 'function' ? await rule[1](target, headers, calls) : rule[1];
    if (reply && reply.throwError) {
      const error = new Error(reply.throwError);
      error.name = reply.throwName || 'Error';
      throw error;
    }
    const status = reply.status == null ? 200 : reply.status;
    return {
      status,
      ok: status >= 200 && status < 300,
      text: async () => (reply.body == null ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)),
    };
  };
  impl.calls = calls;
  impl.countOf = (prefix) => calls.filter((call) => call.url.startsWith(prefix)).length;
  return impl;
}

function successRules() {
  return [
    ['https://opencode.ai/zen/go/v1/usage', { body: OPENCODE_BODY }],
    ['https://api.deepseek.com/user/balance', { body: DEEPSEEK_BODY }],
  ];
}

async function buildService({ rules = successRules(), keys = KEYS, ...options } = {}) {
  const keysFile = await writeKeysFile(keys);
  const fetchImpl = makeFetch(rules);
  const service = createQuotaService({
    keysFile,
    fetchImpl,
    env: {},
    readLimits,
    readGoogle,
    now: () => Date.parse('2026-12-17T11:10:00Z'),
    ...options,
  });
  return { service, fetchImpl, keysFile };
}

function assertProviderShape(provider) {
  for (const field of [
    'id',
    'label',
    'group',
    'status',
    'message',
    'updatedAt',
    'currency',
    'balance',
    'quota',
    'windows',
    'usage',
    'series',
    'meta',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(provider, field), `缺少字段 ${field}`);
  }
  assert.ok(typeof provider.id === 'string');
  assert.ok(typeof provider.label === 'string');
  assert.ok(['subscription', 'platform'].includes(provider.group));
  assert.ok(
    ['ok', 'missing-key', 'auth', 'network', 'timeout', 'upstream', 'config-error'].includes(provider.status),
    `未知状态 ${provider.status}`,
  );
  assert.ok(provider.message === null || typeof provider.message === 'string');
  assert.ok(!Number.isNaN(Date.parse(provider.updatedAt)), 'updatedAt 必须是 ISO 时间');
  assert.ok(provider.currency === null || ['USD', 'CNY'].includes(provider.currency));
  assert.ok(provider.balance === null || typeof provider.balance === 'number');
  assert.ok(provider.meta !== null && typeof provider.meta === 'object' && !Array.isArray(provider.meta));
}

function providerOf(payload, id) {
  const found = payload.providers.find((provider) => provider.id === id);
  assert.ok(found, `缺少 provider ${id}`);
  return found;
}

test('各服务按配置返回完整契约数据', async () => {
  const { service } = await buildService();
  const payload = await service.readAll();

  assert.equal(payload.ok, true);
  assert.equal(payload.cacheSeconds, 30);
  assert.ok(!Number.isNaN(Date.parse(payload.generatedAt)));
  assert.deepEqual(
    payload.providers.map((provider) => provider.id),
    EXPECTED_IDS,
  );
  payload.providers.forEach(assertProviderShape);

  const opencode = providerOf(payload, 'opencode-go');
  assert.equal(opencode.group, 'subscription');
  assert.equal(opencode.status, 'ok');
  assert.equal(opencode.windows.length, 3);
  assert.deepEqual(
    opencode.windows.map((window) => window.key),
    ['rolling', 'weekly', 'monthly'],
  );
  assert.deepEqual(
    opencode.windows.map((window) => window.label),
    ['滚动 5 小时', '每周', '每月'],
  );
  assert.deepEqual(
    opencode.windows.map((window) => window.percent),
    [0, 0, 0],
  );
  assert.equal(opencode.windows[0].resetsAt, '2026-11-01T12:33:25.000Z');
  assert.equal(opencode.windows[0].status, 'ok');

  const plus = providerOf(payload, 'chatgpt-plus');
  assert.equal(plus.status, 'ok');
  assert.equal(plus.balance, null);
  assert.equal(plus.updatedAt, '2026-12-17T11:00:00.000Z');
  assert.deepEqual(plus.windows.map(w => [w.label, w.percent]), [['5 小时', 19], ['每周', 70]]);
  assert.equal(plus.windows[0].resetsAt, new Date(1797522389000).toISOString());
  assert.ok(!JSON.stringify(payload).includes('PRIVATE-ACCOUNT'));

  const deepseek = providerOf(payload, 'deepseek');
  assert.equal(deepseek.status, 'ok');
  assert.equal(deepseek.currency, 'CNY');
  assert.equal(deepseek.balance, 13.16);
  assert.equal(deepseek.usage.isValid, true);

  const glm = providerOf(payload, 'glm');
  assert.equal(glm.status, 'missing-key');
  assert.equal(glm.balance, null);
  assert.ok(glm.message.includes('未配置'));
});

test('单个上游 401 只影响自己，其余照常返回', async () => {
  const rules = successRules().map(([matcher, reply]) =>
    matcher === 'https://opencode.ai/zen/go/v1/usage'
      ? [matcher, { status: 401, body: { type: 'error', error: { type: 'AuthError' } } }]
      : [matcher, reply],
  );
  const { service } = await buildService({ rules });
  const payload = await service.readAll();

  assert.equal(payload.ok, true);
  const go = providerOf(payload, 'opencode-go');
  assert.equal(go.status, 'auth');
  assert.equal(go.message, 'API Key 无效或已失效');
  assert.equal(providerOf(payload, 'deepseek').status, 'ok');
  assert.equal(providerOf(payload, 'chatgpt-plus').status, 'ok');
});

test('上游超时归为 timeout，不拖垮其它 provider', async () => {
  const rules = successRules().map(([matcher, reply]) =>
    matcher === 'https://api.deepseek.com/user/balance'
      ? [
          matcher,
          { throwError: 'The operation was aborted due to timeout', throwName: 'TimeoutError' },
        ]
      : [matcher, reply],
  );
  const { service } = await buildService({ rules });
  const payload = await service.readAll();

  const deepseek = providerOf(payload, 'deepseek');
  assert.equal(deepseek.status, 'timeout');
  assert.ok(deepseek.message.includes('超时'));
  assert.equal(providerOf(payload, 'chatgpt-plus').status, 'ok');
  assert.equal(providerOf(payload, 'glm').status, 'missing-key');
});

test('密钥为空时优雅降级为 missing-key，且完全不发请求', async () => {
  const emptyKeys = Object.fromEntries(Object.keys(KEYS).map((id) => [id, { apiKey: '' }]));
  const { service, fetchImpl } = await buildService({ keys: emptyKeys });
  const payload = await service.readAll();

  assert.equal(payload.ok, true);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(payload.providers[0].status, 'ok');
  for (const provider of payload.providers.slice(1, -1)) {
    assert.equal(provider.status, 'missing-key');
    assert.equal(provider.balance, null);
    assert.equal(provider.currency, null);
  }
});

test('30s 缓存命中不发请求，force=1 与过期后均回源', async () => {
  let clock = Date.parse('2026-11-01T07:45:00.000Z');
  const { service, fetchImpl } = await buildService({ now: () => clock });

  const first = await service.readAll();
  const callsAfterFirst = fetchImpl.calls.length;
  assert.ok(callsAfterFirst > 0);

  const cached = await service.readAll();
  assert.equal(fetchImpl.calls.length, callsAfterFirst, '缓存命中时不应再访问上游');
  assert.equal(cached.generatedAt, first.generatedAt);
  assert.deepEqual(cached, first);

  clock += 31_000;
  const expired = await service.readAll();
  assert.ok(fetchImpl.calls.length > callsAfterFirst, '超过 30s 应回源');
  assert.notEqual(expired.generatedAt, first.generatedAt);

  const callsBeforeForce = fetchImpl.calls.length;
  const forced = await service.readAll({ force: true });
  assert.ok(fetchImpl.calls.length > callsBeforeForce, 'force 应绕过缓存');
  assert.equal(forced.generatedAt, expired.generatedAt);
});

test('ttlMs:0 时永不走缓存', async () => {
  const { service, fetchImpl } = await buildService({ ttlMs: 0 });
  await service.readAll();
  const callsAfterFirst = fetchImpl.calls.length;
  await service.readAll();
  assert.ok(fetchImpl.calls.length > callsAfterFirst);
});

test('返回值与错误信息里都不出现密钥', async () => {
  const { service } = await buildService();
  const payload = await service.readAll();
  const serialized = JSON.stringify(payload);

  assert.ok(!serialized.includes('sk-'), '序列化结果不得包含 sk- 形式的密钥');
  assert.ok(!serialized.includes('oc_sk'), '序列化结果不得包含 opencode-go 密钥');
  for (const secret of SECRET_VALUES) {
    assert.ok(!serialized.includes(secret), '序列化结果不得包含具体密钥值');
  }

  for (const provider of payload.providers) {
    if (provider.message) {
      assert.ok(!provider.message.includes('sk-'), '错误 message 不得包含密钥');
      assert.ok(!/Bearer/i.test(provider.message), '错误 message 不得包含 Authorization 头');
    }
  }
});

test('密钥文件损坏且没有订阅读数时 ok:false', async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'ai-quota-proxy-'));
  const brokenFile = join(tempDir, 'keys.json');
  await writeFile(brokenFile, '{ this is not json', 'utf8');
  const fetchImpl = makeFetch([]);
  const service = createQuotaService({ keysFile: brokenFile, fetchImpl, env: {}, readLimits: async () => null, readGoogle: async () => null });

  const payload = await service.readAll();
  assert.equal(payload.ok, false);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(payload.providers.length, 5);
  assert.equal(payload.providers[0].status, 'unavailable');
  for (const provider of payload.providers.slice(1, -1)) {
    assert.equal(provider.status, 'config-error');
    assert.ok(provider.message.includes('密钥文件'));
  }
});

test('旧配置不请求已移除的服务，CLI 故障不会泄露错误或影响其他服务', async () => {
  const { service, fetchImpl } = await buildService({
    keys: { ...KEYS, yundu: { apiKey: 'old' }, toolcode: { apiKey: 'old' }, taffcloud: { apiKey: 'old' } },
    readLimits: async () => { throw new Error('PRIVATE-ERROR'); },
  });
  const payload = await service.readAll();
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(payload.providers[0].status, 'unavailable');
  assert.equal(payload.providers[1].status, 'ok');
  assert.doesNotMatch(JSON.stringify(payload), /PRIVATE-ERROR|yundu|toolcode|taffcloud/);
});

test('过期窗口与空百分比不冒充剩余额度', async () => {
  const { service } = await buildService({ now: () => 1797522390000 });
  const payload = await service.readAll();
  assert.deepEqual(payload.providers[0].windows.map(w => w.label), ['每周']);
  const invalid = createQuotaService({
    keysFile: join(tempDir, 'absent.json'),
    readGoogle,
    readLimits: async () => ({ updatedAt: new Date().toISOString(), windows: [{ minutes: 300, used: null }] }),
  });
  assert.equal((await invalid.readAll()).providers[0].status, 'unavailable');
});

test('Worker 仅从 KV 取订阅读数并过滤额外字段', async () => {
  const { default: worker } = await import('./ai-quota-worker.js');
  const res = await worker.fetch(new Request('https://example.org/api/ai-quota?force=1'), {
    QUOTA_KV: { get: async key => {
      if (key === 'antigravity') return readGoogle();
      assert.equal(key, 'codex');
      return { ...await readLimits(), windows: [{ minutes: 300, used: 0, reset: Math.floor(Date.now() / 1000) + 1800 }] };
    } },
  });
  const data = await res.json();
  assert.deepEqual(data.providers.map(p => p.id), EXPECTED_IDS);
  assert.equal(data.providers[0].windows[0].percent, 0);
  assert.equal(providerOf(data, 'google-ai-pro').status, 'ok');
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE-/);
});

test('Antigravity 只发布四个已知窗口，区分已用与剩余，允许缺少重置时间', async () => {
  const raw = await readGoogle();
  assert.doesNotMatch(JSON.stringify(raw), /PRIVATE-|unknown/);
  const { service } = await buildService();
  const google = providerOf(await service.readAll(), 'google-ai-pro');
  assert.deepEqual(google.windows.map(w => [w.label, w.percent]), [
    ['Gemini · 5 小时', 27.7], ['Gemini · 每周', 38],
    ['Claude / GPT · 5 小时', 0], ['Claude / GPT · 每周', 100],
  ]);
  assert.equal(google.windows[0].resetsAt, '2026-12-17T15:55:07.000Z');
  assert.equal(google.windows[2].resetsAt, null);
});

test('Antigravity 查询失败或数据无效时不伪造余额，Codex 仍然更新', async () => {
  assert.throws(() => parseAntigravityLimits({ ...agyDoc, status: 'ERROR' }));
  const { service } = await buildService({ readGoogle: async () => { throw new Error('PRIVATE-AGY'); } });
  const payload = await service.readAll();
  assert.equal(providerOf(payload, 'chatgpt-plus').status, 'ok');
  assert.equal(providerOf(payload, 'google-ai-pro').status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(payload), /PRIVATE-AGY/);
});
