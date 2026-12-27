/**
 * Cloudflare Worker request handler for dsh-git-activity anonymous telemetry.
 *
 * The ingestion endpoint is deliberately public and accepts only a tiny
 * allowlisted wire format. Reads are protected by ADMIN_TOKEN and never join
 * installs to any identity beyond the random local install id.
 */

import {
  TELEMETRY_SCHEMA_VERSION,
  isTelemetryEvent,
} from '../../telemetry-contract.js'
import { dashboardHtml } from './dashboard.js'
import { appleTouchIconBase64, faviconIcoBase64, faviconSvg } from './favicon.js'
import {
  clearSessionCookie,
  createSession,
  deleteAllSessions,
  deleteCode,
  deleteSession,
  emailConfig,
  getAdminEmail,
  isValidEmail,
  issueCode,
  maskEmail,
  normalizeEmail,
  sendAuthEmail,
  sessionCookie,
  sessionEmail,
  setAdminEmail,
  verifyCode,
} from './auth.js'
import { probeSmtp } from './smtp.js'
import { addDays, assembleStats, renderReport } from './stats.js'

const MAX_BODY_BYTES = 2048
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,39}$/
const PLATFORMS = new Set(['darwin', 'linux', 'win32', 'freebsd', 'openbsd', 'sunos', 'aix'])

class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function securityHeaders(extra = {}) {
  return {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extra,
  }
}

function jsonResponse(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: securityHeaders({
      'content-type': 'application/json; charset=utf-8',
      ...extra,
    }),
  })
}

function textResponse(body, status = 200, contentType = 'text/plain; charset=utf-8', extra = {}) {
  return new Response(body, {
    status,
    headers: securityHeaders({
      'content-type': contentType,
      ...extra,
    }),
  })
}

function htmlResponse(body) {
  return new Response(body, {
    status: 200,
    headers: securityHeaders({
      'content-type': 'text/html; charset=utf-8',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    }),
  })
}

function binaryResponse(base64, contentType) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return new Response(bytes, {
    status: 200,
    headers: securityHeaders({
      'content-type': contentType,
      'cache-control': 'public, max-age=86400',
    }),
  })
}

async function readJsonBody(request) {
  const contentType = request.headers.get('content-type') ?? ''
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json')
  }
  const declared = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, 'TOO_LARGE', 'body is too large')
  }
  if (request.body === null) {
    throw new HttpError(400, 'BAD_JSON', 'body must be valid JSON')
  }
  const reader = request.body.getReader()
  const chunks = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        throw new HttpError(413, 'TOO_LARGE', 'body is too large')
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // A cancelled reader may already be released.
    }
  }
  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  const text = new TextDecoder().decode(bytes)
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(400, 'BAD_JSON', 'body must be valid JSON')
  }
}

function cleanVersion(value) {
  if (value === undefined || value === null || value === '') {
    return null
  }
  if (typeof value !== 'string' || !VERSION_RE.test(value)) return undefined
  return value
}

/** Validate one telemetry record and return only the allowlisted fields. */
export function validateTelemetryPayload(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'payload must be an object' }
  }
  if (raw.v !== TELEMETRY_SCHEMA_VERSION) {
    return { ok: false, error: 'unsupported schema version' }
  }
  if (typeof raw.installId !== 'string' || !UUID_RE.test(raw.installId)) {
    return { ok: false, error: 'installId must be a random UUID' }
  }
  if (!isTelemetryEvent(raw.event)) {
    return { ok: false, error: 'unknown event' }
  }
  if (typeof raw.pluginVersion !== 'string' || !VERSION_RE.test(raw.pluginVersion)) {
    return { ok: false, error: 'pluginVersion is invalid' }
  }
  const dshVersion = cleanVersion(raw.dshVersion)
  if (dshVersion === undefined) {
    return { ok: false, error: 'dshVersion is invalid' }
  }
  const platform = typeof raw.platform === 'string' && PLATFORMS.has(raw.platform)
    ? raw.platform
    : ''
  return {
    ok: true,
    value: {
      installId: raw.installId,
      event: raw.event,
      pluginVersion: raw.pluginVersion,
      dshVersion,
      platform,
    },
  }
}

function utcDay(now) {
  return now.toISOString().slice(0, 10)
}

/** Store one validated event. Only the random install id and coarse metadata land in D1. */
export async function recordEvent(env, payload, now = new Date()) {
  const day = utcDay(now)
  const statements = [env.DB.prepare(`
    INSERT INTO installs (
      install_id, first_seen_day, last_seen_day, last_plugin_version, last_dsh_version, platform
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(install_id) DO UPDATE SET
      last_seen_day = excluded.last_seen_day,
      last_plugin_version = excluded.last_plugin_version,
      last_dsh_version = COALESCE(excluded.last_dsh_version, installs.last_dsh_version),
      platform = CASE WHEN excluded.platform <> '' THEN excluded.platform ELSE installs.platform END
  `).bind(
    payload.installId,
    day,
    day,
    payload.pluginVersion,
    payload.dshVersion,
    payload.platform,
  ), env.DB.prepare(`
    INSERT INTO daily_activity (day, install_id, plugin_version, dsh_version, platform)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(day, install_id) DO UPDATE SET
      plugin_version = excluded.plugin_version,
      dsh_version = COALESCE(excluded.dsh_version, daily_activity.dsh_version),
      platform = CASE WHEN excluded.platform <> '' THEN excluded.platform ELSE daily_activity.platform END
  `).bind(
    day,
    payload.installId,
    payload.pluginVersion,
    payload.dshVersion,
    payload.platform,
  )]

  // The heartbeat is already represented by daily_activity; do not duplicate it.
  if (payload.event !== 'plugin_active') {
    statements.push(env.DB.prepare(`
      INSERT INTO daily_features (day, install_id, feature, count)
      VALUES (?, ?, ?, 1)
      ON CONFLICT(day, install_id, feature) DO UPDATE SET
        count = MIN(count + 1, 1000000)
    `).bind(day, payload.installId, payload.event))
  }
  if (typeof env.DB.batch === 'function') {
    await env.DB.batch(statements)
  } else {
    for (const statement of statements) await statement.run()
  }
}

async function readStats(env, now) {
  const today = utcDay(now)
  const since30 = addDays(today, -29)
  const since7 = addDays(today, -6)
  const retentionDays = [1, 7, 30]
  const retentionQuery = `
    SELECT COUNT(*) AS eligible,
           COALESCE(SUM(CASE WHEN EXISTS (
             SELECT 1 FROM daily_activity a
             WHERE a.install_id = i.install_id
               AND julianday(a.day) - julianday(i.first_seen_day) BETWEEN 1 AND ?
           ) THEN 1 ELSE 0 END), 0) AS retained
    FROM installs i
    WHERE i.first_seen_day <= ?
  `
  const [
    totalRow, active7Row, active30Row, engagedRow, newRow,
    activeByDayResult, newByDayResult, retentionResults,
    featuresResult, versionsResult, dshVersionsResult, platformsResult,
  ] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM installs').first(),
    env.DB.prepare('SELECT COUNT(DISTINCT install_id) AS n FROM daily_activity WHERE day >= ?').bind(since7).first(),
    env.DB.prepare('SELECT COUNT(DISTINCT install_id) AS n FROM daily_activity WHERE day >= ?').bind(since30).first(),
    env.DB.prepare("SELECT COUNT(DISTINCT install_id) AS n FROM daily_features WHERE day >= ? AND feature <> 'plugin_active'").bind(since30).first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM installs WHERE first_seen_day BETWEEN ? AND ?').bind(since7, today).first(),
    env.DB.prepare('SELECT day, COUNT(DISTINCT install_id) AS active FROM daily_activity WHERE day >= ? GROUP BY day ORDER BY day').bind(since30).all(),
    env.DB.prepare('SELECT first_seen_day AS day, COUNT(*) AS newInstalls FROM installs WHERE first_seen_day BETWEEN ? AND ? GROUP BY first_seen_day ORDER BY first_seen_day').bind(since30, today).all(),
    Promise.all(retentionDays.map(days => env.DB.prepare(retentionQuery).bind(days, addDays(today, -days)).first())),
    env.DB.prepare("SELECT feature, COUNT(DISTINCT install_id) AS installs, SUM(count) AS events FROM daily_features WHERE day >= ? AND feature <> 'plugin_active' GROUP BY feature").bind(since30).all(),
    env.DB.prepare(`
      SELECT i.last_plugin_version AS version, COUNT(*) AS installs
      FROM installs i
      JOIN (SELECT DISTINCT install_id FROM daily_activity WHERE day >= ?) a
        ON a.install_id = i.install_id
      GROUP BY i.last_plugin_version
    `).bind(since30).all(),
    env.DB.prepare(`
      SELECT COALESCE(NULLIF(i.last_dsh_version, ''), 'unknown') AS version, COUNT(*) AS installs
      FROM installs i
      JOIN (SELECT DISTINCT install_id FROM daily_activity WHERE day >= ?) a
        ON a.install_id = i.install_id
      GROUP BY COALESCE(NULLIF(i.last_dsh_version, ''), 'unknown')
    `).bind(since30).all(),
    env.DB.prepare(`
      SELECT COALESCE(NULLIF(i.platform, ''), 'unknown') AS platform, COUNT(*) AS installs
      FROM installs i
      JOIN (SELECT DISTINCT install_id FROM daily_activity WHERE day >= ?) a
        ON a.install_id = i.install_id
      GROUP BY COALESCE(NULLIF(i.platform, ''), 'unknown')
    `).bind(since30).all(),
  ])
  return assembleStats({
    today,
    generatedAt: now.toISOString(),
    totalInstalls: Number(totalRow?.n ?? 0),
    active7d: Number(active7Row?.n ?? 0),
    active30d: Number(active30Row?.n ?? 0),
    engaged30d: Number(engagedRow?.n ?? 0),
    newInstalls7d: Number(newRow?.n ?? 0),
    retention: retentionDays.map((days, index) => ({
      days,
      eligible: Number(retentionResults[index]?.eligible ?? 0),
      retained: Number(retentionResults[index]?.retained ?? 0),
    })),
    activeByDay: activeByDayResult.results ?? [],
    newByDay: newByDayResult.results ?? [],
    features: featuresResult.results ?? [],
    versions: versionsResult.results ?? [],
    dshVersions: dshVersionsResult.results ?? [],
    platforms: platformsResult.results ?? [],
  })
}

function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = new TextEncoder().encode(left)
  const b = new TextEncoder().encode(right)
  if (a.length !== b.length) return false
  let diff = 0
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index]
  return diff === 0
}

function authorizedAdmin(request, env) {
  const configured = typeof env.ADMIN_TOKEN === 'string' ? env.ADMIN_TOKEN : ''
  if (configured === '') return false
  const header = request.headers.get('authorization') ?? ''
  if (!header.startsWith('Bearer ')) return false
  return constantTimeEqual(header.slice(7).trim(), configured)
}

async function handleIngest(request, env, now) {
  const raw = await readJsonBody(request)
  const validated = validateTelemetryPayload(raw)
  if (!validated.ok) {
    throw new HttpError(400, 'INVALID_EVENT', validated.error)
  }
  await recordEvent(env, validated.value, now)
  return new Response(null, { status: 204, headers: securityHeaders() })
}

async function handleAuthRequest(request, env, now, deps) {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method.toUpperCase()
  const nowMs = now.getTime()
  const secure = url.protocol === 'https:'
  const sender = typeof deps.sendEmail === 'function' ? deps.sendEmail : sendAuthEmail
  const methodNotAllowed = allow => jsonResponse(
    { ok: false, error: 'method not allowed' }, 405, { allow },
  )
  try {
    if (path === '/api/auth/config') {
      if (method !== 'GET') return methodNotAllowed('GET')
      const adminEmail = await getAdminEmail(env)
      return jsonResponse({
        ok: true,
        auth: {
          emailLoginEnabled: emailConfig(env) !== null && adminEmail !== '',
          adminEmailHint: maskEmail(adminEmail),
          tokenLoginEnabled: typeof env.ADMIN_TOKEN === 'string' && env.ADMIN_TOKEN !== '',
        },
      })
    }
    if (path === '/api/auth/smtp-probe') {
      if (method !== 'GET') return methodNotAllowed('GET')
      if (!authorizedAdmin(request, env)) {
        return jsonResponse({ ok: false, error: 'unauthorized' }, 401)
      }
      try {
        const configuredPort = Number.parseInt(String(env.SMTP_PORT ?? ''), 10)
        const port = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535
          ? configuredPort : 465
        const result = await probeSmtp({
          host: typeof env.SMTP_HOST === 'string' && env.SMTP_HOST.trim() !== ''
            ? env.SMTP_HOST.trim()
            : 'smtp.qq.com',
          port,
          timeoutMs: 15000,
        })
        return jsonResponse({ ok: true, ...result })
      } catch (error) {
        console.error('telemetry smtp probe failed:', error instanceof Error ? error.message : 'unknown error')
        return jsonResponse({
          ok: false,
          error: 'SMTP_PROBE_FAILED',
          message: error instanceof Error ? error.message : 'unknown error',
        }, 502)
      }
    }
    if (path === '/api/auth/request-login') {
      if (method !== 'POST') return methodNotAllowed('POST')
      const adminEmail = await getAdminEmail(env)
      if (adminEmail === '' || emailConfig(env) === null) {
        return jsonResponse({ ok: false, error: 'EMAIL_LOGIN_UNAVAILABLE' }, 503)
      }
      const issued = await issueCode(env, adminEmail, 'login', nowMs)
      if (!issued.ok) {
        return jsonResponse({ ok: false, error: 'RATE_LIMITED', retryAfter: issued.retryAfter }, 429)
      }
      try {
        await sender(env, {
          to: adminEmail,
          subject: 'dsh-git-activity 看板登录验证码',
          text: `你的看板登录验证码是 ${issued.code}，10 分钟内有效。\n如果不是你在登录，请忽略这封邮件。`,
        })
      } catch (error) {
        await deleteCode(env, adminEmail, 'login')
        console.error('telemetry login email failed:', error instanceof Error ? error.message : 'unknown error')
        return jsonResponse({ ok: false, error: 'EMAIL_SEND_FAILED' }, 502)
      }
      return jsonResponse({ ok: true, sent: true })
    }
    if (path === '/api/auth/verify-login') {
      if (method !== 'POST') return methodNotAllowed('POST')
      const body = await readJsonBody(request)
      const code = body !== null && typeof body === 'object' ? body.code : undefined
      const adminEmail = await getAdminEmail(env)
      if (adminEmail === '') {
        return jsonResponse({ ok: false, error: 'EMAIL_LOGIN_UNAVAILABLE' }, 503)
      }
      const verified = await verifyCode(env, adminEmail, 'login', typeof code === 'string' ? code : '', nowMs)
      if (!verified) return jsonResponse({ ok: false, error: 'INVALID_CODE' }, 400)
      const session = await createSession(env, adminEmail, nowMs)
      return jsonResponse(
        { ok: true, email: maskEmail(adminEmail) },
        200,
        { 'set-cookie': sessionCookie(session.token, secure) },
      )
    }
    if (path === '/api/auth/logout') {
      if (method !== 'POST') return methodNotAllowed('POST')
      await deleteSession(request, env)
      return jsonResponse({ ok: true }, 200, { 'set-cookie': clearSessionCookie(secure) })
    }
    if (path === '/api/auth/change-email/request') {
      if (method !== 'POST') return methodNotAllowed('POST')
      const current = await sessionEmail(request, env, nowMs)
      if (current === null) return jsonResponse({ ok: false, error: 'unauthorized' }, 401)
      if (emailConfig(env) === null) {
        return jsonResponse({ ok: false, error: 'EMAIL_LOGIN_UNAVAILABLE' }, 503)
      }
      const body = await readJsonBody(request)
      const newEmail = normalizeEmail(body !== null && typeof body === 'object' ? body.newEmail : '')
      if (!isValidEmail(newEmail)) return jsonResponse({ ok: false, error: 'INVALID_EMAIL' }, 400)
      if (newEmail === current) return jsonResponse({ ok: false, error: 'SAME_EMAIL' }, 400)
      const issued = await issueCode(env, newEmail, 'change_email', nowMs)
      if (!issued.ok) {
        return jsonResponse({ ok: false, error: 'RATE_LIMITED', retryAfter: issued.retryAfter }, 429)
      }
      try {
        await sender(env, {
          to: newEmail,
          subject: 'dsh-git-activity 更换管理员邮箱验证码',
          text: `你正在把 dsh-git-activity 看板管理员邮箱更换为 ${newEmail}。\n验证码：${issued.code}，10 分钟内有效。\n如果这不是你的操作，请忽略这封邮件。`,
        })
      } catch (error) {
        await deleteCode(env, newEmail, 'change_email')
        console.error('telemetry email-change mail failed:', error instanceof Error ? error.message : 'unknown error')
        return jsonResponse({ ok: false, error: 'EMAIL_SEND_FAILED' }, 502)
      }
      return jsonResponse({ ok: true, sent: true })
    }
    if (path === '/api/auth/change-email/verify') {
      if (method !== 'POST') return methodNotAllowed('POST')
      const current = await sessionEmail(request, env, nowMs)
      if (current === null) return jsonResponse({ ok: false, error: 'unauthorized' }, 401)
      const body = await readJsonBody(request)
      const newEmail = normalizeEmail(body !== null && typeof body === 'object' ? body.newEmail : '')
      const code = body !== null && typeof body === 'object' ? body.code : undefined
      if (!isValidEmail(newEmail)) return jsonResponse({ ok: false, error: 'INVALID_EMAIL' }, 400)
      const verified = await verifyCode(
        env, newEmail, 'change_email', typeof code === 'string' ? code : '', nowMs,
      )
      if (!verified) return jsonResponse({ ok: false, error: 'INVALID_CODE' }, 400)
      await setAdminEmail(env, newEmail, nowMs)
      await deleteAllSessions(env)
      return jsonResponse(
        { ok: true, reloginRequired: true, email: maskEmail(newEmail) },
        200,
        { 'set-cookie': clearSessionCookie(secure) },
      )
    }
    return jsonResponse({ ok: false, error: 'not found' }, 404)
  } catch (error) {
    if (error instanceof HttpError) {
      return jsonResponse({ ok: false, error: error.code, message: error.message }, error.status)
    }
    console.error('telemetry auth failed:', error instanceof Error ? error.message : 'unknown error')
    return jsonResponse({ ok: false, error: 'INTERNAL' }, 500)
  }
}

/**
 * Route one request.
 * @param {Request} request
 * @param {{ DB: D1Database, ADMIN_TOKEN?: string }} env
 * @param {Date} [now] Injectable clock for tests/local previews.
 * @param {{ sendEmail?: Function }} [deps] Injectable email sender for tests.
 */
export async function handleRequest(request, env, now = new Date(), deps = {}) {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method.toUpperCase()

  if (path === '/healthz') {
    if (method !== 'GET') return jsonResponse({ ok: false, error: 'method not allowed' }, 405, { allow: 'GET' })
    return jsonResponse({ ok: true, service: 'dsh-git-activity-telemetry' })
  }
  if (path === '/favicon.svg' || path === '/favicon.ico'
    || path === '/apple-touch-icon.png' || path === '/robots.txt') {
    if (method !== 'GET' && method !== 'HEAD') {
      return textResponse('method not allowed', 405, 'text/plain; charset=utf-8', { allow: 'GET, HEAD' })
    }
    if (path === '/favicon.svg') {
      return textResponse(faviconSvg, 200, 'image/svg+xml; charset=utf-8', {
        'cache-control': 'public, max-age=86400',
      })
    }
    if (path === '/favicon.ico') return binaryResponse(faviconIcoBase64, 'image/x-icon')
    if (path === '/apple-touch-icon.png') return binaryResponse(appleTouchIconBase64, 'image/png')
    return textResponse('User-agent: *\nDisallow: /\n', 200, 'text/plain; charset=utf-8', {
      'cache-control': 'public, max-age=86400',
    })
  }
  if (path === '/v1/events') {
    if (method !== 'POST') return jsonResponse({ ok: false, error: 'method not allowed' }, 405, { allow: 'POST' })
    try {
      return await handleIngest(request, env, now)
    } catch (error) {
      if (error instanceof HttpError) {
        return jsonResponse({ ok: false, error: error.code, message: error.message }, error.status)
      }
      console.error('telemetry ingest failed:', error instanceof Error ? error.message : 'unknown error')
      return jsonResponse({ ok: false, error: 'INTERNAL' }, 500)
    }
  }
  if (path === '/' || path === '/admin') {
    if (method !== 'GET') return textResponse('method not allowed', 405, 'text/plain; charset=utf-8', { allow: 'GET' })
    return htmlResponse(dashboardHtml())
  }
  if (path.startsWith('/api/auth/')) {
    return handleAuthRequest(request, env, now, deps)
  }
  if (path === '/api/stats' || path === '/api/report.md') {
    if (method !== 'GET') return jsonResponse({ ok: false, error: 'method not allowed' }, 405, { allow: 'GET' })
    try {
      const tokenEnabled = typeof env.ADMIN_TOKEN === 'string' && env.ADMIN_TOKEN !== ''
      const adminEmail = await getAdminEmail(env)
      if (!tokenEnabled && adminEmail === '') {
        return jsonResponse({ ok: false, error: 'admin authentication is not configured' }, 503)
      }
      const authorized = (tokenEnabled && authorizedAdmin(request, env))
        || (await sessionEmail(request, env, now.getTime())) !== null
      if (!authorized) {
        return jsonResponse(
          { ok: false, error: 'unauthorized' },
          401,
          { 'www-authenticate': 'Bearer realm="dsh-git-activity-telemetry"' },
        )
      }
      const stats = await readStats(env, now)
      if (path === '/api/report.md') {
        return textResponse(renderReport(stats), 200, 'text/markdown; charset=utf-8')
      }
      return jsonResponse({ ok: true, stats })
    } catch (error) {
      console.error('telemetry read failed:', error instanceof Error ? error.message : 'unknown error')
      return jsonResponse({ ok: false, error: 'INTERNAL' }, 500)
    }
  }
  return jsonResponse({ ok: false, error: 'not found' }, 404)
}
