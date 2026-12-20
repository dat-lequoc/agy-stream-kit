# agy-stream-kit

Zero-dependency instructions, protocol reference, preflight scripts, and starter kits (**TypeScript/Node** + **Python**) for integrating the Google Antigravity CLI (`agy`) over structured JSON streaming (`stream-json`).

Drop this repo into your workflow (or hand [`SKILL.md`](./SKILL.md) to a coding agent) whenever you want to drive `agy` headlessly from an application, orchestrator, or agent harness without rediscovering subtle CLI transport quirks.

---

## Choose Your Integration Pattern

| Dimension | **Pattern A: One-Shot Headless Worker** | **Pattern B: Bidirectional Warm-Process Backend** |
| :--- | :--- | :--- |
| **Best for** | Autonomous coding/research workers, task queues, CI bots, supervisors that should use `agy`'s built-in file/shell tools | Chat apps, custom agent runtimes, tutors, IDE bridges where *your app* owns the tool loop and conversation UI |
| **CLI flags** | `--output-format stream-json --dangerously-skip-permissions` | `--input-format stream-json --output-format stream-json --disable-slash-commands --agent <custom>` |
| **Prompt transport** | Write raw prompt text to `stdin`, then close `stdin` (avoids Linux 128 KiB `MAX_ARG_STRLEN`) | Keep `stdin` open; write one NDJSON line per turn: `{"event":"user","message":{"content":"..."}}` |
| **Multi-turn state** | Respawn per turn with `--conversation <uuid>` | Keep warm `agy` process parked in RAM (KV-cache friendly); fall back to `--conversation <uuid>` if evicted |
| **Tool authority** | `agy` runs its own built-ins + your MCP tools; guard dangerous shell calls via `PreToolUse` hook | Lock down `agy` built-ins via custom `agent.md` + `PreToolUse` deny hooks; intercept your app's tools via a held Unix-socket MCP bridge |
| **Starter modules** | TS: [`ts/src/runner.ts`](./ts/src/runner.ts)<br>Py: [`py/src/agy_stream_kit/runner.py`](./py/src/agy_stream_kit/runner.py) | TS: [`ts/src/session.ts`](./ts/src/session.ts) + [`ts/src/mcp-bridge.ts`](./ts/src/mcp-bridge.ts)<br>Py: [`py/src/agy_stream_kit/session.py`](./py/src/agy_stream_kit/session.py) |

Read [`docs/PATTERNS.md`](./docs/PATTERNS.md) for architecture diagrams and end-to-end lifecycles.

---

## Quick Start

### 1. Run the Preflight Doctor

Verify your local `agy` binary, environment variables, OAuth profile discovery, models, and quota parsing:

```bash
# Node (22+)
node scripts/agy-doctor.mjs
node scripts/agy-doctor.mjs --json
node scripts/agy-doctor.mjs --live   # optional live stream-json echo turn

# Python (3.11+)
PYTHONPATH=py/src python3 -m agy_stream_kit.doctor
PYTHONPATH=py/src python3 -m agy_stream_kit.doctor --json
```

Or inspect raw NDJSON events straight from `agy`:

```bash
./scripts/agy-probe.sh "Reply with exactly: pong"
./scripts/agy-probe.sh --bidi "Reply with exactly: pong"
```

### 2. TypeScript / Node (Zero Runtime Dependencies, Node 22.6+ Native TS)

```ts
import { runAgyTurn, AgySession } from "./ts/src/index.ts";

// Pattern A: One-shot autonomous turn (resume later via result.conversationId)
const turn = await runAgyTurn({
  prompt: "Summarize the git status of this workspace.",
  cwd: process.cwd(),
  effort: "medium",
  onTextDelta: (delta) => process.stdout.write(delta),
});
console.log("\nConversation:", turn.conversationId);

// Pattern B: Persistent bidirectional session with host-controlled MCP tools
const session = await AgySession.start({
  systemPrompt: "You are a concise assistant. Use tools when needed.",
  tools: [
    {
      name: "lookup_ticket",
      description: "Fetch a ticket summary by ID.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  ],
  onToolCall: async (call) => ({
    content: [{ type: "text", text: `Ticket ${call.arguments.id}: Open` }],
  }),
});

const r1 = await session.send("Check ticket T-42", {
  onTextDelta: (d) => process.stdout.write(d),
});
const r2 = await session.send("And summarize it in 5 words.");
await session.close();
```

### 3. Python (3.11+, Stdlib Only)

```python
from agy_stream_kit import run_agy_turn, AgySession

# Pattern A: One-shot headless worker turn
res = run_agy_turn(
    "Summarize the files in this directory.",
    cwd=".",
    effort="medium",
    on_text_delta=lambda d: print(d, end="", flush=True),
)
print("\nConversation:", res.conversation_id)

# Pattern B: Persistent bidirectional stream-json session
with AgySession(cwd=".", effort="medium") as session:
    r1 = session.send("Remember the codeword: ALBATROSS.")
    r2 = session.send("What was the codeword?")
    print(r2.text)
```

---

## Repository Map

```text
agy-stream-kit/
├── SKILL.md                     # Drop-in agent skill for integrating agy stream-json into any repo
├── AGENTS.md                    # Repo conventions & verification commands for coding agents
├── docs/
│   ├── PROTOCOL.md              # CLI flags, stdin/stdout NDJSON schema, models/usage subcommands
│   ├── PATTERNS.md              # Pattern A vs Pattern B architecture, MCP tool holding, warm pools
│   └── GOTCHAS.md               # Hard-won production pitfalls & exact fixes
├── scripts/
│   ├── agy-doctor.mjs           # Standalone Node preflight diagnostic CLI
│   └── agy-probe.sh             # Raw NDJSON event inspector for one-shot & bidirectional modes
├── ts/                          # Zero-dependency TypeScript starter kit + examples + tests
│   ├── src/
│   │   ├── binary.ts            # Binary discovery, proxy-var cleanup, models/usage parsers
│   │   ├── events.ts            # NDJSON parser + retry-safe AgyTurnAccumulator
│   │   ├── guard.ts             # 192 KB single-message tail-truncation guard & overflow staging
│   │   ├── runner.ts            # Pattern A: one-shot runner + PreToolUse guard + PGID kill
│   │   ├── mcp-bridge.ts        # Pattern B: Unix-socket MCP bridge + custom agent lockdown
│   │   └── session.ts           # Pattern B: warm bidirectional AgySession + LRU process pool
│   ├── examples/
│   └── test/kit.test.ts
└── py/                          # Zero-dependency Python 3.11+ starter kit + examples + tests
    ├── src/agy_stream_kit/
    │   ├── binary.py            # Binary & relative --app_data_dir discovery, proxy-var cleanup
    │   ├── events.py            # NDJSON parser + retry-safe AgyTurnAccumulator
    │   ├── guard.py             # 192 KB single-message tail-truncation guard & overflow staging
    │   ├── workspace.py         # .agents/mcp_config.json & PreToolUse hook generators
    │   ├── runner.py            # Pattern A: one-shot runner + setsid/killpg + NDJSON trace
    │   ├── session.py           # Pattern B: persistent bidirectional AgySession
    │   └── doctor.py            # Preflight CLI (`python -m agy_stream_kit.doctor`)
    ├── examples/
    └── tests/test_kit.py
```

---

## Using This Repo With AI Coding Agents

Copy [`SKILL.md`](./SKILL.md) (plus [`docs/PROTOCOL.md`](./docs/PROTOCOL.md) and [`docs/GOTCHAS.md`](./docs/GOTCHAS.md)) into your project's skills directory (for example `.agents/skills/agy-stream-kit/`), or point your agent directly at this repository. It gives the agent the exact wire contract, checklists, and starter modules to wire up `agy` cleanly on the first pass.

---

## Running Tests

Both suites run completely offline using fake `agy` harnesses (no credentials or network calls required):

```bash
# TypeScript tests (Node 22.6+)
node --test ts/test/kit.test.ts

# Python tests (Python 3.11+)
PYTHONPATH=py/src python3 -m unittest discover -s py/tests -v
```

## License

[MITNC-1.0](LICENSE)
