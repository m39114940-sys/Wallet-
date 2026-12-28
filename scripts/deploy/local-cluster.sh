#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: local-cluster.sh [--help] [--nodes 4] [--base-port 7000]

Starts a local multi-node cluster for dry-run validation. No real network.
EOF
}

NODES=4
BASE_PORT=7000

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --nodes) NODES="$2"; shift 2 ;;
    --base-port) BASE_PORT="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "node not found" >&2; exit 1
fi

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DATA_ROOT="${TMPDIR:-/tmp}/snn-local-cluster"
rm -rf "$DATA_ROOT"
mkdir -p "$DATA_ROOT"

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT

for i in $(seq 1 "$NODES"); do
  PORT=$((BASE_PORT + i - 1))
  DIR="$DATA_ROOT/node$i"
  mkdir -p "$DIR"
  echo "starting node $i on port $PORT"
  # Placeholder: real node startup depends on chain-node CLI; keep dry-run.
  node -e "console.log('dry-run node $i port $PORT'); setInterval(()=>{}, 1000)" &
  PIDS+=("$!")
done

sleep 2
echo "Cluster started (dry-run). Press Ctrl+C to stop."
wait
