import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { setupRoutes } from '../src/routes.ts'

test('route RPC returns recorded models after the server plugin is reloaded', async t => {
  const saved = new Map<string, unknown>()
  const location = { directory: 'persistence-test' }
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const storage = {
    get: async (key: string) => structuredClone(saved.get(key)),
    set: async (key: string, value: unknown) => { saved.set(key, structuredClone(value)) },
    remove: async (key: string) => { saved.delete(key) },
  }
  const dispose = async () => {}
  const hooks = new Map<string, (event: any) => void>()
  let rpc: (input: unknown) => Promise<unknown> = async () => undefined
  const events: unknown[] = []
  let next: (() => void) | undefined
  const context = {
    location, storage,
    session: { hook: async (name: string, callback: (event: any) => void) => { hooks.set(name, callback); return { dispose } } },
    rpc: { register: async (_contract: unknown, handlers: { message: typeof rpc }) => { rpc = handlers.message; return { dispose } } },
    event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
      while (!signal.aborted) {
        if (events.length) yield events.shift()
        else await new Promise<void>(resolve => { next = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
      }
    } },
  } as unknown as Plugin.Context
  const emit = (event: unknown) => { events.push(event); next?.() }
  const sessionID = 'session'
  const model = { providerID: 'omniroute', id: 'combo' }
  const scope = { sessionID, model, agent: 'build', kind: 'primary' }
  const started = await setupRoutes(context)
  try {
    emit({ type: 'session.execution.started', id: 'turn', location, data: { sessionID } })
    now = 1110
    hooks.get('http.request')?.(scope)
    now = 1120
    hooks.get('http.response')?.({ ...scope, response: new Response('', { headers: { 'x-omniroute-model': 'actual', 'x-omniroute-provider': 'upstream' } }) })
    emit({ type: 'session.step.started', id: 'start', created: 1130, location, data: { sessionID, assistantMessageID: 'message', model, agent: 'build', started: 1100 } })
    emit({ type: 'session.step.ended', id: 'end', created: 1140, location, data: { sessionID, assistantMessageID: 'message' } })
    const input = { sessionId: sessionID, messageId: 'message' }
    // Drain asynchronous event delivery and storage, with a bounded test deadline.
    const until = performance.now() + 1000
    while (true) {
      const value = await rpc(input)
      if (JSON.stringify(value) === JSON.stringify({ models: [{ model: 'actual', provider: 'upstream' }] })) break
      assert.ok(performance.now() < until, 'route event was not persisted')
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  } finally { await started() }
  const restarted = await setupRoutes(context)
  try {
    assert.deepEqual(await rpc({ sessionId: sessionID, messageId: 'message' }), { models: [{ model: 'actual', provider: 'upstream' }] })
  } finally { await restarted() }
})
