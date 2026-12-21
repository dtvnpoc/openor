import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Plugin } from '@opencode/plugin'
import plugin from '../src/index.ts'

type Scope = { sessionID: string; model: { providerID: string; id: string }; agent: string; kind: 'primary' }
type Completed = Omit<Scope, 'kind'> & { messageID: string; eventID: string; started: number; firstOutput: number; ended: number }
type Resolver = (step: Completed) => { model: string; provider?: string } | undefined
const registryKey = Symbol.for('opencode.resolved-models.v1')

test('publishes provider-owned route metadata without changing the selected combo or response body', async t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }))
  const location = { directory: 'route-test' }
  const hooks = new Map<string, (event: Scope & { response?: Response }) => void>()
  const dispose = async () => {}
  const context = {
    location,
    integration: { transform: async () => ({ dispose }), connection: { active: async () => undefined } },
    provider: { transform: async () => ({ dispose }), reload: dispose },
    event: { subscribe: async function* () {} },
    session: { hook: async (type: string, fn: (event: Scope & { response?: Response }) => void) => { hooks.set(type, fn); return { dispose } } },
    rpc: { register: async () => ({ dispose }) },
  } as unknown as Plugin.Context
  const cleanup = await plugin.setup(context)
  const registry = (globalThis as typeof globalThis & { [registryKey]?: Map<string, Set<Resolver>> })[registryKey]
  const locationKey = JSON.stringify(['omniroute', location.directory, null])
  try {
    const resolver = registry?.get(locationKey)?.values().next().value
    assert.ok(resolver)
    const request: Scope = { sessionID: 'session', model: { providerID: 'omniroute', id: 'combo' }, agent: 'build', kind: 'primary' }
    const body = 'data: {"model":"actual-model","provider":"upstream"}\n\ndata: [DONE]\n\n'
    const step = { sessionID: request.sessionID, model: request.model, agent: request.agent, started: 1100, firstOutput: 1130, ended: 1140, eventID: 'event', messageID: 'message' }
    now = 1110
    hooks.get('http.request')?.(request)
    now = 1120
    const response = { ...request, response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }) }
    hooks.get('http.response')?.(response)
    assert.equal(await response.response.text(), body)
    assert.equal(request.model.id, 'combo')
    assert.deepEqual(resolver(step), { model: 'actual-model', provider: 'upstream' })
    assert.deepEqual(resolver(step), { model: 'actual-model', provider: 'upstream' })
    assert.equal(resolver({ ...step, eventID: 'other-event' }), undefined)
  } finally {
    if (typeof cleanup === 'function') await cleanup()
  }
  assert.equal(registry?.has(locationKey), false)
})
