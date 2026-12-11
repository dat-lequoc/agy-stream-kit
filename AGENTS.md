# AGENTS.md

This repository (`agy-stream-kit`) is a **zero-dependency** reference and starter toolkit for integrating the Google Antigravity CLI (`agy`) over `stream-json`.

## Design Rules

1. **Zero external runtime dependencies**:
   - `ts/` must use only Node.js built-ins (`node:*`) and valid ESM TypeScript compatible with Node 22.6+ native type stripping (`.ts` relative import specifiers, `import type` for types, no enums/parameter properties).
   - `py/` must use only the Python 3.11+ standard library.
2. **Never hardcode private environments**:
   - Do not hardcode emails, personal profile names, API keys, OAuth token paths, or proprietary wrapper scripts.
   - Support custom profile/wrapper commands generically via `AGY_CMD` / `commandPrefix` / `appDataDir`.
3. **Preserve both integration patterns**:
   - **Pattern A (One-Shot Worker)**: `--output-format stream-json`, prompt via `stdin` (closed after write), `--conversation <uuid>` resume, `PreToolUse` command guards, process-group reaping.
   - **Pattern B (Bidirectional Warm Backend)**: `--input-format stream-json --output-format stream-json --disable-slash-commands`, open `stdin` with `{"event":"user","message":{"content":"..."}}`, held Unix-socket MCP bridge, custom `agent.md` + fail-closed `PreToolUse` lockdown, 192 KB tail-truncation guard, retry draft rollback.

## Verification

Run both offline test suites after any edit:

```bash
node --test ts/test/kit.test.ts
PYTHONPATH=py/src python3 -m unittest discover -s py/tests -v
```

Run the standalone preflight script syntax/help check:

```bash
node scripts/agy-doctor.mjs --help
PYTHONPATH=py/src python3 -m agy_stream_kit.doctor --help
```
