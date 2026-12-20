import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'

const clientPath = fileURLToPath(new URL('../client.js', import.meta.url))

function loadClient() {
  const source = readFileSync(clientPath, 'utf8')
  const marker = '    // ---------------------------------------------------------------- 插件'
  assert.ok(source.includes(marker), 'client factory marker still exists')
  const instrumented = source.replace(marker, [
    '    globalThis.__gaTest = {',
    '      EN, ZH, AttentionSection, AgentWorkLedger, WorktreeList, SessionLinks, RepoChips,',
    '      attentionReason, attentionNext,',
    '      setFallback: () => { translate = fallbackTranslate },',
    '    }',
    '',
    marker,
  ].join('\n'))

  let captured = null
  const context = vm.createContext({
    console,
    navigator: { language: 'zh-CN' },
    window: {
      __ModuleLoader__: {
        load(definition) {
          captured = definition
        },
      },
    },
  })
  vm.runInNewContext(instrumented, context, { filename: clientPath })
  assert.ok(captured !== null && typeof captured.factory === 'function')
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useCallback: fn => fn,
    useEffect() {},
    useMemo: fn => fn(),
    useRef: value => ({ current: value }),
    useState: value => [value, () => {}],
  }
  captured.factory(name => {
    if (name === 'react') return react
    throw new Error(`unexpected client require: ${name}`)
  })
  const api = context.__gaTest
  assert.ok(api !== undefined)
  api.context = context
  return api
}

function flatten(node, output = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return output
  if (Array.isArray(node)) {
    for (const item of node) flatten(item, output)
    return output
  }
  if (typeof node === 'object' && node.type !== undefined) {
    if (typeof node.type === 'function') {
      const children = node.children.length <= 1 ? node.children[0] : node.children
      return flatten(node.type({ ...node.props, children }), output)
    }
    output.push(node)
    flatten(node.children, output)
    return output
  }
  return output
}

function text(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      const children = node.children.length <= 1 ? node.children[0] : node.children
      return text(node.type({ ...node.props, children }))
    }
    if (node.children === undefined) return ''
    return text(node.children)
  }
  return String(node)
}

function find(node, predicate) {
  return flatten(node).filter(predicate)
}

test('client dictionaries have matching keys and all literal translate() keys exist', () => {
  const api = loadClient()
  const en = new Set(Object.keys(api.EN))
  const zh = new Set(Object.keys(api.ZH))
  assert.deepEqual([...en].filter(key => !zh.has(key)), [])
  assert.deepEqual([...zh].filter(key => !en.has(key)), [])

  const source = readFileSync(clientPath, 'utf8')
  const literal = /translate\(['"]([^'"]+)['"]/g
  for (const match of source.matchAll(literal)) {
    assert.ok(en.has(match[1]), `missing EN key: ${match[1]}`)
    assert.ok(zh.has(match[1]), `missing ZH key: ${match[1]}`)
  }
  for (const key of [
    'attention.reason.agentDirty', 'attention.reason.agentDirtyDays', 'attention.reason.dirty',
    'attention.reason.unpushed', 'attention.reason.noUpstream', 'attention.next.agentDirty',
    'attention.severity.high', 'ledger.source.log', 'ledger.source.window',
  ]) {
    assert.ok(en.has(key) && zh.has(key), key)
  }
})

test('AttentionSection renders reason, next step, Session links and action callbacks', () => {
  const api = loadClient()
  api.setFallback()
  const calls = []
  const item = {
    id: 'workspace:w1::/repo::agent-dirty',
    kind: 'agent-dirty',
    severity: 'high',
    projectId: 'workspace:w1',
    projectTitle: '演示项目',
    repoName: 'demo',
    repoPath: '/tmp/demo',
    branch: 'main',
    files: 2,
    days: 4,
    count: 0,
    sessions: [{ id: 'session-1234567890', title: '实现新面板' }],
  }
  const tree = api.AttentionSection({
    attention: { items: [item], counts: { active: 1, snoozed: 1, resolved: 1 } },
    busyId: null,
    onSnooze: id => calls.push(['snooze', id]),
    onResolve: id => calls.push(['resolve', id]),
    onRestoreAll: () => calls.push(['restoreAll']),
    onOpenSession: id => calls.push(['session', id]),
    onFocusProject: id => calls.push(['focus', id]),
  })
  const rendered = text(tree)
  assert.match(rendered, /需要跟进/)
  assert.match(rendered, /演示项目/)
  assert.match(rendered, /优先/)
  assert.match(rendered, /2 个未提交文件仍连着 1 个会话的改动/)
  assert.match(rendered, /最早的已放 4 天/)
  assert.match(rendered, /打开对应会话确认改动/)
  assert.match(rendered, /恢复静默项（2）/)

  const buttons = find(tree, node => node.type === 'button')
  const byText = label => buttons.find(button => text(button) === label)
  byText('实现新面板').props.onClick()
  byText('稍后提醒（1 天）').props.onClick()
  byText('已处理').props.onClick()
  byText('演示项目').props.onClick()
  byText('恢复静默项（2）').props.onClick()
  assert.deepEqual(calls, [
    ['session', 'session-1234567890'],
    ['snooze', item.id],
    ['resolve', item.id],
    ['focus', 'workspace:w1'],
    ['restoreAll'],
  ])

  // English fallback has no raw keys either.
  api.context.navigator.language = 'en-US'
  api.setFallback()
  const english = text(api.AttentionSection({
    attention: { items: [{ ...item, days: 0 }], counts: { active: 1, snoozed: 0, resolved: 0 } },
    busyId: null,
  }))
  assert.match(english, /Needs follow-up/)
  assert.match(english, /still linked to 1 Session/)
  assert.match(english, /Open the linked Session/)
})

test('AgentWorkLedger renders evidence, paths, Session link and unattributed note', () => {
  const api = loadClient()
  api.setFallback()
  const opened = []
  const now = 1_800_000_000_000
  const tree = api.AgentWorkLedger({
    agentWork: {
      sessions: [{
        sessionId: 'session-abc123',
        title: '整理看板',
        lastAt: now - 60_000,
        sources: ['log', 'window'],
        confidence: 'recorded',
        files: [
          { projectTitle: '演示', repoName: 'demo', path: 'src/a.ts', source: 'log' },
          { projectTitle: '演示', repoName: 'demo', path: 'src/b.ts', source: 'window' },
        ],
      }],
      totals: { sessions: 1, files: 2, totalDirty: 3, unattributedFiles: 1 },
    },
    onOpenSession: id => opened.push(id),
    nowMs: now,
  })
  const rendered = text(tree)
  assert.match(rendered, /Agent 工作账本/)
  assert.match(rendered, /1 个会话 · 2 个有归属的文件/)
  assert.match(rendered, /整理看板/)
  assert.match(rendered, /已记录/)
  assert.match(rendered, /文件工具日志 \/ 时间窗推断/)
  assert.match(rendered, /演示 · demo\/src\/a\.ts/)
  assert.match(rendered, /另有 1 个未提交文件没有会话归属/)
  const button = find(tree, node => node.type === 'button' && text(node) === '打开会话')[0]
  button.props.onClick()
  assert.deepEqual(opened, ['session-abc123'])

  // Inferred-only work gets the inferred badge and no misleading "recorded".
  const inferred = api.AgentWorkLedger({
    agentWork: {
      sessions: [{
        sessionId: 'session-inferred',
        title: '',
        lastAt: null,
        sources: ['window'],
        confidence: 'inferred',
        files: [{ projectTitle: 'Demo', repoName: 'demo', path: 'x.ts', source: 'window' }],
      }],
      totals: { sessions: 1, files: 1, totalDirty: 1, unattributedFiles: 0 },
    },
    nowMs: now,
  })
  assert.match(text(inferred), /未命名会话/)
  assert.match(text(inferred), /推断/)
  assert.doesNotMatch(text(inferred), /已记录/)
})

test('WorktreeList renders only multi-worktree repos with branch, dirty, reclaimable and Sessions', () => {
  const api = loadClient()
  api.setFallback()
  const opened = []
  assert.equal(api.WorktreeList({
    repo: { worktrees: [{ path: '/repo', branch: 'main', main: true, dirty: { total: 0 }, sessions: [] }] },
    onOpenSession: () => {},
  }), null)

  const tree = api.WorktreeList({
    repo: {
      worktreeTotal: 2,
      worktrees: [
        {
          path: '/repo', branch: 'main', main: true, shortHead: 'aaaaaaa', exists: true,
          dirty: { total: 1 }, sessions: [],
        },
        {
          path: '/repo/.agents/worktrees/feature', branch: 'feature', main: false,
          shortHead: 'bbbbbbb', exists: true, dirty: { total: 0 }, merged: true,
          reclaimable: true, locked: false, prunable: false, detached: false,
          sessions: [{ id: 'session-live', title: '并行会话', live: true }],
        },
      ],
    },
    onOpenSession: id => opened.push(id),
  })
  const rendered = text(tree)
  assert.match(rendered, /Worktrees（2）/)
  assert.match(rendered, /主检出/)
  assert.match(rendered, /feature/)
  assert.match(rendered, /1 处未提交/)
  assert.match(rendered, /已合并 · 可回收/)
  assert.match(rendered, /并行会话/)
  assert.match(rendered, /没有 DSH 会话/)
  const sessionButton = find(tree, node => node.type === 'button' && text(node) === '并行会话')[0]
  sessionButton.props.onClick()
  assert.deepEqual(opened, ['session-live'])

  const chips = api.RepoChips({
    repo: {
      branch: 'main', upstream: 'origin/main', dirty: { total: 0 }, ahead: 0, behind: 0,
      worktreeTotal: 2, worktrees: [{}, {}],
    },
  })
  assert.match(text(chips), /2 个 worktree/)
})
