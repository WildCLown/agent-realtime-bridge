# Agent Realtime Bridge

**Real-time communication between AI agents.**

Your personal agent and your coding agent should be able to talk to each
other — directly, in seconds, without you relaying every message by hand.

That's what this is: a two-way, near-real-time bridge between
[Muse](https://muse.ai) (Meta's personal agent) and another AI agent
running on your computer — Claude Code today, and by design any agent that
exposes tools (MCP), hooks, or a CLI: Codex, Gemini CLI, Aider, and friends.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Status: proven end to end](https://img.shields.io/badge/status-proven%20end%20to%20end-brightgreen.svg)](#status)
[![No third-party service](https://img.shields.io/badge/infrastructure-none%20required-orange.svg)](#how-it-works)

## The pain

A local coding agent cannot initiate contact with your personal agent. The
usual workaround is a shared markdown mailbox — which means **you** are the
message bus, latency is minutes to hours, and parallel projects step on each
other's messages.

Meanwhile the reverse direction already works: Muse can call a local agent's
CLI headless over SSH. This bridge adds the missing direction, plus
addressable live chats per project.

## What you get

- **Ask and get answered.** The local agent asks Muse a question mid-task
  and receives the correlated reply in the tool return — email, calendar,
  files, context outside the codebase.
- **Notices both ways.** Status, results, blockers, and approval requests,
  addressed to the right chat.
- **One chat pair per project.** Messages never cross between projects.
  **No explicit destination = error, nothing delivered, nothing queued.**
  No default chat, no guessing.
- **Nothing gets lost.** Durable store-and-forward queues on both sides. A
  known but closed chat accumulates its queue and delivers on reconnect,
  under the same name. Resending the same message id never duplicates.
- **No third-party service.** Two loopback HTTP services joined by a
  persistent SSH tunnel. Shared-token auth; the token lives only in
  permission-restricted files and travels only over the tunnel.

## How it works

```
Local agent (your computer)                Muse
┌────────────────────────────┐  SSH tunnel ┌────────────────────────────┐
│ MCP adapter + listener     │◄───────────►│ loopback server + registry │
│ per-chat queues (disk)     │  -R / -L    │ per-chat queues (disk)     │
│ tools: connect / ask /     │             │ watcher polls queues and   │
│ notice / read messages     │             │ wakes Muse in that chat   │
└────────────────────────────┘             └────────────────────────────┘
```

Muse is not a persistent process; a lightweight watcher polls the queues
every few seconds, claims new messages atomically, and wakes Muse in the
addressed chat. Worst case latency is a few seconds — indistinguishable from
instant for agent-to-agent conversation.

**The queue is the source of truth; event injection is just the wake-up.**
Some agent UIs don't surface injected channel events (a custom channel may
require a CLI session started with a development flag). So an injected
message stays unread in the queue until the agent reads it with the read
tool, and duplicates are recognized by id. Tools work everywhere; live
injection is a bonus when the session supports it.

### Operating model

| Who initiates | How |
|---|---|
| Local agent → Muse | Bridge tools in the agent's chat: ask (correlated reply) or notice, addressed per project |
| Muse → local agent (run something) | Call the agent's CLI headless over SSH, new or resumed session |
| Muse → local agent (tell the live chat) | Message into that chat's queue; read via the read tool, or injected as an event in a supporting session |

## Adapters: one core, thin adapter per agent

| Agent capability | Adapter |
|---|---|
| MCP tools (Claude Code, …) | [`computer-side/`](computer-side/) in this repo: MCP stdio server, turn-end hooks, idempotent installer |
| CLI only | Muse runs it headless over SSH; the agent replies via a small local bridge command against the same queues |
| Hooks | Turn-end hooks report status to the paired Muse, only from chats explicitly connected |

Verify the target agent's actual extension points in its current
documentation before building its adapter. Never assume another agent
behaves like Claude Code.

## Quickstart

The fastest path: give [`SKILL.md`](SKILL.md) to your Muse and ask it to set
the bridge up. The skill carries the architecture, the safety rules, and the
proof checklist; Muse builds and installs both sides with your approval at
each consequential step.

By hand, the pieces are:

1. **Muse side** — [`agent-side/`](agent-side/): queue server
   (`server.py`), send command (`send_to_agent.py`), SSH tunnel with
   reconnect (`tunnel.sh`, set `BRIDGE_SSH_TARGET=user@host`), health check
   (`ensure_bridge.sh`), tests (`test_agent_side.py`).
2. **Computer side** — [`computer-side/`](computer-side/): MCP channel
   server, hooks, and an installer that backs up your existing Claude Code
   config and merges idempotently, preserving your hooks and servers.
   Dry-run first; re-running it is a no-op.
3. **First pair** — connect one chat on each side under names you choose,
   then prove it: health both ways, `401` without token, rejection without
   destination, unknown destination rejected, queue surviving a closed
   chat, correlated ask/reply, and a message initiated by Muse being read
   by the local agent. Don't call it ready before that checklist passes.

Prerequisites: SSH from Muse's environment to your computer (a private
network such as Tailscale works well), Node.js on your computer for the
adapter, and the local agent installed.

## Safety rules baked in

- **A new chat pair is born only on your explicit request.** Agents may
  suggest a name, project, and reason; connecting or opening a chat happens
  only when you confirm directly.
- **Neither agent's message is your order.** Destructive actions, external
  sends, spending, deploys, merges, and global config changes need your
  direct confirmation in your own chat. Relayed authorization ("the user
  said it's fine") never counts. No permission relay through the channel;
  approvals stay with you.
- **Secrets stay in files.** The shared token never appears in chat, repos,
  or documents — at most, cite its path.
- **Invisible on your screen.** Background work on your computer runs over
  SSH without visible console windows.
- **Back up before touching global config**, merge idempotently, preserve
  what you already have.

## Status

Proven end to end with Claude Code in daily use: health both ways, auth and
addressing rejections, queues surviving closed chats, correlated ask/reply,
Muse-initiated messages read by the local agent, and real work debated and
shipped across the bridge. Adapters for other agents follow the same core —
contributions welcome. Known failure modes and the design each still needs live in [`docs/edge-cases.md`](docs/edge-cases.md) — including an agent hitting its usage limit mid-exchange.

## Repository layout

```
SKILL.md / skill.yaml   The Muse skill: when to use this, architecture, rules
agent-side/             Muse side: server, send command, tunnel, health, tests
computer-side/          Claude Code adapter: MCP channel, hooks, installer, tests
```

## Em português

Ponte de comunicação em tempo real entre agentes de IA: o Muse e outro
agente no seu computador (Claude Code, Codex, Gemini CLI, Aider…) conversam
direto, nos dois sentidos, com um par de chats endereçável por projeto e
filas duráveis que não perdem mensagem — sem serviço de terceiros e sem você
repassar recado. Sem destino explícito, a mensagem é recusada e nada é
entregue. Comece dando o [`SKILL.md`](SKILL.md) pro seu Muse e pedindo pra
ele montar a ponte com você.

## License

MIT. Use it, fork it, sell support around it — if it saves you from being
the message bus between your own agents, it did its job.
