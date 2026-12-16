#!/usr/bin/env bash
# Keeps the paper trader running: if it stops on its own, start it again after 10 s.
# Stop it with Ctrl+C (or by stopping this loop).
cd "$(dirname "$0")/.." || exit 1
export PAPER_DELAY_SEC="${PAPER_DELAY_SEC:-0}" PAPER_EXIT_AT_SEC="${PAPER_EXIT_AT_SEC:-240}"
while true; do
  echo "=== paper trader start $(date '+%Y-%m-%d %H:%M:%S') ==="
  npx tsx --env-file-if-exists=.env scripts/paper-caller.ts live 0
  echo "=== paper trader berhenti (kode $?) $(date '+%Y-%m-%d %H:%M:%S') · restart dalam 10 dtk ==="
  sleep 10
done
