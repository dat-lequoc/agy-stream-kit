"""NDJSON parser and retry-safe turn accumulator for `agy --output-format stream-json`."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
import json
import re
from typing import Any

_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)


def is_valid_uuid(value: str) -> bool:
    return bool(_UUID_RE.match(value.strip()))


def format_agy_user_event(content: str) -> str:
    """Format one user turn for `agy --input-format stream-json`."""
    return json.dumps({"event": "user", "message": {"content": content}}, ensure_ascii=False)


@dataclass(slots=True)
class AgyUsage:
    input_tokens: int = 0
    output_tokens: int = 0
    thinking_tokens: int = 0
    cache_read_tokens: int = 0
    total_tokens: int = 0


@dataclass(slots=True)
class AgyStreamEvent:
    type: str  # "init" | "agent_delta" | "tool_step" | "retry_discard" | "result"
    conversation_id: str = ""
    model: str | None = None
    step_index: int = -1
    state: str = ""
    text_delta: str = ""
    tool_name: str = ""
    mcp_server: str | None = None
    mcp_tool: str | None = None
    parameters: dict[str, Any] = field(default_factory=dict)
    status: str = ""
    response: str = ""
    error: str | None = None
    usage: AgyUsage | None = None


def _parse_usage(raw: Any) -> AgyUsage | None:
    if not isinstance(raw, dict):
        return None
    in_t = int(raw.get("input_tokens") or 0)
    out_t = int(raw.get("output_tokens") or 0)
    think_t = int(raw.get("thinking_tokens") or 0)
    cache_t = int(raw.get("cache_read_tokens") or 0)
    tot_t = int(raw.get("total_tokens") or 0) or (in_t + out_t)
    if in_t == 0 and out_t == 0 and think_t == 0 and cache_t == 0 and tot_t == 0:
        return None
    return AgyUsage(
        input_tokens=in_t,
        output_tokens=out_t,
        thinking_tokens=think_t,
        cache_read_tokens=cache_t,
        total_tokens=tot_t,
    )


def _extract_cid(obj: dict[str, Any], nested: dict[str, Any] | None = None) -> str:
    for src in (obj, nested or {}):
        val = src.get("conversation_id") or src.get("conversationId")
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def parse_agy_stream_line(line: str) -> AgyStreamEvent | None:
    """Parse one NDJSON line emitted by `agy --output-format stream-json`."""
    trimmed = line.strip()
    if not trimmed.startswith("{"):
        return None
    try:
        obj = json.loads(trimmed)
    except json.JSONDecodeError:
        return None
    if not isinstance(obj, dict):
        return None

    event_kind = str(obj.get("event") or "")

    if event_kind == "init":
        init = obj.get("init") if isinstance(obj.get("init"), dict) else {}
        return AgyStreamEvent(
            type="init",
            conversation_id=_extract_cid(obj, init),
            model=str(init["model"]) if isinstance(init.get("model"), str) else None,
        )

    if event_kind == "step_update" and isinstance(obj.get("step_update"), dict):
        su = obj["step_update"]
        step_type = str(su.get("step_type") or "")
        step_index = int(su["step_index"]) if isinstance(su.get("step_index"), int) else -1
        state = str(su.get("state") or "")
        cid = _extract_cid(obj, su)

        if step_type == "agent_response":
            return AgyStreamEvent(
                type="agent_delta",
                conversation_id=cid,
                step_index=step_index,
                state=state,
                text_delta=str(su.get("text_delta") or ""),
                usage=_parse_usage(su.get("usage")),
            )

        if step_type == "tool":
            tool_info = su.get("tool_info") if isinstance(su.get("tool_info"), dict) else {}
            params = tool_info.get("parameters") if isinstance(tool_info.get("parameters"), dict) else {}
            err_obj = tool_info.get("error") if isinstance(tool_info.get("error"), dict) else None
            mcp_server = params.get("ServerName") if isinstance(params.get("ServerName"), str) else None
            mcp_tool = params.get("ToolName") if isinstance(params.get("ToolName"), str) else None
            mcp_args = params.get("Arguments") if isinstance(params.get("Arguments"), dict) else None
            tname = str(su.get("tool_name") or tool_info.get("name") or "tool")
            err_msg = str(err_obj["message"]) if err_obj and isinstance(err_obj.get("message"), str) else None
            return AgyStreamEvent(
                type="tool_step",
                conversation_id=cid,
                step_index=step_index,
                state=state,
                tool_name=tname,
                mcp_server=mcp_server,
                mcp_tool=mcp_tool,
                parameters=mcp_args if mcp_args is not None else dict(params),
                error=err_msg,
            )

        err_msg = str(su.get("error_message") or "").strip() or None
        if (
            step_type in ("error", "error_message")
            or err_msg is not None
            or "ERROR" in state.upper()
        ):
            return AgyStreamEvent(
                type="retry_discard",
                conversation_id=cid,
                step_index=step_index,
                error=err_msg,
            )
        return None

    if event_kind == "result" and isinstance(obj.get("result"), dict):
        res = obj["result"]
        err_s = str(res.get("error") or "").strip() or None
        return AgyStreamEvent(
            type="result",
            conversation_id=_extract_cid(obj, res),
            status=str(res.get("status") or "ERROR"),
            response=str(res.get("response") or ""),
            error=err_s,
            usage=_parse_usage(res.get("usage")),
        )

    if isinstance(obj.get("status"), str) and isinstance(obj.get("error"), str):
        return AgyStreamEvent(
            type="result",
            conversation_id=_extract_cid(obj),
            status=obj["status"],
            response=str(obj.get("response") or ""),
            error=obj["error"].strip() or None,
            usage=_parse_usage(obj.get("usage")),
        )

    return None


def _is_error_state(state: str) -> bool:
    u = state.upper()
    return "ERROR" in u or "FAIL" in u or "CANCEL" in u


def _is_done_state(state: str) -> bool:
    u = state.upper()
    return u in ("DONE", "STATE_DONE")


class AgyTurnAccumulator:
    """Accumulate `agy` stream events with retry draft rollback and `result.response` fallback."""

    def __init__(
        self,
        *,
        initial_conversation_id: str = "",
        on_event: Callable[[AgyStreamEvent], None] | None = None,
        on_text_delta: Callable[[str], None] | None = None,
        on_text_reset: Callable[[str], None] | None = None,
        on_tool_step: Callable[[AgyStreamEvent], None] | None = None,
    ) -> None:
        self._blocks: list[str] = []
        self._active_block_idx: int | None = None
        self._active_step_index: int | None = None
        self._active_step_done = False
        self._saw_tool_since_last_agent = False
        self._saw_step_usage = False
        self.conversation_id = initial_conversation_id
        self.status = "PENDING"
        self.error: str | None = None
        self.usage: AgyUsage | None = None
        self.finished = False
        self._on_event = on_event
        self._on_text_delta = on_text_delta
        self._on_text_reset = on_text_reset
        self._on_tool_step = on_tool_step

    @property
    def text(self) -> str:
        return "".join(b for b in self._blocks if b)

    def _append_delta(self, delta: str) -> None:
        if not delta:
            return
        if self._active_block_idx is None:
            self._active_block_idx = len(self._blocks)
            self._blocks.append("")
        self._blocks[self._active_block_idx] += delta
        if self._on_text_delta:
            self._on_text_delta(delta)

    def _discard_last_block(self) -> None:
        if self._active_block_idx is not None:
            self._blocks[self._active_block_idx] = ""
            if self._on_text_reset:
                self._on_text_reset(self.text)
        elif self._blocks and not self._saw_tool_since_last_agent:
            self._blocks[-1] = ""
            self._active_block_idx = len(self._blocks) - 1
            if self._on_text_reset:
                self._on_text_reset(self.text)
        self._active_step_index = None
        self._active_step_done = False

    def _apply_usage(self, usage: AgyUsage, *, from_step: bool) -> None:
        if from_step:
            self._saw_step_usage = True
        elif self._saw_step_usage:
            return
        self.usage = usage

    def handle_event(self, event: AgyStreamEvent) -> None:
        if self._on_event:
            self._on_event(event)
        if self.finished:
            return
        if event.conversation_id:
            self.conversation_id = event.conversation_id

        if event.type == "init":
            return

        if event.type == "agent_delta":
            if _is_error_state(event.state):
                if self._active_step_index is None or event.step_index == self._active_step_index:
                    self._discard_last_block()
                return
            if self._active_step_index is not None and event.step_index != self._active_step_index:
                if not self._active_step_done or not self._saw_tool_since_last_agent:
                    self._discard_last_block()
                else:
                    self._active_block_idx = None
            self._active_step_index = event.step_index
            self._active_step_done = False
            self._saw_tool_since_last_agent = False
            if event.text_delta:
                self._append_delta(event.text_delta)
            if event.usage is not None:
                self._apply_usage(event.usage, from_step=True)
            if _is_done_state(event.state):
                self._active_step_done = True
                self._active_block_idx = None
            return

        if event.type == "retry_discard":
            self._discard_last_block()
            return

        if event.type == "tool_step":
            self._active_block_idx = None
            self._saw_tool_since_last_agent = True
            self._active_step_index = None
            self._active_step_done = True
            if self._on_tool_step:
                self._on_tool_step(event)
            return

        if event.type == "result":
            self._active_block_idx = None
            self._blocks = [b for b in self._blocks if b]
            if event.usage is not None:
                self._apply_usage(event.usage, from_step=False)
            self.status = event.status
            self.error = event.error
            if event.status.upper() == "SUCCESS" and not self._blocks and event.response:
                self._append_delta(event.response)
            self.finished = True
