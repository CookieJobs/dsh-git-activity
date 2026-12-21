import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  assertTagMatchesPackage,
  bumpVersion,
  compareVersions,
  fetchNpmState,
  getNpmLatest,
  getPublishedVersion,
  isPublishConflictOutput,
  planNpmPublish,
  releaseTagOf,
  waitForPublishedVersion,
  withMarketRelease,
} from '../scripts/release-lib.mjs'
import {
  createGithubRelease,
  publishRelease,
  readReleaseContext,
} from '../scripts/release-ci.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

test('bumpVersion supports patch/minor/major and explicit versions, never downgrades', () => {
  assert.equal(bumpVersion('0.3.1', 'patch'), '0.3.2')
  assert.equal(bumpVersion('0.3.1', 'minor'), '0.4.0')
  assert.equal(bumpVersion('0.3.1', 'major'), '1.0.0')
  assert.equal(bumpVersion('0.3.1', '0.5.0'), '0.5.0')
  assert.equal(bumpVersion('0.3.1', 'v0.3.2'), '0.3.2')
  assert.equal(compareVersions('0.3.2', '0.3.1'), 1)
  assert.equal(compareVersions('0.3.2', '0.3.2'), 0)
  assert.throws(() => bumpVersion('0.3.1', '0.3.1'), /must be greater/)
  assert.throws(() => bumpVersion('0.3.1', '0.2.9'), /must be greater/)
  assert.throws(() => bumpVersion('0.3.1', 'minor '), /release spec/)
  assert.throws(() => bumpVersion('0.3.1', 'next'), /release spec/)
  assert.throws(() => bumpVersion('0.3.1', '0.3'), /release spec/)
})

test('tag/package/commit mismatch is refused before any publish action', () => {
  const sha = 'a'.repeat(40)
  assert.equal(assertTagMatchesPackage({
    tag: 'v0.3.2', packageVersion: '0.3.2', headSha: sha, tagCommitSha: sha,
  }), '0.3.2')
  assert.throws(
    () => assertTagMatchesPackage({
      tag: 'v0.3.2', packageVersion: '0.3.1', headSha: sha, tagCommitSha: sha,
    }),
    error => error.code === 'TAG_VERSION_MISMATCH' && /does not match package\.json/.test(error.message),
  )
  assert.throws(
    () => assertTagMatchesPackage({
      tag: 'v0.3.2', packageVersion: '0.3.2', headSha: 'b'.repeat(40), tagCommitSha: sha,
    }),
    error => error.code === 'TAG_COMMIT_MISMATCH',
  )
  assert.throws(
    () => assertTagMatchesPackage({
      tag: 'main', packageVersion: '0.3.2', headSha: sha, tagCommitSha: sha,
    }),
    error => error.code === 'INVALID_RELEASE_TAG',
  )
})

test('npm publish plan publishes only newer versions and skips only the same commit', () => {
  const sha = 'a'.repeat(40)
  const existing = { gitHead: sha }
  assert.deepEqual(
    planNpmPublish({ version: '0.3.2', latest: '0.3.1', existing: null, headSha: sha }),
    { action: 'publish' },
  )
  assert.deepEqual(
    planNpmPublish({ version: '0.3.1', latest: '0.3.1', existing, headSha: sha }),
    { action: 'skip', reason: 'npm 0.3.1 is already published from this commit' },
  )
  assert.throws(
    () => planNpmPublish({
      version: '0.3.1', latest: '0.3.1', existing: { gitHead: 'b'.repeat(40) }, headSha: sha,
    }),
    error => error.code === 'NPM_VERSION_CONFLICT',
  )
  assert.throws(
    () => planNpmPublish({ version: '0.3.1', latest: '0.3.1', existing: null, headSha: sha }),
    error => error.code === 'NPM_VERSION_NOT_NEWER',
  )
  assert.throws(
    () => planNpmPublish({ version: '0.3.1', latest: '0.3.1', existing: {}, headSha: sha }),
    error => error.code === 'NPM_VERSION_ALREADY_PUBLISHED',
  )
  assert.throws(
    () => planNpmPublish({ version: '0.3.2', latest: null, existing: null, headSha: sha }),
    error => error.code === 'NPM_LATEST_UNAVAILABLE',
  )
  assert.equal(isPublishConflictOutput('npm error code E403\nYou cannot publish over the previously published versions: 0.3.1.'), true)
  assert.equal(isPublishConflictOutput('npm error code E401 Unauthorized'), false)
})

test('fetchNpmState polls the live version and dist-tags endpoints, not the CDN-cached packument', async () => {
  const sha = 'a'.repeat(40)
  const urls = []
  const state = await fetchNpmState('dsh-git-activity', '0.3.2', {
    registry: 'https://registry.example',
    fetchImpl: async url => {
      urls.push(url)
      if (url.endsWith('/0.3.2')) {
        return { ok: true, status: 200, json: async () => ({ version: '0.3.2', gitHead: sha }) }
      }
      if (url.endsWith('/-/package/dsh-git-activity/dist-tags')) {
        return { ok: true, status: 200, json: async () => ({ latest: '0.3.2' }) }
      }
      throw new Error(`unexpected URL ${url}`)
    },
  })
  assert.deepEqual(urls.sort(), [
    'https://registry.example/-/package/dsh-git-activity/dist-tags',
    'https://registry.example/dsh-git-activity/0.3.2',
  ])
  assert.equal(getPublishedVersion(state, '0.3.2').gitHead, sha)
  assert.equal(getNpmLatest(state), '0.3.2')
  assert.equal(state.versions['0.3.1'], undefined)

  const notYetVisible = await fetchNpmState('dsh-git-activity', '0.3.2', {
    fetchImpl: async url => (url.endsWith('/0.3.2')
      ? { ok: false, status: 404 }
      : { ok: true, status: 200, json: async () => ({ latest: '0.3.1' }) }),
  })
  assert.equal(getPublishedVersion(notYetVisible, '0.3.2'), null)
  assert.equal(getNpmLatest(notYetVisible), '0.3.1')
})

test('waitForPublishedVersion tolerates registry lag and requires the expected gitHead/latest', async () => {
  const sha = 'a'.repeat(40)
  const states = [
    { versions: {}, 'dist-tags': { latest: '0.3.1' } },
    { versions: { '0.3.2': { gitHead: sha } }, 'dist-tags': { latest: '0.3.1' } },
    { versions: { '0.3.2': { gitHead: sha } }, 'dist-tags': { latest: '0.3.2' } },
  ]
  let index = 0
  const sleeps = []
  const result = await waitForPublishedVersion({
    version: '0.3.2',
    headSha: sha,
    readPackument: async () => states[Math.min(index++, states.length - 1)],
    attempts: 4,
    intervalMs: 7,
    sleep: async ms => { sleeps.push(ms) },
  })
  assert.equal(result.gitHead, sha)
  assert.deepEqual(sleeps, [7, 7])

  await assert.rejects(
    waitForPublishedVersion({
      version: '0.3.2',
      headSha: sha,
      readPackument: async () => states[0],
      attempts: 2,
      intervalMs: 1,
      sleep: async () => {},
    }),
    error => error.code === 'NPM_VISIBILITY_TIMEOUT',
  )
  await assert.rejects(
    waitForPublishedVersion({
      version: '0.3.2',
      headSha: sha,
      readPackument: async () => ({
        versions: { '0.3.2': { gitHead: 'b'.repeat(40) } },
        'dist-tags': { latest: '0.3.2' },
      }),
      attempts: 2,
      intervalMs: 1,
      sleep: async () => {},
    }),
    error => error.code === 'NPM_GITHEAD_MISMATCH',
  )
})

test('withMarketRelease updates only this release entry and leaves the input untouched', () => {
  const original = {
    plugins: [{
      name: 'dsh-git-activity',
      description: { en: 'keep' },
      versions: [{ version: '0.3.1', publishTimestamp: 1, source: { type: 'npm' }, engines: { dsh: '>=0.2.2-rc.5' } }],
    }],
  }
  const next = withMarketRelease(original, 'dsh-git-activity', '0.3.2', 123)
  assert.equal(original.plugins[0].versions[0].version, '0.3.1')
  assert.deepEqual(next.plugins[0].versions, [{
    version: '0.3.2',
    publishTimestamp: 123,
    source: { type: 'npm' },
    engines: { dsh: '>=0.2.2-rc.5' },
  }])
  assert.equal(next.plugins[0].description.en, 'keep')
  assert.throws(() => withMarketRelease(original, 'dsh-git-activity', '0.3.2', 0), /publishTimestamp/)
  assert.throws(() => withMarketRelease(original, 'other-plugin', '0.3.2', 123), /no plugin/)
})

function stateWithLatest(latest = '0.3.1') {
  return { versions: {}, 'dist-tags': { latest } }
}

test('publishRelease: fresh publish waits for registry visibility and reports published', async () => {
  const sha = 'a'.repeat(40)
  const state = stateWithLatest()
  let publishCalls = 0
  const result = await publishRelease({
    context: { version: '0.3.2', headSha: sha, packageName: 'dsh-git-activity' },
    readPackument: async () => structuredClone(state),
    runPublish: async () => {
      publishCalls += 1
      state.versions['0.3.2'] = { gitHead: sha }
      state['dist-tags'].latest = '0.3.2'
      return { ok: true, output: '' }
    },
    sleep: async () => {},
    attempts: 2,
    log: () => {},
  })
  assert.equal(result.published, true)
  assert.equal(publishCalls, 1)
})

test('publishRelease: existing same gitHead skips npm; different gitHead fails', async () => {
  const sha = 'a'.repeat(40)
  const state = stateWithLatest('0.3.2')
  state.versions['0.3.2'] = { gitHead: sha }
  let publishCalls = 0
  const readPackument = async () => structuredClone(state)
  const skipped = await publishRelease({
    context: { version: '0.3.2', headSha: sha, packageName: 'dsh-git-activity' },
    readPackument,
    runPublish: async () => {
      publishCalls += 1
      return { ok: true, output: '' }
    },
    sleep: async () => {},
    log: () => {},
  })
  assert.equal(skipped.skipped, true)
  assert.equal(publishCalls, 0)

  await assert.rejects(
    publishRelease({
      context: { version: '0.3.2', headSha: 'b'.repeat(40), packageName: 'dsh-git-activity' },
      readPackument,
      runPublish: async () => {
        publishCalls += 1
        return { ok: true, output: '' }
      },
      sleep: async () => {},
      log: () => {},
    }),
    error => error.code === 'NPM_VERSION_CONFLICT',
  )
  assert.equal(publishCalls, 0)
})

test('publishRelease: a conflict after a partial prior run is recovered once registry confirms HEAD', async () => {
  const sha = 'a'.repeat(40)
  const state = stateWithLatest()
  let publishCalls = 0
  const result = await publishRelease({
    context: { version: '0.3.2', headSha: sha, packageName: 'dsh-git-activity' },
    readPackument: async () => structuredClone(state),
    runPublish: async () => {
      publishCalls += 1
      // Simulate the registry having accepted an earlier attempt whose result
      // was not visible on the first lookup but is visible by the retry.
      state.versions['0.3.2'] = { gitHead: sha }
      state['dist-tags'].latest = '0.3.2'
      return {
        ok: false,
        output: 'npm error code E403\nYou cannot publish over the previously published versions: 0.3.2.',
      }
    },
    sleep: async () => {},
    attempts: 2,
    log: () => {},
  })
  assert.equal(result.recovered, true)
  assert.equal(result.published, false)
  assert.equal(publishCalls, 1)
})

test('publishRelease: a non-conflict publish failure is fatal', async () => {
  const sha = 'a'.repeat(40)
  await assert.rejects(
    publishRelease({
      context: { version: '0.3.2', headSha: sha, packageName: 'dsh-git-activity' },
      readPackument: async () => stateWithLatest(),
      runPublish: async () => ({ ok: false, output: 'npm error code E401 Unauthorized' }),
      sleep: async () => {},
      log: () => {},
    }),
    error => error.code === 'NPM_PUBLISH_FAILED',
  )
})

test('createGithubRelease refuses missing/mismatched npm versions and skips existing releases', async () => {
  const sha = 'a'.repeat(40)
  const context = { tag: 'v0.3.2', version: '0.3.2', headSha: sha }
  let created = 0
  const createRelease = async () => { created += 1 }

  await assert.rejects(
    createGithubRelease({
      context,
      readPackument: async () => stateWithLatest(),
      getRelease: async () => ({ exists: false }),
      createRelease,
      log: () => {},
    }),
    error => error.code === 'NPM_NOT_VISIBLE',
  )
  await assert.rejects(
    createGithubRelease({
      context,
      readPackument: async () => ({ versions: { '0.3.2': { gitHead: 'b'.repeat(40) } }, 'dist-tags': { latest: '0.3.2' } }),
      getRelease: async () => ({ exists: false }),
      createRelease,
      log: () => {},
    }),
    error => error.code === 'NPM_GITHEAD_MISMATCH',
  )
  await assert.rejects(
    createGithubRelease({
      context,
      readPackument: async () => ({
        versions: { '0.3.2': { gitHead: sha } },
        'dist-tags': { latest: '0.3.3' },
      }),
      getRelease: async () => ({ exists: false }),
      createRelease,
      log: () => {},
    }),
    error => error.code === 'NPM_NOT_LATEST',
  )
  assert.equal(created, 0)

  const skipped = await createGithubRelease({
    context,
    readPackument: async () => stateWithLatest(),
    getRelease: async () => ({ exists: true, isDraft: false, url: 'https://example.test/release' }),
    createRelease,
    log: () => {},
  })
  assert.equal(skipped.created, false)
  assert.equal(created, 0)

  await assert.rejects(
    createGithubRelease({
      context,
      readPackument: async () => stateWithLatest(),
      getRelease: async () => ({ exists: true, isDraft: true }),
      createRelease,
      log: () => {},
    }),
    error => error.code === 'RELEASE_DRAFT_EXISTS',
  )
})

test('rerun after npm publish succeeded but GitHub Release failed only creates the release', async () => {
  const sha = 'a'.repeat(40)
  const context = { tag: 'v0.3.2', version: '0.3.2', headSha: sha, packageName: 'dsh-git-activity' }
  const state = { versions: { '0.3.2': { gitHead: sha } }, 'dist-tags': { latest: '0.3.2' } }
  let publishCalls = 0
  let releaseCreates = 0
  const readPackument = async () => structuredClone(state)
  const publishResult = await publishRelease({
    context,
    readPackument,
    runPublish: async () => {
      publishCalls += 1
      return { ok: true, output: '' }
    },
    sleep: async () => {},
    log: () => {},
  })
  assert.equal(publishResult.skipped, true)
  assert.equal(publishCalls, 0)
  const releaseResult = await createGithubRelease({
    context,
    readPackument,
    getRelease: async () => ({ exists: false }),
    createRelease: async () => { releaseCreates += 1 },
    log: () => {},
  })
  assert.equal(releaseResult.created, true)
  assert.equal(releaseCreates, 1)

  const alreadyThere = await createGithubRelease({
    context,
    readPackument,
    getRelease: async () => ({ exists: true, isDraft: false }),
    createRelease: async () => { releaseCreates += 1 },
    log: () => {},
  })
  assert.equal(alreadyThere.created, false)
  assert.equal(releaseCreates, 1)
})

test('publish workflow is tag-triggered, keeps its filename, and runs verify → test → publish → release', () => {
  const workflow = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8')
  const code = workflow.split('\n').filter(line => !/^\s*#/.test(line)).join('\n')
  assert.match(code, /push:\s*\n\s*tags:\s*\[['"]v\*['"]\]/)
  assert.match(code, /workflow_dispatch:/)
  assert.doesNotMatch(code, /^\s*release:\s*$/m)
  assert.match(code, /contents:\s*write/)
  assert.match(code, /id-token:\s*write/)
  const verify = code.indexOf('release-ci.mjs verify')
  const tests = code.indexOf('npm test && npm run check')
  const publish = code.indexOf('release-ci.mjs publish')
  const release = code.indexOf('release-ci.mjs release')
  assert.ok(verify !== -1 && tests > verify && publish > tests && release > publish)
  assert.match(code, /concurrency:/)
  assert.match(code, /queue:\s*max/)
  assert.match(code, /cancel-in-progress:\s*false/)
  assert.match(code, /GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/)
})

test('readReleaseContext verifies the real git tag commit, package version and market index', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-git-activity-release-context-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'market'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-git-activity', version: '0.3.2' }))
  writeFileSync(join(dir, 'market/index.json'), JSON.stringify({
    plugins: [{ name: 'dsh-git-activity', versions: [{ version: '0.3.2' }] }],
  }))
  const git = args => execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
  git(['init', '-q'])
  git(['config', 'user.name', 'Release Test'])
  git(['config', 'user.email', 'release-test@example.invalid'])
  git(['add', '.'])
  git(['commit', '-qm', 'fixture'])
  git(['tag', '-a', 'v0.3.2', '-m', 'fixture'])

  const context = readReleaseContext('v0.3.2', dir)
  assert.equal(context.version, '0.3.2')
  assert.equal(context.headSha, context.tagCommitSha)
  assert.equal(context.packageName, 'dsh-git-activity')

  writeFileSync(join(dir, 'after-tag.txt'), 'a newer commit\n')
  git(['add', 'after-tag.txt'])
  git(['commit', '-qm', 'after tag'])
  assert.throws(
    () => readReleaseContext('v0.3.2', dir),
    error => error.code === 'TAG_COMMIT_MISMATCH',
  )
  assert.throws(
    () => readReleaseContext('v0.3.3', dir),
    error => error.code === 'TAG_NOT_FOUND',
  )
})

test('local release script exposes help and package.json exposes the release command', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.scripts.release, 'node scripts/release.mjs')
  const output = execFileSync(process.execPath, ['scripts/release.mjs', '--help'], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.match(output, /Usage: npm run release/)
  assert.match(output, /--push/)
  assert.match(output, /--dry-run/)
})
