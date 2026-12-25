#!/usr/bin/env bash
# Health-check idempotente da ponte (lado do Muse): servidor + tunel + outbox.
# Chamado pelo hook do chat da ponte no maximo 1x/min; seguro rodar a mao.
set -u
BASE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$BASE/logs" "$BASE/state"
exec 9>"$BASE/state/ensure.lock"
flock -n 9 || exit 0

if ! curl -fsS --max-time 3 http://127.0.0.1:18787/health >/dev/null 2>&1; then
  echo "$(date -Is) servidor fora do ar, subindo" >> "$BASE/logs/ensure.log"
  nohup python3 "$BASE/server.py" >> "$BASE/logs/server.log" 2>&1 &
  echo $! > "$BASE/logs/server.pid"
  for _ in 1 2 3 4 5; do
    curl -fsS --max-time 2 http://127.0.0.1:18787/health >/dev/null 2>&1 && break
    sleep 1
  done
fi

tunnel_alive=0
if [ -f "$BASE/logs/tunnel.pid" ]; then
  pid="$(cat "$BASE/logs/tunnel.pid" 2>/dev/null || true)"
  if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null && grep -qa tunnel.sh "/proc/$pid/cmdline" 2>/dev/null; then
    tunnel_alive=1
  fi
fi
if [ "$tunnel_alive" -eq 0 ]; then
  echo "$(date -Is) tunel fora do ar, subindo" >> "$BASE/logs/ensure.log"
  nohup bash "$BASE/tunnel.sh" >/dev/null 2>&1 &
fi

# Reenvia fila (falha de conexao mantem; 4xx vira rejected/)
python3 "$BASE/send_to_claude.py" --flush-outbox --timeout 5 >> "$BASE/logs/ensure.log" 2>&1 || true
exit 0
