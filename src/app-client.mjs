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

const POLL_MS = 60_000;
const TICK_MS = 15_000;

const app = new App({ name: 'Limit Pace', version: '0.1.0' }, {});

let snapshot = null;
let settingsOpen = false;
let refreshing = false;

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

function renderRingSvg(used, elapsed, level, tooltip) {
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
    `<path class="ring-tick" d="M ${pt(radius - 2.1)} L ${pt(radius + 2.1)}" stroke-width="1.3" stroke-linecap="round"/>` +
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
  return `<span class="forecast muted">Measuring pace…</span>`;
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

  if (!snapshot.ok && measured.length === 0) {
    const cls = snapshot.waitingForSync ? 'notice' : 'notice danger';
    metricsEl.innerHTML = `<section class="block"><div class="${cls}">${esc(snapshot.error || 'Quota unavailable')}</div></section>`;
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

  metricsEl.innerHTML = `<section class="block">${errorBanner}${cards}</section>`;
}

function renderAll(includeSettings = false) {
  renderHeader();
  if (includeSettings) renderSettings();
  renderMetrics();
}

async function refreshData(force = false) {
  if (refreshing) return;
  refreshing = true;
  renderHeader();
  try {
    const res = await app.callServerTool({
      name: 'refresh_limits',
      arguments: { force },
    });
    if (!res?.isError && res?.structuredContent) {
      snapshot = res.structuredContent;
    }
  } catch {
    // keep current snapshot
  } finally {
    refreshing = false;
    renderAll(false);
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

  try {
    const res = await app.callServerTool({
      name: 'save_settings',
      arguments: optimistic,
    });
    if (!res?.isError && res?.structuredContent) {
      snapshot = res.structuredContent;
      renderHeader();
      renderMetrics();
    }
  } catch {
    // optimistic state stays in view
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
    }
    return;
  }

  const segBtn = e.target.closest('[data-setting]');
  if (segBtn) {
    e.preventDefault();
    const field = segBtn.dataset.setting;
    const rawVal = segBtn.dataset.value;
    if (field === 'showForecast' || field === 'showReset') {
      void updateSetting({ [field]: rawVal === 'on' });
    } else {
      void updateSetting({ [field]: rawVal });
    }
  }
});

settingsEl.addEventListener('change', (e) => {
  if (e.target && e.target.id === 'threshold-input') {
    const num = Number(String(e.target.value).trim().replace(',', '.'));
    const clamped = Number.isFinite(num) ? Math.min(100, Math.max(0, Math.round(num))) : 0;
    e.target.value = String(clamped);
    void updateSetting({ threshold: clamped });
  }
});

function applyHostCtx(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    snapshot = result.structuredContent;
    renderAll(settingsOpen);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostCtx(ctx);
};

renderAll(false);

app.connect().then(() => {
  applyHostCtx(app.getHostContext());
  if (!snapshot) {
    void refreshData(false);
  }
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
