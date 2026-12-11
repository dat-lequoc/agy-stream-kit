import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { createInterface } from "node:readline";
import {
	buildAgyEnv,
	cleanCliOutput,
	resolveAgyInvocation,
	resolveAgyModelFlags,
	type AgyEffort,
	type DiscoveredAgyModel,
} from "./binary.ts";
import {
	AgyTurnAccumulator,
	isValidUuid,
	parseAgyStreamLine,
	type AgyStreamEvent,
	type AgyTurnCallbacks,
	type AgyUsage,
} from "./events.ts";

export const DEFAULT_BLOCKED_COMMANDS = ["rm -rf /", "git push --force"] as const;

export interface McpServerEntry {
	command: string;
	args?: string[];
	env?: Record<string, string>;
	timeoutSeconds?: number;
}

export interface SetupWorkerWorkspaceOptions {
	cwd: string;
	mcpServers?: Record<string, McpServerEntry>;
	blockedCommands?: readonly string[];
	nodeExecutable?: string;
}

export interface RunAgyTurnOptions extends AgyTurnCallbacks {
	prompt: string;
	cwd?: string;
	model?: string;
	effort?: AgyEffort;
	discoveredModels?: readonly DiscoveredAgyModel[];
	conversationId?: string;
	agent?: string;
	jsonSchema?: string;
	skipPermissions?: boolean;
	disableSlashCommands?: boolean;
	extraArgs?: string[];
	commandPrefix?: string[];
	appDataDir?: string;
	env?: NodeJS.ProcessEnv;
	extraEnv?: Record<string, string>;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Optional path to append normalized NDJSON trace lines during execution. */
	traceFile?: string;
}

export interface RunAgyTurnResult {
	text: string;
	conversationId: string;
	status: string;
	error?: string;
	usage?: AgyUsage;
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
	events: AgyStreamEvent[];
}

const PRE_TOOL_COMMAND_GUARD = `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

function matchBlocked(cmd, pattern) {
	const pat = String(pattern || "").trim();
	if (!pat || !cmd.trim()) return false;
	const lowCmd = cmd.toLowerCase();
	const lowPat = pat.toLowerCase();
	if (lowPat === "rm -rf /") {
		return /(?:^|[\\s;|&()])(?:sudo\\s+)?rm\\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|--recursive\\s+--force)\\s+\\/(?:$|[\\s;|&*'"()])/i.test(cmd);
	}
	if (lowPat === "git push --force") {
		return /\\bgit\\s+push\\b[^\\n;|&]*(?:--force\\b|-f\\b)/i.test(cmd);
	}
	return lowCmd.replace(/\\s+/g, " ").includes(lowPat.replace(/\\s+/g, " "));
}

const raw = fs.readFileSync(0, "utf8").trim();
let payload = {};
try { payload = raw ? JSON.parse(raw) : {}; } catch {}

const dir = path.dirname(fileURLToPath(import.meta.url));
let blocked = [];
try {
	const cfg = JSON.parse(fs.readFileSync(path.join(dir, "blocked-commands.json"), "utf8"));
	if (Array.isArray(cfg.blocked_commands)) blocked = cfg.blocked_commands.map(String);
} catch {}

const toolCall = payload?.toolCall;
const toolName = String(toolCall?.name || "").toLowerCase();
const args = toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : {};
if (!toolName || ["run_command", "bash", "shell", "execute_command"].includes(toolName)) {
	const cmdStr = String(args.CommandLine || args.command || args.cmd || "");
	for (const pat of blocked) {
		if (matchBlocked(cmdStr, pat)) {
			process.stdout.write(JSON.stringify({
				decision: "deny",
				reason: "Blocked by PreToolUse command guard: matched " + JSON.stringify(pat),
			}) + "\\n");
			process.exit(0);
		}
	}
}
process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
`;

/**
 * Configure `.agents/mcp_config.json` and `.agents/hooks.json` (`PreToolUse` command blocker)
 * for a Pattern A autonomous worker workspace.
 */
export async function setupWorkerWorkspace(options: SetupWorkerWorkspaceOptions): Promise<{
	agentsDir: string;
	mcpConfigPath?: string;
	hooksConfigPath?: string;
}> {
	const agentsDir = path.join(options.cwd, ".agents");
	await mkdir(agentsDir, { recursive: true });
	const nodeExe = options.nodeExecutable ?? process.execPath;

	let mcpConfigPath: string | undefined;
	if (options.mcpServers && Object.keys(options.mcpServers).length > 0) {
		mcpConfigPath = path.join(agentsDir, "mcp_config.json");
		await writeFile(
			mcpConfigPath,
			JSON.stringify({ mcpServers: options.mcpServers }, null, 2) + "\n",
			"utf8",
		);
	}

	let hooksConfigPath: string | undefined;
	const blocked = options.blockedCommands ?? DEFAULT_BLOCKED_COMMANDS;
	if (blocked.length > 0) {
		const guardPath = path.join(agentsDir, "pre-tool-guard.mjs");
		const blockedPath = path.join(agentsDir, "blocked-commands.json");
		hooksConfigPath = path.join(agentsDir, "hooks.json");

		await writeFile(guardPath, PRE_TOOL_COMMAND_GUARD, { mode: 0o755 });
		await writeFile(blockedPath, JSON.stringify({ blocked_commands: [...blocked] }, null, 2) + "\n", "utf8");
		await writeFile(
			hooksConfigPath,
			JSON.stringify(
				{
					"agy-stream-kit-command-guard": {
						enabled: true,
						PreToolUse: [
							{
								matcher: "run_command",
								hooks: [
									{
										type: "command",
										command: `"${nodeExe}" ./pre-tool-guard.mjs`,
										timeout: 5,
									},
								],
							},
						],
					},
				},
				null,
				2,
			) + "\n",
			"utf8",
		);
	}

	return { agentsDir, mcpConfigPath, hooksConfigPath };
}

/**
 * Inspect direct child PIDs on Linux (useful when `agy` runs behind a wrapper launcher).
 */
export function findDirectChildPids(pid: number): number[] {
	if (process.platform !== "linux") return [];
	try {
		const raw = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();
		return raw
			.split(/\s+/)
			.map(Number)
			.filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid);
	} catch {
		return [];
	}
}

/**
 * Terminate a child process and its POSIX process group cleanly (`SIGTERM` -> `SIGKILL`).
 */
export function killProcessGroup(
	child: ChildProcessWithoutNullStreams,
	options: { graceMs?: number; extraPids?: number[] } = {},
): void {
	const graceMs = options.graceMs ?? 1_500;
	const pid = child.pid;
	const extraPids = new Set<number>(options.extraPids ?? []);
	if (pid) {
		for (const cp of findDirectChildPids(pid)) extraPids.add(cp);
	}

	const send = (sig: NodeJS.Signals) => {
		for (const p of extraPids) {
			try {
				process.kill(p, sig);
			} catch {
				// ignore ESRCH/EPERM
			}
		}
		if (pid && process.platform !== "win32") {
			try {
				process.kill(-pid, sig);
				return;
			} catch {
				// fall back to direct child kill
			}
		}
		try {
			child.kill(sig);
		} catch {
			// ignore
		}
	};

	send("SIGTERM");
	const timer = setTimeout(() => {
		if (child.exitCode === null && child.signalCode === null) {
			send("SIGKILL");
		}
	}, graceMs);
	timer.unref();
}

/**
 * Pattern A: Execute a single autonomous headless `agy` turn (`--output-format stream-json`),
 * streaming the prompt over `stdin` (avoiding `MAX_ARG_STRLEN`) and returning structured output
 * plus `conversationId` for `--conversation <uuid>` resume on subsequent turns.
 */
export async function runAgyTurn(options: RunAgyTurnOptions): Promise<RunAgyTurnResult> {
	if (options.signal?.aborted) {
		return {
			text: "",
			conversationId: options.conversationId ?? "",
			status: "CANCELED",
			error: "Request was aborted before launch",
			exitCode: null,
			timedOut: false,
			aborted: true,
			events: [],
		};
	}

	const agyArgs: string[] = [
		...resolveAgyModelFlags(options.model, options.effort, options.discoveredModels),
		"--output-format",
		"stream-json",
	];
	if (options.skipPermissions !== false) {
		agyArgs.push("--dangerously-skip-permissions");
	}
	if (options.disableSlashCommands) {
		agyArgs.push("--disable-slash-commands");
	}
	if (options.agent) {
		agyArgs.push("--agent", options.agent);
	}
	if (options.conversationId && isValidUuid(options.conversationId)) {
		agyArgs.push("--conversation", options.conversationId.trim());
	}
	if (options.jsonSchema) {
		agyArgs.push("--json-schema", options.jsonSchema);
	}
	if (options.extraArgs?.length) {
		agyArgs.push(...options.extraArgs);
	}

	const invocation = resolveAgyInvocation(agyArgs, {
		commandPrefix: options.commandPrefix,
		appDataDir: options.appDataDir,
		env: options.env,
	});
	if (!invocation) {
		throw new Error("agy binary not found (set AGY_BIN, AGY_CMD, or install agy on PATH)");
	}

	const env = buildAgyEnv(options.env ?? process.env, options.extraEnv);
	const child = spawn(invocation.command, invocation.args, {
		cwd: options.cwd ?? process.cwd(),
		env,
		stdio: "pipe",
		detached: process.platform !== "win32",
	});

	const events: AgyStreamEvent[] = [];
	const accumulator = new AgyTurnAccumulator(
		{
			onEvent: (ev) => {
				events.push(ev);
				options.onEvent?.(ev);
			},
			onTextDelta: options.onTextDelta,
			onTextReset: options.onTextReset,
			onToolStep: options.onToolStep,
		},
		options.conversationId ?? "",
	);

	let stderr = "";
	let timedOut = false;
	let aborted = false;
	let traceWriteChain = Promise.resolve();

	const appendTrace = (rec: Record<string, unknown>) => {
		if (!options.traceFile) return;
		const line = JSON.stringify({ ts: new Date().toISOString(), ...rec }) + "\n";
		traceWriteChain = traceWriteChain.then(() => appendFile(options.traceFile!, line, "utf8")).catch(() => {});
	};

	const onAbort = () => {
		aborted = true;
		killProcessGroup(child);
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });

	let timeoutTimer: NodeJS.Timeout | undefined;
	if (options.timeoutMs && options.timeoutMs > 0) {
		timeoutTimer = setTimeout(() => {
			timedOut = true;
			killProcessGroup(child);
		}, options.timeoutMs);
		timeoutTimer.unref();
	}

	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-65_536);
	});
	child.stdin.on("error", () => {
		// Ignore EPIPE if child exits before reading full stdin
	});

	// Feed prompt via stdin and close stdin so one-shot turn executes immediately
	const payload = options.prompt.endsWith("\n") ? options.prompt : `${options.prompt}\n`;
	child.stdin.end(payload, "utf8");

	const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
	rl.on("line", (line) => {
		const ev = parseAgyStreamLine(line);
		if (!ev) return;
		accumulator.handleEvent(ev);
		appendTrace({ event: ev });
	});

	const exitCode = await new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => resolve(code));
	}).finally(() => {
		rl.close();
		clearTimeout(timeoutTimer);
		options.signal?.removeEventListener("abort", onAbort);
	});

	await traceWriteChain;
	const snap = accumulator.snapshot();
	const cleanStderr = cleanCliOutput(stderr).trim();

	let status = snap.status;
	let error = snap.error;
	if (aborted) {
		status = "CANCELED";
		error ??= "Turn aborted";
	} else if (timedOut) {
		status = "TIMEOUT";
		error ??= `Turn timed out after ${options.timeoutMs}ms`;
	} else if (!snap.finished) {
		status = exitCode === 0 ? "SUCCESS" : "ERROR";
		if (exitCode !== 0) {
			error ??= cleanStderr ? `agy exited (${exitCode}): ${cleanStderr.slice(-400)}` : `agy exited with code ${exitCode}`;
		}
	}

	return {
		text: snap.text,
		conversationId: snap.conversationId,
		status,
		...(error ? { error } : {}),
		...(snap.usage ? { usage: snap.usage } : {}),
		exitCode,
		timedOut,
		aborted,
		events,
	};
}
