/**
 * Self-contained private dashboard for the dsh-git-activity telemetry Worker.
 * Only the login shell is public; all data comes from the Bearer-protected
 * `/api/stats` endpoint and is rendered with textContent.
 */
export function dashboardHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>dsh-git-activity · 匿名使用统计</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate icon" href="/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#0f172a">
<style>
  :root {
    color-scheme: light dark;
    --bg: #f4f6fa;
    --surface: #ffffff;
    --surface-2: #f7f9fc;
    --border: #e3e8f0;
    --text: #111827;
    --muted: #526176;
    --accent: #2563eb;
    --accent-2: #60a5fa;
    --accent-soft: #eaf1ff;
    --success: #0f8a5f;
    --error: #b42318;
    --shadow: 0 12px 32px rgba(15, 23, 42, 0.07);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0b1020;
      --surface: #121a2e;
      --surface-2: #18233a;
      --border: #26324c;
      --text: #e7eef9;
      --muted: #a9b8cc;
      --accent: #7aa2ff;
      --accent-2: #a7c2ff;
      --accent-soft: #1a2c50;
      --success: #4ade80;
      --error: #ff9b91;
      --shadow: none;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    line-height: 1.55;
  }
  .shell { max-width: 1120px; margin: 0 auto; padding: 34px 20px 60px; }
  .top { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; margin-bottom: 20px; }
  .top-actions { display: flex; align-items: center; gap: 8px; flex: none; }
  .eyebrow { margin: 0 0 6px; font-size: 11px; letter-spacing: 0.12em; color: var(--muted); font-weight: 700; }
  h1 { margin: 0; font-size: clamp(24px, 4vw, 34px); line-height: 1.2; letter-spacing: -0.02em; }
  h2 { margin: 0; font-size: 16px; line-height: 1.35; }
  .lede { margin: 8px 0 0; max-width: 68ch; color: var(--muted); font-size: 14px; }
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 18px;
    padding: 20px;
    box-shadow: var(--shadow);
  }
  .auth { max-width: 620px; }
  .auth h2 { margin-bottom: 8px; }
  .auth p { margin: 0 0 14px; color: var(--muted); font-size: 13px; }
  .auth .status { min-height: 18px; margin: 8px 0 0; font-size: 12px; }
  .auth-row { display: flex; gap: 8px; flex-wrap: wrap; }
  .status { min-height: 18px; margin: 8px 0 0; color: var(--muted); font-size: 12px; }
  .token-fallback { margin-top: 14px; color: var(--muted); font-size: 12px; }
  .token-fallback summary { cursor: pointer; min-height: 28px; font-weight: 600; }
  .token-fallback .auth-row { margin-top: 8px; }
  .settings { margin-bottom: 16px; }
  .settings .sub { margin-bottom: 10px; }
  input {
    flex: 1 1 260px;
    min-width: 0;
    height: 38px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  input:focus { outline: 2px solid color-mix(in srgb, var(--accent) 45%, transparent); outline-offset: 1px; }
  button {
    height: 38px;
    padding: 0 14px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  button:hover { background: var(--surface-2); }
  button.primary { background: var(--accent); border-color: transparent; color: #fff; }
  button.primary:hover { filter: brightness(1.06); background: var(--accent); }
  button.ghost { background: transparent; }
  button.small { height: 30px; padding: 0 10px; font-size: 12px; }
  .error { min-height: 20px; margin: 10px 0 0 !important; color: var(--error) !important; }
  .notice {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 16px;
    padding: 11px 14px;
    border: 1px solid color-mix(in srgb, var(--accent) 28%, var(--border));
    border-radius: 12px;
    background: var(--accent-soft);
    color: var(--muted);
    font-size: 12px;
  }
  .metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(155px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .metric {
    min-width: 0;
    padding: 16px 18px;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: var(--surface);
    box-shadow: var(--shadow);
  }
  .metric-value { font-size: 30px; font-weight: 650; line-height: 1.15; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
  .metric-label { margin-top: 4px; font-size: 13px; font-weight: 600; }
  .metric-sub { margin-top: 2px; font-size: 11px; color: var(--muted); }
  .grid { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(260px, 0.85fr); gap: 16px; margin-top: 16px; }
  .grid > * { min-width: 0; }
  .panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
  .sub { margin: 4px 0 0; color: var(--muted); font-size: 12px; }
  .badge { flex: none; padding: 3px 8px; border-radius: 999px; background: var(--surface-2); color: var(--muted); font-size: 11px; white-space: nowrap; }
  .chart-wrap { position: relative; }
  .chart { display: flex; align-items: flex-end; gap: 3px; height: 185px; padding-top: 8px; }
  .bar { flex: 1 1 0; height: 100%; min-width: 2px; display: flex; align-items: flex-end; border-radius: 4px 4px 2px 2px; }
  .bar span { display: block; width: 100%; min-height: 2px; border-radius: 4px 4px 2px 2px; background: linear-gradient(180deg, var(--accent-2), var(--accent)); transition: filter 140ms ease; }
  .bar.zero span { background: var(--border); }
  .bar:hover span, .bar.active span { filter: brightness(1.12); }
  .bar:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
  .chart-tooltip {
    position: absolute;
    z-index: 5;
    min-width: 132px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--text);
    color: var(--surface);
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.24);
    font-size: 12px;
    line-height: 1.45;
    pointer-events: none;
    white-space: nowrap;
  }
  .chart-tooltip[hidden] { display: none; }
  .chart-tooltip .tip-date { margin-bottom: 4px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .chart-tooltip .tip-row { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; opacity: 0.86; }
  .chart-tooltip .tip-row strong { font-weight: 700; font-variant-numeric: tabular-nums; opacity: 1; }
  .axis { display: flex; justify-content: space-between; margin-top: 8px; color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
  .chart-summary { margin-top: 8px; color: var(--muted); font-size: 12px; }
  .chart-details { margin-top: 10px; border-top: 1px solid var(--border); padding-top: 10px; }
  .chart-details summary { cursor: pointer; color: var(--muted); font-size: 12px; font-weight: 600; }
  .chart-details .table-wrap { max-height: 260px; overflow: auto; margin-top: 8px; }
  .retention-item { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 12px 0; border-top: 1px solid var(--border); }
  .retention-item:first-child { border-top: 0; padding-top: 2px; }
  .retention-label { font-size: 13px; font-weight: 600; }
  .retention-sub { margin-top: 2px; color: var(--muted); font-size: 11px; }
  .retention-rate { flex: none; font-size: 22px; font-weight: 650; font-variant-numeric: tabular-nums; color: var(--accent); }
  .retention-rate.low-sample { color: var(--muted); }
  .version-group + .version-group { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border); }
  .version-heading { margin: 0 0 6px; color: var(--muted); font-size: 11px; font-weight: 600; letter-spacing: 0.02em; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { padding: 0 8px 8px; text-align: left; color: var(--muted); font-size: 11px; font-weight: 600; white-space: nowrap; }
  td { padding: 9px 8px; border-top: 1px solid var(--border); white-space: nowrap; }
  th:first-child, td:first-child { padding-left: 0; }
  th:last-child, td:last-child { padding-right: 0; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  tr.zero td { color: var(--muted); }
  .versions { display: flex; flex-direction: column; }
  .version-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 10px 0; border-top: 1px solid var(--border); font-size: 13px; }
  .version-row:first-child { border-top: 0; padding-top: 2px; }
  .version-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
  .version-count { flex: none; color: var(--muted); font-variant-numeric: tabular-nums; }
  .updated { margin: 16px 2px 0; color: var(--muted); font-size: 11px; }
  .empty { text-align: center; padding: 48px 20px; }
  .empty h2 { margin-bottom: 8px; }
  .empty p { max-width: 52ch; margin: 0 auto; color: var(--muted); font-size: 13px; }
  @media (max-width: 760px) {
    .shell { padding: 22px 14px 42px; }
    .grid { grid-template-columns: 1fr; }
    .top { flex-direction: column; }
    .metric-value { font-size: 25px; }
    button { min-height: 44px; }
    input { height: 44px; }
  }
</style>
</head>
<body>
<main class="shell">
  <header class="top">
    <div>
      <p class="eyebrow">DSH PLUGIN TELEMETRY</p>
      <h1 id="pageTitle" tabindex="-1">dsh-git-activity 使用统计</h1>
      <p class="lede">按匿名安装估算的活跃、留存和功能使用。数据由插件自动上报最小化匿名事件；公共接收端无法验证来源，也可能混入伪造请求，不能当作真实用户数。</p>
    </div>
    <div class="top-actions">
      <button id="refresh" class="ghost" type="button" hidden>刷新</button>
      <button id="accountButton" class="ghost" type="button" hidden>更换邮箱</button>
      <button id="logout" class="ghost" type="button" hidden>退出</button>
    </div>
  </header>

  <section id="auth" class="panel auth">
    <h2>管理员登录</h2>
    <p id="authIntro">使用当前绑定的管理员邮箱接收一次性登录验证码。</p>
    <p id="emailHint" class="hint"></p>
    <div id="emailLogin">
      <div class="auth-row">
        <button id="requestLogin" class="primary" type="button">发送登录验证码</button>
      </div>
      <div id="codeRow" class="auth-row" hidden>
        <input id="loginCode" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 位验证码" aria-label="登录验证码">
        <button id="verifyLogin" class="primary" type="button">登录</button>
      </div>
      <p id="emailStatus" class="status" role="status"></p>
    </div>
    <details id="tokenFallback" class="token-fallback">
      <summary>使用管理员令牌登录</summary>
      <div class="auth-row">
        <input id="token" type="password" autocomplete="current-password" placeholder="ADMIN_TOKEN" aria-label="管理员令牌">
        <button id="login" class="primary" type="button">查看数据</button>
      </div>
    </details>
    <p id="authError" class="error" role="alert"></p>
  </section>

  <section id="app" hidden>
    <div class="notice">
      <span>隐私边界：只含随机安装 ID、插件/DSH 版本、平台类型、每日心跳与功能计数；不含仓库名、路径、提交、分支、会话标题或文件内容。</span>
      <button id="copyReport" class="ghost small" type="button">复制 Markdown 周报</button>
    </div>
    <section id="accountPanel" class="panel settings" hidden>
      <h2>更换管理员邮箱</h2>
      <p class="sub">当前绑定：<span id="currentEmailHint"></span>。验证码会发送到新邮箱，验证通过后所有现有登录会失效。</p>
      <div class="auth-row">
        <input id="newEmail" type="email" placeholder="新邮箱地址" autocomplete="email" aria-label="新邮箱地址">
        <button id="requestChangeEmail" type="button">发送验证码到新邮箱</button>
      </div>
      <p id="changeEmailStatus" class="status" role="status"></p>
      <div id="changeCodeRow" class="auth-row" hidden>
        <input id="changeEmailCode" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 位验证码" aria-label="新邮箱验证码">
        <button id="verifyChangeEmail" class="primary" type="button">确认更换</button>
      </div>
    </section>
    <section id="empty" class="panel empty" hidden>
      <h2>还没有收到数据</h2>
      <p>还没有收到匿名事件。新版插件会自动上报最小化匿名心跳与功能事件，无需用户操作；刚发布可能需要等待升级。若数日后仍为 0，请确认插件端配置没有关闭统计且上报地址指向当前服务，并点击右上角刷新。</p>
    </section>
    <div id="data">
      <div class="metrics" id="metrics"></div>
      <div class="grid">
        <section class="panel">
          <div class="panel-head">
            <div><h2>近 30 天活跃安装</h2><p class="sub">每天至少收到一次心跳或功能事件的匿名安装数（按 UTC 日统计；悬停或点按柱子看数值）</p></div>
            <span id="range" class="badge"></span>
          </div>
          <div class="chart-wrap">
            <div id="chart" class="chart" role="group" aria-label="近 30 天每日活跃安装柱状图"></div>
            <div id="chartTooltip" class="chart-tooltip" role="status" hidden></div>
          </div>
          <div id="chartSummary" class="chart-summary"></div>
          <div class="axis"><span id="axisStart"></span><span id="axisEnd"></span></div>
          <details class="chart-details">
            <summary>每日明细（UTC）</summary>
            <div class="table-wrap">
              <table>
                <thead><tr><th>日期（UTC）</th><th class="num">活跃安装</th><th class="num">新安装</th></tr></thead>
                <tbody id="dailyRows"></tbody>
              </table>
            </div>
          </details>
        </section>
        <section class="panel">
          <div class="panel-head">
            <div><h2>留存</h2><p class="sub">安装首次出现后的回访比例</p></div>
          </div>
          <div id="retention"></div>
        </section>
      </div>
      <div class="grid">
        <section class="panel">
          <div class="panel-head">
            <div><h2>功能使用</h2><p class="sub">近 30 天用过该功能的安装数；占比的分母是近 30 天活跃安装</p></div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>功能</th><th class="num">安装数</th><th class="num">占比</th><th class="num">触发次数</th></tr></thead>
              <tbody id="features"></tbody>
            </table>
          </div>
        </section>
        <section class="panel">
          <div class="panel-head">
            <div><h2>版本与平台</h2><p class="sub">近 30 天活跃安装</p></div>
          </div>
          <div id="versions"></div>
        </section>
      </div>
      <p id="updated" class="updated"></p>
    </div>
  </section>
</main>
<script>
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var TOKEN_KEY = 'dsh-git-activity-telemetry-token';
  var token = '';
  try { token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (error) { token = ''; }
  var emailLoginEnabled = false;
  var tokenLoginEnabled = false;
  var adminEmailHint = '';
  var loginCodeSent = false;
  var changeEmailSent = false;
  var activeChartBar = null;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }
  function fmt(value) {
    return typeof value === 'number' && isFinite(value) ? value.toLocaleString('zh-CN') : '—';
  }
  function pct(numerator, denominator) {
    if (!denominator) return '—';
    return (Math.round((numerator / denominator) * 1000) / 10) + '%';
  }
  function authErrorMessage(payload) {
    var code = payload && payload.error;
    if (code === 'RATE_LIMITED') {
      return '发送太频繁，请' + (payload.retryAfter ? ' ' + payload.retryAfter + ' 秒后' : '稍后') + '重试。';
    }
    if (code === 'INVALID_EMAIL') return '邮箱格式不正确。';
    if (code === 'SAME_EMAIL') return '新邮箱必须与当前管理员邮箱不同。';
    if (code === 'EMAIL_LOGIN_UNAVAILABLE') return '邮件服务尚未配置。';
    if (code === 'EMAIL_SEND_FAILED') return '邮件发送失败，请稍后重试。';
    if (code === 'INVALID_CODE') return '验证码不正确或已过期，请重新获取。';
    return '操作失败，请稍后重试。';
  }
  function showAuth(message) {
    $('auth').hidden = false;
    $('app').hidden = true;
    $('logout').hidden = true;
    $('refresh').hidden = true;
    $('accountButton').hidden = true;
    $('accountPanel').hidden = true;
    if (message !== undefined) $('authError').textContent = message || '';
    if (emailLoginEnabled) $('requestLogin').focus();
    else {
      $('tokenFallback').open = tokenLoginEnabled;
      if (tokenLoginEnabled) $('token').focus();
    }
  }
  function showApp() {
    $('auth').hidden = true;
    $('app').hidden = false;
    $('logout').hidden = false;
    $('refresh').hidden = false;
    $('accountButton').hidden = !(emailLoginEnabled && token === '');
    $('pageTitle').focus();
  }
  function authHeaders(extra) {
    var headers = extra || {};
    if (token !== '') headers.authorization = 'Bearer ' + token;
    return headers;
  }
  async function api(path, accept) {
    var response = await fetch(path, {
      headers: authHeaders({ accept: accept || 'application/json' }),
      credentials: 'same-origin',
      cache: 'no-store'
    });
    if (response.status === 401) {
      var hadToken = token !== '';
      token = '';
      try { sessionStorage.removeItem(TOKEN_KEY); } catch (error) { /* ignore */ }
      showAuth(hadToken ? '登录状态已失效，请重新登录。' : '');
      var unauthorized = new Error('unauthorized');
      unauthorized.unauthorized = true;
      throw unauthorized;
    }
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response;
  }
  async function postAuth(path, body) {
    var response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    var payload = await response.json().catch(function () { return null; });
    if (response.status === 401) {
      token = '';
      try { sessionStorage.removeItem(TOKEN_KEY); } catch (error) { /* ignore */ }
      showAuth('登录状态已失效，请重新登录。');
      var unauthorized = new Error('unauthorized');
      unauthorized.unauthorized = true;
      throw unauthorized;
    }
    return { response: response, payload: payload };
  }

  async function loadAuthConfig() {
    try {
      var response = await fetch('/api/auth/config', {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' }
      });
      var payload = await response.json().catch(function () { return null; });
      var auth = payload && payload.ok === true ? payload.auth : null;
      emailLoginEnabled = Boolean(auth && auth.emailLoginEnabled === true);
      tokenLoginEnabled = Boolean(auth && auth.tokenLoginEnabled === true);
      adminEmailHint = auth && typeof auth.adminEmailHint === 'string' ? auth.adminEmailHint : '';
    } catch (error) {
      emailLoginEnabled = false;
      tokenLoginEnabled = true;
      adminEmailHint = '';
    }
    $('emailLogin').hidden = !emailLoginEnabled;
    $('tokenFallback').hidden = !tokenLoginEnabled;
    $('accountButton').hidden = !(emailLoginEnabled && token === '');
    $('emailHint').textContent = emailLoginEnabled && adminEmailHint
      ? '当前绑定的管理员邮箱：' + adminEmailHint + '。每次登录都会发送一封一次性验证码邮件。'
      : '';
    $('currentEmailHint').textContent = adminEmailHint || '尚未设置';
    if (emailLoginEnabled) {
      $('authIntro').textContent = '使用当前绑定的管理员邮箱接收一次性登录验证码，无需输入管理员令牌。';
      $('tokenFallback').open = false;
    } else if (tokenLoginEnabled) {
      $('authIntro').textContent = '邮箱登录尚未配置。请启用邮件服务，或使用管理员令牌登录。';
      $('tokenFallback').open = true;
    } else {
      $('authIntro').textContent = '管理员登录尚未配置。请配置管理员邮箱与邮件服务，或设置管理员令牌。';
    }
  }

  function renderMetrics(stats) {
    var root = clear($('metrics'));
    var items = [
      [stats.totalInstalls, '累计开启统计的安装', '首次出现到现在'],
      [stats.active7d, '近 7 天活跃', '至少收到一次事件'],
      [stats.active30d, '近 30 天活跃', '至少收到一次事件'],
      [stats.engaged30d, '近 30 天用过功能', '不含仅启动心跳'],
      [stats.newInstalls7d, '近 7 天新增', '首次出现']
    ];
    items.forEach(function (item) {
      var card = el('div', 'metric');
      card.appendChild(el('div', 'metric-value', fmt(item[0])));
      card.appendChild(el('div', 'metric-label', item[1]));
      card.appendChild(el('div', 'metric-sub', item[2]));
      root.appendChild(card);
    });
  }

  function hideChartTip() {
    var tip = $('chartTooltip');
    if (tip) tip.hidden = true;
    if (activeChartBar) activeChartBar.classList.remove('active');
    activeChartBar = null;
  }

  function showChartTip(bar, item) {
    var tip = $('chartTooltip');
    if (!tip) return;
    if (activeChartBar && activeChartBar !== bar) activeChartBar.classList.remove('active');
    activeChartBar = bar;
    bar.classList.add('active');
    clear(tip);
    tip.appendChild(el('div', 'tip-date', item.day + '（UTC）'));
    var rows = [['活跃安装', item.active], ['新安装', item.newInstalls]];
    rows.forEach(function (pair) {
      var row = el('div', 'tip-row');
      row.appendChild(el('span', '', pair[0]));
      row.appendChild(el('strong', '', fmt(pair[1])));
      tip.appendChild(row);
    });
    tip.hidden = false;
    var wrap = bar.parentNode;
    var fill = bar.firstElementChild;
    var fillHeight = fill ? fill.offsetHeight : 0;
    var barTop = bar.offsetTop + bar.offsetHeight - fillHeight;
    var top = barTop - tip.offsetHeight - 8;
    if (top < 4) top = 4;
    var left = bar.offsetLeft + bar.offsetWidth / 2 - tip.offsetWidth / 2;
    var maxLeft = Math.max(0, wrap.clientWidth - tip.offsetWidth);
    left = Math.max(0, Math.min(left, maxLeft));
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }

  function renderChart(stats) {
    var chart = clear($('chart'));
    var dailyRows = clear($('dailyRows'));
    hideChartTip();
    var days = Array.isArray(stats.activeByDay) ? stats.activeByDay : [];
    var max = 0;
    var peak = null;
    days.forEach(function (item) {
      if (item.active > max) max = item.active;
      if (peak === null || item.active > peak.active) peak = item;
      var row = el('tr', item.active === 0 ? 'zero' : '');
      row.appendChild(el('td', '', item.day));
      row.appendChild(el('td', 'num', fmt(item.active)));
      row.appendChild(el('td', 'num', fmt(item.newInstalls)));
      dailyRows.appendChild(row);
    });
    var scale = Math.max(1, max);
    days.forEach(function (item) {
      var bar = el('div', 'bar' + (item.active === 0 ? ' zero' : ''));
      var label = item.day + '（UTC）：' + item.active + ' 个活跃安装，' + item.newInstalls + ' 个新安装';
      bar.setAttribute('tabindex', '0');
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', label);
      bar.addEventListener('mouseenter', function () { showChartTip(bar, item); });
      bar.addEventListener('mouseleave', function () { if (activeChartBar === bar) hideChartTip(); });
      bar.addEventListener('focus', function () { showChartTip(bar, item); });
      bar.addEventListener('blur', function () { if (activeChartBar === bar) hideChartTip(); });
      bar.addEventListener('click', function () { showChartTip(bar, item); });
      var fill = el('span');
      fill.style.height = item.active === 0 ? '2px' : Math.max(3, Math.round((item.active / scale) * 100)) + '%';
      bar.appendChild(fill);
      chart.appendChild(bar);
    });
    if (days.length > 0) {
      var latest = days[days.length - 1];
      $('axisStart').textContent = days[0].day;
      $('axisEnd').textContent = latest.day;
      $('range').textContent = days[0].day + ' – ' + latest.day;
      var summary = '峰值 ' + max + ' 个活跃（' + (peak ? peak.day : '—') + '） · 最新 '
        + latest.active + '（' + latest.day + '） · 按 UTC 日统计';
      $('chartSummary').textContent = summary;
      $('chart').setAttribute('aria-label', '近 30 天每日活跃安装柱状图：' + summary);
    }
  }

  function renderRetention(stats) {
    var root = clear($('retention'));
    var minimumSample = 5;
    (stats.retention || []).forEach(function (item) {
      var row = el('div', 'retention-item');
      var left = el('div');
      left.appendChild(el('div', 'retention-label', item.days === 1 ? '次日回访' : item.days + ' 日内回访'));
      var sub = item.eligible === 0
        ? '还没有满 ' + item.days + ' 天的安装，暂无法计算'
        : item.eligible < minimumSample
          ? '仅 ' + item.eligible + ' 个样本，仅供参考（' + item.retained + '/' + item.eligible + '）'
          : item.retained + ' / ' + item.eligible + ' 个安装';
      left.appendChild(el('div', 'retention-sub', sub));
      row.appendChild(left);
      row.appendChild(el('div', 'retention-rate' + (item.eligible < minimumSample ? ' low-sample' : ''),
        item.eligible > 0 ? pct(item.retained, item.eligible) : '—'));
      root.appendChild(row);
    });
  }

  function renderFeatures(stats) {
    var body = clear($('features'));
    (stats.features || []).forEach(function (feature) {
      var row = el('tr', feature.installs === 0 ? 'zero' : '');
      row.appendChild(el('td', '', feature.label));
      row.appendChild(el('td', 'num', fmt(feature.installs)));
      row.appendChild(el('td', 'num', pct(feature.installs, stats.active30d)));
      row.appendChild(el('td', 'num', fmt(feature.events)));
      body.appendChild(row);
    });
  }

  function renderVersions(stats) {
    var root = clear($('versions'));
    var groups = [
      ['插件版本', stats.versions, 'version'],
      ['DSH 版本', stats.dshVersions, 'version'],
      ['平台', stats.platforms, 'platform']
    ];
    var rendered = 0;
    groups.forEach(function (group) {
      var rows = Array.isArray(group[1]) ? group[1] : [];
      if (rows.length === 0) return;
      var wrap = el('div', 'version-group');
      wrap.appendChild(el('div', 'version-heading', group[0]));
      rows.forEach(function (item) {
        var row = el('div', 'version-row');
        row.appendChild(el('span', 'version-name', item[group[2]]));
        row.appendChild(el('span', 'version-count', item.installs + ' 个安装 · ' + pct(item.installs, stats.active30d)));
        wrap.appendChild(row);
      });
      root.appendChild(wrap);
      rendered += 1;
    });
    if (rendered === 0) root.appendChild(el('div', 'retention-sub', '还没有版本或平台数据。'));
  }

  function renderAll(stats) {
    var empty = stats.totalInstalls === 0;
    $('empty').hidden = !empty;
    $('data').hidden = empty;
    $('updated').textContent = '生成于 ' + new Date(stats.generatedAt).toLocaleString('zh-CN') + '（浏览器本地时间）';
    if (empty) return;
    renderMetrics(stats);
    renderChart(stats);
    renderRetention(stats);
    renderFeatures(stats);
    renderVersions(stats);
  }

  async function load() {
    try {
      var response = await api('/api/stats');
      var payload = await response.json();
      if (payload.ok !== true) throw new Error('响应格式错误');
      showApp();
      renderAll(payload.stats);
    } catch (error) {
      if (error.unauthorized !== true) showAuth('无法连接统计服务或服务暂时出错，请稍后重试。');
    }
  }

  $('login').addEventListener('click', async function () {
    var value = $('token').value.trim();
    if (!value) { $('authError').textContent = '请输入管理员令牌。'; return; }
    token = value;
    try { sessionStorage.setItem(TOKEN_KEY, token); } catch (error) { /* ignore */ }
    $('authError').textContent = '';
    var button = $('login');
    button.disabled = true;
    button.textContent = '登录中…';
    try { await load(); } finally { button.disabled = false; button.textContent = '查看数据'; }
  });
  $('requestLogin').addEventListener('click', async function () {
    var button = $('requestLogin');
    button.disabled = true;
    button.textContent = '发送中…';
    $('emailStatus').textContent = '';
    $('authError').textContent = '';
    try {
      var response = await fetch('/api/auth/request-login', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: '{}'
      });
      var payload = await response.json().catch(function () { return null; });
      if (response.ok === true && payload && payload.ok === true) {
        loginCodeSent = true;
        $('emailStatus').textContent = '验证码已发送，请查收当前管理员邮箱。';
        $('codeRow').hidden = false;
        $('loginCode').focus();
        button.textContent = '重新发送验证码';
      } else if (payload && payload.error === 'EMAIL_SEND_FAILED') {
        $('emailStatus').textContent = '邮件发送失败，请稍后重试或使用管理员令牌。';
      } else if (payload && payload.error === 'EMAIL_LOGIN_UNAVAILABLE') {
        $('emailStatus').textContent = '邮件服务尚未配置，请使用管理员令牌。';
      } else if (payload && payload.error === 'RATE_LIMITED') {
        $('emailStatus').textContent = '发送太频繁，请稍后重试。';
      } else {
        $('emailStatus').textContent = '暂时无法发送验证码，请稍后重试。';
      }
    } catch (error) {
      $('emailStatus').textContent = '无法连接服务，请稍后重试。';
    } finally {
      button.disabled = false;
      if (button.textContent === '发送中…') button.textContent = loginCodeSent ? '重新发送验证码' : '发送登录验证码';
    }
  });
  $('verifyLogin').addEventListener('click', async function () {
    var code = $('loginCode').value.trim();
    if (!/^[0-9]{6}$/.test(code)) { $('emailStatus').textContent = '请输入邮件中的 6 位验证码。'; return; }
    var button = $('verifyLogin');
    button.disabled = true;
    button.textContent = '验证中…';
    try {
      var response = await fetch('/api/auth/verify-login', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ code: code })
      });
      var payload = await response.json().catch(function () { return null; });
      if (response.ok === true && payload && payload.ok === true) {
        token = '';
        try { sessionStorage.removeItem(TOKEN_KEY); } catch (error) { /* ignore */ }
        $('loginCode').value = '';
        $('emailStatus').textContent = '登录成功。';
        await load();
      } else {
        $('emailStatus').textContent = authErrorMessage(payload);
      }
    } catch (error) {
      $('emailStatus').textContent = '无法连接服务，请稍后重试。';
    } finally {
      button.disabled = false;
      button.textContent = '登录';
    }
  });
  $('logout').addEventListener('click', async function () {
    token = '';
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (error) { /* ignore */ }
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' }
      });
    } catch (error) { /* ignore */ }
    $('accountPanel').hidden = true;
    $('token').value = '';
    $('loginCode').value = '';
    $('codeRow').hidden = true;
    loginCodeSent = false;
    $('requestLogin').textContent = '发送登录验证码';
    showAuth('');
  });
  $('accountButton').addEventListener('click', function () {
    $('accountPanel').hidden = !$('accountPanel').hidden;
  });
  $('requestChangeEmail').addEventListener('click', async function () {
    var newEmail = $('newEmail').value.trim();
    if (newEmail === '') { $('changeEmailStatus').textContent = '请输入新邮箱地址。'; return; }
    var button = $('requestChangeEmail');
    button.disabled = true;
    button.textContent = '发送中…';
    $('changeEmailStatus').textContent = '';
    try {
      var result = await postAuth('/api/auth/change-email/request', { newEmail: newEmail });
      var payload = result.payload;
      if (result.response.ok === true && payload && payload.ok === true) {
        changeEmailSent = true;
        $('changeEmailStatus').textContent = '验证码已发送到新邮箱，请查收。';
        $('changeCodeRow').hidden = false;
        $('changeEmailCode').focus();
        button.textContent = '重新发送验证码';
      } else {
        $('changeEmailStatus').textContent = authErrorMessage(payload);
      }
    } catch (error) {
      if (error.unauthorized !== true) $('changeEmailStatus').textContent = '无法连接服务，请稍后重试。';
    } finally {
      button.disabled = false;
      if (button.textContent === '发送中…') {
        button.textContent = changeEmailSent ? '重新发送验证码' : '发送验证码到新邮箱';
      }
    }
  });
  $('verifyChangeEmail').addEventListener('click', async function () {
    var newEmail = $('newEmail').value.trim();
    var code = $('changeEmailCode').value.trim();
    if (newEmail === '') { $('changeEmailStatus').textContent = '请输入新邮箱地址。'; return; }
    if (!/^[0-9]{6}$/.test(code)) { $('changeEmailStatus').textContent = '请输入邮件中的 6 位验证码。'; return; }
    var button = $('verifyChangeEmail');
    button.disabled = true;
    button.textContent = '验证中…';
    try {
      var result = await postAuth('/api/auth/change-email/verify', { newEmail: newEmail, code: code });
      var payload = result.payload;
      if (result.response.ok === true && payload && payload.ok === true && payload.reloginRequired === true) {
        token = '';
        try { sessionStorage.removeItem(TOKEN_KEY); } catch (error) { /* ignore */ }
        $('accountPanel').hidden = true;
        $('changeCodeRow').hidden = true;
        $('newEmail').value = '';
        $('changeEmailCode').value = '';
        changeEmailSent = false;
        $('requestChangeEmail').textContent = '发送验证码到新邮箱';
        await loadAuthConfig();
        showAuth('管理员邮箱已更新，请使用新邮箱重新登录。');
      } else {
        $('changeEmailStatus').textContent = authErrorMessage(payload);
      }
    } catch (error) {
      if (error.unauthorized !== true) $('changeEmailStatus').textContent = '无法连接服务，请稍后重试。';
    } finally {
      button.disabled = false;
      button.textContent = '确认更换';
    }
  });
  $('refresh').addEventListener('click', function () { void load(); });
  $('copyReport').addEventListener('click', async function () {
    var button = $('copyReport');
    try {
      var response = await api('/api/report.md', 'text/markdown');
      var markdown = await response.text();
      await navigator.clipboard.writeText(markdown);
      button.textContent = '已复制';
      setTimeout(function () { button.textContent = '复制 Markdown 周报'; }, 2000);
    } catch (error) {
      if (error.unauthorized !== true) {
        button.textContent = '复制失败';
        setTimeout(function () { button.textContent = '复制 Markdown 周报'; }, 2000);
      }
    }
  });
  document.addEventListener('click', function (event) {
    var node = event.target;
    while (node && node !== document) {
      if (node.classList && node.classList.contains('bar')) return;
      node = node.parentNode;
    }
    hideChartTip();
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') hideChartTip();
  });
  window.addEventListener('resize', hideChartTip);

  loadAuthConfig().then(function () {
    if (!emailLoginEnabled && !tokenLoginEnabled) {
      showAuth('管理员登录尚未配置：缺少管理员邮箱/邮件服务或管理员令牌。');
      return undefined;
    }
    return load();
  });
})();
</script>
</body>
</html>`
}
