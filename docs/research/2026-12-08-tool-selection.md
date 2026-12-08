# Exekielx 自定义工具选型推荐

> 日期：2026-12-08
> 问题：给一个基于 pi（PiCodingAgent）的通用编程 agent，推荐封装哪些自定义工具？
> 方法：4 路并行盘点——pi 官方扩展示例（84 项）、zcode-cli 内置工具（约 60 项对照）、pi 自定义工具能力面、社区 pi 生态包（30 项，npm+GitHub 逐一核实存在性）。

---

## 0. 一句话结论

**编程 agent 的工具选型不需要"从零设计"——三层差集已经把答案框出来了**：pi 内置 8 个工具（刻意做减法）↔ zcode-cli 60 个（做产品加法）↔ 社区 16000+ 扩展（重灾区是 web/memory/todo/subagent）。**真正值得自研的工具 = 「纯 agent 能力 + 实现自包含 + zcode 有而 pi 没有 + 社区方案不绑定你自己的产品」的交集**。推荐自研 6 个（1 个第一梯队核心 + 5 个按产品形态取舍），其余全部复用官方示例与社区包。

---

## 1. 事实底座（盘点结论）

### 1.1 pi 内置边界（做减法的基准）

| 已内置 | 说明 |
|---|---|
| read | 文本 + **图片原生支持**（jpg/png/gif/webp/bmp，自动缩放），2000 行/50KB 截断 |
| bash | 仅 `command + timeout` 两个参数，**无后台运行**（run_in_background 不存在，全源码 grep 无命中） |
| powershell / edit / write / grep / find / ls | 对等 Claude Code 基础工具 |
| codemode / tool_search（内置扩展，默认未激活） | QuickJS 沙箱、BM25 延迟工具发现 |
| mcp（内置扩展） | 外部工具接入 |

**刻意不做**：subagent、plan mode、权限系统、web 搜索/抓取、todo、后台任务、定时任务。

### 1.2 zcode-cli 差集（pi 完全没有的约 40 个，归五类）

| 类别 | 工具 | 判断 |
|---|---|---|
| Web 能力 | WebFetch、WebSearch | **缺口真实存在**，值得解决 |
| 任务与规划 | TodoRead/Write、EnterPlanMode/ExitPlanMode、AskUserQuestion | **纯会话状态机，实现最薄、价值最高** |
| 多代理与后台 | Agent/Task、SendMessage、TaskOutput/TaskStop、Skill | agent-core 已支持多会话，缺工具化派发 |
| 自动化 | Cron 五件套、OffPeak 两件套 | Cron 可降级实现；OffPeak 依赖服务器算力调度，**不值得** |
| zcode 平台设施 | 插件市场、SessionControl 十二件套、动态工作流十件套、DeferredToolCall 等 | **离开 zcode 产品设施就是空壳，不值得** |

### 1.3 社区生态（避免重复造轮子的地图）

重灾区（自研前必查）：web 搜索/抓取 15+ 包、memory 20+、todo 10+、subagent 编排 8+、MCP 适配 5+、上下文压缩 8+、ask_user 5+、hashline 行编辑 4+。

已核实存在且成熟的核心候选：

| 社区包 | 星数 | 用途 |
|---|---|---|
| pi-web-access | 1.9k | Web 搜索+抓取+GitHub 克隆+PDF+YouTube，单工具多后端 |
| pi-mcp-adapter | 1.7k | 省 token 的 MCP 适配器（或官方零依赖库 @earendil-works/pi-mcp） |
| pi-lens | — | TypeScript LSP + Biome + ast-grep + 死代码/复杂度检测 |
| pi-terminal-mux | — | tmux/zellij/wezterm 统一 API——后台任务工具的地基 |
| pi-memory / pi-sleep-agent | — | qmd 语义检索记忆 + 记忆整理循环 |
| pi-subagents / edxeth/pi-subagents | 137 | 多代理编排（前后台/fresh/forked/orchestrator） |
| pi-deltabox | — | 沙箱会话 + diff/commit/abort 审查流 |
| pi-codemode（官方） | — | 嵌套工具调用不进 LLM 上下文 |

---

## 2. 推荐封装清单

### 2.1 第一梯队：核心自研（建议必做）

**① `web_search` + `web_fetch`（联网能力）**

- 理由：这是 pi 与 dsh/zcode/Claude Code 差距最直观的一块——编程 agent 没有联网能力，查文档、找 issue、看新版本 API 全部受限。缺口真实、用户感知最强。
- 实现要点：单工具多后端设计（学 pi-web-access）——provider 有原生 web_search 通道就转发（zcode 的做法），否则接 Brave/Tavily/Exa 等第三方 API；web_fetch 用 Readability 抽正文 + 15 分钟缓存 + 拒绝私有/本地地址（zcode 安全边界）；返回外部不可信数据的安全提示写进 description。
- 注意：先确认你的默认 provider——若选 Anthropic/OpenAI，有原生搜索通道，工作量骤减。
- 备选：直接装 pi-web-access（1.9k★）先用起来，不满足再自研替换。

### 2.2 第二梯队：按产品形态取舍

**② `todo`（任务清单）**

- 理由：多步任务跟踪的刚需，dsh 的 todo_write、zcode 的 TodoRead/Write、Claude Code 的 TodoWrite 全都有。pi 只有官方示例 todo.ts——**直接抄用即可，不算自研**。状态存 tool result details，分支回溯自动正确，这个模式要保留。
- 工作量：复用官方示例，半天。

**③ plan-mode（计划模式，/plan 命令 + enter/exit_plan_mode 工具）**

- 理由：zcode 的 EnterPlanMode/ExitPlanMode 证明产品级 agent 都需要「先规划后动手」的硬约束。官方示例 plan-mode/ 已有 Claude Code 式实现（禁写 + 只读命令白名单 + 计划步骤追踪），起步直接复用，再按需加计划文件持久化与 allowedPrompts 审批。
- 工作量：复用官方示例 + 增量开发。

**④ `subagent`（子代理派发）+ 后台任务管理**

- 理由：复杂多步任务的上下文隔离。官方示例 subagent/（独立 pi 进程、单任务/并行上限 8/链式 {previous}）是最完整起点；社区 edxeth/pi-subagents（137★）提供了前后台代理、父子消息的进阶参考。
- 关键决策：**bash 后台运行 pi 没有**——要么在 subagent 扩展里一并解决（后台任务管理面 TaskOutput/TaskStop），要么基于 pi-terminal-mux 做 `job_*` 工具族。建议先复用官方 subagent，后台任务等 Web 前端阶段（SSE 推流天然适合后台任务通知）再补。
- 工作量：复用官方示例；后台任务面 1-2 周。

**⑤ `ask_user`（结构化提问）**

- 理由：agent 打断用户问选择题，比自由文本返回结构化得多（zcode 的 AskUserQuestion 支持 multiSelect/preview 对比/推荐项置顶）。官方示例 question.ts/questionnaire.ts 已覆盖终端形态。
- 注意：Web 前端阶段需要把 extension_ui 子协议映射成 Web 对话框（select/confirm/input 阻塞 + timeout 兜底），设计 Transport 时要预留。
- 工作量：复用官方示例。

**⑥ 权限门（permission gate，不是工具，是 tool_call 钩子）**

- 理由：pi 无内置权限系统，做产品必须自建——`pi.on("tool_call")` 拦截 + 危险命令确认（官方示例 confirm-destructive.ts、protected-paths.ts、tool-override.ts 覆盖了大半场景）。如果走 Web 前端，这个从 M1 就要有。
- 工作量：复用官方示例拼装，1-2 天出可用版。

### 2.3 明确不建议自研的

| 工具 | 理由 |
|---|---|
| 记忆系统 | 社区 20+ 包（pi-memory/pi-sleep-agent 已成熟），自研无差异化价值 |
| MCP 适配 | 官方 @earendil-works/pi-mcp 零依赖库 + pi-mcp-adapter 已解决 |
| 代码智能（LSP/lint） | pi-lens 已是最完整实现，有需求直接装 |
| hashline 行编辑 | 多家方案尚在竞争（RimuruW/pi-hashline-edit 163★ 等），等收敛再选 |
| 上下文压缩 | 社区 8+ 包，pi 官方 compaction 基础设施已内置 |
| Cron/OffPeak/插件市场/SessionControl/动态工作流 | 依赖 zcode 服务器侧设施，离开产品就是空壳 |
| js REPL | pi codemode 更完善（QuickJS 沙箱 + grammar 约束采样） |
| 浏览器自动化 | pi-agent-browser-native/pi-chrome 已覆盖 |

---

## 3. 实施顺序建议（结合 M0-M3 路线）

```
M0（现在）
  ├─ 装原生 pi，验证扩展加载/热重载
  ├─ 抄官方示例：todo.ts、question.ts、confirm-destructive.ts、protected-paths.ts → 放 ~/.pi/agent/extensions/ 真用起来
  └─ 每个工具带 promptSnippet + promptGuidelines（注意 guidelines 平铺必须显式写工具名）
M1（Web 前端阶段）
  ├─ web_search/web_fetch：确认 provider 后定方案（原生通道 vs 第三方 API）
  ├─ permission gate 收紧：allow-list + 文件访问边界（借 pi-web path-security）
  └─ extension_ui 子协议 → Web 对话框映射设计
M2（工作台阶段）
  ├─ subagent + 后台任务管理面（job_* 工具族，SSE 推流配合）
  └─ plan-mode 计划文件持久化 + allowedPrompts
M3（生态阶段）
  └─ 打包成 Pi packages 分发（npm/git），pi install git:github.com/you/exekielx-tools
```

## 4. 编写自定义工具的关键约定（已核查）

- 注册三板斧：`pi.registerTool()` / `pi.registerCommand()` / `pi.on()`；放 `~/.pi/agent/extensions/`（全局）或 `.pi/extensions/`（项目），`/reload` 热生效。
- `execute(toolCallId, params, signal, onUpdate, ctx)`：signal 取消检查、onUpdate 流式部分结果（必须同时带 content 和 details）、`ctx.executeTool()` 嵌套调用（走与模型调用相同的钩子和权限检查，失败回 isError 结果、永不 reject）。
- exposure 五模式：direct（核心高频）/ model-only（编排其它工具或问用户）/ codemode（脚本可调、不占模型声明）/ deferred（交给 tool_search 按需发现）/ hidden（下线工具）。**工具多但不占上下文的答案是 deferred + tool_search**。
- 提示词字段：promptSnippet（进 <tools> 区一行）、promptGuidelines（进 <rules> 区，平铺无前缀，必须显式写工具名）、label（仅 UI）、annotations（readOnlyHint/destructiveHint/idempotentHint 等声明式元数据，值得抄 zcode）。
- 字符串枚举参数必须用 StringEnum（兼容 Google API）。
- 工具无法注销，只能以 hidden 覆盖重新注册。

## 附录：数据来源

- pi 官方扩展示例盘点：84 项（tools 60+/commands/hook），/tmp/exekielx-research/pi/packages/coding-agent/examples/extensions/
- zcode-cli 内置工具对照：48 静态条目 + SessionControl 展开约 60 项，apps/zcode-cli/packages/core/src/tool/handlers/index.ts
- pi 工具能力面：ToolDefinition 类型（src/core/extensions/types.ts:606）、extensions.md「Custom Tools」节
- 社区生态：30 项候选，其中 9 个核心包经 npm registry JSON 逐一核实版本与维护者；awesome-pi.site 自称 16046 扩展
