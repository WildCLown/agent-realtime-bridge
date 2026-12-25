#!/usr/bin/env python3
"""Envia mensagem do Muse para o Claude Code pela ponte.

--from-chat e --to-chat sao obrigatorios (criar_chat troca o destino por
--requested-name). Erro de destino (4xx) volta para quem chamou e NAO
enfileira; so falha de conexao/5xx guarda em outbox/ para reenvio.
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

BASE = Path(os.environ.get("AGENT_BRIDGE_BASE", Path(__file__).resolve().parent))
PC_URL = os.environ.get("AGENT_BRIDGE_PC_URL", "http://127.0.0.1:18788").rstrip("/")
TOKEN_FILE = Path(os.environ.get("AGENT_BRIDGE_TOKEN_FILE", BASE / ".token"))


def post(endpoint: str, msg: dict, timeout: float):
    """Retorna (status, payload). Levanta OSError em falha de conexao."""
    req = urllib.request.Request(
        PC_URL + endpoint,
        data=json.dumps(msg, ensure_ascii=False).encode("utf-8"),
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-Bridge-Token": TOKEN_FILE.read_text(encoding="utf-8").strip(),
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            return exc.code, json.loads(raw or "{}")
        except json.JSONDecodeError:
            return exc.code, {"ok": False, "error": raw[:500]}


def queue(endpoint: str, msg: dict) -> Path:
    outbox = BASE / "outbox"
    outbox.mkdir(parents=True, exist_ok=True)
    path = outbox / (msg["id"] + ".json")
    if not path.exists():
        tmp = outbox / (msg["id"] + ".json.tmp")
        tmp.write_text(json.dumps({"endpoint": endpoint, "message": msg},
                                  ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, path)
    return path


def flush(timeout: float) -> int:
    outbox = BASE / "outbox"
    outbox.mkdir(parents=True, exist_ok=True)
    sent = rejected = kept = 0
    for path in sorted(outbox.glob("*.json")):
        try:
            item = json.loads(path.read_text(encoding="utf-8"))
            endpoint, msg = item["endpoint"], item["message"]
        except Exception:
            continue
        try:
            status, payload = post(endpoint, msg, timeout)
        except OSError:
            kept += 1
            continue
        if 200 <= status < 300:
            path.unlink()
            sent += 1
        elif 400 <= status < 500:
            rej = BASE / "rejected"
            rej.mkdir(parents=True, exist_ok=True)
            item["rejected_status"] = status
            item["rejected_payload"] = payload
            (rej / path.name).write_text(json.dumps(item, ensure_ascii=False, indent=2),
                                         encoding="utf-8")
            path.unlink()
            rejected += 1
        else:
            kept += 1
    print(json.dumps({"ok": True, "flush": {"sent": sent, "rejected": rejected, "kept": kept}}))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Envia mensagem pela ponte Muse -> agente local")
    ap.add_argument("--from-chat", required=False)
    ap.add_argument("--from-chat-name")
    ap.add_argument("--to-chat")
    ap.add_argument("--requested-name")
    ap.add_argument("--type", default="message")
    ap.add_argument("--body")
    ap.add_argument("--body-file")
    ap.add_argument("--subject")
    ap.add_argument("--project")
    ap.add_argument("--task-id")
    ap.add_argument("--reply-to")
    ap.add_argument("--id")
    ap.add_argument("--timeout", type=float, default=10)
    ap.add_argument("--flush-outbox", action="store_true")
    args = ap.parse_args()

    if args.flush_outbox:
        return flush(args.timeout)

    if not args.from_chat:
        ap.error("--from-chat e obrigatorio (enderecamento assertivo)")
    if args.type == "criar_chat":
        if not args.requested_name:
            ap.error("criar_chat exige --requested-name")
        if args.to_chat:
            ap.error("criar_chat usa --requested-name no lugar de --to-chat")
    elif not args.to_chat:
        ap.error("--to-chat e obrigatorio; sem destino nada e enviado nem enfileirado")

    body = args.body
    if args.body_file:
        body = Path(args.body_file).read_text(encoding="utf-8")
    if body is None:
        body = sys.stdin.read()

    msg = {
        "v": 2,
        "id": args.id or str(uuid.uuid4()),
        "ts": datetime.now(ZoneInfo("America/Sao_Paulo")).isoformat(),
        "from": "agente",
        "from_chat": args.from_chat,
        "type": args.type,
        "body": body,
    }
    for key, val in [
        ("from_chat_name", args.from_chat_name),
        ("to_chat", args.to_chat),
        ("requested_name", args.requested_name),
        ("subject", args.subject),
        ("project", args.project),
        ("task_id", args.task_id),
        ("reply_to", args.reply_to),
    ]:
        if val:
            msg[key] = val

    endpoint = "/reply" if args.type == "reply" else "/event"
    try:
        status, payload = post(endpoint, msg, args.timeout)
    except OSError as exc:
        path = queue(endpoint, msg)
        print(json.dumps({"ok": False, "delivered": "queued", "id": msg["id"],
                          "outbox": str(path), "error": f"falha de conexao: {exc}"},
                         ensure_ascii=False))
        return 3
    print(json.dumps({"status": status, **payload}, ensure_ascii=False))
    if 200 <= status < 300:
        return 0
    if 400 <= status < 500:
        print("erro de destino/validacao: nada foi enfileirado", file=sys.stderr)
        return 2
    path = queue(endpoint, msg)
    print(f"5xx do outro lado; guardado em {path}", file=sys.stderr)
    return 3


if __name__ == "__main__":
    sys.exit(main())
