import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  collectBoard,
  listWorkspacesFromRegistry,
  normalizeOptions,
  parseWorktreeList,
  readRepo,
} from '../index.js'

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function makeRepo(context) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ga-repo-')))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'Test User'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  return dir
}

function commit(dir, message, files) {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-m', message])
  return git(dir, ['rev-parse', 'HEAD']).trim()
}

test('parseWorktreeList handles main, detached, locked and prunable entries', () => {
  const output = [
    'worktree /tmp/main',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /tmp/detached',
    'HEAD 2222222222222222222222222222222222222222',
    'detached',
    'locked busy with review',
    '',
    'worktree /tmp/gone',
    'HEAD 3333333333333333333333333333333333333333',
    'branch refs/heads/old',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\n')
  const list = parseWorktreeList(output)
  assert.equal(list.length, 3)
  assert.equal(list[0].branch, 'main')
  assert.equal(list[0].detached, false)
  assert.equal(list[1].detached, true)
  assert.equal(list[1].locked, true)
  assert.equal(list[1].lockedReason, 'busy with review')
  assert.equal(list[2].prunable, true)
  assert.equal(list[2].prunableReason, 'gitdir file points to non-existent location')
})

test('readRepo keeps attribution for deleted files and all dirty entries; collectBoard strips internals', async t => {
  const root = makeRepo(t)
  const parent = realpathSync(join(root, '..'))
  const sha = commit(root, 'feat: initial files', {
    'a.txt': 'one\n',
    'b.txt': 'two\n',
    '你好 space.txt': 'unicode\n',
  })
  // modify one tracked file, delete another, add an untracked file with spaces
  writeFileSync(join(root, 'a.txt'), 'one changed\n')
  rmSync(join(root, 'b.txt'))
  writeFileSync(join(root, 'new file.txt'), 'new\n')

  const now = Date.now()
  const attribution = new Map([
    [join(root, 'a.txt'), { sessionId: 's1', title: 'Agent one', at: now, turn: 1, source: 'log' }],
    [join(root, 'b.txt'), { sessionId: 's2', title: 'Agent two', at: now - 1000, turn: 1, source: 'turn' }],
  ])
  const options = normalizeOptions({ days: 14, maxWorktrees: 4 })
  const repo = await readRepo(root, { ...options, attribution })
  assert.equal(repo.branch, 'main')
  assert.equal(repo.dirty.total, 3)
  assert.equal(repo.dirty.entries.length, 3)
  const fileA = repo.dirty.entries.find(file => file.path === 'a.txt')
  const fileB = repo.dirty.entries.find(file => file.path === 'b.txt')
  assert.equal(fileA.session.id, 's1')
  assert.equal(fileA.session.source, 'log')
  assert.equal(fileB.session.id, 's2')
  assert.equal(repo.dirty.files.includes(fileA), true)

  const workspace = {
    id: 'w1',
    title: 'Demo',
    path: root,
    sessionIds: ['s1', 's2'],
    updatedAt: new Date(now - 1000).toISOString(),
  }
  const board = await collectBoard(options, {
    listWorkspaces: () => [workspace],
    hiddenIds: () => [],
    attribution: () => attribution,
    attributionWindows: () => [],
    attentionState: () => ({ version: 1, items: {} }),
    listSessions: () => [],
    seenAt: () => null,
  })
  assert.equal(board.ok, true)
  assert.equal(board.attention.items[0].kind, 'agent-dirty')
  assert.equal(board.attention.items[0].severity, 'high')
  assert.equal(board.attention.items[0].files, 2)
  assert.equal(board.attention.items[0].sessions.length, 2)
  assert.equal(board.agentWork.sessions.length, 2)
  assert.equal(board.agentWork.totals.files, 2)
  assert.equal(board.agentWork.totals.unattributedFiles, 1)
  const boardRepo = board.projects[0].repos[0]
  assert.equal('entries' in boardRepo.dirty, false)
  assert.equal('paths' in boardRepo.dirty, false)
  assert.equal(boardRepo.lastCommit.sha, sha)
  assert.equal(JSON.stringify(board).includes('"_entries"'), false)
  // parent is only used to ensure temp path exists
  assert.equal(typeof parent, 'string')
})

test('readRepo exposes worktrees with dirty counts, merged/reclaimable state and session links', async t => {
  const root = makeRepo(t)
  const parent = realpathSync(join(root, '..'))
  commit(root, 'feat: base', { 'base.txt': 'base\n' })

  const featurePath = join(parent, 'wt-feature')
  const cleanPath = join(parent, 'wt-clean')
  git(root, ['worktree', 'add', '-b', 'feature', featurePath])
  git(root, ['worktree', 'add', '-b', 'clean-branch', cleanPath])
  t.after(() => {
    // worktrees are inside parent temp; `rmSync(root)` won't remove siblings, clean them explicitly.
    rmSync(featurePath, { recursive: true, force: true })
    rmSync(cleanPath, { recursive: true, force: true })
  })
  const featureReal = realpathSync(featurePath)
  const cleanReal = realpathSync(cleanPath)
  writeFileSync(join(featureReal, 'wt.txt'), 'agent work\n')
  writeFileSync(join(root, 'base.txt'), 'dirty main\n')

  const now = Date.now()
  const attribution = new Map([
    [join(root, 'base.txt'), { sessionId: 's-main', title: 'Main agent', at: now, source: 'log' }],
    [join(featureReal, 'wt.txt'), { sessionId: 's-wt', title: 'Feature agent', at: now, source: 'window' }],
  ])
  const options = normalizeOptions({ days: 14, maxWorktrees: 8 })
  const repo = await readRepo(root, { ...options, attribution })
  assert.equal(repo.worktreeTotal, 3)
  assert.equal(repo.worktrees.length, 3)
  const main = repo.worktrees.find(item => item.main === true)
  const feature = repo.worktrees.find(item => item.branch === 'feature')
  const clean = repo.worktrees.find(item => item.branch === 'clean-branch')
  assert.ok(main && feature && clean)
  assert.equal(main.dirty.total, 1)
  assert.equal(feature.dirty.total, 1)
  assert.equal(feature.sessions[0].id, 's-wt')
  assert.equal(feature.sessions[0].source, 'window')
  assert.equal(feature.merged, true)
  assert.equal(feature.reclaimable, false)
  assert.equal(clean.dirty.total, 0)
  assert.equal(clean.merged, true)
  assert.equal(clean.reclaimable, true)

  // collectBoard attaches live Session cwd to the right worktree (longest path wins)
  // and removes Host-only entry arrays before returning to the browser.
  const board = await collectBoard(options, {
    listWorkspaces: () => [{
      id: 'w1', title: 'Demo', path: root, sessionIds: ['live-main', 'live-wt'], updatedAt: new Date(now).toISOString(),
    }],
    hiddenIds: () => [],
    attribution: () => attribution,
    attributionWindows: () => [],
    attentionState: () => ({ version: 1, items: {} }),
    listSessions: () => [
      { id: 'live-main', title: 'Live main', cwd: root },
      { id: 'live-wt', title: 'Live feature', cwd: featureReal },
    ],
    seenAt: () => null,
  })
  const boardRepo = board.projects[0].repos[0]
  const boardMain = boardRepo.worktrees.find(item => item.main === true)
  const boardFeature = boardRepo.worktrees.find(item => item.branch === 'feature')
  assert.ok(boardMain.sessions.some(item => item.id === 'live-main'))
  assert.ok(boardFeature.sessions.some(item => item.id === 'live-wt' && item.live === true))
  assert.ok(boardFeature.sessions.some(item => item.id === 's-wt'))
  assert.equal(boardFeature.dirty.total, 1)
  assert.equal(JSON.stringify(board).includes('"_entries"'), false)
  assert.equal('_entries' in boardFeature, false)
  assert.equal('entries' in boardRepo.dirty, false)
})

test('readRepo reports empty repository without failing', async t => {
  const root = makeRepo(t)
  const options = normalizeOptions({ days: 14 })
  const repo = await readRepo(root, options)
  assert.equal(repo.error, null)
  assert.equal(repo.commitsInRange, 0)
  assert.equal(repo.lastCommit, null)
  assert.equal(repo.dirty.total, 0)
  assert.deepEqual(repo.worktrees, [])
})

test('DSH 0.4 workspace environments resolve the project directory', async t => {
  const root = makeRepo(t)
  const sha = commit(root, 'feat: workspace environment', { 'readme.md': 'hello\n' })
  const workspace = {
    id: 'w-env',
    title: 'Environment workspace',
    defaultEnvironmentId: 'env-1',
    sessionIds: ['session-1'],
    updatedAt: new Date().toISOString(),
  }
  const registry = {
    environments: {
      mainDirectory(id) {
        assert.equal(id, 'env-1')
        return root
      },
    },
    list: () => [workspace],
  }
  const [mapped] = listWorkspacesFromRegistry(registry)
  assert.deepEqual(mapped, {
    id: workspace.id,
    title: workspace.title,
    path: root,
    sessionIds: workspace.sessionIds,
    updatedAt: workspace.updatedAt,
  })

  const options = normalizeOptions({ days: 14 })
  const board = await collectBoard(options, {
    listWorkspaces: () => listWorkspacesFromRegistry(registry),
    hiddenIds: () => [],
    attribution: () => new Map(),
    attributionWindows: () => [],
    attentionState: () => ({ version: 1, items: {} }),
    listSessions: () => [],
    seenAt: () => null,
  })
  assert.equal(board.projects.length, 1)
  assert.equal(board.projects[0].status, 'ok')
  assert.equal(board.projects[0].path, root)
  assert.equal(board.projects[0].repos.length, 1)
  assert.equal(board.projects[0].repos[0].lastCommit.sha, sha)
})

test('workspace mapping keeps DSH 0.3 paths and survives an unresolved environment', () => {
  const legacy = { id: 'legacy', title: 'Legacy', path: '/tmp/legacy', sessionIds: [], updatedAt: null }
  const broken = { id: 'broken', title: 'Broken', defaultEnvironmentId: 'missing', sessionIds: [] }
  const registry = {
    environments: {
      mainDirectory() {
        throw new Error('EnvironmentUnknownError')
      },
    },
    list: () => [legacy, broken],
  }
  const mapped = listWorkspacesFromRegistry(registry)
  assert.equal(mapped[0].path, '/tmp/legacy')
  assert.equal(mapped[1].path, '')
})
