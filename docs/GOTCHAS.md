# Production Gotchas & Hard-Won Lessons

Every item below came from real production bugs encountered while building autonomous orchestrators and interactive harnesses on top of `agy` CLI. All starter modules in `ts/` and `py/` implement these fixes by default.

---

## 1. 192 KB Single-Message Tail Truncation in `stream-json`

- **Symptom**: On long replayed transcripts or huge prompts sent via `--input-format stream-json`, the model suddenly forgets the latest user message or trailing tool result.
- **Root cause**: `agy` enforces a hard **192,000-byte** per-message cap on `{"event":"user","message":{"content":"..."}}` and truncates **from the end** (`<truncated N bytes>`), chopping off the most recent turns.
- **Fix**: Budget inline prompts strictly below **170,000 UTF-8 bytes** (`guard.ts` / `guard.py`):
  1. Offload bulky historical tool outputs (>4 KB) to staged files with head + tail previews inline.
  2. If the full prompt still exceeds 170 KB, write the complete transcript to `.agy-context/full-transcript.txt`, keep small pinned head anchors (opening goal, active plan) + a notice banner, and preserve the **trailing turns verbatim** at the end.

## 2. Silent Exit When Proxy Environment Variables Are Set

- **Symptom**: Spawning `agy` exits immediately with empty stdout or fails mysteriously inside containers/shells that export proxy variables.
- **Root cause**: The `agy` binary exits silently when `HTTP_PROXY`, `HTTPS_PROXY`, or `ALL_PROXY` (upper or lower case) are present in the child environment.
- **Fix**: Strip all six proxy env vars (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `http_proxy`, `https_proxy`, `all_proxy`) when constructing the child environment (`buildAgyEnv()` / `build_agy_env()`).

## 3. `--app_data_dir` Must Be a Relative Directory Name

- **Symptom**: Passing `--app_data_dir=/home/user/.gemini/my-profile` crashes at startup with `must not be absolute`.
- **Root cause**: `agy` resolves `--app_data_dir` relative to `~/.gemini/`.
- **Fix**: Pass only the basename / relative profile name (e.g., `--app_data_dir=antigravity-cli`). If an external env var (`AGY_APP_DATA_DIR`) contains an absolute path, normalize it to its basename first.

## 4. Don't Combine Effort-Suffixed `--model` With `--effort`

- **Symptom**: Validation error or unexpected reasoning level when calling `agy --model gemini-4-neon-high --effort low`.
- **Root cause**: `agy models` publishes effort-suffixed slugs (`<base>-low`, `<base>-medium`, `<base>-high`, `<base>-xhigh`). Passing a conflicting `--effort` flag alongside an effort-suffixed slug can conflict.
- **Fix**: Parse `agy models` into base families + `effortSlugs` map (`resolveAgyModelFlags()` / `resolve_agy_model_flags()`). When an exact effort slug exists, pass **only** `--model <slug>-<effort>`. Only append `--effort <level>` when passing a base model ID without an effort suffix.

## 5. Linux `MAX_ARG_STRLEN` (128 KiB) Breaks `-p "<prompt>"`

- **Symptom**: `E2BIG` / `Argument list too long` when passing large context packets via `-p` / `--print`.
- **Root cause**: Linux caps any single `argv[i]` string at `MAX_ARG_STRLEN` (128 KiB).
- **Fix**: Always stream prompts via `stdin` (raw text + EOF for one-shot mode, or `{"event":"user",...}\n` for `--input-format stream-json`). Feed `stdin` on a background thread/async writer while reading `stdout` so OS pipe buffers (~64 KB) never deadlock.

## 6. Default 3-Minute MCP Tool Timeout Breaks Human-in-the-Loop Pauses

- **Symptom**: A parked `agy` session holding a tool call (waiting for a user answer, quiz, or approval) fails after 180 seconds and loops or drops context.
- **Root cause**: `agy` defaults MCP `tools/call` timeout to 3m0s (180 seconds).
- **Fix**:
  1. Set `"timeoutSeconds": 86400` in `.agents/mcp_config.json`.
  2. Emit `notifications/progress` JSON-RPC notifications every 30s while a tool call carries `_meta.progressToken`.
  3. On host shutdown/abort, immediately close `stdin` and return an error result on held sockets so `agy` exits without lingering.

## 7. Retry Draft Duplication in `step_update`

- **Symptom**: Duplicated or garbled opening paragraphs in the UI when `agy` hits a transient model/tool error and retries.
- **Root cause**: `agy` streams `agent_response` deltas under `step_index: N`, then encounters an error and starts a replacement `agent_response` under `step_index: N+1` without emitting a tool step in between.
- **Fix**: Track `activeStepIndex`, `activeStepDone`, and `sawToolSinceLastAgent` in `AgyTurnAccumulator`. Whenever an error `step_update` arrives OR `step_index` changes while `!activeStepDone || !sawToolSinceLastAgent`, clear/roll back the prior text block before appending the new draft.

## 8. Short Turns May Skip `text_delta` and Only Populate `result.response`

- **Symptom**: Empty assistant reply on short one-shot responses even though `result.status === "SUCCESS"`.
- **Root cause**: Short turns sometimes emit `result.response` without preceding `step_update` (`agent_response`) delta lines.
- **Fix**: On `event: "result"` with `status === "SUCCESS"`, if accumulated delta text is empty and `result.response` is non-empty, emit `result.response` as the turn text.

## 9. `PreToolUse` Hook Ordering & `read_file` Confinement

- **Symptom**: In Pattern B, `agy` tries to inspect local files with built-in `read_file` or run `run_command` / `search_web` instead of calling your MCP tools.
- **Fix**:
  1. Define a custom agent in `.agents/agents/<name>/agent.md` restricting `tools: [read_file]` (or `[]` if you don't stage files/images).
  2. Pair it with fail-closed `PreToolUse` hooks in `.agents/hooks.json` that deny stray built-ins and validate `read_file` paths with `lstatSync(p).isFile()` + `realpathSync(p)` inside your allowlisted staging directories (preventing symlink escapes).
  3. Inline compact MCP tool schemas in `agent.md` and explicitly remind the model that `call_mcp_tool` requires all three top-level fields: `ServerName`, `ToolName`, and `Arguments`.

## 10. Process Group Reaping & Wrapper Subprocesses

- **Symptom**: Killing the spawned child leaves orphaned `agy.bin`, MCP servers, or shell subcommands running in the background.
- **Fix**:
  1. Spawn in a new POSIX session (`detached: true` in Node, `start_new_session=True` in Python) and terminate `-pgid` with `SIGTERM`, escalating to `SIGKILL` after a short grace period.
  2. If `agy` is invoked via a wrapper launcher (e.g., `sudo nsenter` / container wrapper) where the direct child PID is root-owned or wraps `agy.bin`, record `ppid` from the MCP bridge's `hello` handshake and/or inspect `/proc/<childPid>/task/<childPid>/children` to signal the user-owned `agy.bin` process directly.

## 11. ANSI & Spinner Overwrites in `agy models` / `agy usage`

- **Symptom**: Regexes fail to parse `agy models` or `agy usage` output.
- **Root cause**: `agy` may emit ANSI CSI/OSC escape codes and `\r`-delimited spinner frames, plus tab-separated columns in non-TTY pipes vs space-padded columns in a TTY.
- **Fix**: Strip ANSI sequences, keep only the substring after the last `\r` per line, and match `(?:\t+|\s{2,})` column separators.

## 12. Unix Domain Sockets Beat Localhost TCP Across Network Namespaces

- **Symptom**: MCP bridge fails to connect back to `127.0.0.1:<port>` when `agy` runs inside an isolated VPN/network namespace.
- **Root cause**: Network namespaces isolate loopback `127.0.0.1`, whereas `/tmp` (the host filesystem) is shared.
- **Fix**: Use a mode-`0600` Unix domain socket inside the temp workspace (`<cwd>/bridge.sock`) authenticated with a per-session random token.
