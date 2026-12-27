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
  .auth-row { display: flex; gap: 8px; flex-wrap: wrap; }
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
  .chart { display: flex; align-items: flex-end; gap: 3px; height: 185px; padding-top: 8px; }
  .bar { flex: 1 1 0; height: 100%; min-width: 2px; display: flex; align-items: flex-end; border-radius: 4px 4px 2px 2px; }
  .bar span { display: block; width: 100%; min-height: 2px; border-radius: 4px 4px 2px 2px; background: linear-gradient(180deg, var(--accent-2), var(--accent)); transition: filter 140ms ease; }
  .bar.zero span { background: var(--border); }
  .bar:hover span { filter: brightness(1.12); }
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
      <button id="logout" class="ghost" type="button" hidden>退出</button>
    </div>
  </header>

  <section id="auth" class="panel auth">
    <h2>输入管理员令牌</h2>
    <p>令牌只保存在此标签页的 sessionStorage 中，不会写入本服务。</p>
    <div class="auth-row">
      <input id="token" type="password" autocomplete="current-password" placeholder="ADMIN_TOKEN" aria-label="管理员令牌">
      <button id="login" class="primary" type="button">查看数据</button>
    </div>
    <p id="authError" class="error" role="alert"></p>
  </section>

  <section id="app" hidden>
    <div class="notice">
      <span>隐私边界：只含随机安装 ID、插件/DSH 版本、平台类型、每日心跳与功能计数；不含仓库名、路径、提交、分支、会话标题或文件内容。</span>
      <button id="copyReport" class="ghost small" type="button">复制 Markdown 周报</button>
    </div>
    <section id="empty" class="panel empty" hidden>
      <h2>还没有收到数据</h2>
      <p>还没有收到匿名事件。新版插件会自动上报最小化匿名心跳与功能事件，无需用户操作；刚发布可能需要等待升级。若数日后仍为 0，请确认插件端配置没有关闭统计且上报地址指向当前服务，并点击右上角刷新。</p>
    </section>
    <div id="data">
      <div class="metrics" id="metrics"></div>
      <div class="grid">
        <section class="panel">
          <div class="panel-head">
            <div><h2>近 30 天活跃安装</h2><p class="sub">每天至少收到一次心跳或功能事件的匿名安装数（按 UTC 日统计）</p></div>
            <span id="range" class="badge"></span>
          </div>
          <div id="chart" class="chart" role="img" aria-label="近 30 天每日活跃安装柱状图"></div>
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
  function showAuth(message) {
    $('auth').hidden = false;
    $('app').hidden = true;
    $('logout').hidden = true;
    $('refresh').hidden = true;
    $('authError').textContent = message || '';
    $('token').focus();
  }
  function showApp() {
    $('auth').hidden = true;
    $('app').hidden = false;
    $('logout').hidden = false;
    $('refresh').hidden = false;
    $('pageTitle').focus();
  }
  function setLoginBusy(busy) {
    $('login').disabled = busy;
    $('login').textContent = busy ? '验证中…' : '查看数据';
    $('auth').setAttribute('aria-busy', busy ? 'true' : 'false');
  }
  function authHeaders(extra) {
    var headers = extra || {};
    headers.authorization = 'Bearer ' + token;
    return headers;
  }
  async function api(path, accept) {
    var response = await fetch(path, {
      headers: authHeaders({ accept: accept || 'application/json' }),
      cache: 'no-store'
    });
    if (response.status === 401) {
      token = '';
      try { sessionStorage.removeItem(TOKEN_KEY); } catch (error) { /* ignore */ }
      showAuth('令牌不正确或已失效。');
      var unauthorized = new Error('unauthorized');
      unauthorized.unauthorized = true;
      throw unauthorized;
    }
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response;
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

  function renderChart(stats) {
    var chart = clear($('chart'));
    var dailyRows = clear($('dailyRows'));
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
      bar.title = item.day + '：' + item.active + ' 个活跃安装，' + item.newInstalls + ' 个新安装';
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
      var rate = el('div', 'retention-rate' + (item.eligible < minimumSample ? ' low-sample' : ''),
        item.eligible > 0 ? pct(item.retained, item.eligible) : '—');
      row.appendChild(rate);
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
    if (!token) { showAuth(''); return; }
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
    token = $('token').value.trim();
    if (!token) { $('authError').textContent = '请输入管理员令牌。'; return; }
    try { sessionStorage.setItem(TOKEN_KEY, token); } catch (error) { /* ignore */ }
    $('authError').textContent = '';
    setLoginBusy(true);
    try { await load(); } finally { setLoginBusy(false); }
  });
  $('token').addEventListener('keydown', function (event) {
    if (event.key === 'Enter') $('login').click();
  });
  $('logout').addEventListener('click', function () {
    token = '';
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (error) { /* ignore */ }
    $('token').value = '';
    showAuth('');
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

  if (token) {
    setLoginBusy(true);
    load().finally(function () { setLoginBusy(false); });
  } else {
    showAuth('');
  }
})();
</script>
</body>
</html>`
}
