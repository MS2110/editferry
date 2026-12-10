import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { ready } from './live/ready.js'

test('startup waits for the healthy response and preserves the probe request', async (t) => {
  let calls = 0
  const server = createServer((req, res) => {
    assert.equal(req.method, 'OPTIONS')
    res.writeHead(++calls === 1 ? 503 : 204).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  await ready('Fixture', 'http://127.0.0.1:' + server.address().port, { pid: 1, exitCode: null }, { method: 'OPTIONS' })
  assert.equal(calls, 2)
})

test('startup reports a killed service and bounds a probe that never answers', async (t) => {
  const proc = { pid: 1, exitCode: null, signalCode: 'SIGKILL' }
  await assert.rejects(ready('Fixture', '', proc), /Fixture stopped during startup \(SIGKILL\)/)
  const server = createServer(() => {})
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  await assert.rejects(
    ready('Fixture', 'http://127.0.0.1:' + server.address().port, { pid: 1, exitCode: null }, undefined, 100),
    /Fixture did not become ready in 100 ms. Last probe: request timed out/,
  )
})
