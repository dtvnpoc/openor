import { createHash } from 'node:crypto'
import type { Plugin } from '@opencode/plugin'

export type Route = { model: string; provider?: string }
export type MessageRoute = { messageID: string; execution?: string; route?: Route }
const LIMIT = 4096
const ID = /^[\w.-]{1,200}$/
const MODEL = /^[\w.-]+(?:\/[\w.-]+)?$/
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function parse(value: unknown): MessageRoute[] {
  if (!Array.isArray(value) || value.length > LIMIT) return []
  const messages: MessageRoute[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || typeof entry.messageID !== 'string' || !ID.test(entry.messageID) || seen.has(entry.messageID)) return []
    if (entry.execution !== undefined && (typeof entry.execution !== 'string' || !ID.test(entry.execution))) return []
    const route = entry.route
    if (route !== undefined && (!route || typeof route !== 'object' || typeof route.model !== 'string' || route.model.length > 100 || !MODEL.test(route.model) || (route.provider !== undefined && (typeof route.provider !== 'string' || !PROVIDER.test(route.provider))))) return []
    seen.add(entry.messageID)
    messages.push({ messageID: entry.messageID, ...(entry.execution ? { execution: entry.execution } : {}), ...(route ? { route: { model: route.model, ...(route.provider ? { provider: route.provider } : {}) } } : {}) })
  }
  return messages
}

/** Durable, bounded per-session transcript index. Only resolved identifiers and ordering are stored. */
export class RouteHistory {
  private readonly prefix: string
  private readonly cache = new Map<string, MessageRoute[]>()
  private queue = Promise.resolve()
  private warned = false

  constructor(private readonly storage: Plugin.Context['storage'] | undefined, location: { directory: string; workspaceID?: string }) {
    this.prefix = `routes.v1:${createHash('sha256').update(JSON.stringify([location.directory, location.workspaceID ?? null])).digest('hex')}:`
  }

  private warn() {
    if (!this.warned) console.warn('[omniroute] Route history storage unavailable; recent routes may not survive a reload.')
    this.warned = true
  }

  private async messages(session: string): Promise<MessageRoute[]> {
    const cached = this.cache.get(session)
    if (cached) return cached
    let entries: MessageRoute[] = []
    try { entries = parse(await this.storage?.get(this.prefix + session)) }
    catch { this.warn(); throw new Error('Route history read failed') }
    this.cache.set(session, entries)
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!)
    return entries
  }

  private run<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action)
    this.queue = result.then(() => {}, () => {})
    return result
  }

  private async save(session: string, entries: MessageRoute[]) {
    try {
      await this.storage?.set(this.prefix + session, entries.map(entry => ({
        messageID: entry.messageID,
        ...(entry.execution ? { execution: entry.execution } : {}),
        ...(entry.route ? { route: { model: entry.route.model, ...(entry.route.provider ? { provider: entry.route.provider } : {}) } } : {}),
      })))
    } catch { this.warn() }
  }

  start(session: string, messageID: string, execution?: string) {
    if (!ID.test(session) || !ID.test(messageID) || (execution !== undefined && !ID.test(execution))) return Promise.resolve()
    return this.run(async () => {
      const entries = await this.messages(session)
      const index = entries.findIndex(entry => entry.messageID === messageID)
      const next = { messageID, ...(execution ? { execution } : {}) }
      // A retried step may reuse its message ID; clear obsolete attribution.
      if (index < 0) entries.push(next)
      else entries[index] = next
      if (entries.length > LIMIT) entries.shift()
      await this.save(session, entries)
    }).catch(() => this.warn())
  }

  finish(session: string, messageID: string, route: Route) {
    return this.run(async () => {
      const entries = await this.messages(session)
      const entry = entries.find(message => message.messageID === messageID)
      if (!entry) return
      entry.route = route
      await this.save(session, entries)
    }).catch(() => this.warn())
  }

  lookup(session: string, messageID: string, steps: number): Promise<Route[]> {
    return this.run(async () => {
      const entries = await this.messages(session)
      const index = entries.findIndex(entry => entry.messageID === messageID)
      if (index < 0) return []
      const first = entries[index]!
      const models = new Map<string, Route>()
      for (const entry of entries.slice(index, index + steps)) {
        if (entry.execution !== first.execution || (!first.execution && entry !== first)) break
        if (entry.route) models.set(JSON.stringify([entry.route.model, entry.route.provider ?? null]), entry.route)
      }
      return [...models.values()]
    }).catch(() => { this.warn(); return [] })
  }

  remove(session: string) {
    return this.run(async () => {
      this.cache.delete(session)
      await this.storage?.remove(this.prefix + session)
    }).catch(() => this.warn())
  }

  flush() { return this.queue }
}
