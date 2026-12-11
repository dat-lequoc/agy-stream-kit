#!/usr/bin/env bash
# Inspect raw NDJSON events emitted by `agy --output-format stream-json`.
#
# Usage:
#   ./scripts/agy-probe.sh "Reply with exactly: pong"
#   ./scripts/agy-probe.sh --bidi "Reply with exactly: pong"
set -euo pipefail

BIDI=0
if [[ "${1:-}" == "--bidi" ]]; then
  BIDI=1
  shift
fi

if [[ $# -lt 1 || "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'EOF'
Usage: ./scripts/agy-probe.sh [--bidi] "<prompt>" [extra agy flags...]

Modes:
  (default)  One-shot mode: pipes raw prompt to stdin with --output-format stream-json
  --bidi     Bidirectional mode: sends {"event":"user","message":{"content":"..."}}
             with --input-format stream-json --output-format stream-json

Environment:
  AGY_BIN    Override agy binary path (default: agy)
EOF
  exit 0
fi

PROMPT="$1"
shift
AGY_BIN="${AGY_BIN:-agy}"

# Strip proxy env vars because `agy` exits silently when they are set.
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

if [[ "$BIDI" -eq 1 ]]; then
  PAYLOAD="$(python3 -c 'import json, sys; print(json.dumps({"event": "user", "message": {"content": sys.argv[1]}}))' "$PROMPT")"
  printf '%s\n' "$PAYLOAD" | "$AGY_BIN" \
    --input-format stream-json \
    --output-format stream-json \
    --disable-slash-commands \
    --dangerously-skip-permissions \
    "$@"
else
  printf '%s\n' "$PROMPT" | "$AGY_BIN" \
    --output-format stream-json \
    --dangerously-skip-permissions \
    "$@"
fi
