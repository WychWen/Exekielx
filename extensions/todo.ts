/**
 * Exekielx Todo Extension
 *
 * Registers a `todo_write` tool for the LLM to manage a session todo list,
 * plus a /todos command for the user to view it.
 *
 * State lives in tool result details (not external files), so branching gives
 * each point in history its own correct todo state — the official todo.ts
 * pattern. In-memory state is reconstructed from session entries on load.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { text } from "./lib/truncate.ts";

type TodoStatus = "pending" | "in_progress" | "completed";

interface Todo {
	id: number;
	content: string;
	status: TodoStatus;
}

interface TodoDetails {
	todos: Todo[];
	error?: string;
}

const TodoItem = Type.Object({
	content: Type.String({ description: "The task description" }),
	status: StringEnum(["pending", "in_progress", "completed"] as const, {
		description: "Task state",
	}),
});

const TODO_STATUSES: readonly TodoStatus[] = ["pending", "in_progress", "completed"];

const TodoParams = Type.Object({
	todos: Type.Array(TodoItem, {
		description:
			"The full todo list. Always send the complete list — add, update and remove by rewriting it. Keep exactly one task in_progress.",
	}),
});

function asTodoStatus(value: unknown): TodoStatus {
	return TODO_STATUSES.includes(value as TodoStatus) ? (value as TodoStatus) : "pending";
}

function formatList(todos: Todo[]): string {
	if (todos.length === 0) return "(empty todo list)";
	return todos
		.map((t) => {
			const marker = t.status === "completed" ? "[x]" : t.status === "in_progress" ? "[~]" : "[ ]";
			return `${marker} #${t.id} ${t.content}`;
		})
		.join("\n");
}

export default function todoExtension(pi: ExtensionAPI) {
	let todos: Todo[] = [];

	const reconstructState = (ctx: ExtensionContext) => {
		todos = [];
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message") continue;
			const msg = entry.message;
			if (msg.role !== "toolResult" || msg.toolName !== "todo_write") continue;
			const details = msg.details as TodoDetails | undefined;
			if (details && Array.isArray(details.todos)) {
				todos = details.todos;
			}
		}
	};

	pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));

	pi.registerTool({
		name: "todo_write",
		label: "Todo",
		description: [
			"Write the session todo list. Use for multi-step tasks to track progress across turns.",
			"Always send the complete list (add/update/remove by rewriting it); keep exactly one task in_progress.",
			"Mark tasks completed as soon as they are done — do not batch completion at the end.",
		].join(" "),
		promptSnippet: "todo_write(todos[]) — write the session todo list for multi-step tasks",
		promptGuidelines: [
			"Use todo_write for multi-step tasks: keep the list current, exactly one task in_progress, and mark tasks completed as soon as they are done.",
		],
		parameters: TodoParams,

		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			// Re-number ids sequentially and validate contents.
			const seen = new Set<string>();
			const next: Todo[] = [];
			let id = 1;
			for (const item of params.todos) {
				const content = item.content.trim();
				if (!content || seen.has(content)) continue;
				seen.add(content);
				next.push({ id: id++, content, status: asTodoStatus(item.status) });
			}
			const inProgress = next.filter((t) => t.status === "in_progress").length;
			if (inProgress > 1) {
				const error = `${inProgress} tasks are in_progress — keep exactly one`;
				return {
					content: [text(`Error: ${error}`) ],
					details: { todos: [...todos], error } as TodoDetails,
				};
			}
			todos = next;
			return {
				content: [text(`Todo list updated (${next.length} tasks)\n${formatList(todos)}`) ],
				details: { todos: [...todos] } as TodoDetails,
			};
		},

		renderCall(args, theme, _context) {
			const items = Array.isArray(args.todos) ? args.todos : [];
			const done = items.filter((t) => (t as { status?: string }).status === "completed").length;
			const text =
				theme.fg("toolTitle", theme.bold("todo_write ")) + theme.fg("muted", `${done}/${items.length} done`);
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as TodoDetails | undefined;
			if (details?.error) {
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}
			const list = details?.todos ?? [];
			if (list.length === 0) {
				return new Text(theme.fg("dim", "Empty todo list"), 0, 0);
			}
			const done = list.filter((t) => t.status === "completed").length;
			let text = theme.fg("muted", `${done}/${list.length} done`);
			const shown = expanded ? list : list.slice(0, 6);
			for (const t of shown) {
				const marker =
					t.status === "completed"
						? theme.fg("success", "✓")
						: t.status === "in_progress"
							? theme.fg("warning", "▸")
							: theme.fg("dim", "○");
				const content = t.status === "completed" ? theme.fg("dim", t.content) : theme.fg("text", t.content);
				text += `\n${marker} ${theme.fg("accent", `#${t.id}`)} ${content}`;
			}
			if (!expanded && list.length > 6) {
				text += `\n${theme.fg("dim", `... ${list.length - 6} more`)}`;
			}
			return new Text(text, 0, 0);
		},
	});

	pi.registerCommand("todos", {
		description: "Show the current todo list",
		handler: async (_args, ctx) => {
			const list = todos;
			if (ctx.mode !== "tui") {
				ctx.ui.notify(formatList(list), "info");
				return;
			}
			await ctx.ui.custom<void>((_tui, theme, _kb, done) => ({
				render(width: number): string[] {
					const lines: string[] = [];
					lines.push("");
					lines.push(truncateToWidth(theme.fg("accent", "── Todos ──"), width));
					if (list.length === 0) {
						lines.push(truncateToWidth(`  ${theme.fg("dim", "(empty)")}`, width));
					} else {
						for (const t of list) {
							const marker =
								t.status === "completed"
									? theme.fg("success", "✓")
									: t.status === "in_progress"
										? theme.fg("warning", "▸")
										: theme.fg("dim", "○");
							lines.push(truncateToWidth(`  ${marker} ${theme.fg("accent", `#${t.id}`)} ${t.content}`, width));
						}
					}
					lines.push(truncateToWidth(`  ${theme.fg("dim", "Esc to close")}`, width));
					return lines;
				},
				handleInput(data: string) {
					if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) done();
				},
				invalidate() {},
			}));
		},
	});
}
