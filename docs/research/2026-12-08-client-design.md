# Exekielx 客户端（M1）方案决策

> 日期：2026-12-08
> 方法：3 个独立设计方案（fork pi-web / 从零 Vite+Hono / RPC 外挂）+ 2 个评审实地核实打分。
> 结论：**fork pi-web（MIT）裁剪改造**，两个评审总分 25/30、24/30 均为第一；嫁接落选方案 6 项最佳实践。

---

## 0. 一句话结论

pi-web 已经把「浏览器 UI + 进程内 SDK + SSE 流式 + **扩展 UI 桥接**」整条链路做完了——它把扩展绑定为 `ctx.mode="tui"`，`ctx.ui.custom` 经 `extension-ui-host` 无头渲染成 ANSI 面板推到浏览器（我们的 ask_user 零改动即可用），`ctx.ui.confirm`（权限门）直接变成浏览器弹窗，另有 ADR 0008 web card 协议可把 ask_user 升级为原生问询卡。**从零自建等于重写这套桥，是 18-25 人日 vs 6-8 人日的差别。**

## 1. 三方案评审结果

| 方案 | 评审1 | 评审2 | 关键判断 |
|---|---|---|---|
| **A. fork pi-web** ✅ | **25** (9/9/7) | **24** (9/8/7) | 集成模式已核实：`agent-session-wrapper.ts:289` 以 `EXTENSION_MODE="tui"` 绑定扩展，`extension-ui-host.ts`(839行) 已解决 UI 桥接；ADR 0008 web card 有完整示例 |
| C. RPC 外挂 | 22 (8/6/8) | 19 (7/6/6) | 协议可行（extension_ui 子协议核实存在），但每会话一个子进程、会话历史/文件树/模型管理要自建，M1 慢 |
| B. 从零 Vite+Hono | 21 (8/4/9) | 18 (7/3/8) | 技术上成立（pi-web 就是活证明），但 M1 工作量失衡——自建 ExtensionUiHost + headless TUI 等于重写 pi-web 核心 |

## 2. 采纳方案：fork pi-web 裁剪改造

### 2.1 技术栈（沿用 pi-web，不重写）

- **前端**：React 19 + Next.js 16.4.6（App Router，Turbopack dev）——不换框架
- **服务**：Next.js Route Handlers 内嵌进程内 SDK（`createAgentSession`），SSE 推流
- **状态**：沿用 pi-web 自有 hooks/context（与 SSE 流深度耦合，换 Zustand 成本大于收益）
- **样式**：Tailwind 4 + `app/globals.css` 设计 token 单一事实源，token 值替换为 Claudestyle 规格

### 2.2 改造三件事

1. **裁剪**（M1 不做）：push 通知、OAuth 登录、插件市场、终端（node-pty）、模型刷新（pi.dev）、i18n 收敛为 en+zh-CN
2. **换肤**：`globals.css` token 换成 Claudestyle 规格（陶土橙 #d97757、暖灰色板、双层阴影、动效曲线——见调研报告 §4.1）；保留 `status-color-contrast` 测试作 WCAG AA 护栏
3. **接本地网关**：`~/.pi/agent/models.json` 自定义 provider（`http://127.0.0.1:3425/v1`，DeepSeek V4.1 Flash）

### 2.3 M1 功能清单

1. 会话工作台（列表/分组/pin/搜索/新建——pi-web 现成）
2. 流式聊天（text_delta、工具卡片、Markdown/高亮）+ `agent_settled` 空闲判定 + steer/followUp
3. ask_user 网页化：先零改动走 ANSI 无头面板兜底，再按 ADR 0008 web card 升级为原生问询卡
4. 权限确认弹窗（`ctx.ui.confirm` → 浏览器允许/拒绝，含 job_start 审批）
5. todo 工具卡片渲染（details 状态清单）
6. Claudestyle 换肤
7. 本机安全边界：127.0.0.1 绑定 + web-auth 浏览器密码 + 路径安全

### 2.4 实施顺序（关键：先跑通再裁剪）

```
第 1 步  未裁剪先跑通：fork pi-web → npm install（@earendil-works/* 精确 pin 1.8.0）
        → 配 models.json → 验证新建会话与流式回复
        ⚠️ 若 1.8.0 包在本地网关下跑不通，整个方案前提崩塌，裁剪投入白费
第 2 步  执行裁剪清单（push/OAuth/插件市场/终端/模型刷新）
第 3 步  集成验证：九个扩展原样加载（ask_user ANSI 兜底 + 权限门弹窗）
第 4 步  Claudestyle 换肤（globals.css token + 对比度测试修复）
第 5 步  ask_user web card（ADR 0008，web/ask-user.ts 自包含单文件）
第 6 步  集成测试（坑清单见下）
第 7 步  品牌清理（PiWebTitle/README/bin 名/第三方声明）
```

工作量：**约 6-8 人日**。

## 3. 从落选方案嫁接的 6 项（已并入上面计划）

| 来源 | 嫁接内容 |
|---|---|
| C（RPC） | 所有 dialog 强制带 timeout + 浏览器离线时待决队列、重连重投——关浏览器不把 agent 挂死 |
| C（RPC） | U+2028/U+2029 穿透测试用例（SSE 文本通道一行测试） |
| C（RPC） | 杀进程/重启恢复测试三件套：杀 dev → 重启 → 刷新 → 会话与 pending 恢复 |
| B（从零） | 路径安全硬边界：cwd allow-list + 受保护路径硬拦截叠加 pi-web 已有 path-security |
| B（从零） | token 单一事实源纪律：Claudestyle token 收敛 globals.css，用自有稳定钩子（data-theme），不依赖 pi-web 内部变量名 |
| B（从零） | 渲染合帧：text_delta 高频重渲按 150ms/rAF 批量、按块 memo |

## 4. 关键风险与对策（评审实地核实）

| 风险 | 对策 |
|---|---|
| **Next.js 16 在训练数据之外**（仓库自带「This is NOT the Next.js you know」警告） | 写代码前先读 `node_modules/next/dist/docs` 与 pi-web AGENTS.md；dev 期严禁 `next build`；`.next/dev/lock` 单实例 |
| **本地网关自定义 provider 未实测** | M1 第 1 步就验证（上下文窗口/价格元数据缺失影响模型选择器与费用显示） |
| **换肤破坏对比度** | 保留 `status-color-contrast.test.mjs` 护栏，按报错微调色阶而非删除 |
| **web card 必须自包含单文件**（≤2MB，blob 导入不解析 import） | `web/ask-user.ts` 不引用 extensions/lib/，照官方 `examples/pi-ask-user` 抄 |
| **fork 即脱离上游**（核心文件月提交 30-40 次） | 只用公开 SDK 面，不 patch pi dist（PI-Desktop 教训）；上游致命 bug 时评估 cherry-pick |
| **单进程单用户无强认证** | 仅限 127.0.0.1；M1 就启用 web-auth 浏览器密码；严禁公网部署 |
| **裁剪终端残留** | node-pty/bin/prepare-terminal.js postinstall/@xterm/* 一起移干净并跑通 install/build |

## 5. 待用户拍板的点

1. **交付形态**：M1 先做浏览器版（`127.0.0.1:30141`），Electron 桌面壳 M2 后置 —— 推荐
2. **web-auth**：M1 是否启用浏览器密码（评审建议启用，成本近零）
3. 是否现在开工（第 1 步：fork + 跑通，约 1.5 人日）
