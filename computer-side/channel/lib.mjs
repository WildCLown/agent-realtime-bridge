// Ponte Muse–agente local — lado do PC: registro de chats, filas duráveis,
// listener HTTP (127.0.0.1:18788) e cliente para o agente (127.0.0.1:18787).
//
// Modelo multi-sessão: cada sessão do Claude Code sobe um processo MCP.
// Só um processo escuta a porta 18788 (o "dono"); ele grava cada evento na
// fila do chat destinatário (inbox-claude/<chat>/). O processo MCP da sessão
// conectada naquele chat consome a própria fila e injeta via channel.
// Chat conhecido mas fechado: a mensagem espera na fila. Sem destino ou
// destino desconhecido: erro com a lista de chats, nada é enfileirado.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const CHANNEL_DIR = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = process.env.AGENT_BRIDGE_ROOT
  ? path.resolve(process.env.AGENT_BRIDGE_ROOT)
  : path.resolve(CHANNEL_DIR, "..");
export const PORT = Number(process.env.AGENT_BRIDGE_PORT || 18788);
export const AGENT_URL = (process.env.AGENT_BRIDGE_AGENT_URL || "http://127.0.0.1:18787").replace(/\/$/, "");
export const TOKEN_FILE = process.env.AGENT_BRIDGE_TOKEN_FILE
  ? path.resolve(process.env.AGENT_BRIDGE_TOKEN_FILE)
  : path.join(ROOT, "token.txt");

const DIRS = ["inbox-claude", "outbox", "replies", "waiters", "connections", "rejected"];
export function ensureDirs() {
  for (const d of DIRS) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
}

export function log(...args) {
  // stdout é o transporte MCP: log só em stderr.
  console.error("[agent-bridge]", ...args);
}

export function readToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    return t.length >= 16 ? t : null;
  } catch {
    return null;
  }
}

function tokenOk(headerValue) {
  const token = readToken();
  if (!token || typeof headerValue !== "string") return false;
  const a = Buffer.from(headerValue);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const CHAT_NAME_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
export function validChatName(name) {
  return typeof name === "string" && CHAT_NAME_RE.test(name);
}

function safeFileId(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
}

export function newId() {
  return crypto.randomUUID();
}

export function nowIso() {
  return new Date().toISOString();
}

function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

// ---------- Registro de chats (chats.json), com lock entre processos ----------

const REGISTRY_FILE = path.join(ROOT, "chats.json");
const LOCK_DIR = path.join(ROOT, ".chats.lock");

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withRegistryLock(fn) {
  ensureDirs();
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      fs.mkdirSync(LOCK_DIR);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        const st = fs.statSync(LOCK_DIR);
        if (Date.now() - st.mtimeMs > 10000) fs.rmdirSync(LOCK_DIR); // lock órfão
      } catch { /* outro processo liberou */ }
      if (Date.now() > deadline) throw new Error("timeout aguardando lock do registro de chats");
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmdirSync(LOCK_DIR); } catch { /* já removido */ }
  }
}

export function readRegistry() {
  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
    if (Array.isArray(data.chats)) return data;
  } catch { /* ausente ou inválido: começa vazio */ }
  return { v: 1, chats: [] };
}

function writeRegistry(reg) {
  atomicWriteJson(REGISTRY_FILE, reg);
}

// fn(reg) pode mutar reg e retornar um valor; grava só se fn retornar {save:true,...} ou sempre.
export function updateRegistry(fn) {
  return withRegistryLock(() => {
    const reg = readRegistry();
    const result = fn(reg);
    writeRegistry(reg);
    return result;
  });
}

export function findChat(reg, name) {
  return reg.chats.find((c) => c.name === name) || null;
}

// ---------- Presença (chat conectado nesta sessão) ----------

function connectionFile(chatName) {
  return path.join(ROOT, "connections", `${safeFileId(chatName)}.json`);
}

export function heartbeat(chatName, info) {
  ensureDirs();
  atomicWriteJson(connectionFile(chatName), { chat: chatName, pid: process.pid, ts: Date.now(), ...info });
}

export function clearHeartbeat(chatName) {
  try { fs.unlinkSync(connectionFile(chatName)); } catch { /* já removido */ }
}

export function connectionInfo(chatName) {
  try {
    const info = JSON.parse(fs.readFileSync(connectionFile(chatName), "utf8"));
    if (Date.now() - info.ts < 15000) return info;
  } catch { /* sem conexão */ }
  return null;
}

export function isConnected(chatName) {
  return connectionInfo(chatName) !== null;
}

export function listChats() {
  const reg = readRegistry();
  return reg.chats.map((c) => ({
    name: c.name,
    agent_chat: c.agent_chat ?? null,
    project: c.project ?? null,
    linked: Boolean(c.linked),
    reserved: Boolean(c.reserved),
    connected: isConnected(c.name),
  }));
}

// ---------- Fila de entrada por chat (inbox-claude/<chat>/) ----------

function inboxDir(chatName) {
  return path.join(ROOT, "inbox-claude", safeFileId(chatName));
}

// Retorna {duplicate:boolean}. Dedup por id em inbox/processing/unread/processed.
export function enqueueInbox(chatName, msg) {
  const dir = inboxDir(chatName);
  const file = path.join(dir, `${safeFileId(msg.id)}.json`);
  for (const sub of ["", "processing", "unread", "processed"]) {
    if (fs.existsSync(path.join(dir, sub, `${safeFileId(msg.id)}.json`))) {
      return { duplicate: true };
    }
  }
  atomicWriteJson(file, msg);
  return { duplicate: false };
}

// Tenta injetar mensagens da fila do chat na sessão (channel): reivindica
// (rename p/ processing/), chama inject(msg) e move para unread/. Injeção é
// só o "acorda" — NÃO é confirmação de leitura (no app desktop o evento pode
// não aparecer). A fonte da verdade é a fila: agente_ver_mensagens lê
// inbox+unread e só então marca como lida (processed/). Se inject falhar,
// devolve à fila.
export async function drainInbox(chatName, inject) {
  const dir = inboxDir(chatName);
  fs.mkdirSync(path.join(dir, "processing"), { recursive: true });
  fs.mkdirSync(path.join(dir, "unread"), { recursive: true });
  fs.mkdirSync(path.join(dir, "processed"), { recursive: true });
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch { return 0; }
  let delivered = 0;
  for (const f of files) {
    const src = path.join(dir, f);
    const claimed = path.join(dir, "processing", f);
    try {
      fs.renameSync(src, claimed);
    } catch {
      continue; // outro processo reivindicou
    }
    let msg;
    try {
      msg = JSON.parse(fs.readFileSync(claimed, "utf8"));
    } catch {
      fs.renameSync(claimed, path.join(dir, "processed", f)); // ilegível: arquiva
      continue;
    }
    try {
      await inject(msg);
      fs.renameSync(claimed, path.join(dir, "unread", f));
      delivered++;
    } catch (e) {
      log(`falha ao injetar ${msg.id} em ${chatName}:`, e.message);
      try { fs.renameSync(claimed, src); } catch { /* fica em processing */ }
      break; // não martela: tenta no próximo ciclo
    }
  }
  return delivered;
}

// Mensagens do Muse para este chat ainda não lidas (inbox + unread), em
// ordem de chegada. Com markRead (padrão), move para processed/ ao entregar:
// é a leitura pela ferramenta que confirma, não a injeção do evento.
// apenas_listar=true só espia, sem marcar.
export function unreadMessages(chatName, { markRead = true } = {}) {
  const dir = inboxDir(chatName);
  fs.mkdirSync(path.join(dir, "processing"), { recursive: true });
  fs.mkdirSync(path.join(dir, "unread"), { recursive: true });
  fs.mkdirSync(path.join(dir, "processed"), { recursive: true });
  const found = [];
  for (const sub of ["", "unread"]) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(dir, sub)).filter((f) => f.endsWith(".json"));
    } catch { continue; }
    for (const f of files) {
      const src = path.join(dir, sub, f);
      let msg;
      try {
        msg = JSON.parse(fs.readFileSync(src, "utf8"));
      } catch { continue; }
      found.push({ src, file: f, msg });
    }
  }
  found.sort((a, b) => String(a.msg.ts || "").localeCompare(String(b.msg.ts || "")));
  const out = [];
  for (const item of found) {
    if (markRead) {
      try {
        fs.renameSync(item.src, path.join(dir, "processed", item.file));
      } catch {
        continue; // outro processo reivindicou/leu primeiro
      }
    }
    out.push(item.msg);
  }
  return out;
}

// ---------- Cliente para o agente (Muse) + outbox durável ----------

async function postToAgent(msg, timeoutMs = 5000) {
  const token = readToken();
  const res = await fetch(`${AGENT_URL}/inbox`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { "x-bridge-token": token } : {}),
    },
    body: JSON.stringify(msg),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body = null;
  try { body = await res.json(); } catch { /* corpo vazio */ }
  return { status: res.status, body };
}

// Envia ao agente. Erro de destino/validação (4xx) NÃO enfileira: volta para
// quem chamou. Só falha de conexão/5xx guarda em outbox/ para reenvio.
export async function sendToAgent(msg) {
  ensureDirs();
  try {
    const { status, body } = await postToAgent(msg);
    if (status >= 200 && status < 300) return { delivered: "sent", status, body };
    if (status >= 400 && status < 500) return { delivered: "rejected", status, body };
    throw new Error(`agente respondeu ${status}`);
  } catch (e) {
    atomicWriteJson(path.join(ROOT, "outbox", `${safeFileId(msg.id)}.json`), msg);
    return { delivered: "queued", error: e.message };
  }
}

// Reenvia outbox/. Chamado só pelo dono da porta 18788 (um processo só).
export async function flushOutbox() {
  ensureDirs();
  const dir = path.join(ROOT, "outbox");
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return; }
  for (const f of files) {
    const file = path.join(dir, f);
    let msg;
    try { msg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
    try {
      const { status } = await postToAgent(msg, 4000);
      if (status >= 200 && status < 300) {
        fs.unlinkSync(file);
      } else if (status >= 400 && status < 500) {
        fs.mkdirSync(path.join(ROOT, "rejected"), { recursive: true });
        fs.renameSync(file, path.join(ROOT, "rejected", f));
        log(`outbox ${msg.id} rejeitado pelo agente (${status}); arquivado em rejected/`);
      }
      // 5xx: fica na fila
    } catch {
      return; // sem conexão: para e tenta no próximo ciclo
    }
  }
}

// ---------- Respostas correlacionadas (agente_perguntar) ----------

function waiterFile(questionId) {
  return path.join(ROOT, "waiters", `${safeFileId(questionId)}.json`);
}
function replyFile(questionId) {
  return path.join(ROOT, "replies", `${safeFileId(questionId)}.json`);
}

export function registerWaiter(questionId, chatName, timeoutSec) {
  ensureDirs();
  atomicWriteJson(waiterFile(questionId), {
    question_id: questionId,
    chat: chatName,
    expires_at: Date.now() + timeoutSec * 1000,
  });
}

export function clearWaiter(questionId) {
  try { fs.unlinkSync(waiterFile(questionId)); } catch { /* ok */ }
}

function activeWaiter(questionId) {
  try {
    const w = JSON.parse(fs.readFileSync(waiterFile(questionId), "utf8"));
    if (w.expires_at > Date.now()) return w;
  } catch { /* sem waiter */ }
  return null;
}

// Aguarda a resposta (arquivo em replies/) por até timeoutSec. Retorna msg ou null.
export async function waitForReply(questionId, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    try {
      const rec = JSON.parse(fs.readFileSync(replyFile(questionId), "utf8"));
      rec.read = true;
      atomicWriteJson(replyFile(questionId), rec);
      return rec.msg;
    } catch { /* ainda não chegou */ }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 400));
  }
}

export function unreadReplies(chatName) {
  ensureDirs();
  const dir = path.join(ROOT, "replies");
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return out; }
  for (const f of files) {
    const file = path.join(dir, f);
    try {
      const rec = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!rec.read && rec.msg && rec.msg.to_chat === chatName) {
        out.push(rec.msg);
        rec.read = true;
        atomicWriteJson(file, rec);
      }
    } catch { /* ignora ilegível */ }
  }
  return out;
}

// ---------- Tratamento de mensagens recebidas do agente ----------

function err(status, error, extra = {}) {
  return { status, body: { ok: false, error, chats: listChats(), ...extra } };
}

// POST /event e POST /reply. Retorna {status, body}.
export function handleIncoming(msg, { isReply = false } = {}) {
  ensureDirs();
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return err(422, "corpo deve ser um objeto JSON de mensagem");
  }
  if (!msg.id) msg.id = newId();
  if (!msg.type) msg.type = isReply ? "reply" : "message";

  if (msg.type === "criar_chat") return handleCriarChat(msg);

  if (!msg.to_chat) {
    return err(422, "to_chat obrigatório: sem destino nada é entregue nem enfileirado. Escolha um chat da lista.");
  }
  if (!msg.from_chat) {
    return err(422, "from_chat obrigatório (chat do agente que envia).");
  }
  const reg = readRegistry();
  const chat = findChat(reg, msg.to_chat);
  if (!chat) {
    return err(404, `chat desconhecido neste PC: ${msg.to_chat}. Nada foi entregue nem enfileirado.`);
  }

  if (isReply) {
    if (!msg.reply_to) return err(422, "reply_to obrigatório em POST /reply.");
    // Persiste a resposta (auditoria + agente_ver_respostas), dedup por id.
    let duplicate = false;
    try {
      const existing = JSON.parse(fs.readFileSync(replyFile(msg.reply_to), "utf8"));
      duplicate = existing.msg && existing.msg.id === msg.id;
      if (!duplicate && existing.msg) {
        // Outra resposta para a mesma pergunta: mantém a primeira, enfileira esta como evento.
        const q = enqueueInbox(chat.name, msg);
        return { status: 200, body: { ok: true, delivered: isConnected(chat.name) ? "delivered" : "queued", duplicate: q.duplicate } };
      }
    } catch { /* primeira resposta */ }
    if (!duplicate) {
      atomicWriteJson(replyFile(msg.reply_to), { msg, read: false, received_at: nowIso() });
    }
    const waiter = activeWaiter(msg.reply_to);
    if (waiter && waiter.chat === chat.name) {
      // Quem perguntou está aguardando: a resposta volta no retorno da ferramenta.
      return { status: 200, body: { ok: true, delivered: "waiter", duplicate } };
    }
    const q = enqueueInbox(chat.name, msg);
    return {
      status: 200,
      body: { ok: true, delivered: isConnected(chat.name) ? "delivered" : "queued", duplicate: duplicate || q.duplicate },
    };
  }

  const q = enqueueInbox(chat.name, msg);
  return {
    status: 200,
    body: { ok: true, delivered: isConnected(chat.name) ? "delivered" : "queued", duplicate: q.duplicate },
  };
}

// criar_chat vindo do agente: reserva o nome ligado ao chat do agente.
// NÃO abre chat no app: abrir exige clique do usuário no chat da ponte.
// O pedido pousa na fila do chat bridge-home (se existir) para ele ver.
function handleCriarChat(msg) {
  if (!msg.requested_name || !msg.from_chat) {
    return err(422, "criar_chat exige requested_name (nome a reservar) e from_chat (chat do agente).");
  }
  if (!validChatName(msg.requested_name)) {
    return err(422, `requested_name inválido: use minúsculas, dígitos, '-' ou '_' (ex.: projeto-a).`);
  }
  const name = msg.requested_name;
  let outcome;
  updateRegistry((reg) => {
    const existing = findChat(reg, name);
    if (!existing) {
      reg.chats.push({
        name,
        agent_chat: msg.from_chat,
        project: msg.project ?? null,
        linked: false,
        reserved: true,
        pending_announce: { reply_to: msg.id, agent_chat: msg.from_chat },
        created_at: nowIso(),
      });
      outcome = { status: 200, existing: false };
    } else if (existing.agent_chat === msg.from_chat) {
      outcome = { status: 200, existing: true };
    } else if (!existing.agent_chat && !existing.linked) {
      // Nome pré-reservado sem par (ex.: bridge-home inicial): reivindica.
      existing.agent_chat = msg.from_chat;
      existing.project = msg.project ?? existing.project ?? null;
      existing.pending_announce = { reply_to: msg.id, agent_chat: msg.from_chat };
      outcome = { status: 200, existing: false };
    } else {
      outcome = { status: 409, existing: true };
    }
  });
  if (outcome.status === 409) {
    return err(409, `nome ${name} já está ligado a outro chat do agente. Nada foi alterado.`);
  }
  // Avisa o chat da ponte (fila dele) para o usuário clicar/abrir e conectar.
  const reg = readRegistry();
  const noticeTarget = findChat(reg, "bridge-home") ? "bridge-home" : name;
  enqueueInbox(noticeTarget, msg);
  return {
    status: 200,
    body: {
      ok: true,
      reserved: name,
      existing: outcome.existing,
      delivered: "queued",
      note: "Nome reservado e ligado ao chat do agente. O chat no app só abre com clique do usuário; mensagens para esse nome ficam em fila até ele conectar com esse nome.",
      chats: listChats(),
    },
  };
}

// ---------- Listener HTTP ----------

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(data);
}

export function createHttpServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "agent-bridge-pc",
        port: PORT,
        token_configured: readToken() !== null,
        chats: listChats().length,
        connected: listChats().filter((c) => c.connected).map((c) => c.name),
        ts: nowIso(),
      });
    }
    if (!tokenOk(req.headers["x-bridge-token"])) {
      return sendJson(res, 401, { ok: false, error: "token ausente ou inválido (header X-Bridge-Token)" });
    }
    if (req.method === "GET" && url.pathname === "/chats") {
      return sendJson(res, 200, { ok: true, chats: listChats() });
    }
    if (req.method === "POST" && (url.pathname === "/event" || url.pathname === "/reply")) {
      let size = 0;
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > 1024 * 1024) req.destroy();
        else chunks.push(c);
      });
      req.on("end", () => {
        let msg;
        try {
          msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return sendJson(res, 400, { ok: false, error: "JSON inválido" });
        }
        try {
          const { status, body } = handleIncoming(msg, { isReply: url.pathname === "/reply" });
          sendJson(res, status, body);
        } catch (e) {
          log("erro ao tratar mensagem:", e.message);
          sendJson(res, 500, { ok: false, error: "erro interno da ponte" });
        }
      });
      return;
    }
    return sendJson(res, 404, { ok: false, error: "rota desconhecida" });
  });
}

// Tenta assumir a porta. Resolve true se virou dono, false se outro processo já é dono.
export function tryListen(server) {
  return new Promise((resolve) => {
    const onError = (e) => {
      server.removeListener("listening", onListening);
      if (e.code === "EADDRINUSE") resolve(false);
      else {
        log("erro no listener HTTP:", e.message);
        resolve(false);
      }
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(true);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(PORT, "127.0.0.1");
  });
}
