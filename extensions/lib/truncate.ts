/**
 * Shared output-truncation helper for Exekielx extensions.
 *
 * Tools return unbounded external data (web pages, search results). The model
 * context has limits, so every tool output passes through here before it is
 * returned. The full text is written to a temp file and the path is included
 * in the output so the agent (or user) can still reach the complete content.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_MAX_CHARS = 20_000;

/** Build model-facing text content with the literal "text" type. */
export function text(text: string): { type: "text"; text: string } {
	return { type: "text", text };
}

export interface TruncatedText {
	/** Text safe to return to the model. */
	text: string;
	/** True when content was cut. */
	truncated: boolean;
	/** Full output written here when truncated. */
	fullOutputPath?: string;
}

export async function truncateForModel(
	content: string,
	options: { maxChars?: number; label?: string } = {},
): Promise<TruncatedText> {
	const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
	if (content.length <= maxChars) {
		return { text: content, truncated: false };
	}

	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "exekielx-output-"));
	const safeLabel = (options.label ?? "output").replace(/[^\w.-]+/g, "_").slice(0, 40) || "output";
	const filePath = path.join(dir, `${safeLabel}.txt`);
	await fs.promises.writeFile(filePath, content, "utf-8");

	const notice =
		`\n\n[Truncated: showing first ${maxChars} of ${content.length} chars. ` +
		`Full ${options.label ?? "output"} written to ${filePath}]`;
	return { text: content.slice(0, maxChars) + notice, truncated: true, fullOutputPath: filePath };
}
