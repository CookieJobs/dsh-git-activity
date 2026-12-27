/**
 * Opt-in telemetry for dsh-git-activity.
 *
 * Privacy contract:
 *   - No network request is made while consent is undecided or denied.
 *   - The install id is a random UUID generated locally after consent. It is
 *     never derived from a machine id, account, hostname or repository.
 *   - Payloads carry only the install id, the event name, plugin/DSH version,
 *     a coarse platform string and a schema version. The collector assigns the
 *     UTC day itself.
 *   - Revoking consent clears the local install id and stops future sends.
 *   - All network failures are swallowed: telemetry must never affect the
 *     product or write to its logs.
 *
 * @module dsh-git-activity/telemetry
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  isTelemetryFeature,
  isTelemetryEvent,
  TELEMETRY_SCHEMA_VERSION,
} from './telemetry-contract.js'

const CONSENT_VALUES = new Set(['undecided', 'granted', 'denied'])
const STATE_VERSION = 1

function emptyState() {
  return {
    version: STATE_VERSION,
    consent: 'undecided',
    installId: null,
    lastHeartbeatDay: '',
  }
}

function cleanState(raw) {
  const state = emptyState()
  if (raw === null || typeof raw !== 'object') return state
  if (typeof raw.consent === 'string' && CONSENT_VALUES.has(raw.consent)) {
    state.consent = raw.consent
  }
  if (typeof raw.installId === 'string' && raw.installId !== '') state.installId = raw.installId
  if (typeof raw.lastHeartbeatDay === 'string') state.lastHeartbeatDay = raw.lastHeartbeatDay
  return state
}

function readState(file) {
  try {
    return cleanState(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return emptyState()
  }
}

function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // 临时文件可能根本没写出来。
    }
    throw error
  }
}

function utcDay(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10)
}

/**
 * Local consent + sender state for one installation.
 *
 * The class is deliberately independent of DSH services so it can be tested
 * with a fake fetch and used from `apply()`. Calls never throw during normal
 * plugin operation except `setConsent()` rejecting an invalid choice.
 */
export class TelemetryClient {
  /**
   * @param {object} options
   * @param {string} options.stateFile Absolute path to the local state file.
   * @param {boolean} [options.enabled] Config kill switch.
   * @param {string} [options.endpoint] Collector endpoint (`.../v1/events`).
   * @param {string} [options.pluginVersion]
   * @param {string | null} [options.dshVersion]
   * @param {string} [options.platform]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {() => number} [options.now]
   * @param {typeof writeState} [options.writeStateImpl]
   */
  constructor({
    stateFile,
    enabled = false,
    endpoint = '',
    pluginVersion = '',
    dshVersion = null,
    platform = process.platform,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    writeStateImpl = writeState,
    timeoutMs = 4000,
  }) {
    this.stateFile = stateFile
    this.enabled = enabled === true
    this.endpoint = typeof endpoint === 'string' ? endpoint.trim() : ''
    this.pluginVersion = typeof pluginVersion === 'string' ? pluginVersion : ''
    this.dshVersion = typeof dshVersion === 'string' && dshVersion !== '' ? dshVersion : null
    this.platform = typeof platform === 'string' ? platform : ''
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.writeStateImpl = typeof writeStateImpl === 'function' ? writeStateImpl : writeState
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 4000
    this.inFlight = new Set()
    this.state = readState(stateFile)
  }

  get active() {
    return this.enabled
      && this.endpoint !== ''
      && this.fetchImpl !== null
      && this.state.consent === 'granted'
      && typeof this.state.installId === 'string'
      && this.state.installId !== ''
  }

  /** Safe to expose to the authenticated Web client; contains no install id. */
  publicState() {
    return {
      enabled: this.enabled && this.endpoint !== '' && this.fetchImpl !== null,
      consent: this.state.consent,
    }
  }

  /** Grant or revoke consent. Invalid values are rejected before touching disk. */
  setConsent(choice) {
    if (choice !== 'granted' && choice !== 'denied') {
      const error = new Error('consent must be "granted" or "denied"')
      error.status = 400
      throw error
    }
    let next
    if (choice === 'denied') {
      next = {
        ...emptyState(),
        consent: 'denied',
      }
    } else {
      next = { ...this.state, consent: 'granted' }
      if (typeof next.installId !== 'string' || next.installId === '') {
        next.installId = randomUUID()
        next.lastHeartbeatDay = ''
      }
    }
    try {
      this.writeStateImpl(this.stateFile, next)
    } catch (error) {
      // Do not claim a privacy choice was saved when it was not.
      const failure = new Error('could not save telemetry consent')
      failure.status = 500
      failure.cause = error
      throw failure
    }
    if (choice === 'denied') {
      this.state = next
      this.abortInFlight()
      return this.publicState()
    }
    this.state = next
    void this.heartbeatIfNeeded()
    return this.publicState()
  }

  /** Abort requests that have not completed yet after consent is revoked. */
  abortInFlight() {
    for (const controller of this.inFlight) controller.abort()
    this.inFlight.clear()
  }

  /**
   * Record one daily active heartbeat. Safe to call on every plugin start:
   * only the first call per UTC day sends anything.
   */
  async heartbeatIfNeeded() {
    if (!this.active) return false
    const day = utcDay(this.now())
    if (this.state.lastHeartbeatDay === day) return false
    this.state.lastHeartbeatDay = day
    try {
      this.writeStateImpl(this.stateFile, this.state)
    } catch {
      // 发送仍可继续，最多重复一次当天心跳。
    }
    await this.send('plugin_active')
    return true
  }

  /**
   * Record an allowlisted feature event. Unknown events and inactive consent
   * are ignored, never reported. The network call is fire-and-forget.
   * @param {string} event
   * @returns {boolean} whether the event was accepted for delivery
   */
  track(event) {
    if (!this.active || !isTelemetryFeature(event)) return false
    void this.send(event)
    return true
  }

  /** Start the Host half. Does nothing until the user has consented. */
  start() {
    return this.heartbeatIfNeeded()
  }

  async send(event) {
    if (!this.active || !isTelemetryEvent(event)) return false
    const body = JSON.stringify({
      v: TELEMETRY_SCHEMA_VERSION,
      installId: this.state.installId,
      event,
      pluginVersion: this.pluginVersion,
      dshVersion: this.dshVersion,
      platform: this.platform,
    })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    this.inFlight.add(controller)
    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
        signal: controller.signal,
      })
      return response?.ok === true
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      this.inFlight.delete(controller)
    }
  }
}

/** Local state helpers exported for diagnostics and tests. */
export { readState as readTelemetryState, writeState as writeTelemetryState }
