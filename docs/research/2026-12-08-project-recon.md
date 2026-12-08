# Exekielx 前期调研报告

> 调研日期：2026-12-08
> 目标：基于 pi（PiCodingAgent）内核 + ZCode 前端界面 + dsh Claudestyle 风格，开发自有编程 agent。
> 方法：6 路并行深读（基于本地浅克隆逐文件分析）+ 1 路对抗核查，全部论断有文件依据；核查后修正的计数已更新到本文。

---

## 0. 一句话结论

**「ZCode 前端 + pi 内核」是协议级深耦合难题、组件级松耦合机会**：ZCode 的 React 组件层只消费 `ConversationTransport` 接口 + V4 协议 schema，理论上可保留；但该接口背后是 39 条命令、strict zod schema、CAS/ACK 幂等对账、快照/增量投影语义，pi 只提供单会话命令/事件流（33 个 RPC 命令 + JSONL 事件），缺少 V4 的全部聚合语义。**直接对接工作量级为「大」**。务实路线是：**以 pi-web（MIT，进程内 SDK + SSE）为骨架，借 ZCode 的交互范式与 Claudestyle 的视觉 token 自建前端**，而不是硬接 ZCode 前端。

---

## 1. 四个关键项目身份

| 项目 | 仓库 | 许可证 | 规模 | 角色 |
|---|---|---|---|---|
| **pi**（PiCodingAgent） | [earendil-works/pi](https://github.com/earendil-works/pi)（前身 badlogic/pi-mono），npm `@earendil-works/pi-coding-agent` v1.8.0 | MIT | 12 包 monorepo | agent 内核 |
| **ZCode** | [zai-org/ZCode](https://github.com/zai-org/ZCode) v4.2.0 | Apache-2.0 | 全仓 ~215 万行 ts/tsx | UI 范式参考 |
| **Claudestyle** | [BanCN-Re/Claudestyle-for-DeepSeekHarness](https://github.com/BanCN-Re/Claudestyle-for-DeepSeekHarness) | MIT | 3 个 dsh 插件 | 视觉风格来源 |
| **pi-web**（意外收获） | [agegr/pi-web](https://github.com/agegr/pi-web) v0.21.0 | MIT | ~12.4 万行 TS（不含测试） | **首选改造骨架** |
| **PI-Desktop**（意外收获） | [vastsa/PI-Desktop](https://github.com/vastsa/PI-Desktop) v0.25.0-beta.2 | **LGPL-3.0** | Rust 13.9 万行 + TS ~27.7 万行 | 架构参考（权限网关/插件市场） |

许可证核查（已亲读 LICENSE 文件确认）：pi = MIT（Earendil Inc.）、ZCode = Apache-2.0 + NOTICE.md、pi-web = MIT（agegr）、pi-desktop = **LGPL-3.0**（改造为自有产品义务重，只作参考不搬代码）、Claudestyle = MIT（但 Anthropic 字体版权不入库，不可再分发）。

---

## 2. pi 内核（二次开发的主战场）

### 2.1 架构与依赖链

monorepo 12 包（全部 1.8.0），依赖链：

```
schema / telemetry（零依赖）
  → ai（封装 anthropic/openai/google/bedrock 官方 SDK，统一 LLM API）
    → agent（Agent 类 + agent-loop）
      → coding-agent（CLI + SDK + 扩展宿主，tui/rpc/print/json 四模式共用同一 AgentSession）
  → tui / mcp / codemode（CLI 的三个内置扩展，SDK 会话默认不加载）
  → chord（跨进程对象运行时）→ durable（实验性持久 harness）→ apps/p4、p2
```

二次开发核心：**coding-agent 的 `createAgentSession` SDK + agent-core + ai**；做自定义 UI 不需要 tui。

### 2.2 SDK（前端集成的正道）

入口 `createAgentSession(options)`（packages/coding-agent/src/core/sdk.ts:201），每个边界可注入替换：cwd、modelRuntime、model、thinkingLevel、tools/noTools/excludeTools、customTools、resourceLoader、sessionManager（`SessionManager.inMemory()` 可禁用落盘）、settingsManager。

关键事件语义（前端必须遵守，否则必踩坑）：

- `session.subscribe(listener)` 订阅 message_start/update/end（内含 text_delta）、tool_execution_*、queue、compaction、retry、run 事件；
- **`agent_end` ≠ 空闲**：自动重试/compaction/排队消息还会继续，宿主必须等 **`agent_settled`**；
- **prompt() 运行中必须显式指定 `steer` 或 `followUp`**，否则直接 throw（agent-session.ts:2311）；
- `prompt` 的成功返回只表示接受/入队，不代表完成。

SDK 三大坑（docs/sdk.md:112-116）：

1. **SDK 会话不加载 codemode/tool_search/MCP 三个内置扩展**——要手动把 `createCodemodeExtension()` 等加进 `DefaultResourceLoader.extensionFactories`；
2. MCP 扩展在 session_start 才连服务器；
3. 必须调用 `session.bindExtensions()`，漏掉 MCP 工具不可用。

### 2.3 工具与系统提示词

- 内置 8 工具：read、bash、powershell、edit、write、grep、find、ls（src/core/tools/index.ts:95）；**默认只启用 read/bash/edit/write**（settings-manager.ts:87）。
- 工具注册统一走 `pi.registerTool()`（TypeBox schema + exposure 机制：direct/model-only/codemode/deferred/hidden）；扩展可用同名工具覆盖内置工具。
- 系统提示词分节组装（system-prompt.ts:128）：preamble + tools + rules + docs + addendum + project_context（AGENTS.md 等）+ skills + cwd + 扩展自定义 sections；**变更以增量 patch（system message）追加到下一请求**而非重发全量；可被 `~/.pi/agent/SYSTEM.md`、`.pi/SYSTEM.md` 或 `before_agent_start` 处理器整体替换。

### 2.4 扩展/技能/分发（社区插件生态的基础）

- 扩展 = TS 模块经 jiti 免编译加载，自动发现 `~/.pi/agent/extensions/`（全局）与 `.pi/extensions/`（项目级）；ExtensionAPI 有 registerTool/registerCommand/registerProvider/registerMcpServer/自定义渲染器等 11 个注册器 + 30+ 生命周期事件（tool_call 可 block/mutate、before_agent_start 可改提示词、turn_end 可续跑）。
- skills 实现 Agent Skills 规范（agentskills.io），懒加载；prompt 模板 = Markdown 变 `/` 命令；themes = JSON。
- 分发用 **Pi packages**：`pi install npm:@foo/bar / git:github.com/user/repo / ./local`；宿主向扩展提供 5 个包（pi-ai/pi-agent-core/pi-coding-agent/pi-tui/typebox），扩展必须声明为 `peerDependencies: "*"`——放 dependencies 会破坏模块映射。
- **fork 换牌是官方支持路径**（docs/cli-integration.md:84-95）：package.json 配 `piConfig: { name, configDir }` + 改顶层 bin 字段，即可改 CLI 名、配置目录（`~/.exekielx`）与环境变量名——Exekielx 应从这里开始。

### 2.5 会话存储与「刻意不做」

- 会话 = JSONL 树文件：`~/.pi/agent/sessions/--<路径>--/<timestamp>_<session-id>.jsonl`，v3 格式 12 种条目类型（message/model_change/usage/compaction/context_edit/branch_summary/custom…），条目以 id/parentId 构成树支持分支。
- **内核刻意不做**：subagent、plan mode、权限系统（README.md:19,90）。生态补位：官方 `examples/extensions/` 有 plan-mode/、subagent/（独立 pi 子进程）、permission-gate、protected-paths 示例；容器化方案见 containerization.md（Gondolin 扩展/Docker/OpenShell）。
- **权限模型是做产品绕不开的**：扩展与宿主同权限运行、agent 默认继承启动用户权限；Web 前端等于把 agent 暴露给浏览器输入，**认证/沙箱/权限门必须自建**（tool_call block 或容器化）。

---

## 3. ZCode 前端：能借什么、不能借什么

### 3.1 技术栈与规模

React 19 + Vite 8 + Tailwind CSS 4 + Zustand 5，pnpm monorepo。packages/ui（共享渲染层）约 **52.9 万行 / 2226 文件**——不是组件库，是整个渲染层应用（含会话/Git/设置/插件商店界面）；packages/web 仅 71 文件薄壳；桌面壳 Electron（packages/desktop ~44 万行）；agent 后端 apps/zcode-cli ~38 万行（自带完整 runtime，与 pi 定位重叠）。

### 3.2 协议级深耦合（不能直接接 pi 的原因）

- 协议事实源：`packages/shared/src/zcode-protocol-v4/`（65 个 .ts、12584 行，zod **strict** schema——未声明字段直接拒收）+ `channels.ts`（1527 行）。
- V4 语义面：**39 条命令**（createSession/sendText/retryTurn/editUserQuery/forkAssistant/队列 7 条/goal 暂停恢复/交互裁决/applyFileRewind 等）、CommandEnvelope（commandId 幂等 + CAS baseRevision）、ACK 六态（accepted|rejected|stale|duplicate|noop|failed）、ConversationSnapshot（快照+delta 投影，9 种会话行）、DELIVERY_PROFILES（continuous 30ms / replayable 150ms）。
- 已有事故教训写在代码注释里（rows.ts:477）：一张工具卡多两个键，整个会话永久打不开（sess_4142de31）。
- CLI 侧协议实现（zcode-protocol + zcode-protocol-v4）约 **2.2 万行** reducer/gateway/publisher——这正是它的核心资产。
- Host 服务面：IZCodeAgentService 接口 **132 个方法**（对抗核查实测修正，原报告 189 为高估）、实现 8127 行。

### 3.3 现成的接缝（理论入口）

`packages/ui/src/v4/transport.ts` 定义 **ConversationTransport 接口**（22 个必需+可选方法），注释明示「desktop 走 preload/MessagePort，web 走 ws relay——数据层对两者零感知」。**理论上**在 pi 侧实现同一 Transport 面 + 产出符合 V4 schema 的 snapshot/delta 即可点亮 UI。

**但**：ConversationTransport 抽象的是传输不是 agent 语义。pi 缺少 V4 的：多会话 topic 订阅（pi 单连接单会话）、命令幂等/CAS 对账、sessions-index 聚合 topic、附件分块事务、fileChanges/fileRewind、usage 聚合 topic、队列编辑锁、插件市场协议。适配层必须自建水位（seq）、日志纪元（logEpoch）、恢复窗、幂等表——出错面在数据一致性而非接口形状。**结论：换 pi ≈ 在 pi 上重写 V4 投影宿主 + 重做 132 方法服务面，前端组件层可保留但数据层近乎重写，工作量级「大」。**

### 3.4 ZCode 值得借的（交互范式，不是代码）

- **会话工作台**：项目分组、pin/archive/搜索、运行状态、上下文用量、费用统计。
- **传输接缝设计**：ConversationTransport「数据层对传输零感知」的架构思想——Exekielx 自建前端时应复刻这个分层（UI 组件 → Transport 接口 → agent 适配层），第一天就把 agent 语义隔离在接口后面。
- **快照/增量投影模型**：snapshot + delta + 断档重订阅收敛，比纯事件流健壮（刷新/断线可恢复）。
- **UI Plugin（MCP Apps）/ Gen UI** 两套交互页面机制的思路（agent 按需生成 HTML 面板）。
- 注意：ZCode 插件**不能换肤**（插件禁止提供 HTML/SVG/CSS，样式由 shell 拥有），换肤 = 改 styles.css token——这与 Claudestyle 的做法相反，Exekielx 应学 ZCode 把 token 收归自有。

### 3.5 Z.ai 强耦合硬编码（剥离清单）

`packages/shared/src/zcodeEndpoint.ts` 集中了全部硬编码：`https://zcode.z.ai`、`https://bigmodel.cn`、OAuth client_id `client_P8X5CMWmlaRO9gyO-KSqtg`、远程控制 relay `wss://zcode.z.ai/api/v1/remote/ws2`。packages/ui 内 119 个文件涉及 Coding Plan（套餐/额度/Stripe）。若搬 UI 代码，这些必须连根剥掉。

### 3.6 Apache-2.0 义务

衍生品须保留许可证与版权声明、标注修改；发行物必须附 THIRD-PARTY-NOTICES.md（由 scripts/licenses.mjs 从锁文件生成、带哈希新鲜度校验——fork 重建后要重新生成）；另有 11 个第三方 patch 的版权声明需保留。

---

## 4. Claudestyle：可直接迁移的设计规格

### 4.1 「Claude 风格」设计 token（全部实测提取，可直接搬）

**色板**（三段式）：

| 用途 | 浅色 | 深色 |
|---|---|---|
| 页面底 | `#fcfcfb` | `#262624` |
| 侧栏 | `#fbfbf9` | `#1f1e1d` |
| 卡片 | `#f0efec`（选中/气泡） | `#30302e` |
| 正文 | `#141413` | `#faf9f5` |
| 强调（陶土橙） | `#d97757`（500 `#c6613f`、600 `#ae5332`、50 `#fbf1ec`） | 同 |
| 链接 | `#1b65b1` | `#6fa8e6` |
| 行内代码字色 | `#8a2424` | `#ff8a8a` |

**字体**：界面 Anthropic Sans（中文回退 PingFang SC/系统字体）、代码 Anthropic Mono、衬线独立 token。**版权注意：字体文件不可再分发**（fonts/README.md 明确），Exekielx 应换开源替代（如 Inter + JetBrains Mono，观感接近且无版权风险）。

**排版**：正文 14px、聊天 line-height 1.7；标题统一 600 字重（h1 1.3em / h2 1.18em / h3 1.07em）；段距 10px、列表项 4px；行内代码去胶囊化（inline、.86em、4px 圆角）；代码块 12.5px / 1.6 / 10px 圆角；用户消息宽 `min(700px, calc(100vw - 120px))`。

**圆角/阴影**：菜单与输入卡 14px、菜单项/按钮 8px、卡片 12-14px、设置窗 16px；阴影统一「0 0 0 .5px 描边 + 大半径低透明度投影」双层式（如 `0 0 0 .5px #1f1e1d26, 0 4px 16px #1f1e1d14`）；边框全 .5px 半透明黑。

**动效**：缓动 `cubic-bezier(.2,.8,.2,1)` / `cubic-bezier(.16,1,.3,1)`，时长 fast .14s / mid .22s / slow .32s；8 个 keyframes（pop-in/rise-in/slide/modal-in/toast-in/fade-in/pulse）；按下 scale .97；发送按钮 hover 抬 1px + 橙投影；`prefers-reduced-motion` 全关。

### 4.2 工程手法（比 token 更值钱）

- 按 **slot 名 / role / 类名后缀**（`[class*=_navList]`）定位而非哈希类名——降低宿主升级脆弱性；
- 低 priority **遮蔽**而非删除原生条目；选择器故意比宿主高一级保变量覆盖；
- MutationObserver 回调内只做一次查询 + 统一清理；
- 白名单查询参数的静态资源端点；localStorage 读写全部 try/catch；@supports 渐进增强。

### 4.3 不可迁移部分

全部哈希类选择器（RlGAzG_、WW4l1q_ 等绑死 DSH 当前版本）、DSH 变量名（--dsw-alias-*）、slot/ctx API、window.dshPlatform 桥——这些是 DSH 特定语义，Exekielx 自建前端时**应把 token 定义权收归自己**（学 ZCode 的 styles.css 单一事实源模式），从第一天用自有稳定钩子（data-* 属性/自有前缀类）。

---

## 5. 两个先例：「自定义前端 + pi 内核」已被做过

### 5.1 pi-web（首选改造骨架）

- **集成方式**：进程内 SDK——直接依赖 8 个 `@earendil-works/*` 官方包（精确 pin 1.8.0），服务端 Next.js 进程内 `createAgentSessionServices()` 创建 AgentSession，事件经 `session.subscribe()` 转 **SSE** 推给浏览器（lib/rpc-manager.ts:858,994、app/api/agent/[id]/events/route.ts）。
- **与 pi CLI 完全共用数据**：读同一份 `~/.pi/agent` 会话/配置，模型/凭据双向可见。
- **功能已对齐 ZCode 四特性**：会话工作台（pin/archive/搜索/项目分组）、git diff 预览（只读）、worktree 切换+创建、终端（node-pty + xterm）、四语言 i18n（en/zh-CN/zh-TW/ko）。
- **定位是「轻量 web 壳，非 IDE」**（CONTRIBUTING.md 明确 out-of-scope）——改造时打破清单即可扩展，无架构阻力。
- 注意：Next.js 版本 16.4.6（仓库自警告「This is NOT the Next.js you know」）；单进程单用户定位，公网部署需重做认证隔离。

### 5.2 PI-Desktop（架构参考，不搬代码——LGPL-3.0）

- 四层架构：React 渲染层 → Electron Main 薄编排 → **Rust host-core sidecar**（stdio NDJSON JSON-RPC：工具沙箱 + **权限网关** + SQLite 持久化 + 审计）→ Node pi agent sidecar。
- 与 pi 集成两条线：主线只用 pi-agent-core 的 Agent 类自建运行时（工具执行回调 Rust）；辅线用 createAgentSession 完整加载 pi CLI 会话（只读桥接）。
- 插件系统（.piplug）极庞大：command/panel/widget/agent tool/OAuth provider/theme/MCP/message bus 等。
- **缺交互终端是产品决策**（D251），非技术缺失。
- 借鉴点：**Rust 权限网关的设计**（pi 无内置权限系统，做产品必须有）；教训：它用 pnpm patch 直接改 pi 三个官方包的 dist 产物，pi 升级即失效——Exekielx 应避免 patch pi 内核。

---

## 6. pi 前端集成四条路径对比

| 路径 | 形态 | 适用 | 现成参照 |
|---|---|---|---|
| **进程内 SDK** | Node 服务端 createAgentSession + HTTP/SSE | **Web 前端（本项目的选择）** | pi-web |
| RPC 子进程 | `pi --mode rpc` stdio JSONL，33 命令 | 跨语言/进程隔离/IDE | 官方 rpc-client.ts |
| JSON/print 模式 | 一次性自动化 | CI/脚本 | — |
| chord + durable | 官方 p4 多进程服务器 | 多人多会话持久产品（实验性） | apps/p4（private，API 未稳） |

RPC 模式补充事实（已核查确认）：stdio 长驻、仅 LF 分帧（**Node readline 会在 U+2028/U+2029 误切**，必须按字节流处理）；prompt success ≠ 完成（等 agent_settled）；extension UI 子协议（select/confirm/input/editor 阻塞式对话框 + timeout 自动消解）；bash 输出到下一条 prompt 才进模型上下文；无 WebSocket 承载。

---

## 7. 推荐架构与实施路线

### 7.1 推荐架构（B 方案：pi-web 骨架 + 范式自建）

```
┌─ Exekielx 桌面壳（Electron，可后置）
│    └─ 渲染层：React 19 + Tailwind 4 + Zustand（学 ZCode 技术栈）
│         ├─ 设计 token：Claudestyle 规格（§4.1）→ 自有 styles.css 单一事实源
│         ├─ 组件：学 ZCode 交互范式（会话工作台/diff 预览/worktree/终端）
│         └─ Transport 接口（学 ZCode ConversationTransport 分层思想）
├─ 服务层：Node（Next.js 或 Hono）
│    ├─ AgentSession 管理（进程内 SDK，createAgentSession）
│    ├─ SSE/WS 推流（事件语义：agent_settled、steer/followUp）
│    ├─ 认证 + 文件访问安全边界（借 pi-web lib/path-security.ts）
│    └─ 权限门（tool_call block；后期参考 PI-Desktop Rust 网关）
└─ 内核：pi（fork 换牌 piConfig → exekielx，配置目录 ~/.exekielx）
     ├─ 扩展：subagent / plan-mode（官方示例起步）
     ├─ skills / prompt 模板 / 主题
     └─ MCP（记得 SDK 手动加载 + bindExtensions）
```

为什么不硬接 ZCode 前端：V4 协议 39 命令 + strict schema + CAS/ACK + 2.2 万行投影实现 + 132 方法服务面，适配成本远超自建；且 Z.ai 端点/套餐组件剥离不干净会带无关 UI 与对外请求。**ZCode 的正确用法是范式参考 + component/ui 原语与 DESIGN.md 借鉴，不是整体复用。**

### 7.2 分阶段路线

1. **M0 内核验证（1-2 周）**：fork pi → piConfig 换牌 Exekielx；跑通 createAgentSession + 自定义系统提示词 + 1 个自定义工具；验证 JSONL 会话/恢复。
2. **M1 最小 Web 前端（2-4 周）**：基于 pi-web 骨架或从零 Hono + React：会话列表/发送/流式渲染（text_delta）/工具调用卡片/审批交互（extension UI 映射）；Claudestyle token 落地自有 styles.css。
3. **M2 工作台特性（4-8 周）**：文件树与 diff 预览、worktree、终端（node-pty+xterm）、上下文用量显示；权限门与安全边界。
4. **M3 生态与桌面化（持续）**：subagent/plan-mode 扩展、Pi packages 分发自有技能包、Electron 壳、（可选）插件机制设计。

### 7.3 关键风险清单

| 风险 | 缓解 |
|---|---|
| pi 无内置权限系统，Web 暴露 agent 等于裸奔 | M1 就做认证 + 文件 allow-list + tool_call block；后期容器化 |
| pi SDK 事件语义坑（agent_settled/steer/MCP 手动加载） | 按 §2.2 清单写集成测试 |
| pi 升级破坏内部引用（PI-Desktop 用 patch 的教训） | 只用公开 SDK 面（createAgentSession/ExtensionAPI），精确 pin 版本，不 patch dist |
| ZCode/Claudestyle 代码搬运的法务边界 | ZCode 搬运部分保留 Apache-2.0 声明并标注修改；字体换开源替代；PI-Desktop 只看思想不搬代码（LGPL） |
| pi-web 是第三方项目、Next.js 16 API 与训练数据不同 | 借鉴其模式而非全盘依赖；读 node_modules/next/dist/docs |
| pi-durable/p2/p4 均实验性或将删除 | 持久化多端方案暂不依赖，M3 再评估 |
| pi 上游贡献门槛（新贡献者 PR 默认自动关闭） | 深度二开走 fork（官方支持 piConfig 换牌），不指望上游 |

---

## 附录 A：调研方法与可信度

- 6 路并行深读 agent（pi 内核 / pi 驱动模式 / ZCode 前端 / ZCode 耦合 / Claudestyle / 先例项目），全部基于本地浅克隆逐文件分析，事实均带文件路径。
- 1 路对抗核查 agent 实地抽查 60+ 论断：绝大多数 confirmed；两处计数被修正（IZCodeAgentService 189→132 方法、UI 引 shared 992→785 文件），已反映到本文；未发现方向性错误或编造。
- 遗留未验证项（核查员指出，做对应功能前应补查）：pi 扩展事件完整清单（以 docs/extensions.md 为准逐一点验）；RPC 模式下各命令 TUI 降级明细；pi-web e2e 实际覆盖；ZCode 197 个引协议 schema 的 UI 文件在裁剪时的受影响面；pi↔zcode 会话格式迁移（已确认不兼容）。
- 本地克隆位于 `/tmp/exekielx-research/`（pi、zcode、claudestyle、pi-web、pi-desktop 五目录），可随时查阅原始代码。

## 附录 B：最有价值的 12 个文件

| 文件 | 为什么 |
|---|---|
| pi `packages/coding-agent/docs/sdk.md` | SDK 嵌入方式、事件、三大坑的权威文档 |
| pi `packages/coding-agent/src/core/sdk.ts` | createAgentSession 实现，可注入边界全貌 |
| pi `packages/coding-agent/docs/extensions.md` | 3394 行扩展机制权威文档 |
| pi `packages/coding-agent/docs/cli-integration.md:84-95` | **piConfig fork 换牌**——Exekielx 的起点 |
| pi `packages/coding-agent/docs/rpc.md` + `rpc-commands.md` | RPC 协议与 33 命令 wire 参考 |
| pi `packages/coding-agent/docs/session-format.md` | JSONL 会话格式（v3） |
| ZCode `packages/ui/src/v4/transport.ts` | ConversationTransport 接缝——分层思想的范本 |
| ZCode `DESIGN.md` + `packages/ui/src/styles.css` | 设计 token 单一事实源的组织方式 |
| ZCode `packages/shared/src/zcode-protocol-v4/` | V4 协议全貌（评估对接成本用） |
| Claudestyle `plugins/dsh-claude-theme/client.js` | Claude 风格设计 token 完整清单 |
| Claudestyle `plugins/dsh-claude-ui/client.js` | 1283 行界面改造手法（遮蔽/追加/Observer 模式） |
| pi-web `lib/rpc-manager.ts` + `AGENTS.md` | 进程内 SDK 集成核心 + 全部 API 路由清单 |
