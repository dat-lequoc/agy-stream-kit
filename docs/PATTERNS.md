# Integration Patterns: Pattern A vs Pattern B

Most real-world `agy` integrations fall into one of two architectures. Picking the right one upfront saves weeks of friction.

---

## Pattern A: One-Shot Headless Worker / Supervisor

**Mental model:** `agy` *is* the agent. Your host is an orchestrator that schedules turns, passes scoped context, watches progress, enforces command safety, and collects artifacts.

```mermaid
flowchart LR
  Host["Host Orchestrator\n(Queue / Supervisor)"]
  WS["Workspace (.agents/)\nmcp_config.json + hooks.json"]
  AGY["agy --output-format stream-json\n(1 process per turn)"]
  Trace[".trace.ndjson +\nSaved conversation_id"]

  Host -->|"Prepare workspace"| WS
  Host -->|"Write prompt to stdin & close"| AGY
  WS -.->|"PreToolUse guard + Domain MCP tools"| AGY
  AGY -->|"NDJSON stdout\n(init, step_update, result)"| Host
  Host -->|"Persist UUID for --conversation resume"| Trace
```

### Key Traits
- **Real workspace**: `cwd` is the target repository or per-ticket working directory.
- **Built-in tools enabled**: `agy` reads/edits files and runs shell commands natively; a `PreToolUse` hook guards dangerous shell patterns (`rm -rf /`, `git push --force`, etc.).
- **Domain MCP tools**: Expose your app's own domain mutations (`record_result`, `read_evidence`, `ask_human`) through `.agents/mcp_config.json`.
- **Clean multi-turn resume**: Capture `conversation_id` from the first `init` / `step_update` / `result` event, persist it in your database, and pass `--conversation <uuid>` on subsequent follow-up turns (sending only the incremental follow-up message instead of re-sending the entire initial prompt).
- **Crash & timeout safety**: Launch with `start_new_session=True` / `detached: true` so the child owns its POSIX process group (`PGID == pid`), then reap the entire tree with `kill(-pgid, SIGTERM -> SIGKILL)` on timeout or user cancel.

### When to Choose Pattern A
- Background research/coding workers executing tasks on a repo
- CI/CD review bots or scheduled repo maintenance
- Multi-agent supervisors dispatching isolated workers

---

## Pattern B: Bidirectional Warm-Process LLM Backend

**Mental model:** *Your application* is the agent runtime. `agy` is an authenticated, KV-cached streaming model engine whose built-in tools are locked down and whose tool calls are routed back to your host process.

```mermaid
sequenceDiagram
  participant App as Host App / Agent Loop
  participant AGY as Warm agy Process (stream-json)
  participant Bridge as stdio mcp-bridge.mjs
  participant Sock as Host Unix Socket (0600)

  App->>AGY: stdin: {"event":"user","message":{"content":"..."}}
  AGY-->>App: stdout: init (conversation_id)
  AGY-->>App: stdout: step_update (agent_response text_delta)
  AGY->>Bridge: MCP tools/call (lookup_ticket)
  Bridge->>Sock: {"type":"call","rpcId":7,"name":"lookup_ticket",...}
  Note over Bridge,Sock: Held open! 30s progress heartbeats keep call alive (timeoutSeconds: 86400)
  Sock-->>App: Emit tool call to Host Runtime
  Note over App: Host executes tool OR waits for human input (e.g. quiz / approval)
  App->>Sock: resolveToolCall(result)
  Sock->>Bridge: {"type":"call_result","rpcId":7,"result":{...}}
  Bridge->>AGY: JSON-RPC tool result
  AGY-->>App: stdout: step_update (agent_response text_delta)
  AGY-->>App: stdout: result (SUCCESS)
  Note over AGY: Process stays parked in LRU pool waiting for next stdin user turn!
```

### Key Traits
- **Isolated temp workspace per session**: Created with `mkdtemp`, containing:
  1. `.agents/agents/<name>/agent.md` (`mainAgent: true`, `tools: [read_file]`)
  2. `.agents/hooks.json` with two fail-closed `PreToolUse` hooks:
     - Deny all built-in tools (`run_command`, `write_to_file`, `grep_search`, `search_web`, `invoke_subagent`, `schedule`, etc.)
     - Confine `read_file` strictly to `.agy-images/` and `.agy-context/` inside the temp workspace (checked via `lstatSync` + `realpathSync`)
  3. `.agents/mcp_config.json` launching a tiny stdio MCP shim connected back to your host over a mode-`0600` Unix domain socket (authenticated with a per-session random hex token using constant-time comparison).
- **Zero-latency tool pause/resume**: Because the Unix-socket MCP call can stay open for hours (`timeoutSeconds: 86400` + 30s `notifications/progress` heartbeats), your app can pause mid-turn while waiting on a human UI interaction (a form, quiz, approval modal, or long job) and resume the exact same `agy` process without losing KV cache.
- **3-tier session continuity**:
  1. **Hot**: Keep up to `N` (e.g. 8) idle `agy` processes parked in an LRU pool for hours; send the next user message straight over `stdin`.
  2. **Warm (`--conversation <uuid>`)**: If a process was evicted from RAM or the host restarted, respawn `agy --conversation <uuid>` and send only the newly appended user message.
  3. **Cold replay**: If the conversation diverged or `--conversation` is unavailable, replay a budget-guarded transcript (`<= 170 KB`, overflow staged to `.agy-context/`) into a fresh process.
- **Multimodal images & oversized context**: Stage images as files inside `.agy-images/` and oversized tool outputs inside `.agy-context/`, instructing the model to inspect them on demand with confined `read_file`.

### When to Choose Pattern B
- Interactive chat apps / tutoring harnesses / custom UIs with structured tool widgets
- Apps that already have a provider abstraction (like Pi / LangGraph / Vercel AI SDK / custom tool loop) and want to plug in `agy` as a provider
- Environments requiring strict host authority over file access, tool sandboxing, and human-in-the-loop pauses
