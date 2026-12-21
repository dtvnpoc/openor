import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Host } from '@opencode/plugin/host'

test('OpenCode resolves the compiled server and Desktop parts of the package', () => {
  const result = Host.resolve({ directory: process.cwd() })
  assert.equal(result.server, pathToFileURL(join(process.cwd(), 'dist', 'index.js')).href)
  assert.deepEqual(result.gui, {
    format: 'psychoscript',
    manifest: pathToFileURL(join(process.cwd(), 'gui', 'plugin.toml')).href,
  })
  const output = execFileSync(process.execPath, ['-e', `
    import('@opencode/plugin/host').then(async ({ Host }) => {
      const { default: plugin } = await Host.load(${JSON.stringify(result.server)});
      console.log(plugin.id + ':' + typeof plugin.setup);
    });
  `], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } })
  assert.equal(output.trim(), 'omniroute:function')
})
