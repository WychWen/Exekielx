/**
 * Exekielx Permission Gate Extension
 *
 * pi has no built-in permission system — the agent runs with the launching
 * user's permissions. This extension adds a tool_call gate:
 *
 * 1. Protected paths — block write/edit to sensitive files (.env, .git/,
 *    node_modules/, credentials, keys). Add via env EXEKIELX_PROTECTED_PATHS
 *    (comma-separated) or edit the DEFAULT_PROTECTED list.
 * 2. Destructive bash — confirm before high-risk commands (rm -rf, sudo,
 *    git push --force, DROP TABLE, chmod 777, dd, mkfs, shutdown…). Add via
 *    env EXEKIELX_DENY_PATTERNS (comma-separated regex sources).
 * 3. Non-interactive mode — everything is blocked outright (no one to ask).
 *
 * Blocked calls return { block, reason }; the model sees the reason and can
 * adjust. Confirmed calls pass through untouched.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { confirmViaWebUi, hasWebUi } from "./lib/web-bridge.ts";

const DEFAULT_PROTECTED = [
	".env",
	".git/",
	"node_modules/",
	"id_rsa",
	"id_ed25519",
	".ssh/",
	"credentials",
	"secrets.",
];

const DEFAULT_DENY_PATTERNS = [
	"rm\\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)",
	"sudo\\s",
	"git\\s+push\\s+.*--force",
	"git\\s+reset\\s+--hard",
	"drop\\s+(table|database)",
	"truncate\\s+table",
	"chmod\\s+777",
	"\\bdd\\s+if=",
	"mkfs",
	"shutdown|reboot",
	":(){ :|:& };:",
	">\\s*/dev/sd",
];

function parseListEnv(name: string): string[] | undefined {
	const raw = process.env[name];
	if (!raw) return undefined;
	const items = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return items.length > 0 ? items : undefined;
}

export default function permissionGateExtension(pi: ExtensionAPI) {
	const protectedPaths = parseListEnv("EXEKIELX_PROTECTED_PATHS") ?? DEFAULT_PROTECTED;
	const denyPatternSources = parseListEnv("EXEKIELX_DENY_PATTERNS") ?? DEFAULT_DENY_PATTERNS;
	const denyPatterns: RegExp[] = [];
	for (const source of denyPatternSources) {
		try {
			denyPatterns.push(new RegExp(source, "i"));
		} catch {
			// A bad user-supplied pattern must not take down the gate.
		}
	}

	const isProtectedPath = (filePath: string): string | undefined => {
		return protectedPaths.find((p) => filePath.includes(p));
	};

	pi.on("tool_call", async (event, ctx) => {
		// --- write/edit path protection ---
		if (event.toolName === "write" || event.toolName === "edit") {
			const filePath = typeof event.input.path === "string" ? event.input.path : "";
			if (!filePath) return undefined;
			const hit = isProtectedPath(filePath);
			if (hit) {
				if (ctx.hasUI) {
					const ok = await ctx.ui.confirm(
						"Protected path",
						`"${filePath}" matches protected pattern "${hit}". Allow the write?`,
					);
					if (ok) return undefined;
					return { block: true, reason: `Path "${filePath}" is protected (pattern "${hit}") — user declined override` };
				}
				if (hasWebUi()) {
					const ok = await confirmViaWebUi(
						"Protected path",
						`"${filePath}" matches protected pattern "${hit}". Allow the write?`,
					);
					if (ok) return undefined;
					return { block: true, reason: `Path "${filePath}" is protected (pattern "${hit}") — user declined override` };
				}
				return { block: true, reason: `Path "${filePath}" is protected (pattern "${hit}") and no UI is available to confirm an override` };
			}
			return undefined;
		}

		// --- destructive bash / job_start (both run shell commands) ---
		// job_start spawns outside the bash tool, so it must pass the same gate —
		// otherwise `job_start({command: "sudo rm -rf /"})` bypasses every pattern.
		if (event.toolName === "bash" || event.toolName === "powershell" || event.toolName === "job_start") {
			const command = typeof event.input.command === "string" ? event.input.command : "";
			if (!command) return undefined;
			const matched = denyPatterns.find((pattern) => pattern.test(command));
			if (!matched) return undefined;

			const label = event.toolName === "job_start" ? "Destructive background job" : "Destructive command";
			if (!ctx.hasUI) {
				if (hasWebUi()) {
					const ok = await confirmViaWebUi(
						label,
						`The command matches /${matched.source}/:\n${command.slice(0, 300)}\n\nAllow it?`,
					);
					if (ok) return undefined;
					return { block: true, reason: `User declined the destructive command (matched /${matched.source}/)` };
				}
				return {
					block: true,
					reason: `Destructive command blocked (matched /${matched.source}/) and no UI is available to confirm: ${command.slice(0, 200)}`,
				};
			}
			const ok = await ctx.ui.confirm(
				label,
				`The command matches /${matched.source}/:\n${command.slice(0, 300)}\n\nAllow it?`,
			);
			if (ok) return undefined;
			return { block: true, reason: `User declined the destructive command (matched /${matched.source}/)` };
		}

		return undefined;
	});
}
