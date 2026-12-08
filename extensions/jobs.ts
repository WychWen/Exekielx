/**
 * Exekielx Jobs Extension
 *
 * pi's bash tool is synchronous only (command + timeout). This extension adds
 * a background job surface the LLM can use:
 *
 * - job_start: start a long-running command in the background (dev servers,
 *   builds, test watchers, installs)
 * - job_list: list jobs with status
 * - job_output: read incremental output, optionally waiting for completion
 * - job_kill: cancel a job
 *
 * Jobs run detached inside the pi process (spawn, shell: true). stdout/stderr
 * are captured with byte caps; output is read incrementally so long jobs do
 * not flood the context. A job that outlives the session keeps running; the
 * process group is killed on job_kill or pi shutdown.
 */

import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { text as textContent } from "./lib/truncate.ts";

const MAX_JOBS = 8;
const OUTPUT_CAP = 256 * 1024;
const COMPLETION_NOTICE_RESERVE = 200;

type JobStatus = "running" | "completed" | "failed" | "killed";

interface Job {
	id: string;
	command: string;
	cwd: string;
	status: JobStatus;
	exitCode: number | null;
	termSignal: NodeJS.Signals | null;
	output: string;
	outputBytes: number;
	startedAtMs: number;
	endedAtMs: number | null;
	child: ReturnType<typeof spawn> | null;
	waiters: Array<() => void>;
	/** Set when job_kill or shutdown signals the job; close then reports "killed". */
	killed: boolean;
}

interface JobSummary {
	id: string;
	command: string;
	status: JobStatus;
	exitCode: number | null;
	outputBytes: number;
	elapsedMs: number;
}

interface JobDetails {
	action: "start" | "list" | "output" | "kill";
	jobs?: JobSummary[];
	jobId?: string;
	status?: JobStatus;
	output?: string;
	truncated?: boolean;
	error?: string;
}

const jobs = new Map<string, Job>();
let jobCounter = 0;

function newJobId(): string {
	jobCounter += 1;
	return `job_${jobCounter}`;
}

function summarize(job: Job): JobSummary {
	const end = job.endedAtMs ?? Date.now();
	return {
		id: job.id,
		command: job.command,
		status: job.status,
		exitCode: job.exitCode,
		outputBytes: job.outputBytes,
		elapsedMs: end - job.startedAtMs,
	};
}

function wakeWaiters(job: Job) {
	for (const wake of job.waiters) wake();
	job.waiters = [];
}

function appendOutput(job: Job, chunk: string) {
	const incoming = Buffer.byteLength(chunk, "utf8");
	if (job.outputBytes >= OUTPUT_CAP) return;
	job.output += chunk;
	job.outputBytes += incoming;
	if (job.outputBytes > OUTPUT_CAP) {
		// Trim back under the cap on a char boundary, then resync the counter —
		// the trim can remove multibyte chars, so byteLength no longer matches.
		while (job.output.length > 0 && Buffer.byteLength(job.output, "utf8") > OUTPUT_CAP) {
			job.output = job.output.slice(0, -1);
		}
		job.outputBytes = Buffer.byteLength(job.output, "utf8");
	}
}

function killJob(job: Job): boolean {
	if (job.status !== "running" || !job.child) return false;
	job.killed = true;
	// The child is spawned with detached: true and becomes a process-group
	// leader, so the negative-pid signal reaches sh wrappers AND their
	// children (npm, dev servers) — a plain child.kill only reaches sh, and
	// surviving grandchildren hold the stdio pipes so `close` never fires.
	const pid = job.child.pid;
	const killGroup = (sig: NodeJS.Signals) => {
		try {
			if (pid !== undefined) process.kill(-pid, sig);
			else job.child?.kill(sig);
		} catch {
			// Group already gone; fall back to the direct handle.
			job.child?.kill(sig);
		}
	};
	killGroup("SIGTERM");
	setTimeout(() => {
		if (job.child && job.child.exitCode === null && job.child.signalCode === null) {
			killGroup("SIGKILL");
		}
	}, 3_000);
	return true;
}

function statusFromExit(code: number | null, signal: NodeJS.Signals | null, killed: boolean): JobStatus {
	if (killed) return "killed";
	if (signal) return "failed";
	return code === 0 ? "completed" : "failed";
}

const StartParams = Type.Object({
	command: Type.String({ description: "The command to run in the background" }),
	cwd: Type.Optional(Type.String({ description: "Working directory. Default: the session cwd." })),
	max_wait_ms: Type.Optional(
		Type.Number({ description: "Max ms to wait for early output before returning. Default 2000. The job keeps running either way.", default: 2000 }),
	),
});

const OutputParams = Type.Object({
	job_id: Type.String({ description: "The job id" }),
	wait: Type.Optional(Type.Boolean({ description: "Wait for the job to finish before returning. Default false.", default: false })),
	timeout_ms: Type.Optional(Type.Number({ description: "Max ms to wait when wait is true. Default 60000.", default: 60_000 })),
	from_start: Type.Optional(Type.Boolean({ description: "Return the full output from the beginning. Default false (only new output since the last read).", default: false })),
});

const KillParams = Type.Object({
	job_id: Type.String({ description: "The job id to kill" }),
});

export default function jobsExtension(pi: ExtensionAPI) {
	// Kill surviving jobs when the session shuts down.
	pi.on("session_shutdown", async () => {
		for (const job of jobs.values()) {
			killJob(job);
		}
	});

	pi.registerTool({
		name: "job_start",
		label: "Job Start",
		description: [
			"Start a command in the background and return a job id immediately.",
			"Use for long-running work: dev servers, builds, installs, watchers.",
			"Track the job id; you are not notified automatically — poll with job_output.",
		].join(" "),
		promptSnippet: "job_start(command) — run a command in the background, get a job id",
		promptGuidelines: [
			"Use job_start for long-running commands (servers, builds, installs); keep the job id and poll job_output — do not busy-poll, check between other work.",
		],
		parameters: StartParams,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			// Lazily reap finished jobs so the cap only counts live work.
			if (jobs.size >= MAX_JOBS) {
				for (const [jobId, finished] of jobs) {
					if (finished.status !== "running") {
						jobs.delete(jobId);
						jobReadOffsets.delete(jobId);
					}
				}
			}
			if (jobs.size >= MAX_JOBS) {
				const running = [...jobs.values()].filter((j) => j.status === "running").length;
				return {
					content: [
						{
							type: "text",
							text: `Error: job table full (${running} running). Kill jobs with job_kill or wait — use job_list to review.`,
						},
					],
					details: { action: "start", error: "job table full" } as JobDetails,
				};
			}

			const id = newJobId();
			const job: Job = {
				id,
				command: params.command,
				cwd: params.cwd ? ctx.cwd : ctx.cwd,
				status: "running",
				exitCode: null,
				termSignal: null,
				output: "",
				outputBytes: 0,
				startedAtMs: Date.now(),
				endedAtMs: null,
				child: null,
				waiters: [],
				killed: false,
			};
			jobs.set(id, job);

			try {
				job.child = spawn(params.command, {
					cwd: params.cwd ?? ctx.cwd,
					shell: true,
					stdio: ["ignore", "pipe", "pipe"],
					// Own process group so killJob can signal sh AND its children.
					detached: process.platform !== "win32",
				});
			} catch (error) {
				job.status = "failed";
				job.endedAtMs = Date.now();
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [textContent(`Error: failed to start — ${message}`) ],
					details: { action: "start", jobId: id, status: "failed", error: message } as JobDetails,
				};
			}

			const child = job.child;
			child.stdout?.on("data", (data: Buffer) => appendOutput(job, data.toString()));
			child.stderr?.on("data", (data: Buffer) => appendOutput(job, data.toString()));
			child.on("close", (code, termSignal) => {
				job.status = statusFromExit(code, termSignal, job.killed);
				job.exitCode = code;
				job.termSignal = termSignal;
				job.endedAtMs = Date.now();
				wakeWaiters(job);
			});
			child.on("error", (error) => {
				appendOutput(job, `\n[spawn error: ${error instanceof Error ? error.message : String(error)}]\n`);
				job.status = "failed";
				job.endedAtMs = Date.now();
				wakeWaiters(job);
			});

			if (signal) {
				signal.addEventListener(
					"abort",
					() => {
						killJob(job);
					},
					{ once: true },
				);
			}

			// Give fast-failing commands a moment so the first response is useful.
			const maxWaitMs = params.max_wait_ms ?? 2000;
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, maxWaitMs);
				if (job.status !== "running") {
					clearTimeout(timer);
					resolve();
				}
			});

			const stillRunning = job.status === "running";
			const preview = job.output.length > 0 ? `\n${job.output.slice(0, 2000)}` : "";
			const text = stillRunning
				? `Started ${id} (running)${preview}\nPoll with job_output(job_id: "${id}").`
				: `Started ${id} — already ${job.status} (exit code ${job.exitCode ?? "n/a"})${preview}`;
			return {
				content: [{ type: "text", text }],
				details: { action: "start", jobId: id, status: job.status } as JobDetails,
			};
		},
	});

	pi.registerTool({
		name: "job_list",
		label: "Job List",
		description: "List background jobs with id, command, status and output size.",
		promptSnippet: "job_list() — list background jobs",
		parameters: Type.Object({}),

		async execute() {
			const list = [...jobs.values()].map(summarize);
			if (list.length === 0) {
				return {
					content: [textContent("No jobs") ],
					details: { action: "list", jobs: [] } as JobDetails,
				};
			}
			const text = list
				.map(
					(j) =>
						`${j.id}  ${j.status.padEnd(10)} exit=${j.exitCode ?? "-"}  ${(j.outputBytes / 1024).toFixed(1)}kB  ${(j.elapsedMs / 1000).toFixed(0)}s  ${j.command.slice(0, 80)}`,
				)
				.join("\n");
			return {
				content: [{ type: "text", text }],
				details: { action: "list", jobs: list } as JobDetails,
			};
		},
	});

	pi.registerTool({
		name: "job_output",
		label: "Job Output",
		description: [
			"Read a background job's output. By default returns only new output since the last read.",
			"Set wait: true to block until the job finishes (or timeout). Before giving a final answer, collect every still-relevant job's output this way.",
		].join(" "),
		promptSnippet: "job_output(job_id, wait?) — read background job output",
		promptGuidelines: [
			"Before a final answer, collect every still-relevant background job with job_output (wait: true only when genuinely blocked) and job_kill the ones that stopped mattering.",
		],
		parameters: OutputParams,

		async execute(_toolCallId, params, signal) {
			const job = jobs.get(params.job_id);
			if (!job) {
				return {
					content: [textContent(`Error: unknown job ${params.job_id}. Use job_list to see active jobs.`) ],
					details: { action: "output", jobId: params.job_id, error: "unknown job" } as JobDetails,
				};
			}

			const fromStart = params.from_start ?? false;

			// Per-job read offset is kept on a side map (job id → chars consumed).
			const readOffsets = jobReadOffsets;
			const offset = fromStart ? 0 : (readOffsets.get(job.id) ?? 0);

			if (params.wait && job.status === "running") {
				const timeoutMs = params.timeout_ms ?? 60_000;
				await new Promise<void>((resolve) => {
					let done = false;
					const finish = () => {
						if (done) return;
						done = true;
						resolve();
					};
					job.waiters.push(finish);
					const timer = setTimeout(finish, timeoutMs);
					timer.unref?.();
					if (signal) {
						signal.addEventListener(
							"abort",
							() => {
								finish();
							},
							{ once: true },
						);
					}
				});
			}

			const full = job.output;
			const newOutput = full.slice(Math.min(offset, full.length));
			readOffsets.set(job.id, full.length);

			let text: string;
			let truncated = false;
			if (job.status === "running") {
				const tail = newOutput.length > 4000 ? newOutput.slice(-4000) : newOutput;
				truncated = newOutput.length > 4000;
				text =
					`[${job.id}] still running (${((Date.now() - job.startedAtMs) / 1000).toFixed(0)}s)` +
					(tail ? `\n${tail}` : "\n(no new output)") +
					(truncated ? "\n[showing last 4000 chars of new output]" : "");
			} else {
				const noticeLength = COMPLETION_NOTICE_RESERVE;
				const budget = 8000 - noticeLength;
				const tail = newOutput.length > budget ? newOutput.slice(-budget) : newOutput;
				truncated = newOutput.length > budget;
				const exitInfo =
					job.status === "completed"
						? `exit code 0`
						: job.status === "killed"
							? "killed"
							: `exit code ${job.exitCode ?? "n/a"}${job.termSignal ? ` (${job.termSignal})` : ""}`;
				text =
					`[${job.id}] ${job.status} (${exitInfo}, ${((job.endedAtMs ?? Date.now()) - job.startedAtMs) / 1000}s)` +
					(tail ? `\n${tail}` : "\n(no new output)") +
					(truncated ? "\n[truncated: showing tail of new output]" : "");
			}

			return {
				content: [{ type: "text", text }],
				details: {
					action: "output",
					jobId: job.id,
					status: job.status,
					output: text,
					truncated,
				} as JobDetails,
			};
		},
	});

	pi.registerTool({
		name: "job_kill",
		label: "Job Kill",
		description: "Kill a background job by id (SIGTERM, then SIGKILL after 3s).",
		promptSnippet: "job_kill(job_id) — kill a background job",
		parameters: KillParams,

		async execute(_toolCallId, params) {
			const job = jobs.get(params.job_id);
			if (!job) {
				return {
					content: [textContent(`Error: unknown job ${params.job_id}`) ],
					details: { action: "kill", jobId: params.job_id, error: "unknown job" } as JobDetails,
				};
			}
			if (job.status !== "running") {
				// Finished job: free its slot and read offset instead of only reporting.
				jobs.delete(params.job_id);
				jobReadOffsets.delete(params.job_id);
				return {
					content: [textContent(`${job.id} already ${job.status} — slot freed`) ],
					details: { action: "kill", jobId: job.id, status: job.status } as JobDetails,
				};
			}
			killJob(job);
			return {
				content: [textContent(`Killing ${job.id} (SIGTERM, SIGKILL after 3s if needed)`) ],
				details: { action: "kill", jobId: job.id, status: job.status } as JobDetails,
			};
		},
	});
}

/** Side map of per-job read offsets (job id → chars consumed). */
const jobReadOffsets = new Map<string, number>();
