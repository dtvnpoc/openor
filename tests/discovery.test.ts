import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Model, Plugin, Provider } from '@opencode/plugin'
import plugin from '../src/index.ts'

test('discovers models using environment credentials and preserves combo/variant behavior', async (t) => {
  const oldURL = process.env.OMNIROUTE_BASE_URL
  const oldKey = process.env.OMNIROUTE_API_KEY
  process.env.OMNIROUTE_BASE_URL = 'https://gateway.example.invalid/v1/'
  process.env.OMNIROUTE_API_KEY = 'test-only-key'
  t.after(() => {
    if (oldURL === undefined) delete process.env.OMNIROUTE_BASE_URL
    else process.env.OMNIROUTE_BASE_URL = oldURL
    if (oldKey === undefined) delete process.env.OMNIROUTE_API_KEY
    else process.env.OMNIROUTE_API_KEY = oldKey
  })
  let inventory: { info: Provider.Info; models: readonly Model.Info[] } | undefined
  let publish: (() => void) | undefined
  const dispose = async () => {}
  const context = {
    location: { directory: process.cwd() },
    integration: {
      transform: async () => ({ dispose }),
      connection: { active: async () => undefined },
    },
    provider: {
      transform: async (callback: (editor: { add: (value: NonNullable<typeof inventory>) => void }) => void) => {
        publish = () => callback({ add: value => { inventory = value } })
        return { dispose }
      },
      reload: async () => publish?.(),
    },
    event: { subscribe: async function* () {} },
    session: { hook: async () => ({ dispose }) },
    rpc: { register: async () => ({ dispose }) },
  } as unknown as Plugin.Context
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://gateway.example.invalid/v1/models')
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-only-key')
    return Response.json({ data: [
      { id: 'combo-high', owned_by: 'combo' },
      { id: 'alpha', family: 'alpha', context_length: 64_000, max_output_tokens: 8192,
        capabilities: { tool_calling: true, effort_tiers: ['low', 'high'] }, pricing: { prompt: '0.000001', completion: '0.000002' } },
      { id: 'alpha-high' },
      { id: 'beta-low' }, { id: 'beta-medium' },
      { id: 'paint', type: 'image' },
    ] })
  })
  const cleanup = await plugin.setup(context)
  try {
    assert.ok(inventory)
    assert.equal(inventory.info.id, 'omniroute')
    const models = new Map<string, Model.Info>(inventory.models.map(m => [m.id, m]))
    assert.deepEqual([...models.keys()], ['combo-high', 'alpha', 'beta', 'paint'])
    assert.deepEqual(models.get('alpha')?.variants, [
      { id: 'low', settings: { reasoningEffort: 'low' } },
      { id: 'high', settings: { reasoningEffort: 'high' } },
    ])
    assert.equal(models.get('alpha')?.limit?.context, 64_000)
    assert.equal(models.get('alpha')?.cost?.[0]?.input, 1)
    assert.equal(models.get('alpha')?.capabilities?.tools, true)
    assert.equal(models.get('beta')?.body?.model, 'beta-medium')
    assert.equal(models.get('paint')?.package, '@opencode/ai/providers/openai-compatible/images')
  } finally {
    if (typeof cleanup === 'function') await cleanup()
  }
})
