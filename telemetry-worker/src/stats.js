/**
 * Pure statistics and Markdown report rendering for the telemetry collector.
 * Kept free of Cloudflare APIs so tests can run on plain Node.
 */

import {
  TELEMETRY_EVENT_LABELS,
  TELEMETRY_FEATURES,
  isTelemetryEvent,
} from '../../telemetry-contract.js'

const DAY_MS = 86_400_000
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const MIN_REPORT_SAMPLE = 5

function dayMs(day) {
  return Date.parse(`${day}T00:00:00Z`)
}

function validDay(value) {
  return typeof value === 'string' && DAY_RE.test(value) && Number.isFinite(dayMs(value))
}

export function addDays(day, delta) {
  return new Date(dayMs(day) + delta * DAY_MS).toISOString().slice(0, 10)
}

function ratio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null
  return Math.round((numerator / denominator) * 1000) / 10
}

function asRows(value) {
  return Array.isArray(value) ? value.filter(row => row !== null && typeof row === 'object') : []
}

function number(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function normalizeVersions(rows) {
  return asRows(rows)
    .map(row => ({
      version: typeof row.version === 'string' && row.version !== '' ? row.version : 'unknown',
      installs: number(row.installs),
    }))
    .filter(row => row.installs > 0)
    .sort((left, right) => right.installs - left.installs
      || right.version.localeCompare(left.version, undefined, { numeric: true }))
}

function normalizePlatforms(rows) {
  return asRows(rows)
    .map(row => ({
      platform: typeof row.platform === 'string' && row.platform !== '' ? row.platform : 'unknown',
      installs: number(row.installs),
    }))
    .filter(row => row.installs > 0)
    .sort((left, right) => right.installs - left.installs || left.platform.localeCompare(right.platform))
}

/**
 * Assemble the public stats shape from SQL aggregates or from buildStats().
 * Keeping one assembler makes the raw-row test path and the production SQL
 * path obey the same feature labels, sorting and retention definitions.
 */
export function assembleStats({
  today,
  generatedAt = new Date().toISOString(),
  totalInstalls = 0,
  active7d = 0,
  active30d = 0,
  engaged30d = 0,
  newInstalls7d = 0,
  retention = [],
  activeByDay = [],
  newByDay = [],
  features = [],
  versions = [],
  dshVersions = [],
  platforms = [],
}) {
  if (!validDay(today)) throw new Error('today must be YYYY-MM-DD')
  const activeMap = new Map(asRows(activeByDay).map(row => [row.day, number(row.active)]))
  const newMap = new Map(asRows(newByDay).map(row => [row.day, number(row.newInstalls)]))
  const series = []
  for (let offset = 29; offset >= 0; offset -= 1) {
    const day = addDays(today, -offset)
    series.push({
      day,
      active: activeMap.get(day) ?? 0,
      newInstalls: newMap.get(day) ?? 0,
    })
  }

  const featureMap = new Map(asRows(features).map(row => [row.feature, row]))
  const featureUsage = TELEMETRY_FEATURES.map(name => {
    const row = featureMap.get(name)
    const installs = number(row?.installs)
    return {
      name,
      label: TELEMETRY_EVENT_LABELS[name] ?? name,
      installs,
      events: number(row?.events),
      share: ratio(installs, number(active30d)),
    }
  }).sort((left, right) => right.installs - left.installs
    || right.events - left.events
    || left.label.localeCompare(right.label))

  const retentionRows = [1, 7, 30].map(days => {
    const row = asRows(retention).find(item => number(item.days) === days) ?? {}
    const eligible = number(row.eligible)
    const retained = number(row.retained)
    return { days, eligible, retained, rate: ratio(retained, eligible) }
  })

  return {
    generatedAt,
    today,
    windowDays: 30,
    totalInstalls: number(totalInstalls),
    allInstalls: number(totalInstalls),
    active7d: number(active7d),
    active30d: number(active30d),
    engaged30d: number(engaged30d),
    newInstalls7d: number(newInstalls7d),
    retention: retentionRows,
    activeByDay: series,
    features: featureUsage,
    versions: normalizeVersions(versions),
    dshVersions: normalizeVersions(dshVersions),
    platforms: normalizePlatforms(platforms),
  }
}

/**
 * Build the same statistics shape from raw rows. Used by tests and by the
 * initial local diagnostics; the Worker uses SQL aggregates directly.
 *
 * Retention is install-level: Dn asks whether an install first seen at least
 * n days ago was active again within days 1..n after its first day.
 */
export function buildStats({
  installs = [],
  activity = [],
  features = [],
  today,
  generatedAt = new Date().toISOString(),
}) {
  if (!validDay(today)) throw new Error('today must be YYYY-MM-DD')
  const installRows = asRows(installs).filter(row => validDay(row.first_seen_day))
  const activityRows = asRows(activity).filter(row =>
    validDay(row.day) && row.day <= today && typeof row.install_id === 'string')
  const featureRows = asRows(features).filter(row =>
    validDay(row.day) && row.day <= today && typeof row.install_id === 'string')

  const installById = new Map(installRows.map(row => [row.install_id, row]))
  const activityByInstall = new Map()
  const activeByDayMap = new Map()
  for (const row of activityRows) {
    if (!activityByInstall.has(row.install_id)) activityByInstall.set(row.install_id, new Set())
    activityByInstall.get(row.install_id).add(row.day)
    if (!activeByDayMap.has(row.day)) activeByDayMap.set(row.day, new Set())
    activeByDayMap.get(row.day).add(row.install_id)
  }

  const last7Start = addDays(today, -6)
  const last30Start = addDays(today, -29)
  const active7Ids = new Set(activityRows.filter(row => row.day >= last7Start).map(row => row.install_id))
  const active30Ids = new Set(activityRows.filter(row => row.day >= last30Start).map(row => row.install_id))
  const newInstalls7d = installRows.filter(row =>
    row.first_seen_day >= last7Start && row.first_seen_day <= today).length

  const engaged30Ids = new Set()
  const featureAggregates = new Map()
  for (const row of featureRows) {
    if (row.day < last30Start) continue
    if (!isTelemetryEvent(row.feature) || row.feature === 'plugin_active') continue
    const aggregate = featureAggregates.get(row.feature)
      ?? { feature: row.feature, installIds: new Set(), events: 0 }
    aggregate.installIds.add(row.install_id)
    aggregate.events += number(row.count ?? 1)
    featureAggregates.set(row.feature, aggregate)
    engaged30Ids.add(row.install_id)
  }

  const activeByDay = []
  const newByDay = []
  for (let offset = 29; offset >= 0; offset -= 1) {
    const day = addDays(today, -offset)
    activeByDay.push({ day, active: activeByDayMap.get(day)?.size ?? 0 })
    newByDay.push({ day, newInstalls: installRows.filter(row => row.first_seen_day === day).length })
  }

  const retention = [1, 7, 30].map(days => {
    const cutoff = addDays(today, -days)
    const eligible = installRows.filter(row => row.first_seen_day <= cutoff)
    let retained = 0
    for (const install of eligible) {
      const activeDays = activityByInstall.get(install.install_id)
      if (activeDays === undefined) continue
      const first = install.first_seen_day
      const windowEnd = addDays(first, days)
      for (const activeDay of activeDays) {
        if (activeDay > first && activeDay <= windowEnd) {
          retained += 1
          break
        }
      }
    }
    return { days, eligible: eligible.length, retained }
  })

  const versions = new Map()
  const dshVersions = new Map()
  const platforms = new Map()
  for (const installId of active30Ids) {
    const row = installById.get(installId)
    const version = typeof row?.last_plugin_version === 'string' && row.last_plugin_version !== ''
      ? row.last_plugin_version
      : 'unknown'
    versions.set(version, (versions.get(version) ?? 0) + 1)
    const dshVersion = typeof row?.last_dsh_version === 'string' && row.last_dsh_version !== ''
      ? row.last_dsh_version
      : 'unknown'
    dshVersions.set(dshVersion, (dshVersions.get(dshVersion) ?? 0) + 1)
    const platform = typeof row?.platform === 'string' && row.platform !== ''
      ? row.platform
      : 'unknown'
    platforms.set(platform, (platforms.get(platform) ?? 0) + 1)
  }

  return assembleStats({
    today,
    generatedAt,
    totalInstalls: installRows.length,
    active7d: active7Ids.size,
    active30d: active30Ids.size,
    engaged30d: engaged30Ids.size,
    newInstalls7d,
    retention,
    activeByDay,
    newByDay,
    features: [...featureAggregates.values()].map(item => ({
      feature: item.feature,
      installs: item.installIds.size,
      events: item.events,
    })),
    versions: [...versions.entries()].map(([version, installs]) => ({ version, installs })),
    dshVersions: [...dshVersions.entries()].map(([version, installs]) => ({ version, installs })),
    platforms: [...platforms.entries()].map(([platform, installs]) => ({ platform, installs })),
  })
}

function percentText(numerator, denominator) {
  const percent = ratio(numerator, denominator)
  return percent === null ? '—' : `${percent}%`
}

function versionSection(title, rows, key) {
  if (!Array.isArray(rows) || rows.length === 0) return []
  const lines = [`### ${title}`, '']
  for (const item of rows.slice(0, 10)) {
    lines.push(`- ${item[key]}：${item.installs} 个安装`)
  }
  lines.push('')
  return lines
}

/** Render a compact Markdown summary suitable for a scheduled message. */
export function renderReport(stats) {
  const lines = []
  lines.push('# dsh-git-activity 匿名使用统计')
  lines.push('')
  lines.push(`统计日期（UTC）：${stats.today}`)
  lines.push('')
  if (stats.totalInstalls === 0) {
    lines.push('还没有收到开启匿名统计的安装上报。')
    lines.push('')
    lines.push('说明：插件默认不发送数据；只有用户在看板中明确选择“开启匿名统计”后才会由插件发送。')
    return lines.join('\n')
  }

  lines.push('## 概览')
  lines.push('')
  lines.push(`- 累计开启匿名统计的安装：${stats.totalInstalls}`)
  lines.push(`- 近 7 天活跃安装：${stats.active7d}`)
  lines.push(`- 近 30 天活跃安装：${stats.active30d}`)
  lines.push(`- 近 30 天使用过功能的安装：${stats.engaged30d}`)
  lines.push(`- 近 7 天新安装：${stats.newInstalls7d}`)
  lines.push('')
  lines.push('## 留存（按安装回访）')
  lines.push('')
  for (const item of stats.retention) {
    const label = item.days === 1 ? '次日回访' : `${item.days} 日内回访`
    if (item.eligible === 0) {
      lines.push(`- ${label}：还没有满 ${item.days} 天的安装，暂无法计算`)
    } else if (item.eligible < MIN_REPORT_SAMPLE) {
      lines.push(`- ${label}：${percentText(item.retained, item.eligible)}（${item.retained}/${item.eligible}，样本仅 ${item.eligible} 个，仅供参考）`)
    } else {
      lines.push(`- ${label}：${percentText(item.retained, item.eligible)}（${item.retained}/${item.eligible} 个安装）`)
    }
  }
  lines.push('')
  lines.push('## 功能使用（近 30 天）')
  lines.push('')
  const usedFeatures = stats.features.filter(item => item.installs > 0)
  if (usedFeatures.length === 0) {
    lines.push('暂无功能使用记录。')
  } else {
    for (const feature of usedFeatures) {
      lines.push(`- ${feature.label}：${feature.installs} 个安装（活跃安装的 ${percentText(feature.installs, stats.active30d)}）`)
    }
  }
  lines.push('')
  lines.push('## 版本与平台（近 30 天活跃安装）')
  lines.push('')
  lines.push(...versionSection('插件版本', stats.versions, 'version'))
  lines.push(...versionSection('DSH 版本', stats.dshVersions, 'version'))
  lines.push(...versionSection('平台', stats.platforms, 'platform'))
  if (lines.at(-1) === '') lines.pop()
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('> 口径：只包含曾由插件在用户明确同意后上报的安装；公共接收端无法验证同意，恶意伪造请求可能污染统计。安装由随机 ID 估算，不等于真实人数；重装或关闭后再次开启会产生新安装记录；关闭统计不会删除历史匿名记录。样本量小的时候比例不稳定，请谨慎解读。')
  return lines.join('\n')
}
