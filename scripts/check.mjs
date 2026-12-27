#!/usr/bin/env node
/**
 * Repository checks for dsh-git-activity.
 *
 * Runs on a bare Node installation with no dependencies, in CI and locally
 * (`npm run check`). It covers what can break silently for a DSH bundle:
 * JavaScript syntax, JSON validity, manifest wiring, localized metadata,
 * the client half's registration contract, and the optional market index.
 *
 * @module dsh-git-activity/scripts/check
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const notes = []

/** Record a failure with the rule that produced it. */
function fail(message) {
  failures.push(message)
}

/** Read and parse a JSON file, recording a failure when it is unreadable. */
function readJson(relative) {
  const path = join(root, relative)
  if (!existsSync(path)) {
    fail(`missing file: ${relative}`)
    return undefined
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    fail(`${relative} is not valid JSON: ${error.message}`)
    return undefined
  }
}

/** `node --check` one JavaScript file. */
function checkSyntax(relative) {
  const path = join(root, relative)
  if (!existsSync(path)) {
    fail(`missing file: ${relative}`)
    return
  }
  try {
    execFileSync(process.execPath, ['--check', path], { stdio: 'pipe' })
  } catch (error) {
    const detail = String(error.stderr ?? error.message).split('\n').slice(0, 4).join('\n')
    fail(`${relative} has a syntax error:\n${detail}`)
  }
}

// ---------------------------------------------------------------- manifest

const manifest = readJson('package.json')
if (manifest !== undefined) {
  const required = ['name', 'version', 'description', 'type', 'main', 'exports', 'files', 'dsh']
  for (const field of required) {
    if (manifest[field] === undefined) fail(`package.json is missing "${field}"`)
  }
  if (manifest.type !== 'module') fail('package.json "type" must be "module" (the Host half is ESM)')
  if (manifest.dsh?.bundle?.patch === undefined) fail('package.json must declare dsh.bundle.patch')
  if (manifest.dsh?.client === undefined) fail('package.json must declare dsh.client for the browser half')
  if (manifest.dsh?.client?.platform !== 'web') {
    fail('package.json dsh.client.platform must be "web"')
  }
  if (manifest.engines?.dsh === undefined) {
    notes.push('package.json declares no engines.dsh range')
  }

  // Every runtime file must be published, or a local install breaks while npm works.
  const shipped = new Set(manifest.files ?? [])
  for (const file of ['index.js', 'client.js', 'telemetry.js', 'telemetry-contract.js', 'cordis.patch.yml', 'icon.svg']) {
    const covered = shipped.has(file)
      || [...shipped].some(pattern => pattern.endsWith('/*') && file.startsWith(pattern.slice(0, -1)))
    if (!covered) fail(`package.json "files" does not include ${file}`)
  }

  // The patch must insert a row whose name is this package, or the bundle mounts nothing.
  const patchPath = join(root, manifest.dsh?.bundle?.patch ?? '')
  if (existsSync(patchPath)) {
    const patch = readFileSync(patchPath, 'utf8')
    if (!patch.includes(manifest.name)) {
      fail(`${manifest.dsh.bundle.patch} does not mention the package name "${manifest.name}"`)
    }
    if (!/^\s*-?\s*insert:/m.test(patch)) fail(`${manifest.dsh.bundle.patch} has no insert row`)
    const idMatch = patch.match(/id:\s*([\w.-]+)/)
    if (idMatch === null) fail(`${manifest.dsh.bundle.patch} declares no row id`)
  }
}

// ---------------------------------------------------------------- syntax

checkSyntax('index.js')
checkSyntax('client.js')
checkSyntax('telemetry.js')
checkSyntax('telemetry-contract.js')
checkSyntax('scripts/check.mjs')
// 升级兼容检查脚本本身也要能解析：它在没有 DSH 的环境里只跳过、不崩溃。
checkSyntax('scripts/check-dsh.mjs')
checkSyntax('scripts/telemetry-report.mjs')
for (const file of [
  'telemetry-worker/src/index.js',
  'telemetry-worker/src/app.js',
  'telemetry-worker/src/auth.js',
  'telemetry-worker/src/favicon.js',
  'telemetry-worker/src/smtp.js',
  'telemetry-worker/src/stats.js',
  'telemetry-worker/src/dashboard.js',
  'telemetry-worker/functions/[[path]].js',
]) checkSyntax(file)

// ---------------------------------------------------------------- locales

for (const locale of ['en', 'zh']) {
  const dict = readJson(`locale/${locale}.json`)
  if (dict === undefined) continue
  if (typeof dict.meta?.title !== 'string' || dict.meta.title.trim() === '') {
    fail(`locale/${locale}.json has no meta.title`)
  }
  if (typeof dict.meta?.description !== 'string' || dict.meta.description.trim() === '') {
    fail(`locale/${locale}.json has no meta.description`)
  }
}
const english = readJson('locale/en.json')
if (english?.meta?.title !== undefined && !existsSync(join(root, 'locale/zh.json'))) {
  notes.push('an English locale is shipped without a Chinese one')
}

// ---------------------------------------------------------------- client contract

const clientPath = join(root, 'client.js')
if (existsSync(clientPath)) {
  const client = readFileSync(clientPath, 'utf8')
  if (!client.includes('window.__ModuleLoader__.load(')) {
    fail('client.js must register through window.__ModuleLoader__.load')
  }
  for (const slot of ['sidebar.panellist', 'main', 'conversation.composer.dock',
    'conversation.hero.options', 'sidebar.right.pane.tab']) {
    if (!client.includes(`'${slot}'`)) fail(`client.js does not reference the "${slot}" slot`)
  }
  // The tab type id must match the package name: the body and title cells are keyed by it.
  if (manifest?.name !== undefined && !client.includes(`'${manifest.name}'`)) {
    fail(`client.js does not use the package name "${manifest.name}" as its registration id`)
  }
  // A plain module must not pull Harness Client packages: they change without notice.
  if (/require\(\s*'@deepseek-ai\//.test(client)) {
    fail('client.js imports an @deepseek-ai Client package; copy the markup instead')
  }
}

// ---------------------------------------------------------------- market index

const marketPath = join(root, 'market/index.json')
if (existsSync(marketPath)) {
  const index = readJson('market/index.json')
  if (index !== undefined) {
    if (index.format !== 1) fail('market/index.json must declare format 1')
    if (index.title === undefined) fail('market/index.json has no title')
    if (!Array.isArray(index.plugins) || index.plugins.length === 0) {
      fail('market/index.json lists no plugins')
    }
    for (const plugin of index.plugins ?? []) {
      if (typeof plugin.name !== 'string') fail('a market plugin has no name')
      if (manifest !== undefined && plugin.name !== manifest.name) {
        fail(`market plugin "${plugin.name}" does not match the package name "${manifest.name}"`)
      }
      if (!Array.isArray(plugin.versions) || plugin.versions.length === 0) {
        fail(`market plugin "${plugin.name}" lists no versions`)
      }
      for (const version of plugin.versions ?? []) {
        if (manifest !== undefined && version.version !== manifest.version) {
          fail(`market version ${version.version} does not match package.json ${manifest.version}`)
        }
        if (!Number.isInteger(version.publishTimestamp)) {
          fail(`market version ${version.version} has no integer publishTimestamp`)
        }
        const source = version.source ?? {}
        if (source.type === 'git') {
          if (!/^https:\/\/[^?#]+$/.test(source.url ?? '')) {
            fail(`market version ${version.version} git source needs a canonical https URL`)
          }
          if (!/^[0-9a-f]{40}$/.test(source.commit ?? '')) {
            fail(`market version ${version.version} git source needs a lowercase 40-hex commit`)
          }
        } else if (source.type === 'npm') {
          // nothing beyond the discriminator to check locally
        } else {
          fail(`market version ${version.version} has an unknown source type`)
        }
      }
    }
  }
}

// ---------------------------------------------------------------- report

for (const note of notes) console.log(`note: ${note}`)
if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exitCode = 1
} else {
  console.log('all checks passed')
}
