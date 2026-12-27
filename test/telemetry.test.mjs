import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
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

test('telemetry sends nothing before explicit consent and invalid events are rejected', async t => {
  const stateFile = tempState(t)
  const calls = []
  const client = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.4.0',
    dshVersion: '0.4.0-rc.1',
    platform: 'darwin',
    now: fixedNow('2026-12-27T08:00:00Z'),
    fetchImpl: async (...args) => {
      calls.push(args)
      return { ok: true }
    },
  })
  assert.deepEqual(client.publicState(), { enabled: true, consent: 'undecided' })
  assert.equal(client.track('board_open'), false)
  await client.start()
  await settle()
  assert.equal(calls.length, 0)
  assert.equal(existsSync(stateFile), false)
})

test('granting consent creates a random install id, heartbeats once per UTC day and sends allowlisted events', async t => {
  const stateFile = tempState(t)
  const calls = []
  const client = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.4.0',
    dshVersion: '0.4.0-rc.1',
    platform: 'darwin',
    now: fixedNow('2026-12-27T08:00:00Z'),
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return { ok: true }
    },
  })
  client.setConsent('granted')
  await settle()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://collector.example/v1/events')
  const first = JSON.parse(calls[0].init.body)
  assert.match(first.installId, UUID)
  assert.deepEqual(Object.keys(first).sort(), [
    'dshVersion', 'event', 'installId', 'platform', 'pluginVersion', 'v',
  ])
  assert.equal(first.event, 'plugin_active')
  assert.equal(first.pluginVersion, '0.4.0')
  assert.equal(first.dshVersion, '0.4.0-rc.1')
  const stored = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(stored.consent, 'granted')
  assert.equal(stored.installId, first.installId)
  assert.equal(statSync(stateFile).mode & 0o777, 0o600)

  assert.equal(client.track('board_open'), true)
  assert.equal(client.track('not_an_event'), false)
  assert.equal(client.track('plugin_active'), false)
  await settle()
  assert.equal(calls.length, 2)
  assert.equal(JSON.parse(calls[1].init.body).event, 'board_open')
  assert.equal(JSON.parse(calls[1].init.body).installId, first.installId)

  // A restarted Host on the same UTC day must not send another heartbeat.
  const restarted = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.4.0',
    dshVersion: '0.4.0-rc.1',
    platform: 'darwin',
    now: fixedNow('2026-12-27T23:59:00Z'),
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return { ok: true }
    },
  })
  await restarted.start()
  await settle()
  assert.equal(calls.length, 2)

  const nextDay = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.4.0',
    dshVersion: '0.4.0-rc.1',
    platform: 'darwin',
    now: fixedNow('2026-12-28T00:01:00Z'),
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return { ok: true }
    },
  })
  await nextDay.start()
  await settle()
  assert.equal(calls.length, 3)
  assert.equal(JSON.parse(calls[2].init.body).event, 'plugin_active')
  assert.equal(JSON.parse(calls[2].init.body).installId, first.installId)
})

test('revoking consent clears the local install id and stops future sends', async t => {
  const stateFile = tempState(t)
  const calls = []
  const client = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.4.0',
    now: fixedNow('2026-12-27T08:00:00Z'),
    fetchImpl: async (...args) => {
      calls.push(args)
      return { ok: true }
    },
  })
  client.setConsent('granted')
  await settle()
  assert.equal(calls.length, 1)
  client.setConsent('denied')
  const stored = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(stored.consent, 'denied')
  assert.equal(stored.installId, null)
  assert.deepEqual(client.publicState(), { enabled: true, consent: 'denied' })
  assert.equal(client.track('board_open'), false)
  await client.start()
  await settle()
  assert.equal(calls.length, 1)
})

test('network failures are swallowed and never disable local tracking state', async t => {
  const stateFile = tempState(t)
  const client = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.4.0',
    now: fixedNow('2026-12-27T08:00:00Z'),
    fetchImpl: async () => {
      throw new Error('offline')
    },
  })
  client.setConsent('granted')
  await settle()
  assert.equal(client.track('board_open'), true)
  await settle()
  assert.equal(client.publicState().consent, 'granted')
})

test('a failed consent write never pretends the choice was saved', async t => {
  const stateFile = tempState(t)
  const calls = []
  const unavailable = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.4.0',
    writeStateImpl: () => { throw new Error('read-only disk') },
    fetchImpl: async (...args) => {
      calls.push(args)
      return { ok: true }
    },
  })
  assert.throws(() => unavailable.setConsent('granted'), /could not save telemetry consent/)
  await settle()
  assert.equal(calls.length, 0)
  assert.deepEqual(unavailable.publicState(), { enabled: true, consent: 'undecided' })

  const granted = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.4.0',
    now: fixedNow('2026-12-27T08:00:00Z'),
    fetchImpl: async (...args) => {
      calls.push(args)
      return { ok: true }
    },
  })
  granted.setConsent('granted')
  await settle()
  assert.equal(calls.length, 1)
  granted.writeStateImpl = () => { throw new Error('read-only disk') }
  assert.throws(() => granted.setConsent('denied'), /could not save telemetry consent/)
  assert.equal(granted.publicState().consent, 'granted')
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).consent, 'granted')
})

test('revoking consent aborts an in-flight telemetry request', async t => {
  const stateFile = tempState(t)
  let aborted = false
  let pending = 0
  const client = new TelemetryClient({
    stateFile,
    enabled: true,
    endpoint: 'https://collector.example/v1/events',
    pluginVersion: '0.4.0',
    fetchImpl: (url, init) => {
      const payload = JSON.parse(init.body)
      if (payload.event === 'plugin_active') return Promise.resolve({ ok: true })
      pending += 1
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        }, { once: true })
      })
    },
  })
  client.setConsent('granted')
  await settle()
  assert.equal(client.track('board_open'), true)
  await settle()
  assert.equal(pending, 1)
  client.setConsent('denied')
  await settle()
  assert.equal(aborted, true)
  assert.equal(client.inFlight.size, 0)
  assert.deepEqual(client.publicState(), { enabled: true, consent: 'denied' })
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
      pluginVersion: '0.4.0',
      fetchImpl: async (...args) => {
        calls.push(args)
        return { ok: true }
      },
    })
    assert.equal(client.publicState().enabled, false)
    client.setConsent('granted')
    await settle()
    assert.equal(client.track('board_open'), false)
    await settle()
    assert.equal(calls.length, 0)
  }
})
