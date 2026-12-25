#!/usr/bin/env python3
"""Testes isolados do lado do agente (portas/base temporarias)."""
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
CHAT = "agent-chat-1"
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + name + (f" :: {detail}" if detail and not cond else ""))


def req(method, url, payload=None, token=None):
    data = json.dumps(payload).encode() if payload is not None else None
    r = urllib.request.Request(url, data=data, method=method,
                               headers={"Content-Type": "application/json",
                                        **({"X-Bridge-Token": token} if token else {})})
    try:
        with urllib.request.urlopen(r, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or "{}")


def main():
    tmp = Path(tempfile.mkdtemp(prefix="agent-bridge-test-"))
    (tmp / "chats.json").write_text(json.dumps({"v": 1, "chats": [
        {"id": CHAT, "name": "Bridge home chat",
         "bridge_home": True, "claude_chat": None}]}), encoding="utf-8")
    (tmp / ".token").write_text("token-de-teste\n", encoding="utf-8")
    env = {**os.environ, "AGENT_BRIDGE_BASE": str(tmp), "AGENT_BRIDGE_PORT": "18797"}
    server = subprocess.Popen([sys.executable, str(HERE / "server.py")], env=env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    base = "http://127.0.0.1:18797"
    try:
        for _ in range(50):
            try:
                s, _p = req("GET", base + "/health")
                if s == 200:
                    break
            except OSError:
                time.sleep(0.1)
        s, p = req("GET", base + "/health")
        check("health 200", s == 200 and p.get("ok"))
        s, _ = req("GET", base + "/chats")
        check("chats sem token 401", s == 401, str(s))
        s, p = req("GET", base + "/chats", token="token-de-teste")
        check("chats com token lista o chat da ponte",
              s == 200 and p["chats"][0]["id"] == CHAT)
        s, p = req("POST", base + "/inbox",
                   {"from_chat": "bridge-home", "type": "message", "body": "oi"},
                   token="token-de-teste")
        check("sem to_chat -> 422 com lista", s == 422 and len(p.get("chats", [])) == 1, str((s, p)))
        check("sem destino nada enfileirado", not list((tmp / "inbox").rglob("*.json")))
        s, p = req("POST", base + "/inbox",
                   {"from_chat": "bridge-home", "to_chat": "nao-existe", "body": "oi"},
                   token="token-de-teste")
        check("destino desconhecido -> 422", s == 422, str(s))
        check("desconhecido nada enfileirado", not list((tmp / "inbox").rglob("*.json")))
        s, _ = req("POST", base + "/inbox",
                   {"type": "criar_chat", "from_chat": "x"}, token="token-de-teste")
        check("criar_chat sem requested_name -> 422", s == 422, str(s))
        s, _ = req("POST", base + "/inbox",
                   {"type": "criar_chat", "requested_name": "projeto-a"},
                   token="token-de-teste")
        check("criar_chat sem from_chat -> 422", s == 422, str(s))
        msg = {"id": "msg-teste-1", "from_chat": "bridge-home", "to_chat": CHAT,
               "type": "message", "body": "ping"}
        s, p = req("POST", base + "/inbox", msg, token="token-de-teste")
        check("mensagem enderecada enfileira", s == 200 and p.get("delivered") == "queued", str((s, p)))
        s, p = req("POST", base + "/inbox", msg, token="token-de-teste")
        check("mesmo id nao duplica", s == 200 and p.get("delivered") == "duplicate"
              and len(list((tmp / "inbox").rglob("*.json"))) == 1, str((s, p)))
        s, p = req("POST", base + "/inbox",
                   {"id": "msg-teste-2", "from_chat": "bridge-home",
                    "to_chat": "Bridge home chat", "body": "por nome"},
                   token="token-de-teste")
        check("destino por nome exato resolve", s == 200 and p.get("to_chat") == CHAT, str((s, p)))

        # send_to_claude: sem destino falha antes de qualquer fila
        env2 = {**env, "AGENT_BRIDGE_PC_URL": "http://127.0.0.1:18798"}
        r = subprocess.run([sys.executable, str(HERE / "send_to_agent.py"),
                            "--from-chat", CHAT, "--body", "oi"],
                           env=env2, capture_output=True, text=True)
        check("send sem --to-chat erro e nao enfileira",
              r.returncode != 0 and not list((tmp / "outbox").glob("*.json")))
        # send com PC fora do ar enfileira; flush sem PC mantem
        r = subprocess.run([sys.executable, str(HERE / "send_to_agent.py"),
                            "--from-chat", CHAT, "--to-chat", "bridge-home",
                            "--body", "oi", "--id", "out-1", "--timeout", "2"],
                           env=env2, capture_output=True, text=True)
        check("send sem conexao enfileira (exit 3)",
              r.returncode == 3 and (tmp / "outbox" / "out-1.json").exists(), r.stdout + r.stderr)
        r = subprocess.run([sys.executable, str(HERE / "send_to_agent.py"),
                            "--flush-outbox", "--timeout", "2"],
                           env=env2, capture_output=True, text=True)
        check("flush sem PC mantem fila",
              (tmp / "outbox" / "out-1.json").exists() and '"kept": 1' in r.stdout, r.stdout)
    finally:
        server.terminate()
        server.wait(timeout=5)
    failed = [n for n, ok, _ in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} testes passaram")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
