import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { handleRequest, validateTelemetryPayload } from '../telemetry-worker/src/app.js'
import { emailConfig, sendAuthEmail } from '../telemetry-worker/src/auth.js'
import { dashboardHtml } from '../telemetry-worker/src/dashboard.js'
import { probeSmtp, sendSmtpMail, smtpInternals } from '../telemetry-worker/src/smtp.js'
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
  assert.match(buildMarkdown(), /还没有收到匿名安装事件/)
})

function buildMarkdown() {
  return renderReport({
    ...buildStats({ installs: [], activity: [], features: [], today: '2026-12-02' }),
  })
}

test('dashboard shell exposes email login, a token fallback and privacy copy without embedding data', () => {
  const html = dashboardHtml()
  assert.match(html, /管理员登录/)
  assert.match(html, /发送登录验证码/)
  assert.match(html, /使用管理员令牌登录/)
  assert.match(html, /隐私边界/)
  assert.match(html, /noindex, nofollow/)
  assert.match(html, /id="chartTooltip"/)
  assert.match(html, /悬停或点按柱子看数值/)
  assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/)
  assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/)
  assert.doesNotMatch(html, new RegExp(INSTALL_A))
})

test('dashboard icons and robots.txt are served with cacheable static responses', async () => {
  const svg = await handleRequest(request('GET', '/favicon.svg'), {})
  assert.equal(svg.status, 200)
  assert.equal(svg.headers.get('content-type'), 'image/svg+xml; charset=utf-8')
  assert.equal(svg.headers.get('cache-control'), 'public, max-age=86400')
  assert.match(await svg.text(), /^<svg[^>]+viewBox="0 0 64 64"/)

  const ico = await handleRequest(request('GET', '/favicon.ico'), {})
  assert.equal(ico.status, 200)
  assert.equal(ico.headers.get('content-type'), 'image/x-icon')
  const icoBytes = new Uint8Array(await ico.arrayBuffer())
  assert.deepEqual([...icoBytes.slice(0, 4)], [0, 0, 1, 0])

  const touch = await handleRequest(request('GET', '/apple-touch-icon.png'), {})
  assert.equal(touch.status, 200)
  assert.equal(touch.headers.get('content-type'), 'image/png')
  const pngBytes = new Uint8Array(await touch.arrayBuffer())
  assert.deepEqual([...pngBytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])

  const robots = await handleRequest(request('GET', '/robots.txt'), {})
  assert.equal(robots.status, 200)
  assert.match(await robots.text(), /User-agent: \*\nDisallow: \//)

  const rejected = await handleRequest(request('POST', '/favicon.svg'), {})
  assert.equal(rejected.status, 405)
  assert.equal(rejected.headers.get('allow'), 'GET, HEAD')
})

test('embedded dashboard script keeps its six-digit code checks after template evaluation', () => {
  const html = dashboardHtml()
  assert.equal((html.match(/\/\^\[0-9\]\{6\}\$\/\.test\(code\)/g) ?? []).length, 2)
  assert.doesNotMatch(html, /\/\^d\{6\}\$\/\.test\(code\)/)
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

test('email login codes authenticate the dashboard and changing email requires a verified new address', {
  skip: DatabaseSync === undefined ? 'node:sqlite is unavailable' : false,
}, async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../telemetry-worker/schema.sql', import.meta.url), 'utf8'))
  const env = {
    DB: d1FromSqlite(db),
    ADMIN_TOKEN: 'test-secret',
    ADMIN_EMAIL: '731226012@qq.com',
    EMAIL_PROVIDER: 'resend',
    RESEND_API_KEY: 're_test_key',
    EMAIL_FROM: 'sender@example.com',
  }
  const sent = []
  const deps = {
    sendEmail: async (_env, message) => {
      sent.push(message)
      return true
    },
  }

  async function call(method, path, body, headers = {}) {
    return handleRequest(
      request(method, path, body, headers),
      env,
      new Date('2026-12-27T10:00:00Z'),
      deps,
    )
  }
  function codeFrom(message) {
    const match = /\b(\d{6})\b/.exec(message.text)
    assert.ok(match, 'email contains a six-digit code')
    return match[1]
  }

  const config = await call('GET', '/api/auth/config')
  const authConfig = (await config.json()).auth
  assert.equal(authConfig.emailLoginEnabled, true)
  assert.equal(authConfig.adminEmailHint, '7***@qq.com')
  assert.equal(authConfig.tokenLoginEnabled, true)

  const requested = await call('POST', '/api/auth/request-login', {})
  assert.equal(requested.status, 200)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, '731226012@qq.com')
  const loginCode = codeFrom(sent[0])

  const rateLimited = await call('POST', '/api/auth/request-login', {})
  assert.equal(rateLimited.status, 429)
  assert.ok((await rateLimited.json()).retryAfter > 0)

  const wrong = await call('POST', '/api/auth/verify-login', { code: '000000' === loginCode ? '111111' : '000000' })
  assert.equal(wrong.status, 400)

  const verified = await call('POST', '/api/auth/verify-login', { code: loginCode })
  assert.equal(verified.status, 200)
  const setCookie = verified.headers.get('set-cookie')
  assert.match(setCookie, /^ga_admin_session=/)
  assert.match(setCookie, /HttpOnly/)
  const cookie = setCookie.split(';')[0]
  const reused = await call('POST', '/api/auth/verify-login', { code: loginCode })
  assert.equal(reused.status, 400)

  const statsWithCookie = await call('GET', '/api/stats', undefined, { cookie })
  assert.equal(statsWithCookie.status, 200)
  const reportWithCookie = await call('GET', '/api/report.md', undefined, { cookie })
  assert.equal(reportWithCookie.status, 200)

  const unauthenticatedChange = await call('POST', '/api/auth/change-email/request', { newEmail: 'new@example.com' })
  assert.equal(unauthenticatedChange.status, 401)
  const changeRequested = await call('POST', '/api/auth/change-email/request', { newEmail: 'new@example.com' }, { cookie })
  assert.equal(changeRequested.status, 200)
  assert.equal(sent[1].to, 'new@example.com')
  const changeCode = codeFrom(sent[1])

  const changed = await call('POST', '/api/auth/change-email/verify', {
    newEmail: 'new@example.com', code: changeCode,
  }, { cookie })
  assert.equal(changed.status, 200)
  assert.equal((await changed.json()).reloginRequired, true)
  assert.equal((await call('GET', '/api/stats', undefined, { cookie })).status, 401)

  const newConfig = (await (await call('GET', '/api/auth/config')).json()).auth
  assert.equal(newConfig.adminEmailHint, 'n***@example.com')
  const loginAgain = await call('POST', '/api/auth/request-login', {})
  assert.equal(loginAgain.status, 200)
  assert.equal(sent[2].to, 'new@example.com')
  const verifiedAgain = await call('POST', '/api/auth/verify-login', { code: codeFrom(sent[2]) })
  const newCookie = verifiedAgain.headers.get('set-cookie').split(';')[0]
  assert.equal((await call('GET', '/api/stats', undefined, { cookie: newCookie })).status, 200)

  const logout = await call('POST', '/api/auth/logout', undefined, { cookie: newCookie })
  assert.equal(logout.status, 200)
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/)
  assert.equal((await call('GET', '/api/stats', undefined, { cookie: newCookie })).status, 401)
})

test('email provider configuration sends the expected Resend or Brevo payload', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200 }
  }
  await sendAuthEmail({
    EMAIL_PROVIDER: 'resend',
    RESEND_API_KEY: 're_test',
    EMAIL_FROM: 'sender@example.com',
  }, { to: 'admin@example.com', subject: 'Subject', text: 'Body' }, fakeFetch)
  assert.equal(calls[0].url, 'https://api.resend.com/emails')
  assert.equal(calls[0].init.headers.authorization, 'Bearer re_test')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    from: 'sender@example.com',
    to: ['admin@example.com'],
    subject: 'Subject',
    text: 'Body',
  })

  await sendAuthEmail({
    EMAIL_PROVIDER: 'brevo',
    BREVO_API_KEY: 'brevo_test',
    EMAIL_FROM: 'sender@example.com',
    EMAIL_FROM_NAME: 'DSH',
  }, { to: 'admin@example.com', subject: 'Subject', text: 'Body' }, fakeFetch)
  assert.equal(calls[1].url, 'https://api.brevo.com/v3/smtp/email')
  assert.equal(calls[1].init.headers['api-key'], 'brevo_test')
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    sender: { email: 'sender@example.com', name: 'DSH' },
    to: [{ email: 'admin@example.com' }],
    subject: 'Subject',
    textContent: 'Body',
  })
})

function smtpFakeSocket() {
  const commands = []
  let controller
  let stage = 'greeting'
  const encoder = new TextEncoder()
  const socket = {
    opened: Promise.resolve(),
    closed: Promise.resolve(),
    readable: new ReadableStream({
      start(value) {
        controller = value
        controller.enqueue(encoder.encode('220 smtp.test ESMTP\r\n'))
      },
    }),
    writable: new WritableStream({
      write(chunk) {
        const text = new TextDecoder().decode(chunk)
        commands.push(text)
        const send = line => controller.enqueue(encoder.encode(`${line}\r\n`))
        if (text.startsWith('EHLO ')) {
          controller.enqueue(encoder.encode('250-smtp.test\r\n250 AUTH LOGIN\r\n'))
        } else if (text.startsWith('AUTH LOGIN')) {
          stage = 'username'
          send('334 VXNlcm5hbWU6')
        } else if (stage === 'username') {
          stage = 'password'
          send('334 UGFzc3dvcmQ6')
        } else if (stage === 'password') {
          stage = 'authenticated'
          send('235 2.7.0 Authentication successful')
        } else if (text.startsWith('MAIL FROM:')) {
          send('250 OK')
        } else if (text.startsWith('RCPT TO:')) {
          send('250 OK')
        } else if (text.startsWith('DATA')) {
          stage = 'data'
          send('354 End data with <CR><LF>.<CR><LF>')
        } else if (stage === 'data' && text.endsWith('\r\n.\r\n')) {
          stage = 'sent'
          send('250 2.0.0 queued')
        } else if (text.startsWith('QUIT')) {
          send('221 Bye')
        } else {
          send('250 OK')
        }
      },
    }),
    close() {
      try { controller.close() } catch { /* already closed */ }
      return Promise.resolve()
    },
  }
  return { socket, commands }
}

test('self-hosted SMTP client speaks implicit TLS, AUTH LOGIN and DATA to smtp.qq.com', async () => {
  const fake = smtpFakeSocket()
  let connection
  const connectImpl = (address, options) => {
    connection = { address, options }
    return fake.socket
  }
  const config = emailConfig({
    EMAIL_PROVIDER: 'smtp',
    EMAIL_FROM: '731226012@qq.com',
    SMTP_AUTH_CODE: 'auth-code',
  })
  assert.equal(config.provider, 'smtp')
  assert.equal(config.host, 'smtp.qq.com')
  assert.equal(config.port, 465)
  assert.equal(config.username, '731226012@qq.com')

  const result = await sendSmtpMail({
    host: config.host,
    port: config.port,
    username: config.username,
    password: config.authCode,
    from: config.from,
    to: '731226012@qq.com',
    subject: '看板登录验证码',
    text: '你的验证码是 123456',
    connectImpl,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(connection, {
    address: { hostname: 'smtp.qq.com', port: 465 },
    options: { secureTransport: 'on' },
  })
  assert.ok(fake.commands.some(line => line === 'MAIL FROM:<731226012@qq.com>\r\n'))
  assert.ok(fake.commands.some(line => line === 'RCPT TO:<731226012@qq.com>\r\n'))
  assert.ok(fake.commands.some(line => line.endsWith('\r\n.\r\n')))
  assert.equal(smtpInternals.addressOf('DSH <sender@example.com>'), 'sender@example.com')
  assert.equal(smtpInternals.dotStuff('.first\r\n. second').startsWith('..first'), true)
})

test('SMTP connectivity probe reads greeting and EHLO without credentials', async () => {
  const fake = smtpFakeSocket()
  const result = await probeSmtp({ connectImpl: () => fake.socket })
  assert.match(result.greeting, /220 smtp.test/)
  assert.equal(result.port, 465)
  assert.equal(fake.commands.some(line => line.startsWith('AUTH')), false)
})
