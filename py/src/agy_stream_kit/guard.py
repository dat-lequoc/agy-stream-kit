"""Guard against `agy --input-format stream-json`'s 192 KB single-message tail truncation."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
import re

AGY_HARD_MESSAGE_CAP_BYTES = 192_000
AGY_MAX_INLINE_PROMPT_BYTES = 170_000


def staged_context_placeholder(staged_id: str) -> str:
    return f"__AGY_STAGED_{staged_id}__"


@dataclass(slots=True)
class TranscriptBlock:
    text: str
    label: str = ""
    pinned: bool = False
    offloadable: bool = False
    never_offload: bool = False


@dataclass(slots=True)
class GuardedPromptResult:
    prompt_text: str
    byte_length: int
    truncated: bool
    staged_files: dict[str, str] = field(default_factory=dict)


def _byte_len(text: str) -> int:
    return len(text.encode("utf-8"))


def _slice_tail_utf8_safe(text: str, max_bytes: int) -> str:
    if max_bytes <= 0:
        return ""
    if _byte_len(text) <= max_bytes:
        return text
    start = max(0, len(text) - max_bytes)
    while start < len(text) and _byte_len(text[start:]) > max_bytes:
        excess = _byte_len(text[start:]) - max_bytes
        start += max(256, (excess + 1) // 2)
    return text[min(start, len(text)) :]


def _compact_with_notice(body: str, head_chars: int, tail_chars: int, ref: str, source_label: str) -> str:
    if len(body) <= head_chars + tail_chars + 200:
        return body
    omitted = len(body) - head_chars - tail_chars
    lines = body.count("\n") + 1
    return (
        f"{body[:head_chars]}\n\n"
        f'[... {omitted} chars omitted inline from {lines}-line {source_label} — full text staged at "{ref}" '
        f"(call read_file with StartLine/EndLine only if needed) ...]\n\n"
        f"{body[-tail_chars:]}"
    )


def budget_prompt_blocks(
    blocks: Sequence[TranscriptBlock],
    *,
    max_bytes: int = AGY_MAX_INLINE_PROMPT_BYTES,
    pinned_prefix_max_bytes: int | None = None,
    offload_threshold_bytes: int = 4_000,
    preview_head_chars: int = 1_200,
    preview_tail_chars: int = 600,
    placeholder: Callable[[str], str] = staged_context_placeholder,
) -> GuardedPromptResult:
    """Budget transcript/context blocks below `max_bytes`, preserving pinned anchors + verbatim tail."""
    pin_budget = pinned_prefix_max_bytes if pinned_prefix_max_bytes is not None else min(28_000, max_bytes // 5)
    staged: dict[str, str] = {}
    rendered: list[tuple[int, str, bool]] = []
    full_parts: list[str] = []

    for idx, blk in enumerate(blocks):
        full = f"{blk.label}\n{blk.text}" if blk.label else blk.text
        full_parts.append(full)
        if blk.offloadable and not blk.never_offload and _byte_len(blk.text) > offload_threshold_bytes:
            safe = re.sub(r"[^a-zA-Z0-9_-]", "_", blk.label or f"block-{idx + 1}")[:32] or "block"
            staged_id = f"offload-{len(staged) + 1}-{safe}"
            staged[staged_id] = blk.text
            preview = _compact_with_notice(
                blk.text, preview_head_chars, preview_tail_chars, placeholder(staged_id), blk.label or "block"
            )
            rendered.append((idx, f"{blk.label}\n{preview}" if blk.label else preview, blk.pinned))
        else:
            rendered.append((idx, full, blk.pinned))

    prompt_text = "\n\n".join(text for _, text, _ in rendered)
    if _byte_len(prompt_text) <= max_bytes:
        return GuardedPromptResult(
            prompt_text=prompt_text,
            byte_length=_byte_len(prompt_text),
            truncated=bool(staged),
            staged_files=staged,
        )

    full_tx = "\n\n".join(full_parts)
    staged["full-transcript"] = full_tx
    total_lines = full_tx.count("\n") + 1
    banner = (
        f"[Earlier middle turns omitted inline to stay within agy's 192 KB single-message cap — "
        f'complete {total_lines}-line transcript staged at "{placeholder("full-transcript")}". '
        f"The most recent turns follow verbatim:]"
    )

    chosen_pinned: list[tuple[int, str]] = []
    pinned_bytes = 0
    for idx, text, pinned in rendered:
        if not pinned:
            continue
        cost = _byte_len(text) + 2
        if pinned_bytes + cost <= pin_budget:
            chosen_pinned.append((idx, text))
            pinned_bytes += cost

    tail_budget = max(1_024, max_bytes - pinned_bytes - _byte_len(banner) - 16)
    tail_blocks: list[tuple[int, str]] = []
    used_tail = 0

    for idx, text, _ in reversed(rendered):
        cost = _byte_len(text) + (2 if tail_blocks else 0)
        if used_tail + cost > tail_budget:
            if not tail_blocks:
                notice = f'[... earlier part of final block in "{placeholder("full-transcript")}" ...]\n'
                tail_blocks.insert(0, (idx, notice + _slice_tail_utf8_safe(text, max(256, tail_budget - _byte_len(notice)))))
            break
        tail_blocks.insert(0, (idx, text))
        used_tail += cost

    tail_indices = {idx for idx, _ in tail_blocks}
    dedup_prefix = [text for idx, text in chosen_pinned if idx not in tail_indices]
    prompt_text = "\n\n".join([*dedup_prefix, banner, *(text for _, text in tail_blocks)])
    return GuardedPromptResult(
        prompt_text=prompt_text,
        byte_length=_byte_len(prompt_text),
        truncated=True,
        staged_files=staged,
    )


def guard_inline_prompt(
    prompt_text: str,
    *,
    max_bytes: int = AGY_MAX_INLINE_PROMPT_BYTES,
    placeholder: Callable[[str], str] = staged_context_placeholder,
) -> GuardedPromptResult:
    """Guard a single user prompt string below `max_bytes`, preserving head + tail."""
    cur_len = _byte_len(prompt_text)
    if cur_len <= max_bytes:
        return GuardedPromptResult(prompt_text=prompt_text, byte_length=cur_len, truncated=False, staged_files={})
    staged = {"user-input": prompt_text}
    head = prompt_text[: max_bytes // 4]
    tail = _slice_tail_utf8_safe(prompt_text, int(max_bytes * 0.65))
    compacted = (
        f"{head}\n\n"
        f'[... middle omitted to stay below agy\'s 192 KB cap — full input staged at "{placeholder("user-input")}" ...]\n\n'
        f"{tail}"
    )
    return GuardedPromptResult(
        prompt_text=compacted,
        byte_length=_byte_len(compacted),
        truncated=True,
        staged_files=staged,
    )
