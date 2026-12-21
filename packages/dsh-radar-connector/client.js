window.__ModuleLoader__.load({
  id: '@local/dsh-radar-connector',
  factory() {
    const post = async (method, body) => {
      const response = await fetch('/agent-radar-ui-v1/' + method, { method: 'POST', cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-radar-ui': '1' }, body: JSON.stringify(body), signal: AbortSignal.timeout(1000) })
      if (!response.ok) throw Error('connector unavailable')
      return response.json()
    }
    const hash = async id => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id))),
      value => value.toString(16).padStart(2,'0')).join('')
    function apply(ctx) {
      ctx.effect(() => {
        let disposed = false, busy = false
        const sessions = ctx.get('sessions'), workspace = ctx.get('uiWorkspace'), layout = ctx.get('layout')
        const keys = new Map()
        // Electron marks fully covered windows hidden. A desktop switch must still
        // be reachable from that state. Only an explicit open ticket navigates.
        const attached = () => !disposed && window.top === window.self
        const root = (row, id) => !!row && !row.blank && !row.parentId && !row.parentSession && !row.parentSessionId && !sessions.subagentAddress(id)
        // Borrow an already-loaded binding. Only inspect the latest turn marker,
        // never fetch history or acknowledge on behalf of the DSH client.
        function viewed(id, finishedAt) {
          if (!attached() || document.visibilityState !== 'visible' || !document.hasFocus?.() ||
              layout.panelInfo.getSnapshot().activePanelId !== null) return false
          const list = sessions.list.getSnapshot(), binding = sessions.binding(id)
          const face = binding?.session.getSnapshot()
          if (list.phase !== 'ready' || !root(list.byId[id],id) || face?.sessionId !== id || face.openState !== 'open' ||
              face.removed || face.subagent || sessions.retainInfo(id).getSnapshot().retainedBy?.mainView !== 1 ||
              list.ids.some(other => other !== id && list.byId[other]?.retainedBy?.mainView)) return false
          const marker = binding.eventSource?.getSnapshot().entries?.findLast(({event}) =>
            event.type === 'turn/end' || event.type === 'turn/start')?.event
          return marker?.type === 'turn/end' && marker.time === finishedAt && Date.now() > finishedAt
        }
        async function tick() {
          if (busy || !attached() || !sessions || !workspace || !layout) return
          busy = true
          let job, sent = false
          try {
            job = await post('take', {})
            if (!job.ticket || !attached() || Date.now() >= job.expires) return
            if (job.op === 'progress' && !job.ids.length) {
              sent = true
              await post('result', { ticket:job.ticket, rows:[] })
              return
            }
            const list = sessions.list.getSnapshot()
            if (list.phase !== 'ready') {
              sent = true
              await post('result', {ticket:job.ticket, stage:'list-pending'})
              return
            }
            const wanted = new Set(job.ids), matches = new Map()
            for (const id of list.ids) {
              if (disposed || Date.now() >= job.expires) return
              const row = list.byId[id]
              if (!root(row, id)) continue
              const key = keys.get(id) ?? await hash(id)
              if (keys.size >= 4096) keys.clear()
              keys.set(id, key)
              if (wanted.has(key)) matches.set(key, matches.has(key) ? null : id)
            }
            const result = { ticket: job.ticket }
            if (job.op === 'progress') {
              result.rows = []
              for (const [key, id] of matches) {
                if (!id) continue
                const tasks = list.projectionsBySession?.[id]?.values?.agentTeam?.tasks ?? list.byId[id].projectionValues?.agentTeam?.tasks
                const item = { id: key }
                if (Array.isArray(tasks) && tasks.length && tasks.length <= 512 && tasks.every(t => typeof t?.status === 'string')) {
                  const active = tasks.filter(t => t.status === 'in_progress')
                  item.total = tasks.length
                  item.done = tasks.filter(t => t.status === 'completed').length
                  if (active.length === 1 && typeof active[0].subject === 'string') item.current = active[0].subject.slice(0,120)
                }
                result.rows.push(item)
              }
              for (const {id:key,finishedAt} of job.checks ?? []) {
                const id = matches.get(key)
                if (!id || !viewed(id,finishedAt) || typeof requestAnimationFrame !== 'function') continue
                const binding = sessions.binding(id)
                const frame = await new Promise(resolve => {
                  const timeout = setTimeout(() => resolve(false),100)
                  requestAnimationFrame(() => { clearTimeout(timeout); resolve(true) })
                })
                if (frame && binding === sessions.binding(id) && viewed(id,finishedAt)) {
                  result.seen = { id:key, finishedAt, observedAt:Date.now() }
                  break
                }
              }
            } else if (job.op === 'open') {
              const key = job.ids[0], id = matches.get(key)
              result.selected = null
              if (id && attached() && Date.now() < job.expires && root(sessions.list.getSnapshot().byId[id], id)) {
                workspace.openSession(id)
                while (attached() && Date.now() < job.expires - 80) {
                  const face = sessions.binding(id)?.session?.getSnapshot()
                  if (sessions.retainInfo(id).getSnapshot().retainedBy?.mainView !== 1 || layout.panelInfo.getSnapshot().activePanelId !== null) break
                  if (face?.sessionId === id && face.openState === 'open' && !face.removed && !face.subagent) { result.selected = key; break }
                  if (face?.openState === 'error') break
                  await new Promise(resolve => setTimeout(resolve, 40))
                }
              }
            }
            if (job.op === 'open' && !result.selected) result.stage = 'not-selected'
            if (!matches.size) result.stage = 'no-target'
            if (attached() && Date.now() < job.expires) { sent = true; await post('result', result) }
          } catch {
            if (!sent && job?.ticket && attached() && Date.now() < job.expires) {
              await post('result', {ticket:job.ticket, stage:'client-error'}).catch(() => {})
            }
          } finally { busy = false }
        }
        const timer = setInterval(tick, 350)
        document.addEventListener?.('visibilitychange', tick)
        return () => { disposed = true; clearInterval(timer); document.removeEventListener?.('visibilitychange', tick); keys.clear() }
      })
    }
    return { name: 'dsh-radar-connector-client', inject: ['sessions','uiWorkspace','layout'], apply }
  },
})
