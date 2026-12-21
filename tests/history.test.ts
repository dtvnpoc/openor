import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Plugin } from '@opencode/plugin'
import { RouteHistory } from '../src/route-history.ts'

function storage() {
  const values = new Map<string, unknown>()
  const adapter = {
    get: async (key: string) => structuredClone(values.get(key)),
    set: async (key: string, value: unknown) => { values.set(key, structuredClone(value)) },
    remove: async (key: string) => { values.delete(key) },
  } as unknown as Plugin.Context['storage']
  return { adapter, values }
}

test('route history survives a new plugin instance; counts unresolved steps and never crosses turns', async () => {
  const { adapter } = storage()
  const location = { directory: 'project' }
  const first = new RouteHistory(adapter, location)
  await first.start('session', 'a', 'turn-one')
  await first.finish('session', 'a', { model: 'model-a', provider: 'upstream' })
  await first.start('session', 'b', 'turn-one')
  await first.start('session', 'c', 'turn-one')
  await first.finish('session', 'c', { model: 'model-c' })
  await first.start('session', 'd', 'turn-two')
  await first.finish('session', 'd', { model: 'model-d' })
  await first.flush()
  const reopened = new RouteHistory(adapter, location)
  assert.deepEqual(await reopened.lookup('session', 'a', 2), [{ model: 'model-a', provider: 'upstream' }])
  assert.deepEqual(await reopened.lookup('session', 'a', 100), [{ model: 'model-a', provider: 'upstream' }, { model: 'model-c' }])
  assert.deepEqual(await reopened.lookup('session', 'd', 1), [{ model: 'model-d' }])
  assert.deepEqual(await reopened.lookup('other', 'a', 3), [])
  assert.deepEqual(await new RouteHistory(adapter, { directory: 'elsewhere' }).lookup('session', 'a', 3), [])
  await reopened.remove('session')
  assert.deepEqual(await new RouteHistory(adapter, location).lookup('session', 'a', 3), [])
})

test('retry clears stale attribution; unknown execution is isolated', async () => {
  const { adapter } = storage()
  const location = { directory: 'project' }
  const history = new RouteHistory(adapter, location)
  await history.start('session', 'a')
  await history.finish('session', 'a', { model: 'old' })
  await history.start('session', 'a')
  await history.start('session', 'b')
  await history.finish('session', 'b', { model: 'new' })
  assert.deepEqual(await history.lookup('session', 'a', 2), [])
  assert.deepEqual(await history.lookup('session', 'b', 2), [{ model: 'new' }])
})

test('invalid persisted data is not reported', async () => {
  const { adapter, values } = storage()
  const location = { directory: 'project' }
  await new RouteHistory(adapter, location).start('session', 'a')
  const key = [...values.keys()][0]!
  values.set(key, [{ messageID: 'a', route: { model: 'https://invalid.example/path' } }])
  assert.deepEqual(await new RouteHistory(adapter, location).lookup('session', 'a', 1), [])
})
