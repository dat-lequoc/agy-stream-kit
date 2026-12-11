"""Binary lookup, relative `--app_data_dir` discovery, proxy-safe env, and `agy models`/`usage` parsers."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import time

VALID_EFFORTS = ("none", "low", "medium", "high", "xhigh", "max")
_EFFORT_SUFFIX_RE = re.compile(r"^(.+)-(none|low|medium|high|xhigh|max)$", re.IGNORECASE)
_DISPLAY_EFFORT_RE = re.compile(r"\s*\((none|low|medium|high|xhigh|max)\)\s*$", re.IGNORECASE)
_ANSI_CSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_ANSI_OSC_RE = re.compile(r"\x1b\][^\x07]*(?:\x07|\x1b\\)")
_PROXY_KEYS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")


@dataclass(slots=True)
class DiscoveredAgyModel:
    id: str
    name: str
    effort_slugs: dict[str, str] = field(default_factory=dict)
    raw_slug: str | None = None


@dataclass(slots=True)
class AgyQuotaBucket:
    id: str
    label: str
    remaining_percent: float
    remaining_fraction: float
    window: str | None = None
    reset_time: str | None = None


@dataclass(slots=True)
class AgyQuotaGroup:
    display_name: str
    buckets: list[AgyQuotaBucket] = field(default_factory=list)


@dataclass(slots=True)
class AgyQuotaSnapshot:
    groups: list[AgyQuotaGroup] = field(default_factory=list)
    fetched_at: float = field(default_factory=time.time)


def normalize_app_data_dir(raw: str) -> str:
    """Normalize `--app_data_dir` to a relative directory name under `~/.gemini/`."""
    cleaned = raw.strip()
    if not cleaned:
        return ""
    p = Path(cleaned)
    return p.name if p.is_absolute() else cleaned.strip("/")


def discover_agy_app_data_dir(
    gemini_root: Path | str | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    """Auto-discover a relative `--app_data_dir` profile name holding a live OAuth token."""
    cur_env = env if env is not None else os.environ
    explicit = normalize_app_data_dir(str(cur_env.get("AGY_APP_DATA_DIR") or ""))
    if explicit:
        return explicit

    root = Path(gemini_root) if gemini_root is not None else (Path.home() / ".gemini")
    if not root.is_dir():
        return ""

    default_token = root / "antigravity-cli" / "antigravity-oauth-token"
    if default_token.is_file() and default_token.stat().st_size > 0:
        return "antigravity-cli"

    candidates: list[tuple[float, str]] = []
    for child in root.iterdir():
        if not child.is_dir() or child.name.startswith("."):
            continue
        tok = child / "antigravity-oauth-token"
        if tok.is_file():
            st = tok.stat()
            if st.st_size > 0:
                candidates.append((st.st_mtime, child.name))

    if not candidates:
        return ""
    candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return candidates[0][1]


def find_agy_binary(env: Mapping[str, str] | None = None) -> str | None:
    """Locate the `agy` executable via `AGY_BIN`, `PATH`, or standard user bin paths."""
    cur_env = env if env is not None else os.environ
    explicit = str(cur_env.get("AGY_BIN") or "").strip()
    if explicit and Path(explicit).is_file() and os.access(explicit, os.X_OK):
        return str(Path(explicit).resolve())

    path_str = str(cur_env.get("PATH") or "")
    extra_dirs = [
        str(Path.home() / ".local" / "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ]
    search_path = os.pathsep.join([p for p in [path_str, *extra_dirs] if p])
    return shutil.which("agy", path=search_path)


def build_agy_env(
    base_env: Mapping[str, str] | None = None,
    extra_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Build a child environment for `agy`, stripping proxy vars that cause silent exits."""
    env = dict(base_env if base_env is not None else os.environ)
    if extra_env:
        env.update({str(k): str(v) for k, v in extra_env.items()})
    for key in _PROXY_KEYS:
        env.pop(key, None)

    local_bin = str(Path.home() / ".local" / "bin")
    parts = [p for p in env.get("PATH", "").split(os.pathsep) if p]
    if local_bin not in parts:
        env["PATH"] = os.pathsep.join([local_bin, *parts])
    return env


def resolve_agy_invocation(
    agy_args: Sequence[str],
    *,
    command_prefix: Sequence[str] | None = None,
    app_data_dir: str = "",
    env: Mapping[str, str] | None = None,
) -> list[str] | None:
    """Resolve argv list for spawning `agy` (supports `command_prefix`, `AGY_CMD`, or `agy` binary)."""
    cur_env = env if env is not None else os.environ
    prefix = [str(tok) for tok in (command_prefix or []) if str(tok)]
    if not prefix:
        raw_cmd = str(cur_env.get("AGY_CMD") or "").strip()
        if raw_cmd:
            prefix = shlex.split(raw_cmd)

    if prefix:
        return [*prefix, *agy_args]

    agy_bin = find_agy_binary(cur_env)
    if not agy_bin:
        return None

    extra: list[str] = []
    rel_dir = normalize_app_data_dir(app_data_dir or str(cur_env.get("AGY_APP_DATA_DIR") or ""))
    has_flag = any(
        a in ("--app_data_dir", "--app-data-dir")
        or a.startswith("--app_data_dir=")
        or a.startswith("--app-data-dir=")
        for a in agy_args
    )
    if rel_dir and not has_flag:
        extra.append(f"--app_data_dir={rel_dir}")

    return [agy_bin, *extra, *agy_args]


def clean_cli_output(raw: str) -> str:
    """Strip ANSI escape codes and `\\r` spinner frames from `agy` CLI output."""
    no_ansi = _ANSI_OSC_RE.sub("", _ANSI_CSI_RE.sub("", raw))
    lines = []
    for line in no_ansi.split("\n"):
        idx = line.rfind("\r")
        lines.append(line[idx + 1 :] if idx >= 0 else line)
    return "\n".join(lines)


def parse_agy_version(raw: str) -> str | None:
    m = re.search(r"\b(\d+\.\d+\.\d+)\b", clean_cli_output(raw))
    return m.group(1) if m else None


def parse_agy_models_output(raw: str) -> list[DiscoveredAgyModel]:
    """Parse `agy models` output (TSV or padded columns) into family-grouped models."""
    families: dict[str, DiscoveredAgyModel] = {}
    order: list[str] = []

    for raw_line in clean_cli_output(raw).splitlines():
        line = raw_line.strip()
        if not line:
            continue
        m = re.match(r"^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$", line, re.IGNORECASE)
        if not m:
            continue
        slug = m.group(1)
        display_name = m.group(2).strip()
        slug_eff = _EFFORT_SUFFIX_RE.match(slug)
        disp_eff = _DISPLAY_EFFORT_RE.search(display_name)

        if slug_eff and disp_eff:
            base_id = slug_eff.group(1)
            effort = slug_eff.group(2).lower()
            base_name = _DISPLAY_EFFORT_RE.sub("", display_name).strip() or base_id
            existing = families.get(base_id)
            if existing is None:
                existing = DiscoveredAgyModel(id=base_id, name=base_name, effort_slugs={})
                families[base_id] = existing
                order.append(base_id)
            existing.effort_slugs[effort] = slug
        elif slug not in families:
            families[slug] = DiscoveredAgyModel(id=slug, name=display_name, raw_slug=slug)
            order.append(slug)

    return [families[mid] for mid in order]


def parse_agy_usage_output(raw: str, *, now: float | None = None) -> AgyQuotaSnapshot:
    """Parse `agy usage` output into structured quota groups and buckets."""
    groups_map: dict[str, AgyQuotaGroup] = {}
    order: list[str] = []

    pat = re.compile(
        r"^(.+?)(?:\t+|\s{2,})(.+?)(?:\t+|\s+)(\d+(?:\.\d+)?)%"
        r"(?:(?:\t+|\s+)(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z|\s+\d{2}:\d{2}\s+UTC)))?\s*$",
        re.IGNORECASE,
    )
    for raw_line in clean_cli_output(raw).splitlines():
        line = raw_line.strip()
        if not line or re.fullmatch(r"Quota:?", line, re.IGNORECASE):
            continue
        m = pat.match(line)
        if not m:
            continue
        group_name = m.group(1).strip()
        bucket_raw = m.group(2).strip()
        pct = float(m.group(3))
        raw_time = (m.group(4) or "").strip()

        reset_time: str | None = None
        if raw_time:
            norm_iso = (
                raw_time
                if re.match(r"^\d{4}-\d{2}-\d{2}T", raw_time)
                else re.sub(r"\s+UTC$", "Z", raw_time, flags=re.IGNORECASE).replace(" ", "T")
            )
            if not norm_iso.startswith("1970-01-01"):
                reset_time = norm_iso

        is_5h = bool(re.search(r"five\s*hour|5\s*h", bucket_raw, re.IGNORECASE))
        is_7d = bool(re.search(r"weekly|7\s*d", bucket_raw, re.IGNORECASE))
        window = "5h" if is_5h else ("7d" if is_7d else None)
        label = (
            "5-hour limit"
            if is_5h
            else ("Weekly limit" if is_7d else re.sub(r"\s+remaining$", "", bucket_raw, flags=re.IGNORECASE))
        )
        slug_part = window or re.sub(r"[^a-z0-9]+", "-", bucket_raw.lower()).strip("-")
        bucket_id = f"{re.sub(r'[^a-z0-9]+', '-', group_name.lower()).strip('-')}-{slug_part}"

        grp = groups_map.get(group_name)
        if grp is None:
            grp = AgyQuotaGroup(display_name=group_name)
            groups_map[group_name] = grp
            order.append(group_name)
        grp.buckets.append(
            AgyQuotaBucket(
                id=bucket_id,
                label=label,
                window=window,
                remaining_percent=pct,
                remaining_fraction=max(0.0, min(1.0, pct / 100.0)),
                reset_time=reset_time,
            )
        )

    return AgyQuotaSnapshot(groups=[groups_map[k] for k in order], fetched_at=time.time() if now is None else now)


def resolve_agy_model_flags(
    model_id: str | None = None,
    effort: str | None = None,
    discovered_models: Sequence[DiscoveredAgyModel] = (),
) -> list[str]:
    """Resolve `--model` / `--effort` flags without emitting conflicting combinations."""
    clean_model = (model_id or "").strip()
    clean_effort = (effort or "").strip().lower()
    if clean_effort not in VALID_EFFORTS:
        clean_effort = ""

    if not clean_model:
        return ["--effort", clean_effort] if clean_effort else []

    for entry in discovered_models:
        if entry.id == clean_model:
            if entry.effort_slugs:
                if clean_effort and clean_effort in entry.effort_slugs:
                    return ["--model", entry.effort_slugs[clean_effort]]
                for pref in ("high", "medium", "xhigh", "low", "max"):
                    if pref in entry.effort_slugs:
                        return ["--model", entry.effort_slugs[pref]]
            if entry.raw_slug:
                return ["--model", entry.raw_slug]

    if _EFFORT_SUFFIX_RE.match(clean_model):
        return ["--model", clean_model]
    if clean_effort:
        return ["--model", clean_model, "--effort", clean_effort]
    return ["--model", clean_model]


def run_agy_subcommand(
    args: Sequence[str],
    *,
    command_prefix: Sequence[str] | None = None,
    app_data_dir: str = "",
    timeout_s: float = 20.0,
) -> subprocess.CompletedProcess[str]:
    cmd = resolve_agy_invocation(args, command_prefix=command_prefix, app_data_dir=app_data_dir)
    if not cmd:
        raise FileNotFoundError("agy binary not found (set AGY_BIN, AGY_CMD, or install agy on PATH)")
    return subprocess.run(
        cmd,
        env=build_agy_env(),
        capture_output=True,
        text=True,
        timeout=timeout_s,
        check=False,
    )


def read_agy_version(*, command_prefix: Sequence[str] | None = None, app_data_dir: str = "") -> str | None:
    try:
        res = run_agy_subcommand(["--version"], command_prefix=command_prefix, app_data_dir=app_data_dir, timeout_s=8.0)
        return parse_agy_version(res.stdout) or parse_agy_version(res.stderr)
    except (OSError, subprocess.SubprocessError):
        return None


def list_agy_models(
    *, command_prefix: Sequence[str] | None = None, app_data_dir: str = ""
) -> list[DiscoveredAgyModel]:
    res = run_agy_subcommand(["models"], command_prefix=command_prefix, app_data_dir=app_data_dir, timeout_s=25.0)
    if res.returncode != 0:
        raise RuntimeError(clean_cli_output(res.stderr or res.stdout).strip() or f"agy models failed ({res.returncode})")
    return parse_agy_models_output(res.stdout)


def fetch_agy_usage(
    *, command_prefix: Sequence[str] | None = None, app_data_dir: str = ""
) -> AgyQuotaSnapshot:
    res = run_agy_subcommand(["usage"], command_prefix=command_prefix, app_data_dir=app_data_dir, timeout_s=25.0)
    if res.returncode != 0:
        raise RuntimeError(clean_cli_output(res.stderr or res.stdout).strip() or f"agy usage failed ({res.returncode})")
    return parse_agy_usage_output(res.stdout)
