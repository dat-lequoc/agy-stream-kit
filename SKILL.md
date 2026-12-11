---
name: agy-stream-kit
description: Integrate the Google Antigravity CLI (`agy`) into any TypeScript/Node or Python application using `--output-format stream-json` (one-shot autonomous workers) or `--input-format stream-json --output-format stream-json` (persistent bidirectional LLM backend with held MCP tool interception). Use when building an app, harness, bot, or orchestrator backed by `agy` CLI.
---

# Integrating `agy` CLI via `stream-json`

Before writing integration code, read [`docs/PROTOCOL.md`](docs/PROTOCOL.md) and [`docs/GOTCHAS.md`](docs/GOTCHAS.md) in this repository (or inspect the starter modules under `ts/src/` and `py/src/agy_stream_kit/`).

## Step 1: Pick the Right Pattern

Choose **one** of these two patterns before scaffolding:

- **Pattern A — One-Shot Headless Worker/Supervisor**
  - Use when `agy` should act as an autonomous agent with its built-in file/shell tools inside a real workspace, optionally augmented with your MCP tools.
  - Flags: `--output-format stream-json --dangerously-skip-permissions [--model ...] [--effort ...] [--conversation <uuid>]`
  - Feed raw prompt text over `stdin` and close `stdin` (never pass large prompts via `-p`).
  - Persist `conversation_id` from `init` / `step_update` / `result` events to resume later with `--conversation <uuid>`.
  - Reference implementation: [`ts/src/runner.ts`](ts/src/runner.ts) / [`py/src/agy_stream_kit/runner.py`](py/src/agy_stream_kit/runner.py).

- **Pattern B — Bidirectional Warm-Process LLM Backend**
  - Use when *your application* owns the tool loop, UI, or prompt state and you only want `agy` as a streaming model/session runtime.
  - Flags: `--agent <name> --input-format stream-json --output-format stream-json --disable-slash-commands --dangerously-skip-permissions [--model ...] [--conversation <uuid>]`
  - Keep `stdin` open and send one NDJSON object per turn:
    ```json
    {"event":"user","message":{"content":"..."}}
    ```
  - Generate an isolated temp workspace with:
    1. `.agents/agents/<name>/agent.md` (`mainAgent: true`, minimal built-in tools like `read_file` only if staging images/context).
    2. `.agents/hooks.json` with `PreToolUse` hooks denying stray built-ins (and confining `read_file` to staged directories only).
    3. `.agents/mcp_config.json` with `"timeoutSeconds": 86400` pointing to a stdio MCP bridge connected back to your host process over a mode-`0600` Unix domain socket.
  - Hold MCP `tools/call` responses open (sending `notifications/progress` every ~30s when a `progressToken` is present) while your app executes the tool or waits for user input, then resolve over the socket to resume with warm KV cache.
  - Reference implementation: [`ts/src/session.ts`](ts/src/session.ts) + [`ts/src/mcp-bridge.ts`](ts/src/mcp-bridge.ts) / [`py/src/agy_stream_kit/session.py`](py/src/agy_stream_kit/session.py).

## Step 2: Mandatory Production Safeguards

Never ship an `agy` integration without verifying all 8 of these:

1. **Strip proxy env vars**: Remove `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (upper and lower case) from the child env — `agy` exits silently when proxy env vars are present.
2. **Relative `--app_data_dir` only**: If passing `--app_data_dir`, pass only a relative directory name under `~/.gemini/` (e.g. `antigravity-cli`), never an absolute path.
3. **Never pass conflicting `--model <slug>-<effort>` + `--effort`**: When `agy models` publishes effort-suffixed slugs (e.g. `gemini-4-neon-high`), pass only `--model <slug>-<effort>`. Only append `--effort` for base model IDs without an effort suffix.
4. **Guard the 192 KB `stream-json` input cliff**: `agy --input-format stream-json` truncates `event: "user"` messages over 192,000 bytes **from the tail**. Budget inline messages to `<= 170,000` UTF-8 bytes, keeping pinned head anchors + verbatim trailing turns, and stage overflow into `.agy-context/*.txt` readable via confined `read_file`.
5. **Handle retry draft rollbacks**: When `step_update` reports an error state or switches to a new `agent_response` `step_index` without an intervening tool step or `DONE` state, discard the prior draft text block so retried responses aren't duplicated.
6. **Lift MCP tool timeouts**: Set `"timeoutSeconds": 86400` in `.agents/mcp_config.json` whenever a host-intercepted tool might block waiting on humans or long jobs (default is 180s).
7. **Reap the entire process group**: Launch in its own session (`detached: true` / `start_new_session=True`) and signal `-pgid` (`SIGTERM` then `SIGKILL`) on timeout/cancel/shutdown so background child processes don't leak.
8. **Fallback to `result.response`**: For very short turns, `agy` may emit `result.response` without prior `agent_response` `text_delta` events. Always fall back to `result.response` if accumulated delta text is empty.

## Step 3: Verify Before Shipping

1. Run `node scripts/agy-doctor.mjs` (or `python3 -m agy_stream_kit.doctor`) in the target environment.
2. Write offline unit tests using a mock executable that replays NDJSON fixtures (`init`, `step_update` deltas, retry discard, `tool` step, `result` success/error) so CI does not depend on live credentials.
