# AI 额度页 · 数据契约 v2

页面 `/ai-quota/` 只认这一份 JSON。**任何密钥都不允许出现在浏览器可下载的文件里**：
页面请求本站点（或 Cloudflare Worker）上的 `/api/ai-quota`，由服务端持钥访问上游。

## 1. 请求

```
GET /api/ai-quota            # 命中 30s 内存缓存
GET /api/ai-quota?force=1    # 跳过缓存，强制回源
```

响应为 JSON。本地返回 `Cache-Control: no-store`，Worker 可缓存 30 秒，强制刷新时跳过缓存。
单项失败只影响该项。密钥文件损坏时，三个依赖密钥的平台均返回 `config-error`，
ChatGPT Plus 和 Google AI Pro 仍然独立取数。此时如果两项订阅均不可用，顶层 `ok` 为 `false`。

## 2. 响应

```json
{
  "ok": true,
  "generatedAt": "2026-11-01T07:45:00.000Z",
  "cacheSeconds": 30,
  "providers": [ Provider, ... ]
}
```

### Provider

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `"chatgpt-plus"｜"google-ai-pro"｜"opencode-go"｜"deepseek"｜"glm"` | 稳定标识 |
| `label` | string | 展示名，如 `ChatGPT Plus` |
| `group` | `"subscription"｜"platform"` | 页面分区 |
| `status` | `"ok"｜"unavailable"｜"missing-key"｜"auth"｜"network"｜"timeout"｜"upstream"｜"config-error"` | 查询结果 |
| `message` | string \| null | 失败时的中文一句话说明（可直接展示） |
| `updatedAt` | ISO string 或 null | 该条读数时间 |
| `currency` | `"USD"｜"CNY"｜null` | 金额币种 |
| `balance` | number \| null | 余额（原币种） |
| `quota` | Quota \| null | 套餐/额度区间信息 |
| `windows` | Window[] \| null | 订阅制窗口（Codex / Antigravity / OpenCode GO / GLM 计划） |
| `usage` | Usage \| null | 用量汇总 |
| `series` | Point[] \| null | 保留字段，当前为 null |
| `meta` | object | 各后端的补充事实（只放可公开展示的） |

```ts
type Quota = {
  unlimited: boolean;      // 后端声明"不限额度"
  limit: number | null;    // 总额度（原币种）
  used: number | null;     // 已用（原币种）
  remaining: number | null;// 剩余（原币种，未知填 null）
};

type Window = {
  key: string;             // Codex 为分钟数字符串，其他服务如 rolling、weekly
  label: string;           // 中文标签，如"滚动 5 小时"
  percent: number | null;  // 已用百分比 0..100
  resetsAt: string | null; // 重置时刻 ISO
  startAt?: string | null; // 窗口起点 ISO；上游不给，OpenCode GO 按已知周期反推，见 §5.1
  status?: string;         // 上游原文状态，如 active
};

type Usage = {
  todayRequests: number | null;
  todayCost: number | null;   // 原币种
  totalCost: number | null;   // 原币种
  isValid?: boolean | null;   // 上游声明 key 是否有效
  mode?: string | null;       // 上游计费模式原文
  totalTokens?: number | null;  // 智谱有效资源包剩余
};
```

字段缺失一律用 `null`，不要用 `0` 冒充未知。

## 3. 各上游取数口径

| id | 上游 | 鉴权 | 取值 |
| --- | --- | --- | --- |
| `opencode-go` | `GET https://opencode.ai/zen/go/v1/usage` | `Authorization: Bearer <key>` + `x-opencode-session: <uuid>` | `usage.{rolling,weekly,monthly}.{status,percent,resetsAt}` → `windows` |
| `chatgpt-plus` | 本地 Codex App Server 的 `account/rateLimits/read` 或 Worker KV | 本机 ChatGPT 登录 | `codex` 的 `primary`、`secondary` 窗口，保留已用百分比、周期与重置时刻 |
| `google-ai-pro` | 本地 `agy usage --json` 或 Worker KV | 本机 Antigravity 登录 | Gemini、Claude / GPT 两组的 5 小时及每周额度和重置时刻 |
| `deepseek` | `GET https://api.deepseek.com/user/balance` | `Bearer <sk>` | `balance_infos[0].{currency,total_balance,granted_balance,topped_up_balance}` |
| `glm` | 余额 `GET https://open.bigmodel.cn/api/biz/account/query-customer-account-report`；资源包 `GET https://open.bigmodel.cn/api/biz/tokenAccounts/list/my`；计划用量 `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit` | **裸 key**（不加 `Bearer`，中国站） | `data.availableBalance/rechargeAmount/giveAmount/totalSpendAmount/todaySpendAmount`；资源包 `rows[].tokenBalance`（只算未过期且 >0 的包）→ `meta.tokenBalanceTotal`；计划 `data.limits[]` → `windows` |

`glm` 若 key 为空 → `status:"missing-key"`，页面照常渲染其余项目。
账号没订阅 Coding Plan 时计划接口回 `{"code":500,"msg":"当前用户不存在coding plan"}`：
这是"没有套餐"而不是鉴权失败，按 `status:"ok"` + `meta.planAvailable:false` + `message:"未开通 Coding Plan"` 输出，不得判成 `auth`。
资源包全部过期时 `tokenBalanceTotal` 为 `null`（不要用过期包的数值冒充剩余）。

### 3.1 ChatGPT Plus

依据 [Codex App Server 文档](https://developers.openai.com/codex/app-server/) 读取 Codex 的订阅额度。
只接受 Plus 方案。按 `windowDurationMins` 识别周期，按秒解析 `resetsAt`。
接口中的 `percent` 统一表示已用比例，Codex 卡片显示 `100 - percent` 及对应长度的剩余量条。
缺失的读数保持未知，超过重置时刻的比例失效。无有效窗口时显示待同步。
保留实际采集时间 `updatedAt`，超过 15 分钟标为上次同步。
此数据不包含 ChatGPT 网页聊天次数、API 余额、账号标识或登录令牌。

### 3.2 Google AI Pro

通过 [Antigravity CLI](https://antigravity.google/docs/cli/commands/usage/) 的 `agy usage --json` 读取
`command.data.groups[].buckets`，仅接受 `gemini` 与 `3p` 两个模型组的 `5h` 和 `weekly` 窗口。
把 `remaining_fraction` 转换为已用百分比，页面按剩余比例显示，精确到 0.1 个百分点。
没有 `reset_time` 时省略倒计时。过期和延迟处理与 Codex 相同。Gemini 网页端与 AI Studio 用量另计。

## 4. 密钥文件

服务端读取 `.ai-quota.keys.json`（已被 `.gitignore` 忽略；`AI_QUOTA_KEYS_FILE` 可改路径）：

```json
{
  "opencode-go": { "apiKey": "" },
  "deepseek":    { "apiKey": "sk-..." },
  "glm":         { "apiKey": "" }
}
```

仓库里只提交 `.ai-quota.keys.example.json`。

## 5. 前端行为

- 进入页面立即取一次；之后每 60s 轮询（标签页隐藏时暂停，回到前台立即补一次）。
- 手动刷新按钮：`?force=1`；同一秒内重复点击不重复发请求。
- 响应写入 `sessionStorage`（键 `ai-quota:v2`），20s 内重载页面先用缓存渲染再回源。另有 7 天本地缓存和构建快照，均只展示当前服务。
- 同源请求不可用时使用 `fallbackEndpoint`。两处都不可用时显示离线提示并保留带时间的历史读数。
- 所有 `percent` 截断到 0..100；`resetsAt` 倒计时每秒更新，超过 24h 显示日期。

### 5.1 时间进度参考线（匀速基线）

上游只给 `resetsAt`，所以 `startAt` 由服务端按已知周期反推，只用于前端画参考线，不参与余额计算：

| 窗口 | 起点 | 例（整段 → 参考值） |
|---|---|---|
| `rolling` | `resetsAt - 5h` | 已过 34 分钟 → 100% × 34/300 ≈ 11% |
| `weekly` | `resetsAt - 7d` | 已过 4 天 → 100% × 4/7 ≈ 57% |
| `monthly` | `resetsAt` 往前推一个日历月 | 已过 2 天 / 30 天月 → ≈ 7% |

前端以 `(now - startAt) / (resetsAt - startAt)` 算「匀速用完参考值」，画成轨道上的竖刻度，
并在重置倒计时后显示 `均值 N%`；该值每秒重算，不用等下一次请求。
用量百分比超过参考值 2 个百分点时，`均值 N%` 转强调色，表示比匀速跑得快。
没有 `startAt` 的窗口（如智谱计划）不画参考线。

## 6. 取数与部署

1. 本地运行 `npm run admin` 和 `npm run dev`，打开 `http://127.0.0.1:4321/ai-quota/`。
   也可用 `npm run quota:check` 查看 JSON。Codex CLI 需已用 ChatGPT 登录，可用 `CODEX_BIN` 指定可执行文件。
   Antigravity CLI 需已登录且支持 `agy usage --json`，可用 `AGY_BIN` 指定可执行文件。
2. 线上静态站由 GitHub Pages 构建。Worker 入口为 `scripts/ai-quota-worker.js`，
   配置见 `deploy/ai-quota-worker/wrangler.toml`。配置 `AI_QUOTA_KEYS_JSON` 时仅写入上面三个平台的密钥。
   绑定专用 KV 命名空间 `QUOTA_KV` 后，使用 `wrangler deploy --config deploy/ai-quota-worker/wrangler.toml` 部署。
3. 在已登录 Codex、Antigravity 和 Wrangler 的电脑上运行
   `node scripts/ai-quota-sync.mjs "<wrangler 安装目录>/bin/wrangler.js"`。
   Windows 计划任务 `Acretiondisk-Blog-Codex-Quota` 每 5 分钟执行一次。
   分开写入 KV 的 `codex` 和 `antigravity` 键，均为 `{ updatedAt, windows: [{ minutes, used, reset }] }`，后者窗口另有 `model` 分组标识。两份数据均在 7 天后过期。
   同步失败不会覆盖上次数据。电脑休眠或退出登录期间不更新，恢复后下一次同步生效。
4. Worker 只提供公开读数。页面的刷新按钮重新查询 Worker，无法唤醒本机或强制从本机取数。
   将登录信息留在运行 CLI 的设备上，禁止放入仓库、浏览器或 Worker 配置。

执行 `node --test scripts/ai-quota-proxy.test.mjs` 检查契约、过期处理和错误隔离。
