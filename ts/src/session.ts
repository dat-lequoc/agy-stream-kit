import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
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
	formatAgyUserEvent,
	isValidUuid,
	parseAgyStreamLine,
	type AgyStreamEvent,
	type AgyTurnCallbacks,
	type AgyUsage,
} from "./events.ts";
import { AGY_MAX_INLINE_PROMPT_BYTES, guardInlinePrompt } from "./guard.ts";
import {
	createAgyToolWorkspace,
	type AgyToolWorkspace,
	type HostToolCall,
	type HostToolResult,
	type HostToolSpec,
	type StagedImage,
} from "./mcp-bridge.ts";
import { killProcessGroup } from "./runner.ts";

export interface AgySessionOptions {
	systemPrompt?: string;
	tools?: readonly HostToolSpec[];
	onToolCall?: (call: HostToolCall) => Promise<HostToolResult> | HostToolResult;
	onPendingToolCall?: (call: HostToolCall) => void;
	/** Use an isolated locked-down temp workspace with custom `agent.md` + `PreToolUse` hooks (default true). */
	lockdownWorkspace?: boolean;
	cwd?: string;
	agentName?: string;
	mcpServerName?: string;
	model?: string;
	effort?: AgyEffort;
	discoveredModels?: readonly DiscoveredAgyModel[];
	conversationId?: string;
	commandPrefix?: string[];
	appDataDir?: string;
	env?: NodeJS.ProcessEnv;
	extraEnv?: Record<string, string>;
	extraArgs?: string[];
	/** Automatically respawn with `--conversation <uuid>` if child exited between turns (default true). */
	autoResumeOnExit?: boolean;
}

export interface AgySessionSendOptions extends AgyTurnCallbacks {
	images?: ReadonlyMap<string, StagedImage>;
	contextFiles?: ReadonlyMap<string, string>;
	maxInlineBytes?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface AgySessionTurnResult {
	text: string;
	conversationId: string;
	status: string;
	error?: string;
	usage?: AgyUsage;
	events: AgyStreamEvent[];
}

interface ActiveTurn {
	accumulator: AgyTurnAccumulator;
	events: AgyStreamEvent[];
	resolve: (result: AgySessionTurnResult) => void;
	reject: (error: Error) => void;
	cleanup: () => void;
}

/**
 * Pattern B: Long-lived bidirectional `agy --input-format stream-json --output-format stream-json`
 * session keeping `stdin` open across turns with warm KV cache and optional Unix-socket MCP tools.
 */
export class AgySession {
	private readonly options: AgySessionOptions;
	private workspace: AgyToolWorkspace | null = null;
	private child: ChildProcessWithoutNullStreams | null = null;
	private rl: Interface | null = null;
	private stderr = "";
	private activeTurn: ActiveTurn | null = null;
	private conversationId: string;
	private closed = false;

	private constructor(options: AgySessionOptions, workspace: AgyToolWorkspace | null) {
		this.options = options;
		this.workspace = workspace;
		this.conversationId = options.conversationId ?? "";
	}

	static async start(options: AgySessionOptions = {}): Promise<AgySession> {
		const useLockdown = options.lockdownWorkspace !== false;
		const workspace = useLockdown
			? await createAgyToolWorkspace({
					agentName: options.agentName,
					mcpServerName: options.mcpServerName,
					systemPrompt: options.systemPrompt ?? "You are a helpful assistant.",
					tools: options.tools,
					onToolCall: options.onToolCall,
					onPendingToolCall: options.onPendingToolCall,
				})
			: null;

		const session = new AgySession(options, workspace);
		session.spawnChild();
		return session;
	}

	getConversationId(): string {
		return this.conversationId;
	}

	isAlive(): boolean {
		return !this.closed && this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
	}

	resolveToolCall(callId: string, result: HostToolResult): boolean {
		return this.workspace?.resolveToolCall(callId, result) ?? false;
	}

	getPendingToolCalls(): HostToolCall[] {
		return this.workspace?.getPendingToolCalls() ?? [];
	}

	private spawnChild(): void {
		const args: string[] = [];
		if (this.workspace) {
			args.push("--agent", this.workspace.agentName);
		} else if (this.options.agentName) {
			args.push("--agent", this.options.agentName);
		}
		args.push(
			...resolveAgyModelFlags(this.options.model, this.options.effort, this.options.discoveredModels),
		);
		if (this.conversationId && isValidUuid(this.conversationId)) {
			args.push("--conversation", this.conversationId);
		}
		args.push(
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--disable-slash-commands",
			"--dangerously-skip-permissions",
		);
		if (this.options.extraArgs?.length) {
			args.push(...this.options.extraArgs);
		}

		const invocation = resolveAgyInvocation(args, {
			commandPrefix: this.options.commandPrefix,
			appDataDir: this.options.appDataDir,
			env: this.options.env,
		});
		if (!invocation) {
			throw new Error("agy binary not found (set AGY_BIN, AGY_CMD, or install agy on PATH)");
		}

		this.stderr = "";
		const child = spawn(invocation.command, invocation.args, {
			cwd: this.workspace?.cwd ?? this.options.cwd ?? process.cwd(),
			env: buildAgyEnv(this.options.env ?? process.env, this.options.extraEnv),
			stdio: "pipe",
			detached: process.platform !== "win32",
		});
		this.child = child;

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-65_536);
		});
		child.stdin.on("error", () => {
			// Ignore EPIPE when child exits
		});

		const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
		this.rl = rl;
		rl.on("line", (line) => this.handleLine(line));

		child.once("error", (err) => {
			this.handleChildExit(err.message);
		});
		child.once("close", (code) => {
			const detail = cleanCliOutput(this.stderr).trim();
			const msg = detail
				? `agy exited (${code ?? "signal"}): ${detail.slice(-400)}`
				: `agy exited with code ${code}`;
			this.handleChildExit(msg);
		});
	}

	private handleLine(line: string): void {
		const ev = parseAgyStreamLine(line);
		if (!ev) return;

		if ("conversationId" in ev && ev.conversationId) {
			this.conversationId = ev.conversationId;
		}
		const active = this.activeTurn;
		if (!active) return;

		active.events.push(ev);
		active.accumulator.handleEvent(ev);

		const snap = active.accumulator.snapshot();
		if (snap.finished) {
			this.activeTurn = null;
			active.cleanup();
			active.resolve({
				text: snap.text,
				conversationId: snap.conversationId || this.conversationId,
				status: snap.status,
				...(snap.error ? { error: snap.error } : {}),
				...(snap.usage ? { usage: snap.usage } : {}),
				events: active.events,
			});
		}
	}

	private handleChildExit(message: string): void {
		this.rl?.close();
		this.rl = null;
		this.child = null;
		const active = this.activeTurn;
		if (active) {
			this.activeTurn = null;
			active.cleanup();
			active.reject(new Error(message));
		}
	}

	/**
	 * Send one user turn over the open `stream-json` stdin pipe and await its `result`.
	 * Automatically guards against `agy`'s 192 KB single-message tail truncation.
	 */
	async send(prompt: string, options: AgySessionSendOptions = {}): Promise<AgySessionTurnResult> {
		if (this.closed) {
			throw new Error("AgySession is closed");
		}
		if (this.activeTurn) {
			throw new Error("AgySession already has an in-flight turn");
		}
		if (!this.isAlive()) {
			if (this.options.autoResumeOnExit !== false) {
				this.spawnChild();
			} else {
				throw new Error("agy process is not running");
			}
		}

		const guarded = guardInlinePrompt(prompt, {
			maxBytes: options.maxInlineBytes ?? AGY_MAX_INLINE_PROMPT_BYTES,
		});

		const mergedContext = new Map<string, string>(options.contextFiles ?? []);
		for (const [k, v] of guarded.stagedFiles) {
			mergedContext.set(k, v);
		}
		if (this.workspace && (options.images?.size || mergedContext.size)) {
			await this.workspace.stageTurnInputs(options.images, mergedContext);
		}
		const finalPrompt = this.workspace
			? this.workspace.resolvePlaceholders(guarded.promptText)
			: guarded.promptText;

		const child = this.child!;
		const events: AgyStreamEvent[] = [];
		const accumulator = new AgyTurnAccumulator(
			{
				onEvent: options.onEvent,
				onTextDelta: options.onTextDelta,
				onTextReset: options.onTextReset,
				onToolStep: options.onToolStep,
			},
			this.conversationId,
		);

		return new Promise<AgySessionTurnResult>((resolve, reject) => {
			let timer: NodeJS.Timeout | undefined;
			const onAbort = () => {
				if (this.activeTurn?.resolve === resolve) {
					this.activeTurn = null;
					cleanup();
					this.killChildOnly();
					reject(new Error("Turn aborted"));
				}
			};
			const cleanup = () => {
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
			};

			if (options.signal?.aborted) {
				reject(new Error("Turn aborted"));
				return;
			}
			options.signal?.addEventListener("abort", onAbort, { once: true });

			if (options.timeoutMs && options.timeoutMs > 0) {
				timer = setTimeout(() => {
					if (this.activeTurn?.resolve === resolve) {
						this.activeTurn = null;
						cleanup();
						this.killChildOnly();
						reject(new Error(`Turn timed out after ${options.timeoutMs}ms`));
					}
				}, options.timeoutMs);
				timer.unref();
			}

			this.activeTurn = { accumulator, events, resolve, reject, cleanup };
			try {
				child.stdin.write(`${formatAgyUserEvent(finalPrompt)}\n`, "utf8");
			} catch (err) {
				this.activeTurn = null;
				cleanup();
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	private killChildOnly(): void {
		const child = this.child;
		if (!child) return;
		try {
			child.stdin.end();
		} catch {
			// ignore
		}
		const agyPid = this.workspace?.getAgyPid();
		killProcessGroup(child, { extraPids: agyPid ? [agyPid] : [] });
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (this.activeTurn) {
			const active = this.activeTurn;
			this.activeTurn = null;
			active.cleanup();
			active.reject(new Error("AgySession closed"));
		}
		this.killChildOnly();
		this.rl?.close();
		this.rl = null;
		this.child = null;
		if (this.workspace) {
			await this.workspace.close();
			this.workspace = null;
		}
	}
}

export interface AgySessionPoolOptions {
	maxSessions?: number;
	idleTimeoutMs?: number;
}

/**
 * LRU pool for keeping warm `AgySession` processes parked between user turns
 * (maximizing KV prompt-cache reuse while bounding memory and idle lifetime).
 */
export class AgySessionPool {
	private readonly maxSessions: number;
	private readonly idleTimeoutMs: number;
	private readonly entries = new Map<string, { session: AgySession; timer: NodeJS.Timeout }>();

	constructor(options: AgySessionPoolOptions = {}) {
		this.maxSessions = Math.max(1, options.maxSessions ?? 8);
		this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? 6 * 60 * 60_000);
	}

	get size(): number {
		return this.entries.size;
	}

	get(key: string): AgySession | undefined {
		const entry = this.entries.get(key);
		if (!entry) return undefined;
		if (!entry.session.isAlive()) {
			void this.delete(key);
			return undefined;
		}
		// Refresh LRU order & idle timer
		clearTimeout(entry.timer);
		this.entries.delete(key);
		const timer = this.makeTimer(key, entry.session);
		this.entries.set(key, { session: entry.session, timer });
		return entry.session;
	}

	async set(key: string, session: AgySession): Promise<void> {
		const prev = this.entries.get(key);
		if (prev) {
			clearTimeout(prev.timer);
			this.entries.delete(key);
			if (prev.session !== session) await prev.session.close();
		}
		while (this.entries.size >= this.maxSessions) {
			const oldestKey = this.entries.keys().next().value;
			if (!oldestKey) break;
			await this.delete(oldestKey);
		}
		const timer = this.makeTimer(key, session);
		this.entries.set(key, { session, timer });
	}

	async delete(key: string): Promise<void> {
		const entry = this.entries.get(key);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.entries.delete(key);
		await entry.session.close();
	}

	async closeAll(): Promise<void> {
		const keys = [...this.entries.keys()];
		await Promise.all(keys.map((k) => this.delete(k)));
	}

	private makeTimer(key: string, session: AgySession): NodeJS.Timeout {
		const timer = setTimeout(() => {
			if (this.entries.get(key)?.session === session) {
				void this.delete(key);
			}
		}, this.idleTimeoutMs);
		timer.unref();
		return timer;
	}
}
