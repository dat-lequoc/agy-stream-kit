/**
 * `agy --input-format stream-json` enforces a hard 192,000-byte per-message
 * cap on `event: "user"` content and truncates FROM THE END (`<truncated N bytes>`),
 * which silently drops the latest turns or tool results on large payloads.
 *
 * This guard keeps inline prompts comfortably under that cliff while preserving
 * pinned head anchors + verbatim trailing turns and staging overflow to files.
 */
export const AGY_HARD_MESSAGE_CAP_BYTES = 192_000;
export const AGY_MAX_INLINE_PROMPT_BYTES = 170_000;

export interface TranscriptBlock {
	/** Label describing the block (e.g. `user`, `assistant`, `tool:read`). */
	label?: string;
	text: string;
	/** Pinned blocks (e.g. opening goal, active plan) stay at the top if middle turns are omitted. */
	pinned?: boolean;
	/** Offload this block individually if it exceeds `offloadThresholdBytes`. */
	offloadable?: boolean;
	/** Never offload even if large (e.g. final user answer or interactive widget output). */
	neverOffload?: boolean;
}

export interface BudgetOptions {
	maxBytes?: number;
	pinnedPrefixMaxBytes?: number;
	offloadThresholdBytes?: number;
	previewHeadChars?: number;
	previewTailChars?: number;
	/** Placeholder formatter for staged file IDs (defaults to `__AGY_STAGED_<id>__`). */
	placeholder?: (stagedId: string) => string;
}

export interface GuardedPromptResult {
	promptText: string;
	byteLength: number;
	truncated: boolean;
	/** Map of `stagedId -> full UTF-8 content` to write into a staged context directory. */
	stagedFiles: Map<string, string>;
}

export function stagedContextPlaceholder(id: string): string {
	return `__AGY_STAGED_${id}__`;
}

function byteLen(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

function sliceTailUtf8Safe(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (byteLen(text) <= maxBytes) return text;
	let start = Math.max(0, text.length - maxBytes);
	while (start < text.length && byteLen(text.slice(start)) > maxBytes) {
		start += Math.max(256, Math.ceil((byteLen(text.slice(start)) - maxBytes) / 2));
	}
	return text.slice(Math.min(start, text.length));
}

function compactWithNotice(
	body: string,
	headChars: number,
	tailChars: number,
	ref: string,
	sourceLabel: string,
): string {
	if (body.length <= headChars + tailChars + 200) return body;
	const head = body.slice(0, headChars);
	const tail = body.slice(-tailChars);
	const omitted = body.length - headChars - tailChars;
	const lines = body.split("\n").length;
	return (
		`${head}\n\n` +
		`[... ${omitted} chars omitted inline from ${lines}-line ${sourceLabel} — full text staged at "${ref}" (call read_file with StartLine/EndLine only if needed) ...]\n\n` +
		tail
	);
}

/**
 * Budget a sequence of transcript/context blocks below `AGY_MAX_INLINE_PROMPT_BYTES`
 * without ever losing the tail of the conversation.
 */
export function budgetPromptBlocks(
	blocks: readonly TranscriptBlock[],
	options: BudgetOptions = {},
): GuardedPromptResult {
	const maxBytes = options.maxBytes ?? AGY_MAX_INLINE_PROMPT_BYTES;
	const pinnedPrefixMaxBytes = options.pinnedPrefixMaxBytes ?? Math.min(28_000, Math.floor(maxBytes * 0.2));
	const offloadThreshold = options.offloadThresholdBytes ?? 4_000;
	const headChars = options.previewHeadChars ?? 1_200;
	const tailChars = options.previewTailChars ?? 600;
	const placeholder = options.placeholder ?? stagedContextPlaceholder;

	const stagedFiles = new Map<string, string>();
	const rendered: Array<{ index: number; text: string; pinned: boolean }> = [];
	const fullParts: string[] = [];

	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i]!;
		const full = b.label ? `${b.label}\n${b.text}` : b.text;
		fullParts.push(full);

		if (b.offloadable && !b.neverOffload && byteLen(b.text) > offloadThreshold) {
			const safe = (b.label ?? `block-${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "block";
			const stagedId = `offload-${stagedFiles.size + 1}-${safe}`;
			stagedFiles.set(stagedId, b.text);
			const preview = compactWithNotice(b.text, headChars, tailChars, placeholder(stagedId), b.label ?? "block");
			rendered.push({ index: i, text: b.label ? `${b.label}\n${preview}` : preview, pinned: !!b.pinned });
		} else {
			rendered.push({ index: i, text: full, pinned: !!b.pinned });
		}
	}

	let promptText = rendered.map((r) => r.text).join("\n\n");
	if (byteLen(promptText) <= maxBytes) {
		return {
			promptText,
			byteLength: byteLen(promptText),
			truncated: stagedFiles.size > 0,
			stagedFiles,
		};
	}

	const fullTranscript = fullParts.join("\n\n");
	stagedFiles.set("full-transcript", fullTranscript);
	const totalLines = fullTranscript.split("\n").length;
	const banner =
		`[Earlier middle turns omitted inline to stay within agy's 192 KB single-message cap — ` +
		`complete ${totalLines}-line transcript staged at "${placeholder("full-transcript")}". ` +
		`The most recent turns follow verbatim:]`;

	const chosenPinned: typeof rendered = [];
	let pinnedBytes = 0;
	for (const r of rendered) {
		if (!r.pinned) continue;
		const cost = byteLen(r.text) + 2;
		if (pinnedBytes + cost <= pinnedPrefixMaxBytes) {
			chosenPinned.push(r);
			pinnedBytes += cost;
		}
	}

	const overhead = pinnedBytes + byteLen(banner) + 16;
	const tailBudget = Math.max(1_024, maxBytes - overhead);
	const tailBlocks: typeof rendered = [];
	let usedTailBytes = 0;

	for (let i = rendered.length - 1; i >= 0; i--) {
		const r = rendered[i]!;
		const cost = byteLen(r.text) + (tailBlocks.length > 0 ? 2 : 0);
		if (usedTailBytes + cost > tailBudget) {
			if (tailBlocks.length === 0) {
				const notice = `[... earlier part of final block in "${placeholder("full-transcript")}" ...]\n`;
				tailBlocks.unshift({
					index: r.index,
					text: notice + sliceTailUtf8Safe(r.text, Math.max(256, tailBudget - byteLen(notice))),
					pinned: false,
				});
			}
			break;
		}
		tailBlocks.unshift(r);
		usedTailBytes += cost;
	}

	const tailIndices = new Set(tailBlocks.map((b) => b.index));
	const dedupedPrefix = chosenPinned.filter((b) => !tailIndices.has(b.index)).map((b) => b.text);
	promptText = [...dedupedPrefix, banner, ...tailBlocks.map((b) => b.text)].join("\n\n");

	return {
		promptText,
		byteLength: byteLen(promptText),
		truncated: true,
		stagedFiles,
	};
}

/** Convenience guard for a single user prompt string. */
export function guardInlinePrompt(
	promptText: string,
	options: { maxBytes?: number; placeholder?: (id: string) => string } = {},
): GuardedPromptResult {
	const maxBytes = options.maxBytes ?? AGY_MAX_INLINE_PROMPT_BYTES;
	const stagedFiles = new Map<string, string>();
	if (byteLen(promptText) <= maxBytes) {
		return { promptText, byteLength: byteLen(promptText), truncated: false, stagedFiles };
	}
	const placeholder = options.placeholder ?? stagedContextPlaceholder;
	stagedFiles.set("user-input", promptText);
	const headBudget = Math.floor(maxBytes * 0.25);
	const tailBudget = Math.floor(maxBytes * 0.65);
	const head = promptText.slice(0, headBudget);
	const tail = sliceTailUtf8Safe(promptText, tailBudget);
	const compacted =
		`${head}\n\n` +
		`[... middle omitted to stay below agy's 192 KB cap — full input staged at "${placeholder("user-input")}" ...]\n\n` +
		tail;
	return {
		promptText: compacted,
		byteLength: byteLen(compacted),
		truncated: true,
		stagedFiles,
	};
}
