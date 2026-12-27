import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { handleRequest, validateTelemetryPayload } from '../telemetry-worker/src/app.js'
import { dashboardHtml } from '../telemetry-worker/src/dashboard.js'
import { buildStats, renderReport } from '../telemetry-worker/src/stats.js'

let DatabaseSync
try {
  ({ DatabaseSync } = await import('node:sqlite'))
} catch {
  DatabaseSync = undefined
}

const INSTALL_A = '11111111-1111-4111-8111-111111111111'
const INSTALL_B = '22222222-2222-4222-8222-222222222222'

function payload(installId, event, overrides = {}) {
  return {
    v: 1,
    installId,
    event,
    pluginVersion: '0.4.0',
    dshVersion: '0.4.0-rc.1',
    platform: 'darwin',
    ...overrides,
  }
}

function request(method, path, body, headers = {}) {
  return new Request(`https://collector.example${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

function d1FromSqlite(db) {
  return {
    prepare(sql) {
      const statement = db.prepare(sql)
      let args = []
      return {
        bind(...values) {
          args = values
          return this
        },
        async run() {
          statement.run(...args)
          return { success: true }
        },
        async all() {
          return { results: statement.all(...args) }
        },
        async first() {
          return statement.get(...args) ?? null
        },
      }
    },
    async batch(statements) {
      const results = []
      for (const statement of statements) results.push(await statement.run())
      return results
    },
  }
}

test('payload validation accepts only allowlisted telemetry fields', () => {
  const valid = validateTelemetryPayload(payload(INSTALL_A, 'board_open', {
    repoPath: '/private/repo', commitMessage: 'secret commit', sessionTitle: 'private',
  }))
  assert.equal(valid.ok, true)
  assert.deepEqual(Object.keys(valid.value).sort(), [
    'dshVersion', 'event', 'installId', 'platform', 'pluginVersion',
  ])
  assert.equal('repoPath' in valid.value, false)
  assert.equal('commitMessage' in valid.value, false)

  assert.equal(validateTelemetryPayload(payload(INSTALL_A, 'steal_repo')).ok, false)
  assert.equal(validateTelemetryPayload(payload('not-a-uuid', 'board_open')).ok, false)
  assert.equal(validateTelemetryPayload(payload(INSTALL_A, 'board_open', { v: 2 })).ok, false)
  assert.equal(validateTelemetryPayload(payload(INSTALL_A, 'board_open', { pluginVersion: '../x' })).ok, false)
  assert.equal(validateTelemetryPayload(payload(INSTALL_A, 'board_open', { dshVersion: 'bad version' })).ok, false)
})

test('stats calculate activation, distinct feature usage and D1/D7/D30 return rates', () => {
  const stats = buildStats({
    today: '2026-12-02',
    generatedAt: '2026-12-02T01:00:00.000Z',
    installs: [
      {
        install_id: INSTALL_A, first_seen_day: '2026-11-01', last_seen_day: '2026-12-01',
        last_plugin_version: '0.4.0', last_dsh_version: '0.4.0-rc.1', platform: 'darwin',
      },
      {
        install_id: INSTALL_B, first_seen_day: '2026-11-01', last_seen_day: '2026-11-20',
        last_plugin_version: '0.3.3', last_dsh_version: '0.4.0-rc.1', platform: 'linux',
      },
    ],
    activity: [
      { day: '2026-11-01', install_id: INSTALL_A },
      { day: '2026-11-01', install_id: INSTALL_B },
      { day: '2026-11-02', install_id: INSTALL_A },
      { day: '2026-11-08', install_id: INSTALL_A },
      { day: '2026-11-20', install_id: INSTALL_B },
      { day: '2026-12-01', install_id: INSTALL_A },
    ],
    features: [
      { day: '2026-12-01', install_id: INSTALL_A, feature: 'board_open', count: 3 },
      { day: '2026-11-20', install_id: INSTALL_B, feature: 'commit_diff', count: 2 },
      { day: '2026-12-01', install_id: INSTALL_A, feature: 'plugin_active', count: 1 },
      { day: '2026-10-01', install_id: INSTALL_B, feature: 'digest_copy', count: 1 },
    ],
  })
  assert.equal(stats.totalInstalls, 2)
  assert.equal(stats.active7d, 1)
  assert.equal(stats.active30d, 2)
  assert.equal(stats.engaged30d, 2)
  assert.equal(stats.newInstalls7d, 0)
  assert.equal(stats.activeByDay.length, 30)
  assert.deepEqual(stats.retention.map(item => [item.days, item.eligible, item.retained, item.rate]), [
    [1, 2, 1, 50],
    [7, 2, 1, 50],
    [30, 2, 2, 100],
  ])
  const board = stats.features.find(item => item.name === 'board_open')
  const diff = stats.features.find(item => item.name === 'commit_diff')
  assert.equal(board.installs, 1)
  assert.equal(board.events, 3)
  assert.equal(board.share, 50)
  assert.equal(diff.installs, 1)
  assert.equal(stats.features.find(item => item.name === 'plugin_active'), undefined)
  assert.equal(stats.features.find(item => item.name === 'digest_copy').installs, 0)
  assert.deepEqual(stats.versions, [
    { version: '0.4.0', installs: 1 },
    { version: '0.3.3', installs: 1 },
  ])
  assert.deepEqual(stats.dshVersions, [{ version: '0.4.0-rc.1', installs: 2 }])
  assert.deepEqual(stats.platforms, [
    { platform: 'darwin', installs: 1 },
    { platform: 'linux', installs: 1 },
  ])

  const report = renderReport(stats)
  assert.match(report, /次日回访：50%/)
  assert.match(report, /打开完整看板：1 个安装/)
  assert.match(report, /不等于真实人数/)
  assert.match(report, /DSH 版本/)
  assert.match(report, /平台/)
  assert.match(buildMarkdown(), /还没有收到开启匿名统计的安装上报/)
})

function buildMarkdown() {
  return renderReport({
    ...buildStats({ installs: [], activity: [], features: [], today: '2026-12-02' }),
  })
}

test('dashboard shell exposes a token form and privacy copy without embedding data', () => {
  const html = dashboardHtml()
  assert.match(html, /输入管理员令牌/)
  assert.match(html, /隐私边界/)
  assert.match(html, /noindex, nofollow/)
  assert.doesNotMatch(html, new RegExp(INSTALL_A))
})

test('worker stores validated events and protects stats behind the admin token', {
  skip: DatabaseSync === undefined ? 'node:sqlite is unavailable' : false,
}, async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../telemetry-worker/schema.sql', import.meta.url), 'utf8'))
  const env = { DB: d1FromSqlite(db), ADMIN_TOKEN: 'test-secret' }

  const send = (date, installId, event, overrides) => handleRequest(
    request('POST', '/v1/events', payload(installId, event, overrides)),
    env,
    new Date(date),
  )

  assert.equal((await send('2026-11-01T08:00:00Z', INSTALL_A, 'plugin_active')).status, 204)
  assert.equal((await send('2026-11-01T08:01:00Z', INSTALL_B, 'plugin_active')).status, 204)
  assert.equal((await send('2026-11-02T08:00:00Z', INSTALL_A, 'board_open')).status, 204)
  assert.equal((await send('2026-11-08T08:00:00Z', INSTALL_A, 'commit_diff')).status, 204)
  assert.equal((await send('2026-11-20T08:00:00Z', INSTALL_B, 'commit_diff', { pluginVersion: '0.3.3' })).status, 204)
  assert.equal((await send('2026-12-01T08:00:00Z', INSTALL_A, 'plugin_active')).status, 204)
  assert.equal((await send('2026-12-01T08:01:00Z', INSTALL_A, 'board_open')).status, 204)

  const invalid = await handleRequest(
    request('POST', '/v1/events', payload(INSTALL_A, 'repo_path')),
    env,
    new Date('2026-12-01T08:00:00Z'),
  )
  assert.equal(invalid.status, 400)
  const tooLarge = await handleRequest(
    request('POST', '/v1/events', { ...payload(INSTALL_A, 'board_open'), junk: 'x'.repeat(3000) }),
    env,
    new Date('2026-12-01T08:00:00Z'),
  )
  assert.equal(tooLarge.status, 413)

  const wrongType = await handleRequest(
    new Request('https://collector.example/v1/events', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify(payload(INSTALL_A, 'board_open')),
    }),
    env,
  )
  assert.equal(wrongType.status, 415)

  const chunked = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('x'.repeat(3000)))
      controller.close()
    },
  })
  const streamed = await handleRequest(
    new Request('https://collector.example/v1/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chunked,
      duplex: 'half',
    }),
    env,
  )
  assert.equal(streamed.status, 413)

  const health = await handleRequest(request('GET', '/healthz'), env)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).ok, true)

  const admin = await handleRequest(request('GET', '/'), env)
  assert.equal(admin.status, 200)
  assert.match(await admin.text(), /dsh-git-activity 使用统计/)

  assert.equal((await handleRequest(request('GET', '/api/stats'), env)).status, 401)
  const wrong = await handleRequest(
    request('GET', '/api/stats', undefined, { authorization: 'Bearer wrong' }), env,
  )
  assert.equal(wrong.status, 401)

  const statsResponse = await handleRequest(
    request('GET', '/api/stats', undefined, { authorization: 'Bearer test-secret' }),
    env,
    new Date('2026-12-02T03:00:00Z'),
  )
  assert.equal(statsResponse.status, 200)
  const stats = (await statsResponse.json()).stats
  assert.equal(stats.totalInstalls, 2)
  assert.equal(stats.active7d, 1)
  assert.equal(stats.active30d, 2)
  assert.equal(stats.engaged30d, 2)
  assert.deepEqual(stats.retention.map(item => item.rate), [50, 50, 100])
  assert.equal(stats.features.find(item => item.name === 'board_open').installs, 1)
  assert.equal(stats.features.find(item => item.name === 'commit_diff').installs, 2)
  assert.equal(stats.features.find(item => item.name === 'plugin_active'), undefined)
  assert.equal(stats.dshVersions[0].version, '0.4.0-rc.1')
  assert.equal(stats.platforms[0].platform, 'darwin')

  const report = await handleRequest(
    request('GET', '/api/report.md', undefined, { authorization: 'Bearer test-secret' }),
    env,
    new Date('2026-12-02T03:00:00Z'),
  )
  assert.equal(report.status, 200)
  assert.match(report.headers.get('content-type'), /text\/markdown/)
  assert.match(await report.text(), /次日回访：50%/)
})
