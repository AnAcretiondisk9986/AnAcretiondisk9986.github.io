---
title: "从爆盘到丝滑：一台 Windows 11 主力本的全盘深度瘦身与 Tailscale 出口节点网络重构实录"
description: "记录在一台 i9-14900HX + RTX 5070 Laptop + 48 GB DDR5 双系统主力本上，连续完成系统全盘体检、空间翻倍（C 盘可用 65.8 GB → 136.7 GB、D 盘 +73.1 GB）、Agent 生态清退、BUG 根治，以及 Tailscale 出口节点 × Clash Verge/Mihomo TUN × 双网自动容灾全链路重构的完整实测报告（敏感信息已脱敏）。"
pubDate: "2026-12-20"
dayIndex: 1
categories:
  - 技术
  - AI 与工作流
tags:
  - Windows
  - 性能优化
  - Tailscale
  - Mihomo
  - Clash Verge
  - 网络优化
  - 系统调优
draft: false
access: public
---

> 注：本文基于 2026 年 12 月 19–20 日连续两轮系统级与网络级优化会话整理，所有内网地址、公网 IP、硬件 MAC、代理订阅标识、设备标识及个人私密文件路径均已做脱敏处理，仅保留可复现的技术思路、踩坑根因与实测基准数据。

这台主力笔记本（`i9-14900HX` 24C/32T + `RTX 5070 Laptop 8 GB` + `48 GB DDR5` + 双 1 TB NVMe + 外置 2 TB USB 机械盘，Windows 11 / Ubuntu 双系统）经过大半年的重度折腾——同时跑着本地模型、多套 AI Agent、科研脚本、多屏开发和校园网代理——终于开始显露“亚健康”：`C:` 盘红到 **83.5%**、待机吃掉 **21 GB 内存 / 3.1 GB 显存**、启动项与服务叠罗汉、副屏莫名掉帧、跨设备代理不通、插着网线断网还连不上手机热点。

索性花了一个周末，先后跑完**整机全方位深度体检优化**与**Tailscale 出口节点 × Mihomo 全链路网络重构**。最终成果一览：

| 核心指标 | 优化前 | 优化后 | 净变化 |
| :--- | :---: | :---: | :---: |
| **`C:` 系统盘可用空间** | `65.80 GB` (83.5% 已用) | **`136.70 GB` (65.7% 已用)** | **`+70.90 GB`（可用翻倍）** |
| **`D:` 数据盘可用空间** | `341.30 GB` (38.1% 已用) | **`414.43 GB` (24.9% 已用)** | **`+73.13 GB`** |
| **待机内存 / RTX 5070 显存** | `21.04 GB` / `3,132 MiB` | **`15.84 GB` / `2,136 MiB`**（重启后基线） | **-5.2 GB / -1.0 GB** |
| **副屏刷新率** | `2560×1440 @ 100 Hz` | **`120 Hz`**（持久生效） | **`+20 Hz`** |
| **校园网内网 DNS 解析** | `189–362 ms` | **`0–6 ms`** | **快 30–60×** |
| **TUN 单线程 10 MB 下载** | `5.69 MB/s` (`45.5 Mbps`) | **`10.41 MB/s` (`83.3 Mbps`)** | **`+83%`** |
| **TUN 首字节时间（TTFB）** | `0.549 s` | **`0.187 s`** | **快 2.9×** |
| **Google 204 延迟（3 次均值）** | `0.305 s` | **`0.176 s`**（有线全双工） | **`-42%`，抖动降 4×** |
| **国内直连 20 MB 下载** | `6.15 MB/s` (Wi-Fi) | **`8.09 MB/s`** (有线全双工) | **`+32%`** |
| **`winget` 待升级包** | `72` 个 | **`50` 个**（核心栈全升） | **-22 个** |

下面按 **「整机体检与瘦身」**、**「隐藏 Bug 与生态重构」** 和 **「Tailscale 出口节点与双网容灾」** 三个部分记录完整实录与踩坑复盘。

---

## 第一部分：整机全方位体检与无损瘦身

### 1. 体检原则：先只读、再分级、删前必确认

整个优化过程坚持了三条工程底线：
- **先全盘只读扫描再动手**：列出硬件、显存、磁盘拓扑、服务、计划任务、环境变量、事件日志、过期软件包和所有大目录，不凭直觉乱删；
- **改动必备份**：注册表、User/Machine `PATH`、`HKCU\Run`、WezTerm 配置及 Clash Verge 脚本修改前全部留存快照；
- **严格区分「无损迁移」与「确认删除」**：大块活跃数据一律走 **NTFS Junction 软链接 + 多线程 `robocopy` + 文件数/字节数 100% 校验**，彻底避免影响软件运行与快捷方式。

### 2. 存储空间重构：+70.9 GB（C 盘）与 +73.1 GB（D 盘）

先厘清物理磁盘拓扑，避免误动双系统分区：
- **Disk 0（1 TB NVMe，GPT）**：`C:`（398.8 GB）+ `D:`（551.6 GB）
- **Disk 1（1 TB NVMe，MBR）**：`E:`（653.9 GB 双系统共享 NTFS）+ **Ubuntu 根分区（298.95 GB）+ EFI 引导分区（1.05 GB）**（严禁触碰）
- **Disk 2（2 TB USB 机械盘）**：`F:`（1863.0 GB，优化前仅用了 3.2%）

落地手段与收益：
- **垃圾与缓存清理**：清空 VS 安装器残留临时目录、回收站、崩溃转储、剪辑缓存、浏览器/编辑器缓存、以及 `cargo` / `go` / `uv` / `pip` 等开发缓存。
- **关闭休眠与快速启动（`powercfg /h off`）**：直接释放 `C:\hiberfil.sys` **`9.55 GB`**，同时彻底消除双系统切换到 Ubuntu 时因 Windows 快速启动导致的 NTFS 脏位锁死问题。
- **清理冗余组件与大型镜像**：提权运行 `DISM /Online /Cleanup-Image /StartComponentCleanup` 瘦身 `24.6 GB` 的 `WinSxS`；清理不再使用的本地 VM 镜像包（`10.00 GB`）及过期大体积项目。
- **三条无损 NTFS 软链接（逐字节校验通过）**：
  - 聊天软件大数据目录 → `E:` 共享盘（为 `C:` 腾出 **`16.37 GB`**）；
  - 音乐客户端安装目录 → `D:` 根目录（保持原有卸载项与快捷方式兼容）；
  - 某 `55.84 GB` 低频重型 AI Studio 目录 → `F:` 2 TB 机械盘（`39,015` 文件 / `59,960,477,850` 字节一致校验，为 `D:` 腾出 **`55.84 GB`**）。
- **清理冗余文件与多副本**：归档课程资料并剔除网盘里字节级 100% 重复的教材副本（`2.08 GB`）、合并三个盘里重复的 `llama.cpp`（保留高速 NVMe 上带完整脚本的主力份）、清除过期的系统优化归档与空壳目录。

### 3. 启动项、后台服务与稳定性治理

体检发现典型的“工具叠罗汉”现象——约 **41 个启动项 + 29 个非微软自启服务 + 30 个第三方计划任务**：
- **卸载重叠工具**：移除不再使用的 `Radmin VPN`、`WireGuard`、`Snipaste`（保留现役截图/工具与 `CutScreen` 自启）；`FlClash` 禁用自启、保留安装备用。
- **按需启动（Manual / Disabled）**：无发行版却常驻运行的 `WSLService` 直接禁用；消除开机 `ID 7000` 报错的失效内核驱动 `AliPaladin` 设为禁用；消除 60 秒超时的 `Intel(R) Platform License Manager Service` 以及 `SQLWriter`、`MongoDB`、`MuMuRemoteService`、`PDF24`、外设/手机伴侣等非必需服务全部改为 `Manual` 按需启动。
- **清退多余计划任务与失效 Run 键**：备份并移除 `HKCU\Run` 里 10 条已禁用但残留的键，禁用多余后台更新与系统推荐弹窗任务。
- **卸载临期庞大的 `Visual Studio Community 2026`（`4.07 GB`）**：关键防呆——事前检查确认 `rustup` 默认工具链为 `stable-x86_64-pc-windows-msvc`，因此**精准保留仅 `0.10 GB` 的 `BuildTools 2026`**，确保 Rust / Python 原生依赖编译不断链。

---

## 第二部分：挖掘出的隐藏 Bug 与 AI Agent 大清退

### 1. 五个令人拍案叫绝的隐藏 Bug

1. **User `PATH` 缺少分号导致两条路径粘连失效**  
   `...\Microsoft VS Code\bin` 和 `...\go\bin` 之间漏了一个 `;` 被融成了一整条不存在的路径，另有重复项与 Machine `PATH` 的 4 条死链。拆开修复并清理后，User / Machine `PATH` 恢复零粘连、零重复。
2. **副屏白白少跑了 20 Hz**  
   通过 Win32 `EnumDisplaySettingsW` 逐屏探测，发现副屏 `2560×1440` 硬件支持 `120 Hz` 却只跑在 `100 Hz`；通过 `ChangeDisplaySettingsExW` 验证并持久化至 `120 Hz`（重启后依然稳定）。
3. **带 6 层显式 `Everyone:(DENY)` ACL 的顽固临时硬链接目录**  
   `%TEMP%` 里遗留了 6 个某工具沙盒执行目录，普通 `Remove-Item` 甚至管理员 `takeown` + `/grant Administrators:F` 都删不掉——用 `icacls` 一查才发现每个文件竟被叠了 **6 层显式拒绝 ACE**（在 NTFS 中 `DENY` 优先级永远高于 `ALLOW`）。用 `icacls /remove:d Everyone` 剥离后连根清除。
4. **`winget` 在 TUN 代理下卡死在 `0 MB`**  
   默认 Delivery Optimization 下载器在虚拟网卡环境下死锁。将 `winget` 的 `settings.json` 显式切换为 `"network": { "downloader": "wininet" }` 后，下载瞬间起飞。
5. **交互调优反踩坑：及时回滚与尊重肌肉记忆**
   - 原本关闭了鼠标加速（提高指针精确度），实测体感不习惯后立刻调用 `SystemParametersInfo(SPI_SETMOUSE)` 实时复原；
   - 在 WezTerm `20240203` 上开启 `front_end = "WebGpu"` 与 Windows Acrylic 亚克力透明叠加会产生**大块灰框渲染 Bug**，立刻通过备份逐字节还原原版 `.wezterm.lua`。

> **其他已验证生效的轻量响应调优**：`MenuShowDelay=50ms`、`GameDVR_Enabled=0`、`AutoGameModeEnabled=1`、`HwSchMode=2`（GPU 硬件加速计划）、`SystemResponsiveness=10`、开启 Win11 任务栏右键「结束任务」(`TaskbarEndTask=1`)、禁用开始菜单云端搜索建议。

### 2. 全盘 AI / Agent 大清退与生态补完

重度折腾 AI 一年下来，电脑里横跨 Desktop、Microsoft Store、`npm -g`、`~/.local/bin` 与近 30 个用户点目录，积攒了 **30+ 个 Agent / Harness / 编排器 / AI 客户端**。

- **精准清退**：卸载并连根清理 `WorkBuddy`（含 Store 扩展）、`WorkBuddy AI`、`T3 Code`、`AstrBot`、`Kimi`、`Ollama`（程序本体占 `3.2 GB` 且本地已无模型，一并移除开机自启）、旧版 DSH 暂存副本（`1.07 GB`）、若干失效注册表幽灵项与空壳目录，并将 `OpenCode` 升级至 **`2.6.4` 原生桌面版**（同时修复了因主程序改名为 `opencode-desktop.exe` 而失效的桌面快捷方式）。
- **防误判经验**：盘点点目录时**切勿只看顶层目录的 `LastWriteTime`**——Windows 仅在直接增删顶层子项时才刷新它。本次排查 `.pi` 时顶层显示 143 天未动，深入子目录一看其会话与配置其实几天前还在高频写入，差点误杀主力工具。
- **补齐效率与现代 CLI 短板**：在跳过已有任务栏硬件监控组件与不需要的密码管理器后，通过 `winget` 补齐了 `PowerToys`（`FancyZones` 带鱼屏分区）、`Twinkle Tray`（三屏 DDC/CI 统一亮度）、`restic`（附零明文密码的增量加密备份脚本至 2 TB 机械盘）、`Zotero`、`Anki`、`SumatraPDF`，以及 `starship` / `rg` / `fd` / `fzf` / `zoxide` / `bat` / `eza` / `jq` / `delta`（并给 PowerShell 7 `$PROFILE` 加上 `TERM=dumb` 与输出重定向保护，避免 Starship 污染非交互式脚本）。

---

## 第三部分：Tailscale 出口节点 × Clash Verge/Mihomo × 双网无缝容灾

第二轮集中攻坚网络栈：目标是把这台 Windows 主力本做成稳定的 **Tailscale 出口节点**，让外出的移动设备能走本机网络与代理，同时解决校园网“有线晚间断网时必须拔网线才能连手机热点”的老大难。

### 1. 基础底座与校园网智能 DNS

- **Tailscale 出口与驻留**：开启 `--advertise-exit-node` 与 `--unattended`（无人值守，锁屏/注销不断线），并新增覆盖全部网络配置文件（Domain/Private/Public）的双向 `UDP 41641` 与 `tailscaled.exe` 防火墙规则；移动端实测建立 **UDP P2P 直连延迟仅 `11 ms`**。
- **Winsock UDP 快速通道 & 网卡低延迟**：Windows 默认 `AFD` 快速路径阈值仅 `1024 B`，低于 WireGuard 封包（`~1320 B`），将其提升至 `65535 B`；对 `MediaTek Wi-Fi 7 MT7925` 关闭无线省电、锁定首选 `5 GHz`、降低漫游主动性，关闭无线/有线 `RSC` 与有线节能（`EEE`）；对 `tailscaled.exe` 禁用电源节流并固定 `AboveNormal` 优先级。
- **仅插电合盖保活**：AC 插电时合盖不休眠、无人参与睡眠永不超时；拔电使用电池时仍保留合盖睡眠保障外出安全。
- **校园网智能 DNS**：实测 DHCP 默认首选 DNS 延迟高达 `189–362 ms`，切换至同网段低延迟校园 DNS 并将负缓存 TTL 降为 `5 s`，通过系统计划任务按当前连接的网络环境自动切换（离开校园网自动恢复 DHCP）——内网域名解析从 **`362 ms` 骤降至 `0–6 ms`**。

### 2. 一次惊心动魄的断网复盘：Windows 上 TUN × IP Forwarding 死循环

在给 Tailscale 出口节点叠加 **Mihomo TUN 透明代理**后，一度出现**所有流量（包括直连、DoH 乃至 AI 工具自身）瞬间全断**的严重事故。通过抓包调试日志，15 秒内录到了 **135,215 行**刷屏报错：

```text
[TCP] dial DIRECT (match GeoSite/cn) <local-ip>:<port>(verge-mihomo.exe) --> doh.pub:443 error: reject loopback connection
[TCP] dial DIRECT (match GeoSite/cn) <local-ip>:<port>(verge-mihomo.exe) --> dns.alidns.com:443 error: reject loopback connection
```

**根因链条**：
1. 第一阶段为 Tailscale 出口节点顺手开启了 Windows 内核级 IP 转发（`IPEnableRouter=1` 以及物理/虚拟网卡的 `Forwarding=Enabled`）；
2. 在 Windows 上同时启用 Mihomo TUN 时，内核转发会把 `verge-mihomo.exe` 自己发出的出站包与 DoH 查询**重新回灌进 Mihomo 虚拟网卡**，触发 `reject loopback connection` 死循环风暴；
3. **关键认知**：**Windows 版 Tailscale 出口节点走的是用户态 `netstack`，根本不需要开启系统级 `IPEnableRouter` / `Forwarding`。**

将 `IPEnableRouter` 恢复 `0`、所有网卡 `Forwarding` 恢复 `Disabled`，并从代理覆写规则里移除对 `tailscaled.exe` 的强制 `DIRECT`、排除 `100.64.0.0/10` 路由后，**零回环、零报错**：
- TUN 透明直连国内站点：`HTTP 200`（`0.14 s`）、校内站点：`HTTP 302`（`0.023 s`）；
- TUN 透明代理海外站点：`HTTP 204`（`0.17 s`）；
- Tailnet 内网代理端口与校园网物理接口严格隔离，物理接口请求立即拒绝（`0.014 s`）。

### 3. 四项软件层提速：吞吐 +83%，TTFB 快 2.9×

| 调优项 | 优化前问题 | 优化动作 | 效果 |
| :--- | :--- | :--- | :--- |
| **Hysteria2 拥塞控制** | 订阅写死 `up/down: 3000 Mbps` Brutal 目标速率，在 400 Mbps 半双工 Wi-Fi 上激进发包引发丢包抖动 | 移除硬编码限速，回落为**自适应 BBR** | 平滑贴合真实带宽，显著降抖动 |
| **TUN 协议栈** | `Tailscale 用户态 netstack → Mihomo gvisor` 双重用户态 TCP 拷贝 | 从 `gvisor` 切为 **`mixed`**（内核 TCP + gVisor UDP） | 降低建连延迟与 CPU 开销，同时兼容 HY2/QUIC |
| **并发与保活** | 默认单路建连、易受校园 NAT 超时断流影响 | 开启 `tcp-concurrent: true`、`keep-alive-interval: 15` / `idle: 600` | 多 IP 并发竞速，防移动设备断流 |
| **规则引擎与测速** | 默认低内存匹配模式 `memconservative` | 切换 `geodata-loader: standard`（充分利用 48 GB 内存）+ 预热低延迟节点 | 匹配更快、节点切换更稳 |

**同节点、同测试源实测（含后续接入百兆全双工网口对比）**：

| 测试项 | 最初（Wi-Fi + `gvisor` + HY2 3 Gbps） | Wi-Fi（优化后 `mixed` + BBR） | 有线以太网（`100 Mbps` 全双工 + 优化后） |
| :--- | :---: | :---: | :---: |
| **TUN 单线程 10 MB 下载** | `5.69 MB/s` (`45.5 Mbps`) | **`10.41 MB/s` (`83.3 Mbps`)** | — |
| **TUN 首字节时间（TTFB）** | `0.549 s` | **`0.187 s`** | — |
| **国内直连 20 MB 下载** | — | `6.15 MB/s` (`49.2 Mbps`) | **`8.09 MB/s` (`64.7 Mbps`，+32%)** |
| **Google 204 延迟（3 次均值）** | `0.305 s` | `0.226 s`（波动 `90 ms`） | **`0.176 s`（波动仅 `23 ms`）** |
| **Tailnet 代理 25 MB 下载** | `8.01 MB/s` | `8.92 MB/s` (`TTFB 0.352 s`) | **`9.55 MB/s` (`TTFB 0.187 s`)** |
| **Tailscale 中继参考延迟** | — | `67.2 / 87.5 ms` | **`51.7 / 79.7 ms`** |

### 4. 校园网「晚上断网不用拔网线」全自动容灾守护

宿舍网线在工作日夜间断外网时，物理链路仍显示 `Up`，且默认 `以太网` 跃点数远低于 `WLAN`——再加上 Windows `WcmSvc` 默认在插网线时压制 Wi-Fi，导致必须物理拔线才能切手机热点。

解决思路分为三层：
1. **允许有线与 Wi-Fi 并存**：组策略 `WcmSvc\GroupPolicy` 设置 `fMinimizeConnections = 0`、`fSoftDisconnectConnections = 0`。
2. **后台守护任务（每 15 秒探测）**：通过 Win32 `IP_UNICAST_IF` 将探测 socket **强行绑定到物理有线网卡**，完全绕过 Mihomo TUN 虚接口。
3. **防认证劫持与 Fake-IP 误判（踩坑升级）**：
   - 初版仅做 TCP `443` 握手，结果插上网线未登录认证时被校园网 BRAS 返回的假 `SYN-ACK` 骗过；
   - 升级为直连免 DNS 的公共 Anycast JSON 解析接口（`223.5.5.5/resolve`）并严格校验 `Content-Type: application/json` 与 `"Answer"` 字段——未认证/Portal 劫持时数秒内秒识为 `CAPTIVE_PORTAL`，自动把 `以太网` 跃点数拉高至 **`500`**（无感落到 Wi-Fi/手机热点）；外网连续恢复 3 次后自动拉回 **`10`**（切回有线全双工）。
   - 同时关闭校园网 Wi-Fi 的「自动连接」（仅保留手机热点自动连接），彻底避免同账号有线/无线同时在线触发认证互踢。

> 额外小收获：用 `curl` 对国内外源做了分流实测——`download.pdf24.org` 走代理仅 `161 KB/s`，`github.com` 经显式系统代理（`693 KB/s`）比裸 TUN（`201 KB/s`）快了 **3.4 倍**，而国内 CDN 建连仅 **`16 ms`**。结论很清晰：**软件更新一定要「规则分流」，海外走节点、国内走直连**。

---

## 四、给后来者 / 自己的几点复盘

1. **大体积优化先盘清物理磁盘和硬链接/软链接**：别靠肉眼加减文件夹大小，更别盲删活跃工具的子目录或碰坏 `BuildTools` 依赖链。
2. **Windows 上的 Tailscale 出口节点 ≠ Linux 路由器**：千万别习惯性打开 `IPEnableRouter` / `Forwarding`，和 Mihomo TUN 叠加必触发回环风暴。
3. **网络检测必须绕过虚拟网卡并做内容校验**：在 TUN + 校园网 Portal 共存环境下，ping、DNS 甚至单纯 TCP 握手都会骗人。
4. **任何优化都不能牺牲手感**：鼠标加速和 WezTerm 渲染配置就是最直观的例子——保留回滚快照，体感不对第一时间还原。
5. **下一步**：Windows 端已收拾利落（并关闭快速启动为双系统铺路），接下来就轮到隔壁 300 GB 的 Ubuntu 极客 AI 开发站上场了。
