#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: prepare-node.sh [--help] [--node-version 20] [--install-dir /opt/snn]

Prepares a fresh node: checks Node, installs deps, creates keys, writes sample config, installs systemd unit.
No secrets are embedded. Configure secrets via environment or files after run.
EOF
}

NODE_VERSION="20"
INSTALL_DIR="/opt/snn"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --node-version) NODE_VERSION="$2"; shift 2 ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

echo "Checking Node.js..."
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found. Install Node >=${NODE_VERSION}." >&2
  exit 1
fi
NODE_MAJOR="$(node -e 'process.stdout.write(process.versions.node.split(".")[0])')"
if [[ "$NODE_MAJOR" -lt "$NODE_VERSION" ]]; then
  echo "Node ${NODE_MAJOR} < required ${NODE_VERSION}" >&2
  exit 1
fi

echo "Install dir: $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
if [[ ! -f package.json ]]; then
  echo "Run from repository root (package.json missing)." >&2
  exit 1
fi

echo "Installing dependencies (npm ci)..."
npm ci

echo "Creating data directories..."
mkdir -p "$INSTALL_DIR/data" "$INSTALL_DIR/keys" "$INSTALL_DIR/logs"

echo "Generating sample config..."
cat > "$INSTALL_DIR/config.sample.json" <<'JSON'
{
  "chainId": "snn-testnet",
  "dataDir": "/opt/snn/data",
  "p2pPort": 7000,
  "rpcPort": 8000,
  "metricsPort": 9000,
  "tls": { "enabled": true, "cert": "/opt/snn/tls/cert.pem", "key": "/opt/snn/tls/key.pem" }
}
JSON

echo "systemd unit template written to $INSTALL_DIR/snn-node.service.example"
cat > "$INSTALL_DIR/snn-node.service.example" <<'UNIT'
[Unit]
Description=SmartNode Network node
After=network-online.target

[Service]
Type=simple
User=snn
WorkingDirectory=/opt/snn
ExecStart=/usr/bin/node node/chain-node.js --config /opt/snn/config.json
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

echo "Done. Configure TLS and secrets before starting."
