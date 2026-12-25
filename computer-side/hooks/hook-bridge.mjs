#!/usr/bin/env node
// Hook Stop/Notification do Claude Code -> ponte Muse–agente local.
//
// Regras:
// - Nunca bloqueia a sessão: timeout de ~3 s, qualquer erro vira fila local
//   (outbox/), sempre sai com código 0.
// - Privacidade por vínculo: só envia a partir de chat LIGADO a um chat do
//   Muse, e só para esse chat par. Chat sem vínculo não manda nada.
//   O vínculo é resolvido por: links.json (session_id -> nome, manual) ou
//   cwd da sessão == cwd registrado na conexão do chat, com heartbeat fresco
//   e correspondência ÚNICA. Ambiguidade (dois chats no mesmo cwd) = silêncio.
// - Token lido de ../token.txt (ou AGENT_BRIDGE_TOKEN_FILE); nunca impresso.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HOOKS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.AGENT_BRIDGE_ROOT
  ? path.resolve(process.env.AGENT_BRIDGE_ROOT)
  : path.resolve(HOOKS_DIR, "..");
const AGENT_URL = (process.env.AGENT_BRIDGE_AGENT_URL || "http://127.0.0.1:18787").replace(/\/$/, "");
const TOKEN_FILE = process.env.AGENT_BRIDGE_TOKEN_FILE
  ? path.resolve(process.env.AGENT_BRIDGE_TOKEN_FILE)
  : path.join(ROOT, "token.txt");

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function normalizeCwd(p) {
  if (!p) return "";
  return path.resolve(String(p)).replace(/[\\/]+$/, "").toLowerCase();
}

// Resolve o chat da ponte ligado a esta sessão. Retorna o registro ou null.
function resolveLinkedChat(input) {
  const reg = readJson(path.join(ROOT, "chats.json"), { chats: [] });
  const chats = Array.isArray(reg.chats) ? reg.chats : [];
  const linked = chats.filter((c) => c.linked && c.agent_chat);
  if (linked.length === 0) return null;

  // 1) Vínculo manual por session_id (links.json: {"<session_id>": "<nome>"}).
  const links = readJson(path.join(ROOT, "links.json"), {});
  const bySession = input.session_id ? links[input.session_id] : null;
  if (bySession) return linked.find((c) => c.name === bySession) || null;

  // 2) cwd da sessão == cwd da conexão, heartbeat fresco, match único.
  const cwd = normalizeCwd(input.cwd);
  if (!cwd) return null;
  const matches = linked.filter((c) => {
    const conn = readJson(path.join(ROOT, "connections", `${c.name}.json`));
    if (!conn || Date.now() - conn.ts >= 15000) return false;
    return normalizeCwd(conn.cwd || c.cwd) === cwd;
  });
  return matches.length === 1 ? matches[0] : null;
}

function truncate(text, max = 500) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let input = {};
  try { input = JSON.parse(raw || "{}"); } catch { return; }

  const chat = resolveLinkedChat(input);
  if (!chat) return; // sem vínculo: silêncio total (privacidade)

  const event = input.hook_event_name || "";
  const isStop = event === "Stop";
  const summary = isStop
    ? truncate(input.last_assistant_message) || "O Claude Code terminou de responder neste chat."
    : truncate(input.message) || "O Claude Code está esperando permissão/entrada neste chat.";

  const msg = {
    v: 2,
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    from: "claude-code",
    from_chat: chat.name,
    from_chat_name: chat.name,
    project: chat.project ?? undefined,
    to_chat: chat.agent_chat,
    type: isStop ? "hook_stop" : "hook_notification",
    session_id: input.session_id || undefined,
    cwd: input.cwd || undefined,
    subject: isStop ? "Claude Code terminou de responder" : "Claude Code esperando permissão/entrada",
    body: summary,
  };

  let token = null;
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (t.length >= 16) token = t;
  } catch { /* sem token: vai para a fila */ }

  const queueLocally = (dirName) => {
    const dir = path.join(ROOT, dirName);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${msg.id}.json.tmp-${process.pid}`);
    fs.writeFileSync(tmp, JSON.stringify(msg, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, path.join(dir, `${msg.id}.json`));
  };

  if (!token) { queueLocally("outbox"); return; }

  try {
    const res = await fetch(`${AGENT_URL}/inbox`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bridge-token": token },
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(3000),
    });
    if (res.status >= 400 && res.status < 500) {
      // Destino/validação: não reenvia em loop; arquiva para auditoria.
      queueLocally("rejected");
    } else if (res.status >= 500) {
      queueLocally("outbox");
    }
    // 2xx: entregue.
  } catch {
    queueLocally("outbox"); // túnel/agente fora: reenvio pelo channel a cada 30 s
  }
}

main()
  .catch(() => { /* hook nunca quebra a sessão */ })
  .finally(() => process.exit(0));
