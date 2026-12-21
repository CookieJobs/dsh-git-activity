#!/usr/bin/env node
/**
 * Cut a release locally: test, bump package/market versions, commit, tag.
 * Nothing is pushed unless --push is passed, so the final remote write remains
 * an explicit, atomic `git push --atomic origin main refs/tags/vX.Y.Z`.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  bumpVersion,
  fetchNpmState,
  getNpmLatest,
  getPublishedVersion,
  planNpmPublish,
  releaseTagOf,
  withMarketRelease,
} from './release-lib.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'

function run(command, args, {
  cwd = ROOT, inherit = false, allowFailure = false, env = process.env,
} = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error !== undefined && result.error !== null) throw result.error
  if (!allowFailure && result.status !== 0) {
    const detail = inherit ? '' : `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-2000)
    throw new Error(`${command} ${args.join(' ')} failed with exit ${result.status}${detail ? `: ${detail}` : ''}`)
  }
  return result
}

function git(args, options = {}) {
  return run('git', args, {
    ...options,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

function usage() {
  return [
    'Usage: npm run release -- <patch|minor|major|X.Y.Z> [--push] [--dry-run]',
    '',
    '  patch/minor/major/X.Y.Z  next version',
    '  --push                   push main and the annotated tag atomically after tagging',
    '  --dry-run                print the planned version/tag without changing anything',
  ].join('\n')
}

function parseArgs(argv) {
  const unknown = argv.filter(arg => arg.startsWith('--') && !['--push', '--dry-run', '--help'].includes(arg))
  if (unknown.length > 0) throw new Error(`unknown option: ${unknown.join(', ')}\n\n${usage()}`)
  const positional = argv.filter(arg => !arg.startsWith('--'))
  if (argv.includes('--help')) return { help: true }
  if (positional.length !== 1) throw new Error(usage())
  return {
    spec: positional[0],
    push: argv.includes('--push'),
    dryRun: argv.includes('--dry-run'),
  }
}

function assertCleanOnMain() {
  const status = git(['status', '--porcelain']).stdout.trim()
  if (status !== '') {
    throw new Error('working tree is not clean; commit or stash changes before cutting a release')
  }
  const branch = git(['branch', '--show-current']).stdout.trim()
  if (branch !== 'main') {
    throw new Error(`release must be cut from main (current branch: ${branch || '(detached)'})`)
  }
  git(['fetch', '--tags', 'origin'])
  const head = git(['rev-parse', 'HEAD']).stdout.trim()
  const remote = git(['rev-parse', 'origin/main']).stdout.trim()
  if (head !== remote) {
    throw new Error('local main is not equal to origin/main; pull or push first so the release is not built on a stale main')
  }
  return head
}

function assertTagFree(tag) {
  const local = git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { allowFailure: true })
  if (local.status === 0) throw new Error(`tag ${tag} already exists locally`)
  const remote = git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`])
  if (remote.stdout.trim() !== '') throw new Error(`tag ${tag} already exists on origin`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help === true) {
    console.log(usage())
    return
  }

  const packagePath = join(ROOT, 'package.json')
  const marketPath = join(ROOT, 'market/index.json')
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
  const market = JSON.parse(readFileSync(marketPath, 'utf8'))
  const version = bumpVersion(pkg.version, args.spec)
  const tag = releaseTagOf(version)
  const publishTimestamp = Math.floor(Date.now() / 1000)

  if (args.dryRun === true) {
    console.log(`would release ${version} (${tag}); no files changed`)
    return
  }

  assertCleanOnMain()
  assertTagFree(tag)

  // Fail before creating a commit/tag if the registry already knows this
  // version or if the version is not greater than npm's current latest.
  let packument
  try {
    packument = await fetchNpmState(pkg.name, version)
  } catch (error) {
    throw new Error(`could not check npm before releasing: ${error instanceof Error ? error.message : String(error)}`)
  }
  planNpmPublish({
    version,
    latest: getNpmLatest(packument),
    existing: getPublishedVersion(packument, version),
    headSha: '',
  })

  run(NPM, ['run', 'check'], { inherit: true })
  run(NPM, ['test'], { inherit: true })
  if (git(['status', '--porcelain']).stdout.trim() !== '') {
    throw new Error('checks/tests changed the working tree; commit those changes before releasing')
  }

  pkg.version = version
  const nextMarket = withMarketRelease(market, pkg.name, version, publishTimestamp)
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  writeFileSync(marketPath, `${JSON.stringify(nextMarket, null, 2)}\n`, 'utf8')
  run(NPM, ['run', 'check'], { inherit: true })

  git(['add', 'package.json', 'market/index.json'])
  git(['commit', '-m', `release: ${version}`])
  git(['tag', '-a', tag, '-m', `dsh-git-activity ${version}`])

  if (args.push === true) {
    const pushed = git(['push', '--atomic', 'origin', 'main', `refs/tags/${tag}`], { allowFailure: true })
    if (pushed.status !== 0) {
      const detail = `${pushed.stdout ?? ''}${pushed.stderr ?? ''}`.trim().slice(-2000)
      throw new Error(
        `release commit and tag ${tag} were created locally, but the atomic push failed: ${detail}\n`
          + `retry with: git push --atomic origin main refs/tags/${tag}`,
      )
    }
    console.log(`pushed main and ${tag}; the Publish to npm workflow will create the GitHub Release after npm is visible`)
  } else {
    console.log(`release commit and tag ${tag} created locally`)
    console.log(`push once with: git push --atomic origin main refs/tags/${tag}`)
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
