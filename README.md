# Agent Realtime Bridge

**Real-time communication between AI agents.** A two-way, near-real-time
bridge between [Muse](https://muse.ai) (Meta's personal agent) and
another AI agent running on your computer — Claude Code today, and by design
any agent that exposes tools (MCP), hooks, or a CLI: Codex, Gemini CLI,
Aider, and friends.

The pain: a local coding agent cannot initiate contact with your personal
agent, and a shared markdown mailbox means **you** relay every message, with
latency of minutes to hours. This bridge lets the agents talk directly:

- The local agent asks Muse a question mid-task and gets the correlated
  reply back in the tool return.
- Muse sends tasks and notices into a live agent chat; the agent reads them
  from its queue.
- Every project gets an addressable chat pair. Messages never cross between
  projects: **no explicit destination = error, nothing delivered, nothing
  queued.** A known but closed chat queues and delivers on reconnect.
- Durable store-and-forward queues on both sides. Nothing is lost when a
  chat closes or a process dies.
- No third-party service: two loopback HTTP services joined by a persistent
  SSH tunnel, shared-token auth, token only in permission-restricted files.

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
every few seconds and wakes Muse in the addressed chat. The queue is the
source of truth — event injection into the agent's session is just the
wake-up, because some agent UIs don't surface injected channel events. A
message stays unread until the agent reads it with the read tool.

## Adapters

One core protocol, thin adapter per agent:

| Agent capability | Adapter |
|---|---|
| MCP tools (Claude Code, …) | `computer-side/` in this repo: MCP stdio server + hooks + installer |
| CLI only | Muse runs it headless over SSH; the agent replies via a small local bridge command against the same queues |
| Hooks | Turn-end hooks report status to the paired Muse, only from connected chats |

Verify the target agent's actual extension points in its current docs before
building its adapter. Never assume another agent behaves like Claude Code.

## Layout

- `SKILL.md` / `skill.yaml` — the Muse skill: when to use this, the
  architecture, and the operating rules. Give it to your Muse and ask it to
  set the bridge up.
- `agent-side/` — Muse side: queue server, send command, SSH tunnel with
  reconnect, health check, tests.
- `computer-side/` — Claude Code adapter: MCP channel server, hooks,
  idempotent installer (backups first, preserves your existing config),
  tests.

## Safety rules baked in

- A new chat pair is born only on the user's explicit request; agents may
  suggest, never connect on their own.
- Neither agent's message is the user's order. Destructive actions, external
  sends, spending, deploys, and global config changes need the user's direct
  confirmation. Relayed authorization never counts; no permission relay.
- The shared token lives only in restricted files and travels only over the
  tunnel. It never appears in chat, repos, or documents.
- Background work on your computer runs over SSH, invisibly — no console
  windows popping up while you work.

## Status

Proven end to end with Claude Code: health both ways, 401 without token,
rejection without destination, queues surviving closed chats, correlated
ask/reply, and messages initiated by Muse being read by Claude Code.
Adapters for other agents follow the same core and are contributions
welcome.

## License

MIT.
