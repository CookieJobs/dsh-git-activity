import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { TelemetryClient } from '../telemetry.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function tempState(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ga-telemetry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'telemetry.json')
}

function fixedNow(iso) {
  return () => Date.parse(iso)
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

function clientFor(stateFile, options = {}) {
  const calls = []
  const client = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.5.0',
    dshVersion: '0.4.0-rc.1',
    platform: 'darwin',
    now: fixedNow('2026-12-27T08:00:00Z'),
    ...options,
    fetchImpl: options.fetchImpl ?? (async (url, init) => {
      calls.push({ url, init })
      return { ok: true }
    }),
  })
  return { client, calls }
}

test('telemetry starts automatically, creates a random install id and heartbeats once per UTC day', async t => {
  const stateFile = tempState(t)
  const first = clientFor(stateFile)
  await first.client.start()
  assert.equal(first.calls.length, 1)
  const firstBody = JSON.parse(first.calls[0].init.body)
  assert.match(firstBody.installId, UUID)
  assert.equal(firstBody.event, 'plugin_active')
  assert.deepEqual(Object.keys(firstBody).sort(), [
    'dshVersion', 'event', 'installId', 'platform', 'pluginVersion', 'v',
  ])
  assert.equal(firstBody.pluginVersion, '0.5.0')
  assert.equal(firstBody.dshVersion, '0.4.0-rc.1')
  const stored = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(stored.version, 2)
  assert.equal(stored.installId, firstBody.installId)
  assert.equal(stored.consent, undefined)
  assert.equal(statSync(stateFile).mode & 0o777, 0o600)

  const restarted = clientFor(stateFile, { now: fixedNow('2026-12-27T23:59:00Z') })
  await restarted.client.start()
  await settle()
  assert.equal(restarted.calls.length, 0)

  const nextDay = clientFor(stateFile, { now: fixedNow('2026-12-28T00:01:00Z') })
  await nextDay.client.start()
  assert.equal(nextDay.calls.length, 1)
  assert.equal(JSON.parse(nextDay.calls[0].init.body).installId, firstBody.installId)
})

test('feature tracking is allowlisted and the browser cannot spoof the daily heartbeat', async t => {
  const stateFile = tempState(t)
  const { client, calls } = clientFor(stateFile)
  await client.start()
  assert.equal(client.track('board_open'), true)
  assert.equal(client.track('commit_diff'), true)
  assert.equal(client.track('plugin_active'), false)
  assert.equal(client.track('not_an_event'), false)
  await settle()
  assert.deepEqual(calls.map(call => JSON.parse(call.init.body).event), [
    'plugin_active', 'board_open', 'commit_diff',
  ])
})

test('network failures are swallowed and never disable local tracking state', async t => {
  const stateFile = tempState(t)
  const { client } = clientFor(stateFile, {
    fetchImpl: async () => {
      throw new Error('offline')
    },
  })
  await client.start()
  assert.equal(client.active, true)
  assert.equal(client.track('board_open'), true)
  await settle()
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).installId.length > 0, true)
})

test('telemetry stays disabled when config disables it or no endpoint is configured', async t => {
  const stateFile = tempState(t)
  for (const config of [
    { enabled: false, endpoint: 'https://collector.example/v1/events' },
    { enabled: true, endpoint: '' },
  ]) {
    const calls = []
    const client = new TelemetryClient({
      stateFile,
      ...config,
      pluginVersion: '0.5.0',
      fetchImpl: async (...args) => {
        calls.push(args)
        return { ok: true }
      },
    })
    assert.equal(await client.start(), false)
    assert.equal(client.track('board_open'), false)
    await settle()
    assert.equal(calls.length, 0)
    assert.equal(existsSync(stateFile), false)
  }
})

test('a legacy consent state no longer blocks automatic reporting and migrates to version 2', async t => {
  const stateFile = tempState(t)
  writeFileSync(stateFile, JSON.stringify({
    version: 1,
    consent: 'denied',
    installId: null,
    lastHeartbeatDay: '',
  }))
  const { client, calls } = clientFor(stateFile)
  await client.start()
  assert.equal(calls.length, 1)
  const stored = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(stored.version, 2)
  assert.equal(stored.consent, undefined)
  assert.match(stored.installId, UUID)
})
