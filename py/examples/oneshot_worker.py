"""Pattern A example: one-shot headless worker turn with PreToolUse guard and --conversation resume."""

from __future__ import annotations

from pathlib import Path
import tempfile

from agy_stream_kit import run_agy_turn, setup_worker_workspace


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="agy-worker-py-") as tmp:
        wdir = Path(tmp)
        setup_worker_workspace(wdir, blocked_commands=["rm -rf /", "git push --force"])

        print("=== Turn 1 (fresh session) ===")
        first = run_agy_turn(
            "Remember the codeword `SOLSTICE-9` and reply with exactly: READY",
            cwd=wdir,
            effort="low",
            timeout_s=120.0,
            trace_file=wdir / ".trace.ndjson",
            on_text_delta=lambda d: print(d, end="", flush=True),
        )
        print(f"\n[Turn 1 status={first.status} conv={first.conversation_id}]\n")

        if first.conversation_id:
            print("=== Turn 2 (resumed via --conversation) ===")
            second = run_agy_turn(
                "What was the codeword from Turn 1?",
                cwd=wdir,
                conversation_id=first.conversation_id,
                effort="low",
                timeout_s=120.0,
                on_text_delta=lambda d: print(d, end="", flush=True),
            )
            print(f"\n[Turn 2 status={second.status}]\n")


if __name__ == "__main__":
    main()
