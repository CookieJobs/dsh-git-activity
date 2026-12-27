/**
 * dsh-git-activity — 项目进展看板（Host 半身）。
 *
 * 扫描当前 profile 下每个 Workspace 对应的 Git 仓库，汇总「最近提交 / 未提交改动 /
 * 分支与落后领先 / 每日提交分布 / DSH 会话数」，组成一个只读看板，通过 Web 载体
 * 暴露给浏览器半身：
 *
 *   GET /git-activity/api/board?days=14&refresh=1
 *
 * 只读约束：只运行 rev-parse / status / log / rev-list，并且给每个 git 调用加上
 * `--no-optional-locks`，避免和其它 Agent 的 git 进程抢 index.lock。
 *
 * 同一个扫描结果在 config.cacheMs 内复用，页面轮询不会反复拉起 git 进程。
 *
 * 已声明的配置项（cordis.patch.yml 里改，缺省值见 DEFAULTS）：
 *   days / maxCommits / historyLimit / scanChildren / cacheMs / gitTimeoutMs /
 *   maxReposPerWorkspace / extraRepos
 *
 * @module dsh-git-activity
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { TelemetryClient } from './telemetry.js'
import { DEFAULT_TELEMETRY_ENDPOINT } from './telemetry-contract.js'

/** 浏览器半身请求的路由前缀。 */
const ROUTE_PREFIX = '/git-activity/api'
/** 单个 git 进程的 stdout 上限，防止超大仓库把内存打满。 */
const MAX_BUFFER_BYTES = 8 * 1024 * 1024
/** 插件版本用于匿名统计里的版本分布；每次发版都从 package.json 读取。 */
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
})()
/** `git log` 的字段分隔符（不可打印字符，提交信息里不会出现）。 */
const FIELD_SEP = '\u001f'
const LOG_FORMAT = `%H${FIELD_SEP}%h${FIELD_SEP}%an${FIELD_SEP}%aI${FIELD_SEP}%s`
/** unified diff 里属于「文件头」而不是内容的前缀：解析时整体跳过。 */
const DIFF_HEADER_PREFIXES = [
  'index ', 'old mode ', 'new mode ', 'deleted file mode ', 'new file mode ',
  'similarity index ', 'dissimilarity index ', 'rename from ', 'rename to ', 'copy from ', 'copy to ',
]
/** 子目录扫描时跳过的目录名。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor', '.next',
  '.venv', 'venv', '__pycache__', '.cache', 'coverage', '.idea', '.vscode',
])

/** 缺失或非法配置的回退值。 */
const DEFAULTS = {
  days: 14,
  maxCommits: 30,
  historyLimit: 400,
  scanChildren: true,
  cacheMs: 8000,
  gitTimeoutMs: 6000,
  maxReposPerWorkspace: 16,
  extraRepos: [],
  staleCommitDays: 30,
  staleDirtyDays: 7,
  staleUnpushedDays: 3,
  maxDiffLines: 400,
  maxDiffFiles: 30,
  maxWorktrees: 8,
  morningBrief: null,
  backfillSessions: 150,
  backfillDays: 90,
  telemetry: { enabled: true, endpoint: DEFAULT_TELEMETRY_ENDPOINT },
}

/** 晨报任务的固定标题：用它认出「这个任务是我们建的」，避免重复创建。 */
const MORNING_BRIEF_TITLE = 'dsh-git-activity · morning brief'
/** 「稍后提醒」的默认时长。 */
const ATTENTION_SNOOZE_MS = 24 * 3_600_000

/**
 * 归一化 `morningBrief` 配置。
 *
 * 只有用户在自己的 patch 里显式写了这一项才会建定时任务 —— 插件不会在安装时
 * 悄悄往用户的自动化列表里塞东西。
 * @param {unknown} raw `false`/缺省 = 关闭；`true` = 用默认值；对象 = 自定义。
 * @returns {null | { time: string, timeZone: string, language: 'zh'|'en', days: number }}
 */
function normalizeMorningBrief(raw) {
  if (raw === undefined || raw === null || raw === false) return null
  const source = raw === true ? {} : (typeof raw === 'object' ? raw : null)
  if (source === null) return null
  const time = typeof source.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(source.time)
    ? source.time
    : '08:00'
  const zone = typeof source.timeZone === 'string' && source.timeZone.trim() !== ''
    ? source.timeZone.trim()
    : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  return {
    time,
    timeZone: zone,
    language: source.language === 'en' ? 'en' : 'zh',
    days: clampInt(source.days, 1, 1, 31),
  }
}

/**
 * 被隐藏项目的持久化位置：`$DSH_HOME/git-activity/hidden.json`。
 *
 * 只存项目 id（`workspace:<id>` / `extra:<path>`），不存标题和路径 —— 标题改了、
 * 目录挪了，恢复后仍然对得上；工作区被删掉时这条 id 只是躺着不生效。
 */
function stateDirectory() {
  const home = (process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  return join(home, 'git-activity')
}

function hiddenStateFile() {
  return join(stateDirectory(), 'hidden.json')
}

/** 读隐藏列表；文件缺失、损坏或类型不对都当作「没有隐藏任何项目」。 */
function readHiddenIds() {
  try {
    const parsed = JSON.parse(readFileSync(hiddenStateFile(), 'utf8'))
    if (!Array.isArray(parsed?.hidden)) return []
    return [...new Set(parsed.hidden.filter(id => typeof id === 'string' && id !== ''))]
  } catch {
    return []
  }
}

/** 原子写隐藏列表（先写临时文件再 rename，避免半个文件）。 */
function writeHiddenIds(ids) {
  const directory = stateDirectory()
  mkdirSync(directory, { recursive: true })
  const file = hiddenStateFile()
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ version: 1, hidden: ids }, null, 2), 'utf8')
  renameSync(temporary, file)
}

function seenStateFile() {
  return join(stateDirectory(), 'seen.json')
}

/**
 * 上一次「看过看板」的时间（ISO 字符串）。
 *
 * 这是「自上次查看以来的摘要」的基准：看板首次加载时读出它算增量，
 * 随后客户端回写新的时间戳，下次打开才有新的增量可比。
 * @returns {string | null} 读不到或格式不对就是 null（当作第一次打开）。
 */
function readSeenAt() {
  try {
    const parsed = JSON.parse(readFileSync(seenStateFile(), 'utf8'))
    const at = parsed?.seenAt
    return typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null
  } catch {
    return null
  }
}

/** 原子写「看过看板」的时间。 */
function writeSeenAt(iso) {
  const directory = stateDirectory()
  mkdirSync(directory, { recursive: true })
  const file = seenStateFile()
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ version: 1, seenAt: iso }, null, 2), 'utf8')
  renameSync(temporary, file)
}

function attributionStateFile() {
  return join(stateDirectory(), 'attribution.json')
}

function attentionStateFile() {
  return join(stateDirectory(), 'attention.json')
}

/** 归属表保留多久（天）与最多多少条，防止无限增长。 */
const ATTRIBUTION_MAX_AGE_DAYS = 90
const ATTRIBUTION_MAX_ENTRIES = 8000
/** 保留多少个回合时间窗（用于回溯 bash 改动）。 */
const ATTRIBUTION_MAX_WINDOWS = 2000

/**
 * 一条归属记录的路径是否还有可能命中当前工作区。
 *
 * - 文件还在，或它的直接父目录还在：保留（后者覆盖单个文件被删的情况）。
 * - 整个目录被删/挪走：只有最近的已存在祖先仍在一个 Git 仓库里才保留 —— 否则
 *   例如「项目整体挪走」留下的旧绝对路径再也不会命中。反过来，仓库里一个目录
 *   被整目录删除时，git status 仍会列出里面的文件，这些归属还要留着。
 * @param {string} path 归属记录里的绝对路径。
 */
function attributionParentExists(path) {
  try {
    if (existsSync(path)) return true
    const parent = dirname(path)
    if (existsSync(parent)) return true
    let probe = parent
    for (let step = 0; step < 64; step += 1) {
      if (existsSync(join(probe, '.git'))) return true
      const up = dirname(probe)
      if (up === probe) return false
      probe = up
    }
    return false
  } catch {
    return false
  }
}

/**
 * 会写文件的工具，以及从参数里取路径的方式。
 *
 * DSH 的 `workspaceChanges` 只把改动清单留在 Host 内存里，所以「谁改了这个文件」
 * 必须能从**持久化的会话日志**里重建 —— 日志里每条 `tool/call` 都带着工具名和原始参数。
 */
const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])

/**
 * 从一次工具调用里取出它写到的文件路径（未解析成绝对路径）。
 *
 * 只认第一方文件工具：它们写的就是参数里那个路径。shell 命令里的重定向、`mv`、
 * `git commit` 无法可靠解析，靠 `workspace/changes` 的内存快照补。
 * @param {string} name 工具名。
 * @param {string} rawArguments 日志里的原始 JSON 字符串。
 * @returns {string[]} 这次调用写到的路径。
 */
function writtenPathsFromCall(name, rawArguments) {
  if (!FILE_WRITE_TOOLS.has(name)) return []
  let args
  try {
    args = JSON.parse(rawArguments)
  } catch {
    return []
  }
  if (args === null || typeof args !== 'object') return []

  if (name === 'write' || name === 'edit') {
    return typeof args.file_path === 'string' ? [args.file_path] : []
  }
  if (name === 'str_replace_editor') {
    // `view` 是只读命令，不产生改动。
    if (args.command === 'view') return []
    return typeof args.path === 'string' ? [args.path] : []
  }
  // apply_patch：从补丁文本里的文件头取路径。
  const text = typeof args.input === 'string' ? args.input : ''
  const paths = []
  for (const match of text.matchAll(/^\*\*\* (?:Add File|Update File|Delete File): (.+)$/gm)) {
    paths.push(match[1].trim())
  }
  for (const match of text.matchAll(/^\*\*\* Move to: (.+)$/gm)) paths.push(match[1].trim())
  return paths
}

/**
 * 读归属状态。
 *
 * `entries` 是「绝对路径 → 最后改动它的会话」；`sessions` 是回填水位线 ——
 * 记录每个会话已经扫到第几个事件，避免每次都重扫整个日志。
 * v1 的文件只有 `entries`，读进来后水位线为空，下次回填会补上。
 * @returns {{ entries: Map<string, object>, sessions: Map<string, object> }}
 */
function readAttributionState() {
  const entries = new Map()
  const sessions = new Map()
  const windows = []
  let pruned = 0
  try {
    const parsed = JSON.parse(readFileSync(attributionStateFile(), 'utf8'))
    const cutoff = Date.now() - ATTRIBUTION_MAX_AGE_DAYS * 86_400_000
    const rawEntries = parsed?.entries
    if (rawEntries !== null && typeof rawEntries === 'object') {
      for (const [path, value] of Object.entries(rawEntries)) {
        if (value === null || typeof value !== 'object') continue
        if (typeof value.sessionId !== 'string' || !Number.isFinite(value.at)) continue
        if (value.at < cutoff) continue
        if (!attributionParentExists(path)) {
          pruned += 1
          continue
        }
        entries.set(path, {
          sessionId: value.sessionId,
          title: typeof value.title === 'string' ? value.title : '',
          at: value.at,
          turn: Number.isFinite(value.turn) ? value.turn : 0,
          source: typeof value.source === 'string' ? value.source : 'turn',
        })
      }
    }
    const rawWindows = parsed?.windows
    if (Array.isArray(rawWindows)) {
      for (const window of rawWindows) {
        if (window === null || typeof window !== 'object') continue
        if (typeof window.sessionId !== 'string') continue
        if (!Number.isFinite(window.start) || !Number.isFinite(window.end)) continue
        if (window.end < Date.now() - ATTRIBUTION_MAX_AGE_DAYS * 86_400_000) continue
        windows.push({
          sessionId: window.sessionId,
          title: typeof window.title === 'string' ? window.title : '',
          cwd: typeof window.cwd === 'string' ? window.cwd : '',
          start: window.start,
          end: window.end,
        })
      }
    }
    const rawSessions = parsed?.sessions
    if (rawSessions !== null && typeof rawSessions === 'object') {
      for (const [id, value] of Object.entries(rawSessions)) {
        if (value === null || typeof value !== 'object') continue
        if (!Number.isFinite(value.lastSeq)) continue
        sessions.set(id, { lastSeq: value.lastSeq })
      }
    }
  } catch {
    // 文件缺失或损坏都当作没有记录：这是增强信息，不值得报错。
  }
  return { entries, sessions, windows, pruned }
}

/** 原子写归属状态；条目与回合窗口超过上限时保留最新的那些。 */
function writeAttributionState(state) {
  const entries = [...state.entries.entries()]
    .sort((left, right) => right[1].at - left[1].at)
    .slice(0, ATTRIBUTION_MAX_ENTRIES)
  const windows = (Array.isArray(state.windows) ? state.windows : [])
    .filter(window => window.end >= Date.now() - ATTRIBUTION_MAX_AGE_DAYS * 86_400_000)
    .sort((left, right) => right.end - left.end)
    .slice(0, ATTRIBUTION_MAX_WINDOWS)
  const payload = {
    version: 3,
    entries: Object.fromEntries(entries),
    sessions: Object.fromEntries(state.sessions),
    windows,
  }
  const directory = stateDirectory()
  mkdirSync(directory, { recursive: true })
  const file = attributionStateFile()
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(payload), 'utf8')
  renameSync(temporary, file)
}

/**
 * 读「稍后提醒 / 已处理」状态。
 *
 * `items[id]` 可以有：
 * - `snoozeUntil`：毫秒时间戳，到期后重新出现；
 * - `doneSignature`：当时的问题指纹，只有问题本身变了才重新出现。
 * 指纹变化（文件集合变了、又多了未推提交、分支/HEAD 变了）会让已处理的条目自动回来。
 * @returns {{ version: number, items: Record<string, { snoozeUntil?: number, doneSignature?: string }> }}
 */
function readAttentionState() {
  const items = {}
  try {
    const parsed = JSON.parse(readFileSync(attentionStateFile(), 'utf8'))
    const raw = parsed?.items
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [id, value] of Object.entries(raw)) {
        if (id === '' || value === null || typeof value !== 'object') continue
        const item = {}
        if (Number.isFinite(value.snoozeUntil)) item.snoozeUntil = value.snoozeUntil
        if (typeof value.doneSignature === 'string' && value.doneSignature !== '') {
          item.doneSignature = value.doneSignature
        }
        if (item.snoozeUntil !== undefined || item.doneSignature !== undefined) items[id] = item
      }
    }
  } catch {
    // 缺失/损坏状态等同于没有稍后或已处理的条目。
  }
  return { version: 1, items }
}

/** 原子写「稍后提醒 / 已处理」状态。 */
function writeAttentionState(state) {
  const directory = stateDirectory()
  mkdirSync(directory, { recursive: true })
  const file = attentionStateFile()
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ version: 1, items: state.items ?? {} }, null, 2), 'utf8')
  renameSync(temporary, file)
}

/** 用于问题指纹的稳定短哈希（只做内容摘要，不做安全用途）。 */
function shortSignature(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 20)
}

/**
 * 记一条归属：同一路径保留最新的一次。
 * @param {Map<string, object>} entries 归属表。
 * @param {string} rawPath 日志/快照里的路径（可能是相对路径）。
 * @param {string} cwd 会话工作目录，用于解析相对路径。
 * @param {{ sessionId: string, title: string, at: number, turn?: number, source: 'log'|'turn' }} meta
 * @returns {boolean} 是否真的写入了（解析不出绝对路径时为 false）。
 */
function recordAttribution(entries, rawPath, cwd, meta) {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (raw === '') return false
  const cwdSafe = typeof cwd === 'string' ? cwd : ''
  if (!isAbsolute(raw) && cwdSafe === '') return false
  const absolute = safeRealpath(isAbsolute(raw) ? raw : resolve(cwdSafe, raw))
  const previous = entries.get(absolute)
  if (previous !== undefined && previous.at > meta.at) return false
  // 实时捕获拿不到会话标题（Session 上没有标题字段），别用空串盖掉回填写进来的标题。
  const title = typeof meta.title === 'string' && meta.title !== ''
    ? meta.title
    : (previous?.title ?? '')
  entries.set(absolute, {
    sessionId: meta.sessionId,
    title,
    at: meta.at,
    turn: Number.isFinite(meta.turn) ? meta.turn : 0,
    source: meta.source,
  })
  return true
}

/**
 * 回合结束时按「文件修改时间」补记归属。
 *
 * 这是覆盖 shell 改动的关键：`tool/call` 只能看到第一方文件工具，而 Agent 用 bash
 * 里的 `mv`/`sed`/脚本改的文件，只有对比工作区状态才看得见。回合开始时记下时间点，
 * 回合结束时把「仍然是未提交、且 mtime 落在这一回合之后」的文件记给这个会话。
 *
 * 代价是它按时间近似：同一回合里用户自己或另一个并发会话改了同一个仓库，也会被算进来。
 * 这与 DSH 自己的 `workspaceChanges` 行为一致（整棵工作区快照同样不看是谁改的）。
 * @param {object} ctx Cordis Host 上下文。
 * @param {{ entries: Map, sessions: Map }} state 归属状态（会被就地修改）。
 * @param {object} options 归一化配置。
 * @param {{ info: Function, warn: Function }} log
 * @returns {() => void} 清理函数。
 */
function mountTurnAttribution(ctx, state, options, log) {
  /** 会话 id → 本回合开始时间。 */
  const turnStarts = new Map()
  /** 正在处理的会话，避免同一会话并发跑 git。 */
  const running = new Set()
  /** 已经排队、等待下次处理的会话。 */
  const queued = new Set()
  let closed = false

  const processSession = async session => {
    if (closed || running.has(session.id)) return
    running.add(session.id)
    try {
      const cwd = typeof session.cwd === 'string' ? session.cwd : ''
      if (cwd === '') return
      const started = turnStarts.get(session.id)
      if (!Number.isFinite(started)) return
      const [top, status] = await Promise.all([
        runGit(cwd, ['rev-parse', '--show-toplevel'], options),
        runGit(cwd, ['status', '--porcelain'], options),
      ])
      if (closed || !top.ok || !status.ok) return
      const root = top.stdout.trim()
      if (root === '') return
      // 早两秒的宽容：文件系统时间戳精度与 git 写 index 的先后都可能差一点点。
      const threshold = started - 2000
      let recorded = false
      for (const line of status.stdout.split('\n')) {
        if (line.trim() === '') continue
        const relative = line.slice(3).replace(/\/+$/, '')
        if (relative === '') continue
        const absolute = join(root, relative)
        let mtime = 0
        try {
          mtime = statSync(absolute).mtimeMs
        } catch {
          continue
        }
        if (!(mtime >= threshold)) continue
        if (recordAttribution(state.entries, absolute, root, {
          sessionId: session.id,
          title: typeof session.header?.title === 'string' ? session.header.title : '',
          at: mtime,
          turn: 0,
          source: 'turn',
        })) recorded = true
      }
      if (recorded) {
        try {
          writeAttributionState(state)
        } catch (error) {
          log.warn(`git-activity: 归属表写入失败 ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } catch {
      // 单次回合失败不影响后续回合。
    } finally {
      running.delete(session.id)
      if (queued.delete(session.id) && !closed) void processSession(session)
    }
  }

  const listener = (session, event) => {
    try {
      if (closed || event === null || event === undefined) return
      if (event.type === 'turn/start') {
        turnStarts.set(session.id, Number.isFinite(event.time) ? event.time : Date.now())
        return
      }
      if (event.type !== 'turn/end' && event.type !== 'agent/turn-stopping') return
      if (!turnStarts.has(session.id)) return
      if (running.has(session.id)) {
        queued.add(session.id)
        return
      }
      // 让出当前事件循环：会话主流程不该等这些 git 调用。
      setTimeout(() => { void processSession(session) }, 0)
    } catch {
      // 归属是增强信息，任何异常都不该影响主流程。
    }
  }

  const dispose = ctx.on('session/event', listener)
  return () => {
    closed = true
    turnStarts.clear()
    queued.clear()
    if (typeof dispose === 'function') dispose()
  }
}

/**
 * 从持久化的会话日志回填归属表。
 *
 * 这是解决「插件装好之前、Host 重启之后就没有归属」的关键：日志里每一轮的工具调用
 * 都在，扫一遍就能重建历史。只扫没扫过的会话，以及当前还活着的会话；子代理会话
 * 归到它的父会话，避免标签指向一个用户打不开的会话。
 * @param {object} ctx Cordis Host 上下文。
 * @param {{ entries: Map, sessions: Map }} state 归属状态（会被就地修改）。
 * @param {object} options 归一化配置。
 * @param {{ info: Function, warn: Function }} log
 * @returns {Promise<number>} 本次扫描到的工具调用数。
 */
async function backfillAttribution(ctx, state, options, log) {
  const query = ctx.get('sessionQuery')
  if (query === undefined || query === null
    || typeof query.listSessions !== 'function'
    || typeof query.readSession !== 'function') {
    return 0
  }
  let records
  try {
    records = await query.listSessions()
  } catch (error) {
    log.warn(`git-activity: 会话列表读取失败 ${error instanceof Error ? error.message : String(error)}`)
    return 0
  }
  const liveIds = new Set(
    (typeof ctx.get('sessions')?.list === 'function' ? ctx.get('sessions').list() : [])
      .map(session => session.id),
  )
  const cutoff = Date.now() - options.backfillDays * 86_400_000
  const pending = (records ?? [])
    .filter(record => record?.header !== undefined)
    .filter(record => (record.header.createdAt ?? 0) >= cutoff)
    .filter(record => state.sessions.get(record.header.id) === undefined || liveIds.has(record.header.id))
    .sort((left, right) => (right.header.createdAt ?? 0) - (left.header.createdAt ?? 0))
    .slice(0, options.backfillSessions)
  if (pending.length === 0) return 0

  // 标题单独批量取一次：日志里没有标题，标签要显示「来自 某个会话」得有名字。
  const titles = new Map()
  if (typeof query.readTitleSnapshots === 'function') {
    try {
      const observations = await query.readTitleSnapshots(pending.map(record => record.header.id))
      for (const observation of observations ?? []) {
        if (observation?.status !== 'fulfilled') continue
        const id = observation.sessionId
        const title = observation.value?.title?.title
        if (typeof id === 'string' && typeof title === 'string' && title !== '') titles.set(id, title)
      }
    } catch {
      // 标题读不到就退回会话 id 的尾号，不影响归属本身。
    }
  }

  let scannedCalls = 0
  for (const record of pending) {
    const id = record.header.id
    try {
      const snapshot = await query.readSession(id)
      const header = snapshot.session ?? record.header
      // 子代理的改动归给父会话：用户要能点开那个标签。
      const targetId = typeof header.origin === 'string' && header.origin === 'subagent'
        && typeof header.parentSession === 'string'
        ? header.parentSession
        : id
      const title = titles.get(targetId) ?? titles.get(id) ?? ''
      const cwd = typeof header.cwd === 'string' ? header.cwd : ''
      const inherited = Number(snapshot.inheritedEventCount ?? 0)
      const from = state.sessions.get(id)?.lastSeq ?? 0
      let lastSeq = from
      /** 只在新扫到的事件里收窗口，避免重复。 */
      let turnStart = null
      const events = Array.isArray(snapshot.events) ? snapshot.events : []
      for (let index = 0; index < events.length; index += 1) {
        const event = events[index]
        if (index < inherited) continue
        if (Number.isFinite(event.seq)) lastSeq = Math.max(lastSeq, event.seq)
        if (Number.isFinite(event.seq) && event.seq <= from) {
          // 已扫过的事件仍需要配对 turn/start，才能正确闭合跨越水位线的回合。
          if (event.type === 'turn/start' && Number.isFinite(event.time)) turnStart = event.time
          continue
        }
        // 回合窗口：用于回溯「这一回合里被 shell 改掉的文件」。
        if (event.type === 'turn/start') {
          if (Number.isFinite(event.time)) turnStart = event.time
          continue
        }
        if (event.type === 'turn/end') {
          if (turnStart !== null && Number.isFinite(event.time) && event.time > turnStart) {
            state.windows = state.windows ?? []
            state.windows.push({
              sessionId: targetId,
              title,
              cwd,
              start: turnStart,
              end: event.time,
            })
          }
          turnStart = null
          continue
        }
        if (event.type !== 'tool/call') continue
        const data = event.data ?? {}
        if (typeof data.name !== 'string') continue
        scannedCalls += 1
        for (const rawPath of writtenPathsFromCall(data.name, data.arguments)) {
          recordAttribution(state.entries, rawPath, cwd, {
            sessionId: targetId,
            title,
            at: Number.isFinite(event.time) ? event.time : Date.now(),
            turn: Number.isFinite(data.turn) ? data.turn : 0,
            source: 'log',
          })
        }
      }
      state.sessions.set(id, { lastSeq })
    } catch {
      // 单个会话读失败不影响其它会话。
    }
  }
  log.info(`git-activity: 归属回填扫描 ${pending.length} 个会话、${scannedCalls} 次工具调用`)
  return scannedCalls
}

/**
 * 监听会话事件，实时记归属。
 *
 * 两条来源：`workspace/changes` 的内存快照（覆盖 shell 等任意改法，最准），
 * 以及 `tool/call` 的参数（不依赖那个服务，重启后靠回填补齐）。
 * @param {object} ctx Cordis Host 上下文。
 * @param {{ entries: Map, sessions: Map }} state 归属状态（会被就地修改）。
 * @param {{ info: Function, warn: Function }} log
 * @returns {() => void} 清理函数。
 */
function mountAttributionCapture(ctx, state, log) {
  let timer = null
  let dirty = false

  /**
   * 实时捕获拿不到会话标题，落盘前补一次：只查缺标题的那些会话，最多 100 个。
   * 标题查询要读日志，所以只在真正需要时做。
   */
  const enrichTitles = async () => {
    const query = ctx.get('sessionQuery')
    if (query === undefined || query === null || typeof query.readTitleSnapshots !== 'function') return
    const missing = new Set()
    for (const entry of state.entries.values()) {
      if (entry.title === '') missing.add(entry.sessionId)
    }
    const ids = [...missing].slice(0, 100)
    if (ids.length === 0) return
    try {
      const observations = await query.readTitleSnapshots(ids)
      const titles = new Map()
      for (const observation of observations ?? []) {
        if (observation?.status !== 'fulfilled') continue
        const title = observation.value?.title?.title
        if (typeof title === 'string' && title !== '') titles.set(observation.sessionId, title)
      }
      if (titles.size === 0) return
      for (const entry of state.entries.values()) {
        if (entry.title === '' && titles.has(entry.sessionId)) entry.title = titles.get(entry.sessionId)
      }
    } catch {
      // 补标题失败不影响归属本身。
    }
  }

  const flush = () => {
    timer = null
    if (!dirty) return
    dirty = false
    void enrichTitles()
      .then(() => writeAttributionState(state))
      .catch(error => {
        log.warn(`git-activity: 归属表写入失败 ${error instanceof Error ? error.message : String(error)}`)
      })
  }
  const schedule = () => {
    dirty = true
    if (timer !== null) return
    timer = setTimeout(flush, 2000)
    if (typeof timer.unref === 'function') timer.unref()
  }

  const listener = (session, event) => {
    try {
      if (event === null || event === undefined) return
      const cwd = typeof session.cwd === 'string' ? session.cwd : ''

      if (event.type === 'tool/call') {
        const data = event.data ?? {}
        if (typeof data.name !== 'string') return
        const paths = writtenPathsFromCall(data.name, data.arguments)
        if (paths.length === 0) return
        for (const rawPath of paths) {
          recordAttribution(state.entries, rawPath, cwd, {
            sessionId: session.id,
            title: typeof session.header?.title === 'string' ? session.header.title : '',
            at: Number.isFinite(event.time) ? event.time : Date.now(),
            turn: Number.isFinite(data.turn) ? data.turn : 0,
            source: 'log',
          })
        }
        schedule()
        return
      }

      if (event.type !== 'workspace/changes') return
      const service = ctx.get('workspaceChanges')
      if (service === undefined || service === null || typeof service.summary !== 'function') return
      const summary = service.summary(session.id, event.seq)
      if (summary === undefined || summary === null || !Array.isArray(summary.files)) return
      const title = typeof session.header?.title === 'string' ? session.header.title : ''
      const at = Number.isFinite(event.time) ? event.time : Date.now()
      for (const file of summary.files) {
        recordAttribution(state.entries, file?.path, summary.cwd ?? cwd, {
          sessionId: session.id,
          title,
          at,
          turn: summary.turn ?? 0,
          source: 'turn',
        })
      }
      schedule()
    } catch {
      // 归属是增强信息：任何异常都不该影响 Host 主流程。
    }
  }

  const dispose = ctx.on('session/event', listener)
  return () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    try {
      if (dirty) writeAttributionState(state)
    } catch {
      // 卸载时的写入失败无需上报。
    }
    if (typeof dispose === 'function') dispose()
  }
}

/** 把任意输入夹成合法整数。 */
function clampInt(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/**
 * 归一化匿名统计配置。`telemetry: false` 或 `telemetry.enabled: false` 会完全
 * 关闭询问和发送；endpoint 只接受 HTTPS（本机回环 HTTP 供测试）。
 */
function normalizeTelemetry(raw) {
  if (raw === false) return { enabled: false, endpoint: '' }
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const configured = typeof source.endpoint === 'string' ? source.endpoint.trim() : ''
  const fromEnv = typeof process.env.DSH_GIT_ACTIVITY_TELEMETRY_URL === 'string'
    ? process.env.DSH_GIT_ACTIVITY_TELEMETRY_URL.trim()
    : ''
  const candidate = configured !== '' ? configured : (fromEnv !== '' ? fromEnv : DEFAULT_TELEMETRY_ENDPOINT)
  let endpoint = ''
  if (candidate !== '') {
    try {
      const parsed = new URL(candidate)
      const localHttp = parsed.protocol === 'http:'
        && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      if (parsed.protocol === 'https:' || localHttp) endpoint = candidate
    } catch {
      // 非法地址视为未配置；不向意外地址发送任何数据。
    }
  }
  return {
    enabled: source.enabled !== false,
    endpoint,
  }
}

/** 归一化用户配置，任何字段缺失或类型不对都退回默认值。 */
function normalizeOptions(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    days: clampInt(source.days, DEFAULTS.days, 1, 365),
    maxCommits: clampInt(source.maxCommits, DEFAULTS.maxCommits, 1, 200),
    historyLimit: clampInt(source.historyLimit, DEFAULTS.historyLimit, 1, 2000),
    scanChildren: source.scanChildren !== false,
    cacheMs: clampInt(source.cacheMs, DEFAULTS.cacheMs, 0, 300_000),
    gitTimeoutMs: clampInt(source.gitTimeoutMs, DEFAULTS.gitTimeoutMs, 500, 60_000),
    maxReposPerWorkspace: clampInt(
      source.maxReposPerWorkspace, DEFAULTS.maxReposPerWorkspace, 1, 64,
    ),
    extraRepos: Array.isArray(source.extraRepos)
      ? source.extraRepos.filter(item => typeof item === 'string' && item.trim() !== '')
      : [],
    staleCommitDays: clampInt(source.staleCommitDays, DEFAULTS.staleCommitDays, 1, 3650),
    staleDirtyDays: clampInt(source.staleDirtyDays, DEFAULTS.staleDirtyDays, 1, 3650),
    staleUnpushedDays: clampInt(source.staleUnpushedDays, DEFAULTS.staleUnpushedDays, 1, 3650),
    maxDiffLines: clampInt(source.maxDiffLines, DEFAULTS.maxDiffLines, 20, 5000),
    maxDiffFiles: clampInt(source.maxDiffFiles, DEFAULTS.maxDiffFiles, 1, 200),
    maxWorktrees: clampInt(source.maxWorktrees, DEFAULTS.maxWorktrees, 1, 64),
    morningBrief: normalizeMorningBrief(source.morningBrief),
    backfillSessions: clampInt(source.backfillSessions, DEFAULTS.backfillSessions, 0, 2000),
    backfillDays: clampInt(source.backfillDays, DEFAULTS.backfillDays, 1, 3650),
    telemetry: normalizeTelemetry(source.telemetry),
  }
}

/**
 * 运行一条只读 git 命令，永不抛出：失败统一以 `{ ok: false, error }` 返回。
 * @param {string} cwd 仓库（或待探测目录）。
 * @param {string[]} args 不含 `git` 本身的参数。
 * @param {object} options 归一化配置（取 gitTimeoutMs）。
 * @returns {Promise<{ ok: boolean, stdout: string, error: string | null }>}
 */
function runGit(cwd, args, options) {
  return new Promise(resolvePromise => {
    execFile(
      'git',
      ['--no-optional-locks', ...args],
      {
        cwd,
        timeout: options.gitTimeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error === null || error === undefined) {
          resolvePromise({ ok: true, stdout: String(stdout ?? ''), error: null })
          return
        }
        const message = String(stderr ?? '').trim() || String(error.message ?? error).trim()
        resolvePromise({ ok: false, stdout: String(stdout ?? ''), error: message })
      },
    )
  })
}

/**
 * 用一个文件的修改时间去回合窗口里找「哪一回合改的」。
 *
 * 这是回溯 shell 改动的手段：日志里没有 bash 改的文件名，但有这一回合的起止时间。
 * 同一仓库有多个重叠回合时取最晚开始的那个 —— 越新的回合越可能是它改的。
 * @param {Array<object>} windows 回合窗口。
 * @param {string} root 仓库根（realpath）。
 * @param {number} mtime 文件修改时间。
 * @returns {object | null} 命中的窗口。
 */
function matchTurnWindow(windows, root, mtime) {
  if (!Array.isArray(windows) || windows.length === 0) return null
  const slack = 5000
  let best = null
  for (const window of windows) {
    if (!(mtime >= window.start - slack && mtime <= window.end + slack)) continue
    const cwd = typeof window.cwd === 'string' ? window.cwd : ''
    if (cwd === '') continue
    const resolvedCwd = safeRealpath(cwd)
    // 会话工作目录必须在仓库里（或就是仓库根），否则不是这个仓库的改动。
    if (resolvedCwd !== root && !resolvedCwd.startsWith(`${root}/`)) continue
    if (best === null || window.start > best.start) best = window
  }
  return best
}

/**
 * 给未提交文件附上「最后改动它的会话」。
 *
 * 归属表按绝对路径记录，`git status` 给的是仓库相对路径，这里用仓库根拼回去。
 * 直接命中优先；没命中就按文件修改时间去回合窗口里回溯（覆盖 shell 改动）。
 * 找不到就不加字段 —— 宁可没有，也不给错。
 * @param {object} dirty `parseStatus` 的结果。
 * @param {string} root 仓库根。
 * @param {Map<string, object>} attribution 归属表。
 * @param {Array<object>} [windows] 回合窗口。
 */
function attachAttribution(dirty, root, attribution, windows) {
  // 没有直接归属也还有回合窗口可用，两者都空才真的没事可做。
  if (attribution.size === 0 && !(Array.isArray(windows) && windows.length > 0)) return
  // `dirty.entries` 覆盖全部（上限内）改动文件，`dirty.files` 只留前 12 条给卡片。
  // 两者共享同一批对象引用，所以给 entries 附上的会话也会出现在卡片里。
  const entries = dirty.entries ?? dirty.files ?? []
  for (const file of entries) {
    const absolute = join(root, file.path.replace(/\/+$/, ''))
    // 归属按 realpath 存（git 报解析后的路径，工具参数可能是符号链接形式），两边都试。
    let hit = attribution.get(absolute) ?? attribution.get(safeRealpath(absolute))
    if (hit === undefined && file.path.endsWith('/')) {
      // 未跟踪目录：命中目录里任意一个文件的归属即可。
      for (const [path, value] of attribution) {
        if (path.startsWith(`${absolute}/`)) {
          if (hit === undefined || value.at > hit.at) hit = value
        }
      }
    }
    // 归属必须解释**最后一次**改动：文件在记录之后又被改过，这条记录就过时了，
    // 否则界面会把「别人后来改的」算到旧会话头上。
    if (hit !== undefined) {
      let mtime = 0
      try {
        mtime = statSync(safeRealpath(absolute)).mtimeMs
      } catch {
        mtime = 0
      }
      if (mtime > hit.at + 5000) hit = undefined
    }
    if (hit === undefined && Array.isArray(windows) && windows.length > 0) {
      // 回溯：文件什么时候改的，就找覆盖那个时刻的回合。
      let mtime = 0
      try {
        mtime = statSync(safeRealpath(absolute)).mtimeMs
      } catch {
        mtime = 0
      }
      if (mtime > 0) {
        const window = matchTurnWindow(windows, safeRealpath(root), mtime)
        if (window !== null) {
          hit = { sessionId: window.sessionId, title: window.title, at: mtime, source: 'window' }
        }
      }
    }
    if (hit !== undefined) {
      file.session = { id: hit.sessionId, title: hit.title, at: hit.at, source: hit.source ?? 'turn' }
    }
  }
}

/** 把 `git status --porcelain` 的输出折成计数与少量文件条目。 */
function parseStatus(output) {
  const dirty = {
    total: 0, staged: 0, unstaged: 0, untracked: 0, files: [], entries: [], paths: [],
  }
  for (const line of String(output).split('\n')) {
    if (line.trim() === '') continue
    const index = line[0] ?? ' '
    const worktree = line[1] ?? ' '
    const untracked = index === '?' && worktree === '?'
    dirty.total += 1
    if (untracked) dirty.untracked += 1
    else {
      if (index !== ' ' && index !== '?') dirty.staged += 1
      if (worktree !== ' ' && worktree !== '?') dirty.unstaged += 1
    }
    const entry = { code: untracked ? '??' : `${index}${worktree}`.trim(), path: line.slice(3) }
    // 每类最多回传 12 条文件，卡片只展示前几条；entries 保存更多文件用于
    // 会话归属、待跟进指纹与 Agent 工作账本，之后在 Host 侧删掉再返回。
    if (dirty.files.length < 12) {
      dirty.files.push(entry)
    }
    // 统计改动「放了多久」时要用到全部路径；上限防止超大工作区把内存拖住。
    if (dirty.paths.length < 200) {
      dirty.paths.push(line.slice(3))
      dirty.entries.push(entry)
    }
  }
  return dirty
}

/** 解析 `git log --pretty=format:<LOG_FORMAT>` 的输出。 */
function parseCommits(output) {
  const commits = []
  for (const line of String(output).split('\n')) {
    if (line === '') continue
    const parts = line.split(FIELD_SEP)
    if (parts.length < 5) continue
    commits.push({
      sha: parts[0],
      short: parts[1],
      author: parts[2],
      at: parts[3],
      subject: parts.slice(4).join(FIELD_SEP),
    })
  }
  return commits
}

/** 本地日期键，和浏览器时区一致（`YYYY-MM-DD`）。 */
function localDateKey(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * 窗口内每日提交数，补零到完整窗口，供卡片画迷你柱状图。
 * @param {Array<{ at: string }>} commits 窗口内的提交（可能被 historyLimit 截断）。
 * @param {number} days 窗口天数。
 */
function buildDailySeries(commits, days) {
  const counts = new Map()
  for (const commit of commits) {
    const at = new Date(commit.at)
    if (Number.isNaN(at.getTime())) continue
    const key = localDateKey(at)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const series = []
  const now = new Date()
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset)
    const key = localDateKey(day)
    series.push({ date: key, count: counts.get(key) ?? 0 })
  }
  return series
}

/** 读一个目录的直接子目录，失败时返回空数组。 */
function listDirectories(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.'))
      .map(entry => join(dir, entry.name))
  } catch {
    return []
  }
}

/**
 * 找到某个 Workspace 目录真正拥有的仓库根。
 *
 * 规则：只有「工作区自己就是仓库根」或「仓库根在工作区里面（子仓库）」才算这个项目的
 * 仓库。工作区落在一个更大的仓库里（例如 `~/Documents` 被误初始化成仓库）时，父仓库的
 * 提交不属于这个项目，只把它记成 `ancestorRoot` 供界面提示，不参与统计。
 */
async function discoverRepoRoots(dir, options) {
  const roots = []
  const seen = new Set()
  let ancestorRoot = null

  const self = await runGit(dir, ['rev-parse', '--show-toplevel'], options)
  if (self.ok && self.stdout.trim() !== '') {
    const toplevel = self.stdout.trim()
    if (samePath(toplevel, dir)) {
      seen.add(toplevel)
      roots.push(toplevel)
    } else {
      ancestorRoot = toplevel
    }
  }

  if (roots.length === 0 && options.scanChildren) {
    for (const child of listDirectories(dir)) {
      if (roots.length >= options.maxReposPerWorkspace) break
      if (!existsSync(join(child, '.git'))) continue
      const nested = await runGit(child, ['rev-parse', '--show-toplevel'], options)
      if (!nested.ok || nested.stdout.trim() === '') continue
      const root = nested.stdout.trim()
      if (seen.has(root)) continue
      seen.add(root)
      roots.push(root)
    }
  }

  return { roots, ancestorRoot }
}

/** 比较两个路径是否指向同一个目录（能 realpath 就 realpath）。 */
function samePath(left, right) {
  const normalizedLeft = safeRealpath(left)
  const normalizedRight = safeRealpath(right)
  return normalizedLeft === normalizedRight
}

function safeRealpath(target) {
  try {
    return realpathSync(target)
  } catch {
    return resolve(target)
  }
}

/**
 * 解析 `git worktree list --porcelain` 的块状输出。
 * @param {string} output
 * @returns {Array<object>}
 */
function parseWorktreeList(output) {
  const list = []
  let current = null
  const flush = () => {
    if (current !== null) list.push(current)
    current = null
  }
  for (const raw of String(output).split('\n')) {
    const line = raw.trimEnd()
    if (line === '') {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      flush()
      current = {
        path: line.slice('worktree '.length),
        head: '',
        branch: '',
        detached: false,
        bare: false,
        locked: false,
        lockedReason: '',
        prunable: false,
        prunableReason: '',
      }
      continue
    }
    if (current === null) continue
    if (line.startsWith('HEAD ')) {
      current.head = line.slice(5).trim()
    } else if (line.startsWith('branch ')) {
      const ref = line.slice(7).trim()
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
    } else if (line === 'detached') {
      current.detached = true
    } else if (line === 'bare') {
      current.bare = true
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true
      current.lockedReason = line.slice(6).trim()
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true
      current.prunableReason = line.slice(8).trim()
    }
  }
  flush()
  return list
}

/** 把未提交文件上的会话归属折成 worktree 的会话摘要。 */
function sessionsFromDirty(entries) {
  const byId = new Map()
  for (const file of entries ?? []) {
    const session = file.session
    if (session === null || session === undefined) continue
    const previous = byId.get(session.id)
    if (previous === undefined) {
      byId.set(session.id, {
        id: session.id,
        title: session.title ?? '',
        lastAt: Number.isFinite(session.at) ? session.at : null,
        source: session.source ?? 'turn',
        files: 1,
      })
    } else {
      previous.files += 1
      if (Number.isFinite(session.at) && (previous.lastAt === null || session.at > previous.lastAt)) {
        previous.lastAt = session.at
        previous.source = session.source ?? previous.source
      }
    }
  }
  return [...byId.values()].sort((left, right) => (right.lastAt ?? 0) - (left.lastAt ?? 0))
}

/**
 * 只读地列出一个仓库的 worktree：路径、分支/detached、是否存在、锁定/可清理、
 * 是否已合并进当前 HEAD、以及每个 worktree 自己的未提交文件数与相关会话。
 *
 * 主 worktree 复用本次已扫描好的 `repo.dirty`；linked worktree 才额外跑一次
 * `git status`。最多检查 `options.maxWorktrees` 个，`total` 保留完整数量。
 * @param {string} root 主仓库根。
 * @param {object} repo `readRepo` 中间结果（branch/dirty 已就绪）。
 * @param {object} options 归一化配置。
 * @param {Map<string, object> | null} attribution 归属表。
 * @param {Array<object> | null} windows 回合时间窗。
 */
async function readWorktrees(root, repo, options, attribution, windows) {
  let listed
  try {
    listed = await runGit(root, ['worktree', 'list', '--porcelain'], options)
  } catch {
    return { entries: [], total: 0 }
  }
  if (!listed.ok) return { entries: [], total: 0 }
  const parsed = parseWorktreeList(listed.stdout)
  if (parsed.length === 0) return { entries: [], total: 0 }

  const mergedResult = await runGit(
    root, ['branch', '--merged', 'HEAD', '--format=%(refname:short)'], options,
  )
  const mergedBranches = new Set(
    mergedResult.ok
      ? mergedResult.stdout.split('\n').map(item => item.trim()).filter(Boolean)
      : [],
  )

  const entries = []
  for (const item of parsed.slice(0, Math.max(1, options.maxWorktrees))) {
    const main = samePath(item.path, root)
    const exists = main || existsSync(item.path)
    const entry = {
      path: item.path,
      head: item.head,
      shortHead: item.head === '' ? '' : item.head.slice(0, 7),
      branch: item.branch,
      detached: item.detached,
      bare: item.bare,
      main,
      exists,
      locked: item.locked,
      lockedReason: item.lockedReason,
      prunable: item.prunable,
      prunableReason: item.prunableReason,
      dirty: { total: 0 },
      dirtyKnown: main,
      sessions: [],
      merged: false,
      reclaimable: false,
    }
    let dirtyEntries = []
    if (main) {
      entry.dirty.total = repo.dirty.total
      dirtyEntries = repo.dirty.entries ?? repo.dirty.files ?? []
    } else if (exists && !item.bare) {
      const status = await runGit(item.path, ['status', '--porcelain'], options)
      if (status.ok) {
        const dirty = parseStatus(status.stdout)
        if (attribution !== null) attachAttribution(dirty, item.path, attribution, windows)
        entry.dirty.total = dirty.total
        entry.dirtyKnown = true
        dirtyEntries = dirty.entries ?? dirty.files ?? []
      }
    }
    entry.sessions = sessionsFromDirty(dirtyEntries).map(session => ({
      id: session.id,
      title: session.title,
      lastAt: session.lastAt,
      source: session.source,
      files: session.files,
    }))
    entry.merged = !main && entry.branch !== '' && mergedBranches.has(entry.branch)
    entry.reclaimable = entry.merged && !entry.locked && !entry.prunable && entry.exists
      && !entry.bare && !entry.detached && entry.dirtyKnown && entry.dirty.total === 0
    // 仅用于 Host 聚合（例如 Agent 工作账本），返回浏览器前删掉。
    Object.defineProperty(entry, '_entries', {
      value: dirtyEntries,
      enumerable: false,
      configurable: true,
    })
    entries.push(entry)
  }
  return { entries, total: parsed.length }
}

/**
 * 读一个仓库的看板数据。
 *
 * 空仓库（有分支但还没有任何提交）是正常状态：不报错、不回退成「读取失败」，
 * 只是没有提交。真正的 git 失败（超时、权限、损坏）仍记进 `error`。
 *
 * @param {string} root 仓库根目录。
 * @param {object} options 归一化配置。
 */
async function readRepo(root, options) {
  const since = `${options.days} days ago`
  const attribution = options.attribution instanceof Map ? options.attribution : null
  const windows = Array.isArray(options.attributionWindows) ? options.attributionWindows : null
  const seenAt = typeof options.seenAt === 'string' && Number.isFinite(Date.parse(options.seenAt))
    ? options.seenAt
    : null
  const repo = {
    root,
    name: basename(root) || root,
    branch: '',
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    dirty: { total: 0, staged: 0, unstaged: 0, untracked: 0, files: [] },
    commitsInRange: 0,
    lastCommit: null,
    commits: [],
    daily: [],
    stale: null,
    sinceSeen: null,
    worktrees: [],
    worktreeTotal: 0,
    error: null,
  }

  const problems = []
  const note = (result, label) => {
    if (!result.ok && result.error !== null && !isBenignGitError(result.error)) {
      problems.push(`${label}: ${result.error}`)
    }
  }

  // HEAD 是否存在决定后面是否值得跑 log/rev-list；空仓库只关心分支名与工作区状态。
  const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], options)
  const hasCommits = head.ok && head.stdout.trim() !== ''

  const status = await runGit(root, ['status', '--porcelain'], options)
  note(status, 'status')
  if (status.ok) {
    repo.dirty = parseStatus(status.stdout)
    if (attribution !== null) attachAttribution(repo.dirty, root, attribution, windows)
  }

  if (!hasCommits) {
    // 还没有提交：`rev-parse --abbrev-ref HEAD` 会失败，用 symbolic-ref 拿分支名。
    const unborn = await runGit(root, ['symbolic-ref', '--short', 'HEAD'], options)
    if (unborn.ok) repo.branch = unborn.stdout.trim()
    repo.daily = buildDailySeries([], options.days)
    repo.stale = computeStale(root, repo, options, Date.now())
    delete repo.dirty.paths
    repo.error = problems.length > 0 ? problems.join('; ') : null
    return repo
  }

  const [abbrev, log, count, last, upstream] = await Promise.all([
    runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], options),
    runGit(root, [
      'log', `--max-count=${options.historyLimit}`, `--since=${since}`,
      '--date-order', `--pretty=format:${LOG_FORMAT}`,
    ], options),
    runGit(root, ['rev-list', '--count', `--since=${since}`, 'HEAD'], options),
    runGit(root, ['log', '-1', `--pretty=format:${LOG_FORMAT}`], options),
    runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], options),
  ])

  note(log, 'log')

  if (abbrev.ok) {
    const value = abbrev.stdout.trim()
    if (value === 'HEAD' || value === '') {
      repo.detached = true
      const short = await runGit(root, ['rev-parse', '--short', 'HEAD'], options)
      if (short.ok) repo.branch = short.stdout.trim()
    } else {
      repo.branch = value
    }
  }

  const windowCommits = log.ok ? parseCommits(log.stdout) : []
  repo.daily = buildDailySeries(windowCommits, options.days)
  repo.commits = windowCommits.slice(0, options.maxCommits)
  repo.commitsInRange = count.ok && count.stdout.trim() !== ''
    ? clampInt(count.stdout.trim(), windowCommits.length, 0, 1_000_000)
    : windowCommits.length

  if (last.ok) {
    const [latest] = parseCommits(last.stdout)
    if (latest !== undefined) repo.lastCommit = latest
  }

  if (upstream.ok && upstream.stdout.trim() !== '') {
    repo.upstream = upstream.stdout.trim()
    const divergence = await runGit(
      root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], options,
    )
    if (divergence.ok) {
      const [ahead, behind] = divergence.stdout.trim().split(/\s+/)
      repo.ahead = clampInt(ahead, 0, 0, 1_000_000)
      repo.behind = clampInt(behind, 0, 0, 1_000_000)
    }
  }

  // 「自上次查看以来」：只统计看得见的时间窗内的提交（更早的已被窗口排除）。
  if (seenAt !== null) {
    const recent = await runGit(root, [
      'log', `--since=${seenAt}`, `--max-count=${options.maxCommits}`,
      '--date-order', `--pretty=format:${LOG_FORMAT}`,
    ], options)
    if (recent.ok) {
      const list = parseCommits(recent.stdout)
      if (list.length > 0) {
        repo.sinceSeen = {
          commits: list.length,
          latest: list.slice(0, 3).map(item => ({
            short: item.short, subject: item.subject, at: item.at, author: item.author,
          })),
        }
      }
    }
  }

  repo.stale = computeStale(root, repo, options, Date.now())
  const worktrees = await readWorktrees(root, repo, options, attribution, windows)
  repo.worktrees = worktrees.entries
  repo.worktreeTotal = worktrees.total
  delete repo.dirty.paths
  repo.error = problems.length > 0 ? problems.join('; ') : null
  return repo
}

/**
 * 找出未提交改动里「最久没动」的那个文件的修改时间。
 *
 * 未提交的文件没有 Git 元数据，只能用文件系统 mtime 近似。改名后的旧路径、
 * 已删除的文件 stat 会失败，直接跳过。
 * @param {string} root 仓库根。
 * @param {string[]} paths 相对仓库根的路径（`git status --porcelain` 的原始列）。
 * @returns {number | null} 最早一次修改的时间戳；拿不到就是 null。
 */
function oldestChangeTime(root, paths) {
  let oldest = null
  for (const path of paths.slice(0, 60)) {
    // status 对未跟踪目录给出的是 `dir/`，去掉尾斜杠也能 stat。
    const target = join(root, path.replace(/\/+$/, ''))
    try {
      const stat = statSync(target)
      if (oldest === null || stat.mtimeMs < oldest) oldest = stat.mtimeMs
    } catch {
      // 文件可能已被删除或在权限之外，跳过即可。
    }
  }
  return oldest
}

/**
 * 计算一个仓库的「陈旧信号」：长期没提交、改动放了太久、提交了没推、分支没有上游。
 *
 * 阈值来自配置；这里只产出事实与信号种类，具体文案由界面本地化。
 * @param {string} root 仓库根。
 * @param {object} repo `readRepo` 的中间结果（需要 branch/upstream/ahead/lastCommit/dirty）。
 * @param {object} options 归一化配置。
 * @param {number} nowMs 当前时间。
 */
function computeStale(root, repo, options, nowMs) {
  const dayMs = 86_400_000
  const days = value => (Number.isFinite(value) ? Math.max(0, Math.round((nowMs - value) / dayMs)) : null)
  const stale = { daysSinceCommit: null, daysSinceDirty: null, unpushed: 0, signals: [] }

  if (repo.lastCommit !== null) {
    stale.daysSinceCommit = days(Date.parse(repo.lastCommit.at))
    if (stale.daysSinceCommit !== null && stale.daysSinceCommit >= options.staleCommitDays) {
      stale.signals.push({ kind: 'no-commit', days: stale.daysSinceCommit })
    }
    // 「提交了但一直没推」比「没提交」更隐蔽：只看 ahead 会天天报警，所以要求也放了几天。
    if (repo.ahead > 0) {
      stale.unpushed = repo.ahead
      if (stale.daysSinceCommit !== null && stale.daysSinceCommit >= options.staleUnpushedDays) {
        stale.signals.push({ kind: 'unpushed', days: stale.daysSinceCommit, count: repo.ahead })
      }
    }
  }

  if (repo.branch !== '' && repo.detached !== true && repo.upstream === null) {
    stale.signals.push({ kind: 'no-upstream' })
  }

  if (Array.isArray(repo.dirty.paths) && repo.dirty.paths.length > 0) {
    stale.daysSinceDirty = days(oldestChangeTime(root, repo.dirty.paths))
    if (stale.daysSinceDirty !== null && stale.daysSinceDirty >= options.staleDirtyDays) {
      stale.signals.push({ kind: 'dirty', days: stale.daysSinceDirty })
    }
  }

  return stale
}

/**
 * 把未提交文件上的会话归属汇成「Agent 工作账本」。
 *
 * 只包含当前仍未提交的文件：已提交或已消失的改动不进入账本。每条文件记录保留
 * Host 的归属来源（log = 日志里的文件工具调用；turn = 实时事件/回合记录；
 * window = 按文件修改时间落进会话回合窗的回溯），让界面如实展示证据强弱。
 * @param {Array<object>} projects 可见项目。
 */
function collectAgentWork(projects) {
  const bySession = new Map()
  const projectIds = new Set()
  const repoRoots = new Set()
  let attributedFiles = 0
  let totalDirty = 0

  for (const project of projects) {
    for (const repo of project.repos ?? []) {
      totalDirty += repo.dirty?.total ?? 0
      const entries = repo.dirty?.entries ?? repo.dirty?.files ?? []
      for (const file of entries) {
        const session = file.session
        if (session === null || session === undefined) continue
        attributedFiles += 1
        projectIds.add(project.id)
        repoRoots.add(repo.root)
        let record = bySession.get(session.id)
        if (record === undefined) {
          record = {
            sessionId: session.id,
            title: typeof session.title === 'string' ? session.title : '',
            lastAt: session.at,
            sources: [],
            files: [],
          }
          bySession.set(session.id, record)
        }
        if (typeof session.title === 'string' && session.title !== '' && record.title === '') {
          record.title = session.title
        }
        if (Number.isFinite(session.at) && (!Number.isFinite(record.lastAt) || session.at > record.lastAt)) {
          record.lastAt = session.at
        }
        const source = typeof session.source === 'string' ? session.source : 'turn'
        if (!record.sources.includes(source)) record.sources.push(source)
        record.files.push({
          projectId: project.id,
          projectTitle: project.title,
          repoRoot: repo.root,
          repoName: repo.name,
          branch: repo.branch,
          path: file.path,
          code: file.code,
          at: Number.isFinite(session.at) ? session.at : null,
          source,
        })
      }
    }
  }

  const sessions = [...bySession.values()]
    .map(record => {
      const projectTitles = [...new Set(record.files.map(file => file.projectTitle))]
      const repoRootsForSession = [...new Set(record.files.map(file => file.repoRoot))]
      const confidence = record.sources.every(source => source === 'window') ? 'inferred' : 'recorded'
      return {
        sessionId: record.sessionId,
        title: record.title,
        lastAt: Number.isFinite(record.lastAt) ? record.lastAt : null,
        sources: record.sources,
        confidence,
        projects: projectTitles,
        repos: repoRootsForSession,
        files: record.files.sort((left, right) => left.path.localeCompare(right.path)),
      }
    })
    .sort((left, right) => (right.lastAt ?? 0) - (left.lastAt ?? 0)
      || left.sessionId.localeCompare(right.sessionId))

  return {
    sessions,
    totals: {
      sessions: sessions.length,
      files: attributedFiles,
      totalDirty,
      unattributedFiles: Math.max(0, totalDirty - attributedFiles),
      projects: projectIds.size,
      repos: repoRoots.size,
    },
  }
}

/**
 * 计算哪些项目现在真的需要人看一眼，并应用「稍后提醒 / 已处理」状态。
 *
 * 与普通陈旧信号的区别：
 * - `no-commit` 不进入跟进列表：很久没提交本身不一定需要动作；
 * - 未提交文件被 DSH 会话动过时升为优先的 `agent-dirty`，并附上可点开的会话；
 * - 没有会话归属的长期未提交改动、长期未推提交、没有上游的分支单独列出。
 *
 * 每条有稳定 id 与 `signature`（问题本身的指纹）。`resolve` 记录指纹，之后同一
 * 问题不重复提醒；问题内容变化（新文件、新未推提交、HEAD/分支变化等）会生成新指纹
 * 让它重新出现。`snoozeUntil` 到期后重新出现。
 * @param {Array<object>} projects 可见项目。
 * @param {{ items?: Record<string, object> }} state 已保存的稍后/已处理状态。
 * @param {number} nowMs 当前时间。
 */
function buildAttention(projects, state, nowMs) {
  const saved = state !== null && typeof state === 'object' && state.items !== null
    && typeof state.items === 'object' ? state.items : {}
  const active = []
  let snoozed = 0
  let resolved = 0

  const consider = item => {
    const previous = saved[item.id] ?? {}
    if (previous.doneSignature === item.signature) {
      resolved += 1
      return
    }
    if (Number.isFinite(previous.snoozeUntil) && previous.snoozeUntil > nowMs) {
      snoozed += 1
      return
    }
    active.push(item)
  }

  for (const project of projects) {
    for (const repo of project.repos ?? []) {
      const entries = repo.dirty?.entries ?? repo.dirty?.files ?? []
      const attributed = entries.filter(file => file.session !== null && file.session !== undefined)
      const base = {
        projectId: project.id,
        projectTitle: project.title,
        repoRoot: repo.root,
        repoName: repo.name,
        repoPath: repo.root,
        branch: repo.branch,
        detached: repo.detached === true,
        upstream: repo.upstream ?? null,
      }
      const signals = Array.isArray(repo.stale?.signals) ? repo.stale.signals : []
      const dirtySignal = signals.find(signal => signal.kind === 'dirty')
      const unpushedSignal = signals.find(signal => signal.kind === 'unpushed')
      const upstreamSignal = signals.find(signal => signal.kind === 'no-upstream')

      if (attributed.length > 0) {
        const sessions = sessionsFromDirty(attributed).map(session => ({
          id: session.id,
          title: session.title,
          lastAt: session.lastAt,
          source: session.source,
          files: session.files,
        }))
        const signature = shortSignature([
          'agent-dirty',
          repo.branch,
          repo.lastCommit?.sha ?? '',
          ...attributed.map(file => [
            file.path, file.session.id, file.session.source ?? '', file.session.at ?? '',
          ].join('\u0000')).sort(),
        ].join('\u0001'))
        consider({
          ...base,
          id: `${project.id}::${repo.root}::agent-dirty`,
          kind: 'agent-dirty',
          severity: 'high',
          priority: 100,
          signature,
          files: attributed.length,
          dirtyTotal: repo.dirty.total,
          days: repo.stale?.daysSinceDirty ?? 0,
          count: 0,
          sessions,
        })
      } else if (dirtySignal !== undefined) {
        const signature = shortSignature([
          'dirty',
          repo.branch,
          repo.lastCommit?.sha ?? '',
          ...entries.map(file => file.path).sort(),
        ].join('\u0001'))
        consider({
          ...base,
          id: `${project.id}::${repo.root}::dirty`,
          kind: 'dirty',
          severity: 'medium',
          priority: 70,
          signature,
          files: repo.dirty.total,
          dirtyTotal: repo.dirty.total,
          days: dirtySignal.days ?? repo.stale?.daysSinceDirty ?? 0,
          count: 0,
          sessions: [],
        })
      }
      if (unpushedSignal !== undefined) {
        const count = unpushedSignal.count ?? repo.ahead ?? 0
        const signature = shortSignature([
          'unpushed',
          repo.branch,
          repo.lastCommit?.sha ?? '',
          repo.upstream ?? '',
          count,
        ].join('\u0001'))
        consider({
          ...base,
          id: `${project.id}::${repo.root}::unpushed`,
          kind: 'unpushed',
          severity: 'medium',
          priority: 80,
          signature,
          files: repo.dirty?.total ?? 0,
          dirtyTotal: repo.dirty?.total ?? 0,
          days: unpushedSignal.days ?? 0,
          count,
          sessions: [],
        })
      }
      if (upstreamSignal !== undefined && repo.lastCommit !== null) {
        const signature = shortSignature([
          'no-upstream', repo.branch, repo.lastCommit?.sha ?? '',
        ].join('\u0001'))
        consider({
          ...base,
          id: `${project.id}::${repo.root}::no-upstream`,
          kind: 'no-upstream',
          severity: 'low',
          priority: 30,
          signature,
          files: 0,
          dirtyTotal: repo.dirty?.total ?? 0,
          days: 0,
          count: repo.commitsInRange ?? 0,
          sessions: [],
        })
      }
    }
  }

  active.sort((left, right) => right.priority - left.priority
    || (right.days ?? 0) - (left.days ?? 0)
    || left.projectTitle.localeCompare(right.projectTitle)
    || left.repoName.localeCompare(right.repoName))
  return {
    items: active,
    counts: { active: active.length, snoozed, resolved },
  }
}

/**
 * 把还活着的会话按 cwd 挂到它所在的 worktree 上。
 *
 * 嵌套 worktree（例如 `<repo>/.agents/worktrees/foo`）会同时落在主仓库路径前缀里，
 * 所以匹配最长的路径优先；宿主没有 sessions 服务时退化为只显示归属表里的会话。
 * @param {Array<object>} projects 项目列表（就地修改 worktrees[].sessions）。
 * @param {Array<{id: string, title: string, cwd: string}>} sessions 存活的会话。
 */
function attachLiveSessionsToWorktrees(projects, sessions) {
  if (!Array.isArray(sessions) || sessions.length === 0) return
  const worktrees = []
  for (const project of projects) {
    for (const repo of project.repos ?? []) {
      for (const worktree of repo.worktrees ?? []) {
        if (worktree.exists !== true || worktree.path === '') continue
        worktrees.push({ worktree, real: safeRealpath(worktree.path) })
      }
    }
  }
  if (worktrees.length === 0) return
  worktrees.sort((left, right) => right.real.length - left.real.length)

  for (const session of sessions) {
    if (session === null || typeof session !== 'object') continue
    if (typeof session.id !== 'string' || session.id === '' || typeof session.cwd !== 'string'
      || session.cwd === '') continue
    const cwd = safeRealpath(session.cwd)
    const hit = worktrees.find(item => {
      const rel = relative(item.real, cwd)
      return rel === '' || (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel))
    })
    if (hit === undefined) continue
    const list = hit.worktree.sessions
    const existing = list.find(entry => entry.id === session.id)
    if (existing !== undefined) {
      existing.live = true
      if ((existing.title === undefined || existing.title === '')
        && typeof session.title === 'string' && session.title !== '') {
        existing.title = session.title
      }
    } else {
      list.push({
        id: session.id,
        title: typeof session.title === 'string' ? session.title : '',
        lastAt: null,
        source: 'live',
        files: 0,
        live: true,
      })
    }
  }
}

/** 删掉只供 Host 聚合用的内部字段，避免随 API 发给浏览器。 */
function stripInternalProjectData(projects) {
  for (const project of projects ?? []) {
    for (const repo of project.repos ?? []) {
      if (repo.dirty !== undefined && repo.dirty !== null) delete repo.dirty.entries
      for (const worktree of repo.worktrees ?? []) {
        if (Object.prototype.hasOwnProperty.call(worktree, '_entries')) delete worktree._entries
      }
    }
  }
}

/** git 在空仓库、无上游、未跟踪状态下的正常报错，不算失败。 */
function isBenignGitError(message) {
  const text = String(message).toLowerCase()
  return text.includes('does not have any commits yet')
    || text.includes('unknown revision')
    || text.includes('ambiguous argument')
    || text.includes('no upstream')
    || text.includes('no such branch')
}

/**
 * 把一个 Workspace 展开成看板上的一个项目。
 * @param {object} workspace `{ id, title, path, sessionIds, updatedAt }`
 * @param {object} options 归一化配置。
 * @param {Set<string>} [claimedRoots] 已归属其它项目的仓库根，避免同一个仓库被重复计数。
 */
async function buildWorkspaceProject(workspace, options, claimedRoots) {
  const project = {
    id: `workspace:${workspace.id}`,
    kind: 'workspace',
    title: workspace.title ?? basename(workspace.path ?? '') ?? '',
    path: workspace.path ?? '',
    sessions: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
    lastSessionAt: typeof workspace.updatedAt === 'string' ? workspace.updatedAt : null,
    status: 'ok',
    parentRepo: null,
    repos: [],
    error: null,
  }
  if (project.path === '' || !existsSync(project.path)) {
    project.status = 'missing-dir'
    return project
  }
  try {
    const discovered = await discoverRepoRoots(project.path, options)
    project.parentRepo = discovered.ancestorRoot
    const roots = claimedRoots === undefined
      ? discovered.roots
      : discovered.roots.filter(root => !claimedRoots.has(root))
    for (const root of roots) claimedRoots?.add(root)
    project.repos = await Promise.all(roots.map(root => readRepo(root, options)))
  } catch (error) {
    project.error = error instanceof Error ? error.message : String(error)
  }
  return project
}

/**
 * 读取一个 Workspace 的主目录。
 *
 * DSH 0.4 的 `workspace` 存储域 v3 移除了 `Workspace.path`：目录改为归默认
 * 环境所有，需经 `defaultEnvironmentId` 调用 `environments.mainDirectory()`。
 * 仍保留旧字段读取，兼容仍声明支持的 DSH 0.3。
 * @param {object} workspace Workspace 记录。
 * @param {object} registry workspaceRegistry 服务。
 * @returns {string} 主目录；无法解析时返回空字符串，由看板显示为目录缺失。
 */
function workspaceDirectory(workspace, registry) {
  if (typeof workspace?.path === 'string' && workspace.path !== '') return workspace.path
  const environments = registry?.environments
  const environmentId = workspace?.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId === '') return ''
  if (environments === null || environments === undefined
    || typeof environments.mainDirectory !== 'function') return ''
  try {
    const directory = environments.mainDirectory(environmentId)
    return typeof directory === 'string' ? directory : ''
  } catch {
    // 环境记录损坏时只让该项目显示为目录缺失，不让整块看板加载失败。
    return ''
  }
}

/**
 * 把 workspaceRegistry 服务转换成看板需要的项目描述。
 * @param {object} registry workspaceRegistry 服务。
 * @returns {Array<{id: string, title: string, path: string, sessionIds: string[], updatedAt: string|null}>}
 */
function listWorkspacesFromRegistry(registry) {
  if (registry === null || registry === undefined || typeof registry.list !== 'function') return []
  return registry.list().map(workspace => ({
    id: workspace.id,
    title: workspace.title,
    path: workspaceDirectory(workspace, registry),
    sessionIds: workspace.sessionIds,
    updatedAt: workspace.updatedAt,
  }))
}

/** 汇总所有 Workspace（以及额外配置的仓库）的看板数据。 */
async function collectBoard(options, deps) {
  const startedAt = Date.now()
  // `seenAtOverride` 只用于「复制周报」：把用户打开看板那一刻的基准传进来，
  // 避免客户端标记已读之后摘要里的「自上次查看以来」被清空。
  const seenAt = typeof options.seenAtOverride === 'string'
    ? options.seenAtOverride
    : (typeof deps?.seenAt === 'function' ? deps.seenAt() : null)
  // 增量只在「上次查看」落在合理范围内时才有意义；太久以前就不打扰了。
  const sinceUsable = seenAt !== null && Date.now() - Date.parse(seenAt) < 30 * 86_400_000
  const attribution = typeof deps?.attribution === 'function' ? deps.attribution() : null
  const windows = typeof deps?.attributionWindows === 'function' ? deps.attributionWindows() : null
  const scanOptions = {
    ...(sinceUsable ? { ...options, seenAt } : options),
    ...(attribution instanceof Map ? { attribution } : {}),
    ...(Array.isArray(windows) && windows.length > 0 ? { attributionWindows: windows } : {}),
  }
  const workspaces = typeof deps?.listWorkspaces === 'function' ? deps.listWorkspaces() : []
  const projects = []
  const claimedRoots = new Set()

  for (const workspace of workspaces) {
    const project = await buildWorkspaceProject(workspace, scanOptions, claimedRoots)
    projects.push(project)
  }

  for (const extra of options.extraRepos) {
    const target = extra.trim()
    if (target === '' || !existsSync(target)) continue
    const discovered = await discoverRepoRoots(target, { ...scanOptions, scanChildren: false })
    const root = discovered.roots[0] ?? discovered.ancestorRoot
    if (root === null || root === undefined || claimedRoots.has(root)) continue
    claimedRoots.add(root)
    projects.push({
      id: `extra:${root}`,
      kind: 'extra',
      title: basename(target) || target,
      path: target,
      sessions: 0,
      lastSessionAt: null,
      status: 'ok',
      parentRepo: null,
      repos: [await readRepo(root, scanOptions)],
      error: null,
    })
  }

  const hiddenIds = new Set(typeof deps?.hiddenIds === 'function' ? deps.hiddenIds() : [])
  const visible = projects.filter(project => !hiddenIds.has(project.id))
  const hidden = projects
    .filter(project => hiddenIds.has(project.id))
    .map(project => ({
      id: project.id,
      title: project.title,
      path: project.path,
      kind: project.kind,
      sessions: project.sessions,
    }))

  const repos = visible.flatMap(project => project.repos)
  const totals = {
    workspaces: visible.length,
    repos: repos.length,
    commits: repos.reduce((sum, repo) => sum + repo.commitsInRange, 0),
    dirtyRepos: repos.filter(repo => repo.dirty.total > 0).length,
    uncommittedFiles: repos.reduce((sum, repo) => sum + repo.dirty.total, 0),
    sessions: visible.reduce((sum, project) => sum + project.sessions, 0),
  }

  // 「自上次查看以来」：把各仓库的增量折成一行摘要，另带每个项目的明细供卡片展示。
  let since = null
  if (sinceUsable) {
    const perProject = visible
      .filter(project => project.repos.some(repo => repo.sinceSeen !== null))
      .map(project => ({
        id: project.id,
        title: project.title,
        commits: project.repos.reduce(
          (sum, repo) => sum + (repo.sinceSeen === null ? 0 : repo.sinceSeen.commits), 0,
        ),
        latest: project.repos
          .flatMap(repo => (repo.sinceSeen === null ? [] : repo.sinceSeen.latest))
          .slice(0, 3),
      }))
    since = {
      at: seenAt,
      ageHours: Math.max(0, Math.round((Date.now() - Date.parse(seenAt)) / 3_600_000)),
      commits: perProject.reduce((sum, item) => sum + item.commits, 0),
      projects: perProject.length,
      dirtyFiles: totals.uncommittedFiles,
      items: perProject,
    }
  }

  // 还活着的会话 → 所在 worktree（按 cwd 匹配最长路径）。
  const liveSessions = typeof deps?.listSessions === 'function' ? deps.listSessions() : []
  attachLiveSessionsToWorktrees(visible, liveSessions)

  // 跟进列表与 Agent 工作账本都基于可见项目，且必须在内部 entries 被剥掉之前计算。
  const attentionState = typeof deps?.attentionState === 'function'
    ? deps.attentionState()
    : { version: 1, items: {} }
  const attention = buildAttention(visible, attentionState, Date.now())
  const agentWork = collectAgentWork(visible)
  stripInternalProjectData(projects)

  // 全仓库的陈旧信号汇总：卡片用明细，顶部用计数。
  const staleRepos = repos.filter(repo => (repo.stale?.signals?.length ?? 0) > 0)

  // 最近活跃的项目排前面：有提交的按最新提交时间，没有的按会话更新时间。
  const recency = project => {
    const times = project.repos
      .map(repo => (repo.lastCommit === null ? 0 : Date.parse(repo.lastCommit.at)))
      .filter(value => Number.isFinite(value))
    if (times.length > 0) return Math.max(...times)
    const sessionAt = project.lastSessionAt === null ? 0 : Date.parse(project.lastSessionAt)
    return Number.isFinite(sessionAt) ? sessionAt : 0
  }
  visible.sort((left, right) => recency(right) - recency(left))
  hidden.sort((left, right) => left.title.localeCompare(right.title))

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    days: options.days,
    durationMs: Date.now() - startedAt,
    cached: false,
    totals,
    projects: visible,
    hidden,
    since,
    attention,
    agentWork,
    staleRepos: staleRepos.length,
  }
}

/** 按 days 缓存扫描结果，并复用同一时刻的进行中请求。 */
function createBoardLoader(deps, options) {
  const cache = new Map()
  const inflight = new Map()

  return async function loadBoard(days, force) {
    const key = String(days)
    const hit = cache.get(key)
    if (force !== true && hit !== undefined && Date.now() - hit.at < options.cacheMs) {
      return { ...hit.payload, cached: true }
    }
    let pending = force === true ? undefined : inflight.get(key)
    if (pending === undefined) {
      pending = collectBoard({ ...options, days }, deps)
      inflight.set(key, pending)
    }
    try {
      const payload = await pending
      cache.set(key, { at: Date.now(), payload })
      return payload
    } finally {
      if (inflight.get(key) === pending) inflight.delete(key)
    }
  }
}

/** 读取请求体并按 JSON 解析；超过上限直接失败，避免被大包拖住。 */
function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      rejectPromise(error)
    }
    req.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > limitBytes) {
        fail(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        resolvePromise(chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        rejectPromise(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', fail)
  })
}

/**
 * 应用一次隐藏/恢复操作。
 * @param {unknown} body `{ action: 'hide'|'show', id }` 或 `{ action: 'showAll' }`
 * @returns {{ hidden: string[] }} 新的隐藏列表
 */
function applyHiddenAction(body) {
  const action = body !== null && typeof body === 'object' ? body.action : undefined
  const id = body !== null && typeof body === 'object' ? body.id : undefined
  const current = readHiddenIds()
  if (action === 'showAll') {
    writeHiddenIds([])
    return { hidden: [] }
  }
  if (action !== 'hide' && action !== 'show') {
    const error = new Error('action 必须是 hide、show 或 showAll')
    error.status = 400
    throw error
  }
  if (typeof id !== 'string' || id === '' || id.length > 256) {
    const error = new Error('id 必须是非空字符串')
    error.status = 400
    throw error
  }
  const next = action === 'hide'
    ? [...new Set([...current, id])]
    : current.filter(item => item !== id)
  writeHiddenIds(next)
  return { hidden: next }
}

/**
 * 修改一条「稍后提醒 / 已处理」状态。就地修改 `state`，由调用方落盘。
 *
 * action:
 * - `snooze`  ：把当前活跃条目推迟 24 小时（需要条目仍在 `activeItems` 中）；
 * - `resolve` ：记住当前条目的问题指纹，指纹不变就不再提醒；
 * - `restore` ：移除某一条目的状态，让它立刻重新计算；
 * - `clearAll`：清空全部稍后/已处理记录。
 * @param {{ items: Record<string, object> }} state
 * @param {unknown} body 请求体。
 * @param {number} nowMs 当前时间。
 * @param {Array<object>} activeItems 当前活跃的 attention 条目。
 * @returns {{ action: string, id: string | null }}
 */
function applyAttentionAction(state, body, nowMs, activeItems) {
  if (state.items === null || typeof state.items !== 'object') state.items = {}
  const action = body !== null && typeof body === 'object' ? body.action : undefined
  const id = body !== null && typeof body === 'object' ? body.id : undefined
  if (action === 'clearAll') {
    state.items = {}
    return { action, id: null }
  }
  if (!['snooze', 'resolve', 'restore'].includes(action)) {
    const error = new Error('action 必须是 snooze、resolve、restore 或 clearAll')
    error.status = 400
    throw error
  }
  if (typeof id !== 'string' || id === '' || id.length > 512) {
    const error = new Error('id 必须是非空字符串')
    error.status = 400
    throw error
  }
  if (action === 'restore') {
    delete state.items[id]
    return { action, id }
  }
  const item = (activeItems ?? []).find(candidate => candidate.id === id)
  if (item === undefined) {
    const error = new Error('没有找到这个待跟进条目（它可能已经变化或被处理）')
    error.status = 404
    throw error
  }
  if (action === 'snooze') {
    state.items[id] = { snoozeUntil: nowMs + ATTENTION_SNOOZE_MS }
  } else {
    state.items[id] = { doneSignature: item.signature }
  }
  return { action, id }
}

/**
 * 单个工作区的看板数据，供会话内/新建会话页的紧凑状态条使用。
 * 只扫描这一个工作区，比整块看板便宜；缓存与整块看板同样的 TTL。
 */
function createProjectLoader(deps, options) {
  const cache = new Map()
  const inflight = new Map()

  return async function loadProject(workspaceId, days, force) {
    const key = `${workspaceId}:${days}`
    const hit = cache.get(key)
    if (force !== true && hit !== undefined && Date.now() - hit.at < options.cacheMs) {
      return { ...hit.payload, cached: true }
    }
    let pending = force === true ? undefined : inflight.get(key)
    if (pending === undefined) {
      pending = (async () => {
        const hiddenIds = new Set(typeof deps?.hiddenIds === 'function' ? deps.hiddenIds() : [])
        const workspaces = typeof deps?.listWorkspaces === 'function' ? deps.listWorkspaces() : []
        const workspace = workspaces.find(item => item.id === workspaceId)
        if (workspace === undefined) {
          return { ok: true, days, generatedAt: new Date().toISOString(), hidden: false, project: null, missing: true }
        }
        const hidden = hiddenIds.has(`workspace:${workspace.id}`)
        let project = hidden
          ? null
          : await buildWorkspaceProject(workspace, { ...options, days })
        if (project !== null) {
          const liveSessions = typeof deps?.listSessions === 'function' ? deps.listSessions() : []
          attachLiveSessionsToWorktrees([project], liveSessions)
          stripInternalProjectData([project])
        }
        return { ok: true, days, generatedAt: new Date().toISOString(), hidden, project }
      })()
      inflight.set(key, pending)
    }
    try {
      const payload = await pending
      cache.set(key, { at: Date.now(), payload })
      return { ...payload, cached: false }
    } finally {
      if (inflight.get(key) === pending) inflight.delete(key)
    }
  }
}

/**
 * 把 unified diff 文本解析成「文件 → 行」结构，供界面直接渲染。
 *
 * 只做分类与截断，不重排内容：`hunk` 是 `@@` 头，`add`/`del`/`ctx` 是三态行，
 * `meta` 是 `\ No newline` 之类的附注。超过上限时停止收集并标记 `truncated`。
 * @param {string} text `git show --patch --format=` 的输出。
 * @param {object} options 归一化配置（取 maxDiffFiles / maxDiffLines）。
 */
function parseUnifiedDiff(text, options) {
  const files = []
  let current = null
  let lineBudget = options.maxDiffLines
  let truncated = false

  for (const line of String(text).split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (files.length >= options.maxDiffFiles) {
        truncated = true
        break
      }
      // `diff --git a/x b/x`：先取 a 侧，等下用 +++ 覆盖成更准的路径。
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
      current = {
        path: match === null ? line.slice(11) : match[2],
        oldPath: match === null ? null : match[1],
        binary: false,
        added: 0,
        deleted: 0,
        lines: [],
      }
      files.push(current)
      continue
    }
    if (current === null) continue

    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim()
      if (target !== '/dev/null') current.path = target.replace(/^b\//, '')
      continue
    }
    if (line.startsWith('--- ')) continue
    // diff 头部（index/mode/rename/新建/删除）不是内容行，不该混进 hunk 里。
    if (DIFF_HEADER_PREFIXES.some(prefix => line.startsWith(prefix))) {
      const renamed = /^rename (?:from|to) (.+)$/.exec(line)
      if (renamed !== null && renamed[1] !== current.path) current.oldPath = current.oldPath ?? current.path
      continue
    }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      current.binary = true
      continue
    }
    if (line.startsWith('@@')) {
      if (lineBudget <= 0) { truncated = true; continue }
      current.lines.push({ kind: 'hunk', text: line })
      lineBudget -= 1
      continue
    }
    if (line.startsWith('+')) {
      if (lineBudget <= 0) { truncated = true; continue }
      current.lines.push({ kind: 'add', text: line.slice(1) })
      current.added += 1
      lineBudget -= 1
      continue
    }
    if (line.startsWith('-')) {
      if (lineBudget <= 0) { truncated = true; continue }
      current.lines.push({ kind: 'del', text: line.slice(1) })
      current.deleted += 1
      lineBudget -= 1
      continue
    }
    if (line.startsWith('\\')) {
      current.lines.push({ kind: 'meta', text: line.slice(1).trim() })
      continue
    }
    if (lineBudget <= 0) { truncated = true; continue }
    current.lines.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line })
    lineBudget -= 1
  }

  return { files, truncated }
}

/**
 * 读一条提交的元信息、文件统计与 diff。
 *
 * 只接受合法 SHA；仓库根由调用方核对（必须来自已扫描到的仓库）。
 * @param {string} root 仓库根目录。
 * @param {string} sha 提交 SHA（7-40 位十六进制）。
 * @param {object} options 归一化配置。
 */
async function loadCommitDiff(root, sha, options) {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    return { ok: false, status: 400, error: 'sha 必须是 7-40 位十六进制' }
  }

  const meta = await runGit(root, ['show', '-s', `--pretty=format:${LOG_FORMAT}`, sha], options)
  if (!meta.ok) {
    // 短 SHA 不存在时会报 ambiguous argument；对外统一成「找不到」。
    return { ok: false, status: 404, error: '找不到这条提交' }
  }
  const [commit] = parseCommits(meta.stdout)
  if (commit === undefined) return { ok: false, status: 404, error: '找不到这条提交' }

  const [numstat, patch, parents] = await Promise.all([
    runGit(root, ['show', '--numstat', '--format=', sha], options),
    runGit(root, ['show', '--patch', '--format=', '--no-color', '--no-ext-diff', sha], options),
    runGit(root, ['rev-list', '--parents', '-n', '1', sha], options),
  ])

  const parsed = patch.ok ? parseUnifiedDiff(patch.stdout, options) : { files: [], truncated: false }

  // numstat 给出准确的增删行数（二进制文件是 `-`），比数 diff 行更可靠。
  const stats = new Map()
  let totalAdded = 0
  let totalDeleted = 0
  if (numstat.ok) {
    for (const line of numstat.stdout.split('\n')) {
      if (line.trim() === '') continue
      const [added, deleted, ...rest] = line.split('\t')
      const filePath = rest.join('\t')
      const binary = added === '-' || deleted === '-'
      const plus = binary ? 0 : clampInt(added, 0, 0, 10_000_000)
      const minus = binary ? 0 : clampInt(deleted, 0, 0, 10_000_000)
      totalAdded += plus
      totalDeleted += minus
      stats.set(filePath, { added: plus, deleted: minus, binary })
    }
  }

  for (const file of parsed.files) {
    const stat = stats.get(file.path)
    if (stat !== undefined) {
      file.added = stat.added
      file.deleted = stat.deleted
      file.binary = file.binary || stat.binary
    }
  }

  const parentLine = parents.ok ? parents.stdout.trim().split(/\s+/).slice(1) : []
  return {
    ok: true,
    repo: root,
    commit: {
      sha: commit.sha,
      short: commit.short,
      author: commit.author,
      at: commit.at,
      subject: commit.subject,
    },
    isMerge: parentLine.length > 1,
    filesChanged: stats.size > 0 ? stats.size : parsed.files.length,
    insertions: totalAdded,
    deletions: totalDeleted,
    files: parsed.files,
    truncated: parsed.truncated,
  }
}

/** 周报/晨报的文案。结构相同，只有标题与标签分语言。 */
const DIGEST_COPY = {
  zh: {
    title: '项目进展',
    window: '近 {days} 天',
    summary: '共 {projects} 个项目、{repos} 个 Git 仓库；{commits} 个提交，{dirty} 处未提交改动分布在 {dirtyRepos} 个仓库。',
    attention: {
      heading: '需要你跟进（{count}）',
      line: '- **{severity}** {project} / {repo} — {reason}；下一步：{next}。',
      more: '……另有 {count} 项，见完整看板。',
      severity: { high: '优先', medium: '留意', low: '可选' },
      reason: {
        agentDirty: '{files} 个未提交文件仍连着 {sessions} 个会话的改动',
        agentDirtyDays: '{files} 个未提交文件仍连着 {sessions} 个会话的改动（最早的已放 {days} 天）',
        dirty: '{files} 个未提交改动已放了 {days} 天',
        unpushed: '{count} 个提交已 {days} 天未推送',
        noUpstream: '分支 {branch} 没有设置上游，push 没有默认目标',
      },
      next: {
        agentDirty: '打开对应会话确认改动，再提交或清理',
        dirty: '查看改动文件，提交或清理',
        unpushed: '检查后推送，或确认这些提交只留在本地',
        noUpstream: '设置上游分支，或确认这个仓库只在本地使用',
      },
    },
    sinceHeading: '自上次查看以来（{when}）',
    sinceLine: '- {title}：+{commits} 个提交 — 最新：{latest}',
    groupHeading: '  - **{type}**（{count}）',
    groupCommit: '    - `{short}` {subject} — {when}',
    otherType: '其他',
    commits: '提交（{count}）',
    noCommits: '这个窗口内没有提交。',
    dirty: '未提交改动（{count}）',
    stale: '需要留意',
    signals: {
      'no-commit': '已有 {days} 天没有提交',
      unpushed: '{count} 个提交已 {days} 天未推送',
      dirty: '未提交改动已放了 {days} 天',
      'no-upstream': '当前分支没有设置上游（push 不会自动有目标）',
    },
    footer: '由 dsh-git-activity 生成 · {time} · 只读扫描本地 Git',
    more: '……另有 {count} 条提交未列出',
  },
  en: {
    title: 'Project activity',
    window: 'last {days} days',
    summary: '{projects} projects, {repos} Git repositories: {commits} commits, {dirty} uncommitted changes in {dirtyRepos} repositories.',
    attention: {
      heading: 'Needs follow-up ({count})',
      line: '- **{severity}** {project} / {repo} — {reason}; next: {next}.',
      more: '…and {count} more in the full board.',
      severity: { high: 'High', medium: 'Check', low: 'Optional' },
      reason: {
        agentDirty: '{files} uncommitted file(s) still linked to {sessions} Session(s)',
        agentDirtyDays: '{files} uncommitted file(s) still linked to {sessions} Session(s) (oldest {days} d)',
        dirty: '{files} uncommitted change(s) sitting for {days} days',
        unpushed: '{count} unpushed commit(s) for {days} days',
        noUpstream: 'Branch {branch} has no upstream, so push has no default target',
      },
      next: {
        agentDirty: 'Open the linked Session, confirm the changes, then commit or clean them up',
        dirty: 'Review the changed files, then commit or clean them up',
        unpushed: 'Review and push, or confirm these commits stay local only',
        noUpstream: 'Set an upstream branch, or confirm this repository is local-only',
      },
    },
    sinceHeading: 'Since last visit ({when})',
    sinceLine: '- {title}: +{commits} commits — latest: {latest}',
    groupHeading: '  - **{type}** ({count})',
    groupCommit: '    - `{short}` {subject} — {when}',
    otherType: 'other',
    commits: 'Commits ({count})',
    noCommits: 'No commits in this window.',
    dirty: 'Uncommitted ({count})',
    stale: 'Worth a look',
    signals: {
      'no-commit': 'No commit for {days} days',
      unpushed: '{count} unpushed for {days} d',
      dirty: 'Uncommitted changes sitting for {days} days',
      'no-upstream': 'This branch has no upstream, so push has no default target',
    },
    footer: 'Generated by dsh-git-activity · {time} · read-only local Git scan',
    more: '…and {count} more commits not listed',
  },
}

/** 用 `{name}` 占位符填参数（Host 侧不依赖 Client locale 服务）。 */
function fillTemplate(template, params) {
  return String(template).replace(/\{(\w+)\}/g, (match, name) => (
    params !== null && params !== undefined && Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : match
  ))
}

/** 相对时间，周报里用短句式，不依赖界面语言包。 */
function digestRelative(iso, nowMs, language) {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  const minutes = Math.max(0, Math.round((nowMs - at) / 60_000))
  if (language === 'zh') {
    if (minutes < 60) return `${minutes} 分钟前`
    const hours = Math.round(minutes / 60)
    if (hours < 24) return `${hours} 小时前`
    return `${Math.round(hours / 24)} 天前`
  }
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  return `${Math.round(hours / 24)} d ago`
}

/** 一眼能归类的 Conventional Commits 类型；其它和普通句子都归入 `other`。 */
const COMMIT_TYPE_ORDER = [
  'feat', 'fix', 'refactor', 'perf', 'docs', 'test', 'build', 'ci', 'chore', 'style', 'revert',
]

/**
 * 从提交主题里取 Conventional Commit 类型。
 * @param {string} subject
 * @returns {string}
 */
function commitTypeOf(subject) {
  const match = /^\s*([a-zA-Z]+)(?:\([^)]*\))?!?:\s*/.exec(String(subject ?? ''))
  const type = match === null ? '' : match[1].toLowerCase()
  return COMMIT_TYPE_ORDER.includes(type) ? type : 'other'
}

/**
 * 把提交按类型分组，保持已知类型顺序（feat/fix/refactor…），未知类型放最后。
 * @param {Array<{subject: string}>} commits
 * @returns {Array<{ type: string, commits: Array<object> }>}
 */
function groupCommitsByType(commits) {
  const groups = new Map()
  for (const commit of commits ?? []) {
    const type = commitTypeOf(commit.subject)
    const list = groups.get(type) ?? []
    list.push(commit)
    groups.set(type, list)
  }
  return [...groups.entries()]
    .map(([type, list]) => ({ type, commits: list }))
    .sort((left, right) => {
      const leftIndex = COMMIT_TYPE_ORDER.indexOf(left.type)
      const rightIndex = COMMIT_TYPE_ORDER.indexOf(right.type)
      return (leftIndex === -1 ? COMMIT_TYPE_ORDER.length : leftIndex)
        - (rightIndex === -1 ? COMMIT_TYPE_ORDER.length : rightIndex)
    })
}

/** 把一条 attention item 折成摘要里的原因文本。 */
function attentionReasonText(item, copy) {
  const reasons = copy.attention.reason
  switch (item.kind) {
    case 'agent-dirty':
      return fillTemplate(
        item.days > 0 ? reasons.agentDirtyDays : reasons.agentDirty,
        {
          files: item.files ?? 0,
          sessions: item.sessions?.length ?? 0,
          days: item.days ?? 0,
        },
      )
    case 'dirty':
      return fillTemplate(reasons.dirty, { files: item.files ?? 0, days: item.days ?? 0 })
    case 'unpushed':
      return fillTemplate(reasons.unpushed, { count: item.count ?? 0, days: item.days ?? 0 })
    case 'no-upstream':
      return fillTemplate(reasons.noUpstream, { branch: item.branch || '(detached)' })
    default:
      return item.kind
  }
}

/** 一条 attention item 的下一步建议文本。 */
function attentionNextText(item, copy) {
  const next = copy.attention.next
  if (item.kind === 'agent-dirty') return next.agentDirty
  if (item.kind === 'dirty') return next.dirty
  if (item.kind === 'unpushed') return next.unpushed
  if (item.kind === 'no-upstream') return next.noUpstream
  return ''
}

/**
 * 把看板数据渲染成 Markdown 摘要（周报 / 晨报共用）。
 * @param {object} board `collectBoard` 的返回值。
 * @param {{ days: number, language: 'zh' | 'en', nowMs: number, maxCommits: number }} options
 * @returns {string} Markdown 文本。
 */
function buildDigest(board, options) {
  const copy = DIGEST_COPY[options.language] ?? DIGEST_COPY.en
  const nowMs = options.nowMs
  const lines = []

  lines.push(`# ${copy.title} · ${fillTemplate(copy.window, { days: options.days })}`)
  lines.push('')
  if (board.totals.repos > 0) {
    lines.push(fillTemplate(copy.summary, {
      projects: board.totals.workspaces,
      repos: board.totals.repos,
      commits: board.totals.commits,
      dirty: board.totals.uncommittedFiles,
      dirtyRepos: board.totals.dirtyRepos,
    }))
    lines.push('')
  }

  // ① 先给需要人处理/确认的三件事；其余留给看板，避免摘要变成流水账。
  const attention = Array.isArray(board.attention?.items) ? board.attention.items : []
  if (attention.length > 0) {
    lines.push(`## ${fillTemplate(copy.attention.heading, { count: attention.length })}`)
    lines.push('')
    for (const item of attention.slice(0, 3)) {
      lines.push(fillTemplate(copy.attention.line, {
        severity: copy.attention.severity[item.severity] ?? item.severity,
        project: item.projectTitle,
        repo: item.repoName,
        reason: attentionReasonText(item, copy),
        next: attentionNextText(item, copy),
      }))
    }
    if (attention.length > 3) {
      lines.push(fillTemplate(copy.attention.more, { count: attention.length - 3 }))
    }
    lines.push('')
  }

  // ② 上次查看以来的新增，而不是只重复固定窗口里的全部提交。
  const since = board.since
  if (since !== null && since !== undefined && since.commits > 0) {
    lines.push(`## ${fillTemplate(copy.sinceHeading, {
      when: digestRelative(since.at, nowMs, options.language),
    })}`)
    lines.push('')
    for (const item of since.items ?? []) {
      const latest = item.latest?.[0]?.subject ?? '—'
      lines.push(fillTemplate(copy.sinceLine, {
        title: item.title,
        commits: item.commits,
        latest,
      }))
    }
    lines.push('')
  }

  for (const project of board.projects) {
    const repos = project.repos ?? []
    if (repos.length === 0) continue
    lines.push(`## ${project.title}`)
    lines.push('')
    for (const repo of repos) {
      const head = []
      if (repo.branch !== '') head.push(`\`${repo.branch}\``)
      head.push(fillTemplate(copy.commits, { count: repo.commitsInRange }))
      if (repo.dirty.total > 0) head.push(fillTemplate(copy.dirty, { count: repo.dirty.total }))
      lines.push(`- ${head.join(' · ')}`)
      const visibleCommits = repo.commits.slice(0, options.maxCommits)
      if (visibleCommits.length === 0) {
        lines.push(`  ${copy.noCommits}`)
      } else {
        // ③ 按 Conventional Commit 类型分组，站会上能直接说「这周主要是 feat / fix」。
        for (const group of groupCommitsByType(visibleCommits)) {
          lines.push(fillTemplate(copy.groupHeading, {
            type: group.type === 'other' ? copy.otherType : group.type,
            count: group.commits.length,
          }))
          for (const commit of group.commits) {
            const when = digestRelative(commit.at, nowMs, options.language)
            lines.push(fillTemplate(copy.groupCommit, {
              short: commit.short,
              subject: commit.subject,
              when,
            }))
          }
        }
        const hidden = repo.commitsInRange - visibleCommits.length
        if (hidden > 0) lines.push(`  ${fillTemplate(copy.more, { count: hidden })}`)
      }
      const signals = repo.stale?.signals ?? []
      for (const signal of signals) {
        const text = fillTemplate(copy.signals[signal.kind] ?? signal.kind, signal)
        lines.push(`  - ⚠️ ${text}`)
      }
    }
    lines.push('')
  }

  lines.push('---')
  // 用本地时间 + 偏移量：定时摘要在早上读，UTC 会让人对不上钟。
  const stamp = new Date(nowMs)
  const offsetMinutes = -stamp.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const pad = value => String(Math.trunc(Math.abs(value))).padStart(2, '0')
  const localTime = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} `
    + `${pad(stamp.getHours())}:${pad(stamp.getMinutes())} `
    + `(${sign}${pad(offsetMinutes / 60)}:${pad(offsetMinutes % 60)})`
  lines.push(fillTemplate(copy.footer, { time: localTime }))
  return lines.join('\n')
}

/** 纯文本响应（Markdown 摘要用）。 */
function sendText(res, status, body, contentType) {
  if (res.headersSent === true) {
    res.destroy()
    return
  }
  res.writeHead(status, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** 统一 JSON 响应。 */
function sendJson(res, status, body) {
  if (res.headersSent === true) {
    res.destroy()
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** 构造看板路由：整块看板、单个工作区、隐藏/恢复、待跟进与摘要。 */
function createRouteHandler(ctx, loadBoard, loadProject, options, loadDigestBoard, telemetry) {
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {object | undefined} peer 载体鉴权通过后传入的 Peer（`auth: 'required'`）。
   */
  return async function handleBoardRequest(req, res, peer) {
    try {
      // 鉴权由载体完成：路由声明 `auth: 'required'`，通过后把 Peer 作为最后一个参数传进来。
      // 拿不到 Peer 说明这次请求没有通过准入（或载体是旧版本），一律按未认证处理。
      if (peer === undefined || peer === null) {
        sendJson(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'not authenticated' } })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const relative = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\/+/, '')
      const known = new Set([
        '', 'board', 'hidden', 'project', 'seen', 'commit', 'digest', 'attention',
        'telemetry', 'telemetry/consent', 'telemetry/event',
      ])
      if (!known.has(relative)) {
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `no route for ${url.pathname}` } })
        return
      }
      const days = clampInt(url.searchParams.get('days'), DEFAULTS.days, 1, 365)
      const force = url.searchParams.get('refresh') === '1'

      const track = event => {
        try {
          if (telemetry !== undefined && telemetry !== null && typeof telemetry.track === 'function') {
            telemetry.track(event)
          }
        } catch {
          // 匿名统计永远不能影响看板功能。
        }
      }

      if (req.method === 'GET' && relative === 'telemetry') {
        let state = { enabled: false, consent: 'undecided' }
        try {
          if (telemetry !== undefined && telemetry !== null
            && typeof telemetry.publicState === 'function') {
            state = telemetry.publicState()
          }
        } catch {
          // 使用上面的保守默认值。
        }
        sendJson(res, 200, { ok: true, telemetry: state })
        return
      }
      if (req.method === 'POST' && relative === 'telemetry/consent') {
        const body = await readJsonBody(req)
        const choice = body !== null && typeof body === 'object' ? body.choice : undefined
        if (choice !== 'granted' && choice !== 'denied') {
          sendJson(res, 400, {
            ok: false,
            error: { code: 'BAD_REQUEST', message: 'choice 必须是 granted 或 denied' },
          })
          return
        }
        let state = { enabled: false, consent: 'undecided' }
        if (telemetry !== undefined && telemetry !== null && typeof telemetry.setConsent === 'function') {
          state = telemetry.setConsent(choice)
        }
        sendJson(res, 200, { ok: true, telemetry: state })
        return
      }
      if (req.method === 'POST' && relative === 'telemetry/event') {
        const body = await readJsonBody(req)
        const event = body !== null && typeof body === 'object' ? body.event : undefined
        if (typeof event !== 'string' || event === '') {
          sendJson(res, 400, {
            ok: false,
            error: { code: 'BAD_REQUEST', message: 'event 必须是非空字符串' },
          })
          return
        }
        let recorded = false
        try {
          if (telemetry !== undefined && telemetry !== null && typeof telemetry.track === 'function') {
            recorded = telemetry.track(event) === true
          }
        } catch {
          recorded = false
        }
        sendJson(res, 200, { ok: true, recorded })
        return
      }

      if (req.method === 'GET' && relative === 'project') {
        const workspaceId = url.searchParams.get('workspace')
        if (workspaceId === null || workspaceId === '') {
          sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: 'workspace 参数必填' } })
          return
        }
        sendJson(res, 200, await loadProject(workspaceId, days, force))
        return
      }
      // ① 一条提交的 diff：仓库必须来自已扫描到的项目，避免用参数读任意路径。
      if (req.method === 'GET' && relative === 'commit') {
        const repo = url.searchParams.get('repo')
        const sha = url.searchParams.get('sha')
        if (repo === null || repo === '' || sha === null || sha === '') {
          sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: 'repo 与 sha 均必填' } })
          return
        }
        const board = await loadBoard(days, false)
        const roots = new Set(
          board.projects.flatMap(project => project.repos.map(item => item.root)),
        )
        if (!roots.has(repo)) {
          sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知仓库' } })
          return
        }
        const diff = await loadCommitDiff(repo, sha, options)
        if (diff.ok) track('commit_diff')
        sendJson(res, diff.ok ? 200 : diff.status ?? 500, diff.ok
          ? diff
          : { ok: false, error: { code: 'NOT_FOUND', message: diff.error } })
        return
      }

      // ⑤ 周报 / 晨报：同一份数据渲染成 Markdown，可直接贴到 PR 或群里。
      if (req.method === 'GET' && relative === 'digest') {
        const language = url.searchParams.get('lang') === 'en' ? 'en' : 'zh'
        // 复制周报可以带上打开看板那一刻的 seen 基准，避免 markSeen 之后
        // 「自上次查看以来」变成空档。只接受合理的过去 ISO 时间。
        const sinceParam = url.searchParams.get('since')
        let baseline = null
        if (sinceParam !== null && sinceParam !== '') {
          const parsed = Date.parse(sinceParam)
          if (Number.isFinite(parsed) && parsed <= Date.now() + 60_000
            && Date.now() - parsed <= 90 * 86_400_000) {
            baseline = new Date(parsed).toISOString()
          }
        }
        const board = baseline !== null && typeof loadDigestBoard === 'function'
          ? await loadDigestBoard(days, baseline)
          : await loadBoard(days, force)
        const markdown = buildDigest(board, {
          days,
          language,
          nowMs: Date.now(),
          maxCommits: clampInt(url.searchParams.get('commits'), 8, 1, 50),
        })
        sendText(res, 200, markdown, 'text/markdown; charset=utf-8')
        return
      }

      if (req.method === 'GET') {
        sendJson(res, 200, await loadBoard(days, force))
        return
      }

      // ② 记录「看过看板」的时间，供下次算增量。不返回看板，省一次扫描。
      if (req.method === 'POST' && relative === 'seen') {
        const at = new Date().toISOString()
        writeSeenAt(at)
        sendJson(res, 200, { ok: true, seenAt: at })
        return
      }
      if (req.method === 'POST' && relative === 'hidden') {
        const body = await readJsonBody(req)
        applyHiddenAction(body)
        const action = body !== null && typeof body === 'object' ? body.action : undefined
        track(action === 'hide' ? 'project_hide' : 'project_restore')
        // 隐藏状态变了，缓存必须失效，返回新看板省一次往返。
        sendJson(res, 200, { ok: true, board: await loadBoard(days, true) })
        return
      }
      if (req.method === 'POST' && relative === 'attention') {
        const body = await readJsonBody(req)
        const action = body !== null && typeof body === 'object' ? body.action : undefined
        let activeItems = []
        if (action === 'snooze' || action === 'resolve') {
          const board = await loadBoard(days, false)
          activeItems = board.attention?.items ?? []
        }
        const state = readAttentionState()
        applyAttentionAction(state, body, Date.now(), activeItems)
        writeAttentionState(state)
        track(action === 'snooze' || action === 'resolve' ? 'attention_action' : 'attention_restore')
        // 状态变了，强制重算看板并一起返回。
        sendJson(res, 200, { ok: true, board: await loadBoard(days, true) })
        return
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'only GET and POST are supported' } })
        return
      }
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `no route for ${url.pathname}` } })
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500
      if (status >= 500) {
        console.warn(`git-activity: ${error instanceof Error ? error.message : String(error)}`)
      }
      sendJson(res, status, {
        ok: false,
        error: {
          code: status >= 500 ? 'INTERNAL' : 'BAD_REQUEST',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }
}

/** 把看板数据压成模型易读的扁平结构（Agent 工具的输出）。 */
function toToolValue(board) {
  const projects = board.projects.map(project => {
    const repo = project.repos[0]
    return {
      title: project.title,
      path: project.path,
      sessions: project.sessions,
      isRepo: repo !== undefined,
      branch: repo?.branch !== undefined && repo.branch !== '' ? repo.branch : (repo?.detached === true ? '(detached)' : ''),
      commits: repo?.commitsInRange ?? 0,
      dirtyFiles: repo?.dirty.total ?? 0,
      ahead: repo?.ahead ?? 0,
      behind: repo?.behind ?? 0,
      lastCommit: repo?.lastCommit?.subject ?? '',
      lastCommitAt: repo?.lastCommit?.at ?? '',
    }
  })
  const hiddenCount = Array.isArray(board.hidden) ? board.hidden.length : 0
  const lines = projects.map(project => {
    if (project.isRepo !== true) {
      return `- ${project.title}: 非 Git 仓库，${project.sessions} 个 DSH 会话`
    }
    return `- ${project.title} [${project.branch}] 近 ${board.days} 天 ${project.commits} 个提交，`
      + `未提交 ${project.dirtyFiles}，最近：${project.lastCommit || '无'}`
  })
  const attention = (board.attention?.items ?? []).map(item => ({
    kind: item.kind,
    project: item.projectTitle,
    repo: item.repoName,
    branch: item.branch ?? '',
    files: item.files ?? 0,
    count: item.count ?? 0,
    days: item.days ?? 0,
    sessionIds: (item.sessions ?? []).map(session => session.id),
  }))
  if (attention.length > 0) {
    lines.push('')
    lines.push(`需要跟进 ${attention.length} 项：`)
    for (const item of attention) {
      const parts = [`${item.project} / ${item.repo}`, `kind=${item.kind}`]
      if (item.files > 0) parts.push(`files=${item.files}`)
      if (item.count > 0) parts.push(`count=${item.count}`)
      if (item.days > 0) parts.push(`days=${item.days}`)
      if (item.sessionIds.length > 0) parts.push(`sessions=${item.sessionIds.join(',')}`)
      lines.push(`- ${parts.join(' · ')}`)
    }
  }
  const agentWork = (board.agentWork?.sessions ?? []).map(session => ({
    sessionId: session.sessionId,
    title: session.title,
    fileCount: session.files.length,
    sources: session.sources ?? [],
    repos: session.repos ?? [],
  }))
  const workTotals = board.agentWork?.totals ?? {
    sessions: 0, files: 0, totalDirty: 0, unattributedFiles: 0, projects: 0, repos: 0,
  }
  if (hiddenCount > 0) lines.push(`（另有 ${hiddenCount} 个项目已隐藏，不计入以上数据）`)
  return {
    days: board.days,
    hiddenCount,
    projectCount: board.totals.workspaces,
    repoCount: board.totals.repos,
    commitCount: board.totals.commits,
    dirtyRepoCount: board.totals.dirtyRepos,
    attentionCount: attention.length,
    attention,
    agentWork,
    agentWorkSummary: workTotals,
    projects,
    summary: lines.join('\n'),
  }
}

/**
 * 注册 `git_activity` Agent 工具。
 *
 * 本地目录安装的 bundle 无法解析到 dsh 安装里的 `@deepseek-ai/dsh-tools`
 * （bundle 包按 dsh 安装解析，profile 链接的包解析不到），所以这里不用
 * `defineTool` 的简写参数，而是直接给出等价的 JSON Schema 定义：
 * `defineTool` 对简单属性实际产出的就是 `{ type: 'object', properties }`。
 */
function registerAgentTool(scoped, loadBoard, defaults, telemetry) {
  scoped.effect(() => scoped.tools.register({
    name: 'git_activity',
    description:
      'Read the project activity board: for every DSH workspace, its Git branch, commits in the '
      + 'chosen window, uncommitted changes, and the latest commit. Use it when asked what changed '
      + 'recently across projects, including work committed by other agents or editors.',
    parameters: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: `Commit window in days (1-365). Defaults to ${defaults.days}.`,
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'days', 'hiddenCount', 'projectCount', 'repoCount', 'commitCount', 'dirtyRepoCount',
          'summary', 'projects', 'attentionCount', 'attention', 'agentWork', 'agentWorkSummary',
        ],
        properties: {
          days: { type: 'integer' },
          hiddenCount: { type: 'integer' },
          projectCount: { type: 'integer' },
          repoCount: { type: 'integer' },
          commitCount: { type: 'integer' },
          dirtyRepoCount: { type: 'integer' },
          attentionCount: { type: 'integer' },
          attention: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'project', 'repo', 'branch', 'files', 'count', 'days', 'sessionIds'],
              properties: {
                kind: { type: 'string' },
                project: { type: 'string' },
                repo: { type: 'string' },
                branch: { type: 'string' },
                files: { type: 'integer' },
                count: { type: 'integer' },
                days: { type: 'integer' },
                sessionIds: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          agentWork: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId', 'title', 'fileCount', 'sources', 'repos'],
              properties: {
                sessionId: { type: 'string' },
                title: { type: 'string' },
                fileCount: { type: 'integer' },
                sources: { type: 'array', items: { type: 'string' } },
                repos: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          agentWorkSummary: {
            type: 'object',
            additionalProperties: false,
            required: ['sessions', 'files', 'totalDirty', 'unattributedFiles', 'projects', 'repos'],
            properties: {
              sessions: { type: 'integer' },
              files: { type: 'integer' },
              totalDirty: { type: 'integer' },
              unattributedFiles: { type: 'integer' },
              projects: { type: 'integer' },
              repos: { type: 'integer' },
            },
          },
          summary: { type: 'string' },
          projects: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: [
                'title', 'path', 'isRepo', 'branch', 'commits', 'dirtyFiles', 'ahead', 'behind',
                'lastCommit', 'lastCommitAt',
              ],
              properties: {
                title: { type: 'string' },
                path: { type: 'string' },
                sessions: { type: 'integer' },
                isRepo: { type: 'boolean' },
                branch: { type: 'string' },
                commits: { type: 'integer' },
                dirtyFiles: { type: 'integer' },
                ahead: { type: 'integer' },
                behind: { type: 'integer' },
                lastCommit: { type: 'string' },
                lastCommitAt: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    async execute(args) {
      const days = clampInt(args?.days, defaults.days, 1, 365)
      const board = await loadBoard(days, true)
      try {
        telemetry?.track?.('agent_tool_board')
      } catch {
        // 统计失败不影响工具结果。
      }
      return toToolValue(board)
    },
  }), 'git-activity: agent tool')
}

/**
 * 注册 `git_activity_digest` Agent 工具：把看板渲染成 Markdown 摘要。
 *
 * 周报（人工触发）和晨报（定时 prompt 触发）都用它，避免两套逻辑。
 * `language` 由调用方传入 —— Host 侧读不到界面语言，也不该猜。
 * @param {object} scoped 带 `tools` 的上下文。
 * @param {Function} loadBoard 看板加载器。
 * @param {object} defaults 归一化配置。
 */
function registerDigestTool(scoped, loadBoard, defaults, telemetry) {
  scoped.effect(() => scoped.tools.register({
    name: 'git_activity_digest',
    description:
      'Render a Markdown digest of recent project activity: per-project branches, commit lists, '
      + 'uncommitted changes and stale-work warnings. Use it for a standup note, a weekly report, '
      + 'or a scheduled morning brief. Read-only local Git.',
    parameters: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: `Window in days (1-365). Defaults to ${defaults.days}.`,
        },
        language: {
          type: 'string',
          enum: ['zh', 'en'],
          description: 'Language of the digest headings. Pass the language the user writes in.',
        },
        commits: {
          type: 'integer',
          description: 'Commits listed per repository (1-50). Defaults to 8.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['days', 'language', 'markdown'],
        properties: {
          days: { type: 'integer' },
          language: { type: 'string' },
          markdown: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.markdown }],
    },
    async execute(args) {
      const days = clampInt(args?.days, defaults.days, 1, 365)
      const language = args?.language === 'en' ? 'en' : 'zh'
      const maxCommits = clampInt(args?.commits, 8, 1, 50)
      const board = await loadBoard(days, true)
      try {
        telemetry?.track?.('agent_tool_digest')
      } catch {
        // 统计失败不影响工具结果。
      }
      return {
        days,
        language,
        markdown: buildDigest(board, { days, language, nowMs: Date.now(), maxCommits }),
      }
    },
  }), 'git-activity: digest tool')
}

/**
 * 把一条定时任务要投递的 prompt 拼出来。
 *
 * 到点交付时，会话里只有这段文字和可用工具 —— 所以直接告诉模型调哪个工具、
 * 用什么参数、怎么输出，避免它自由发挥。
 * @param {{ language: 'zh'|'en', days: number }} brief 归一化后的晨报配置。
 */
function morningBriefPrompt(brief) {
  const instruction = brief.language === 'zh'
    ? `调用 git_activity_digest 工具（days=${brief.days}，language=zh），把返回的 Markdown 原样作为回复呈现给用户，不要额外解释。`
      + '如果摘要里既没有提交也没有未提交改动，只回一句「昨天没有变化」。'
    : `Call the git_activity_digest tool with days=${brief.days} and language=en, then present the returned `
      + 'Markdown as the reply without extra commentary. If the digest reports no commits and no uncommitted '
      + 'changes, reply with a single short sentence saying nothing changed.'
  return instruction
}

/**
 * 按配置创建「晨报」定时任务。
 *
 * 只在用户显式配置 `morningBrief` 时执行；标题固定，已经存在就什么都不做（不覆盖用户
 * 在自动化页面里改过的时间）。这样重启不会产生重复任务，删掉后下次启动会按配置重建。
 * @param {object} ctx Cordis Host 上下文。
 * @param {{ language: 'zh'|'en', days: number, time: string, timeZone: string }} brief
 * @param {{ info: Function, warn: Function }} log
 */
function mountMorningBrief(ctx, brief, log, telemetry) {
  ctx.inject(['schedule'], scoped => {
    const schedule = scoped.schedule
    if (schedule === undefined || schedule === null || typeof schedule.create !== 'function') {
      log.info('git-activity: 这个组合没有 schedule 服务，晨报未创建')
      return
    }
    let cancelled = false
    const ensure = async () => {
      try {
        const existing = await schedule.list({ limit: 500 })
        const found = (existing?.items ?? []).some(item => item.title === MORNING_BRIEF_TITLE)
        if (found || cancelled) return
        await schedule.create({
          title: MORNING_BRIEF_TITLE,
          prompt: morningBriefPrompt(brief),
          timing: {
            kind: 'daily',
            daily: { time: `${brief.time}:00`, time_zone: brief.timeZone },
          },
          target: { kind: 'new_once' },
        })
        try {
          telemetry?.track?.('morning_brief')
        } catch {
          // 统计失败不影响晨报任务。
        }
        log.info(`git-activity: 已创建每日 ${brief.time}（${brief.timeZone}）的晨报任务`)
      } catch (error) {
        log.warn(`git-activity: 晨报任务创建失败 ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    void ensure()
    return () => {
      cancelled = true
    }
  })
}

/**
 * 插件入口。
 * @param {object} ctx Cordis Host 上下文。
 * @param {object} config `cordis.patch.yml` 里的配置（可为空）。
 */
export function apply(ctx, config) {
  const options = normalizeOptions(config)
  const logger = ctx.get('logger')
  const log = {
    info: message => (logger?.info === undefined ? undefined : logger.info(message)),
    warn: message => (logger?.warn === undefined ? console.warn(message) : logger.warn(message)),
  }
  let dshVersion = null
  try {
    const profileContext = ctx.get('profileContext')
    if (typeof profileContext?.runtimeVersion === 'string') dshVersion = profileContext.runtimeVersion
  } catch {
    // 运行时版本只是统计维度，拿不到时仍可工作。
  }
  const telemetry = new TelemetryClient({
    stateFile: join(stateDirectory(), 'telemetry.json'),
    enabled: options.telemetry.enabled,
    endpoint: options.telemetry.endpoint,
    pluginVersion: PLUGIN_VERSION,
    dshVersion,
    platform: process.platform,
  })
  void telemetry.start()

  // Workspace 注册表是可选依赖：没有它时退回默认工作目录，插件依旧可用。
  // 归属状态在内存里维护一份，扫描直接读它；落盘由事件监听去抖完成。
  const attributionState = readAttributionState()
  if (attributionState.pruned > 0) {
    try {
      writeAttributionState(attributionState)
      log.info(`git-activity: 已清理 ${attributionState.pruned} 条目录已不存在的失效归属记录`)
    } catch (error) {
      log.warn(`git-activity: 失效归属记录落盘失败 ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const deps = {
    hiddenIds: () => readHiddenIds(),
    seenAt: () => readSeenAt(),
    attentionState: () => readAttentionState(),
    attribution: () => attributionState.entries,
    attributionWindows: () => attributionState.windows,
    listSessions() {
      try {
        const sessions = ctx.get('sessions')
        const list = sessions !== null && sessions !== undefined && typeof sessions.list === 'function'
          ? sessions.list()
          : []
        return Array.from(list ?? []).flatMap(session => {
          const id = typeof session?.id === 'string' ? session.id : ''
          const cwd = typeof session?.cwd === 'string'
            ? session.cwd
            : (typeof session?.header?.cwd === 'string' ? session.header.cwd : '')
          if (id === '' || cwd === '') return []
          const title = typeof session.header?.title === 'string' ? session.header.title : ''
          return [{ id, title, cwd }]
        })
      } catch {
        return []
      }
    },
    listWorkspaces() {
      const registry = ctx.get('workspaceRegistry')
      if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
        return listWorkspacesFromRegistry(registry)
      }
      const workingDirectory = ctx.get('workingDirectory')
      const fallback = typeof workingDirectory?.defaultDirectory === 'string'
        ? workingDirectory.defaultDirectory
        : null
      if (fallback === null) return []
      return [{ id: 'default', title: basename(fallback), path: fallback, sessionIds: [], updatedAt: null }]
    },
  }

  const loadBoard = createBoardLoader(deps, options)
  const loadProject = createProjectLoader(deps, options)
  const loadDigestBoard = (days, baseline) => collectBoard({
    ...options,
    days,
    ...(typeof baseline === 'string' ? { seenAtOverride: baseline } : {}),
  }, deps)

  ctx.inject(['webServer'], scoped => {
    scoped.effect(() => {
      const remove = scoped.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        // 默认就是 required；显式写出来，免得以后默认值变了悄悄变成匿名路由。
        auth: 'required',
        handler: createRouteHandler(scoped, loadBoard, loadProject, options, loadDigestBoard, telemetry),
      })
      return () => {
        try {
          remove()
        } catch {
          // 载体拆除时路由可能已经跟着一起消失。
        }
      }
    }, 'git-activity: board route')
  })

  // ③ 记录「哪一轮改了哪些文件」，供未提交改动标注来源会话。
  ctx.effect(() => mountAttributionCapture(ctx, attributionState, log), 'git-activity: change attribution')
  ctx.effect(() => mountTurnAttribution(ctx, attributionState, options, log), 'git-activity: turn attribution')

  // ③ 回填历史：日志里每一轮的工具调用都在，扫一遍就能覆盖插件安装前的改动。
  //    放在会话存储就绪之后跑，不阻塞插件启动。
  if (options.backfillSessions > 0) {
    ctx.inject(['sessions'], () => {
      void (async () => {
        try {
          await backfillAttribution(ctx, attributionState, options, log)
          writeAttributionState(attributionState)
        } catch (error) {
          log.warn(`git-activity: 归属回填失败 ${error instanceof Error ? error.message : String(error)}`)
        }
      })()
    })
  }

  // ⑥ 晨报：只有用户在配置里显式开启才创建。
  if (options.morningBrief !== null) {
    mountMorningBrief(ctx, options.morningBrief, log, telemetry)
  }

  ctx.inject(['tools'], scoped => {
    try {
      registerAgentTool(scoped, loadBoard, options, telemetry)
      registerDigestTool(scoped, loadBoard, options, telemetry)
    } catch {
      // 工具是可选增益，注册失败不影响看板。
    }
  })
}

// 供 Node 内置测试与诊断脚本直接验证纯逻辑；这些导出不改变插件入口。
export {
  ATTENTION_SNOOZE_MS,
  applyAttentionAction,
  buildAttention,
  buildDigest,
  collectAgentWork,
  collectBoard,
  commitTypeOf,
  computeStale,
  createRouteHandler,
  discoverRepoRoots,
  groupCommitsByType,
  listWorkspacesFromRegistry,
  normalizeOptions,
  parseCommits,
  parseStatus,
  parseUnifiedDiff,
  parseWorktreeList,
  readAttentionState,
  readAttributionState,
  readRepo,
  readWorktrees,
  recordAttribution,
  stripInternalProjectData,
  writeAttentionState,
  writeAttributionState,
}
