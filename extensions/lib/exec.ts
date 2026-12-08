/**
 * Shared shell-execution helper for Exekielx extensions.
 *
 * Wraps child_process.spawn with:
 * - timeout kill (SIGTERM, then SIGKILL after a grace period)
 * - AbortSignal support
 * - stdout/stderr capture with byte caps
 */

import { spawn } from "node:child_process";

export interface RunResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

const STDOUT_CAP = 512 * 1024;
const STDERR_CAP = 128 * 1024;

function cap(text: string, max: number): string {
	if (Buffer.byteLength(text, "utf8") <= max) return text;
	let cut = text.slice(0, max);
	while (Buffer.byteLength(cut, "utf8") > max) cut = cut.slice(0, -1);
	return cut;
}

export function run(
	command: string,
	options: {
		cwd?: string;
		timeoutMs?: number;
		signal?: AbortSignal;
		env?: Record<string, string>;
	} = {},
): Promise<RunResult> {
	const timeoutMs = options.timeoutMs ?? 30_000;
	return new Promise((resolve) => {
		let settled = false;
		let timedOut = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let stdout = "";
		let stderr = "";

		const child = spawn(command, {
			cwd: options.cwd,
			shell: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: options.env ? { ...process.env, ...options.env } : undefined,
			// Own process group so timeout/abort signals reach sh AND its children —
			// a plain child.kill only reaches sh, and surviving grandchildren hold
			// the stdio pipes so `close` never fires.
			detached: process.platform !== "win32",
		});

		const finish = (code: number | null, signal: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			if (killTimer) clearTimeout(killTimer);
			if (options.signal) options.signal.removeEventListener("abort", abort);
			resolve({
				code,
				signal,
				stdout: cap(stdout, STDOUT_CAP),
				stderr: cap(stderr, STDERR_CAP),
				timedOut,
			});
		};

		const killTree = (sig: NodeJS.Signals) => {
			const pid = child.pid;
			try {
				if (pid !== undefined) process.kill(-pid, sig);
				else child.kill(sig);
			} catch {
				child.kill(sig);
			}
		};

		const abort = () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			killTree("SIGTERM");
			killTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) killTree("SIGKILL");
			}, 2_000);
		};

		if (options.signal) {
			if (options.signal.aborted) {
				abort();
			} else {
				options.signal.addEventListener("abort", abort, { once: true });
			}
		}

		const timer = setTimeout(() => {
			timedOut = true;
			abort();
		}, timeoutMs);
		if (killTimer) clearTimeout(killTimer);
		killTimer = timer;

		child.stdout?.on("data", (data: Buffer) => {
			stdout += data.toString();
		});
		child.stderr?.on("data", (data: Buffer) => {
			stderr += data.toString();
		});
		child.on("error", (error) => {
			stderr += `spawn error: ${error instanceof Error ? error.message : String(error)}\n`;
			finish(null, null);
		});
		child.on("close", (code, terminationSignal) => {
			finish(code, terminationSignal);
		});
	});
}
