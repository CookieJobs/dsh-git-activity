/**
 * Passwordless admin authentication for the private telemetry dashboard.
 *
 * One configured admin email receives a short-lived one-time code. The code
 * and session tokens are stored only as SHA-256 hashes in D1. A signed-in
 * session can request a code sent to a NEW email address; verifying that code
 * updates the admin email and invalidates every existing session.
 *
 * The ADMIN_TOKEN bearer path stays available for automation and as a
 * break-glass fallback when an email provider is not configured yet.
 */

import { sendSmtpMail } from './smtp.js'

export const SESSION_COOKIE = 'ga_admin_session'
const SESSION_TTL_MS = 30 * 86_400_000
const CODE_TTL_MS = 10 * 60_000
const RESEND_COOLDOWN_MS = 30_000
const MAX_CODE_ATTEMPTS = 5
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

export function isValidEmail(value) {
  return typeof value === 'string' && value.length <= 254 && EMAIL_RE.test(value)
}

export function maskEmail(value) {
  const email = normalizeEmail(value)
  const at = email.indexOf('@')
  if (at <= 0) return ''
  const local = email.slice(0, at)
  const domain = email.slice(at + 1)
  return `${local.slice(0, 1)}***@${domain}`
}

function encoder() {
  return new TextEncoder()
}

function hex(bytes) {
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

async function sha256(value) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder().encode(String(value)))
  return hex(new Uint8Array(digest))
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength)
  globalThis.crypto.getRandomValues(bytes)
  return hex(bytes)
}

function randomCode() {
  const bytes = new Uint8Array(4)
  globalThis.crypto.getRandomValues(bytes)
  const value = ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3]
  return String(value % 1_000_000).padStart(6, '0')
}

function parseCookies(header) {
  const cookies = new Map()
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    try {
      cookies.set(name, decodeURIComponent(value))
    } catch {
      cookies.set(name, value)
    }
  }
  return cookies
}

export function sessionTokenFromRequest(request) {
  return parseCookies(request.headers.get('cookie')).get(SESSION_COOKIE) ?? ''
}

export function sessionCookie(token, secure = true) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? '; Secure' : ''}`
}

export function clearSessionCookie(secure = true) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
}

/** Provider config for outbound transactional email. Returns null when disabled. */
export function emailConfig(env) {
  const provider = typeof env.EMAIL_PROVIDER === 'string' ? env.EMAIL_PROVIDER.trim().toLowerCase() : ''
  const from = typeof env.EMAIL_FROM === 'string' ? env.EMAIL_FROM.trim() : ''
  if (!isValidEmail(from)) return null
  if (provider === 'smtp') {
    const authCode = typeof env.SMTP_AUTH_CODE === 'string' ? env.SMTP_AUTH_CODE.trim() : ''
    if (authCode === '') return null
    const username = typeof env.SMTP_USER === 'string' && env.SMTP_USER.trim() !== ''
      ? env.SMTP_USER.trim()
      : from
    const parsedPort = Number.parseInt(String(env.SMTP_PORT ?? ''), 10)
    return {
      provider: 'smtp',
      from,
      username,
      authCode,
      host: typeof env.SMTP_HOST === 'string' && env.SMTP_HOST.trim() !== ''
        ? env.SMTP_HOST.trim()
        : 'smtp.qq.com',
      port: Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 465,
    }
  }
  if (provider === 'resend' && typeof env.RESEND_API_KEY === 'string' && env.RESEND_API_KEY !== '') {
    return { provider: 'resend', from, apiKey: env.RESEND_API_KEY }
  }
  if (provider === 'brevo' && typeof env.BREVO_API_KEY === 'string' && env.BREVO_API_KEY !== '') {
    return { provider: 'brevo', from, apiKey: env.BREVO_API_KEY }
  }
  return null
}

/** Send one plain-text email through the configured provider. */
export async function sendAuthEmail(env, message, fetchImpl = globalThis.fetch) {
  const config = emailConfig(env)
  if (config === null) throw new Error('email provider is not configured')
  if (!isValidEmail(normalizeEmail(message.to))) throw new Error('email recipient is invalid')
  let response
  if (config.provider === 'smtp') {
    await sendSmtpMail({
      host: config.host,
      port: config.port,
      username: config.username,
      password: config.authCode,
      from: config.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
    })
    return true
  }
  if (config.provider === 'resend') {
    response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: config.from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
      }),
    })
  } else {
    response = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': config.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sender: {
          email: config.from,
          name: typeof env.EMAIL_FROM_NAME === 'string' && env.EMAIL_FROM_NAME !== ''
            ? env.EMAIL_FROM_NAME
            : 'dsh-git-activity',
        },
        to: [{ email: message.to }],
        subject: message.subject,
        textContent: message.text,
      }),
    })
  }
  if (response.ok !== true) {
    throw new Error(`email provider returned HTTP ${response.status}`)
  }
  return true
}

export async function getAdminEmail(env) {
  const stored = await env.DB.prepare("SELECT value FROM settings WHERE key = 'admin_email'").first()
  if (typeof stored?.value === 'string' && stored.value !== '') return normalizeEmail(stored.value)
  return normalizeEmail(env.ADMIN_EMAIL)
}

export async function setAdminEmail(env, email, nowMs = Date.now()) {
  await env.DB.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES ('admin_email', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).bind(normalizeEmail(email), new Date(nowMs).toISOString()).run()
}

export async function issueCode(env, email, purpose, nowMs) {
  const recent = await env.DB.prepare(`
    SELECT created_at FROM auth_codes
    WHERE email = ? AND purpose = ?
    ORDER BY created_at DESC LIMIT 1
  `).bind(email, purpose).first()
  if (recent !== null && recent !== undefined && nowMs - Number(recent.created_at) < RESEND_COOLDOWN_MS) {
    return {
      ok: false,
      retryAfter: Math.ceil((RESEND_COOLDOWN_MS - (nowMs - Number(recent.created_at))) / 1000),
    }
  }
  const code = randomCode()
  const codeHash = await sha256(code)
  const id = randomHex(16)
  const statements = [
    env.DB.prepare('DELETE FROM auth_codes WHERE expires_at <= ?').bind(nowMs),
    env.DB.prepare('DELETE FROM auth_codes WHERE email = ? AND purpose = ?').bind(email, purpose),
    env.DB.prepare(`
      INSERT INTO auth_codes (id, email, purpose, code_hash, created_at, expires_at, attempts)
      VALUES (?, ?, ?, ?, ?, ?, 0)
    `).bind(id, email, purpose, codeHash, nowMs, nowMs + CODE_TTL_MS),
  ]
  if (typeof env.DB.batch === 'function') await env.DB.batch(statements)
  else for (const statement of statements) await statement.run()
  return { ok: true, code }
}

export async function deleteCode(env, email, purpose) {
  await env.DB.prepare('DELETE FROM auth_codes WHERE email = ? AND purpose = ?').bind(email, purpose).run()
}

export async function verifyCode(env, email, purpose, code, nowMs) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) return false
  const row = await env.DB.prepare(`
    SELECT id, code_hash, expires_at, attempts FROM auth_codes
    WHERE email = ? AND purpose = ?
    ORDER BY created_at DESC LIMIT 1
  `).bind(email, purpose).first()
  if (row === null || row === undefined) return false
  if (Number(row.expires_at) <= nowMs || Number(row.attempts) >= MAX_CODE_ATTEMPTS) {
    await env.DB.prepare('DELETE FROM auth_codes WHERE id = ?').bind(row.id).run()
    return false
  }
  return sha256(code.trim()).then(async hash => {
    if (hash !== row.code_hash) {
      const attempts = Number(row.attempts) + 1
      if (attempts >= MAX_CODE_ATTEMPTS) {
        await env.DB.prepare('DELETE FROM auth_codes WHERE id = ?').bind(row.id).run()
      } else {
        await env.DB.prepare('UPDATE auth_codes SET attempts = ? WHERE id = ?').bind(attempts, row.id).run()
      }
      return false
    }
    await env.DB.prepare('DELETE FROM auth_codes WHERE email = ? AND purpose = ?').bind(email, purpose).run()
    return true
  })
}

export async function createSession(env, email, nowMs) {
  const token = randomHex(32)
  const tokenHash = await sha256(token)
  const expiresAt = nowMs + SESSION_TTL_MS
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(nowMs).run()
  await env.DB.prepare(`
    INSERT INTO sessions (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)
  `).bind(tokenHash, email, nowMs, expiresAt).run()
  return { token, expiresAt }
}

export async function sessionEmail(request, env, nowMs) {
  const token = sessionTokenFromRequest(request)
  if (token === '') return null
  const tokenHash = await sha256(token)
  const row = await env.DB.prepare('SELECT email, expires_at FROM sessions WHERE token_hash = ?').bind(tokenHash).first()
  if (row === null || row === undefined || Number(row.expires_at) <= nowMs) return null
  const adminEmail = await getAdminEmail(env)
  if (adminEmail === '' || normalizeEmail(row.email) !== adminEmail) return null
  return row.email
}

export async function deleteSession(request, env) {
  const token = sessionTokenFromRequest(request)
  if (token === '') return
  const tokenHash = await sha256(token)
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run()
}

export async function deleteAllSessions(env) {
  await env.DB.prepare('DELETE FROM sessions').run()
}

export { RESEND_COOLDOWN_MS }
