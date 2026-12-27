/**
 * Anonymous usage telemetry for dsh-git-activity.
 *
 * The plugin reports automatically when enabled (the default). Operators can
 * disable it with `telemetry: false` / `telemetry.enabled: false`.
 *
 * Privacy contract:
 *   - The install id is a random UUID generated locally. It is never derived
 *     from a machine id, account, hostname, repository or Session.
 *   - Payloads carry only the install id, the event name, plugin/DSH version,
 *     a coarse platform string and a schema version. The collector assigns the
 *     UTC day itself.
 *   - Repository names, paths, commits, branches, Session titles, prompts and
 *     file contents are never read into a telemetry payload.
 *   - All network failures are swallowed: telemetry must never affect the
 *     product or write to its logs.
 *
 * @module dsh-git-activity/telemetry
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  isTelemetryEvent,
  isTelemetryFeature,
  TELEMETRY_SCHEMA_VERSION,
} from './telemetry-contract.js'

const STATE_VERSION = 2

function emptyState() {
  return {
    version: STATE_VERSION,
    installId: null,
    lastHeartbeatDay: '',
  }
}

function cleanState(raw) {
  const state = emptyState()
  if (raw === null || typeof raw !== 'object') return state
  // Version 1 stored a consent choice. Version 2 collects by default and only
  // keeps the random install id plus heartbeat day; older opt-in ids are kept,
  // while an old undecided/denied state simply becomes active.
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
 * Local identity + sender state for one installation.
 *
 * The class is independent of DSH services so tests can inject a fake fetch
 * and write target. Network failures never throw back into the product.
 */
export class TelemetryClient {
  /**
   * @param {object} options
   * @param {string} options.stateFile Absolute path to the local state file.
   * @param {boolean} [options.enabled] Config kill switch (default true).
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
    enabled = true,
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
    this.state = readState(stateFile)
  }

  get active() {
    return this.enabled
      && this.endpoint !== ''
      && this.fetchImpl !== null
      && typeof this.state.installId === 'string'
      && this.state.installId !== ''
  }

  ensureInstallId() {
    if (typeof this.state.installId === 'string' && this.state.installId !== '') return
    this.state.installId = randomUUID()
    this.state.lastHeartbeatDay = ''
    try {
      this.writeStateImpl(this.stateFile, this.state)
    } catch {
      // Keep the in-memory id for this run; the next run may use a new id if
      // the filesystem is unavailable. Telemetry must not break the product.
    }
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
   * Record an allowlisted feature event. Unknown events are ignored and never
   * reported. The network call is fire-and-forget.
   * @param {string} event
   * @returns {boolean} whether the event was accepted for delivery
   */
  track(event) {
    if (!this.active || !isTelemetryFeature(event)) return false
    void this.send(event)
    return true
  }

  /** Start the Host half: create a local id if needed, then send today's heartbeat. */
  start() {
    if (!this.enabled || this.endpoint === '' || this.fetchImpl === null) {
      return Promise.resolve(false)
    }
    this.ensureInstallId()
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
    }
  }
}

/** Local state helpers exported for diagnostics and tests. */
export { readState as readTelemetryState, writeState as writeTelemetryState }
