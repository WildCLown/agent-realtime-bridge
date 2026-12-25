#!/usr/bin/env bash
# Tunel SSH persistente Muse <-> computador do usuário (loop de reconexao).
# -R 18787: no PC, localhost:18787 -> servidor do Muse (Claude -> Muse)
# -L 18788: no Muse, localhost:18788 -> channel MCP do PC (Muse -> Claude)
set -u
BASE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$BASE/logs"
: "${BRIDGE_SSH_TARGET:?set BRIDGE_SSH_TARGET=user@host}"
echo $$ > "$BASE/logs/tunnel.pid"
while true; do
  echo "$(date -Is) abrindo tunel" >> "$BASE/logs/tunnel.log"
  ssh -N \
    -o BatchMode=yes \
    -o StrictHostKeyChecking=accept-new \
    -o ConnectTimeout=20 \
    -o IdentitiesOnly=yes \
    -i "$HOME/.ssh/id_ed25519" \
    -o ServerAliveInterval=30 \
    -o ServerAliveCountMax=3 \
    -o ExitOnForwardFailure=yes \
    -R 127.0.0.1:18787:127.0.0.1:18787 \
    -L 127.0.0.1:18788:127.0.0.1:18788 \
    "$BRIDGE_SSH_TARGET" >> "$BASE/logs/tunnel.log" 2>&1
  echo "$(date -Is) tunel caiu (exit $?), reconectando em 10s" >> "$BASE/logs/tunnel.log"
  sleep 10
done
