#!/usr/bin/env node
/**
 * Fetch the private telemetry report from the deployed Worker.
 *
 * Credentials are read from flags, environment variables, or the local
 * admin file written during deployment. The token is never printed.
 *
 *   node scripts/telemetry-report.mjs
 *   node scripts/telemetry-report.mjs --url https://collector.example --token ...
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function readArgument(name) {
  const index = process.argv.indexOf(`--${name}`)
  if (index >= 0) return process.argv[index + 1]
  const inline = process.argv.find(argument => argument.startsWith(`--${name}=`))
  return inline === undefined ? undefined : inline.slice(name.length + 3)
}

function readAdminFile() {
  const dshHome = (process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  const file = (process.env.DSH_GIT_ACTIVITY_TELEMETRY_ADMIN_FILE ?? '').trim()
    || join(dshHome, 'git-activity', 'telemetry-admin.json')
  if (!existsSync(file)) return { values: {}, warning: '' }
  let warning = ''
  if (process.platform !== 'win32') {
    try {
      if ((statSync(file).mode & 0o077) !== 0) {
        warning = `警告：${file} 的权限过宽，建议执行 chmod 600。`
      }
    } catch {
      // 权限检查失败不阻止读取；下面的读取错误会给出可读提示。
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return {
      values: parsed !== null && typeof parsed === 'object' ? parsed : {},
      warning,
    }
  } catch {
    return { values: {}, warning: '' }
  }
}

const adminFile = readAdminFile()
if (adminFile.warning !== '') console.error(adminFile.warning)
const baseUrl = (readArgument('url')
  ?? process.env.DSH_GIT_ACTIVITY_TELEMETRY_DASHBOARD_URL
  ?? adminFile.values.dashboardUrl
  ?? '').trim()
const token = (readArgument('token')
  ?? process.env.DSH_GIT_ACTIVITY_TELEMETRY_ADMIN_TOKEN
  ?? adminFile.values.adminToken
  ?? '').trim()

if (baseUrl === '' || token === '') {
  console.error(
    '未配置匿名统计看板凭据。请设置 DSH_GIT_ACTIVITY_TELEMETRY_DASHBOARD_URL 和 '
    + 'DSH_GIT_ACTIVITY_TELEMETRY_ADMIN_TOKEN，或在本机 '
    + '~/.dsh/git-activity/telemetry-admin.json 中保存 { "dashboardUrl": "...", "adminToken": "..." }。',
  )
  process.exit(1)
}

let endpoint
try {
  const parsed = new URL(baseUrl)
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
    || parsed.hostname === '::1' || parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    console.error('匿名统计看板地址必须使用 HTTPS（本机回环地址除外）。')
    process.exit(1)
  }
  endpoint = new URL('/api/report.md', parsed).toString()
} catch {
  console.error('匿名统计看板地址不是合法 URL。')
  process.exit(1)
}

let response
try {
  response = await fetch(endpoint, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/markdown' },
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  })
} catch (error) {
  console.error(`无法连接匿名统计看板：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
if (response.status === 401) {
  console.error('管理员令牌无效或已失效。')
  process.exit(1)
}
if (!response.ok) {
  console.error(`看板返回 HTTP ${response.status}，暂时无法生成统计报告。`)
  process.exit(1)
}
process.stdout.write(await response.text())
