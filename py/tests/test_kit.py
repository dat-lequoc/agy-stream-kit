"""Offline unit & fake-agy end-to-end tests for the Python `agy_stream_kit` package."""

from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest

from agy_stream_kit import (
    AgySession,
    AgyTurnAccumulator,
    TranscriptBlock,
    budget_prompt_blocks,
    build_agy_env,
    clean_cli_output,
    discover_agy_app_data_dir,
    evaluate_pre_tool_payload,
    format_agy_user_event,
    guard_inline_prompt,
    normalize_app_data_dir,
    parse_agy_models_output,
    parse_agy_stream_line,
    parse_agy_usage_output,
    resolve_agy_model_flags,
    run_agy_turn,
    setup_worker_workspace,
)


class AgyStreamKitTests(unittest.TestCase):
    def test_env_and_app_data_dir_discovery(self) -> None:
        env = build_agy_env(
            {"PATH": "/usr/bin", "HTTP_PROXY": "http://127.0.0.1:8080", "all_proxy": "socks5://127.0.0.1:1080", "OK": "1"}
        )
        self.assertNotIn("HTTP_PROXY", env)
        self.assertNotIn("all_proxy", env)
        self.assertEqual(env["OK"], "1")

        self.assertEqual(normalize_app_data_dir("/home/alice/.gemini/prof-a"), "prof-a")
        self.assertEqual(normalize_app_data_dir("/prof-b/"), "prof-b")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "old-prof").mkdir()
            (root / "new-prof").mkdir()
            (root / "old-prof" / "antigravity-oauth-token").write_text("old", encoding="utf-8")
            time.sleep(0.02)
            (root / "new-prof" / "antigravity-oauth-token").write_text("new", encoding="utf-8")
            self.assertEqual(discover_agy_app_data_dir(root, env={}), "new-prof")
            self.assertEqual(
                discover_agy_app_data_dir(root, env={"AGY_APP_DATA_DIR": "/abs/custom-prof"}),
                "custom-prof",
            )

    def test_models_usage_and_flag_resolution(self) -> None:
        self.assertEqual(clean_cli_output("\x1b[32mspin\rready\x1b[0m"), "ready")

        models_raw = (
            "Loading...\rgemini-4-neon-low\tGemini 4 Neon (Low)\n"
            "gemini-4-neon-high       Gemini 4 Neon (High)\n"
            "gemini-pro-orchestrator  Orchestrator\n"
        )
        models = parse_agy_models_output(models_raw)
        self.assertEqual(len(models), 2)
        self.assertEqual(resolve_agy_model_flags("gemini-4-neon", "low", models), ["--model", "gemini-4-neon-low"])
        self.assertEqual(resolve_agy_model_flags("gemini-4-neon-high", "low", models), ["--model", "gemini-4-neon-high"])
        self.assertEqual(resolve_agy_model_flags("custom-base", "high", models), ["--model", "custom-base", "--effort", "high"])

        usage_raw = (
            "Quota:\n"
            "Gemini Models          Weekly Limit Remaining     44%   2026-12-08 06:04 UTC\n"
            "Gemini Models          Five Hour Limit Remaining  89%   2026-12-05 15:34 UTC\n"
            "Other Models           Weekly Limit Remaining     100%  1970-01-01 00:00 UTC\n"
        )
        usage = parse_agy_usage_output(usage_raw, now=1000.0)
        self.assertEqual(len(usage.groups), 2)
        self.assertEqual(usage.groups[0].buckets[0].remaining_percent, 44.0)
        self.assertEqual(usage.groups[0].buckets[0].reset_time, "2026-12-08T06:04Z")
        self.assertIsNone(usage.groups[1].buckets[0].reset_time)

    def test_accumulator_retry_rollback_and_short_fallback(self) -> None:
        resets: list[str] = []
        acc = AgyTurnAccumulator(on_text_reset=resets.append)
        raw_lines = [
            json.dumps({"event": "init", "conversation_id": "11111111-1111-4111-8111-111111111111"}),
            json.dumps({"event": "step_update", "step_update": {"step_index": 1, "step_type": "agent_response", "state": "ACTIVE", "text_delta": "Stale "}}),
            json.dumps({"event": "step_update", "step_update": {"step_index": 2, "step_type": "agent_response", "state": "DONE", "text_delta": "Clean."}}),
            json.dumps({"event": "result", "result": {"conversation_id": "11111111-1111-4111-8111-111111111111", "status": "SUCCESS", "response": "Clean."}}),
        ]
        for ln in raw_lines:
            ev = parse_agy_stream_line(ln)
            assert ev is not None
            acc.handle_event(ev)

        self.assertEqual(len(resets), 1)
        self.assertEqual(acc.text, "Clean.")
        self.assertEqual(acc.conversation_id, "11111111-1111-4111-8111-111111111111")

        short = AgyTurnAccumulator()
        ev = parse_agy_stream_line(json.dumps({"event": "result", "result": {"status": "SUCCESS", "response": "PONG"}}))
        assert ev is not None
        short.handle_event(ev)
        self.assertEqual(short.text, "PONG")

    def test_192kb_tail_truncation_guard(self) -> None:
        blocks = [
            TranscriptBlock(label="[goal]", text="PINNED ANCHOR", pinned=True),
            TranscriptBlock(label="[tool]", text="A" * 8000, offloadable=True),
            TranscriptBlock(label="[mid]", text="B" * 8000),
            TranscriptBlock(label="[latest]", text="FINAL USER ANSWER", never_offload=True),
        ]
        res = budget_prompt_blocks(blocks, max_bytes=4500, offload_threshold_bytes=2000)
        self.assertTrue(res.truncated)
        self.assertLessEqual(res.byte_length, 4500)
        self.assertIn("PINNED ANCHOR", res.prompt_text)
        self.assertIn("FINAL USER ANSWER", res.prompt_text)
        self.assertIn("full-transcript", res.staged_files)

        single = guard_inline_prompt("X" * 5000 + "TAIL_END", max_bytes=2000)
        self.assertTrue(single.truncated)
        self.assertIn("TAIL_END", single.prompt_text)

    def test_pre_tool_guard_script_and_evaluation(self) -> None:
        deny = evaluate_pre_tool_payload(
            {"toolCall": {"name": "run_command", "args": {"CommandLine": "git push origin main --force"}}},
            ["rm -rf /", "git push --force"],
        )
        self.assertEqual(deny["decision"], "deny")

        with tempfile.TemporaryDirectory() as tmp:
            paths = setup_worker_workspace(tmp, blocked_commands=["rm -rf /", "git push --force"])
            out = subprocess.run(
                [sys.executable, str(paths["guard_script"])],
                input=json.dumps({"toolCall": {"name": "run_command", "args": {"CommandLine": "rm -rf /"}}}),
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(out.stdout)["decision"], "deny")

            ok = subprocess.run(
                [sys.executable, str(paths["guard_script"])],
                input=json.dumps({"toolCall": {"name": "run_command", "args": {"CommandLine": "git status"}}}),
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(ok.stdout)["decision"], "allow")

    def test_pattern_a_runner_e2e(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            wdir = Path(tmp)
            fake_agy = wdir / "fake_agy.py"
            fake_agy.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "prompt = sys.stdin.read().strip()\n"
                "cid = '44444444-4444-4444-8444-444444444444'\n"
                "print(json.dumps({'event': 'init', 'conversation_id': cid}), flush=True)\n"
                "print(json.dumps({'event': 'step_update', 'step_update': {'step_index': 1, 'step_type': 'agent_response', 'state': 'DONE', 'text_delta': 'OK:' + prompt}}), flush=True)\n"
                "print(json.dumps({'event': 'result', 'result': {'conversation_id': cid, 'status': 'SUCCESS', 'response': 'OK:' + prompt}}), flush=True)\n",
                encoding="utf-8",
            )
            os.chmod(fake_agy, stat.S_IRWXU)

            trace = wdir / "trace.ndjson"
            deltas: list[str] = []
            res = run_agy_turn(
                "hello python",
                cwd=wdir,
                command_prefix=[sys.executable, str(fake_agy)],
                trace_file=trace,
                on_text_delta=deltas.append,
            )
            self.assertEqual(res.status, "SUCCESS")
            self.assertEqual(res.text, "OK:hello python")
            self.assertEqual(res.conversation_id, "44444444-4444-4444-8444-444444444444")
            self.assertEqual(deltas, ["OK:hello python"])
            self.assertEqual(len(trace.read_text(encoding="utf-8").splitlines()), 3)

    def test_pattern_b_session_e2e(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            wdir = Path(tmp)
            fake_bidi = wdir / "fake_bidi.py"
            fake_bidi.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "cid = '55555555-5555-4555-8555-555555555555'\n"
                "print(json.dumps({'event': 'init', 'conversation_id': cid}), flush=True)\n"
                "turn = 0\n"
                "for line in sys.stdin:\n"
                "    msg = json.loads(line)\n"
                "    turn += 1\n"
                "    reply = f'T{turn}:{msg[\"message\"][\"content\"]}'\n"
                "    print(json.dumps({'event': 'step_update', 'step_update': {'step_index': turn, 'step_type': 'agent_response', 'state': 'DONE', 'text_delta': reply}}), flush=True)\n"
                "    print(json.dumps({'event': 'result', 'result': {'conversation_id': cid, 'status': 'SUCCESS', 'response': reply}}), flush=True)\n",
                encoding="utf-8",
            )
            os.chmod(fake_bidi, stat.S_IRWXU)

            self.assertEqual(format_agy_user_event("hi"), '{"event": "user", "message": {"content": "hi"}}')

            with AgySession(cwd=wdir, command_prefix=[sys.executable, str(fake_bidi)]) as sess:
                r1 = sess.send("first")
                self.assertEqual(r1.text, "T1:first")
                self.assertEqual(sess.conversation_id, "55555555-5555-4555-8555-555555555555")
                self.assertTrue(sess.is_alive)

                r2 = sess.send("second")
                self.assertEqual(r2.text, "T2:second")
            self.assertFalse(sess.is_alive)


if __name__ == "__main__":
    unittest.main()
