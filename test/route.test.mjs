import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  ATTENTION_SNOOZE_MS,
  buildDigest,
  createRouteHandler,
  normalizeOptions,
  readAttentionState,
} from '../index.js'

function listen(handler) {
  return new Promise(resolvePromise => {
    const server = createServer((req, res) => {
      void handler(req, res, { kind: 'test-peer' })
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolvePromise({ server, base: `http://127.0.0.1:${address.port}` })
    })
  })
}

test('attention POST route stores snooze/resolve and returns a fresh board', async t => {
  const previousHome = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'ga-route-'))
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })

  const item = {
    id: 'workspace:w::/repo::agent-dirty',
    signature: 'sig-1',
    kind: 'agent-dirty',
    projectTitle: 'Demo',
    repoName: 'repo',
    files: 1,
    sessions: [],
  }
  const forceCalls = []
  const tracked = []
  const loadBoard = async (days, force) => {
    forceCalls.push(force === true)
    return { ok: true, days, attention: { items: [item], counts: { active: 1 } } }
  }
  const loadProject = async () => ({ ok: true, project: null })
  const options = normalizeOptions({ days: 14 })
  const telemetry = {
    publicState: () => ({ enabled: true, consent: 'undecided' }),
    setConsent: choice => ({ enabled: true, consent: choice }),
    track: event => {
      tracked.push(event)
      return true
    },
  }
  const handler = createRouteHandler({}, loadBoard, loadProject, options, undefined, telemetry)
  const { server, base } = await listen(handler)
  t.after(() => server.close())

  const before = Date.now()
  const snoozeResponse = await fetch(`${base}/git-activity/api/attention?days=14`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'snooze', id: item.id }),
  })
  assert.equal(snoozeResponse.status, 200)
  const snoozed = await snoozeResponse.json()
  assert.equal(snoozed.ok, true)
  assert.equal(snoozed.board.attention.items.length, 1)
  assert.deepEqual(forceCalls.slice(0, 2), [false, true])
  const afterSnooze = readAttentionState().items[item.id]
  assert.ok(afterSnooze.snoozeUntil >= before + ATTENTION_SNOOZE_MS)

  const resolveResponse = await fetch(`${base}/git-activity/api/attention?days=14`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'resolve', id: item.id }),
  })
  assert.equal(resolveResponse.status, 200)
  const resolved = readAttentionState().items[item.id]
  assert.equal(resolved.doneSignature, 'sig-1')
  assert.equal(resolved.snoozeUntil, undefined)

  const clearResponse = await fetch(`${base}/git-activity/api/attention?days=14`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'clearAll' }),
  })
  assert.equal(clearResponse.status, 200)
  assert.deepEqual(readAttentionState().items, {})

  const bad = await fetch(`${base}/git-activity/api/attention?days=14`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'explode', id: item.id }),
  })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).ok, false)
  assert.deepEqual(tracked, ['attention_action', 'attention_action', 'attention_restore'])

  const unknown = await fetch(`${base}/git-activity/api/nope?days=14`)
  assert.equal(unknown.status, 404)
})

test('telemetry routes keep consent local and forward only explicit allowlisted events', async t => {
  let consent = 'undecided'
  const tracked = []
  const telemetry = {
    publicState: () => ({ enabled: true, consent }),
    setConsent: choice => {
      consent = choice
      return { enabled: true, consent }
    },
    track: event => {
      if (consent !== 'granted' || event !== 'board_open') return false
      tracked.push(event)
      return true
    },
  }
  const handler = createRouteHandler(
    {},
    async () => ({ ok: true }),
    async () => ({ ok: true }),
    normalizeOptions({ days: 14 }),
    undefined,
    telemetry,
  )
  const { server, base } = await listen(handler)
  t.after(() => server.close())

  const initial = await (await fetch(`${base}/git-activity/api/telemetry`)).json()
  assert.deepEqual(initial.telemetry, { enabled: true, consent: 'undecided' })

  const deniedEvent = await (await fetch(`${base}/git-activity/api/telemetry/event`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event: 'board_open' }),
  })).json()
  assert.equal(deniedEvent.recorded, false)

  const badConsent = await fetch(`${base}/git-activity/api/telemetry/consent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ choice: 'yes-please' }),
  })
  assert.equal(badConsent.status, 400)

  const granted = await (await fetch(`${base}/git-activity/api/telemetry/consent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ choice: 'granted' }),
  })).json()
  assert.deepEqual(granted, { ok: true, telemetry: { enabled: true, consent: 'granted' } })

  const accepted = await (await fetch(`${base}/git-activity/api/telemetry/event`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event: 'board_open' }),
  })).json()
  assert.equal(accepted.recorded, true)
  assert.deepEqual(tracked, ['board_open'])

  const missing = await fetch(`${base}/git-activity/api/telemetry/event`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  assert.equal(missing.status, 400)
})

test('digest route uses a supplied since baseline and ignores invalid ones', async t => {
  const calls = []
  const board = {
    days: 14,
    totals: { repos: 0, workspaces: 0, commits: 0, uncommittedFiles: 0, dirtyRepos: 0 },
    projects: [],
    attention: { items: [] },
  }
  const loadBoard = async () => {
    calls.push(['cached', false])
    return board
  }
  const loadDigestBoard = async (days, baseline) => {
    calls.push(['digest', baseline])
    return { ...board, days, since: { at: baseline, commits: 1, items: [{ title: 'Demo', commits: 1, latest: [{ subject: 'feat: one' }] }] } }
  }
  const handler = createRouteHandler(
    {},
    loadBoard,
    async () => ({ ok: true, project: null }),
    normalizeOptions({ days: 14 }),
    loadDigestBoard,
  )
  // Build digest through the real renderer to ensure the route's text is usable Markdown.
  assert.ok(buildDigest)
  const { server, base } = await listen(handler)
  t.after(() => server.close())

  const baseline = new Date(Date.now() - 3_600_000).toISOString()
  const response = await fetch(
    `${base}/git-activity/api/digest?days=14&lang=zh&since=${encodeURIComponent(baseline)}`,
  )
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/markdown/)
  const text = await response.text()
  assert.match(text, /自上次查看以来/)
  assert.match(text, /Demo：\+1 个提交/)
  assert.deepEqual(calls.at(-1), ['digest', baseline])

  await fetch(`${base}/git-activity/api/digest?days=14&lang=zh&since=not-a-date`)
  assert.deepEqual(calls.at(-1), ['cached', false])
})
