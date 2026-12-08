/**
 * Exekielx extensions — single entry point.
 *
 * Register every first-version tool from one file so the extension set is
 * explicit and load order is stable. Each module keeps its own concern:
 *
 * - web-access.ts      web_fetch + web_search (联网)
 * - todo.ts            todo_write + /todos (任务清单)
 * - ask-user.ts        ask_user (结构化提问)
 * - permission-gate.ts tool_call 门禁 (权限)
 * - jobs.ts            job_start/list/output/kill (后台任务)
 * - subagent/          subagent (子代理派发)
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import webAccessExtension from "./web-access.ts";
import todoExtension from "./todo.ts";
import askUserExtension from "./ask-user.ts";
import permissionGateExtension from "./permission-gate.ts";
import jobsExtension from "./jobs.ts";
import subagentExtension from "./subagent/index.ts";

export default function exekielxExtensions(pi: ExtensionAPI) {
	// Gate first so its tool_call hook runs before other handlers observe calls.
	permissionGateExtension(pi);
	webAccessExtension(pi);
	todoExtension(pi);
	askUserExtension(pi);
	jobsExtension(pi);
	subagentExtension(pi);
}
