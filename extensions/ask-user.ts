/**
 * Exekielx Ask User Extension
 *
 * Registers an `ask_user` tool: the agent stops and asks the user a question
 * with numbered options; the user can pick one or type a custom answer
 * (the "Other" editor). Multi-select and preview are v2 candidates; this
 * first version covers the single-select + free-text case, which the official
 * question.ts shows is enough to unblock decision points.
 *
 * In non-interactive modes (print/json) the tool returns an error result so
 * the model can proceed on its own judgment instead of hanging.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	Editor,
	type EditorTheme,
	Key,
	matchesKey,
	Text,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { text } from "./lib/truncate.ts";
import { askViaWebUi, hasWebUi } from "./lib/web-bridge.ts";

interface AskDetails {
	question: string;
	options: string[];
	answer: string | null;
	wasCustom?: boolean;
}

interface OptionWithDesc {
	label: string;
	description?: string;
}

const OptionSchema = Type.Object({
	label: Type.String({ description: "Short label for the option (1-5 words)" }),
	description: Type.Optional(Type.String({ description: "One-line explanation of what choosing it means" })),
});

const AskParams = Type.Object({
	question: Type.String({ description: "The complete question, ending with a question mark" }),
	options: Type.Array(OptionSchema, {
		description: "2-4 mutually exclusive options. The user can always select Other and type freely.",
	}),
});

type DisplayOption = OptionWithDesc & { isOther?: boolean };

export default function askUserExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description: [
			"Ask the user a question with numbered options and wait for their answer.",
			"Use ONLY for decisions that are genuinely the user's to make — a choice of approach, a go-ahead, an approval.",
			"Do not use it to ask for facts you can look up in the codebase, or for choices with an obvious default — pick the default and mention it.",
			"The user can select an option or type a custom answer.",
		].join(" "),
		promptSnippet: "ask_user(question, options[]) — ask the user to decide between options",
		promptGuidelines: [
			"Use ask_user only when a decision is genuinely the user's to make; for choices with a conventional default, pick it, mention it, and proceed.",
		],
		parameters: AskParams,
		executionMode: "sequential",

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const options = params.options.map((o) => o.label);
			const fail = (message: string) => ({
				content: [text(message) ],
				details: { question: params.question, options, answer: null } as AskDetails,
			});

			if (params.options.length < 2) {
				return fail("Error: at least 2 options required");
			}
			// ctx.ui.custom() is TUI-only (RPC mode has dialog methods but no custom
			// components), so gate on mode like the official question.ts example.
			if (ctx.mode !== "tui") {
				if (hasWebUi()) {
					const answered = await askViaWebUi(params.question, params.options);
					if (!answered) {
						return fail("Error: user cancelled the question. Proceed on your own judgment.");
					}
					return {
						content: [text(`User answered: ${answered.answer}`)],
						details: {
							question: params.question,
							options,
							answer: answered.answer,
							wasCustom: answered.wasCustom,
						} as AskDetails,
					};
				}
				return fail("Error: no interactive UI available (non-interactive mode). Proceed on your own judgment.");
			}

			const allOptions: DisplayOption[] = [...params.options, { label: "Other (type your answer)", isOther: true }];

			const result = await ctx.ui.custom<{ answer: string; wasCustom: boolean; index?: number } | null>(
				(tui, theme, _kb, done) => {
					let optionIndex = 0;
					let editMode = false;
					let cachedLines: string[] | undefined;

					const editorTheme: EditorTheme = {
						borderColor: (s) => theme.fg("accent", s),
						selectList: {
							selectedPrefix: (t) => theme.fg("accent", t),
							selectedText: (t) => theme.fg("accent", t),
							description: (t) => theme.fg("muted", t),
							scrollInfo: (t) => theme.fg("dim", t),
							noMatch: (t) => theme.fg("warning", t),
						},
					};
					const editor = new Editor(tui, editorTheme);

					editor.onSubmit = (value) => {
						const trimmed = value.trim();
						if (trimmed) {
							done({ answer: trimmed, wasCustom: true });
						} else {
							editMode = false;
							editor.setText("");
							refresh();
						}
					};

					function refresh() {
						cachedLines = undefined;
						tui.requestRender();
					}

					function handleInput(data: string) {
						if (editMode) {
							if (matchesKey(data, Key.escape)) {
								editMode = false;
								editor.setText("");
								refresh();
								return;
							}
							editor.handleInput(data);
							refresh();
							return;
						}

						if (matchesKey(data, Key.up)) {
							optionIndex = Math.max(0, optionIndex - 1);
							refresh();
							return;
						}
						if (matchesKey(data, Key.down)) {
							optionIndex = Math.min(allOptions.length - 1, optionIndex + 1);
							refresh();
							return;
						}
						if (matchesKey(data, Key.enter)) {
							const selected = allOptions[optionIndex];
							if (optionIndex >= 0 && selected?.isOther) {
								editMode = true;
								refresh();
							} else if (optionIndex >= 0 && selected) {
								done({ answer: selected.label, wasCustom: false, index: optionIndex + 1 });
							}
							return;
						}
						if (matchesKey(data, Key.escape)) {
							done(null);
						}
					}

					function render(width: number): string[] {
						if (cachedLines) return cachedLines;
						const lines: string[] = [];
						const renderWidth = Math.max(1, width);

						const addWrapped = (text: string) => {
							lines.push(...wrapTextWithAnsi(text, renderWidth));
						};
						const addWrappedWithPrefix = (prefix: string, text: string) => {
							const prefixWidth = visibleWidth(prefix);
							if (prefixWidth >= renderWidth) {
								addWrapped(prefix + text);
								return;
							}
							const wrapped = wrapTextWithAnsi(text, renderWidth - prefixWidth);
							const continuationPrefix = " ".repeat(prefixWidth);
							wrapped.forEach((line, i) => {
								lines.push(`${i === 0 ? prefix : continuationPrefix}${line}`);
							});
						};

						lines.push(theme.fg("accent", "─".repeat(renderWidth)));
						addWrappedWithPrefix(" ", theme.fg("text", params.question));
						lines.push("");

						allOptions.forEach((opt, i) => {
							const selected = i === optionIndex;
							const isOther = opt.isOther === true;
							const prefix = selected ? theme.fg("accent", "> ") : "  ";
							const label = `${i + 1}. ${opt.label}${isOther && editMode ? " ✎" : ""}`;
							const color = selected || (isOther && editMode) ? "accent" : "text";
							addWrappedWithPrefix(prefix, theme.fg(color, label));
							if (opt.description) {
								addWrappedWithPrefix("     ", theme.fg("muted", opt.description));
							}
						});

						if (editMode) {
							lines.push("");
							addWrappedWithPrefix(" ", theme.fg("muted", "Your answer:"));
							for (const line of editor.render(Math.max(1, renderWidth - 2))) {
								lines.push(` ${line}`);
							}
						}

						lines.push("");
						addWrappedWithPrefix(
							" ",
							theme.fg("dim", editMode ? "Enter to submit • Esc to go back" : "↑↓ navigate • Enter to select • Esc to cancel"),
						);
						lines.push(theme.fg("accent", "─".repeat(renderWidth)));

						cachedLines = lines;
						return lines;
					}

					return {
						render,
						invalidate: () => {
							cachedLines = undefined;
						},
						handleInput,
					};
				},
			);

			if (!result) {
				return {
					content: [text("User dismissed the question (Esc). Proceed on your best judgment and mention the assumption.") ],
					details: { question: params.question, options, answer: null } as AskDetails,
				};
			}
			if (result.wasCustom) {
				return {
					content: [text(`User wrote: ${result.answer}`) ],
					details: { question: params.question, options, answer: result.answer, wasCustom: true } as AskDetails,
				};
			}
			return {
				content: [text(`User selected: ${result.index}. ${result.answer}`) ],
				details: { question: params.question, options, answer: result.answer, wasCustom: false } as AskDetails,
			};
		},

		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("ask_user ")) + theme.fg("muted", args.question ?? "");
			const opts = Array.isArray(args.options) ? args.options : [];
			if (opts.length) {
				const numbered = opts.map((o: OptionWithDesc, i: number) => `${i + 1}. ${o.label}`);
				text += `\n${theme.fg("dim", `  ${numbered.join("  ")}`)}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const details = result.details as AskDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.answer === null) {
				return new Text(theme.fg("warning", "No answer — proceeding on judgment"), 0, 0);
			}
			const suffix = details.wasCustom ? " (wrote)" : "";
			return new Text(theme.fg("success", "✓ ") + theme.fg("accent", details.answer) + theme.fg("dim", suffix), 0, 0);
		},
	});
}
