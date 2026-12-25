#!/usr/bin/env node
// Teste local do listener HTTP do channel (sem Claude Code, sem PC).
// Sobe `server.mjs --http-only` numa porta alternativa com root temporário
// e token dummy, e prova: health, 401 sem token, 422 sem destino,
// 404 destino desconhecido, fila p/ chat fechado + dedup, criar_chat
// (reserva, existing, 409). Uso: node tests/http-test.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 18799;
const TOKEN = "token-dummy-de-teste-local-0123456789";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bridge-pc-test-"));
fs.writeFileSync(path.join(root, "token.txt"), TOKEN + "\n");
fs.copyFileSync(path.join(PC_DIR, "chats.example.json"), path.join(root, "chats.json"));

const child = spawn(process.execPath, [path.join(PC_DIR, "channel", "server.mjs"), "--http-only"], {
  env: { ...process.env, AGENT_BRIDGE_ROOT: root, AGENT_BRIDGE_PORT: String(PORT) },
  stdio: ["ignore", "pipe", "pipe"],
});
let stderr = "";
child.stderr.on("data", (d) => { stderr += d; });

let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!cond) failures++;
}

async function req(method, pathname, { token, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { "x-bridge-token": token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* vazio */ }
  return { status: res.status, json };
}

try {
  // Espera o listener subir.
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    try { up = (await req("GET", "/health")).status === 200; } catch { /* ainda não */ }
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  check("listener sobe (--http-only)", up, stderr.trim().split("\n")[0] || "");

  const health = await req("GET", "/health");
  check("GET /health 200 + token_configured", health.status === 200 && health.json.token_configured === true);

  const noToken = await req("GET", "/chats");
  check("GET /chats sem token -> 401", noToken.status === 401);

  const chats = await req("GET", "/chats", { token: TOKEN });
  check("GET /chats com token lista bridge-home reservado/desligado",
    chats.status === 200 && chats.json.chats.some((c) => c.name === "bridge-home" && c.reserved && !c.linked && !c.connected));

  const noDest = await req("POST", "/event", { token: TOKEN, body: { id: "t-sem-destino", from_chat: "chat-muse", type: "message", body: "oi" } });
  check("POST /event sem to_chat -> 422 com lista", noDest.status === 422 && Array.isArray(noDest.json.chats));
  check("sem destino nada enfileirado", !fs.existsSync(path.join(root, "inbox-claude", "bridge-home", "t-sem-destino.json")));

  const unknown = await req("POST", "/event", { token: TOKEN, body: { id: "t-desconhecido", from_chat: "chat-muse", to_chat: "nao-existe", type: "message", body: "oi" } });
  check("POST /event destino desconhecido -> 404 com lista", unknown.status === 404 && Array.isArray(unknown.json.chats));
  check("destino desconhecido nada enfileirado", !fs.existsSync(path.join(root, "inbox-claude", "nao-existe")));

  const queued = await req("POST", "/event", { token: TOKEN, body: { id: "t-fila-1", from_chat: "chat-muse", to_chat: "bridge-home", type: "message", body: "para quando abrir" } });
  check("chat conhecido fechado -> queued", queued.status === 200 && queued.json.delivered === "queued" && queued.json.duplicate === false);
  const dup = await req("POST", "/event", { token: TOKEN, body: { id: "t-fila-1", from_chat: "chat-muse", to_chat: "bridge-home", type: "message", body: "para quando abrir" } });
  const files = fs.readdirSync(path.join(root, "inbox-claude", "bridge-home")).filter((f) => f.endsWith(".json"));
  check("reenvio mesmo id não duplica", dup.json.duplicate === true && files.filter((f) => f === "t-fila-1.json").length === 1);

  const badCriar = await req("POST", "/event", { token: TOKEN, body: { id: "t-criar-ruim", type: "criar_chat", body: "cria aí" } });
  check("criar_chat sem requested_name/from_chat -> 422", badCriar.status === 422);

  const criar = await req("POST", "/event", { token: TOKEN, body: { id: "t-criar-1", from_chat: "chat-muse-projeto-a", requested_name: "projeto-a", project: "projeto-a", type: "criar_chat", body: "reservar par" } });
  check("criar_chat reserva nome", criar.status === 200 && criar.json.reserved === "projeto-a" && criar.json.existing === false);
  const criarDeNovo = await req("POST", "/event", { token: TOKEN, body: { id: "t-criar-2", from_chat: "chat-muse-projeto-a", requested_name: "projeto-a", type: "criar_chat", body: "de novo" } });
  check("criar_chat repetido mesmo par -> existing:true", criarDeNovo.status === 200 && criarDeNovo.json.existing === true);
  const conflito = await req("POST", "/event", { token: TOKEN, body: { id: "t-criar-3", from_chat: "outro-chat-muse", requested_name: "projeto-a", type: "criar_chat", body: "rouba" } });
  check("criar_chat nome de outro par -> 409", conflito.status === 409);

  const reg = JSON.parse(fs.readFileSync(path.join(root, "chats.json"), "utf8"));
  const projA = reg.chats.find((c) => c.name === "projeto-a");
  check("registro: projeto-a reservado, ligado ao chat do Muse, não conectado",
    projA && projA.reserved && !projA.linked && projA.agent_chat === "chat-muse-projeto-a");

  const replyNoDest = await req("POST", "/reply", { token: TOKEN, body: { id: "t-reply-1", from_chat: "chat-muse", type: "reply", reply_to: "q1", body: "resposta" } });
  check("POST /reply sem to_chat -> 422", replyNoDest.status === 422);
} finally {
  child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nTODOS OS TESTES PASSARAM" : `\n${failures} FALHA(S)`);
process.exit(failures === 0 ? 0 : 1);
