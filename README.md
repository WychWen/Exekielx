# Exekielx

一个基于 [pi](https://github.com/earendil-works/pi)（PiCodingAgent）的编程 agent，通过 pi 的扩展机制自定义工具。

## 第一版工具

| 工具 | 文件 | 作用 |
|---|---|---|
| `web_fetch` | [extensions/web-access.ts](extensions/web-access.ts) | 抓取 URL 返回可读文本（HTML → 文本、同源重定向、SSRF 防护） |
| `web_search` | [extensions/web-access.ts](extensions/web-access.ts) | 联网搜索（Tavily / Brave API key，或无 key 的 DuckDuckGo） |
| `todo_write` + `/todos` | [extensions/todo.ts](extensions/todo.ts) | 会话任务清单（状态存 details，分支回溯自动正确） |
| `ask_user` | [extensions/ask-user.ts](extensions/ask-user.ts) | 结构化提问（编号选项 + Other 自由输入，无 UI 时优雅降级） |
| `job_start` / `job_list` / `job_output` / `job_kill` | [extensions/jobs.ts](extensions/jobs.ts) | 后台任务（dev server、build、install 等长命令） |
| `subagent` | [extensions/subagent/](extensions/subagent/) | 子代理派发（独立 pi 进程，单任务 / 并行上限 8 / 链式，官方示例适配） |
| （门禁） | [extensions/permission-gate.ts](extensions/permission-gate.ts) | tool_call 门禁：保护路径 + 危险命令确认（pi 无内置权限系统） |

全部从单一入口 [extensions/index.ts](extensions/index.ts) 注册。

## 安装

前置：Node.js ≥ 22.19，原生 pi（`curl -fsSL https://pi.dev/install.sh | sh`）。

```bash
node scripts/install.mjs
```

脚本把本仓库的本地路径写进 `~/.pi/agent/settings.json` 的 `packages` 声明（纯路径，pi 直接加载仓库里的 `extensions/`；`git pull` 更新后重启 pi 即生效）。完成后重启 pi，输入 `/tools` 可看到新工具。

## 卸载

```bash
node scripts/install.mjs --remove
```

重启 pi 即恢复。

## 环境变量（可选）

| 变量 | 作用 |
|---|---|
| `EXEKIELX_TAVILY_API_KEY` | web_search 走 Tavily（优先） |
| `EXEKIELX_BRAVE_API_KEY` | web_search 走 Brave |
| `EXEKIELX_PROTECTED_PATHS` | 逗号分隔的额外保护路径模式 |
| `EXEKIELX_DENY_PATTERNS` | 逗号分隔的正则来源，追加危险命令模式 |

## 开发

```bash
npm install --ignore-scripts
npm run typecheck   # tsc --noEmit
npm run smoke       # 冒烟测试（fake ExtensionAPI，不启动 pi）
```

## Web 客户端

`zcode-ui/` 移植自 [ZCode](https://github.com/zai-org/ZCode) 的 Apache-2.0 前端源码；`gateway/` 是本地 Node 网关，直接在进程内嵌入 `@earendil-works/pi-coding-agent`，复用 pi 自己的 `~/.pi/agent/sessions` JSONL 会话存储。

```bash
npm install --ignore-scripts
npm run dev
# 打开 http://127.0.0.1:30143/?preview=1
```

也可以分开启动：`npm run dev:gateway` 和 `npm run dev:web`。网关默认监听 `127.0.0.1:30144`，前端 dev server 监听 `127.0.0.1:30143`。生产构建用 `npm run build:web`。

当前版本已经接通：会话创建、历史会话读取、prompt 流式返回、工具调用、模型/思考档位选择。ZCode 的登录、计费、插件市场、远控等入口尚未裁剪。

## 调研文档

- [docs/research/2026-12-08-project-recon.md](docs/research/2026-12-08-project-recon.md) — 前期调研（pi 内核 / ZCode 前端 / Claudestyle 风格）
- [docs/research/2026-12-08-tool-selection.md](docs/research/2026-12-08-tool-selection.md) — 工具选型推荐

## 许可

MIT。`extensions/subagent/` 适配自 pi 官方扩展示例（MIT，保留原许可）。
