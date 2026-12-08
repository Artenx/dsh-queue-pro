import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, access } from 'node:fs/promises'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

test('package manifest declares the bundle patch and client entry', async () => {
  assert.equal(manifest.name, 'dsh-queue-pro')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.exports['./client'], './client.js')
  await access(new URL('../cordis.patch.yml', import.meta.url))
  await access(new URL('../client.js', import.meta.url))
})

test('published files include the regression tests', async () => {
  assert.ok(manifest.files.includes('test/*.mjs'))
  await access(new URL('../test/host.test.mjs', import.meta.url))
  await access(new URL('../test/client.test.mjs', import.meta.url))
  await access(new URL('../test/package.test.mjs', import.meta.url))
})
