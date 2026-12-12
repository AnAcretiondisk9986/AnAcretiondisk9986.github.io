---
title: "8 GB 显存榨干 Qwen4-35B-A3B：本地 MoE 部署提速 50% 与可用性重构实录"
description: "记录在一台 RTX 5070 Laptop（8 GB 显存）+ i9-14900HX + 48 GB DDR5 笔记本上，通过发掘 llama.cpp build 13077 的 GPU 动态 MoE 热专家缓存、切换 UD-IQ4_XS、揪出偷吃 4 GB 显存的桌面进程、调优 Linear Attention 检查点与重构单端口三档 Router，将 Qwen4-35B-A3B 端到端解码速度从 30.6 tok/s 推升至 43.6~46.1 tok/s 的完整实测报告。"
pubDate: "2026-12-12"
dayIndex: 1
cover: "/images/qwen4-8gb-vram-moe-optimization/cover.webp"
categories:
  - AI 与工作流
  - 技术
tags:
  - 本地部署
  - llama.cpp
  - Qwen4
  - MoE
  - 性能优化
  - RTX 5070
  - Windows
draft: false
access: public
---

在只有 **8 GB 显存**的笔记本显卡上，本地部署一个 **35B-A3B MoE** 大模型（`Qwen4-35B-A3B`，因附带逐层嵌入表 PLE，Q4 量化后的 GGUF 磁盘体积接近 30~33 GiB），原本听上去非常吃力。此前靠着 `llama.cpp` 的 `--cpu-moe` 策略（非专家层上 GPU、256 个路由专家留在 CPU 内存），这台 **RTX 5070 Laptop (8 GB) + i9-14900HX + 48 GB DDR5** 已经能把它跑在 `~30.6 tok/s`。

按第一轮调优时的直觉判断，MoE 专家权重在 CPU 侧计算，**DDR5 内存带宽就是不可逾越的物理天花板**（更何况这台本子是 32 GB + 16 GB 混插，频率被锁在 5200 MT/s）。

但今天重新做了一次系统级深挖与实测后，结论被彻底推翻：**在不换硬件、不降模型规模的前提下，端到端解码速度从 `30.6 tok/s` 一路飙升到了 `43.6 ~ 46.1 tok/s`（提速 +42% ~ +50.7%）**，工作档（128K 长上下文）更是从原先 router 模式的 `17.2 tok/s` 暴涨至 **`39.3 tok/s`（+128%）**，同时彻底解决了「首字等太久」「重生成卡顿」「平时占着显存不放」等日常可用性痛点。

<figure class="hz-figure" data-align="center"><img src="/images/qwen4-8gb-vram-moe-optimization/cover.webp" alt="RTX 5070 8GB 显存跑 Qwen4-35B-A3B：GPU MoE 热缓存与 CPU 并行协同，端到端解码速度从 30.6 提升至 46.1 tok/s" /><figcaption>图 1｜8 GB 显存 × Qwen4-35B-A3B MoE 协同推理总览：利用空余显存构建 GPU 动态 MoE 热专家缓存，打破纯 CPU 内存带宽天花板。（Nano Banana 绘制）</figcaption></figure>

这篇技术报告忠实记录了本次排查、基准测试、反直觉踩坑与最终落地的完整过程。

---

## 一、基准环境与现存瓶颈诊断

先列出这台机器的完整软硬件基线，方便同样使用 8 GB / 12 GB 笔记本显卡折腾本地 MoE 的读者对照复现：

| 维度 | 规格 / 当前状态 |
|---|---|
| **GPU** | NVIDIA GeForce RTX 5070 Laptop GPU（8151 MiB VRAM）+ Intel UHD 核显 |
| **CPU** | Intel Core i9-14900HX（24C / 32T：8 P-Core + 16 E-Core） |
| **内存** | 48 GB DDR5（32 GB Lenovo + 16 GB Samsung 混插，运行在 5200 MT/s） |
| **存储** | 内置 NVMe SSD（mmap 必须放内置 NVMe；外接 USB 机械盘曾实测掉速 5.5 倍） |
| **推理引擎** | `llama.cpp 1.1.1-dev (build 13077, CUDA 13.5, Clang 22.1.8)` |
| **模型架构** | `Qwen4-35B-A3B`（`qwen4exp`，40 层 = **30 层 Linear Attention + 10 层 Full Attention**，256 专家每 token 激活 8 个，主干 35B / 激活 ~3 B；含 PLE 逐层嵌入表后 `UD-IQ4_XS` 体积 29.83 GiB） |

接手排查时，现行配置存在**五大隐蔽瓶颈**：

1. **只测过静态 `-ot`，没启用 build 13077 内置的动态 GPU MoE 缓存**：此前把前 3 层专家静态推上 GPU，因为固定层命中率低几乎零收益；但新版 `llama-server` 早已内置 `--moe-cache-mib` 和 `--moe-cache-cpu-share`。
2. **下载了 `UD-IQ4_XS` 却忘了切**：本地目录早已放着 29.83 GiB 的 `UD-IQ4_XS`，而配置仍指向 32.76 GiB 的 `UD-Q4_K_M`。
3. **后台桌面软件正在偷吃近 4 GB 显存**：8 GB 显卡启动模型前就只剩 3.9 GB 可用，极易触发 Windows WDDM 共享内存分页。
4. **线程与调度被“一刀切”**：小上下文档位沿用了 256K 时的 `threads = 8`、`threads-batch = 8`，白白浪费了预填充算力；且未设置 `--poll` 与进程优先级。
5. **可用性体验差**：日常聊天档默认开了 `reasoning_effort = high` 且无 token 上限，每回一句先干等十几秒思考；同时未针对 Qwen4 的 Linear Attention 调小检查点步长，重生成或编辑消息极易触发全量重算。

---

## 二、核心突破一：GPU 动态 MoE 热专家缓存（及一个反直觉的大坑）

这是本次性能飞跃的**第一功臣**。

在 `llama-server --help` 里藏着两个针对 CPU-MoE 混合推理的杀手级参数：

- `--moe-cache-mib N`：在 GPU 显存中划出 `N MiB` 作为**全局动态 LRU 缓存**，专门存放高频命中的 MoE 路由专家权重。
- `--moe-cache-cpu-share F`（`0.0 ~ 1.0`，默认 `0.00`）：当缓存已满且发生 Cache Miss 时，**有多少比例的未命中专家直接由 CPU 从内存就地计算**，而不是经 PCIe 上传替换进 GPU 缓存。

<figure class="hz-figure" data-align="center"><img src="/images/qwen4-8gb-vram-moe-optimization/moe-cache-architecture.webp" alt="GPU MoE 动态热专家缓存工作机制对比：cpu-share=0.0 触发 PCIe 瓶颈 vs cpu-share=0.88 双引擎并行" /><figcaption>图 2｜GPU 动态 MoE 热专家缓存架构对比：默认 cpu-share=0.0 时每次未命中都会经 PCIe 搬运权重导致拥堵；设为 0.88 后，热专家走 GPU 极速计算，88% 冷未命中交由 CPU 并行处理，仅 12% 异步刷新缓存。（Nano Banana 绘制）</figcaption></figure>

### 反直觉踩坑：只开 `--moe-cache-mib` 几乎没用！

很多人拿到新参数直接加个 `--moe-cache-mib 1536`，跑完发现速度纹丝不动就放弃了——**因为 `--moe-cache-cpu-share` 的默认值是 `0.00`！**

在 `cpu-share = 0.0` 时，256 个专家里一旦有冷专家未命中，引擎就会把整个专家权重经 PCIe 传进 GPU 替换旧缓存。在笔记本 PCIe 带宽与延迟约束下，**搬运开销几乎把 GPU 计算的红利吃干抹净**（实测仅从 `32.0` 涨到 `32.3 tok/s`）。

而把 `cpu-share` 逐步拉高到 `0.80 ~ 0.90` 后，发生了奇妙的相变：
- 高频热专家稳稳留在 GPU 显存里极速计算；
- 偶尔冒出来的冷专家，**85% ~ 90% 直接由 12 线程 CPU 就地消化**，不污染热缓存、不堵 PCIe；
- 剩余 **10% ~ 15% 顺带异步替换刷新 GPU 缓存**，保证缓存内容随话题自然演进。

一旦调到 `1.00`（完全停止更新缓存），命中率退化，速度又会回落到 `34.2 tok/s`。**黄金甜点精准落在 `0.85 ~ 0.90`。**

---

## 三、全链路实测数据：从 30.6 到 46.1 tok/s

### 1. 基础层基准（`llama-bench`，`ngl=99, ncmoe=40, fa=on, lazy-mode=on`）

先用 `llama-bench` 剥离服务端开销，单独验证量化、线程数、轮询与算子卸载的影响：

| 实验变量 | 测试项 | `pp512` (tok/s) | `tg128` (tok/s) | 结论 |
|---|---|---:|---:|---|
| 量化对比 | `UD-Q4_K_M` (32.76 GiB, t=8) | 366.71 | 33.00 | 偏大偏慢 |
| 量化对比 | **`UD-IQ4_XS` (29.83 GiB, t=8)** | **376.73** (+2.7%) | **35.96** (+9.0%) | **直接省 2.93 GiB RAM + 提速 9%** |
| 线程扩展 (`IQ4_XS`) | `t = 8` | 393.42 | 36.21 | 适合显存紧绷的 256K 档 |
| 线程扩展 (`IQ4_XS`) | **`t = 12`** | **444.93** (+13.1%) | **37.39** (+3.3%) | **pp 与 tg 双料冠军** |
| 线程扩展 (`IQ4_XS`) | `t = 16 / 20 / 24` | 435.0 / 420.9 / 410.5 | 37.1 / 34.8 / 33.1 | 过多 E-Core 引入同步拖累 |
| 轮询等待 (`t=8`) | `--poll 0 / 50 / 100` | — | 31.88 / 35.88 / **36.73** | **`--poll 100` 提速 +2.4%，抖动仅 ±0.04** |
| 算子卸载 (`t=8`) | `--no-op-offload 0` vs `1` | **385.51** vs 299.27 | 37.77 vs 38.21 | **必须保持开启**，关闭会让 prefill 掉 22% |

<div class="hz-callout" data-callout="tip" data-title="为什么之前 256K 测 t=12 会掉速，这里却变快了？">

复盘之前记录发现，256K 上下文下 `t=12` 导致计算缓冲膨胀了 1.2 GB，把总显存顶到了 `7539 / 8151 MiB`，触发了驱动层显存紧张。在 16K~64K 显存充裕的档位里，`t=12` 反而完美吃满 8 P-Core + 4 E-Core 吞吐；而长上下文档位只需使用 `--threads 8 --threads-batch 12` 把解码与预填充线程分离即可兼得两者优势。

</div>

### 2. 端到端 `llama-server` 完整爬坡记录（含 GPU MoE 缓存扫描）

在真实 HTTP API 请求下（3 轮无重叠中文长提示，排除第 1 轮冷启动缓存预热，取后 2 轮均值），逐步叠加优化项：

<figure class="hz-figure" data-align="center"><img src="/images/qwen4-8gb-vram-moe-optimization/decode-speed-chart.webp" alt="Qwen4-35B-A3B 端到端解码速度爬坡图：从 30.6 tok/s 提升至 46.1 tok/s" /><figcaption>图 3｜端到端 Decode 速度（tok/s）逐级优化爬坡图：在叠加 UD-IQ4_XS、t=12、poll=100 与 GPU MoE 动态热缓存后，解码速度从 30.6 最高跃升至 46.1 tok/s（+50.7%）。（Nano Banana 绘制）</figcaption></figure>

| 阶段 | 配置要点 | avgPP | avgTG (decode) | 相比原基线 | 总显存占用 |
|---|---|---:|---:|---:|---:|
| **0. 原配置** | `Q4_K_M`, `t=8`, `KV=f16`, 无 MoE 缓存 | 57.8 t/s | **30.6 t/s** | 基线 | 7037 MiB |
| **1. 基础调优** | `IQ4_XS`, `t=12`, `KV=q8_0`, `poll=100`, `prio=2` | 61.1 t/s | 32.0 t/s | +4.6% | 6403 MiB |
| **2. 开缓存但默认 share** | `+ moe-cache 1536M, cpu-share 0.00` | 52.0 t/s | 32.3 t/s | +5.6% | 7271 MiB |
| **3. 放开 CPU 分流** | `+ moe-cache 1536M, cpu-share 0.50` | 68.0 t/s | 36.0 t/s | +17.6% | 7231 MiB |
| **4. 提高分流比** | `+ moe-cache 1536M, cpu-share 0.65` | 71.4 t/s | 39.7 t/s | +29.7% | 7248 MiB |
| **5. 省显存甜点** | `+ moe-cache 1024M, cpu-share 0.85` | **80.0 t/s** | **40.6 t/s** | **+32.7%** | **6284 MiB** |
| **6. 均衡甜点** | `+ moe-cache 1536M, cpu-share 0.85` | **80.8 t/s** | **41.7 t/s** | **+36.3%** | 6843 MiB |
| **7. 高速甜点** | `+ moe-cache 1536M, cpu-share 0.90` | 74.0 t/s | **43.0 t/s** | **+40.5%** | 6825 MiB |
| **8. 释放桌面显存后极限** | `+ moe-cache 2560M, cpu-share 0.85` | **81.8 t/s** | **46.1 t/s** | **+50.7%** | 7468 MiB |

---

## 四、核心突破二：揪出“偷吃 4 GB 显存”的桌面黑洞

测试初期我顺手看了一眼 `nvidia-smi`，大吃一惊：**还没启动模型，8151 MiB 显存就已经被吃掉了 3996 MiB！** 但 Windows WDDM 下 `nvidia-smi` 对图形进程只会冷冰冰地显示 `[N/A]`，根本看不出谁是元凶。

用一行 PowerShell 读 Windows GPU 专用显存性能计数器（`\GPU Process Memory(*)\Dedicated Usage`），真凶瞬间现形：

```powershell
$counters = Get-Counter '\GPU Process Memory(*)\Dedicated Usage'
# 按 PID 聚合排序后，排名前列竟然全是桌面与常驻小软件：
#   dwm.exe          1678.3 MiB
#   PixPin.exe        891.6 MiB  <-- 一个截图工具单吃近 1 GB 独显！
#   explorer.exe      339.5 MiB
#   NVIDIA Overlay    277.6 MiB (双进程合计)
#   msedgewebview2    275.5 MiB
#   ego / Electron 等  900+  MiB
```

对于 8 GB 显存的笔记本来说，**桌面吃掉 4 GB 等于直接把 RTX 5070 砍成了 4 GB 显卡**——一旦模型显存溢出到共享内存（WDDM Paging），速度会直接雪崩到个位数。

<figure class="hz-figure" data-align="center"><img src="/images/qwen4-8gb-vram-moe-optimization/vram-budget-anatomy.webp" alt="8GB 显存空间解剖对比：优化前桌面软件偷吃 3.9GB 濒临 WDDM 分页，优化后核显接管释放出 2GB 给 GPU MoE 缓存并保留 1GB+ 安全余量" /><figcaption>图 4｜8 GB（8151 MiB）显存空间解剖：通过核显分流桌面工具与 KV q8_0 量化，硬生生抠出 2 GB 纯净显存喂给 GPU MoE 热专家缓存，同时保留 1 GB 以上安全余量。（Nano Banana 绘制）</figcaption></figure>

由于 i9-14900HX 自带在线的 **Intel UHD Graphics 核显**，只需在 Windows「设置 → 系统 → 屏幕 → 显示卡」中将 `PixPin` 等常驻工具与 Electron 应用指定给「节能（核显）」，调整完立刻就多出了近 **2 GB 纯净可用显存**（待机空闲显存从 `3.89 GB` 跃升至 **`5.87 GB`**），这正是后面能放心开 `2048 MiB` MoE 缓存并留足 `1 GB+` 安全边界的前提。

---

## 五、让它真正“好用”：五项工程级可用性重构

跑分好看只是第一步，本地大模型能不能真正融入日常，取决于**体感延迟、多轮交互流畅度与资源管理**。本次同步落地了五项关键改造：

### 1. 终结“聊一句干等 20 秒”：分场景治理思考链
原配置在 `qwen4-chat` 里开了 `reasoning_effort = high` 且不设上限，模型回答简单问题前经常先自言自语 800 个思考 token，就算解码 43 tok/s 也要等近 20 秒才吐正文。现在直接按场景解耦：
- **`qwen4-rp`（角色扮演 / 创作直出）**：直接 `--reasoning off`，零思考延迟、秒出正文；
- **`qwen4-chat`（日常问答）**：`--reasoning-effort low --reasoning-budget 256`，保留轻量逻辑校验，但绝不空想超过 256 tokens；
- **`qwen4-work`（代码 / Agent / 长文档）**：`--reasoning-effort low --reasoning-budget 512`，低温 `0.1` 精确输出（需要深思时客户端仍可按请求覆盖）。

### 2. 修复混合架构的多轮“重生成卡顿”：调小 Linear Attention 检查点间距
Qwen4 拥有 **30 层 Linear Attention（循环状态）+ 10 层 Full Attention**。Linear Attention 的隐藏状态不像纯 Transformer KV Cache 那样可以任意截断回退；而 `llama-server` 默认的 `--checkpoint-min-step` 高达 **8192**！

这意味着在 16K 聊天里，前 8192 tokens 根本不会存中间检查点——只要你在客户端点击**「重新生成」或「修改上一句话」**，整个历史记录就得从零重新 Prefill。全档加入以下三个参数后，分支聊天与重试几乎秒命中缓存：

```ini
ctx-checkpoints = 32
checkpoint-min-step = 512
cache-reuse = 256
```

### 3. 单端口三档热切换 Router + 闲置 10 分钟自动休眠
利用 `llama-server --models-preset models.ini --models-max 1`，把原先需要手动重启脚本切档的体验彻底重构为**单端口 `8080` 按需热切换**，同时在全局段加入 `sleep-idle-seconds = 600`（闲置 10 分钟自动卸载释放显存）并恢复内置 WebUI（`http://127.0.0.1:8080`）：

<figure class="hz-figure" data-align="center"><img src="/images/qwen4-8gb-vram-moe-optimization/router-architecture.webp" alt="单端口 llama-server Router 三档模型热切换架构图：qwen4-rp、qwen4-chat、qwen4-work 共享 UD-IQ4_XS 权重并支持闲置自动休眠" /><figcaption>图 5｜单端口 Router 架构：客户端统一指向 127.0.0.1:8080/v1，按 model 字段 5~10 秒自动热切换三套预设，共用同一份 NVMe mmap 权重，闲置 10 分钟自动释放显存。（Nano Banana 绘制）</figcaption></figure>

最终三档在 Router 模式下逐一热切换实测验收结果：

| 模型名 (`model`) | 上下文 & KV | GPU MoE 缓存 | 实测 prefill | 实测 decode | 显存占用 / 余量 |
|---|---|---|---:|---:|---:|
| **`qwen4-rp`** | 16K · `q8_0` | `2048 MiB (0.88)` | **107.9 t/s** | **43.6 t/s** | 6871 / **1021 MiB** |
| **`qwen4-chat`** | 32K · `q8_0` | `1792 MiB (0.88)` | **101.7 t/s** | **41.9 t/s** | 6837 / **1055 MiB** |
| **`qwen4-work`** | 128K · `q4_0` | `768 MiB (0.85)` | **89.0 t/s** | **39.3 t/s** | 6688 / **1204 MiB** |

三档全部跑在 **40 tok/s 上下**，并且每一档都稳稳保留了 **1 GB 以上的显存安全余量**，彻底告别边聊边开浏览器就 OOM 的焦虑。

---

## 六、可直接抄作业的完整 `models.ini` 配置

如果你也是 8 GB 显存笔记本 + 32 GB/48 GB 内存跑 `Qwen4-35B-A3B`（或其他 `llama.cpp` 大型 MoE 模型），可以直接复用这份实测调校好的 `models.ini`（配合 `llama-server --models-preset models.ini --models-max 1 --models-memory-margin 400 --host 127.0.0.1 --port 8080` 启动）：

```ini
[*]
model = D:\AI\models\SC117-abliterated\UD-IQ4_XS\Qwen4-35B-A3B-abliterated-UD-IQ4_XS-00001-of-00002.gguf
cpu-moe = true
batch-size = 2048
ubatch-size = 512
flash-attn = on
lazy-mode = on
poll = 100
prio = 2
jinja = true
parallel = 1
ctx-checkpoints = 32
checkpoint-min-step = 512
cache-reuse = 256
sleep-idle-seconds = 600

[qwen4-rp]
ctx-size = 16384
n-gpu-layers = 99
threads = 12
threads-batch = 12
cache-type-k = q8_0
cache-type-v = q8_0
moe-cache-mib = 2048
moe-cache-cpu-share = 0.88
reasoning = off
temp = 0.85
top-p = 0.92
top-k = 40
min-p = 0.05
repeat-penalty = 1.03

[qwen4-chat]
ctx-size = 32768
n-gpu-layers = 99
threads = 12
threads-batch = 12
cache-type-k = q8_0
cache-type-v = q8_0
moe-cache-mib = 1792
moe-cache-cpu-share = 0.88
reasoning = auto
reasoning-effort = low
reasoning-budget = 256
temp = 0.7
top-p = 0.9
top-k = 20
min-p = 0
repeat-penalty = 1.0

[qwen4-work]
ctx-size = 131072
n-gpu-layers = 99
threads = 8
threads-batch = 12
cache-type-k = q4_0
cache-type-v = q4_0
moe-cache-mib = 768
moe-cache-cpu-share = 0.85
reasoning = auto
reasoning-effort = low
reasoning-budget = 512
temp = 0.1
top-p = 0.9
top-k = 20
min-p = 0
repeat-penalty = 1.0
```

---

## 七、写在最后

回头看这轮优化，最有意思的一点并不在于某个单点参数的“玄学”，而在于**把瓶颈从“静态假设”拉回“动态观测”**：

- 曾以为 8 GB 显存下 MoE 走 CPU 就被 DDR5-5200 内存带宽锁死在 33 tok/s，结果用 2 GB 空余显存建起动态热专家缓存并把 `--moe-cache-cpu-share` 推到 `0.88`，直接击穿天花板跑出了 `43.6 ~ 46.1 tok/s`；
- 曾以为 8 GB 显存捉襟见肘是硬件天生残缺，结果一查计数器发现将近一半显存被桌面与截图工具悄悄吞掉；
- 曾以为本地模型“不够好用”是绝对算力不够，结果把思考预算、Linear Attention 检查点、自动热切换与闲置休眠理顺之后，整套服务的日常体验一下子从“能跑的玩具”变成了“随开随用的主力工具”。

如果后续还想追求 100+ tok/s 的瞬时响应，只需在同一个 `models.ini` 里顺手挂一个能 100% 塞进 8 GB 显存的 8B/9B 小模型，轻量任务走纯 GPU 极速档、重任务无缝热切到 Qwen4-35B-A3B，单端口本地 AI 基础设施就算真正成型了。
