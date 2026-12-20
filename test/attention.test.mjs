import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  ATTENTION_SNOOZE_MS,
  applyAttentionAction,
  buildAttention,
  buildDigest,
  collectAgentWork,
  commitTypeOf,
  groupCommitsByType,
  parseStatus,
  readAttentionState,
  readAttributionState,
  writeAttentionState,
  writeAttributionState,
} from '../index.js'

function withTempHome(run) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'ga-home-'))
  process.env.DSH_HOME = home
  try {
    return run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

test('parseStatus keeps all entries shared with the first 12 card files', () => {
  const output = Array.from({ length: 15 }, (_, index) => ` M file-${index}.txt`).join('\n')
  const dirty = parseStatus(output)
  assert.equal(dirty.total, 15)
  assert.equal(dirty.files.length, 12)
  assert.equal(dirty.entries.length, 15)
  assert.equal(dirty.files[0], dirty.entries[0])
  assert.equal(dirty.paths.length, 15)
  assert.equal(dirty.entries[0].code, 'M')
  assert.equal(dirty.entries[0].path, 'file-0.txt')
})

test('Conventional Commit classification groups known types and keeps unknown last', () => {
  assert.equal(commitTypeOf('feat(ui): attention panel'), 'feat')
  assert.equal(commitTypeOf('fix!: avoid stale attribution'), 'fix')
  assert.equal(commitTypeOf('docs: explain worktrees'), 'docs')
  assert.equal(commitTypeOf('Merge branch main'), 'other')
  assert.equal(commitTypeOf('plain subject'), 'other')

  const groups = groupCommitsByType([
    { subject: 'docs: readme' },
    { subject: 'feat: one' },
    { subject: 'plain subject' },
    { subject: 'fix: two' },
    { subject: 'feat(ui): three' },
    { subject: 'perf: faster' },
  ])
  assert.deepEqual(groups.map(group => [group.type, group.commits.length]), [
    ['feat', 2],
    ['fix', 1],
    ['perf', 1],
    ['docs', 1],
    ['other', 1],
  ])
})

test('attribution state drops moved-away directories but keeps deleted files in live repos', () => {
  withTempHome(home => {
    const repo = join(home, 'repo')
    mkdirSync(repo, { recursive: true })
    mkdirSync(join(repo, '.git'))
    writeFileSync(join(repo, 'still-here.txt'), 'x')
    const oldPath = join(home, 'moved-away', 'repo', 'old.txt')
    const deletedInRepo = join(repo, 'deleted.txt')
    const deletedDirInRepo = join(repo, 'removed-dir', 'nested', 'gone.txt')
    const at = Date.now()
    const entries = {
      [join(repo, 'still-here.txt')]: { sessionId: 's1', title: 'one', at, source: 'log' },
      [deletedInRepo]: { sessionId: 's2', title: 'two', at, source: 'turn' },
      [deletedDirInRepo]: { sessionId: 's4', title: 'four', at, source: 'log' },
      [oldPath]: { sessionId: 's3', title: 'old', at, source: 'log' },
    }
    const file = join(home, 'git-activity', 'attribution.json')
    mkdirSync(join(home, 'git-activity'), { recursive: true })
    writeFileSync(file, JSON.stringify({
      version: 3,
      entries,
      sessions: { s1: { lastSeq: 4 } },
      windows: [],
    }))

    const state = readAttributionState()
    assert.equal(state.pruned, 1)
    assert.deepEqual([...state.entries.keys()].sort(), [
      deletedInRepo,
      deletedDirInRepo,
      join(repo, 'still-here.txt'),
    ].sort())
    assert.equal(state.sessions.get('s1').lastSeq, 4)
    // 再次读回写后的状态已经不含失效路径。
    writeAttributionState(state)
    assert.equal(readAttributionState().pruned, 0)
  })
})

test('attention state round-trips only valid snooze/resolve fields', () => {
  withTempHome(() => {
    const state = { version: 1, items: {} }
    applyAttentionAction(state, { action: 'snooze', id: 'a' }, 1000, [{ id: 'a', signature: 'sig' }])
    applyAttentionAction(state, { action: 'resolve', id: 'b' }, 1000, [{ id: 'b', signature: 'sig-b' }])
    assert.deepEqual(state.items.a, { snoozeUntil: 1000 + ATTENTION_SNOOZE_MS })
    assert.deepEqual(state.items.b, { doneSignature: 'sig-b' })
    writeAttentionState(state)
    assert.deepEqual(readAttentionState(), { version: 1, items: state.items })
    applyAttentionAction(state, { action: 'restore', id: 'a' }, 1000, [])
    assert.equal(state.items.a, undefined)
    applyAttentionAction(state, { action: 'clearAll' }, 1000, [])
    assert.deepEqual(state.items, {})
  })
})

function attentionFixture(now) {
  const logFile = {
    code: 'M',
    path: 'src/agent.ts',
    session: { id: 's1', title: 'Agent feature', at: now - 3600_000, source: 'log' },
  }
  return [{
    id: 'workspace:w1',
    title: 'Demo',
    repos: [{
      root: '/tmp/demo',
      name: 'demo',
      branch: 'main',
      detached: false,
      upstream: 'origin/main',
      lastCommit: { sha: 'abc123', at: new Date(now - 86_400_000).toISOString(), subject: 'fix: base' },
      commitsInRange: 4,
      ahead: 2,
      dirty: { total: 1, files: [logFile], entries: [logFile] },
      stale: {
        daysSinceDirty: 9,
        signals: [
          { kind: 'dirty', days: 9 },
          { kind: 'unpushed', days: 4, count: 2 },
        ],
      },
    }],
  }]
}

test('attention promotes agent-dirty work, keeps independent unpushed items and snoozes/resolves by signature', () => {
  const now = 1_800_000_000_000
  const projects = attentionFixture(now)
  const state = { version: 1, items: {} }
  const first = buildAttention(projects, state, now)
  assert.deepEqual(first.items.map(item => item.kind), ['agent-dirty', 'unpushed'])
  assert.equal(first.counts.active, 2)
  assert.equal(first.items[0].severity, 'high')
  assert.equal(first.items[0].sessions[0].id, 's1')
  assert.equal(first.items[0].files, 1)
  assert.equal(first.items[0].days, 9)

  applyAttentionAction(state, { action: 'snooze', id: first.items[0].id }, now, first.items)
  const snoozed = buildAttention(projects, state, now + 1000)
  assert.deepEqual(snoozed.items.map(item => item.kind), ['unpushed'])
  assert.equal(snoozed.counts.snoozed, 1)
  const afterSnooze = buildAttention(projects, state, now + ATTENTION_SNOOZE_MS + 1)
  assert.ok(afterSnooze.items.some(item => item.kind === 'agent-dirty'))

  const resolvedState = { version: 1, items: {} }
  applyAttentionAction(resolvedState, { action: 'resolve', id: first.items[0].id }, now, first.items)
  const resolved = buildAttention(projects, resolvedState, now + 1000)
  assert.deepEqual(resolved.items.map(item => item.kind), ['unpushed'])
  assert.equal(resolved.counts.resolved, 1)

  // 文件集合变了 → 指纹变化 → 曾标记已处理的问题应重新出现。
  projects[0].repos[0].dirty.entries = [
    ...projects[0].repos[0].dirty.entries,
    { code: '??', path: 'src/new.ts', session: { ...logFileSession(now), id: 's1' } },
  ]
  projects[0].repos[0].dirty.total = 2
  const changed = buildAttention(projects, resolvedState, now + 2000)
  assert.equal(changed.items[0].kind, 'agent-dirty')
  assert.equal(changed.items[0].files, 2)
  assert.equal(changed.counts.resolved, 0)
})

function logFileSession(now) {
  return { id: 's1', title: 'Agent feature', at: now, source: 'log' }
}

test('agent work ledger aggregates per Session and reports unattributed dirty files', () => {
  const now = 1_800_000_000_000
  const fileA = {
    code: 'M', path: 'a.ts',
    session: { id: 's1', title: 'Session one', at: now - 10_000, source: 'log' },
  }
  const fileB = {
    code: 'M', path: 'b.ts',
    session: { id: 's1', title: 'Session one', at: now - 5000, source: 'log' },
  }
  const fileC = {
    code: '??', path: 'c.ts',
    session: { id: 's2', title: '', at: now - 3000, source: 'window' },
  }
  const untagged = { code: 'M', path: 'd.ts' }
  const entries = [fileA, fileB, fileC, untagged]
  const projects = [{
    id: 'workspace:w1',
    title: 'Demo',
    repos: [{
      root: '/tmp/demo',
      name: 'demo',
      branch: 'main',
      dirty: { total: 4, files: entries, entries },
    }],
  }]
  const work = collectAgentWork(projects)
  assert.equal(work.totals.sessions, 2)
  assert.equal(work.totals.files, 3)
  assert.equal(work.totals.unattributedFiles, 1)
  assert.equal(work.totals.repos, 1)
  const byId = new Map(work.sessions.map(session => [session.sessionId, session]))
  const first = byId.get('s1')
  const second = byId.get('s2')
  assert.ok(first && second)
  assert.equal(first.confidence, 'recorded')
  assert.deepEqual(first.sources, ['log'])
  assert.equal(first.files.length, 2)
  assert.equal(first.lastAt, now - 5000)
  assert.equal(second.confidence, 'inferred')
  assert.deepEqual(second.sources, ['window'])
})

function digestBoard() {
  const now = 1_800_000_000_000
  return {
    days: 14,
    totals: {
      repos: 1, workspaces: 1, commits: 4, uncommittedFiles: 2, dirtyRepos: 1,
    },
    attention: {
      items: [
        {
          kind: 'agent-dirty', severity: 'high', projectTitle: 'Demo', repoName: 'demo',
          files: 2, days: 3, count: 0, sessions: [{ id: 's1' }],
        },
        {
          kind: 'unpushed', severity: 'medium', projectTitle: 'Demo', repoName: 'demo',
          files: 0, days: 4, count: 2, sessions: [],
        },
        {
          kind: 'dirty', severity: 'medium', projectTitle: 'Other', repoName: 'other',
          files: 1, days: 8, count: 0, sessions: [],
        },
        {
          kind: 'no-upstream', severity: 'low', projectTitle: 'Local', repoName: 'local',
          branch: 'main', files: 0, days: 0, count: 1, sessions: [],
        },
      ],
    },
    since: {
      at: new Date(now - 2 * 3600_000).toISOString(),
      commits: 2,
      items: [{ title: 'Demo', commits: 2, latest: [{ subject: 'feat: follow-up panel' }] }],
    },
    projects: [{
      title: 'Demo',
      repos: [{
        branch: 'main',
        commitsInRange: 4,
        dirty: { total: 2 },
        commits: [
          { short: 'aaa1111', subject: 'feat: attention panel', at: new Date(now - 3600_000).toISOString() },
          { short: 'bbb2222', subject: 'feat(ui): worktrees', at: new Date(now - 7200_000).toISOString() },
          { short: 'ccc3333', subject: 'fix: stale path migration', at: new Date(now - 10800_000).toISOString() },
          { short: 'ddd4444', subject: 'Update docs please', at: new Date(now - 14400_000).toISOString() },
        ],
        stale: { signals: [{ kind: 'unpushed', days: 4, count: 2 }] },
      }],
    }],
  }
}

test('digest leads with top follow-ups and since-last-visit, then groups commits by type', () => {
  const board = digestBoard()
  const zh = buildDigest(board, {
    days: 14, language: 'zh', nowMs: 1_800_000_000_000, maxCommits: 8,
  })
  assert.match(zh, /^# 项目进展 · 近 14 天/m)
  assert.match(zh, /## 需要你跟进（4）/)
  assert.match(zh, /Agent feature|未提交文件仍连着 1 个会话/m)
  assert.match(zh, /另有一项|另有 1 项，见完整看板/)
  assert.match(zh, /下一步：打开对应会话确认改动/)
  assert.doesNotMatch(zh, /可选的|可选\*\* Local/)
  assert.match(zh, /## 自上次查看以来（2 小时前）/)
  assert.match(zh, /Demo：\+2 个提交/)
  assert.match(zh, /\*\*feat\*\*（2）/)
  assert.match(zh, /\*\*fix\*\*（1）/)
  assert.match(zh, /\*\*其他\*\*（1）/)
  const featIndex = zh.indexOf('**feat**')
  const fixIndex = zh.indexOf('**fix**')
  const otherIndex = zh.indexOf('**其他**')
  assert.ok(featIndex < fixIndex && fixIndex < otherIndex)

  const en = buildDigest(board, {
    days: 14, language: 'en', nowMs: 1_800_000_000_000, maxCommits: 8,
  })
  assert.match(en, /## Needs follow-up \(4\)/)
  assert.match(en, /Since last visit \(2 h ago\)/)
  assert.match(en, /\*\*feat\*\* \(2\)/)
  assert.match(en, /\*\*other\*\* \(1\)/)
})

test('digest tolerates boards without attention or since data', () => {
  const board = digestBoard()
  delete board.attention
  delete board.since
  const markdown = buildDigest(board, {
    days: 7, language: 'zh', nowMs: 1_800_000_000_000, maxCommits: 1,
  })
  assert.doesNotMatch(markdown, /需要你跟进/)
  assert.doesNotMatch(markdown, /自上次查看以来/)
  assert.match(markdown, /另有 3 条提交未列出/)
  assert.match(markdown, /⚠️ 2 个提交已 4 天未推送/)
})
