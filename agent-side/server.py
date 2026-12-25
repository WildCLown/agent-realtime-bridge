#!/usr/bin/env python3
"""Servidor da ponte Muse <-> agente local (lado do agente).

Escuta so em 127.0.0.1:18787. O tunel SSH (-R) faz o PC alcancar este
servidor como localhost:18787. Enderecamento assertivo: sem to_chat ou
destino desconhecido -> 422 com a lista de chats, nada e enfileirado.
Unica excecao: type=criar_chat usa requested_name e pousa no chat da ponte.
"""
import hmac
import json
import os
import re
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(os.environ.get("AGENT_BRIDGE_BASE", Path(__file__).resolve().parent))
PORT = int(os.environ.get("AGENT_BRIDGE_PORT", "18787"))
TOKEN_FILE = Path(os.environ.get("AGENT_BRIDGE_TOKEN_FILE", BASE / ".token"))
SAFE_ID = re.compile(r"[^A-Za-z0-9._-]")


def load_token() -> str:
    return TOKEN_FILE.read_text(encoding="utf-8").strip()


def load_chats() -> list[dict]:
    data = json.loads((BASE / "chats.json").read_text(encoding="utf-8"))
    return data.get("chats", [])


def public_chats(chats: list[dict]) -> list[dict]:
    return [
        {
            "id": c["id"],
            "name": c["name"],
            "bridge_home": bool(c.get("bridge_home")),
            "claude_chat": c.get("claude_chat"),
        }
        for c in chats
    ]


def resolve_chat(chats: list[dict], ref):
    if not ref or not isinstance(ref, str):
        return None
    for c in chats:
        if c["id"] == ref or c["name"] == ref:
            return c
    return None


def bridge_home(chats: list[dict]):
    for c in chats:
        if c.get("bridge_home"):
            return c
    return None


class Handler(BaseHTTPRequestHandler):
    server_version = "AgentBridge/1"

    def log_message(self, fmt, *args):  # sem corpo/token no log
        print(f"{datetime.now(timezone.utc).isoformat()} {self.command} {self.path}", flush=True)

    def send_json(self, status: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authorized(self) -> bool:
        given = self.headers.get("X-Bridge-Token", "")
        try:
            expected = load_token()
        except OSError:
            return False
        return bool(given) and hmac.compare_digest(given, expected)

    def do_GET(self):
        if self.path == "/health":
            try:
                n = len(load_chats())
            except Exception:
                n = -1
            self.send_json(200, {"ok": True, "service": "agent-bridge", "side": "agente",
                                 "chats": n, "ts": datetime.now(timezone.utc).isoformat()})
            return
        if self.path == "/chats":
            if not self.authorized():
                self.send_json(401, {"ok": False, "error": "token ausente ou invalido"})
                return
            self.send_json(200, {"ok": True, "chats": public_chats(load_chats())})
            return
        self.send_json(404, {"ok": False, "error": "rota desconhecida"})

    def do_POST(self):
        if self.path != "/inbox":
            self.send_json(404, {"ok": False, "error": "rota desconhecida"})
            return
        if not self.authorized():
            self.send_json(401, {"ok": False, "error": "token ausente ou invalido"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            msg = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(msg, dict):
                raise ValueError("payload nao e objeto")
        except Exception as exc:
            self.send_json(400, {"ok": False, "error": f"JSON invalido: {exc}"})
            return

        chats = load_chats()
        listing = public_chats(chats)
        mtype = msg.get("type") or "message"

        if not msg.get("from_chat"):
            self.send_json(422, {"ok": False,
                                 "error": "from_chat e obrigatorio (enderecamento assertivo)",
                                 "chats": listing})
            return

        if mtype == "criar_chat":
            if not msg.get("requested_name"):
                self.send_json(422, {"ok": False,
                                     "error": "criar_chat exige requested_name e from_chat",
                                     "chats": listing})
                return
            if msg.get("to_chat"):
                dest = resolve_chat(chats, msg["to_chat"])
                if dest is None:
                    self.send_json(422, {"ok": False, "error": "to_chat desconhecido",
                                         "chats": listing})
                    return
            else:
                dest = bridge_home(chats)
                if dest is None:
                    self.send_json(422, {"ok": False, "error": "sem chat da ponte registrado",
                                         "chats": listing})
                    return
        else:
            if not msg.get("to_chat"):
                self.send_json(422, {"ok": False,
                                     "error": "to_chat e obrigatorio; sem destino nada e entregue",
                                     "chats": listing})
                return
            dest = resolve_chat(chats, msg["to_chat"])
            if dest is None:
                self.send_json(422, {"ok": False, "error": "to_chat desconhecido",
                                     "chats": listing})
                return

        msg_id = str(msg.get("id") or uuid.uuid4())
        msg["id"] = msg_id
        msg.setdefault("v", 2)
        msg.setdefault("from", "claude-code")
        msg["to_chat"] = dest["id"]
        msg["_received_at"] = datetime.now(timezone.utc).isoformat()

        fname = SAFE_ID.sub("_", msg_id) + ".json"
        for stage in ("inbox", "processing", "processed"):
            if (BASE / stage / dest["id"] / fname).exists():
                self.send_json(200, {"ok": True, "delivered": "duplicate",
                                     "id": msg_id, "to_chat": dest["id"]})
                return

        inbox = BASE / "inbox" / dest["id"]
        inbox.mkdir(parents=True, exist_ok=True)
        tmp = inbox / (fname + ".tmp")
        tmp.write_text(json.dumps(msg, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, inbox / fname)  # escrita atomica
        print(f"inbox id={msg_id} type={mtype} to_chat={dest['id']}", flush=True)
        self.send_json(200, {"ok": True, "delivered": "queued",
                             "id": msg_id, "to_chat": dest["id"]})


if __name__ == "__main__":
    for d in ("inbox", "processing", "processed", "outbox", "rejected", "logs", "state"):
        (BASE / d).mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"agent-bridge (agente) em 127.0.0.1:{PORT}, base={BASE}", flush=True)
    server.serve_forever()
