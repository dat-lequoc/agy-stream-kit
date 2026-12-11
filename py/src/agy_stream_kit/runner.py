"""Pattern A: Hardened one-shot headless `agy` runner (stdin prompt, PGID reaping, live NDJSON trace)."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import signal
import subprocess
import threading
from typing import Any

from .binary import (
    DiscoveredAgyModel,
    build_agy_env,
    clean_cli_output,
    resolve_agy_invocation,
    resolve_agy_model_flags,
)
from .events import (
    AgyStreamEvent,
    AgyTurnAccumulator,
    AgyUsage,
    is_valid_uuid,
    parse_agy_stream_line,
)


@dataclass(slots=True)
class RunAgyTurnResult:
    text: str
    conversation_id: str
    status: str
    exit_code: int | None
    timed_out: bool = False
    error: str | None = None
    usage: AgyUsage | None = None
    events: list[AgyStreamEvent] = field(default_factory=list)


def reap_process_group(proc: subprocess.Popen[str], *, grace_s: float = 2.0) -> bool:
    """Terminate and reap a `start_new_session=True` process group via `os.killpg`."""
    if proc.poll() is not None:
        return False
    pid = proc.pid
    if os.name == "posix":
        try:
            pgid = os.getpgid(pid)
            os.killpg(pgid, signal.SIGTERM)
        except ProcessLookupError:
            return False
        except PermissionError:
            proc.terminate()
        try:
            proc.wait(timeout=grace_s)
            return True
        except subprocess.TimeoutExpired:
            try:
                os.killpg(os.getpgid(pid), signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                proc.kill()
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
            return True

    proc.terminate()
    try:
        proc.wait(timeout=grace_s)
    except subprocess.TimeoutExpired:
        proc.kill()
    return True


def _utc_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def run_agy_turn(
    prompt: str,
    *,
    cwd: Path | str | None = None,
    model: str | None = None,
    effort: str | None = None,
    discovered_models: Sequence[DiscoveredAgyModel] = (),
    conversation_id: str = "",
    agent: str = "",
    json_schema: str = "",
    skip_permissions: bool = True,
    disable_slash_commands: bool = False,
    extra_args: Sequence[str] = (),
    command_prefix: Sequence[str] | None = None,
    app_data_dir: str = "",
    env: Mapping[str, str] | None = None,
    extra_env: Mapping[str, str] | None = None,
    timeout_s: float = 0.0,
    trace_file: Path | str | None = None,
    on_event: Callable[[AgyStreamEvent], None] | None = None,
    on_text_delta: Callable[[str], None] | None = None,
    on_text_reset: Callable[[str], None] | None = None,
    on_tool_step: Callable[[AgyStreamEvent], None] | None = None,
) -> RunAgyTurnResult:
    """Run one headless `agy --output-format stream-json` turn, streaming the prompt via stdin."""
    agy_args: list[str] = [
        *resolve_agy_model_flags(model, effort, discovered_models),
        "--output-format",
        "stream-json",
    ]
    if skip_permissions:
        agy_args.append("--dangerously-skip-permissions")
    if disable_slash_commands:
        agy_args.append("--disable-slash-commands")
    if agent.strip():
        agy_args.extend(["--agent", agent.strip()])
    if conversation_id.strip() and is_valid_uuid(conversation_id):
        agy_args.extend(["--conversation", conversation_id.strip()])
    if json_schema.strip():
        agy_args.extend(["--json-schema", json_schema.strip()])
    agy_args.extend(str(a) for a in extra_args)

    cmd = resolve_agy_invocation(agy_args, command_prefix=command_prefix, app_data_dir=app_data_dir, env=env)
    if not cmd:
        raise FileNotFoundError("agy binary not found (set AGY_BIN, AGY_CMD, or install agy on PATH)")

    child_env = build_agy_env(env, extra_env)
    work_dir = str(cwd) if cwd is not None else os.getcwd()
    trace_path = Path(trace_file) if trace_file is not None else None

    events: list[AgyStreamEvent] = []

    def _collect(ev: AgyStreamEvent) -> None:
        events.append(ev)
        if on_event:
            on_event(ev)

    acc = AgyTurnAccumulator(
        initial_conversation_id=conversation_id.strip(),
        on_event=_collect,
        on_text_delta=on_text_delta,
        on_text_reset=on_text_reset,
        on_tool_step=on_tool_step,
    )

    stderr_chunks: list[str] = []
    timed_out = threading.Event()
    timer: threading.Timer | None = None

    proc = subprocess.Popen(
        cmd,
        cwd=work_dir,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=child_env,
        start_new_session=(os.name == "posix"),
    )

    def _feed_stdin() -> None:
        assert proc.stdin is not None
        try:
            proc.stdin.write(prompt if prompt.endswith("\n") else f"{prompt}\n")
            proc.stdin.flush()
        except OSError:
            pass
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    def _drain_stderr() -> None:
        assert proc.stderr is not None
        try:
            for chunk in proc.stderr:
                stderr_chunks.append(chunk)
        except OSError:
            pass

    stdin_thread = threading.Thread(target=_feed_stdin, daemon=True)
    stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
    stdin_thread.start()
    stderr_thread.start()

    if timeout_s > 0:
        def _on_timeout() -> None:
            timed_out.set()
            reap_process_group(proc, grace_s=1.0)

        timer = threading.Timer(timeout_s, _on_timeout)
        timer.daemon = True
        timer.start()

    trace_fh: Any = None
    if trace_path is not None:
        trace_path.parent.mkdir(parents=True, exist_ok=True)
        trace_fh = trace_path.open("a", encoding="utf-8")

    try:
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            ev = parse_agy_stream_line(raw_line)
            if ev is None:
                continue
            acc.handle_event(ev)
            if trace_fh is not None:
                trace_fh.write(
                    json.dumps(
                        {
                            "ts": _utc_now(),
                            "type": ev.type,
                            "conversation_id": ev.conversation_id or acc.conversation_id,
                            "step_index": ev.step_index,
                            "state": ev.state,
                            "tool_name": ev.tool_name,
                            "status": ev.status,
                            "error": ev.error,
                        },
                        ensure_ascii=False,
                    )
                    + "\n"
                )
                trace_fh.flush()

        try:
            rc = proc.wait(timeout=30.0)
        except subprocess.TimeoutExpired:
            reap_process_group(proc, grace_s=1.0)
            rc = proc.returncode
    finally:
        if timer is not None:
            timer.cancel()
        if trace_fh is not None:
            trace_fh.close()
        stderr_thread.join(timeout=2.0)
        for pipe in (proc.stdout, proc.stderr, proc.stdin):
            if pipe is not None:
                try:
                    pipe.close()
                except OSError:
                    pass

    clean_err = clean_cli_output("".join(stderr_chunks)).strip()
    status = acc.status
    error = acc.error
    if timed_out.is_set():
        status = "TIMEOUT"
        error = error or f"Turn timed out after {timeout_s:.1f}s"
    elif not acc.finished:
        status = "SUCCESS" if rc == 0 else "ERROR"
        if rc != 0:
            error = error or (f"agy exited ({rc}): {clean_err[-400:]}" if clean_err else f"agy exited with code {rc}")

    return RunAgyTurnResult(
        text=acc.text,
        conversation_id=acc.conversation_id,
        status=status,
        exit_code=rc,
        timed_out=timed_out.is_set(),
        error=error,
        usage=acc.usage,
        events=events,
    )
