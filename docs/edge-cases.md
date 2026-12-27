# Edge cases

Known failure modes of agent-to-agent bridges, what happens today, and the
design each one still needs. Registered from real use; an entry here is a
commitment to handle it, not a claim that it is handled.

## Agent hits its usage limit mid-exchange

**Seen in real use (2026-12-27):** the local agent exhausted its usage
limit in the middle of a working exchange. The bridge itself kept working,
which is exactly the problem: from the other side, a limit stop looks
identical to silence.

### What happens today

- Messages already sent are safe: durable queues on both sides,
  deduplication by message id, nothing lost and nothing duplicated when
  the agent resumes and reads its queue.
- A question asked with the ask tool times out into an "awaiting" state
  and the correlated reply still lands later.
- But there is **no limit state**: the sender cannot tell "agent is
  thinking", "agent is closed" and "agent is rate-limited until a known
  reset time" apart. Work that depends on the reply stalls silently, and
  a human has to notice and explain it.

### Design needed

1. **A first-class limit state per chat.** When the local agent reports
   (via hook or tool) that it stopped on a usage limit, the bridge records
   `limited` with the reset time when known, distinct from `closed` and
   `connected`.
2. **Visible, not silent.** Senders get the state in the delivery
   acknowledgement ("queued — agent limited until ~HH:MM"), and the human
   gets one notice, not a stream of retries.
3. **Queue, don't drop, don't duplicate.** Messages sent during the limit
   stay queued in order; on resume the agent reads them once (id dedup
   already covers this) and the state flips back to connected.
4. **No busy retry.** Neither side polls the limited agent or re-sends on
   a timer; resume is driven by the agent reconnecting or the reset time
   passing, whichever the adapter can actually observe.
5. **Honest provenance.** A limit notice says who reported it (hook, tool,
   human) and when; an inferred limit is labelled inferred, never stated
   as fact.

### Adapter notes

- Claude Code: turn-end/notification hooks are the natural reporter; the
  exact signal for a limit stop needs verification against the current
  version before relying on it.
- Other agents: verify the equivalent signal in their documentation; if
  none exists, the human marking the chat limited is the fallback, and
  the bridge should make that one tap.
