import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  DEFAULT_SETTINGS,
  FIGURES_MODES,
  INDICATORS,
  VISIBILITIES,
  filterPools,
  measurePool,
  normalizeSettings,
} from './quota.mjs';
import { formatTokens, measureContext } from './context-metrics.mjs';

const POLL_MS = 60_000;
const TICK_MS = 15_000;

const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0-dev';
const app = new App({ name: 'Limit Pace', version: APP_VERSION }, {});

let snapshot = null;
let settingsOpen = false;
let refreshing = false;
let compacting = false;
let compactingConvId = '';
let compactWatchUntil = 0;
let compactWatchConvId = '';
let compactWatchInitialTokens = 0;
let compactWatchTimer = null;
let compactError = '';
let compactErrorTimer = null;
let rawOwnerConversationId = '';
let pendingPinnedRefresh = false;

const headerEl = document.getElementById('header-slot');
const settingsEl = document.getElementById('settings-slot');
const metricsEl = document.getElementById('metrics-slot');

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function updatedAgo(ts) {
  if (!ts) return 'Loading…';
  const mins = Math.round((Date.now() - ts) / 60_000);
  if (mins < 1) return 'Updated just now';
  if (mins < 60) return `Updated ${mins}m ago`;
  const hrs = Math.round(mins / 60);
  return `Updated ${hrs}h ago`;
}

function levelClass(level) {
  if (level === 'ahead') return 'danger';
  if (level === 'close') return 'warn';
  return 'ok';
}

function renderRingSvg(used, elapsed, level, tooltip, showTick = true) {
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const clampedUsed = Math.min(100, Math.max(0, used));
  const arc = (clampedUsed / 100) * circumference;
  const angle = (elapsed / 100) * 2 * Math.PI - Math.PI / 2;
  const pt = (r) =>
    `${(8 + r * Math.cos(angle)).toFixed(2)} ${(8 + r * Math.sin(angle)).toFixed(2)}`;
  const cls = levelClass(level);

  return (
    `<svg class="ring ${cls}" viewBox="0 0 16 16" width="16" height="16" role="img" aria-label="${esc(tooltip)}">` +
    `<title>${esc(tooltip)}</title>` +
    `<circle class="ring-track" cx="8" cy="8" r="${radius}" fill="none" stroke-width="2.4"/>` +
    (clampedUsed > 0
      ? `<circle class="ring-arc" cx="8" cy="8" r="${radius}" fill="none" stroke-width="2.4"` +
        ` stroke-dasharray="${arc.toFixed(2)} ${circumference.toFixed(2)}" transform="rotate(-90 8 8)"/>`
      : '') +
    (showTick
      ? `<path class="ring-tick" d="M ${pt(radius - 2.1)} L ${pt(radius + 2.1)}" stroke-width="1.3" stroke-linecap="round"/>`
      : '') +
    `</svg>`
  );
}

function renderFiguresHtml(m, figuresMode) {
  const cls = levelClass(m.level);
  const signedDiff = `${m.diff > 0 ? '+' : ''}${m.diff}%`;
  switch (figuresMode) {
    case 'Deviation':
      return `<span class="num ${cls}">${signedDiff}</span>`;
    case 'Used + deviation':
      return (
        `<span class="num ${cls}">${m.usedRounded}%</span>` +
        `<span class="sub"> / ${m.elapsedRounded}% · </span>` +
        `<span class="num ${cls}">${signedDiff}</span>`
      );
    case 'Used only':
      return `<span class="num ${cls}">${m.usedRounded}%</span><span class="sub"> used</span>`;
    case 'Used / pace':
    default:
      return `<span class="num ${cls}">${m.usedRounded}%</span><span class="sub"> / ${m.elapsedRounded}%</span>`;
  }
}

function renderForecastHtml(m) {
  if (m.forecast) {
    const cls = m.forecast.runsOut ? 'danger' : 'sub';
    return `<span class="forecast ${cls}">${esc(m.forecast.text)}</span>`;
  }
  if (m.used <= 0) {
    return `<span class="forecast muted">Unused</span>`;
  }
  if (m.forecastPendingText) {
    return `<span class="forecast muted">${esc(m.forecastPendingText)}</span>`;
  }
  return '';
}

function renderHeader() {
  const plan = snapshot?.plan;
  headerEl.innerHTML = `
    <header class="head">
      <div class="head-row">
        <div class="head-title">
          <h1>Limit Pace</h1>
          ${plan ? `<span class="plan">${esc(plan)}</span>` : ''}
        </div>
        <div class="head-actions">
          <button class="icon-btn ${settingsOpen ? 'active' : ''}" type="button" data-action="toggle-settings" title="Settings" aria-label="Settings" aria-expanded="${settingsOpen}">
            <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="10" cy="10" r="2.6"/>
              <path d="M16.2 12.3a1.3 1.3 0 0 0 .26 1.43l.05.05a1.58 1.58 0 1 1-2.23 2.23l-.05-.05a1.3 1.3 0 0 0-1.43-.26 1.3 1.3 0 0 0-.8 1.2v.14a1.58 1.58 0 1 1-3.16 0V16.9a1.3 1.3 0 0 0-.85-1.2 1.3 1.3 0 0 0-1.43.26l-.05.05a1.58 1.58 0 1 1-2.23-2.23l.05-.05a1.3 1.3 0 0 0 .26-1.43 1.3 1.3 0 0 0-1.2-.8H3.3a1.58 1.58 0 1 1 0-3.16h.14a1.3 1.3 0 0 0 1.2-.85 1.3 1.3 0 0 0-.26-1.43l-.05-.05a1.58 1.58 0 1 1 2.23-2.23l.05.05a1.3 1.3 0 0 0 1.43.26h.06a1.3 1.3 0 0 0 .79-1.2V3.3a1.58 1.58 0 1 1 3.16 0v.14a1.3 1.3 0 0 0 .8 1.2 1.3 1.3 0 0 0 1.43-.26l.05-.05a1.58 1.58 0 1 1 2.23 2.23l-.05.05a1.3 1.3 0 0 0-.26 1.43v.06a1.3 1.3 0 0 0 1.2.79h.14a1.58 1.58 0 1 1 0 3.16h-.14a1.3 1.3 0 0 0-1.2.8Z"/>
            </svg>
          </button>
          <button class="icon-btn ${refreshing ? 'spin' : ''}" type="button" data-action="refresh" title="Refresh" aria-label="Refresh">
            <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6"/>
              <path d="M16.5 3.5v3.2h-3.2"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="sub updated">${
        refreshing
          ? `<span class="loading-row"><span class="spinner" aria-hidden="true"></span><span>${snapshot ? `${esc(updatedAgo(snapshot.generatedAt))} · Refreshing…` : 'Refreshing…'}</span></span>`
          : snapshot
            ? esc(updatedAgo(snapshot.generatedAt))
            : `<span class="loading-row"><span class="spinner" aria-hidden="true"></span><span>Loading…</span></span>`
      }</div>
    </header>
  `;
}

function segButtons(field, options, currentValue, labels = {}) {
  return `<div class="seg" role="group">${options
    .map((opt) => {
      const active = currentValue === opt;
      const label = labels[opt] ?? opt;
      return `<button type="button" class="seg-btn ${active ? 'on' : ''}" data-setting="${esc(field)}" data-value="${esc(opt)}">${esc(label)}</button>`;
    })
    .join('')}</div>`;
}

function renderSettings() {
  if (!settingsOpen) {
    settingsEl.innerHTML = '';
    return;
  }
  const s = normalizeSettings(snapshot?.settings ?? DEFAULT_SETTINGS);
  const figureLabels = {
    'Used / pace': 'Used / pace',
    Deviation: 'Diff',
    'Used + deviation': 'Both',
    'Used only': 'Used',
  };

  settingsEl.innerHTML = `
    <section class="settings-card">
      <div class="setting-row">
        <span class="setting-label">Gemini</span>
        ${segButtons('gemini', VISIBILITIES, s.gemini)}
      </div>
      <div class="setting-row">
        <span class="setting-label">Claude</span>
        ${segButtons('claude', VISIBILITIES, s.claude)}
      </div>
      <div class="setting-row">
        <label class="setting-label" for="threshold-input">Close within, %</label>
        <input id="threshold-input" class="num-input" type="number" min="0" max="100" step="1" value="${esc(s.threshold)}"/>
      </div>
      <div class="setting-row">
        <span class="setting-label">Figures</span>
        ${segButtons('figures', FIGURES_MODES, s.figures, figureLabels)}
      </div>
      <div class="setting-row">
        <span class="setting-label">Indicator</span>
        ${segButtons('indicator', INDICATORS, s.indicator)}
      </div>
      <div class="setting-row">
        <span class="setting-label">Forecast</span>
        ${segButtons('showForecast', ['on', 'off'], s.showForecast ? 'on' : 'off', { on: 'On', off: 'Off' })}
      </div>
      <div class="setting-row">
        <span class="setting-label">Reset time</span>
        ${segButtons('showReset', ['on', 'off'], s.showReset ? 'on' : 'off', { on: 'On', off: 'Off' })}
      </div>
      <div class="setting-row">
        <span class="setting-label">Context</span>
        ${segButtons('showContext', ['on', 'off'], s.showContext ? 'on' : 'off', { on: 'On', off: 'Off' })}
      </div>
      <div class="setting-row">
        <label class="setting-label" for="compact-k-input">Compact at, K</label>
        <input id="compact-k-input" class="num-input" type="number" min="0" max="1000" step="10" value="${esc(s.contextCompactK)}"/>
      </div>
      <div class="setting-row">
        <span class="setting-label">Auto-compact</span>
        ${segButtons('autoCompact', ['on', 'off'], s.autoCompact ? 'on' : 'off', { on: 'On', off: 'Off' })}
      </div>
      <div class="setting-row">
        <span class="setting-label">Compaction count</span>
        ${segButtons('showCompactionCount', ['on', 'off'], s.showCompactionCount ? 'on' : 'off', { on: 'On', off: 'Off' })}
      </div>
    </section>
  `;
}

function isWatchingConv(convId) {
  if (Date.now() >= compactWatchUntil) return false;
  if (compactWatchConvId && convId && compactWatchConvId !== convId) return false;
  return true;
}

function renderCompactButton(cm) {
  const isCompactingThis =
    compacting && (!compactingConvId || !cm.conversationId || compactingConvId === cm.conversationId);
  const inFlight = isCompactingThis || cm.compactInFlight || isWatchingConv(cm.conversationId);
  let blocked = false;
  let btnCls = 'icon-btn ctx-btn';
  let tip = 'Compact context now';
  let iconHtml = `
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4.5 2.5L8 6l3.5-3.5"/>
      <path d="M3 8h10"/>
      <path d="M4.5 13.5L8 10l3.5 3.5"/>
    </svg>
  `;

  if (compactError) {
    btnCls += ' err';
    tip = compactError;
  } else if (inFlight) {
    blocked = true;
    tip = 'Compacting context…';
    iconHtml = `<span class="spinner" aria-hidden="true"></span>`;
  } else if (cm.justCompacted) {
    blocked = true;
    btnCls += ' disabled done';
    tip = 'Already compacted · send a message first';
    iconHtml = `
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3.5 8.5l3 3 6-6.5"/>
      </svg>
    `;
  } else if (cm.isBusy) {
    blocked = true;
    btnCls += ' disabled';
    tip = 'Wait for the current turn to finish';
  } else if (cm.currentTokens <= 0) {
    blocked = true;
    btnCls += ' disabled';
    tip = 'Nothing to compact yet';
  }

  return (
    `<button type="button" class="${btnCls}" data-action="compact-context"` +
    ` aria-disabled="${blocked ? 'true' : 'false'}" aria-label="${esc(tip)}" data-tip="${esc(tip)}">` +
    iconHtml +
    `</button>`
  );
}

function formatCompactionCount(count) {
  return count === 1 ? 'Compacted 1 time' : `Compacted ${count} times`;
}

function renderContextSection(s) {
  if (!s.showContext || !snapshot?.context) return '';
  const cm = measureContext(snapshot.context, s.contextCompactK);
  const cls = levelClass(cm.level);
  const showBar = s.indicator === 'Bar' || s.indicator === 'Both';
  const showRing = s.indicator === 'Ring' || s.indicator === 'Both';
  const compactModeLabel = s.autoCompact ? 'auto-compact' : 'compact';
  const compactNote =
    cm.compactTokens > 0 ? `, ${compactModeLabel} ~${formatTokens(cm.compactTokens)}` : '';
  const countNote =
    s.showCompactionCount && cm.compactionCount > 0
      ? `, compacted ${cm.compactionCount} ${cm.compactionCount === 1 ? 'time' : 'times'}`
      : '';
  const tooltip = `Context (${cm.model || cm.familyLabel}): ${formatTokens(cm.currentTokens)} / ${formatTokens(cm.maxTokens)} (${cm.usedRounded}%)${compactNote}${countNote}`;

  const ringHtml = showRing
    ? renderRingSvg(cm.usedPct, cm.compactPct ?? 0, cm.level, tooltip, cm.compactPct !== null)
    : '';
  const barHtml = showBar
    ? `<div class="bar ${cls}" title="${esc(tooltip)}">` +
      `<b class="${cm.currentTokens > 0 ? 'non-zero' : ''}" style="width:${cm.usedPct.toFixed(2)}%"></b>` +
      (cm.compactPct !== null
        ? `<i class="tick" style="left:${cm.compactPct.toFixed(2)}%" title="${s.autoCompact ? 'Auto-compact' : 'Compact'} threshold: ~${esc(formatTokens(cm.compactTokens))}"></i>`
        : '') +
      `</div>`
    : '';

  const compactPillTip = s.autoCompact
    ? `Auto-compact at ~${formatTokens(cm.compactTokens)} · click to turn off`
    : `Auto-compact off · click to enable at ~${formatTokens(cm.compactTokens)}`;
  const compactHeaderHtml =
    cm.compactTokens > 0
      ? `<button type="button" class="auto-pill ${s.autoCompact ? 'on' : ''}" data-action="toggle-auto-compact" aria-pressed="${s.autoCompact}" title="${esc(compactPillTip)}">${s.autoCompact ? 'Auto' : 'Compact'} ~${esc(formatTokens(cm.compactTokens))}</button>`
      : '';

  let compactStatusHtml = '';
  if (s.showCompactionCount && cm.compactionCount > 0) {
    const statusCls = cm.justCompacted ? 'ok' : 'sub';
    compactStatusHtml = `<span class="forecast ${statusCls}">${esc(formatCompactionCount(cm.compactionCount))}</span>`;
  } else if (cm.justCompacted) {
    compactStatusHtml = `<span class="forecast ok">Compacted</span>`;
  }

  return `
    <section class="block context-block">
      <div class="metric">
        <div class="row top-row">
          <div class="pool-title">
            ${ringHtml}
            <span class="label">Context</span>
            <span class="win-pill" title="${esc(cm.model || cm.familyLabel)}">${esc(cm.familyLabel)} · ${esc(formatTokens(cm.maxTokens))}</span>
          </div>
          <div class="ctx-right">
            ${compactHeaderHtml}
            ${renderCompactButton(cm)}
          </div>
        </div>
        ${barHtml}
        <div class="row bottom-row">
          <div class="figures">
            <span class="num ${cls}">${esc(formatTokens(cm.currentTokens))}</span><span class="sub"> / ${esc(formatTokens(cm.targetTokens))}</span>
          </div>
          ${compactStatusHtml}
        </div>
      </div>
    </section>
  `;
}

function renderMetrics() {
  if (!snapshot) {
    metricsEl.innerHTML = `<section class="block"><div class="notice loading-row"><span class="spinner" aria-hidden="true"></span><span>Loading quota status…</span></div></section>`;
    return;
  }

  const s = normalizeSettings(snapshot.settings ?? DEFAULT_SETTINGS);
  const now = Date.now();
  const pools = Array.isArray(snapshot.pools) ? snapshot.pools : [];
  const measured = pools.map((p) => measurePool(p, now, s.threshold));
  const visible = filterPools(measured, s);
  const contextHtml = renderContextSection(s);

  if (!snapshot.ok && measured.length === 0) {
    const cls = snapshot.waitingForSync ? 'notice' : 'notice danger';
    metricsEl.innerHTML = `<section class="block"><div class="${cls}">${esc(snapshot.error || 'Quota unavailable')}</div></section>${contextHtml}`;
    return;
  }

  const errorBanner =
    !snapshot.ok && snapshot.error
      ? `<div class="notice ${snapshot.waitingForSync ? '' : 'warn-note'}" style="margin-bottom:10px">${esc(snapshot.error)}</div>`
      : '';

  if (visible.length === 0) {
    metricsEl.innerHTML = `
      <section class="block">
        ${errorBanner}
        <div class="notice">All quota pools are behind an even pace.</div>
      </section>
      ${contextHtml}
    `;
    return;
  }

  const showBar = s.indicator === 'Bar' || s.indicator === 'Both';
  const showRing = s.indicator === 'Ring' || s.indicator === 'Both';

  const cards = visible
    .map((m) => {
      const cls = levelClass(m.level);
      const tooltip = `${m.label} (${m.windowKind}): used ${m.usedRounded}%, even pace ${m.elapsedRounded}%${m.resetText ? `, ${m.resetText.toLowerCase()}` : ''}`;
      const ringHtml = showRing ? renderRingSvg(m.used, m.elapsed, m.level, tooltip) : '';
      const barHtml = showBar
        ? `<div class="bar ${cls}" title="${esc(tooltip)}">` +
          `<b class="${m.used > 0 ? 'non-zero' : ''}" style="width:${Math.min(100, Math.max(0, m.used)).toFixed(2)}%"></b>` +
          `<i class="tick" style="left:${m.elapsed.toFixed(2)}%" title="Even pace: ${m.elapsedRounded}% of ${m.windowKind} window elapsed"></i>` +
          `</div>`
        : '';

      const resetHtml = s.showReset && m.resetText ? `<span class="sub">${esc(m.resetText)}</span>` : '';
      const forecastHtml = s.showForecast ? renderForecastHtml(m) : '';

      return `
        <div class="metric">
          <div class="row top-row">
            <div class="pool-title">
              ${ringHtml}
              <span class="label">${esc(m.label)}</span>
              <span class="win-pill">${esc(m.windowKind)}</span>
            </div>
            ${resetHtml}
          </div>
          ${barHtml}
          <div class="row bottom-row">
            <div class="figures">${renderFiguresHtml(m, s.figures)}</div>
            ${forecastHtml}
          </div>
        </div>
      `;
    })
    .join('');

  metricsEl.innerHTML = `<section class="block">${errorBanner}${cards}</section>${contextHtml}`;
}

function renderAll(includeSettings = false) {
  renderHeader();
  if (includeSettings) renderSettings();
  renderMetrics();
}

function effectiveConversationId() {
  return rawOwnerConversationId || '';
}

async function refreshData(force = false) {
  if (refreshing) {
    if (effectiveConversationId()) pendingPinnedRefresh = true;
    return;
  }
  refreshing = true;
  renderHeader();
  const cid = effectiveConversationId();
  try {
    const res = await app.callServerTool({
      name: 'refresh_limits',
      arguments: { force, ...(cid ? { conversationId: cid } : {}) },
    });
    if (!res?.isError && res?.structuredContent) {
      const latestCid = effectiveConversationId();
      if (!latestCid || latestCid === cid) {
        snapshot = res.structuredContent;
        if (snapshot?.context?.compactInFlight && !compactWatchTimer) {
          startCompactWatch(
            snapshot.context.currentTokens,
            snapshot.context.conversationId || '',
          );
        }
      } else {
        pendingPinnedRefresh = true;
      }
    }
  } catch {
    // keep current snapshot
  } finally {
    refreshing = false;
    renderAll(false);
    if (pendingPinnedRefresh) {
      pendingPinnedRefresh = false;
      void refreshData(false);
    }
  }
}

async function updateSetting(patch) {
  const prevSettings = normalizeSettings(snapshot?.settings ?? DEFAULT_SETTINGS);
  const optimistic = normalizeSettings({ ...prevSettings, ...patch });
  if (snapshot) {
    snapshot = { ...snapshot, settings: optimistic };
  } else {
    snapshot = { ok: true, plan: null, pools: [], measured: [], settings: optimistic, generatedAt: Date.now() };
  }
  renderSettings();
  renderMetrics();

  const cid = effectiveConversationId();
  try {
    const res = await app.callServerTool({
      name: 'save_settings',
      arguments: { ...optimistic, ...(cid ? { conversationId: cid } : {}) },
    });
    if (!res?.isError && res?.structuredContent) {
      const latestCid = effectiveConversationId();
      if (!latestCid || latestCid === cid) {
        snapshot = res.structuredContent;
      } else {
        pendingPinnedRefresh = true;
      }
      renderHeader();
      renderMetrics();
      if (pendingPinnedRefresh && !refreshing) {
        pendingPinnedRefresh = false;
        void refreshData(false);
      }
    }
  } catch {
    // optimistic state stays in view
  }
}

function stopCompactWatch() {
  compactWatchUntil = 0;
  compactWatchConvId = '';
  compactWatchInitialTokens = 0;
  if (compactWatchTimer) {
    clearInterval(compactWatchTimer);
    compactWatchTimer = null;
  }
}

function startCompactWatch(initialTokens, convId = '') {
  stopCompactWatch();
  compactWatchUntil = Date.now() + 30_000;
  compactWatchConvId = convId ? String(convId) : '';
  compactWatchInitialTokens = Number(initialTokens) || 0;
  compactWatchTimer = setInterval(async () => {
    if (Date.now() >= compactWatchUntil) {
      stopCompactWatch();
      renderMetrics();
      return;
    }
    await refreshData(false);
    const ctx = snapshot?.context;
    if (!ctx) return;
    if (compactWatchConvId && ctx.conversationId && ctx.conversationId !== compactWatchConvId) {
      return;
    }
    if (
      ctx.justCompacted ||
      (ctx.currentTokens < compactWatchInitialTokens && !ctx.compactInFlight)
    ) {
      stopCompactWatch();
      renderMetrics();
    }
  }, 2_500);
}

function showCompactError(msg) {
  compactError = msg;
  if (compactErrorTimer) clearTimeout(compactErrorTimer);
  compactErrorTimer = setTimeout(() => {
    compactError = '';
    compactErrorTimer = null;
    renderMetrics();
  }, 4_000);
  renderMetrics();
}

async function runCompactContext() {
  const cid = effectiveConversationId() || snapshot?.context?.conversationId || '';
  if (compacting || isWatchingConv(cid)) return;
  const initialTokens = snapshot?.context?.currentTokens ?? 0;
  compacting = true;
  compactingConvId = cid;
  compactError = '';
  renderMetrics();

  try {
    const res = await app.callServerTool({
      name: 'compact_context',
      arguments: cid ? { conversationId: cid } : {},
    });
    if (!res?.isError && res?.structuredContent) {
      const latestCid = effectiveConversationId();
      if (!latestCid || !cid || latestCid === cid) {
        snapshot = res.structuredContent;
      }
    }
    const cr = res?.structuredContent?.compactResult;
    if (cr?.ok) {
      compacting = false;
      compactingConvId = '';
      startCompactWatch(initialTokens, cr.conversationId || cid);
      renderMetrics();
    } else {
      compacting = false;
      compactingConvId = '';
      showCompactError(cr?.error || 'Compact failed');
    }
  } catch (err) {
    compacting = false;
    compactingConvId = '';
    showCompactError(err?.message || 'Compact failed');
  }
}

document.addEventListener('click', (e) => {
  const actionBtn = e.target.closest('[data-action]');
  if (actionBtn) {
    e.preventDefault();
    const act = actionBtn.dataset.action;
    if (act === 'refresh') {
      void refreshData(true);
    } else if (act === 'toggle-settings') {
      settingsOpen = !settingsOpen;
      renderHeader();
      renderSettings();
    } else if (act === 'compact-context') {
      if (actionBtn.getAttribute('aria-disabled') === 'true') return;
      void runCompactContext();
    } else if (act === 'toggle-auto-compact') {
      const cur = normalizeSettings(snapshot?.settings ?? DEFAULT_SETTINGS);
      void updateSetting({ autoCompact: !cur.autoCompact });
    }
    return;
  }

  const segBtn = e.target.closest('[data-setting]');
  if (segBtn) {
    e.preventDefault();
    const field = segBtn.dataset.setting;
    const rawVal = segBtn.dataset.value;
    if (
      field === 'showForecast' ||
      field === 'showReset' ||
      field === 'showContext' ||
      field === 'autoCompact' ||
      field === 'showCompactionCount'
    ) {
      void updateSetting({ [field]: rawVal === 'on' });
    } else {
      void updateSetting({ [field]: rawVal });
    }
  }
});

settingsEl.addEventListener('change', (e) => {
  if (!e.target) return;
  if (e.target.id === 'threshold-input') {
    const num = Number(String(e.target.value).trim().replace(',', '.'));
    const clamped = Number.isFinite(num) ? Math.min(100, Math.max(0, Math.round(num))) : 0;
    e.target.value = String(clamped);
    void updateSetting({ threshold: clamped });
  } else if (e.target.id === 'compact-k-input') {
    const num = Number(String(e.target.value).trim().replace(',', '.'));
    const clamped = Number.isFinite(num)
      ? Math.min(1000, Math.max(0, Math.round(num)))
      : DEFAULT_SETTINGS.contextCompactK;
    e.target.value = String(clamped);
    void updateSetting({ contextCompactK: clamped });
  }
});

function applyHostCtx(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (!sc) return;
  const hasOwnerField = Object.prototype.hasOwnProperty.call(sc, 'ownerConversationId');
  const incomingOwner = sc.ownerConversationId || '';
  const ownerChanged = hasOwnerField
    ? incomingOwner !== rawOwnerConversationId
    : Boolean(incomingOwner && incomingOwner !== rawOwnerConversationId);
  if (hasOwnerField) {
    rawOwnerConversationId = incomingOwner;
  } else if (incomingOwner) {
    rawOwnerConversationId = incomingOwner;
  }
  if (!snapshot || (sc.generatedAt || 0) >= (snapshot.generatedAt || 0) || ownerChanged) {
    snapshot = sc;
    if (snapshot?.context?.compactInFlight && !compactWatchTimer) {
      startCompactWatch(
        snapshot.context.currentTokens,
        snapshot.context.conversationId || '',
      );
    }
    renderAll(settingsOpen);
  }
  const ageMs = Date.now() - Number(sc.generatedAt || 0);
  if (ownerChanged || ageMs > 5_000) {
    void refreshData(false);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostCtx(ctx);
};

renderAll(false);

app.connect().then(() => {
  applyHostCtx(app.getHostContext());
  setTimeout(() => {
    if (!snapshot) {
      void refreshData(false);
    }
  }, 120);
});

setInterval(() => {
  if (document.visibilityState === 'visible') {
    void refreshData(false);
  }
}, POLL_MS);

setInterval(() => {
  if (snapshot && !refreshing) {
    renderHeader();
    renderMetrics();
  }
}, TICK_MS);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && snapshot && Date.now() - (snapshot.generatedAt || 0) > POLL_MS) {
    void refreshData(false);
  }
});
