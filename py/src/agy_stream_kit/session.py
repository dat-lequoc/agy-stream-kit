"""Pattern B: Long-lived bidirectional `agy --input-format stream-json --output-format stream-json` session."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
import os
from pathlib import Path
import subprocess
import tempfile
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
    format_agy_user_event,
    is_valid_uuid,
    parse_agy_stream_line,
)
from .guard import AGY_MAX_INLINE_PROMPT_BYTES, guard_inline_prompt, staged_context_placeholder
from .runner import reap_process_group


@dataclass(slots=True)
class AgySessionTurnResult:
    text: str
    conversation_id: str
    status: str
    error: str | None = None
    usage: AgyUsage | None = None
    events: list[AgyStreamEvent] = field(default_factory=list)


class AgySession:
    """Persistent bidirectional `agy` process keeping `stdin` open across turns for warm KV cache."""

    def __init__(
        self,
        *,
        cwd: Path | str | None = None,
        model: str | None = None,
        effort: str | None = None,
        discovered_models: Sequence[DiscoveredAgyModel] = (),
        conversation_id: str = "",
        agent: str = "",
        extra_args: Sequence[str] = (),
        command_prefix: Sequence[str] | None = None,
        app_data_dir: str = "",
        env: Mapping[str, str] | None = None,
        extra_env: Mapping[str, str] | None = None,
        auto_resume_on_exit: bool = True,
    ) -> None:
        self._cwd = str(cwd) if cwd is not None else os.getcwd()
        self._model = model
        self._effort = effort
        self._discovered_models = tuple(discovered_models)
        self.conversation_id = conversation_id.strip()
        self._agent = agent.strip()
        self._extra_args = tuple(str(a) for a in extra_args)
        self._command_prefix = tuple(command_prefix) if command_prefix else None
        self._app_data_dir = app_data_dir
        self._env = dict(env) if env is not None else None
        self._extra_env = dict(extra_env) if extra_env is not None else None
        self._auto_resume_on_exit = auto_resume_on_exit

        self._proc: subprocess.Popen[str] | None = None
        self._stderr_chunks: list[str] = []
        self._closed = False
        self._lock = threading.Lock()
        self._staging_dir: Path | None = None

        self._spawn()

    def __enter__(self) -> AgySession:
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()

    @property
    def is_alive(self) -> bool:
        return not self._closed and self._proc is not None and self._proc.poll() is None

    def _spawn(self) -> None:
        agy_args: list[str] = []
        if self._agent:
            agy_args.extend(["--agent", self._agent])
        agy_args.extend(resolve_agy_model_flags(self._model, self._effort, self._discovered_models))
        if self.conversation_id and is_valid_uuid(self.conversation_id):
            agy_args.extend(["--conversation", self.conversation_id])
        agy_args.extend(
            [
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--disable-slash-commands",
                "--dangerously-skip-permissions",
                *self._extra_args,
            ]
        )

        cmd = resolve_agy_invocation(
            agy_args,
            command_prefix=self._command_prefix,
            app_data_dir=self._app_data_dir,
            env=self._env,
        )
        if not cmd:
            raise FileNotFoundError("agy binary not found (set AGY_BIN, AGY_CMD, or install agy on PATH)")

        self._stderr_chunks = []
        self._proc = subprocess.Popen(
            cmd,
            cwd=self._cwd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=build_agy_env(self._env, self._extra_env),
            start_new_session=(os.name == "posix"),
        )

        proc_ref = self._proc

        def _drain_stderr() -> None:
            assert proc_ref.stderr is not None
            try:
                for chunk in proc_ref.stderr:
                    self._stderr_chunks.append(chunk)
            except OSError:
                pass

        threading.Thread(target=_drain_stderr, daemon=True).start()

    def _stage_overflow(self, staged_files: Mapping[str, str]) -> dict[str, str]:
        if not staged_files:
            return {}
        if self._staging_dir is None:
            self._staging_dir = Path(tempfile.mkdtemp(prefix="agy-kit-ctx-"))
        paths: dict[str, str] = {}
        for sid, content in staged_files.items():
            safe = "".join(ch if ch.isalnum() or ch in ("_", "-") else "_" for ch in sid)
            out = self._staging_dir / f"{safe}.txt"
            out.write_text(content, encoding="utf-8")
            paths[sid] = str(out)
        return paths

    def send(
        self,
        prompt: str,
        *,
        max_inline_bytes: int = AGY_MAX_INLINE_PROMPT_BYTES,
        timeout_s: float = 0.0,
        on_event: Callable[[AgyStreamEvent], None] | None = None,
        on_text_delta: Callable[[str], None] | None = None,
        on_text_reset: Callable[[str], None] | None = None,
        on_tool_step: Callable[[AgyStreamEvent], None] | None = None,
    ) -> AgySessionTurnResult:
        """Send one user message over `stream-json` stdin and wait for the matching `result` event."""
        with self._lock:
            if self._closed:
                raise RuntimeError("AgySession is closed")
            if not self.is_alive:
                if self._auto_resume_on_exit:
                    self._spawn()
                else:
                    raise RuntimeError("agy process is not running")

            guarded = guard_inline_prompt(prompt, max_bytes=max_inline_bytes)
            final_prompt = guarded.prompt_text
            if guarded.staged_files:
                staged_paths = self._stage_overflow(guarded.staged_files)
                for sid, real_path in staged_paths.items():
                    final_prompt = final_prompt.replace(staged_context_placeholder(sid), real_path)

            assert self._proc is not None and self._proc.stdin is not None and self._proc.stdout is not None
            proc = self._proc

            events: list[AgyStreamEvent] = []

            def _collect(ev: AgyStreamEvent) -> None:
                events.append(ev)
                if on_event:
                    on_event(ev)

            acc = AgyTurnAccumulator(
                initial_conversation_id=self.conversation_id,
                on_event=_collect,
                on_text_delta=on_text_delta,
                on_text_reset=on_text_reset,
                on_tool_step=on_tool_step,
            )

            timed_out = threading.Event()
            timer: threading.Timer | None = None
            if timeout_s > 0:
                def _on_timeout() -> None:
                    timed_out.set()
                    reap_process_group(proc, grace_s=1.0)

                timer = threading.Timer(timeout_s, _on_timeout)
                timer.daemon = True
                timer.start()

            try:
                proc.stdin.write(format_agy_user_event(final_prompt) + "\n")
                proc.stdin.flush()

                for raw_line in proc.stdout:
                    ev = parse_agy_stream_line(raw_line)
                    if ev is None:
                        continue
                    acc.handle_event(ev)
                    if acc.conversation_id:
                        self.conversation_id = acc.conversation_id
                    if acc.finished:
                        break
            finally:
                if timer is not None:
                    timer.cancel()

            if timed_out.is_set():
                raise TimeoutError(f"AgySession turn timed out after {timeout_s:.1f}s")
            if not acc.finished:
                rc = proc.poll()
                detail = clean_cli_output("".join(self._stderr_chunks)).strip()
                raise RuntimeError(
                    f"agy stream closed before result (rc={rc}): {detail[-400:]}"
                    if detail
                    else f"agy stream closed before result (rc={rc})"
                )

            return AgySessionTurnResult(
                text=acc.text,
                conversation_id=acc.conversation_id or self.conversation_id,
                status=acc.status,
                error=acc.error,
                usage=acc.usage,
                events=events,
            )

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        proc = self._proc
        self._proc = None
        if proc is not None:
            if proc.stdin is not None:
                try:
                    proc.stdin.close()
                except OSError:
                    pass
            reap_process_group(proc, grace_s=1.5)
            for pipe in (proc.stdout, proc.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except OSError:
                        pass
        if self._staging_dir is not None and self._staging_dir.exists():
            import shutil

            shutil.rmtree(self._staging_dir, ignore_errors=True)
            self._staging_dir = None
