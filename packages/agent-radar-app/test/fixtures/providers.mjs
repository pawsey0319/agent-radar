export function sourceFixture(id, { path = '/fixture/session.jsonl', write = false } = {}) {
  const marker = `agent-radar:${id}`
  const stats = { applied: 0, unsubscribed: 0, revoked: [], invoked: [], cursor: undefined }
  return {
    stats, installed: true, running: false, version: 'fixture-1', hash: 'a'.repeat(64), owned: false, id,
    detect() { return { installed: this.installed, running: this.running, version: this.version } },
    plan() { return { reads: [path], writes: write && !this.owned ? [{ path, marker, beforeHash: this.hash,
      diff: '+ attach fixture hook' }] : [], dialogs: [], risks: [] } },
    apply(_plan, consent, { signal }) {
      signal.throwIfAborted()
      if (!consent.allow) throw new Error('Consent missing')
      stats.applied++
      this.owned = write
      return write ? [{ path, marker }] : []
    },
    subscribe(cursor, emit, ctx) {
      stats.cursor = cursor
      this.emit = emit
      this.disconnect = ctx.disconnect
      return { unsubscribe() { stats.unsubscribed++ } }
    },
    capabilities: () => ['open', 'resume', 'approve'],
    invoke(action, ref) { stats.invoked.push([action, ref]) },
    revoke(contribs) { stats.revoked.push(contribs); this.owned = false },
  }
}

// Interface fixture, not a reducer or production feed. A single explicit root is enough to check routing.
export function projectionFixture() {
  const events = [], links = []
  return {
    events, links,
    ingest(event, metadata) { events.push([event, metadata]) },
    setSourceConnected(src, connected) { links.push([src, connected]) },
    snapshot() {
      const items = events.length ? [{ kind: 'session', id: 'fixture-root', src: events.at(-1)[0].src,
        ref: 'fixture-root', actions: ['open'], status: 'running', title: 'Fixture', updatedAt: 1 }] : []
      return { ok: true, counts: { running: items.length, approvals: 0, doneUnread: 0, pending: 0 }, items }
    },
  }
}

export const rootFixture = { sessionId: 'fixture-root', ts: 1, kind: 'session', state: 'running' }
export const clickTarget = ({ id, instanceId = null, turnKey = null }) => ({ id, instanceId, turnKey })
export const select = (rows, src, allow = true) => ({ src, allow, planId: rows.find((row) => row.src === src)?.plan?.planId })
