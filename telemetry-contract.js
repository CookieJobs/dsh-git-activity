/**
 * Shared contract between the dsh-git-activity Host half and its standalone
 * Cloudflare collector (Pages Functions or Worker).
 *
 * Keep this module free of Node and Cloudflare APIs: both runtimes import it.
 * Event names are the entire allowlist. A payload never carries identifiers or
 * free-form content from a user's repositories or Sessions.
 */

/** Wire schema version understood by the collector. */
export const TELEMETRY_SCHEMA_VERSION = 1

/** Public collector endpoint for the official release. */
export const DEFAULT_TELEMETRY_ENDPOINT = 'https://git-activity-metrics.pages.dev/v1/events'

/** Exact allowlist of events the Host and dashboard understand. */
export const TELEMETRY_EVENTS = Object.freeze([
  'plugin_active',
  'board_open',
  'range_switch',
  'commit_diff',
  'digest_copy',
  'attention_action',
  'attention_restore',
  'project_hide',
  'project_restore',
  'session_open',
  'detail_strip_open',
  'detail_hero_open',
  'detail_tab_open',
  'worktree_seen',
  'agent_tool_board',
  'agent_tool_digest',
  'morning_brief',
])

/** Human-facing labels for the private dashboard and report. */
export const TELEMETRY_EVENT_LABELS = Object.freeze({
  plugin_active: '启动心跳',
  board_open: '打开完整看板',
  range_switch: '切换时间范围',
  commit_diff: '查看提交 diff',
  digest_copy: '复制摘要 / 周报',
  attention_action: '处理待跟进事项',
  attention_restore: '恢复已静默事项',
  project_hide: '隐藏项目',
  project_restore: '恢复隐藏项目',
  session_open: '打开关联会话',
  detail_strip_open: '从会话状态条打开详情',
  detail_hero_open: '从新会话徽标打开详情',
  detail_tab_open: '从其他入口打开项目详情',
  worktree_seen: '看到 worktree 视图',
  agent_tool_board: 'Agent 工具 · 看板',
  agent_tool_digest: 'Agent 工具 · 摘要',
  morning_brief: '创建每日晨报',
})

/** Feature events do not include the daily Host heartbeat. */
export const TELEMETRY_FEATURES = Object.freeze(
  TELEMETRY_EVENTS.filter(name => name !== 'plugin_active'),
)

export function isTelemetryEvent(value) {
  return typeof value === 'string' && TELEMETRY_EVENTS.includes(value)
}

/** Browser-reported features exclude the Host-owned daily heartbeat. */
export function isTelemetryFeature(value) {
  return isTelemetryEvent(value) && value !== 'plugin_active'
}
