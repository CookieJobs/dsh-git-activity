#!/usr/bin/env node
/**
 * DSH compatibility check for dsh-git-activity.
 *
 * A DSH upgrade can break this plugin **silently**: extension points move, a
 * service stops being reachable from a plugin context, a route contract
 * changes. Nothing throws at install time, so the plugin keeps loading while a
 * surface quietly stops working. This script turns that into a fast signal.
 *
 * It reads the *installed* DSH, not a guess:
 *   - the version, checked against `engines.dsh`;
 *   - every extension point this plugin depends on, looked up in that
 *     installation's own sources.
 *
 * No DSH installed (CI, a fresh clone)? It says so and exits 0.
 *
 * Usage:
 *   node scripts/check-dsh.mjs
 *   node scripts/check-dsh.mjs --url http://127.0.0.1:50900   # also probe routes
 *
 * @module dsh-git-activity/scripts/check-dsh
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const warnings = []
const skipped = []

/** Parse `--url value` / `--url=value`. */
function readArgument(name) {
  const index = process.argv.indexOf(`--${name}`)
  if (index >= 0) return process.argv[index + 1]
  const inline = process.argv.find(argument => argument.startsWith(`--${name}=`))
  return inline === undefined ? undefined : inline.slice(name.length + 3)
}

/**
 * Compare two SemVer strings, prerelease included.
 * @returns {number} negative, zero, or positive like a comparator.
 */
function compareVersions(left, right) {
  const parse = value => {
    const [core, pre = ''] = String(value).trim().replace(/^v/, '').split('-', 2)
    const numbers = core.split('.').map(part => Number.parseInt(part, 10) || 0)
    while (numbers.length < 3) numbers.push(0)
    return { numbers, pre: pre === '' ? [] : pre.split('.') }
  }
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index += 1) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] - b.numbers[index]
  }
  // 正式版大于同号预发布版。
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const l = a.pre[index]
    const r = b.pre[index]
    if (l === undefined) return -1
    if (r === undefined) return 1
    const ln = Number.parseInt(l, 10)
    const rn = Number.parseInt(r, 10)
    const lNumeric = Number.isFinite(ln)
    const rNumeric = Number.isFinite(rn)
    if (lNumeric && rNumeric && ln !== rn) return ln - rn
    if (lNumeric !== rNumeric) return lNumeric ? -1 : 1
    if (l !== r) return l < r ? -1 : 1
  }
  return 0
}

/**
 * Minimal `engines.dsh` range support: `>=x`, `>x`, plus space-separated ANDs.
 * Anything else is reported as unparsed instead of being silently accepted.
 */
function satisfies(version, range) {
  const parts = String(range).trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return { ok: true, unparsed: false }
  for (const part of parts) {
    const match = /^(>=|>|=|<|<=)?\s*(.+)$/.exec(part)
    if (match === null) return { ok: false, unparsed: true }
    const operator = match[1] ?? '='
    const target = match[2]
    const delta = compareVersions(version, target)
    const passes = operator === '>=' ? delta >= 0
      : operator === '>' ? delta > 0
        : operator === '<=' ? delta <= 0
          : operator === '<' ? delta < 0
            : delta === 0
    if (!passes) return { ok: false, unparsed: false }
  }
  return { ok: true, unparsed: false }
}

// ---------------------------------------------------------------- locate DSH

/**
 * Candidate DSH installs. `$DSH_INSTALL_DIR` is authoritative when present; the
 * packaged Desktop app is the usual location otherwise.
 */
function candidateInstalls() {
  const found = []
  const fromEnv = process.env.DSH_INSTALL_DIR
  if (typeof fromEnv === 'string' && fromEnv !== '') found.push(resolve(fromEnv))
  found.push('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh')
  return found
}

// 注意：桌面版装在 app.asar 里，普通 Node 的 existsSync 对归档内路径一律为假，
// 所以「在不在」只能交给真正能读它的运行时去判断，不能先探测。
const installs = candidateInstalls()

/**
 * Read the install through a runtime that can open ASAR when needed.
 *
 * A packaged Desktop install lives inside an archive that plain Node cannot
 * read, so the Electron binary shipped beside it (or $DSH_NODE_EXECUTABLE) does
 * the reads. Outside an archive, plain Node is enough.
 */
function readInstall(install, facts) {
  const script = `
    const fs = require('node:fs')
    const path = require('node:path')
    const [dir, ...needles] = process.argv.slice(1)
    const packages = fs.readdirSync(path.dirname(dir))
    const read = file => {
      try { return fs.readFileSync(file, 'utf8') } catch { return undefined }
    }
    const version = JSON.parse(read(path.join(dir, 'package.json')) ?? '{}').version ?? null
    const results = {}
    for (const needle of needles) {
      const [label, ...rest] = needle.split('::')
      const targets = rest
      let hit = null
      for (const target of targets) {
        const [packageName, symbol] = target.split('##')
        const base = path.join(path.dirname(dir), packageName, 'src')
        const found = walk(base, symbol)
        if (found !== null) { hit = packageName + '/' + found; break }
      }
      results[label] = hit
    }
    function walk(directory, symbol, depth = 0) {
      if (depth > 5) return null
      let entries
      try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch { return null }
      for (const entry of entries) {
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          const nested = walk(file, symbol, depth + 1)
          if (nested !== null) return nested
          continue
        }
        if (!/\\.(ts|tsx)$/.test(entry.name)) continue
        const text = read(file)
        if (text !== undefined && text.includes(symbol)) return path.relative(directory, file)
      }
      return null
    }
    console.log(JSON.stringify({ version, packages, results }))
  `
  const needles = Object.entries(facts).map(([label, targets]) => `${label}::${targets.join('::')}`)
  const executable = process.env.DSH_NODE_EXECUTABLE ?? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
  const attempts = []
  if (existsSync(executable)) {
    attempts.push({ command: executable, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
  }
  attempts.push({ command: process.execPath, env: process.env })
  for (const attempt of attempts) {
    const result = spawnSync(attempt.command, ['-e', script, '--', install, ...needles], {
      encoding: 'utf8',
      env: attempt.env,
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    if (result.status !== 0) continue
    try {
      return JSON.parse(String(result.stdout).trim())
    } catch {
      // 换下一个运行时再试。
    }
  }
  return undefined
}

/**
 * Extension points this plugin depends on, as `package##symbol` pairs.
 *
 * Each entry names the source symbol whose disappearance from a DSH upgrade
 * breaks the plugin. Keep this list in step with `index.js` and `client.js`.
 */
const DEPENDENCIES = {
  'slot: sidebar panel icons': [
    'dsh-client-ui-sidebar##sidebar.panellist',
  ],
  'slot: composer dock (in-Session strip)': [
    'dsh-client-ui-conversation##conversation.composer.dock',
  ],
  'slot: new Session options (hero chip)': [
    'dsh-client-ui-conversation##conversation.hero.options',
  ],
  'registry: right-sidebar tab types': [
    'dsh-client-ui-sidebar-right##sidebarRightTabs',
  ],
  'slot: right-sidebar tab body': [
    'dsh-client-ui-sidebar-right##sidebar.right.pane.tab',
  ],
  'service: route auth policy + peer argument': [
    'dsh-host-webserver##WebAuthenticationRule',
  ],
  'service: workspace changes (live attribution)': [
    'dsh-workspace-changes##WorkspaceChangesSummary',
  ],
  'service: session log reads (attribution backfill)': [
    'dsh-session-query##readTitleSnapshots',
  ],
  'service: schedule (morning brief)': [
    'dsh-schedule##ScheduleCreateRequest',
  ],
}

/**
 * DSH 0.4（v0.4.0-alpha.1 之后）把 Workspace.path 移入默认环境。
 * 插件在这类版本上改用 environments.mainDirectory()，因此单独检查新接口；
 * 旧版 DSH 仍走 Workspace.path，不应被这些新符号误判为不兼容。
 */
const WORKSPACE_ENVIRONMENT_DEPENDENCIES = {
  'workspace: default environment id': [
    'dsh-workspace##defaultEnvironmentId',
  ],
  'service: workspace environments (main directory)': [
    'dsh-workspace##mainDirectory',
  ],
}
const INSPECTED_DEPENDENCIES = { ...DEPENDENCIES, ...WORKSPACE_ENVIRONMENT_DEPENDENCIES }

let install
let facts
for (const candidate of installs) {
  const read = readInstall(candidate, INSPECTED_DEPENDENCIES)
  if (read !== undefined) {
    install = candidate
    facts = read
    break
  }
}
if (facts === undefined) {
  console.log('check-dsh: no readable DSH installation found, skipping compatibility checks')
  process.exit(0)
}
console.log(`check-dsh: reading ${install}`)

// ---------------------------------------------------------------- version gate

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const required = manifest.engines?.dsh
const runtimeVersion = facts.version
console.log(`check-dsh: installed DSH ${runtimeVersion ?? '(unknown)'}, plugin requires ${required ?? '(unset)'}`)
if (typeof runtimeVersion !== 'string') {
  warnings.push('could not read the installed DSH version')
} else if (typeof required === 'string') {
  const verdict = satisfies(runtimeVersion, required)
  if (verdict.unparsed) warnings.push(`could not parse engines.dsh "${required}"`)
  else if (!verdict.ok) failures.push(`installed DSH ${runtimeVersion} does not satisfy engines.dsh "${required}"`)
}

// ---------------------------------------------------------------- extension points

const usesWorkspaceEnvironments = typeof runtimeVersion === 'string'
  && compareVersions(runtimeVersion, '0.4.0-alpha.2') >= 0
const dependencies = usesWorkspaceEnvironments
  ? INSPECTED_DEPENDENCIES
  : DEPENDENCIES
for (const [label, targets] of Object.entries(dependencies)) {
  const hit = facts.results?.[label]
  if (hit === null || hit === undefined) {
    failures.push(`${label}: no longer found in the installed DSH`)
    // 名字变了不等于功能没了 —— 让人去读升级指南，而不是改一个符号了事。
    warnings.push(`${label}: check docs/upgrade-guide in the installed DSH before adapting`)
  } else {
    console.log(`  ok   ${label}  (${hit})`)
  }
}

// ---------------------------------------------------------------- live routes

const url = readArgument('url')
if (url !== undefined) {
  const base = String(url).replace(/\/+$/, '')
  for (const path of ['/git-activity/api/board', '/git-activity/api/digest?days=7']) {
    try {
      const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(5000) })
      await response.text()
      // 路由声明了 `auth: 'required'`：载体在分发前就鉴权，匿名请求拿到的是载体的
      // 401/403 —— 这恰恰证明路由挂上了。404 说明没挂载，200 说明被别的东西吃掉了
      // （例如 SPA 的 fallback 直接回了首页）。
      if (response.status === 401 || response.status === 403) {
        console.log(`  ok   route ${path} -> HTTP ${response.status} (mounted, auth-gated)`)
      } else if (response.status === 404) {
        failures.push(`route ${path} -> HTTP 404; the bundle is not mounted or not enabled`)
      } else {
        failures.push(`route ${path} -> HTTP ${response.status}; expected 401/403 from the auth gate`)
      }
    } catch (error) {
      failures.push(`route ${path} unreachable at ${base}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
} else {
  skipped.push('live route probe (pass --url http://127.0.0.1:PORT to include it)')
}

// ---------------------------------------------------------------- report

for (const note of skipped) console.log(`skip: ${note}`)
for (const note of warnings) console.log(`warn: ${note}`)
if (failures.length > 0) {
  console.error(`\n${failures.length} compatibility check(s) failed:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exitCode = 1
} else {
  console.log('check-dsh: all compatibility checks passed')
}
