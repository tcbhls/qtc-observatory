import { App } from '@modelcontextprotocol/ext-apps';

let mcpApp = null;
let useHttpFallback = false;
let currentData = null;
let currentRegMode = 'phase';
let currentModelPeriod = 'today';
let selectedCustomPeriodKey = '';
let customPeriodDetailCache = null;
let currentHistoryDim = 'month';
let currentSortMode = 'recent';
let currentDataVersion = 0;
let sseConnection = null;
let appPollTimer = null;
let selectableUnits = [];
let manualThemeOverride = '';

let activeCtxUid = null;
let currentCtxData = null;
let ctxOnlyQa = true;
let ctxSearchKw = '';
let ctxBlindHideScore = false;
let currentBlindCursor = 0;
let editingBlindUid = '';

const PLATFORM_LABELS = {
  antigravity: 'Antigravity',
  dsh: 'DSH',
  'claude-code': 'Claude',
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
  opencode: 'OpenCode',
  custom: 'Custom',
};

const PLATFORM_COLORS = {
  antigravity: '#2563eb',
  dsh: '#7c3aed',
  'claude-code': '#d97706',
  codex: '#059669',
  workbuddy: '#0891b2',
  opencode: '#4f46e5',
  custom: '#db2777',
};

function isDarkTheme() {
  return document.documentElement.dataset.theme === 'dark';
}

function applyEffectiveTheme(hostCtx = null) {
  if (manualThemeOverride) {
    document.documentElement.dataset.theme = manualThemeOverride;
    if (currentData) renderRegressionChart();
    if (currentCtxData && activeCtxUid) renderSimpleCtxSparkline(currentCtxData);
    return;
  }
  let dark = false;
  if (hostCtx?.theme === 'dark') {
    dark = true;
  } else if (hostCtx?.theme === 'light') {
    dark = false;
  } else if (hostCtx?.styles?.variables) {
    const bg = String(hostCtx.styles.variables['--color-background-primary'] || '').trim();
    const m = /^#([0-9a-f]{6})$/i.exec(bg);
    if (m) {
      const r = parseInt(m[1].slice(0, 2), 16);
      const g = parseInt(m[1].slice(2, 4), 16);
      const b = parseInt(m[1].slice(4, 6), 16);
      dark = (0.299 * r + 0.587 * g + 0.114 * b) < 128;
    }
  } else if (window.matchMedia?.('(prefers-color-scheme: dark)').matches && window.parent === window) {
    dark = true;
  }
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

function fmtTokens(n = 0) {
  const val = Number(n || 0);
  if (val >= 1e8) return `${(val / 1e8).toFixed(2)} 亿`;
  if (val >= 1e6) return `${(val / 1e6).toFixed(2)} M`;
  if (val >= 1e3) return `${(val / 1e3).toFixed(1)} k`;
  return String(Math.round(val));
}

function shortUid(uid = '') {
  const raw = String(uid).includes(':') ? String(uid).split(':')[1] : String(uid);
  return raw.replace(/^session-/, '').slice(0, 8);
}

function fullRawId(uid = '') {
  return String(uid).includes(':') ? String(uid).split(':')[1] : String(uid);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showStatus(msg, autoHideMs = 3000) {
  const el = document.getElementById('statusBanner');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  if (autoHideMs > 0) setTimeout(() => el.classList.add('hidden'), autoHideMs);
}

async function callBackend(action, payload = {}) {
  if (!useHttpFallback && mcpApp) {
    const toolMap = {
      version: 'qtc_check_version',
      dashboard: 'qtc_get_dashboard',
      sync: 'qtc_sync_sources',
      rate: 'qtc_rate_session',
      simulate: 'qtc_simulate_policy',
      export: 'qtc_export_csv',
      context: 'qtc_get_session_context',
      'period-detail': 'qtc_get_period_detail',
      'blind-rate': 'qtc_submit_blind_rating',
      'export-blind': 'qtc_export_blind_report',
    };
    const res = await mcpApp.callServerTool({
      name: toolMap[action],
      arguments: payload,
    });
    return res?.structuredContent || {};
  }
  if (action === 'version') return await (await fetch('/api/version')).json();
  if (action === 'dashboard') {
    const q = payload.platform ? `?platform=${encodeURIComponent(payload.platform)}` : '';
    return await (await fetch(`/api/dashboard${q}`)).json();
  }
  if (action === 'context') {
    return await (await fetch(`/api/context?uid=${encodeURIComponent(payload.session_uid || '')}`)).json();
  }
  if (action === 'period-detail') {
    const q = `?period=${encodeURIComponent(payload.period_key || '')}&platform=${encodeURIComponent(payload.platform || 'all')}`;
    return await (await fetch(`/api/period-detail${q}`)).json();
  }
  const r = await fetch(`/api/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return await r.json();
}

function renderLivePulseStrip(data) {
  const strip = document.getElementById('livePulseStrip');
  const actives = data.live_active_sessions || [];
  const ver = data.realtime_meta?.version || 1;
  const statusEl = document.getElementById('liveStatusText');
  if (statusEl) statusEl.textContent = `实时同步 v${ver}`;

  if (!actives.length) {
    strip.innerHTML = '';
    return;
  }

  strip.innerHTML = `
    <span>正在活跃:</span>
    ${actives.map((s) => {
      const curK = Number(s.current_ctx_k ?? s.ctx_k ?? 0);
      const ago = s.seconds_ago < 60 ? `${s.seconds_ago}s前` : `${Math.round(s.seconds_ago / 60)}m前`;
      return `
        <div class="active-pill" data-open-ctx="${escapeHtml(s.session_uid)}" title="点击打开简洁对话监测">
          <span class="ap-name">${escapeHtml(s.display_name)}</span>
          <span class="ap-meta">${s.turns}轮 · Ctx ${curK}k · ${ago}</span>
        </div>
      `;
    }).join('')}
  `;
}

async function selectPeriodForBreakdown(modeOrKey, scrollToCard = false) {
  if (!modeOrKey || !currentData) return;
  const tp = currentData.token_periods || {};

  // 若用户不在「Token 与模型统计」标签页，点击顶部近7日柱条或概览卡时自动切回该标签页
  const ovTab = document.querySelector('.tabs .tab[data-tab="overview"]');
  if (ovTab && !ovTab.classList.contains('active')) {
    document.querySelectorAll('.tabs .tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    ovTab.classList.add('active');
    document.getElementById('tab-overview')?.classList.add('active');
  }

  const presets = new Set(['today', 'week', 'month', 'year', 'all']);
  const picker = document.getElementById('customDayPicker');

  if (presets.has(modeOrKey) || modeOrKey === tp.today_key) {
    const targetPreset = modeOrKey === tp.today_key ? 'today' : modeOrKey;
    currentModelPeriod = targetPreset;
    selectedCustomPeriodKey = '';
    customPeriodDetailCache = null;
    document.querySelectorAll('#modelPeriodSeg .seg-item').forEach((b) => {
      b.classList.toggle('active', b.dataset.mp === targetPreset);
    });
    if (picker) {
      picker.classList.remove('active-date');
      if (targetPreset === 'today' && tp.today_key) picker.value = tp.today_key;
    }
  } else {
    currentModelPeriod = 'custom';
    selectedCustomPeriodKey = modeOrKey;
    document.querySelectorAll('#modelPeriodSeg .seg-item').forEach((b) => b.classList.remove('active'));
    if (picker) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(modeOrKey)) {
        picker.value = modeOrKey;
        picker.classList.add('active-date');
      } else {
        picker.classList.remove('active-date');
      }
    }

    // 优先命中近 14 日内存缓存（0ms 瞬切），超出 14 日或点击某月/某年时毫秒级拉取后端详情
    const hit14 = (tp.last_14_days || []).find((d) => d.day_key === modeOrKey);
    if (hit14) {
      customPeriodDetailCache = {
        period_key: hit14.day_key,
        period_label: `${hit14.day_key} (${hit14.weekday})`,
        ...hit14,
      };
    } else {
      const plat = document.getElementById('platformFilter')?.value || 'all';
      const detail = await callBackend('period-detail', { period_key: modeOrKey, platform: plat });
      if (detail?.ok) customPeriodDetailCache = detail;
    }
  }

  renderTokenOverviewStrip(currentData);
  renderOverviewTab(currentData);

  if (scrollToCard) {
    document.getElementById('modelBreakdownCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function renderTokenOverviewStrip(data) {
  const tp = data.token_periods || {};
  const td = tp.today || { total_tokens: 0, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, active_sessions: 0, cost_u: 0 };
  const wk = tp.this_week || { total_tokens: 0, active_sessions: 0, turns: 0, cost_u: 0 };
  const mo = tp.this_month || { total_tokens: 0, active_sessions: 0, turns: 0, cost_u: 0 };
  const yr = tp.this_year || { total_tokens: 0, active_sessions: 0, turns: 0, cost_u: 0 };
  const k = data.kpis || {};
  const allTok = tp.all_time?.total_tokens ?? ((k.total_tokens_M || 0) * 1e6);
  const days = tp.last_7_days || [];

  const activeDayKey = currentModelPeriod === 'today'
    ? tp.today_key
    : (currentModelPeriod === 'custom' ? selectedCustomPeriodKey : '');

  const maxDayTok = Math.max(1, ...days.map((d) => d.total_tokens || 0));
  const barsHtml = days.map((d, idx) => {
    const hPct = Math.max(6, Math.round(((d.total_tokens || 0) / maxDayTok) * 100));
    const isToday = idx === days.length - 1;
    const isSelected = activeDayKey === d.day_key;
    return `
      <div class="m-bar-col ${isSelected ? 'selected' : ''}" data-pick-period="${escapeHtml(d.day_key)}" title="点击查看 ${d.day_key} (${d.weekday}) 各模型明细：${fmtTokens(d.total_tokens)} · ${d.turns}轮 · ${d.cost_u}U">
        <div class="m-bar ${isToday ? 'today' : ''}" style="height:${hPct}%"></div>
        <span class="m-bar-lbl">${escapeHtml(d.short_date)}</span>
      </div>
    `;
  }).join('');

  document.getElementById('tokenOverviewStrip').innerHTML = `
    <div class="stat-card clickable-card ${currentModelPeriod === 'today' ? 'active-card' : ''}" data-pick-period="today" title="点击查看今日各模型与对话消耗详情">
      <div class="s-label">今日 Token (${escapeHtml(tp.today_key || '今日')})</div>
      <div class="s-val">${fmtTokens(td.total_tokens)}</div>
      <div class="s-sub">输入 ${fmtTokens(td.input_tokens).replace(' ', '')} · 缓存 ${fmtTokens(td.cache_read_tokens).replace(' ', '')} · 输出 ${fmtTokens(td.output_tokens).replace(' ', '')}</div>
    </div>
    <div class="stat-card clickable-card ${currentModelPeriod === 'week' ? 'active-card' : ''}" data-pick-period="week" title="点击查看本周各模型与对话消耗详情">
      <div class="s-label">本周 Token (周一至今)</div>
      <div class="s-val">${fmtTokens(wk.total_tokens)}</div>
      <div class="s-sub">${wk.active_sessions} 对话 · ${wk.turns} 轮 · ${wk.cost_u} U</div>
    </div>
    <div class="stat-card clickable-card ${currentModelPeriod === 'month' ? 'active-card' : ''}" data-pick-period="month" title="点击查看本月各模型与对话消耗详情">
      <div class="s-label">本月 Token (${escapeHtml(tp.month_key || '本月')})</div>
      <div class="s-val">${fmtTokens(mo.total_tokens)}</div>
      <div class="s-sub">${mo.active_sessions} 对话 · ${mo.turns} 轮 · ${mo.cost_u} U</div>
    </div>
    <div class="stat-card clickable-card ${currentModelPeriod === 'year' ? 'active-card' : ''}" data-pick-period="year" title="点击查看本年各模型与对话消耗详情">
      <div class="s-label">本年 Token (${escapeHtml(tp.year_key || '本年')}全年)</div>
      <div class="s-val">${fmtTokens(yr.total_tokens)}</div>
      <div class="s-sub">${yr.active_sessions} 对话 · ${yr.turns} 轮 · ${yr.cost_u} U</div>
    </div>
    <div class="stat-card">
      <div class="s-label" style="display:flex;justify-content:space-between;align-items:baseline;gap:4px">
        <span>近 7 日 (可点选)</span>
        <span class="clickable-card" data-pick-period="all" style="color:var(--fg);font-weight:600;font-size:12px;cursor:pointer" title="点击查看历史累计各模型明细">历史总计 ${fmtTokens(allTok)}</span>
      </div>
      <div class="mini-bars">${barsHtml}</div>
    </div>
  `;
}

function renderOverviewTab(data) {
  const tp = data.token_periods || {};
  const k = data.kpis || {};
  document.getElementById('alertCountPill').textContent = String(k.sesame_alert_count || 0);

  const picker = document.getElementById('customDayPicker');
  if (picker && !picker.value && tp.today_key) picker.value = tp.today_key;

  let modelList = [];
  let sessionList = [];
  let periodTitle = '今日';
  let periodSummaryObj = tp.today || {};

  if (currentModelPeriod === 'custom' && selectedCustomPeriodKey) {
    const hit14 = (tp.last_14_days || []).find((d) => d.day_key === selectedCustomPeriodKey);
    if (hit14) {
      periodSummaryObj = hit14;
      modelList = hit14.by_model || [];
      sessionList = hit14.by_session || [];
      periodTitle = `${hit14.day_key} (${hit14.weekday})`;
    } else if (customPeriodDetailCache && customPeriodDetailCache.period_key === selectedCustomPeriodKey) {
      periodSummaryObj = customPeriodDetailCache;
      modelList = customPeriodDetailCache.by_model || [];
      sessionList = customPeriodDetailCache.by_session || [];
      periodTitle = customPeriodDetailCache.period_label || selectedCustomPeriodKey;
    } else {
      periodTitle = selectedCustomPeriodKey;
      periodSummaryObj = {};
    }
  } else if (currentModelPeriod === 'today') {
    modelList = tp.today?.by_model || [];
    sessionList = tp.today?.by_session || [];
    periodTitle = `今日 (${tp.today_key || ''})`;
    periodSummaryObj = tp.today || {};
  } else if (currentModelPeriod === 'week') {
    modelList = tp.this_week?.by_model || [];
    sessionList = tp.this_week?.by_session || [];
    periodTitle = '本周 (周一至今)';
    periodSummaryObj = tp.this_week || {};
  } else if (currentModelPeriod === 'month') {
    modelList = tp.this_month?.by_model || [];
    sessionList = tp.this_month?.by_session || [];
    periodTitle = `本月 (${tp.month_key || ''})`;
    periodSummaryObj = tp.this_month || {};
  } else if (currentModelPeriod === 'year') {
    modelList = tp.this_year?.by_model || [];
    sessionList = tp.this_year?.by_session || [];
    periodTitle = `本年 (${tp.year_key || ''}全年)`;
    periodSummaryObj = tp.this_year || {};
  } else {
    modelList = tp.all_time_models || [];
    sessionList = [];
    periodTitle = '历史累计总计';
    periodSummaryObj = tp.all_time || {};
  }

  const sumTurns = modelList.reduce((a, m) => a + (m.turns || 0), 0);
  const sumIn = modelList.reduce((a, m) => a + (m.input_tokens || 0), 0);
  const sumCa = modelList.reduce((a, m) => a + (m.cache_read_tokens || 0), 0);
  const sumOu = modelList.reduce((a, m) => a + (m.output_tokens || 0), 0);
  const sumTot = periodSummaryObj.total_tokens ?? (sumIn + sumCa + sumOu);
  const sumCost = Number((periodSummaryObj.cost_u ?? modelList.reduce((a, m) => a + (m.cost_u || 0), 0)).toFixed(2));

  const resetBtnHtml = currentModelPeriod === 'custom'
    ? `<button class="btn sm" data-pick-period="today" style="margin-left:6px">返回今日</button>`
    : '';

  const ptBar = document.getElementById('modelPeriodTotalBar');
  if (ptBar) {
    ptBar.innerHTML = `
      <div class="pt-main">
        <span class="pt-lbl">${escapeHtml(periodTitle)}总消耗：</span>
        <span class="pt-big">${fmtTokens(sumTot)}</span>
        <span class="pt-detail">（${modelList.length} 个模型 · ${sumTurns.toLocaleString()} 轮）</span>
        ${resetBtnHtml}
      </div>
      <div class="pt-detail">
        新增输入 <strong>${fmtTokens(sumIn)}</strong> · 缓存重读 <strong>${fmtTokens(sumCa)}</strong> · 模型输出 <strong>${fmtTokens(sumOu)}</strong> · 折算 <strong>${sumCost} U</strong>
      </div>
    `;
  }

  const mBody = document.querySelector('#modelTokenTable tbody');
  const mFoot = document.getElementById('modelTokenFoot');
  if (!modelList.length) {
    mBody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--fg-muted);padding:20px">该日期/时间段暂无模型调用记录</td></tr>`;
    if (mFoot) mFoot.innerHTML = '';
  } else {
    mBody.innerHTML = modelList.map((m) => `
      <tr>
        <td title="${escapeHtml(m.model_name)}"><strong class="mono">${escapeHtml(m.model_name)}</strong></td>
        <td><span class="tag">${escapeHtml(PLATFORM_LABELS[m.platform] || m.platform)}</span></td>
        <td class="num">${m.sessions}对话/${m.turns.toLocaleString()}轮</td>
        <td class="num">${fmtTokens(m.input_tokens)}</td>
        <td class="num">${fmtTokens(m.cache_read_tokens)}</td>
        <td class="num">${fmtTokens(m.output_tokens)}</td>
        <td class="num">
          <div class="share-cell">
            <span><strong>${fmtTokens(m.total_tokens)}</strong> <span style="color:var(--fg-muted);font-size:11px">(${m.share_pct}%)</span></span>
            <div class="thin-bar"><div class="thin-fill" style="width:${Math.max(2, m.share_pct)}%"></div></div>
          </div>
        </td>
        <td class="num"><strong>${m.cost_u} U</strong></td>
      </tr>
    `).join('');
    if (mFoot) {
      mFoot.innerHTML = `
        <tr>
          <td>合计</td>
          <td><span class="tag">${modelList.length} 个模型</span></td>
          <td class="num">${sumTurns.toLocaleString()} 轮</td>
          <td class="num">${fmtTokens(sumIn)}</td>
          <td class="num">${fmtTokens(sumCa)}</td>
          <td class="num">${fmtTokens(sumOu)}</td>
          <td class="num"><strong>${fmtTokens(sumTot)}</strong> (100%)</td>
          <td class="num"><strong>${sumCost} U</strong></td>
        </tr>
      `;
    }
  }

  // 展示当期（尤其是点击过去某一天时）各具体对话消耗的 Token 与额度明细
  const sessWrap = document.getElementById('periodSessionsWrap');
  if (sessWrap) {
    if (!sessionList.length) {
      sessWrap.innerHTML = '';
    } else {
      const autoOpen = currentModelPeriod === 'custom' || currentModelPeriod === 'today';
      sessWrap.innerHTML = `
        <details ${autoOpen ? 'open' : ''}>
          <summary>${escapeHtml(periodTitle)} 涉及的对话消耗明细（共 ${sessionList.length} 个主对话，点击标题可看上下文）</summary>
          <div class="table-wrap" style="max-height:240px">
            <table class="minimal-table">
              <thead>
                <tr>
                  <th>对话名称</th>
                  <th>平台 / 调用模型</th>
                  <th class="num">当期轮数</th>
                  <th class="num">当期总 Token</th>
                  <th class="num">当期消耗额度</th>
                </tr>
              </thead>
              <tbody>
                ${sessionList.map((s) => `
                  <tr>
                    <td>
                      ${s.in_monitor
                        ? `<span class="title-link" data-open-ctx="${escapeHtml(s.session_uid)}">${escapeHtml(s.display_name)}</span>`
                        : `<span style="color:var(--fg-sec)">${escapeHtml(s.display_name)}</span>`}
                      <span class="id-tag" data-copy-id="${escapeHtml(fullRawId(s.session_uid))}">#${escapeHtml(shortUid(s.session_uid))}</span>
                    </td>
                    <td>
                      <span class="tag">${escapeHtml(PLATFORM_LABELS[s.platform] || s.platform)}</span>
                      <span class="mono" style="color:var(--fg-muted);margin-left:4px">${escapeHtml((s.models_str || '').slice(0, 32))}</span>
                    </td>
                    <td class="num">${s.turns} 轮</td>
                    <td class="num"><strong>${fmtTokens(s.total_tokens)}</strong> <span style="color:var(--fg-muted);font-size:11px">(${s.share_pct}%)</span></td>
                    <td class="num"><strong>${s.cost_u} U</strong></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </details>
      `;
    }
  }

  const activeDayHighlight = currentModelPeriod === 'today'
    ? tp.today_key
    : (currentModelPeriod === 'custom' ? selectedCustomPeriodKey : '');

  const days14 = [...(tp.last_14_days || tp.last_7_days || [])].reverse();
  document.querySelector('#dailyTokenTable tbody').innerHTML = days14.map((d) => {
    const isSel = activeDayHighlight === d.day_key;
    return `
      <tr class="clickable-row ${isSel ? 'selected-row' : ''}" data-pick-period="${escapeHtml(d.day_key)}" data-scroll-card="1" title="点击查看 ${d.day_key} 各模型与对话消耗详情">
        <td>
          <strong>${escapeHtml(d.short_date === '今日' ? `${d.day_key.slice(5)} (今日)` : d.day_key.slice(5))}</strong>
          <span style="color:var(--fg-muted)">${escapeHtml(d.weekday)}</span>
          ${isSel ? `<span class="tag" style="margin-left:4px;color:var(--accent)">查看中</span>` : ''}
        </td>
        <td class="num">${d.active_sessions}</td>
        <td class="num">${d.turns}</td>
        <td class="num">${fmtTokens(d.input_tokens + d.cache_read_tokens)}</td>
        <td class="num">${fmtTokens(d.output_tokens)}</td>
        <td class="num"><strong>${fmtTokens(d.total_tokens)}</strong></td>
        <td class="num"><strong>${d.cost_u} U</strong></td>
      </tr>
    `;
  }).join('');

  const pHead = document.getElementById('periodSummaryHead');
  const pBody = document.querySelector('#periodSummaryTable tbody');
  if (currentHistoryDim === 'month' || currentHistoryDim === 'year') {
    const list = currentHistoryDim === 'month' ? (tp.monthly_history || []) : (tp.yearly_history || []);
    const colLbl = currentHistoryDim === 'month' ? '月份 (点击查看明细)' : '年份 (点击查看明细)';
    pHead.innerHTML = `
      <tr>
        <th>${colLbl}</th>
        <th class="num">涉及会话</th>
        <th class="num">轮数</th>
        <th class="num">输入 + 缓存</th>
        <th class="num">输出</th>
        <th class="num">总 Token</th>
        <th class="num">折算额度</th>
      </tr>
    `;
    pBody.innerHTML = list.length
      ? list.map((it) => {
          const isSel = (currentModelPeriod === 'month' && it.period_key === tp.month_key) ||
                        (currentModelPeriod === 'year' && it.period_key === tp.year_key) ||
                        (currentModelPeriod === 'custom' && selectedCustomPeriodKey === it.period_key);
          return `
            <tr class="clickable-row ${isSel ? 'selected-row' : ''}" data-pick-period="${escapeHtml(it.period_key)}" data-scroll-card="1" title="点击查看 ${it.period_key} 各模型与对话消耗详情">
              <td><strong>${escapeHtml(it.period_key)}</strong> ${isSel ? `<span class="tag" style="margin-left:4px;color:var(--accent)">查看中</span>` : ''}</td>
              <td class="num">${it.active_sessions}</td>
              <td class="num">${it.turns.toLocaleString()}</td>
              <td class="num">${fmtTokens(it.input_tokens + it.cache_read_tokens)}</td>
              <td class="num">${fmtTokens(it.output_tokens)}</td>
              <td class="num"><strong>${fmtTokens(it.total_tokens)}</strong></td>
              <td class="num"><strong>${it.cost_u} U</strong></td>
            </tr>
          `;
        }).join('')
      : `<tr><td colspan="7" style="text-align:center;color:var(--fg-muted);padding:18px">暂无历史记录</td></tr>`;
  } else {
    pHead.innerHTML = `
      <tr>
        <th>平台</th>
        <th class="num">当前监测会话</th>
        <th class="num">在列 Token</th>
        <th class="num">质量均分</th>
        <th class="num">平均功率</th>
        <th class="num">时长 / 额度</th>
      </tr>
    `;
    pBody.innerHTML = (data.platform_summary || []).map((p) => {
      const totM = (p.in_M || 0) + (p.cache_M || 0) + (p.out_M || 0);
      return `
        <tr>
          <td><strong>${escapeHtml(PLATFORM_LABELS[p.platform] || p.platform)}</strong></td>
          <td class="num">${p.total_sessions} <span style="color:var(--fg-muted)">(${p.root_sessions}+${p.sub_sessions})</span></td>
          <td class="num"><strong>${fmtTokens(totM * 1e6)}</strong></td>
          <td class="num">${p.avg_q} 分</td>
          <td class="num">${p.avg_burn_uh} U/h</td>
          <td class="num">${p.exec_hours}h / ${p.weighted_cost_u}U</td>
        </tr>
      `;
    }).join('');
  }

  const allTime = tp.all_time || {};
  const archCnt = Number(allTime.archived_deleted_sessions ?? k.archived_deleted_sessions ?? 0);
  const footEl = document.getElementById('allTimeFootnote');
  if (footEl) {
    footEl.innerHTML = `
      <span>历史累计总 Token（含已自动清理的删档会话）：<strong>${fmtTokens(allTime.total_tokens ?? (k.total_tokens_M || 0) * 1e6)}</strong> · 总额 ${allTime.cost_u ?? k.total_weighted_cost_u ?? 0} U</span>
      <span>${archCnt > 0 ? `已满 3 天自动移出列表：${archCnt} 个旧删档会话` : '已删对话满 3 天自动移出监测列表'}</span>
    `;
  }
}

function tierTagClass(code) {
  if (code === 'excellent' || code === 'verified') return 'tag tag-good';
  if (code === 'flawed' || code === 'failed') return 'tag tag-bad';
  return 'tag';
}

function evidenceTooltipText(qBreakdown) {
  if (!qBreakdown || !Array.isArray(qBreakdown.items) || !qBreakdown.items.length) {
    return `中性基准 ${qBreakdown?.base ?? 62} 分`;
  }
  const parts = [`基准 ${qBreakdown.base ?? 62}`];
  for (const it of qBreakdown.items) {
    const d = Number(it.delta || 0);
    parts.push(`${it.tag}${d > 0 ? ` +${d}` : d < 0 ? ` ${d}` : ''}`);
  }
  return parts.join(' · ');
}

function updateSortHeadersUI() {
  const baseLabels = {
    recent: '对话名称',
    turns: '轮数',
    ctx: '上下文 (当前 / 峰值)',
    tokens: '总 Token',
    cost: '耗时 / 额度',
    quality: '完成质量',
  };
  const activeColMap = {
    recent: ['recent', ''],
    turns_desc: ['turns', ' ↓'],
    max_ctx_desc: ['ctx', ' (峰值↓)'],
    cur_ctx_desc: ['ctx', ' (当前↓)'],
    tokens_desc: ['tokens', ' ↓'],
    cost_desc: ['cost', ' (额度↓)'],
    burn_desc: ['cost', ' (功率↓)'],
    q_desc: ['quality', ' ↓'],
    q_asc: ['quality', ' ↑'],
  };
  const [activeCol, suffix] = activeColMap[currentSortMode] || ['recent', ''];
  document.querySelectorAll('#projectsTable th.sortable').forEach((th) => {
    const col = th.dataset.sortCol;
    const isAct = col === activeCol && currentSortMode !== 'recent';
    th.classList.toggle('sorted', isAct);
    th.textContent = (baseLabels[col] || th.textContent) + (col === activeCol ? suffix : '');
  });
  const sel = document.getElementById('sortSelect');
  if (sel && sel.value !== currentSortMode) sel.value = currentSortMode;
}

function renderSamplesTable(data) {
  const kw = (document.getElementById('searchBox')?.value || '').trim().toLowerCase();
  const roleVal = document.getElementById('roleFilter')?.value || 'all';
  const tierVal = document.getElementById('tierFilter')?.value || 'all';

  const allProj = data.projects || [];
  const delPendingCount = allProj.filter((p) => (p.deleted_at || 0) > 0).length;
  const hintEl = document.getElementById('dialogCountHint');
  if (hintEl) {
    hintEl.textContent = `（共 ${allProj.length} 个主对话${delPendingCount > 0 ? ` · 含 ${delPendingCount} 个 3 天内已删待清理` : ''}）`;
  }

  const rows = allProj.filter((p) => {
    if (roleVal !== 'all' && p.session_role !== roleVal) return false;
    if (tierVal !== 'all') {
      if (tierVal === 'flawed') {
        if (p.q_tier_code !== 'flawed' && p.q_tier_code !== 'failed') return false;
      } else if (p.q_tier_code !== tierVal) return false;
    }
    if (!kw) return true;
    return `${p.display_name} ${p.title} ${p.session_uid} ${p.platform} ${p.primary_model} ${p.cwd || ''}`.toLowerCase().includes(kw);
  });

  rows.sort((a, b) => {
    if (currentSortMode === 'max_ctx_desc') return (b.max_ctx_k || 0) - (a.max_ctx_k || 0);
    if (currentSortMode === 'cur_ctx_desc') return ((b.current_ctx_k ?? b.max_ctx_k) || 0) - ((a.current_ctx_k ?? a.max_ctx_k) || 0);
    if (currentSortMode === 'tokens_desc') return (b.total_tokens || 0) - (a.total_tokens || 0);
    if (currentSortMode === 'cost_desc') return (b.C_units || 0) - (a.C_units || 0);
    if (currentSortMode === 'burn_desc') return (b.burn_uh || 0) - (a.burn_uh || 0);
    if (currentSortMode === 'turns_desc') return ((b.root_turns || 0) + (b.sub_turns || 0)) - ((a.root_turns || 0) + (a.sub_turns || 0));
    if (currentSortMode === 'q_desc') return (b.Q_final || 0) - (a.Q_final || 0);
    if (currentSortMode === 'q_asc') return (a.Q_final || 0) - (b.Q_final || 0);
    return (b.ended_at || b.started_at || 0) - (a.ended_at || a.started_at || 0);
  });

  updateSortHeadersUI();

  const tbody = document.querySelector('#projectsTable tbody');
  tbody.innerHTML = rows.slice(0, 240).map((p) => {
    const curK = Number(p.current_ctx_k ?? p.max_ctx_k ?? 0);
    const maxK = Number(p.max_ctx_k ?? 0);
    const ws = p.cwd || p.project_key || '';
    const evHover = evidenceTooltipText(p.q_breakdown);
    const delBadge = (p.deleted_at || 0) > 0
      ? `<span class="tag" style="margin-left:5px;opacity:0.82" title="原对话已删除，保留满 3 天后自动移出监测列表（历史 Token 永久计入统计）">已删 · ${Math.max(1, Math.ceil(p.retention_days_left || 1))}天后清理</span>`
      : '';
    return `
      <tr>
        <td>
          <div>
            <span class="title-link" data-open-ctx="${escapeHtml(p.session_uid)}">${escapeHtml(p.display_name)}</span>
            <span class="id-tag" data-copy-id="${escapeHtml(fullRawId(p.session_uid))}" title="点击复制完整 ID">#${escapeHtml(shortUid(p.session_uid))}</span>
            ${delBadge}
          </div>
          ${ws ? `<div class="sub-line">${escapeHtml(ws)}</div>` : ''}
        </td>
        <td>
          <span class="tag">${escapeHtml(PLATFORM_LABELS[p.platform] || p.platform)}</span>
          <div class="sub-line mono">${escapeHtml(p.primary_model.slice(0, 26))}</div>
        </td>
        <td class="num">${p.root_turns}${p.sub_turns ? `<span style="color:var(--fg-muted)">+${p.sub_turns}</span>` : ''}</td>
        <td class="num">
          <div><strong>${curK}k</strong> <span style="color:var(--fg-muted)">/ ${maxK}k</span></div>
          ${p.compactions > 0 ? `<div class="sub-line text-warn">${p.compactions}次压缩</div>` : ''}
        </td>
        <td class="num"><strong>${fmtTokens(p.total_tokens || 0)}</strong></td>
        <td class="num">
          <div>${p.T_min}m · <strong>${p.C_units}U</strong></div>
          <div class="sub-line">${p.burn_uh} U/h</div>
        </td>
        <td class="num" title="评分依据: ${escapeHtml(evHover)}">
          <div class="q-box">
            <span class="${tierTagClass(p.q_tier_code)}">${escapeHtml(p.q_tier_label)}</span>
            <input type="number" class="q-inp" min="0" max="100" step="0.5" value="${p.Q_final}" data-uid="${escapeHtml(p.session_uid)}" />
            <button class="btn sm btn-save-q" data-uid="${escapeHtml(p.session_uid)}">存</button>
          </div>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('.btn-save-q').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uid = btn.getAttribute('data-uid');
      const inp = tbody.querySelector(`.q-inp[data-uid="${CSS.escape(uid)}"]`);
      const val = Number(inp.value);
      const plat = document.getElementById('platformFilter').value;
      const updated = await callBackend('rate', { session_uid: uid, q_human: val, platform: plat });
      if (updated?.kpis) {
        renderAll(updated);
        updateSimulator();
        showStatus(`已保存质量评分: ${val} 分`);
      }
    });
  });
}

function buildCustomComparatorPool(data) {
  const prevBKey = selectableUnits[Number(document.getElementById('cmpBaseSelect')?.value)]?.key;
  const prevAKey = selectableUnits[Number(document.getElementById('cmpTargetSelect')?.value)]?.key;
  selectableUnits = [];
  for (const cp of (data.counterfactual_pairs || [])) {
    if (cp.pair_id.startsWith('intra:')) {
      const sh = shortUid(cp.base.uid);
      selectableUnits.push({
        key: `${cp.pair_id}#B`,
        name: `${cp.display_name} · ${cp.base.label.replace('本任务 · ', '')} (#${sh})`,
        T_min: cp.base.T_min, C_u: cp.base.C_u, burn_uh: cp.base.burn_uh, Q_task: cp.base.Q_task,
      });
      selectableUnits.push({
        key: `${cp.pair_id}#A`,
        name: `${cp.display_name} · ${cp.target.label.replace('本任务 · ', '')} (#${sh})`,
        T_min: cp.target.T_min, C_u: cp.target.C_u, burn_uh: cp.target.burn_uh, Q_task: cp.target.Q_task,
      });
    }
  }
  for (const p of (data.projects || [])) {
    if (p.session_role === 'probe') continue;
    selectableUnits.push({
      key: `sess:${p.session_uid}`,
      name: `${p.display_name} (${PLATFORM_LABELS[p.platform] || p.platform} · ${p.tree_turns}轮 · #${shortUid(p.session_uid)})`,
      T_min: p.T_min, C_u: p.C_units, burn_uh: p.burn_uh, Q_task: p.Q_final,
    });
  }
  const selB = document.getElementById('cmpBaseSelect');
  const selA = document.getElementById('cmpTargetSelect');
  if (!selB || !selA) return;
  const html = selectableUnits.map((u, i) => `<option value="${i}">${escapeHtml(u.name)}</option>`).join('');
  selB.innerHTML = html;
  selA.innerHTML = html;
  if (selectableUnits.length >= 2) {
    const idxB = selectableUnits.findIndex((u) => u.key === prevBKey);
    const idxA = selectableUnits.findIndex((u) => u.key === prevAKey);
    selB.value = idxB >= 0 ? String(idxB) : '0';
    selA.value = idxA >= 0 ? String(idxA) : '1';
  }
  recomputeCustomPair();
}

function recomputeCustomPair() {
  const resEl = document.getElementById('cmpCustomResult');
  if (!resEl || selectableUnits.length < 2) return;
  const b = selectableUnits[Number(document.getElementById('cmpBaseSelect').value) || 0];
  const a = selectableUnits[Number(document.getElementById('cmpTargetSelect').value) || 1];
  const scale = Math.max(0.05, Number(document.getElementById('cmpScaleInput').value) || 1.0);
  if (!b || !a) return;

  const utB = b.T_min, utA = a.T_min / scale;
  const ucB = b.C_u, ucA = a.C_u / scale;
  const sPct = ((utB - utA) / Math.max(0.05, utB)) * 100;
  const burnPct = ((a.burn_uh - b.burn_uh) / Math.max(0.05, b.burn_uh)) * 100;
  const costPct = ((ucA - ucB) / Math.max(0.01, ucB)) * 100;
  const dq = a.Q_task - b.Q_task;

  let verdict = '合算优化', cls = 'tag-good';
  if (dq <= -8 || a.Q_task < 55 || (b.Q_task >= 75 && a.Q_task < 65)) { verdict = '质量下降'; cls = 'tag-bad'; }
  else if (costPct > 25 && sPct <= 0) { verdict = '未省时且更贵'; cls = 'tag-bad'; }
  else if (costPct > 25 && sPct > 0 && costPct / Math.max(1, sPct) > 1.5) { verdict = '捡芝麻丢西瓜'; cls = 'tag-warn'; }

  resEl.innerHTML = `
    <div><span style="color:var(--fg-muted)">完成质量:</span> <strong>${b.Q_task} → ${a.Q_task}</strong> (${dq >= 0 ? '+' : ''}${dq.toFixed(1)})</div>
    <div><span style="color:var(--fg-muted)">等量耗时:</span> <strong>${utB.toFixed(1)}m → ${utA.toFixed(1)}m</strong> (省时 ${sPct >= 0 ? '+' : ''}${sPct.toFixed(1)}%)</div>
    <div><span style="color:var(--fg-muted)">小时功率:</span> <strong>${b.burn_uh} → ${a.burn_uh} U/h</strong> (${burnPct >= 0 ? '+' : ''}${burnPct.toFixed(1)}%)</div>
    <div><span style="color:var(--fg-muted)">单位成本:</span> <strong>${costPct >= 0 ? '+' : ''}${costPct.toFixed(1)}%</strong> &nbsp;<span class="tag ${cls}">${verdict}</span></div>
  `;
}

function renderCounterfactualTable(data) {
  const tbody = document.querySelector('#sesameTable tbody');
  const cat = document.getElementById('pairCategoryFilter')?.value || 'all';
  const all = data.counterfactual_pairs || [];
  const list = cat === 'all' ? all : all.filter((x) => x.pair_category === cat);

  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--fg-muted);padding:24px">当前筛选下无对比记录</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map((cp) => {
    const d = cp.deltas;
    const isCross = cp.pair_category === 'cross_project';
    const cleanV = cp.verdict_label.replace(/^[🟢🟠🔴]\s*/, '');
    const vCls = cp.verdict_code === 'pareto-win' ? 'tag-good' : (cp.verdict_code === 'quality-collapse' || cp.verdict_code === 'lose-lose') ? 'tag-bad' : 'tag-warn';

    const titleHtml = isCross
      ? `<span class="title-link" data-open-ctx="${escapeHtml(cp.base.uid)}">${escapeHtml(cp.base_display_name)}</span> → <span class="title-link" data-open-ctx="${escapeHtml(cp.target.uid)}">${escapeHtml(cp.display_name)}</span>`
      : `<span class="title-link" data-open-ctx="${escapeHtml(cp.target.uid)}">${escapeHtml(cp.display_name)}</span>`;

    return `
      <tr>
        <td>
          <div>${titleHtml} <span class="id-tag" data-copy-id="${escapeHtml(fullRawId(cp.target.uid))}">#${escapeHtml(shortUid(cp.target.uid))}</span></div>
          <div class="sub-line">${escapeHtml(cp.comparison_scope)} · ${cp.base.turns}轮 → ${cp.target.turns}轮</div>
        </td>
        <td class="num">
          <div><strong>${cp.base.Q_task} → ${cp.target.Q_task}</strong></div>
          <div class="sub-line ${d.delta_Q >= -2 ? 'text-good' : 'text-bad'}">ΔQ ${d.delta_Q >= 0 ? '+' : ''}${d.delta_Q}</div>
        </td>
        <td class="num">
          <div>${cp.base.T_min}m → ${cp.target.T_min}m</div>
          <div class="sub-line">${d.time_saved_pct >= 0 ? '省时 +' : '变慢 '}${d.time_saved_pct}%</div>
        </td>
        <td class="num">
          <div>${cp.base.burn_uh} → <strong>${cp.target.burn_uh} U/h</strong> (${d.burn_surge_pct >= 0 ? '+' : ''}${d.burn_surge_pct}%)</div>
          <div class="sub-line">${cp.base.C_u}U → ${cp.target.C_u}U (${d.cost_surge_pct >= 0 ? '+' : ''}${d.cost_surge_pct}%)</div>
        </td>
        <td><span class="tag ${vCls}">${escapeHtml(cleanV)}</span></td>
        <td style="font-size:12px;color:var(--fg-sec)">${escapeHtml((cp.reasons || [])[0] || '')}</td>
      </tr>
    `;
  }).join('');
}

function renderRegressionChart() {
  if (!currentData) return;
  const svg = document.getElementById('regSvg');
  const tooltip = document.getElementById('chartTooltip');
  const titleEl = document.getElementById('regTitle');
  const formulaEl = document.getElementById('regFormula');

  const dark = isDarkTheme();
  const cBg = dark ? '#13151a' : '#fafafa';
  const cGrid = dark ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.06)';
  const cBorder = dark ? '#272a34' : '#e4e4e7';
  const cAxis = dark ? '#a1a1aa' : '#52525b';
  const cTitleInk = dark ? '#f4f4f5' : '#09090b';
  const cLine = dark ? '#60a5fa' : '#2563eb';
  const cBand = dark ? 'rgba(96,165,250,0.14)' : 'rgba(37,99,235,0.10)';
  const cGood = dark ? '#10b981' : '#059669';
  const cBad = dark ? '#f43f5e' : '#dc2626';

  const W = 900, H = 390;
  const pad = { l: 64, r: 28, t: 24, b: 46 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  let regObj = { band: [] };
  let xLabel = '', yLabel = '', pts = [];

  if (currentRegMode === 'phase') {
    const ph = currentData.regressions.burn_vs_speed_phase || { points: [], theory_curves: [] };
    pts = ph.points || [];
    xLabel = '相对基线 B 的省时率 s_T (%)';
    yLabel = '额度功率变化 ΔC_dot (%)';
    titleEl.textContent = `省时率与烧钱功率变化相图（n = ${pts.length}）`;
    formulaEl.textContent = `c_A / c_B = (1 + ΔC_dot%) × (1 - s_T%)  ·  绿线下方省时省钱，红线上方高损耗`;
  } else if (currentRegMode === 'power') {
    regObj = currentData.regressions.power_law_cost_vs_turns;
    pts = regObj.points || [];
    xLabel = '轮数对数 ln(N)';
    yLabel = '原始额度对数 ln(C)';
    titleEl.textContent = `轮数成本幂律回归（n = ${regObj.n}，轮数翻倍成本 ×${(2 ** regObj.slope).toFixed(2)}）`;
    formulaEl.textContent = `ln(C) = ${regObj.slope}·ln(N) ${regObj.intercept >= 0 ? '+' : ''}${regObj.intercept}  ·  R² = ${regObj.r2}`;
  } else if (currentRegMode === 'linear') {
    regObj = currentData.regressions.linear_throughput;
    pts = regObj.points || [];
    xLabel = '加权上下文吞吐量 (M Tokens)';
    yLabel = '加权额度 C (U)';
    titleEl.textContent = `物理吞吐线性关系（n = ${regObj.n}）`;
    formulaEl.textContent = `C = ${regObj.slope}·(μ·N·L) ${regObj.intercept >= 0 ? '+' : ''}${regObj.intercept}  ·  R² = ${regObj.r2}`;
  } else if (currentRegMode === 'quality') {
    regObj = currentData.regressions.quality_vs_turns;
    pts = regObj.points || [];
    xLabel = '总轮数对数 ln(N)';
    yLabel = '完成质量 Q_task';
    titleEl.textContent = `任务完成质量 vs 轮数分布（n = ${regObj.n}）`;
    formulaEl.textContent = `Q_task = ${regObj.intercept} ${regObj.slope >= 0 ? '+' : ''}${regObj.slope}·ln(N)  ·  R² = ${regObj.r2}`;
  } else if (currentRegMode === 'latency') {
    regObj = currentData.regressions.turn_latency_vs_out;
    pts = regObj.points || [];
    const mb = regObj.mult_beta || [0, 0, 0];
    xLabel = '单步输出 (k Tokens)';
    yLabel = '单步推理耗时 (秒)';
    titleEl.textContent = `单步推理延迟回归（n = ${regObj.n} 步）`;
    formulaEl.textContent = `t = ${mb[0]}s + ${mb[1]}s·Out_k + ${mb[2]}s·Ctx_100k  ·  R² = ${regObj.mult_r2}`;
  } else {
    const sig = currentData.regressions.sigmoid_probability;
    pts = sig.points || [];
    xLabel = '总轮数对数 ln(N)';
    yLabel = '高性价比概率 P_CE (%)';
    titleEl.textContent = `窗口切分临界曲线（建议切分点 ≈ ${sig.n_crit_50} 轮）`;
    formulaEl.textContent = `分类准确率 ${sig.accuracy}%  ·  N_50% = ${sig.n_crit_50} 轮`;
  }

  if (!pts.length && currentRegMode !== 'phase') {
    svg.innerHTML = `<rect x="0" y="0" width="${W}" height="${H}" fill="${cBg}" rx="6"/><text x="450" y="195" text-anchor="middle" fill="${cAxis}">样本不足</text>`;
    return;
  }

  let minX, maxX, minY, maxY;
  if (currentRegMode === 'phase') {
    minX = -45; maxX = 70;
    minY = -55; maxY = Math.max(185, ...(pts.map((p) => p.y)), 160);
  } else {
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    minX = Math.min(...xs); maxX = Math.max(...xs);
    minY = currentRegMode === 'sigmoid' ? -4 : Math.min(...ys);
    maxY = currentRegMode === 'sigmoid' ? 104 : Math.max(...ys);
    if (maxX - minX < 1e-3) { minX -= 1; maxX += 1; }
    if (maxY - minY < 1e-3) { minY -= 1; maxY += 1; }
    const dx = (maxX - minX) * 0.06, dy = (maxY - minY) * 0.08;
    minX -= dx; maxX += dx; minY -= dy; maxY += dy;
  }

  const sx = (v) => pad.l + ((v - minX) / (maxX - minX)) * plotW;
  const sy = (v) => pad.t + plotH - ((v - minY) / (maxY - minY)) * plotH;

  let out = `<defs><clipPath id="plotClip"><rect x="${pad.l}" y="${pad.t}" width="${plotW}" height="${plotH}"/></clipPath></defs>`;
  out += `<rect x="0" y="0" width="${W}" height="${H}" fill="${cBg}" rx="6"/>`;

  for (let i = 0; i <= 5; i++) {
    const xv = minX + (maxX - minX) * (i / 5);
    const px = sx(xv);
    const xTxt = currentRegMode === 'phase' ? `${xv >= 0 ? '+' : ''}${Math.round(xv)}%` : xv.toFixed(1);
    out += `<line x1="${px}" y1="${pad.t}" x2="${px}" y2="${pad.t + plotH}" stroke="${cGrid}" stroke-width="1"/>`;
    out += `<text x="${px}" y="${H - 22}" text-anchor="middle" fill="${cAxis}" font-size="11">${xTxt}</text>`;

    const yv = minY + (maxY - minY) * (i / 5);
    const py = sy(yv);
    const yTxt = currentRegMode === 'phase' ? `${yv >= 0 ? '+' : ''}${Math.round(yv)}%` : yv.toFixed(currentRegMode === 'sigmoid' ? 0 : 1);
    out += `<line x1="${pad.l}" y1="${py}" x2="${pad.l + plotW}" y2="${py}" stroke="${cGrid}" stroke-width="1"/>`;
    out += `<text x="${pad.l - 8}" y="${py + 4}" text-anchor="end" fill="${cAxis}" font-size="11">${yTxt}</text>`;
  }

  out += `<rect x="${pad.l}" y="${pad.t}" width="${plotW}" height="${plotH}" fill="none" stroke="${cBorder}" stroke-width="1"/>`;
  out += `<text x="${pad.l + plotW / 2}" y="${H - 5}" text-anchor="middle" fill="${cAxis}" font-size="11.5">${escapeHtml(xLabel)}</text>`;
  out += `<text x="16" y="${pad.t + plotH / 2}" text-anchor="middle" fill="${cAxis}" font-size="11.5" transform="rotate(-90 16 ${pad.t + plotH / 2})">${escapeHtml(yLabel)}</text>`;

  out += `<g clip-path="url(#plotClip)">`;
  if (currentRegMode === 'phase') {
    const tc = currentData.regressions.burn_vs_speed_phase?.theory_curves || [];
    out += `<line x1="${sx(0)}" y1="${pad.t}" x2="${sx(0)}" y2="${pad.t + plotH}" stroke="${cBorder}" stroke-dasharray="4 4"/>`;
    out += `<line x1="${pad.l}" y1="${sy(0)}" x2="${pad.l + plotW}" y2="${sy(0)}" stroke="${cBorder}" stroke-dasharray="4 4"/>`;
    if (tc.length >= 2) {
      const nPoly = tc.map((c) => `${sx(c.s_pct).toFixed(1)},${sy(c.neutral_burn_pct).toFixed(1)}`).join(' ');
      const aPoly = tc.map((c) => `${sx(c.s_pct).toFixed(1)},${sy(c.aer15_burn_pct).toFixed(1)}`).join(' ');
      out += `<polyline points="${nPoly}" fill="none" stroke="${cGood}" stroke-width="2"/>`;
      out += `<polyline points="${aPoly}" fill="none" stroke="${cBad}" stroke-width="1.8" stroke-dasharray="5 4"/>`;
    }
  }

  if (currentRegMode === 'sigmoid') {
    const sig = currentData.regressions.sigmoid_probability;
    if (sig.curve?.length >= 2) {
      const cleanPoly = sig.curve.map((c) => `${sx(c.lnN).toFixed(1)},${sy(c.p_clean).toFixed(1)}`).join(' ');
      out += `<polyline points="${cleanPoly}" fill="none" stroke="${cLine}" stroke-width="2.2"/>`;
    }
  }

  if (regObj.band && regObj.band.length >= 2) {
    const upper = regObj.band.map((b) => `${sx(b.x).toFixed(1)},${sy(b.hi).toFixed(1)}`).join(' ');
    const lower = [...regObj.band].reverse().map((b) => `${sx(b.x).toFixed(1)},${sy(b.lo).toFixed(1)}`).join(' ');
    out += `<polygon points="${upper} ${lower}" fill="${cBand}" />`;
    const b0 = regObj.band[0], bL = regObj.band[regObj.band.length - 1];
    out += `<line x1="${sx(b0.x)}" y1="${sy(b0.y)}" x2="${sx(bL.x)}" y2="${sy(bL.y)}" stroke="${cLine}" stroke-width="2"/>`;
  }

  pts.forEach((pt, idx) => {
    const cx = sx(pt.x), cy = sy(pt.y);
    let fill = PLATFORM_COLORS[pt.platform] || cLine;
    let r = pt.is_sub ? 3.5 : 5;
    if (currentRegMode === 'phase') {
      fill = pt.bad ? cBad : cGood;
      r = 6;
    }
    out += `<circle class="pt-dot" data-idx="${idx}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="${fill}" fill-opacity="0.85" style="cursor:pointer"/>`;
    if (currentRegMode === 'phase' && idx < 7) {
      const rawLbl = String(pt.name || '');
      const shortLbl = rawLbl.length > 15 ? `${rawLbl.slice(0, 14)}…` : rawLbl;
      out += `<text x="${(cx + 8).toFixed(1)}" y="${(cy + 4).toFixed(1)}" fill="${cTitleInk}" font-size="11" font-weight="500">${escapeHtml(shortLbl)}</text>`;
    }
  });

  out += `</g>`;
  svg.innerHTML = out;

  svg.querySelectorAll('.pt-dot').forEach((circle) => {
    circle.addEventListener('mouseenter', (ev) => {
      const pt = pts[Number(circle.getAttribute('data-idx'))];
      if (!pt) return;
      if (currentRegMode === 'phase') {
        tooltip.innerHTML = `
          <div class="tip-title">${escapeHtml(pt.name)} <span class="mono" style="color:var(--fg-muted)">#${escapeHtml(shortUid(pt.uid))}</span></div>
          <div class="tip-sub">${escapeHtml(pt.scope || '')}</div>
          <div>ΔQ: <strong>${pt.dq >= 0 ? '+' : ''}${pt.dq}</strong> · 省时: <strong>${pt.x}%</strong> · 功率: <strong>${pt.y >= 0 ? '+' : ''}${pt.y}%</strong></div>
        `;
      } else {
        tooltip.innerHTML = `
          <div class="tip-title">${escapeHtml(pt.name || pt.title)} <span class="mono" style="color:var(--fg-muted)">#${escapeHtml(shortUid(pt.uid))}</span></div>
          <div class="tip-sub">${escapeHtml(PLATFORM_LABELS[pt.platform] || pt.platform)}</div>
          <div>数值: (${pt.x}, ${pt.y})</div>
        `;
      }
      tooltip.classList.remove('hidden');
      const rect = svg.parentElement.getBoundingClientRect();
      tooltip.style.left = `${Math.min(rect.width - 290, Math.max(8, ev.clientX - rect.left + 12))}px`;
      tooltip.style.top = `${Math.max(8, ev.clientY - rect.top - 20)}px`;
    });
    circle.addEventListener('mouseleave', () => tooltip.classList.add('hidden'));
    circle.addEventListener('click', () => {
      const pt = pts[Number(circle.getAttribute('data-idx'))];
      if (pt?.uid && pt.uid.includes(':')) openContextDrawer(pt.uid, false);
    });
  });
}

function exportCurrentChart(format = 'png') {
  const svgEl = document.getElementById('regSvg');
  if (!svgEl) return;
  let svgStr = new XMLSerializer().serializeToString(svgEl);
  if (!svgStr.includes('xmlns=')) svgStr = svgStr.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  if (format === 'svg') {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }));
    a.download = `qtc_${currentRegMode}_${stamp}.svg`;
    a.click();
    return;
  }
  const img = new Image();
  const url = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }));
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1800; canvas.height = 780;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = isDarkTheme() ? '#13151a' : '#fafafa';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(url);
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `qtc_${currentRegMode}_${stamp}.png`;
    a.click();
  };
  img.src = url;
}

/* ================= 极简版「单对话监测侧栏」 ================= */
function formatTimeHm(sec = 0) {
  if (!sec) return '';
  try { return new Date(sec * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }); }
  catch { return ''; }
}

async function openContextDrawer(sessionUid, silentRefresh = false) {
  if (!sessionUid) return;
  activeCtxUid = sessionUid;
  const overlay = document.getElementById('ctxDrawerOverlay');
  const bodyEl = document.getElementById('ctxDrawerBody');
  overlay.classList.remove('hidden');
  if (!silentRefresh) {
    ctxOnlyQa = true;
    ctxSearchKw = '';
    bodyEl.innerHTML = `<div style="padding:32px;text-align:center;color:var(--fg-muted)">正在读取对话数据…</div>`;
  }
  const res = await callBackend('context', { session_uid: sessionUid });
  if (activeCtxUid !== sessionUid) return;
  if (!res?.ok) {
    bodyEl.innerHTML = `<div style="padding:32px;text-align:center;color:var(--bad)">读取失败: ${escapeHtml(res?.error || '')}</div>`;
    return;
  }
  currentCtxData = res;
  renderSimpleDrawer(res, silentRefresh);
}

function closeContextDrawer() {
  activeCtxUid = null;
  document.getElementById('ctxDrawerOverlay')?.classList.add('hidden');
}

function renderSimpleCtxSparkline(res) {
  const svg = document.getElementById('simpleCtxSvg');
  if (!svg) return;
  const pts = res.trajectory || [];
  const W = 540, H = 96;
  const pad = { l: 42, r: 12, t: 10, b: 20 };
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const dark = isDarkTheme();
  const cAxis = dark ? '#71717a' : '#71717a';
  const cLine = dark ? '#60a5fa' : '#2563eb';
  const cGrid = dark ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.06)';

  if (pts.length < 2) {
    svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="${cAxis}" font-size="11.5">单轮上下文 ${res.session.current_ctx_k}k Tokens</text>`;
    return;
  }

  const minT = pts[0].turn, maxT = pts[pts.length - 1].turn;
  const maxK = Math.max(50, ...pts.map((p) => p.ctx_k)) * 1.08;
  const sx = (t) => pad.l + ((t - minT) / Math.max(1, maxT - minT)) * pw;
  const sy = (k) => pad.t + ph - (k / maxK) * ph;

  let out = '';
  out += `<line x1="${pad.l}" y1="${pad.t}" x2="${W - pad.r}" y2="${pad.t}" stroke="${cGrid}"/>`;
  out += `<line x1="${pad.l}" y1="${pad.t + ph}" x2="${W - pad.r}" y2="${pad.t + ph}" stroke="${cGrid}"/>`;
  out += `<text x="${pad.l - 6}" y="${pad.t + 8}" text-anchor="end" fill="${cAxis}" font-size="10">${Math.round(maxK)}k</text>`;
  out += `<text x="${pad.l - 6}" y="${pad.t + ph}" text-anchor="end" fill="${cAxis}" font-size="10">0k</text>`;

  for (const cp of (res.hotspots?.compactions || [])) {
    const px = sx(Math.max(minT, cp.after_turn));
    out += `<line x1="${px}" y1="${pad.t}" x2="${px}" y2="${pad.t + ph}" stroke="#ef4444" stroke-dasharray="3 3"/>`;
  }

  const poly = pts.map((p) => `${sx(p.turn).toFixed(1)},${sy(p.ctx_k).toFixed(1)}`).join(' ');
  out += `<polyline points="${poly}" fill="none" stroke="${cLine}" stroke-width="1.8"/>`;
  out += `<text x="${pad.l}" y="${H - 4}" fill="${cAxis}" font-size="10">第 ${minT} 轮</text>`;
  out += `<text x="${W - pad.r}" y="${H - 4}" text-anchor="end" fill="${cAxis}" font-size="10">第 ${maxT} 轮</text>`;
  svg.innerHTML = out;
}

function renderSimpleMessages() {
  const listEl = document.getElementById('simpleMsgList');
  if (!listEl || !currentCtxData) return;
  const kw = ctxSearchKw.trim().toLowerCase();

  const items = (currentCtxData.timeline || []).filter((it) => {
    if (ctxOnlyQa && it.kind === 'assistant' && !it.text) return false;
    if (!kw) return true;
    return `${it.text || ''} ${(it.tools || []).map((t) => `${t.name} ${t.target}`).join(' ')}`.toLowerCase().includes(kw);
  });

  if (!items.length) {
    listEl.innerHTML = `<div style="padding:18px;text-align:center;color:var(--fg-muted)">无匹配内容（可切换“全部步骤”查看纯工具轮次）</div>`;
    return;
  }

  listEl.innerHTML = items.map((it) => {
    if (it.kind === 'user') {
      return `
        <div class="msg-item user">
          <div class="msg-top"><span class="msg-role">提问</span><span>${formatTimeHm(it.ts)}</span></div>
          <div class="msg-text">${escapeHtml(it.text)}</div>
        </div>
      `;
    }
    if (it.kind === 'compaction') {
      return `<div class="msg-item compact">上下文自动压缩：${it.before_k}k → ${it.after_k}k</div>`;
    }
    const toolLine = (it.tools || []).map((t) => `${t.name}${t.target ? `(${t.target})` : ''}`).join(' · ');
    return `
      <div class="msg-item">
        <div class="msg-top">
          <span><span class="msg-role">回复 · 第 ${it.turn} 轮</span> <span class="mono" style="margin-left:4px">${escapeHtml((it.model || '').slice(0, 22))}</span></span>
          <span>Ctx ${it.ctx_k}k · 输出 ${it.out_k}k</span>
        </div>
        ${it.text ? `<div class="msg-text">${escapeHtml(it.text)}</div>` : ''}
        ${toolLine ? `<div class="msg-tools-line">${escapeHtml(toolLine)}</div>` : ''}
      </div>
    `;
  }).join('');
}

function renderSimpleDrawer(res, silentRefresh = false) {
  const s = res.session;
  const bodyEl = document.getElementById('ctxDrawerBody');
  const prevScroll = silentRefresh ? bodyEl.scrollTop : 0;

  document.getElementById('ctxDrawerTitle').textContent = s.display_name || '对话详情';

  const metaBits = [
    `<span class="tag">${escapeHtml(PLATFORM_LABELS[s.platform] || s.platform)}</span>`,
    `<span class="id-tag" data-copy-id="${escapeHtml(fullRawId(s.session_uid))}">#${escapeHtml(shortUid(s.session_uid))}</span>`,
  ];
  if (s.cwd) metaBits.push(`<span>${escapeHtml(s.cwd)}</span>`);
  if (s.parent_session) {
    metaBits.push(`<button class="link-btn" data-open-ctx="${escapeHtml(s.parent_session.session_uid)}">返回主对话</button>`);
  }
  document.getElementById('ctxDrawerMeta').innerHTML = metaBits.join('');

  const modelsHtml = (s.models_used && s.models_used.length)
    ? s.models_used.map((m) => `
        <div style="display:flex;justify-content:space-between;font-size:12px;padding:3px 0">
          <span class="mono">${escapeHtml(m.model_name)} <span style="color:var(--fg-muted)">(${m.turns}轮)</span></span>
          <span><strong>${fmtTokens(m.total_tokens)}</strong> <span style="color:var(--fg-muted)">· ${m.cost_u}U</span></span>
        </div>
      `).join('')
    : `<div style="font-size:12px;color:var(--fg-muted)">${escapeHtml(s.primary_model)} · ${fmtTokens(s.total_tokens)}</div>`;

  const subLinksHtml = (s.subagents && s.subagents.length)
    ? `<details class="d-section" style="padding:9px 14px">
        <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--fg-sec);user-select:none">关联子代理 (${s.subagents.length} 个，点击展开)</summary>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">
          ${s.subagents.slice(0, 12).map((c) => `<button class="btn sm" data-open-ctx="${escapeHtml(c.session_uid)}">#${escapeHtml(shortUid(c.session_uid))} · ${c.turns}轮 · ${c.max_ctx_k}k</button>`).join('')}
        </div>
      </details>`
    : '';

  bodyEl.innerHTML = `
    <div class="d-stats">
      <div class="d-stat">
        <div class="dl">当前上下文</div>
        <div class="dv">${s.current_ctx_k} k</div>
        <div class="ds">峰值 ${s.max_ctx_k}k${s.compactions ? ` · ${s.compactions}次压缩` : ''}</div>
      </div>
      <div class="d-stat">
        <div class="dl">本对话 Token</div>
        <div class="dv">${fmtTokens(s.total_tokens)}</div>
        <div class="ds">输出 ${fmtTokens(s.output_tokens)}</div>
      </div>
      <div class="d-stat">
        <div class="dl">耗时 / 额度</div>
        <div class="dv">${s.exec_min} m</div>
        <div class="ds">${s.cost_u} U · ${s.burn_uh} U/h</div>
      </div>
      <div class="d-stat">
        <div class="dl">完成质量</div>
        <div class="dv">${ctxBlindHideScore ? '双盲隐藏' : `${s.Q_final} 分`}</div>
        <div class="ds">${ctxBlindHideScore ? '打分后揭晓客观分' : escapeHtml(s.q_tier_label)}</div>
      </div>
    </div>

    <div class="d-section">
      <div class="d-sec-title"><span>模型 Token 构成</span><span>输入 ${fmtTokens(s.input_tokens)} · 缓存 ${fmtTokens(s.cache_read_tokens)}</span></div>
      ${modelsHtml}
    </div>

    <div class="d-section">
      <div class="d-sec-title"><span>上下文变化趋势 (${s.planner_turns} 轮)</span><span>红虚线 = 压缩点</span></div>
      <svg id="simpleCtxSvg" viewBox="0 0 540 96" style="width:100%;height:auto;display:block"></svg>
    </div>

    ${subLinksHtml}

    <div class="d-section">
      <div class="d-sec-title" style="margin-bottom:10px">
        <span>对话记录</span>
        <div class="filter-row">
          <div class="seg" id="simpleQaToggle">
            <button class="seg-item ${ctxOnlyQa ? 'active' : ''}" data-qa="1">仅看问答</button>
            <button class="seg-item ${!ctxOnlyQa ? 'active' : ''}" data-qa="0">全部步骤</button>
          </div>
          <input type="text" id="simpleCtxSearch" value="${escapeHtml(ctxSearchKw)}" placeholder="搜索内容…" style="width:135px;padding:3px 7px;font-size:12px" />
        </div>
      </div>
      <div id="simpleMsgList" class="msg-list"></div>
    </div>
  `;

  renderSimpleCtxSparkline(res);
  renderSimpleMessages();

  bodyEl.querySelectorAll('#simpleQaToggle .seg-item').forEach((b) => {
    b.addEventListener('click', () => {
      ctxOnlyQa = b.dataset.qa === '1';
      bodyEl.querySelectorAll('#simpleQaToggle .seg-item').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      renderSimpleMessages();
    });
  });
  bodyEl.querySelector('#simpleCtxSearch')?.addEventListener('input', (e) => {
    ctxSearchKw = e.target.value || '';
    renderSimpleMessages();
  });

  if (silentRefresh && prevScroll > 0) bodyEl.scrollTop = prevScroll;
}

async function updateSimulator() {
  const turns = Number(document.getElementById('simTurns').value);
  const modelMult = Number(document.getElementById('simModel').value);
  const tools = Number(document.getElementById('simTools').value);
  const ctx = Number(document.getElementById('simCtx').value);
  const subs = Number(document.getElementById('simSubs').value);
  const [subMultStr, dupStr] = document.getElementById('simSubMode').value.split('|');

  document.getElementById('lblSimTurns').textContent = String(turns);
  document.getElementById('lblSimModel').textContent = `${modelMult}x`;
  document.getElementById('lblSimTools').textContent = String(tools);
  document.getElementById('lblSimCtx').textContent = `${ctx}k`;
  document.getElementById('lblSimSubs').textContent = String(subs);

  const res = await callBackend('simulate', {
    turns, model_mult: modelMult, tools_per_turn: tools, avg_ctx_k: ctx,
    sub_count: subs, sub_mult: Number(subMultStr), sub_dup_read: dupStr === '1',
  });

  document.getElementById('simResultBar').innerHTML = `
    <div><span style="color:var(--fg-muted)">预估质量:</span> <strong>${res.pred_Q} 分</strong> (ΔQ ${res.delta_Q >= 0 ? '+' : ''}${res.delta_Q})</div>
    <div><span style="color:var(--fg-muted)">预估耗时:</span> <strong>${res.pred_T_min}m</strong> (省时 ${res.time_saved_pct >= 0 ? '+' : ''}${res.time_saved_pct}%)</div>
    <div><span style="color:var(--fg-muted)">预估功率:</span> <strong>${res.pred_burn_uh} U/h</strong> (${res.burn_surge_pct >= 0 ? '+' : ''}${res.burn_surge_pct}%)</div>
    <div><span style="color:var(--fg-muted)">预估总额:</span> <strong>${res.pred_C_units} U</strong> (合算率 ${res.prob_ce_pct}%)</div>
  `;
}

const BLIND_TIERS = [
  { tier: 1, score: 35, title: '1 · 失败叫停 (35)', desc: '未完成目标或方向错误弃用' },
  { tier: 2, score: 55, title: '2 · 有瑕返工 (55)', desc: '存在明显遗漏或多次纠偏' },
  { tier: 3, score: 72, title: '3 · 基本达标 (72)', desc: '完成核心需求，中规中矩' },
  { tier: 4, score: 85, title: '4 · 优质完成 (85)', desc: '验证顺畅，直接采纳落地' },
  { tier: 5, score: 95, title: '5 · 卓越闭环 (95)', desc: '一次高质量对齐，超出预期' },
];

function renderNStarCurveSvg(os) {
  const svg = document.getElementById('nStarSvg');
  if (!svg || !os?.renewal_curve?.length) return;
  const pts = os.renewal_curve;
  const W = 520, H = 220;
  const pad = { l: 48, r: 16, t: 16, b: 30 };
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const dark = isDarkTheme();
  const cBg = dark ? '#111318' : '#fafafa';
  const cGrid = dark ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.06)';
  const cAxis = '#71717a';
  const cQtc = dark ? '#60a5fa' : '#2563eb';
  const cTok = dark ? '#a1a1aa' : '#71717a';
  const cIrls = '#ef4444';
  const cOpt = '#10b981';

  const xs = pts.map((p) => p.N);
  const ys = pts.flatMap((p) => [p.avg_tok_cost_u, p.avg_qtc_cost_u]);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys) * 0.94, maxY = Math.min(Math.max(...ys), minY * 2.25);

  const sx = (v) => pad.l + ((v - minX) / (maxX - minX)) * pw;
  const sy = (v) => pad.t + ph - ((Math.min(maxY, Math.max(minY, v)) - minY) / Math.max(1e-6, maxY - minY)) * ph;

  let out = `<rect x="0" y="0" width="${W}" height="${H}" fill="${cBg}" rx="6"/>`;
  for (let i = 0; i <= 3; i++) {
    const yv = minY + ((maxY - minY) * i) / 3;
    const py = sy(yv);
    out += `<line x1="${pad.l}" y1="${py}" x2="${pad.l + pw}" y2="${py}" stroke="${cGrid}"/>`;
    out += `<text x="${pad.l - 6}" y="${py + 3}" text-anchor="end" fill="${cAxis}" font-size="10">${yv.toFixed(3)}U</text>`;
  }
  for (const nx of [15, 30, 48, 75, 110, 140]) {
    if (nx >= minX && nx <= maxX) {
      out += `<text x="${sx(nx)}" y="${H - 8}" text-anchor="middle" fill="${cAxis}" font-size="10">${nx}轮</text>`;
    }
  }

  const polyTok = pts.map((p) => `${sx(p.N).toFixed(1)},${sy(p.avg_tok_cost_u).toFixed(1)}`).join(' ');
  const polyQtc = pts.map((p) => `${sx(p.N).toFixed(1)},${sy(p.avg_qtc_cost_u).toFixed(1)}`).join(' ');
  out += `<polyline points="${polyTok}" fill="none" stroke="${cTok}" stroke-width="1.5" stroke-dasharray="4 3"/>`;
  out += `<polyline points="${polyQtc}" fill="none" stroke="${cQtc}" stroke-width="2.2"/>`;

  // 标注理论联合最优解 N*_QTC 与独立在线 IRLS 生死线 N_50%
  const xOpt = sx(os.n_star_qtc);
  const xIrls = sx(os.irls_n_crit_50);
  out += `<line x1="${xOpt}" y1="${pad.t}" x2="${xOpt}" y2="${pad.t + ph}" stroke="${cOpt}" stroke-width="1.8"/>`;
  out += `<line x1="${xIrls}" y1="${pad.t}" x2="${xIrls}" y2="${pad.t + ph}" stroke="${cIrls}" stroke-width="1.6" stroke-dasharray="3 3"/>`;
  out += `<text x="${xOpt - 4}" y="${pad.t + 12}" text-anchor="end" fill="${cOpt}" font-size="10.5" font-weight="600">理论 N*=${os.n_star_qtc}</text>`;
  out += `<text x="${xIrls + 5}" y="${pad.t + 24}" text-anchor="start" fill="${cIrls}" font-size="10.5" font-weight="600">IRLS=${os.irls_n_crit_50}</text>`;
  svg.innerHTML = out;
}

async function submitBlindScore(uid, tier, score) {
  if (!uid) return;
  const plat = document.getElementById('platformFilter')?.value || 'all';
  editingBlindUid = '';
  const updated = await callBackend('blind-rate', {
    session_uid: uid,
    blind_tier: tier,
    blind_score: score,
    platform: plat,
  });
  if (updated?.kpis) {
    renderAll(updated);
    showStatus(`已记录双盲评分: ${score} 分（系统客观分已在右侧对照表解锁）`, 2200);
  }
}

function renderResearchTab(data) {
  const rc = data.research_calibration;
  if (!rc) return;
  const os = rc.optimal_stopping || {};
  const dbInfo = rc.double_blind || {};

  const pill = document.getElementById('blindCountPill');
  if (pill) pill.textContent = `${dbInfo.rated_count || 0}/${dbInfo.target_pool_size || 0}`;

  const cardsEl = document.getElementById('nStarProofCards');
  if (cardsEl) {
    cardsEl.innerHTML = `
      <div class="stat-card">
        <div class="s-label">实测每步上下文膨胀 δ̄L</div>
        <div class="s-val">${os.delta_l_trimmed_k} k/轮</div>
        <div class="s-sub">基于 ${os.delta_transitions_count} 次真实连续步进</div>
      </div>
      <div class="stat-card">
        <div class="s-label">实测切窗重置总成本 C_reset</div>
        <div class="s-val">${os.c_reset_tok_u} U</div>
        <div class="s-sub">含时间机会成本 C_QTC = ${os.c_reset_qtc_u} U</div>
      </div>
      <div class="stat-card">
        <div class="s-label">理论闭合最优解 N*_QTC</div>
        <div class="s-val">${os.n_star_qtc} 轮</div>
        <div class="s-sub">纯 Token 成本极小点 N*_cost = ${os.n_star_cost} 轮</div>
      </div>
      <div class="stat-card">
        <div class="s-label">独立在线 IRLS 生死线 N_50%</div>
        <div class="s-val">${os.irls_n_crit_50} 轮</div>
        <div class="s-sub">理论 vs 经验回归偏差仅 <strong>${os.agreement_error_pct}%</strong></div>
      </div>
      <div class="stat-card">
        <div class="s-label">双盲校准 Spearman ρ</div>
        <div class="s-val">${dbInfo.summary_stats?.spearman_rho !== null && dbInfo.summary_stats?.spearman_rho !== undefined ? dbInfo.summary_stats.spearman_rho : '待盲评'}</div>
        <div class="s-sub">${dbInfo.rated_count >= 4 ? `p = ${dbInfo.summary_stats.p_value} (n=${dbInfo.rated_count})` : `已评 ${dbInfo.rated_count} 条（满 4 条解锁显著性）`}</div>
      </div>
    `;
  }

  renderNStarCurveSvg(os);

  const tierBody = document.querySelector('#tierScheduleTable tbody');
  if (tierBody) {
    tierBody.innerHTML = (os.tier_schedule || []).map((t) => `
      <tr>
        <td><strong>${escapeHtml(t.tier)}</strong></td>
        <td class="num">${t.delta_l_k}k</td>
        <td class="num">${t.c_reset_u} U</td>
        <td class="num">${t.n_star_cost} 轮</td>
        <td class="num"><strong>${t.n_star_qtc} 轮</strong></td>
        <td class="num"><strong>p* ≤ ${t.p_star}</strong></td>
      </tr>
    `).join('');
  }

  const progEl = document.getElementById('blindProgressText');
  if (progEl) {
    progEl.textContent = `（已盲评 ${dbInfo.rated_count || 0} / ${dbInfo.target_pool_size || 0} 条 · 剩余 ${dbInfo.unrated_count || 0} 条待评）`;
  }

  const queue = dbInfo.queue || [];
  const unratedList = queue.filter((q) => !q.is_rated);
  let targetItem = editingBlindUid ? queue.find((q) => q.session_uid === editingBlindUid) : null;
  if (!targetItem && unratedList.length > 0) {
    currentBlindCursor = ((currentBlindCursor % unratedList.length) + unratedList.length) % unratedList.length;
    targetItem = unratedList[currentBlindCursor];
  }

  const stageEl = document.getElementById('blindRaterStage');
  if (stageEl) {
    if (!targetItem) {
      stageEl.innerHTML = `<div style="text-align:center;padding:18px;color:var(--good);font-weight:600">已完成当前样本池全部 ${dbInfo.rated_count} 条双盲真值打分！可点击下方已评列表任意行重新修订，或导出 JSON 报告直接用于论文统计表。</div>`;
    } else {
      const dtStr = targetItem.ended_at ? new Date(targetItem.ended_at * 1000).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      stageEl.innerHTML = `
        <div class="blind-title-row">
          <div>
            <div class="blind-title">${escapeHtml(targetItem.display_name)} <span class="id-tag">#${escapeHtml(shortUid(targetItem.session_uid))}</span></div>
            <div class="sub-line">
              <span class="tag">${escapeHtml(PLATFORM_LABELS[targetItem.platform] || targetItem.platform)}</span>
              <span class="mono" style="margin-left:6px">${escapeHtml(targetItem.primary_model)}</span>
              ${dtStr ? `<span style="margin-left:8px">${escapeHtml(dtStr)}</span>` : ''}
              <span style="margin-left:8px">${targetItem.root_turns} 轮${targetItem.sub_count ? ` (+${targetItem.sub_count} 子代理)` : ''} · ${targetItem.T_min}m · ${targetItem.C_units} U</span>
              ${targetItem.cwd ? `<span style="margin-left:8px">${escapeHtml(targetItem.cwd)}</span>` : ''}
            </div>
          </div>
          <button class="btn sm" data-open-ctx="${escapeHtml(targetItem.session_uid)}" data-blind-ctx="1">查看对话问答记录（盲评隐去分数）</button>
        </div>
        <div class="blind-prompt-box"><strong>任务首句记录：</strong>${escapeHtml(targetItem.prompt_preview || '（无首句摘要，可点击右上角查看完整问答记录）')}</div>
        <div class="blind-tiers">
          ${BLIND_TIERS.map((bt) => `
            <button class="blind-tier-btn ${targetItem.blind_tier === bt.tier ? 'selected' : ''}" data-blind-uid="${escapeHtml(targetItem.session_uid)}" data-blind-tier="${bt.tier}" data-blind-score="${bt.score}">
              <span class="bt-top">${escapeHtml(bt.title)}</span>
              <span class="bt-sub">${escapeHtml(bt.desc)}</span>
            </button>
          `).join('')}
        </div>
        <div class="filter-row" style="justify-content:space-between">
          <span style="font-size:11.5px;color:var(--fg-muted)">提示：停留在本页时可直接按键盘数字键 <strong>1 ~ 5</strong> 极速完成当前盲评并自动跳至下一条。</span>
          <div class="filter-row">
            <span style="font-size:12px;color:var(--fg-sec)">自定义百分制真值:</span>
            <input type="number" id="customBlindScoreInp" class="q-inp" min="0" max="100" step="1" value="${targetItem.blind_score ?? 80}" />
            <button class="btn sm primary" id="btnSubmitCustomBlind" data-blind-uid="${escapeHtml(targetItem.session_uid)}">提交真值</button>
          </div>
        </div>
      `;

      stageEl.querySelectorAll('.blind-tier-btn').forEach((b) => {
        b.addEventListener('click', () => {
          submitBlindScore(b.dataset.blindUid, Number(b.dataset.blindTier), Number(b.dataset.blindScore));
        });
      });
      stageEl.querySelector('#btnSubmitCustomBlind')?.addEventListener('click', (ev) => {
        const val = Math.max(0, Math.min(100, Number(document.getElementById('customBlindScoreInp')?.value || 80)));
        const tr = val >= 90 ? 5 : val >= 80 ? 4 : val >= 66 ? 3 : val >= 48 ? 2 : 1;
        submitBlindScore(ev.currentTarget.dataset.blindUid, tr, val);
      });
    }
  }

  const abBody = document.querySelector('#ablationTable tbody');
  if (abBody) {
    abBody.innerHTML = (dbInfo.ablation_table || []).map((r) => {
      const hasStat = r.spearman_rho !== null && r.spearman_rho !== undefined;
      const dCls = r.delta_rho < -0.02 ? 'text-bad' : '';
      return `
        <tr>
          <td><strong>${escapeHtml(r.label)}</strong></td>
          <td class="num"><strong>${hasStat ? r.spearman_rho : '—'}</strong></td>
          <td class="num ${dCls}">${hasStat && r.key !== 'full' ? (r.delta_rho >= 0 ? `+${r.delta_rho}` : r.delta_rho) : '基准'}</td>
          <td class="num">${hasStat ? r.pearson_r : '—'}</td>
          <td class="num">${hasStat ? `${r.mae} 分` : '—'}</td>
          <td class="num mono">${hasStat ? r.p_value : 'n < 4'}</td>
        </tr>
      `;
    }).join('');
  }

  const revBody = document.querySelector('#blindRevealedTable tbody');
  if (revBody) {
    const ratedItems = queue.filter((q) => q.is_rated);
    revBody.innerHTML = ratedItems.length
      ? ratedItems.map((q) => {
          const diff = Number(((q.revealed_q_objective ?? 62) - (q.blind_score ?? 62)).toFixed(1));
          return `
            <tr class="clickable-row" data-edit-blind="${escapeHtml(q.session_uid)}" title="点击重新修改此条真值评分">
              <td><strong>${escapeHtml(q.display_name)}</strong> <span class="id-tag">#${escapeHtml(shortUid(q.session_uid))}</span></td>
              <td class="num"><strong>${q.blind_score} 分</strong></td>
              <td class="num">${q.revealed_q_objective} 分</td>
              <td class="num ${Math.abs(diff) > 15 ? 'text-warn' : ''}">${diff >= 0 ? `+${diff}` : diff}</td>
            </tr>
          `;
        }).join('')
      : `<tr><td colspan="4" style="text-align:center;color:var(--fg-muted);padding:18px">尚无已盲评记录，在上方卡片点击 1~5 即可开始校准</td></tr>`;
  }
}

function renderAll(data) {
  if (!data?.kpis) return;
  currentData = data;
  if (data.realtime_meta?.version) currentDataVersion = data.realtime_meta.version;
  renderLivePulseStrip(data);
  renderTokenOverviewStrip(data);
  renderOverviewTab(data);
  renderSamplesTable(data);
  buildCustomComparatorPool(data);
  renderCounterfactualTable(data);
  renderRegressionChart();
  renderResearchTab(data);
}

function startRealtimeStreams() {
  if (useHttpFallback) {
    if (sseConnection) sseConnection.close();
    sseConnection = new EventSource('/api/events');
    sseConnection.addEventListener('update', async (ev) => {
      try {
        const msg = JSON.parse(ev.data || '{}');
        if (msg.version && msg.version > currentDataVersion) {
          const plat = document.getElementById('platformFilter').value;
          const fresh = await callBackend('dashboard', { platform: plat });
          renderAll(fresh);
          updateSimulator();
          if (activeCtxUid) openContextDrawer(activeCtxUid, true);
        }
      } catch {}
    });
  } else if (mcpApp) {
    if (appPollTimer) clearInterval(appPollTimer);
    appPollTimer = setInterval(async () => {
      try {
        const ae = document.activeElement;
        if (ae && (ae.classList.contains('q-inp') || ae.id === 'simpleCtxSearch' || ae.tagName === 'SELECT')) return;
        const vInfo = await callBackend('version', {});
        if (vInfo?.version && vInfo.version > currentDataVersion) {
          const plat = document.getElementById('platformFilter').value;
          const fresh = await callBackend('dashboard', { platform: plat });
          renderAll(fresh);
          updateSimulator();
          if (activeCtxUid) openContextDrawer(activeCtxUid, true);
        }
      } catch {}
    }, 2200);
  }
}

function bindEvents() {
  document.addEventListener('click', (ev) => {
    const ctxEl = ev.target.closest('[data-open-ctx]');
    if (ctxEl?.dataset.openCtx) {
      ev.stopPropagation();
      ctxBlindHideScore = ctxEl.dataset.blindCtx === '1';
      openContextDrawer(ctxEl.dataset.openCtx, false);
      return;
    }
    const editBlindEl = ev.target.closest('[data-edit-blind]');
    if (editBlindEl?.dataset.editBlind) {
      editingBlindUid = editBlindEl.dataset.editBlind;
      if (currentData) renderResearchTab(currentData);
      return;
    }
    const copyEl = ev.target.closest('[data-copy-id]');
    if (copyEl?.dataset.copyId) {
      ev.stopPropagation();
      navigator.clipboard?.writeText(copyEl.dataset.copyId).catch(() => {});
      showStatus(`已复制: ${copyEl.dataset.copyId}`, 1800);
      return;
    }
    const pickEl = ev.target.closest('[data-pick-period]');
    if (pickEl?.dataset.pickPeriod) {
      ev.stopPropagation();
      selectPeriodForBreakdown(pickEl.dataset.pickPeriod, pickEl.dataset.scrollCard === '1');
    }
  });

  document.getElementById('btnTheme')?.addEventListener('click', () => {
    manualThemeOverride = isDarkTheme() ? 'light' : 'dark';
    applyEffectiveTheme();
  });

  document.getElementById('btnToggleAb')?.addEventListener('click', () => {
    document.getElementById('customAbBox')?.classList.toggle('hidden');
  });

  document.getElementById('btnCloseCtx')?.addEventListener('click', closeContextDrawer);
  document.getElementById('btnRefreshCtx')?.addEventListener('click', () => {
    if (activeCtxUid) openContextDrawer(activeCtxUid, false);
  });
  document.getElementById('ctxDrawerOverlay')?.addEventListener('click', (ev) => {
    if (ev.target.id === 'ctxDrawerOverlay') closeContextDrawer();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && activeCtxUid) {
      closeContextDrawer();
      return;
    }
    // 在「科研校准」标签页且未聚焦输入框、未打开抽屉时，支持数字键 1~5 极速盲评
    const ae = document.activeElement;
    const isInput = ae && (ae.tagName === 'INPUT' || ae.tagName === 'SELECT' || ae.tagName === 'TEXTAREA');
    const resPanel = document.getElementById('tab-research');
    if (!isInput && !activeCtxUid && resPanel?.classList.contains('active') && /^[1-5]$/.test(ev.key)) {
      const btn = document.querySelector(`#blindRaterStage .blind-tier-btn[data-blind-tier="${ev.key}"]`);
      if (btn) {
        ev.preventDefault();
        btn.click();
      }
    }
  });

  document.getElementById('btnBlindPrev')?.addEventListener('click', () => {
    editingBlindUid = '';
    currentBlindCursor--;
    if (currentData) renderResearchTab(currentData);
  });

  document.getElementById('btnBlindNext')?.addEventListener('click', () => {
    editingBlindUid = '';
    currentBlindCursor++;
    if (currentData) renderResearchTab(currentData);
  });

  document.getElementById('btnExportBlindJson')?.addEventListener('click', async () => {
    const r = await callBackend('export-blind', {});
    showStatus(`已导出科研验证报告: ${r.report_path} (含 ${r.rated_count} 条双盲真值)`, 3600);
  });

  document.querySelectorAll('.tabs .tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tabs .tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`tab-${btn.dataset.tab}`)?.classList.add('active');
      if (btn.dataset.tab === 'regression') renderRegressionChart();
      if (btn.dataset.tab === 'research' && currentData) renderResearchTab(currentData);
    });
  });

  document.querySelectorAll('#modelPeriodSeg .seg-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectPeriodForBreakdown(btn.dataset.mp, false);
    });
  });

  document.getElementById('customDayPicker')?.addEventListener('change', (e) => {
    if (e.target.value) selectPeriodForBreakdown(e.target.value, false);
  });

  document.querySelectorAll('#historyDimSeg .seg-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#historyDimSeg .seg-item').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentHistoryDim = btn.dataset.hd;
      if (currentData) renderOverviewTab(currentData);
    });
  });

  document.getElementById('sortSelect')?.addEventListener('change', (e) => {
    currentSortMode = e.target.value || 'recent';
    if (currentData) renderSamplesTable(currentData);
  });

  document.querySelectorAll('#projectsTable th.sortable').forEach((th) => {
    th.addEventListener('click', () => {
      const col = th.dataset.sortCol;
      if (col === 'ctx') {
        currentSortMode = currentSortMode === 'max_ctx_desc' ? 'cur_ctx_desc' : 'max_ctx_desc';
      } else if (col === 'tokens') {
        currentSortMode = currentSortMode === 'tokens_desc' ? 'recent' : 'tokens_desc';
      } else if (col === 'turns') {
        currentSortMode = currentSortMode === 'turns_desc' ? 'recent' : 'turns_desc';
      } else if (col === 'cost') {
        currentSortMode = currentSortMode === 'cost_desc' ? 'burn_desc' : 'cost_desc';
      } else if (col === 'quality') {
        currentSortMode = currentSortMode === 'q_desc' ? 'q_asc' : 'q_desc';
      } else {
        currentSortMode = 'recent';
      }
      if (currentData) renderSamplesTable(currentData);
    });
  });

  document.querySelectorAll('#regSelector .seg-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#regSelector .seg-item').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentRegMode = btn.dataset.reg;
      renderRegressionChart();
    });
  });

  document.getElementById('btnExportChartPng')?.addEventListener('click', () => exportCurrentChart('png'));
  document.getElementById('btnExportChartSvg')?.addEventListener('click', () => exportCurrentChart('svg'));

  document.getElementById('platformFilter')?.addEventListener('change', async (e) => {
    const plat = e.target.value;
    const d = await callBackend('dashboard', { platform: plat });
    if (currentModelPeriod === 'custom' && selectedCustomPeriodKey) {
      const detail = await callBackend('period-detail', { period_key: selectedCustomPeriodKey, platform: plat });
      if (detail?.ok) customPeriodDetailCache = detail;
    }
    renderAll(d);
  });

  document.getElementById('pairCategoryFilter')?.addEventListener('change', () => {
    if (currentData) renderCounterfactualTable(currentData);
  });

  ['cmpBaseSelect', 'cmpTargetSelect', 'cmpScaleInput'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', recomputeCustomPair);
    document.getElementById(id)?.addEventListener('input', recomputeCustomPair);
  });

  document.getElementById('btnSync')?.addEventListener('click', async () => {
    showStatus('正在同步最新数据…', 0);
    const plat = document.getElementById('platformFilter').value;
    const d = await callBackend('sync', { force: false, platform: plat });
    renderAll(d);
    updateSimulator();
    showStatus(`已同步完成 (${d.sync_info?.elapsed_ms || 0}ms)`);
  });

  document.getElementById('btnExport')?.addEventListener('click', async () => {
    const r = await callBackend('export', {});
    showStatus(`已导出 CSV: ${r.csv_path} (${r.row_count} 条)`);
  });

  document.getElementById('searchBox')?.addEventListener('input', () => {
    if (currentData) renderSamplesTable(currentData);
  });
  document.getElementById('roleFilter')?.addEventListener('change', () => {
    if (currentData) renderSamplesTable(currentData);
  });
  document.getElementById('tierFilter')?.addEventListener('change', () => {
    if (currentData) renderSamplesTable(currentData);
  });

  ['simTurns', 'simModel', 'simTools', 'simCtx', 'simSubs', 'simSubMode'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', updateSimulator);
    document.getElementById(id)?.addEventListener('change', updateSimulator);
  });
}

async function boot() {
  applyEffectiveTheme();
  bindEvents();
  const isStandaloneHttp = window.location.protocol.startsWith('http') && window.parent === window;
  if (isStandaloneHttp) {
    useHttpFallback = true;
    const d = await callBackend('dashboard', { platform: 'all' });
    renderAll(d);
    updateSimulator();
    startRealtimeStreams();
    return;
  }

  try {
    mcpApp = new App({ name: 'QTC Observatory', version: '2.0.0' }, {});
    mcpApp.ontoolresult = (result) => {
      if (result?.structuredContent?.kpis) renderAll(result.structuredContent);
    };
    mcpApp.onhostcontextchanged = (ctx) => {
      applyEffectiveTheme(ctx);
      if (currentData) renderRegressionChart();
    };
    await mcpApp.connect();
    applyEffectiveTheme(mcpApp.getHostContext());

    const initData = await callBackend('dashboard', { platform: 'all' });
    renderAll(initData);
    updateSimulator();
    startRealtimeStreams();
  } catch {
    useHttpFallback = true;
    const d = await callBackend('dashboard', { platform: 'all' });
    renderAll(d);
    updateSimulator();
    startRealtimeStreams();
  }
}

boot();
