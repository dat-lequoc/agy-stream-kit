# `agy` JSON CLI Wire Protocol Reference

This document specifies the CLI flags, `stdin`/`stdout` NDJSON envelopes, auxiliary subcommands, and workspace files used to integrate with the Google Antigravity CLI (`agy`).

---

## 1. CLI Flags

### Core Flags for Headless / Programmatic Execution

| Flag | Values / Notes |
| :--- | :--- |
| `--output-format <fmt>` | `text`, `json`, or `stream-json`. Always use `stream-json` for live streaming and structured telemetry. |
| `--input-format <fmt>` | `text` (default) or `stream-json`. `stream-json` reads one NDJSON user turn per line from `stdin` and requires `--output-format stream-json`. |
| `--model <slug>` | Model slug from `agy models` (e.g. `gemini-4-neon-high`). |
| `--effort <level>` | `none`, `low`, `medium`, `high`, `xhigh`, `max`. Do **not** pass `--effort` when `--model` already carries an effort suffix. |
| `--conversation <uuid>` | Resume a saved conversation by UUID (aliases: `-r`, `--resume`). |
| `--continue` (`-c`) | Continue the most recent conversation in the current workspace. |
| `--agent <name>` | Select a custom agent defined under `.agents/agents/<name>/agent.md`. |
| `--dangerously-skip-permissions` | Auto-approve tool permissions in unattended headless sessions. |
| `--disable-slash-commands` | Disable `/command` and skill expansion in print/stream mode (recommended when forwarding untrusted or arbitrary user prose). |
| `--json-schema <str\|path>` | Enforce structured JSON output on the final result. |
| `--print-timeout <dur>` | Optional turn timeout (e.g. `120s`; `0s` waits until completion). |
| `--mode <mode>` | `accept-edits`, `auto`, or `plan`. |
| `--add-dir <dir>` | Repeatable flag adding extra readable/writable directories to the workspace. |
| `--settings <json\|path>` | Per-session `settings.json` overrides (inline JSON or file path), never persisted. |
| `--app_data_dir=<name>` | **Relative** profile directory name under `~/.gemini/` (never an absolute path). |

---

## 2. Input Modes (`stdin`)

### Mode A: Raw Text Prompt (One-Shot Turn)

Run with `--output-format stream-json` (default `--input-format text`), write the UTF-8 prompt to `stdin`, flush, and **close `stdin`**:

```bash
printf '%s\n' "Explain quicksort in 3 bullets." | agy --output-format stream-json --dangerously-skip-permissions
```

Prefer piping via `stdin` over `-p "..."` so large prompts never hit the OS `MAX_ARG_STRLEN` limit (~128 KiB on Linux).

### Mode B: Bidirectional NDJSON (`--input-format stream-json`)

Keep `stdin` open. Each newline-terminated JSON line triggers one full assistant turn (including any intermediate tool calls):

```json
{"event":"user","message":{"content":"Explain quicksort in 3 bullets."}}
```

When `stdout` emits an `event: "result"` line for turn 1, the process stays alive waiting on `stdin` for turn 2:

```json
{"event":"user","message":{"content":"Now write it in Python."}}
```

Close `stdin` (or signal the process group) to terminate the session cleanly.

> **Hard Limit**: Single `event: "user"` messages larger than **192,000 UTF-8 bytes** are truncated **from the end** by `agy`. See [`docs/GOTCHAS.md`](./GOTCHAS.md#1-192-kb-single-message-tail-truncation-in-stream-json) and the `guard` module (`AGY_MAX_INLINE_PROMPT_BYTES = 170_000`).

---

## 3. Output NDJSON Events (`stdout`)

Every structured event is a single JSON object per line. Ignore empty lines or non-JSON diagnostic lines (lines that do not start with `{`).

### 3.1 `init`

Emitted at session startup with the assigned or resumed conversation UUID and active model:

```json
{
  "event": "init",
  "conversation_id": "469f8301-014c-44ec-a58f-4ce8085d5d1a",
  "init": {
    "model": "gemini-4-neon-high"
  }
}
```

### 3.2 `step_update` — Streaming Assistant Text (`agent_response`)

Incremental assistant text deltas and optional per-step token usage:

```json
{
  "event": "step_update",
  "conversation_id": "469f8301-014c-44ec-a58f-4ce8085d5d1a",
  "step_update": {
    "step_index": 2,
    "step_type": "agent_response",
    "state": "ACTIVE",
    "text_delta": "Hello, ",
    "usage": {
      "input_tokens": 1240,
      "output_tokens": 18,
      "thinking_tokens": 64,
      "cache_read_tokens": 900,
      "total_tokens": 1258
    }
  }
}
```

When the step finishes, `state` transitions to `"DONE"` (or `"STATE_DONE"`).

### 3.3 `step_update` — Tool Execution (`tool`)

Emitted as `agy` starts and finishes built-in or MCP tools:

```json
{
  "event": "step_update",
  "step_update": {
    "step_index": 3,
    "step_type": "tool",
    "state": "ACTIVE",
    "tool_name": "call_mcp_tool",
    "tool_info": {
      "name": "call_mcp_tool",
      "parameters": {
        "ServerName": "my-app",
        "ToolName": "lookup_ticket",
        "Arguments": { "id": "T-42" }
      }
    }
  }
}
```

If the tool fails, `tool_info.error.message` contains the error detail.

### 3.4 `step_update` — Error / Retry Discard

If `agy` hits a transient failure or malformed generation and retries internally, it may emit:
- `step_type` equal to `"error"` or `"error_message"`, or
- a non-empty `error_message`, or
- a `state` containing `"ERROR"` / `"FAIL"` / `"CANCEL"`, or
- a new `agent_response` with a different `step_index` before the previous `agent_response` reached `DONE` (and without an intervening `tool` step).

Consumers should discard the previous partial text block rather than concatenating retried drafts. Both `AgyTurnAccumulator` implementations in this repo handle this automatically.

### 3.5 `result` — Turn Completion

Emitted once per turn when the assistant finishes (or aborts/fails):

```json
{
  "event": "result",
  "result": {
    "conversation_id": "469f8301-014c-44ec-a58f-4ce8085d5d1a",
    "status": "SUCCESS",
    "response": "Hello, world!",
    "usage": {
      "input_tokens": 1240,
      "output_tokens": 42,
      "thinking_tokens": 64,
      "cache_read_tokens": 900,
      "total_tokens": 1282
    }
  }
}
```

Possible `status` values include `"SUCCESS"`, `"ERROR"`, `"CANCELED"`. On failure, `result.error` describes the error.

### 3.6 Bare Error Envelope

Some early CLI validation failures emit a single JSON line without an `"event"` wrapper:

```json
{"status":"ERROR","error":"invalid model slug","conversation_id":""}
```

Parsers should treat any object with string `status` and string `error` as a terminal `result` event.

---

## 4. Workspace Configuration Files (`.agents/`)

`agy` discovers project-scoped configuration under `<cwd>/.agents/`:

### `.agents/mcp_config.json`

```json
{
  "mcpServers": {
    "my-server": {
      "command": "/usr/bin/node",
      "args": ["/path/to/mcp-server.mjs"],
      "env": { "MY_VAR": "1" },
      "timeoutSeconds": 86400
    }
  }
}
```

### `.agents/hooks.json`

`PreToolUse` hooks receive a JSON payload on `stdin` containing `toolCall: { name, args }` and return a single JSON line on `stdout`:

```json
{"decision": "allow"}
```
or
```json
{"decision": "deny", "reason": "Blocked by workspace policy"}
```

Hook config format:

```json
{
  "my-guard": {
    "enabled": true,
    "PreToolUse": [
      {
        "matcher": "run_command",
        "hooks": [
          {
            "type": "command",
            "command": "python3 ./pre_tool_guard.py",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

### `.agents/agents/<name>/agent.md`

Custom agent persona selected with `--agent <name>`:

```markdown
---
name: my-app
description: Custom host-controlled agent
tools:
  - read_file
mainAgent: true
---
You are a helpful assistant. Call host tools exclusively via `call_mcp_tool`.
```

---

## 5. Auxiliary Discovery Subcommands

### `agy models`

Outputs either tab-separated columns (non-TTY) or whitespace-padded columns (TTY):

```text
gemini-4-neon-low       Gemini 4 Neon (Low)
gemini-4-neon-medium    Gemini 4 Neon (Medium)
gemini-4-neon-high      Gemini 4 Neon (High)
gemini-4-neon-xhigh     Gemini 4 Neon (XHigh)
```

### `agy usage`

Outputs quota remaining buckets and UTC reset times (strip ANSI CSI/OSC sequences and spinner `\r` updates before parsing; ignore `1970-01-01` epoch placeholders):

```text
Quota:
Gemini Models          Weekly Limit Remaining     44%   2026-12-08 06:04 UTC
Gemini Models          Five Hour Limit Remaining  89%   2026-12-05 15:34 UTC
```

---

## 6. On-Disk Brain Transcripts

`agy` writes step-by-step JSONL transcripts under:

```text
~/.gemini/<app_data_dir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl
~/.gemini/<app_data_dir>/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl
```

`transcript.jsonl` is compact and may mark large fields in `truncated_fields` (e.g. `["content"]`); read the matching `step_index` entry in `transcript_full.jsonl` when full untruncated content is needed.
