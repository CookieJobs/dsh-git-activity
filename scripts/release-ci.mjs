#!/usr/bin/env node
/**
 * Tag-triggered release steps used by .github/workflows/publish.yml.
 *
 * The orchestration functions are exported with injectable adapters so the
 * idempotent paths can be tested without touching npm, GitHub or the network.
 */

import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  assertTagMatchesPackage,
  fetchNpmState,
  getNpmLatest,
  getPublishedVersion,
  isPublishConflictOutput,
  normalizeSha,
  planNpmPublish,
  waitForPublishedVersion,
} from './release-lib.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const GH = process.platform === 'win32' ? 'gh.exe' : 'gh'

function run(command, args, { cwd = ROOT, env = process.env, allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error !== undefined && result.error !== null) throw result.error
  if (!allowFailure && result.status !== 0) {
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
    throw new Error(`${command} ${args.join(' ')} failed (exit ${result.status}): ${detail.slice(-1500)}`)
  }
  return result
}

function git(args, root = ROOT) {
  return run('git', args, {
    cwd: root,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).stdout.trim()
}

/** Read package/market/tag state for one release tag. */
export function readReleaseContext(tag, root = ROOT) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const market = JSON.parse(readFileSync(join(root, 'market/index.json'), 'utf8'))
  const headSha = git(['rev-parse', 'HEAD'], root)
  let tagCommitSha
  try {
    tagCommitSha = git(['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`], root)
  } catch {
    const error = new Error(`tag ${tag} is not present locally; fetch tags and check out the tagged commit`)
    error.code = 'TAG_NOT_FOUND'
    throw error
  }
  const version = assertTagMatchesPackage({
    tag,
    packageVersion: pkg.version,
    headSha,
    tagCommitSha,
  })
  const plugin = Array.isArray(market.plugins)
    ? market.plugins.find(item => item.name === pkg.name)
    : null
  if (plugin === null || plugin === undefined) {
    throw new Error(`market/index.json has no entry for ${pkg.name}`)
  }
  if (plugin.versions?.[0]?.version !== version) {
    throw new Error(
      `market/index.json version ${plugin.versions?.[0]?.version ?? '(missing)'} does not match release ${version}`,
    )
  }
  return { tag, version, headSha, tagCommitSha, packageName: pkg.name, pkg, market }
}

/**
 * Publish the npm version if needed, then wait until the registry serves the
 * exact commit. An existing version from this same commit is treated as a
 * successful prior publish, which is what makes reruns safe.
 */
export async function publishRelease({
  context,
  readPackument,
  runPublish,
  sleep,
  attempts = 45,
  intervalMs = 20_000,
  log = console.log,
}) {
  const packument = await readPackument()
  const existing = getPublishedVersion(packument, context.version)
  const decision = planNpmPublish({
    version: context.version,
    latest: getNpmLatest(packument),
    existing,
    headSha: context.headSha,
  })
  if (decision.action === 'skip') {
    log(decision.reason)
    return { published: false, skipped: true, version: context.version }
  }

  log(`Publishing ${context.packageName}@${context.version} from ${context.headSha}`)
  let result
  try {
    result = await runPublish()
  } catch (error) {
    result = { ok: false, output: error instanceof Error ? error.message : String(error) }
  }
  if (!result.ok) {
    const output = String(result.output ?? '')
    if (isPublishConflictOutput(output)) {
      // The pre-publish lookup can lag the registry after a previous partial
      // run. If the registry now confirms our exact commit, continue instead
      // of turning an already-successful publish into a red retry.
      try {
        await waitForPublishedVersion({
          version: context.version,
          headSha: context.headSha,
          readPackument,
          attempts,
          intervalMs,
          sleep,
          log,
        })
        log(`npm reported version ${context.version} already exists; registry confirms this commit`)
        return { published: false, recovered: true, version: context.version }
      } catch {
        // Fall through to the original publish failure below.
      }
    }
    const error = new Error(`npm publish failed: ${output.trim().slice(-2200)}`)
    error.code = 'NPM_PUBLISH_FAILED'
    throw error
  }

  await waitForPublishedVersion({
    version: context.version,
    headSha: context.headSha,
    readPackument,
    attempts,
    intervalMs,
    sleep,
    log,
  })
  log(`npm ${context.version} is visible with gitHead ${context.headSha}`)
  return { published: true, version: context.version }
}

/**
 * Create the GitHub Release only after npm confirms the version. If the release
 * already exists, leave it alone; a draft is refused because silently publishing
 * someone's unfinished draft would be surprising.
 */
export async function createGithubRelease({
  context,
  readPackument,
  getRelease,
  createRelease,
  log = console.log,
}) {
  const existing = await getRelease(context.tag)
  if (existing.exists) {
    if (existing.isDraft === true) {
      const error = new Error(
        `GitHub Release ${context.tag} exists as a draft; publish or delete it before re-running`,
      )
      error.code = 'RELEASE_DRAFT_EXISTS'
      throw error
    }
    log(`GitHub Release ${context.tag} already exists${existing.url ? `: ${existing.url}` : ''}; skipping`)
    return { created: false, version: context.version }
  }

  const packument = await readPackument()
  const published = getPublishedVersion(packument, context.version)
  if (published === null) {
    const error = new Error(
      `refusing to create GitHub Release ${context.tag}: npm ${context.version} is not visible yet`,
    )
    error.code = 'NPM_NOT_VISIBLE'
    throw error
  }
  if (normalizeSha(published.gitHead) !== normalizeSha(context.headSha)) {
    const error = new Error(
      `refusing to create GitHub Release ${context.tag}: npm gitHead `
        + `${published.gitHead ?? '(missing)'} does not match ${context.headSha}`,
    )
    error.code = 'NPM_GITHEAD_MISMATCH'
    throw error
  }
  if (getNpmLatest(packument) !== context.version) {
    const error = new Error(
      `refusing to create GitHub Release ${context.tag}: npm latest is `
        + `${getNpmLatest(packument) ?? '(missing)'}, not ${context.version}; an older release `
        + 'must not be marked latest again',
    )
    error.code = 'NPM_NOT_LATEST'
    throw error
  }

  log(`Creating GitHub Release ${context.tag}`)
  await createRelease(context)
  return { created: true, version: context.version }
}

function runNpmPublish() {
  const result = run(NPM, ['publish', '--provenance', '--access', 'public'], { allowFailure: true })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  return { ok: result.status === 0, output }
}

async function getGithubRelease(tag) {
  const result = run(GH, ['release', 'view', tag, '--json', 'isDraft,url'], { allowFailure: true })
  if (result.status === 0) {
    const parsed = JSON.parse(result.stdout)
    return { exists: true, isDraft: parsed.isDraft === true, url: parsed.url ?? '' }
  }
  const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (/not found|no releases?|404/i.test(detail)) return { exists: false }
  throw new Error(`could not inspect GitHub Release ${tag}: ${detail.trim().slice(-1200)}`)
}

async function createGithubReleaseCommand(context) {
  const result = run(
    GH,
    [
      'release', 'create', context.tag,
      '--verify-tag',
      '--title', `dsh-git-activity ${context.tag}`,
      '--generate-notes',
      '--latest',
    ],
    { allowFailure: true },
  )
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.status !== 0) {
    throw new Error(`gh release create ${context.tag} failed with exit ${result.status}`)
  }
}

function readTagArg(args) {
  const index = args.indexOf('--tag')
  if (index !== -1 && typeof args[index + 1] === 'string' && args[index + 1] !== '') {
    return args[index + 1]
  }
  if (typeof process.env.RELEASE_TAG === 'string' && process.env.RELEASE_TAG !== '') {
    return process.env.RELEASE_TAG
  }
  return ''
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const tag = readTagArg(args)
  if (!['verify', 'publish', 'release'].includes(command) || tag === '') {
    throw new Error('usage: node scripts/release-ci.mjs verify|publish|release --tag vX.Y.Z')
  }
  const context = readReleaseContext(tag)
  if (command === 'verify') {
    if (typeof process.env.GITHUB_OUTPUT === 'string' && process.env.GITHUB_OUTPUT !== '') {
      appendFileSync(process.env.GITHUB_OUTPUT, `version=${context.version}\n`)
    }
    console.log(
      `release ${tag} matches package.json ${context.version}, market/index.json and HEAD ${context.headSha}`,
    )
    return
  }
  if (command === 'publish') {
    await publishRelease({
      context,
      readPackument: () => fetchNpmState(context.packageName, context.version),
      runPublish: runNpmPublish,
    })
    return
  }
  await createGithubRelease({
    context,
    readPackument: () => fetchNpmState(context.packageName, context.version),
    getRelease: getGithubRelease,
    createRelease: createGithubReleaseCommand,
  })
}

const isMain = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
