import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const root = new URL('../', import.meta.url)
const lock = JSON.parse(await readFile(new URL('package-lock.json', root), 'utf8'))
const packages = Object.entries(lock.packages).filter(([path]) => /(?:^|\/)node_modules\/ws$/.test(path))

test('all locked and installed ws versions satisfy the supported patch floors', async () => {
  assert.ok(packages.length > 0)
  for (const [path, entry] of packages) {
    const installed = JSON.parse(await readFile(new URL(path + '/package.json', root), 'utf8'))
    assert.equal(installed.version, entry.version, path)
    const [major, minor, patch] = entry.version.split('.').map(Number)
    assert.ok(
      (major === 7 && (minor > 5 || (minor === 5 && patch >= 14))) ||
      (major === 8 && minor >= 23) ||
      major > 8,
      path + ': ' + entry.version,
    )
  }
})

for (const [path, entry] of packages) {
  test(`ws ${entry.version} at ${path} can exchange messages locally`, { timeout: 5000 }, async () => {
    const require = createRequire(new URL(path + '/package.json', root))
    const WebSocket = require('./index.js')
    const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 })
    let client
    try {
      await once(server, 'listening')
      server.on('connection', (peer) => peer.on('message', (data) => peer.send(data)))
      client = new WebSocket('ws://127.0.0.1:' + server.address().port)
      await once(client, 'open')
      const reply = once(client, 'message')
      client.send('SciWard smoke test')
      const [data] = await reply
      assert.equal(data.toString(), 'SciWard smoke test')
    } finally {
      client?.terminate()
      for (const peer of server.clients) peer.terminate()
      await new Promise((resolve) => server.close(resolve))
    }
  })
}
