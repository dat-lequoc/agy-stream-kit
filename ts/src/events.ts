export interface AgyUsage {
	inputTokens: number;
	outputTokens: number;
	thinkingTokens: number;
	cacheReadTokens: number;
	totalTokens: number;
}

export type AgyStreamEvent =
	| {
			type: "init";
			conversationId: string;
			model?: string;
	  }
	| {
			type: "agentDelta";
			conversationId?: string;
			stepIndex: number;
			state: string;
			textDelta: string;
			usage?: AgyUsage;
	  }
	| {
			type: "toolStep";
			conversationId?: string;
			stepIndex: number;
			state: string;
			toolName: string;
			mcpServer?: string;
			mcpTool?: string;
			parameters?: Record<string, unknown>;
			errorMessage?: string;
	  }
	| {
			type: "retryDiscard";
			conversationId?: string;
			stepIndex: number;
			errorMessage?: string;
	  }
	| {
			type: "result";
			conversationId: string;
			status: string;
			response: string;
			error?: string;
			usage?: AgyUsage;
	  };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
	return UUID_RE.test(value.trim());
}

/** Format one user turn for `agy --input-format stream-json`. */
export function formatAgyUserEvent(content: string): string {
	return JSON.stringify({
		event: "user",
		message: { content },
	});
}

function parseUsage(raw: unknown): AgyUsage | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const u = raw as Record<string, unknown>;
	const inputTokens = Number(u.input_tokens ?? 0) || 0;
	const outputTokens = Number(u.output_tokens ?? 0) || 0;
	const thinkingTokens = Number(u.thinking_tokens ?? 0) || 0;
	const cacheReadTokens = Number(u.cache_read_tokens ?? 0) || 0;
	const totalTokens = Number(u.total_tokens ?? 0) || inputTokens + outputTokens;
	if (
		inputTokens === 0 &&
		outputTokens === 0 &&
		thinkingTokens === 0 &&
		cacheReadTokens === 0 &&
		totalTokens === 0
	) {
		return undefined;
	}
	return { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, totalTokens };
}

function extractConversationId(obj: Record<string, unknown>, nested?: Record<string, unknown>): string {
	const direct = obj.conversation_id ?? obj.conversationId;
	if (typeof direct === "string" && direct.trim()) return direct.trim();
	const sub = nested?.conversation_id ?? nested?.conversationId;
	if (typeof sub === "string" && sub.trim()) return sub.trim();
	return "";
}

/**
 * Parse a single NDJSON line emitted by `agy --output-format stream-json`.
 * Returns `null` for non-JSON lines or lifecycle steps (e.g. `user_input`, `checkpoint`).
 */
export function parseAgyStreamLine(line: string): AgyStreamEvent | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;

	const obj = parsed as Record<string, unknown>;
	const eventKind = typeof obj.event === "string" ? obj.event : "";

	if (eventKind === "init") {
		const init = (typeof obj.init === "object" && obj.init !== null ? obj.init : {}) as Record<string, unknown>;
		return {
			type: "init",
			conversationId: extractConversationId(obj, init),
			model: typeof init.model === "string" ? init.model : undefined,
		};
	}

	if (eventKind === "step_update" && typeof obj.step_update === "object" && obj.step_update !== null) {
		const su = obj.step_update as Record<string, unknown>;
		const stepType = typeof su.step_type === "string" ? su.step_type : "";
		const stepIndex = typeof su.step_index === "number" ? su.step_index : -1;
		const state = typeof su.state === "string" ? su.state : "";
		const conversationId = extractConversationId(obj, su) || undefined;

		if (stepType === "agent_response") {
			return {
				type: "agentDelta",
				conversationId,
				stepIndex,
				state,
				textDelta: typeof su.text_delta === "string" ? su.text_delta : "",
				usage: parseUsage(su.usage),
			};
		}

		if (stepType === "tool") {
			const toolName = typeof su.tool_name === "string" ? su.tool_name : "";
			const toolInfo = (typeof su.tool_info === "object" && su.tool_info !== null
				? su.tool_info
				: {}) as Record<string, unknown>;
			const params = (typeof toolInfo.parameters === "object" && toolInfo.parameters !== null
				? toolInfo.parameters
				: {}) as Record<string, unknown>;
			const errObj = (typeof toolInfo.error === "object" && toolInfo.error !== null
				? toolInfo.error
				: null) as Record<string, unknown> | null;
			const mcpServer = typeof params.ServerName === "string" ? params.ServerName : undefined;
			const mcpTool = typeof params.ToolName === "string" ? params.ToolName : undefined;
			const mcpArgs =
				typeof params.Arguments === "object" && params.Arguments !== null && !Array.isArray(params.Arguments)
					? (params.Arguments as Record<string, unknown>)
					: undefined;

			return {
				type: "toolStep",
				conversationId,
				stepIndex,
				state,
				toolName: toolName || (typeof toolInfo.name === "string" ? toolInfo.name : "tool"),
				mcpServer,
				mcpTool,
				parameters: mcpArgs ?? params,
				errorMessage: errObj && typeof errObj.message === "string" ? errObj.message : undefined,
			};
		}

		const errorMessage =
			typeof su.error_message === "string" && su.error_message.trim() ? su.error_message.trim() : undefined;
		if (
			stepType === "error" ||
			stepType === "error_message" ||
			errorMessage !== undefined ||
			state.toUpperCase().includes("ERROR")
		) {
			return {
				type: "retryDiscard",
				conversationId,
				stepIndex,
				errorMessage,
			};
		}

		return null;
	}

	if (eventKind === "result" && typeof obj.result === "object" && obj.result !== null) {
		const res = obj.result as Record<string, unknown>;
		return {
			type: "result",
			conversationId: extractConversationId(obj, res),
			status: typeof res.status === "string" ? res.status : "ERROR",
			response: typeof res.response === "string" ? res.response : "",
			error: typeof res.error === "string" && res.error.trim() ? res.error.trim() : undefined,
			usage: parseUsage(res.usage),
		};
	}

	// Single-line error envelope without an `event` wrapper (some early CLI validation failures)
	if (typeof obj.status === "string" && typeof obj.error === "string") {
		return {
			type: "result",
			conversationId: extractConversationId(obj),
			status: obj.status,
			response: typeof obj.response === "string" ? obj.response : "",
			error: obj.error.trim() || undefined,
			usage: parseUsage(obj.usage),
		};
	}

	return null;
}

export interface AgyTurnCallbacks {
	onEvent?: (event: AgyStreamEvent) => void;
	onTextDelta?: (delta: string) => void;
	/** Called if `agy` discarded and retried an incomplete text block. */
	onTextReset?: (fullTextSoFar: string) => void;
	onToolStep?: (event: Extract<AgyStreamEvent, { type: "toolStep" }>) => void;
}

export interface AgyTurnSnapshot {
	text: string;
	conversationId: string;
	status: string;
	error?: string;
	usage?: AgyUsage;
	finished: boolean;
}

function isErrorState(state: string): boolean {
	const u = state.toUpperCase();
	return u.includes("ERROR") || u.includes("FAIL") || u.includes("CANCEL");
}

function isDoneState(state: string): boolean {
	const u = state.toUpperCase();
	return u === "DONE" || u === "STATE_DONE";
}

/**
 * Stateful accumulator for a single `agy` turn that safely handles:
 * - Streaming `agent_response` text deltas
 * - Retry draft rollbacks (when `agy` retries a failed/incomplete step without an intervening tool)
 * - Short-turn fallback to `result.response` when no deltas arrived
 * - Conversation UUID and token usage extraction
 */
export class AgyTurnAccumulator {
	private blocks: string[] = [];
	private activeBlockIdx: number | null = null;
	private activeStepIndex: number | null = null;
	private activeStepDone = false;
	private sawToolSinceLastAgent = false;
	private sawStepUsage = false;
	private conversationId = "";
	private status = "PENDING";
	private error: string | undefined;
	private usage: AgyUsage | undefined;
	private finished = false;
	private readonly callbacks: AgyTurnCallbacks;

	constructor(callbacks: AgyTurnCallbacks = {}, initialConversationId = "") {
		this.callbacks = callbacks;
		this.conversationId = initialConversationId;
	}

	private appendDelta(delta: string): void {
		if (!delta) return;
		if (this.activeBlockIdx === null) {
			this.activeBlockIdx = this.blocks.length;
			this.blocks.push("");
		}
		this.blocks[this.activeBlockIdx] += delta;
		this.callbacks.onTextDelta?.(delta);
	}

	private discardLastBlock(): void {
		if (this.activeBlockIdx !== null) {
			this.blocks[this.activeBlockIdx] = "";
			this.callbacks.onTextReset?.(this.getText());
		} else if (this.blocks.length > 0 && !this.sawToolSinceLastAgent) {
			this.blocks[this.blocks.length - 1] = "";
			this.activeBlockIdx = this.blocks.length - 1;
			this.callbacks.onTextReset?.(this.getText());
		}
		this.activeStepIndex = null;
		this.activeStepDone = false;
	}

	private applyUsage(usage: AgyUsage, fromStep: boolean): void {
		if (fromStep) this.sawStepUsage = true;
		else if (this.sawStepUsage) return;
		this.usage = usage;
	}

	handleEvent(event: AgyStreamEvent): void {
		this.callbacks.onEvent?.(event);
		if (this.finished) return;

		if ("conversationId" in event && event.conversationId) {
			this.conversationId = event.conversationId;
		}

		switch (event.type) {
			case "init":
				return;

			case "agentDelta": {
				if (isErrorState(event.state)) {
					if (this.activeStepIndex === null || event.stepIndex === this.activeStepIndex) {
						this.discardLastBlock();
					}
					return;
				}
				if (this.activeStepIndex !== null && event.stepIndex !== this.activeStepIndex) {
					if (!this.activeStepDone || !this.sawToolSinceLastAgent) {
						this.discardLastBlock();
					} else {
						this.activeBlockIdx = null;
					}
				}
				this.activeStepIndex = event.stepIndex;
				this.activeStepDone = false;
				this.sawToolSinceLastAgent = false;
				if (event.textDelta) {
					this.appendDelta(event.textDelta);
				}
				if (event.usage) {
					this.applyUsage(event.usage, true);
				}
				if (isDoneState(event.state)) {
					this.activeStepDone = true;
					this.activeBlockIdx = null;
				}
				return;
			}

			case "retryDiscard": {
				this.discardLastBlock();
				return;
			}

			case "toolStep": {
				this.activeBlockIdx = null;
				this.sawToolSinceLastAgent = true;
				this.activeStepIndex = null;
				this.activeStepDone = true;
				this.callbacks.onToolStep?.(event);
				return;
			}

			case "result": {
				this.activeBlockIdx = null;
				this.blocks = this.blocks.filter((b) => b.length > 0);
				if (event.usage) {
					this.applyUsage(event.usage, false);
				}
				this.status = event.status;
				this.error = event.error;
				if (event.status.toUpperCase() === "SUCCESS" && this.blocks.length === 0 && event.response) {
					this.appendDelta(event.response);
				}
				this.finished = true;
				return;
			}
		}
	}

	getText(): string {
		return this.blocks.filter((b) => b.length > 0).join("");
	}

	snapshot(): AgyTurnSnapshot {
		return {
			text: this.getText(),
			conversationId: this.conversationId,
			status: this.status,
			...(this.error ? { error: this.error } : {}),
			...(this.usage ? { usage: this.usage } : {}),
			finished: this.finished,
		};
	}
}
