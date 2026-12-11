"""Preflight diagnostic CLI: `python3 -m agy_stream_kit.doctor [--json] [--live]`."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
from typing import Any

from .binary import (
    discover_agy_app_data_dir,
    fetch_agy_usage,
    find_agy_binary,
    list_agy_models,
    read_agy_version,
    resolve_agy_invocation,
)
from .runner import run_agy_turn

_PROXY_KEYS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")


def run_doctor(*, app_data_dir: str = "", live: bool = False) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []

    agy_bin = find_agy_binary()
    inv = resolve_agy_invocation(["--version"], app_data_dir=app_data_dir)
    checks.append(
        {
            "id": "binary",
            "status": "ok" if inv else "error",
            "detail": inv[0] if inv else "agy not found on PATH",
            **({} if inv else {"remediation": "Install Antigravity CLI (`agy`) or set AGY_BIN / AGY_CMD."}),
        }
    )

    proxy_present = [k for k in _PROXY_KEYS if str(os.environ.get(k) or "").strip()]
    checks.append(
        {
            "id": "proxy_env",
            "status": "warn" if proxy_present else "ok",
            "detail": (
                f"Detected proxy env vars ({', '.join(proxy_present)}); stripped automatically for child agy processes"
                if proxy_present
                else "No proxy env vars set"
            ),
        }
    )

    gemini_root = Path.home() / ".gemini"
    profile = app_data_dir or discover_agy_app_data_dir(gemini_root)
    has_token = bool(profile) and (gemini_root / profile / "antigravity-oauth-token").is_file()
    checks.append(
        {
            "id": "app_data_dir",
            "status": "ok" if profile else "warn",
            "detail": (
                f"Relative profile: {profile}{' (oauth token present)' if has_token else ''}"
                if profile
                else "No oauth token found under ~/.gemini/* (fine if using a custom AGY_CMD wrapper)"
            ),
        }
    )

    version: str | None = None
    model_count = 0

    if inv:
        version = read_agy_version(app_data_dir=app_data_dir)
        checks.append(
            {
                "id": "version",
                "status": "ok" if version else "warn",
                "detail": f"agy {version}" if version else "Could not parse `agy --version`",
            }
        )

        try:
            models = list_agy_models(app_data_dir=app_data_dir)
            model_count = len(models)
            preview = ", ".join(m.id for m in models[:4])
            checks.append(
                {
                    "id": "models",
                    "status": "ok" if models else "warn",
                    "detail": (
                        f"Discovered {len(models)} model families ({preview}{', ...' if len(models) > 4 else ''})"
                        if models
                        else "No models parsed from `agy models`"
                    ),
                }
            )
        except Exception as exc:
            checks.append({"id": "models", "status": "warn", "detail": f"agy models failed: {exc}"})

        try:
            usage = fetch_agy_usage(app_data_dir=app_data_dir)
            summary = " | ".join(
                f"{g.display_name}: " + ", ".join(f"{b.label}={b.remaining_percent:g}%" for b in g.buckets)
                for g in usage.groups
            )
            checks.append(
                {
                    "id": "usage",
                    "status": "ok" if usage.groups else "warn",
                    "detail": summary or "No quota lines parsed from `agy usage`",
                }
            )
        except Exception as exc:
            checks.append({"id": "usage", "status": "warn", "detail": f"agy usage failed: {exc}"})

        if live:
            try:
                res = run_agy_turn(
                    "Reply with exactly: PONG",
                    app_data_dir=app_data_dir,
                    effort="low",
                    disable_slash_commands=True,
                    timeout_s=60.0,
                )
                ok_live = res.status.upper() == "SUCCESS"
                checks.append(
                    {
                        "id": "live_stream_json",
                        "status": "ok" if ok_live else "error",
                        "detail": (
                            f"Received stream-json turn (conv={res.conversation_id or 'none'}, chars={len(res.text)})"
                            if ok_live
                            else f"Live turn failed ({res.status}): {res.error or 'unknown error'}"
                        ),
                    }
                )
            except Exception as exc:
                checks.append({"id": "live_stream_json", "status": "error", "detail": f"Live error: {exc}"})

    return {
        "ok": all(c["status"] != "error" for c in checks),
        "agy_bin": agy_bin,
        "version": version,
        "discovered_profile": profile,
        "model_count": model_count,
        "checks": checks,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="agy-doctor", description="Preflight check for agy stream-json integrations")
    parser.add_argument("--json", action="store_true", help="Print machine-readable JSON report")
    parser.add_argument("--live", action="store_true", help="Run a live one-shot stream-json echo turn")
    parser.add_argument("--app-data-dir", default="", help="Relative --app_data_dir profile name under ~/.gemini/")
    args = parser.parse_args(argv)

    report = run_doctor(app_data_dir=args.app_data_dir, live=args.live)
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"agy-stream-kit doctor: {'READY' if report['ok'] else 'ISSUES FOUND'}")
        for c in report["checks"]:
            tag = "[OK]  " if c["status"] == "ok" else ("[WARN]" if c["status"] == "warn" else "[ERR] ")
            print(f"  {tag} {c['id']}: {c['detail']}")
            if c.get("remediation"):
                print(f"         -> {c['remediation']}")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
