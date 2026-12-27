/**
 * Tiny SMTP client built on Cloudflare's outbound TCP sockets runtime API.
 *
 * This is used for QQ Mail (smtp.qq.com:465, implicit TLS, AUTH LOGIN). It has
 * no npm dependencies on purpose: the Worker bundles only this module and the
 * runtime-provided `cloudflare:sockets` module.
 */

const DEFAULT_TIMEOUT_MS = 20_000
const CRLF = '\r\n'

function cleanHeader(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
}

function addressOf(value) {
  const text = cleanHeader(value)
  const match = /<([^<>]+)>/.exec(text)
  return (match === null ? text : match[1]).trim()
}

function base64(text) {
  const bytes = new TextEncoder().encode(String(text))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return globalThis.btoa(binary)
}

function wrapBase64(text, width = 76) {
  const parts = []
  for (let index = 0; index < text.length; index += width) {
    parts.push(text.slice(index, index + width))
  }
  return parts.join(CRLF)
}

function randomId() {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function buildMessage({ from, to, subject, text }) {
  const fromAddress = addressOf(from)
  const domain = fromAddress.includes('@') ? fromAddress.slice(fromAddress.indexOf('@') + 1) : 'localhost'
  const encodedSubject = `=?UTF-8?B?${base64(cleanHeader(subject))}?=`
  return [
    `From: ${cleanHeader(from)}`,
    `To: ${cleanHeader(to)}`,
    `Subject: ${encodedSubject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomId()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(base64(text)),
  ].join(CRLF)
}

function dotStuff(message) {
  return message
    .split(CRLF)
    .map(line => (line.startsWith('.') ? `.${line}` : line))
    .join(CRLF)
}

async function defaultConnect(address, options) {
  const { connect } = await import('cloudflare:sockets')
  return connect(address, options)
}

async function openSession({ host, port, timeoutMs, connectImpl }) {
  const connector = typeof connectImpl === 'function' ? connectImpl : defaultConnect
  const socket = await connector(
    { hostname: host, port },
    { secureTransport: 'on' },
  )
  if (socket === null || socket === undefined
    || socket.readable === null || socket.readable === undefined
    || socket.writable === null || socket.writable === undefined) {
    throw new Error('SMTP socket did not expose readable/writable streams')
  }
  const encoder = new TextEncoder()
  const reader = socket.readable.getReader()
  const writer = socket.writable.getWriter()
  const decoder = new TextDecoder()
  let buffer = ''
  let timer
  let timeoutReject
  const timeout = new Promise((_resolve, reject) => {
    timeoutReject = reject
    timer = setTimeout(() => {
      try { socket.close() } catch { /* already closed */ }
      reject(new Error('SMTP timeout'))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
  })

  async function readResponse() {
    const lines = []
    while (true) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) {
        const { done, value } = await Promise.race([reader.read(), timeout])
        if (done) throw new Error('SMTP connection closed')
        buffer += decoder.decode(value, { stream: true })
        continue
      }
      let line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      lines.push(line)
      if (line.length < 4 || line[3] !== '-') {
        return { code: Number(line.slice(0, 3)), lines }
      }
    }
  }

  async function command(line, expected, label) {
    await Promise.race([writer.write(encoder.encode(`${line}${CRLF}`)), timeout])
    const response = await readResponse()
    if (!expected.includes(response.code)) {
      throw new Error(`SMTP ${label} failed (${response.code})`)
    }
    return response
  }

  async function close() {
    clearTimeout(timer)
    try { reader.releaseLock() } catch { /* ignore */ }
    try { writer.releaseLock() } catch { /* ignore */ }
    try { await socket.close() } catch { /* ignore */ }
  }

  return { socket, reader, writer, encoder, timeout, command, readResponse, close }
}

/**
 * Read the SMTP greeting and EHLO extension list without authenticating.
 * Used by an admin-only connectivity probe.
 */
export async function probeSmtp({
  host = 'smtp.qq.com',
  port = 465,
  timeoutMs = 15_000,
  connectImpl,
} = {}) {
  let session
  try {
    session = await openSession({ host, port, timeoutMs, connectImpl })
    await Promise.race([session.socket.opened, session.timeout])
    const greeting = await session.readResponse()
    if (greeting.code !== 220) throw new Error(`SMTP greeting failed (${greeting.code})`)
    await session.command('EHLO dsh-git-activity.pages.dev', [250], 'EHLO')
    return { greeting: greeting.lines.join(' '), port }
  } finally {
    if (session !== undefined) await session.close()
  }
}

/**
 * Send one plain-text message via implicit-TLS SMTP with AUTH LOGIN.
 * Throws on connection/auth/protocol errors without including credentials.
 */
export async function sendSmtpMail({
  host = 'smtp.qq.com',
  port = 465,
  username,
  password,
  from,
  to,
  subject,
  text,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  connectImpl,
}) {
  const fromAddress = addressOf(from)
  const toAddress = addressOf(to)
  if (!fromAddress.includes('@') || !toAddress.includes('@')) {
    throw new Error('SMTP sender and recipient must be email addresses')
  }
  const message = buildMessage({ from, to, subject, text })
  const wire = `${dotStuff(message)}${CRLF}.${CRLF}`
  let session
  try {
    session = await openSession({ host, port, timeoutMs, connectImpl })
    await Promise.race([session.socket.opened, session.timeout])
    const greeting = await session.readResponse()
    if (greeting.code !== 220) throw new Error(`SMTP greeting failed (${greeting.code})`)
    await session.command('EHLO dsh-git-activity.pages.dev', [250], 'EHLO')
    await session.command('AUTH LOGIN', [334], 'AUTH')
    await session.command(base64(username), [334], 'AUTH username')
    await session.command(base64(password), [235], 'AUTH password')
    await session.command(`MAIL FROM:<${fromAddress}>`, [250], 'MAIL FROM')
    await session.command(`RCPT TO:<${toAddress}>`, [250, 251], 'RCPT TO')
    await session.command('DATA', [354], 'DATA')
    await Promise.race([session.writer.write(session.encoder.encode(wire)), session.timeout])
    const accepted = await session.readResponse()
    if (accepted.code !== 250) throw new Error(`SMTP message failed (${accepted.code})`)
    try {
      await session.command('QUIT', [221], 'QUIT')
    } catch {
      // Some servers close after accepting DATA before answering QUIT.
    }
    return { ok: true, messageId: accepted.lines[0] }
  } finally {
    if (session !== undefined) await session.close()
  }
}

export const smtpInternals = { addressOf, base64, buildMessage, dotStuff }
