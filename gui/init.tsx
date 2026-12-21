import plugin from '@opencode/plugin'

type Route = { model: string; provider?: string }
type Entry = { models: Route[]; pending: boolean; retryAt: number; attempts: number; steps?: number }
function parse(value: unknown): Route[] {
  if (!value || typeof value !== 'object') return []
  const result = value as { models?: unknown; output?: { models?: unknown } }
  const models = result.output?.models ?? result.models
  if (!Array.isArray(models) || models.length > 4096) return []
  const valid: Route[] = []
  const seen = new Set<string>()
  for (const r of models) {
    if (!r || typeof r !== 'object') continue
    const model = (r as { model?: unknown }).model
    const provider = (r as { provider?: unknown }).provider
    if (typeof model !== 'string' || model.length > 160 || !/^[\w.-]+(?:\/[\w.-]+)?$/.test(model)) continue
    if (provider !== undefined && (typeof provider !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(provider))) continue
    const key = provider ? `${model}:${provider}` : model
    if (!seen.has(key)) {
      seen.add(key)
      valid.push(provider ? { model, provider } : { model })
    }
  }
  return valid
}

export default plugin.defineWindow(ctx => {
  const Sessions = ctx.GetService('Sessions')
  const Server = ctx.GetService('Server')
  const App = ctx.GetService('App')
  const changed = ctx.CreateSignal()
  const cache = new Map<string, Entry>()
  let pending = 0

  ctx.AddSlot({
    id: 'resolved-route',
    at: 'session.message.footer',
    render: (view, props) => {
      if (!props.completed || props.provider !== 'omniroute') return null
      const rawSteps = props.steps
      if (typeof rawSteps !== 'number' || !Number.isInteger(rawSteps) || rawSteps <= 0 || rawSteps > 4096) return null
      const session = Sessions.Routed()
      if (!session || session.id !== props.sessionId || !session.directory || !Server.IsLive()) return null
      const scope = { server: session.serverId, directory: session.directory }
      const key = JSON.stringify([scope.server, scope.directory, props.sessionId, props.messageId])
      let entry = cache.get(key)
      if (!entry && pending < 4) {
        entry = { models: [], pending: false, retryAt: 0, attempts: 0, steps: rawSteps }
        if (cache.size >= 512) {
          for (const [oldKey, old] of cache) {
            if (!old.pending) { cache.delete(oldKey); break }
          }
        }
        cache.set(key, entry)
      }
      if (entry && entry.steps !== rawSteps) {
        entry.steps = rawSteps
        entry.models = []
        entry.attempts = 0
        entry.retryAt = 0
      }
      if (entry && !entry.pending && entry.attempts < 3 && Date.now() >= entry.retryAt && pending < 4) {
        const target = entry
        target.pending = true
        target.attempts++
        pending++
        const capturedSteps = rawSteps
        task.defer(async () => {
          try {
            if (task.signal.aborted) return
            const response = await Server.RpcAsync<unknown>('omniroute-routes', 'message', { sessionId: props.sessionId, messageId: props.messageId, steps: capturedSteps }, { ...scope, timeout: 5 })
            if (response.ok && !task.signal.aborted) {
              if (target.steps === capturedSteps) {
                target.models = parse(response.json)
              }
            }
          } catch { /* absent server plugin or permission */ }
          finally {
            target.pending = false
            pending--
            target.retryAt = Date.now() + 3000
            if (!task.signal.aborted) {
              changed.Fire()
              if (target.attempts < 3) task.delay(3, () => changed.Fire())
            }
          }
        })
      }
      const models = entry?.models ?? []
      if (!models.length) return null
      return view.Memo('resolved-route', `${key}:${changed.Version()}`, () => (
        <text size={11} color="text-weak">Ran: {models.map(r => r.provider ? `${r.model} (${r.provider})` : r.model).join(' · ')}</text>
      ))
    },
  })
  App.RouteChanged.Connect(() => changed.Fire())
  Server.Connected.Connect(() => { cache.clear(); changed.Fire() })
})
