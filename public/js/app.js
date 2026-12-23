/* Local Flex Ledger — vanilla JS single-page app. Run `node server.mjs` to use. */

import {
  esc,
  uid,
  fmtMoney,
  fmtSigned,
  fmtPercent,
  fmtDate,
  fmtDateTime,
  parseMoney,
  parseAmountField,
  currentMonth,
  todayISO,
  isValidMonth,
  monthLabel,
  previousMonth,
  lastMonths,
  truncate,
  htmlToElement,
} from './utils.js';
import {
  defaultState,
  normalizeState,
  newCompetition,
  IMPACT_LABELS,
  DIRECTIONS,
  monthTransactions,
  monthSummary,
  attributeBreakdown,
  accountBalances,
  budgetSummary,
  budgetsForMonth,
  lessonsSummary,
  computeCompetition,
  custodySummary,
  memoSummary,
  CHECKLIST,
  reconcileFor,
  reconciliationSummary,
  overallAvailable,
  buildMonthlySummary,
  buildLocalSummaryText,
  buildAiPayload,
  trendData,
  nextMonthBudgets,
  findCategory,
  findAccount,
  isVoid,
  attributeOf,
  categoryOf,
  accountOf,
  transactionPersonalImpact,
  snapshotForExport,
} from './store.js';
import { icon } from './icons.js';

/* ------------------------------------------------------------------ */
/* app state, API, persistence                                         */
/* ------------------------------------------------------------------ */

const root = document.getElementById('app');
const modalEl = document.getElementById('modal');
const toastHost = document.getElementById('toasts');
const AI_PRESETS = {
  deepseek: { label: 'DeepSeek', endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' },
  openai: { label: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
  ollama: { label: 'Ollama 本地模型', endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'qwen2.5:7b' },
  custom: { label: '自定义（OpenAI 兼容）', endpoint: '', model: '' },
};

const NAV = [
  { id: 'dashboard', label: '总览', icon: 'dashboard' },
  { id: 'transactions', label: '流水账', icon: 'ledger' },
  { id: 'budget', label: '预算', icon: 'budget' },
  { id: 'lessons', label: '课时收入', icon: 'book' },
  { id: 'competitions', label: '比赛代管', icon: 'users' },
  { id: 'memos', label: '备查', icon: 'bookmark' },
  { id: 'accounts', label: '账户与储蓄', icon: 'wallet' },
  { id: 'reconcile', label: '月度对账', icon: 'check' },
  { id: 'ai', label: 'AI 总结', icon: 'sparkles' },
  { id: 'settings', label: '设置', icon: 'settings' },
];

function getClientId() {
  try {
    let value = sessionStorage.getItem('flexledger:clientId');
    if (!value) {
      value = globalThis.crypto?.randomUUID?.() ?? uid('client');
      sessionStorage.setItem('flexledger:clientId', value);
    }
    return value;
  } catch {
    return uid('client');
  }
}

const app = {
  user: null,
  state: null,
  clientId: getClientId(),
  revision: 0,
  connection: 'connecting',
  syncConflict: null,
  pendingRemote: null,
  eventSource: null,
  serverInfo: null,
  month: currentMonth(),
  route: 'dashboard',
  authMode: 'login',
  authBusy: false,
  githubEnabled: false,
  githubPending: null,
  saveStatus: 'saved',
  saveError: '',
  lastSavedAt: null,
  modal: null,
  dashChart: 'trend',
  txFilters: { month: currentMonth(), search: '', attr: '', category: '', account: '', status: 'active' },
  ai: {
    config: { preset: 'deepseek', endpoint: AI_PRESETS.deepseek.endpoint, model: AI_PRESETS.deepseek.model, apiKey: '', rememberKey: false, anonymous: false },
    loading: false,
    result: null,
    error: '',
  },
};

function routeFromHash() {
  const raw = location.hash.replace(/^#\/?/, '').split('?')[0];
  return NAV.some((n) => n.id === raw) ? raw : 'dashboard';
}

async function api(path, { method = 'GET', body } = {}) {
  const init = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    const error = new Error('无法连接本机服务，请确认 node server.mjs 仍在运行。');
    error.code = 'NETWORK';
    throw error;
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* non-JSON response */
  }
  if (!response.ok) {
    const error = new Error(data?.error || `请求失败（${response.status}）`);
    error.status = response.status;
    error.code = data?.code;
    error.data = data;
    throw error;
  }
  return data;
}

function toast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.innerHTML = `${icon(type === 'error' ? 'info' : type === 'success' ? 'check' : 'info', 18)}<span>${esc(message)}</span>`;
  toastHost.appendChild(node);
  requestAnimationFrame(() => node.classList.add('show'));
  setTimeout(() => {
    node.classList.remove('show');
    setTimeout(() => node.remove(), 260);
  }, 3600);
}

/* -------------------------- save queue ---------------------------- */

let saveChain = Promise.resolve();
let saveTimer = null;
let savePending = false;

function updateSaveBadge() {
  const el = document.getElementById('saveBadge');
  if (!el) return;
  let cls = 'ok';
  let label = '已同步';
  if (app.syncConflict) {
    cls = 'conflict';
    label = '有冲突';
  } else if (app.pendingRemote) {
    cls = 'remote';
    label = '有新更新';
  } else if (app.saveStatus === 'saving') {
    cls = 'saving';
    label = '同步中';
  } else if (app.saveStatus === 'error') {
    cls = 'offline';
    label = app.connection === 'offline' ? '离线' : '未保存';
  } else if (app.connection === 'offline') {
    cls = 'offline';
    label = '离线';
  } else if (app.connection === 'connecting') {
    cls = 'saving';
    label = '连接中';
  }
  el.className = `sync-pill ${cls}`;
  el.innerHTML = `${icon('sync', 15)}<span>${label}</span>`;
  el.title = '多端同步';
}

function markDirty() {
  if (!app.user || !app.state) return;
  if (app.syncConflict) {
    updateSaveBadge();
    return;
  }
  app.saveStatus = 'saving';
  savePending = true;
  updateSaveBadge();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    flushSave();
  }, 160);
}

function flushSave() {
  if (!app.user || !app.state) return Promise.resolve();
  if (app.syncConflict) return saveChain;
  if (!savePending && app.saveStatus === 'saved') return saveChain;
  clearTimeout(saveTimer);
  savePending = false;
  const snapshot = structuredClone(app.state);
  saveChain = saveChain.then(async () => {
    if (app.syncConflict) return;
    try {
      const response = await api('/api/state', {
        method: 'PUT',
        body: { state: snapshot, baseRevision: app.revision, clientId: app.clientId },
      });
      app.revision = response.revision;
      if (app.user) app.user.revision = response.revision;
      app.lastSavedAt = response.updatedAt;
      app.connection = 'online';
      if (app.pendingRemote && app.pendingRemote.revision <= app.revision) app.pendingRemote = null;
      if (!savePending) {
        app.saveStatus = 'saved';
        app.saveError = '';
      }
      updateSaveBadge();
      maybeApplyRemote();
    } catch (error) {
      if (error.code === 'SYNC_CONFLICT') {
        app.syncConflict = { revision: error.data?.revision ?? null, updatedAt: error.data?.updatedAt ?? null };
        app.saveStatus = 'conflict';
        savePending = false;
        updateSaveBadge();
        openSyncConflict();
      } else {
        app.saveStatus = 'error';
        app.saveError = error.message;
        if (error.code === 'NETWORK') app.connection = 'offline';
        updateSaveBadge();
        toast(error.code === 'NETWORK' ? '离线：恢复连接后会继续同步' : `保存失败：${error.message}`, 'error');
      }
      throw error;
    }
  }).catch(() => {});
  return saveChain;
}

/* -------------------------- multi-device sync -------------------- */

function disconnectSync() {
  if (app.eventSource) {
    try {
      app.eventSource.close();
    } catch {
      /* ignore */
    }
    app.eventSource = null;
  }
}

function connectSync() {
  disconnectSync();
  if (!app.user) return;
  app.connection = 'connecting';
  updateSaveBadge();
  try {
    const es = new EventSource('/api/events');
    app.eventSource = es;
    es.addEventListener('open', () => {
      if (app.eventSource !== es) return;
      app.connection = 'online';
      updateSaveBadge();
    });
    es.addEventListener('sync', (event) => {
      if (app.eventSource !== es) return;
      let meta;
      try {
        meta = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!meta || meta.clientId === app.clientId) return;
      handleRemoteUpdate(meta);
    });
    es.addEventListener('error', () => {
      if (app.eventSource !== es) return;
      app.connection = 'offline';
      updateSaveBadge();
    });
  } catch {
    app.connection = 'offline';
    updateSaveBadge();
  }
}

async function applyRemoteState(expectedRevision = null, { notify = false } = {}) {
  if (!app.user) return false;
  const data = await api('/api/state');
  if (expectedRevision !== null && data.revision < expectedRevision) return false;
  app.state = normalizeState(data.state);
  app.revision = data.revision ?? 0;
  app.user.revision = app.revision;
  app.lastSavedAt = data.updatedAt ?? null;
  app.pendingRemote = null;
  app.syncConflict = null;
  app.saveStatus = 'saved';
  app.saveError = '';
  app.connection = 'online';
  savePending = false;
  clearTimeout(saveTimer);
  renderShell();
  if (notify) toast('已载入最新版本', 'success');
  return true;
}

async function handleRemoteUpdate(meta) {
  if (!app.user || !meta) return;
  if (Number.isFinite(meta.revision) && meta.revision <= app.revision) return;
  if (meta.clientId && meta.clientId === app.clientId) return;
  if (app.syncConflict) return;
  if (app.saveStatus === 'saving' || savePending || app.modal || app.ai.loading) {
    app.pendingRemote = { revision: meta.revision, updatedAt: meta.updatedAt ?? null };
    updateSaveBadge();
    return;
  }
  try {
    const applied = await applyRemoteState(meta.revision, { notify: false });
    if (applied) {
      const el = document.getElementById('saveBadge');
      el?.classList.add('flash');
      setTimeout(() => el?.classList.remove('flash'), 850);
    }
  } catch (error) {
    if (error.code === 'NETWORK') {
      app.connection = 'offline';
      updateSaveBadge();
    }
  }
}

function maybeApplyRemote() {
  if (!app.pendingRemote || app.syncConflict || app.modal || app.ai.loading) return;
  if (app.saveStatus === 'saving' || savePending || !app.user) return;
  const meta = app.pendingRemote;
  if (meta.revision > app.revision) handleRemoteUpdate(meta);
}

function openSyncConflict() {
  if (!app.syncConflict) return;
  if (app.modal?.formId === 'sync-conflict') return;
  openModal({
    title: '账本已在其他设备更新',
    eyebrow: 'SYNC CONFLICT',
    formId: 'sync-conflict',
    hideFooter: true,
    body: `
      <div class="conflict-copy">
        <span class="conflict-symbol">${icon('sync', 26)}</span>
        <div><strong>本机有尚未保存的修改</strong><p>要保留本机修改并覆盖其他设备，还是载入最新版本？</p></div>
      </div>
      <div class="conflict-actions">
        <button type="button" class="btn ghost" data-action="conflict-reload">载入最新版本</button>
        <button type="button" class="btn primary" data-action="conflict-overwrite">用本机覆盖</button>
      </div>`,
  });
}

async function overwriteLocalConflict() {
  if (!app.syncConflict) return;
  const target = app.syncConflict.revision;
  app.revision = Number.isInteger(target) ? target : app.revision;
  app.syncConflict = null;
  app.saveStatus = 'saving';
  savePending = true;
  updateSaveBadge();
  await flushSave();
  if (app.saveStatus === 'saved') {
    toast('已用本机版本覆盖', 'success');
    maybeApplyRemote();
  }
}

async function loadRemoteConflict() {
  try {
    app.syncConflict = null;
    savePending = false;
    await applyRemoteState(null, { notify: true });
  } catch (error) {
    toast(errorMessage(error), 'error');
  }
}

async function syncNow() {
  try {
    const meta = await api('/api/state/meta');
    app.connection = 'online';
    if (meta.revision > app.revision) {
      await handleRemoteUpdate({ ...meta, clientId: null });
      if (!app.modal) toast('已同步最新版本', 'success');
    } else {
      updateSaveBadge();
      toast('已是最新版本', 'success');
    }
  } catch (error) {
    if (error.code === 'NETWORK') {
      app.connection = 'offline';
      updateSaveBadge();
    }
    toast(errorMessage(error), 'error');
  }
}

async function openSyncInfo() {
  try {
    app.serverInfo = await api('/api/server-info');
  } catch {
    /* use cached info if offline */
  }
  const info = app.serverInfo;
  let current = location.origin;
  if (info?.urls?.length) {
    current = info.urls.find((url) => {
      try {
        const u = new URL(url);
        return u.host === location.host;
      } catch {
        return false;
      }
    }) ?? info.urls[0];
  }
  const statusText = app.syncConflict ? '同步冲突' : app.saveStatus === 'saving' ? '同步中…' : app.connection === 'online' ? '实时同步已连接' : app.connection === 'offline' ? '离线，等待重连' : '正在连接…';
  const urls = info?.urls?.length ? info.urls : [location.origin];
  const lanEnabled = Boolean(info?.lan);
  openModal({
    title: '多端同步',
    eyebrow: 'ONE ACCOUNT · ALL DEVICES',
    body: `
      <div class="sync-account">
        <div class="avatar big">${esc((app.user?.username ?? '?').slice(0, 1).toUpperCase())}</div>
        <div><strong>${esc(app.user?.username ?? '')}</strong><span><i class="live-dot ${app.connection === 'online' ? 'on' : ''}"></i>${esc(statusText)}</span></div>
        <button class="btn ghost small" type="button" data-action="sync-now">${icon('sync', 15)} 立即同步</button>
      </div>
      <p class="sync-label">其他设备用同一账号登录这个地址</p>
      <div class="sync-url-list">
        ${urls.map((url) => `<div class="sync-url-row ${url === current ? 'current' : ''}"><code>${esc(url)}</code><button class="icon-btn" type="button" data-action="copy-text" data-text="${esc(url)}" title="复制地址">${icon('copy', 16)}</button></div>`).join('')}
      </div>
      ${lanEnabled
        ? ''
        : `<div class="inline-note">${icon('info', 15)}<span>当前仅本机访问。同一 Wi-Fi 下用 <code>node server.mjs --lan</code> 启动，或用 HTTPS / Tailscale 远程访问。</span></div>`}
      <div class="sheet-actions"><button class="btn ghost" type="button" data-action="close-modal">完成</button></div>`,
    formId: 'sync-info',
    hideFooter: true,
  });
}

function openMoreSheet() {
  openModal({
    title: '功能',
    eyebrow: 'ALL PAGES',
    formId: 'more-sheet',
    hideFooter: true,
    body: `<div class="more-grid">${NAV.map((n) => `<button type="button" class="more-item ${n.id === app.route ? 'active' : ''}" data-action="modal-nav" data-route="${n.id}">${icon(n.icon, 20)}<span>${esc(n.label)}</span></button>`).join('')}</div>`,
  });
}

/* -------------------------- AI settings --------------------------- */

function aiMetaKey() {
  return `flexledger:ai:meta:${app.user?.id ?? 'guest'}`;
}

function aiKeyStorageKey() {
  return `flexledger:ai:key:${app.user?.id ?? 'guest'}`;
}

function loadAiConfig() {
  const presets = AI_PRESETS.deepseek;
  const cfg = { preset: 'deepseek', endpoint: presets.endpoint, model: presets.model, apiKey: '', rememberKey: false, anonymous: false };
  try {
    const raw = JSON.parse(localStorage.getItem(aiMetaKey()) || 'null');
    if (raw && typeof raw === 'object') {
      Object.assign(cfg, {
        preset: AI_PRESETS[raw.preset] ? raw.preset : 'deepseek',
        endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : cfg.endpoint,
        model: typeof raw.model === 'string' ? raw.model : cfg.model,
        rememberKey: Boolean(raw.rememberKey),
        anonymous: Boolean(raw.anonymous),
      });
    }
    const key = sessionStorage.getItem(aiKeyStorageKey()) ?? localStorage.getItem(aiKeyStorageKey()) ?? '';
    cfg.apiKey = key;
  } catch {
    /* storage can be blocked by browser privacy settings */
  }
  app.ai.config = cfg;
}

function persistAiConfig(cfg) {
  const meta = { preset: cfg.preset, endpoint: cfg.endpoint, model: cfg.model, rememberKey: Boolean(cfg.rememberKey), anonymous: Boolean(cfg.anonymous) };
  try {
    localStorage.setItem(aiMetaKey(), JSON.stringify(meta));
    const key = String(cfg.apiKey ?? '');
    if (cfg.rememberKey) {
      localStorage.setItem(aiKeyStorageKey(), key);
      sessionStorage.removeItem(aiKeyStorageKey());
    } else {
      sessionStorage.setItem(aiKeyStorageKey(), key);
      localStorage.removeItem(aiKeyStorageKey());
    }
  } catch {
    /* non-fatal */
  }
  app.ai.config = { ...cfg };
}

/* -------------------------- auth screens -------------------------- */

function authHeroHtml() {
  return `
      <section class="auth-hero">
        <div class="hero-glow one"></div><div class="hero-glow two"></div>
        <div class="hero-content">
          <div class="brand-lockup">
            <div class="brand-seal">${icon('layers', 24)}</div>
            <div><strong>本机灵活账本</strong><span>LOCAL FLEX LEDGER</span></div>
          </div>
          <div class="hero-copy">
            <p class="hero-kicker">LOCAL-FIRST · ENCRYPTED · SYNCED</p>
            <h1>你的账本，<br><em>只住在可信的地方。</em></h1>
          </div>
          <div class="hero-cards">
            <div class="hero-mini"><span class="hero-mini-icon">${icon('lock', 20)}</span><div><strong>本机加密</strong><p>AES-256-GCM</p></div></div>
            <div class="hero-mini"><span class="hero-mini-icon">${icon('sync', 20)}</span><div><strong>多端同步</strong><p>一个账号 · 多台设备</p></div></div>
            <div class="hero-mini"><span class="hero-mini-icon">${icon('sparkles', 20)}</span><div><strong>可选 AI 总结</strong><p>由你主动触发</p></div></div>
          </div>
        </div>
      </section>`;
}

function renderAuth() {
  if (app.githubPending) {
    renderGithubPending();
    return;
  }
  document.title = '本机灵活账本 · 登录';
  const isLogin = app.authMode === 'login';
  const githubButton = app.githubEnabled
    ? `<a class="btn github-btn" href="/api/auth/github/start">${icon('github', 19)} 使用 GitHub 登录</a>`
    : `<button class="btn github-btn" type="button" disabled>${icon('github', 19)} 使用 GitHub 登录</button><div class="auth-provider-note">GitHub OAuth 未配置</div>`;
  root.innerHTML = `
    <div class="auth-page">
      ${authHeroHtml()}
      <section class="auth-panel">
        <div class="auth-card">
          <div class="auth-head"><h2>${isLogin ? '登录' : '创建本机账号'}</h2></div>
          <div class="auth-github">${githubButton}</div>
          <div class="auth-or"><span>或使用本机账号</span></div>
          <div class="auth-tabs" role="tablist">
            <button type="button" role="tab" class="${isLogin ? 'active' : ''}" data-action="auth-tab" data-mode="login" aria-selected="${isLogin}">登录</button>
            <button type="button" role="tab" class="${!isLogin ? 'active' : ''}" data-action="auth-tab" data-mode="register" aria-selected="${!isLogin}">创建账号</button>
          </div>
          <form data-form="auth" class="auth-form" novalidate>
            <label class="field"><span>用户名</span><input name="username" type="text" autocomplete="username" maxlength="32" placeholder="${isLogin ? '本机用户名' : '2–32 个字符'}" required></label>
            <label class="field"><span>密码</span><input name="password" type="password" autocomplete="${isLogin ? 'current-password' : 'new-password'}" maxlength="256" placeholder="${isLogin ? '输入密码' : '至少 8 个字符'}" required></label>
            ${isLogin ? '' : `<label class="field"><span>确认密码</span><input name="confirm" type="password" autocomplete="new-password" maxlength="256" placeholder="再输入一次" required></label>`}
            <div id="authError" class="auth-error" role="alert"></div>
            <button class="btn primary auth-submit" type="submit" ${app.authBusy ? 'disabled' : ''}>${app.authBusy ? '请稍候…' : isLogin ? '登录' : '创建并进入'}</button>
          </form>
        </div>
      </section>
    </div>`;
}

function renderGithubPending() {
  const p = app.githubPending;
  document.title = p.isNew ? '设置账本密码 · 本机灵活账本' : '解锁账本 · 本机灵活账本';
  root.innerHTML = `
    <div class="auth-page">
      ${authHeroHtml()}
      <section class="auth-panel">
        <div class="auth-card github-pending">
          <div class="github-identity"><span class="github-badge">${icon('github', 23)}</span><div><strong>@${esc(p.githubLogin)}</strong><small>GitHub</small></div></div>
          <div class="auth-head">
            <h2>${p.isNew ? '设置账本密码' : '输入账本密码'}</h2>
            <p>${p.isNew ? '密码用于加密你的离线账本，至少 8 个字符。' : '解锁这个账号的加密账本。'}</p>
          </div>
          <form data-form="github-complete" class="auth-form" novalidate>
            <label class="field"><span>账本密码</span><input name="password" type="password" autocomplete="${p.isNew ? 'new-password' : 'current-password'}" maxlength="256" placeholder="至少 8 个字符" required></label>
            ${p.isNew ? `<label class="field"><span>确认密码</span><input name="confirm" type="password" autocomplete="new-password" maxlength="256" placeholder="再输入一次" required></label>` : ''}
            <div id="authError" class="auth-error" role="alert"></div>
            <button class="btn primary auth-submit" type="submit">${p.isNew ? '创建并进入' : '解锁'}</button>
          </form>
          <button class="btn ghost github-cancel" type="button" data-action="github-cancel">返回</button>
          ${p.isNew && p.suggestedUsername ? `<p class="github-username">账号：${esc(p.suggestedUsername)}</p>` : ''}
        </div>
      </section>
    </div>`;
}

/* --------------------------- modal core --------------------------- */

function openModal({ title, eyebrow = '', body, formId, submitLabel = '保存', cancelLabel = '取消', wide = false, danger = false, onSubmit = null, hideFooter = false }) {
  app.modal = { title, eyebrow, body, formId, submitLabel, cancelLabel, wide, danger, onSubmit, hideFooter };
  modalEl.className = `modal${wide ? ' wide' : ''}${danger ? ' danger-modal' : ''}`;
  modalEl.innerHTML = `
    <div class="modal-card">
      <button class="modal-x" type="button" data-action="modal-close" aria-label="关闭">${icon('close', 18)}</button>
      <header class="modal-head">
        ${eyebrow ? `<p class="eyebrow">${esc(eyebrow)}</p>` : ''}
        <h3>${esc(title)}</h3>
      </header>
      <form data-form="${esc(formId)}" id="modalForm" novalidate>
        <div class="modal-body">${body}</div>
        <div id="modalError" class="modal-error" role="alert"></div>
        ${hideFooter ? '' : `<footer class="modal-foot"><button type="button" class="btn ghost" data-action="modal-close">${esc(cancelLabel)}</button><button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(submitLabel)}</button></footer>`}
      </form>
    </div>`;
  if (modalEl.open) modalEl.close();
  modalEl.showModal();
  requestAnimationFrame(() => {
    const first = modalEl.querySelector('input:not([type=hidden]):not([disabled]), select, textarea');
    if (first) first.focus();
  });
}

function closeModal(result = false) {
  const m = app.modal;
  app.modal = null;
  if (modalEl.open) modalEl.close();
  modalEl.innerHTML = '';
  if (m && typeof m.resolve === 'function') m.resolve(result);
  setTimeout(maybeApplyRemote, 120);
}

function showModalError(message) {
  const el = document.getElementById('modalError');
  if (el) el.textContent = message;
}

function askConfirm({ title, message, confirmLabel = '确认', danger = true }) {
  return new Promise((resolve) => {
    openModal({
      title,
      eyebrow: danger ? '请确认' : '',
      body: `<p class="confirm-message">${message}</p>`,
      formId: 'confirm',
      submitLabel: confirmLabel,
      danger,
    });
    app.modal.resolve = resolve;
  });
}

/* -------------------------- small html helpers -------------------- */

function opt(value, label, selected = false, extra = '') {
  return `<option value="${esc(value)}"${selected ? ' selected' : ''}${extra}>${esc(label)}</option>`;
}

function attrSelectOptions(selected = '') {
  return app.state.attributes.map((a) => opt(a.id, `${a.name} · ${IMPACT_LABELS[a.impact] ?? ''}`, a.id === selected)).join('');
}

function categorySelectOptions(selected = '', { expenseOnly = false } = {}) {
  const groups = [
    ['expense', '支出分类'],
    ['income', '收入分类'],
    ['other', '往来 / 划转分类'],
  ];
  return groups
    .map(([dir, label]) => {
      if (expenseOnly && dir !== 'expense') return '';
      const list = app.state.categories.filter((c) => c.direction === dir);
      if (!list.length) return '';
      return `<optgroup label="${label}">${list.map((c) => opt(c.id, c.name, c.id === selected)).join('')}</optgroup>`;
    })
    .join('');
}

function accountSelectOptions(selected = '') {
  return app.state.accounts.map((a) => opt(a.id, `${a.name}${a.liquidity === 'locked' ? ' · 锁定' : ''}`, a.id === selected)).join('');
}

function moneyInputValue(cents) {
  return cents === null || cents === undefined || !Number.isFinite(Number(cents)) ? '' : (Number(cents) / 100).toFixed(2);
}

function badge(text, tone = 'mute') {
  return `<span class="badge ${tone}">${esc(text)}</span>`;
}

function impactTone(impact) {
  return impact === 'income' ? 'green' : impact === 'expense' ? 'red' : 'slate';
}

function statusBadge(status) {
  if (status === '已确认' || status === 'confirmed') return badge('已确认', 'green');
  if (status === '已核对' || status === 'checked') return badge('已核对', 'green');
  if (status === '作废' || status === 'void') return badge('作废', 'mute');
  if (status === '待核对' || status === 'pending') return badge('待核对', 'amber');
  return badge(status || '—', 'slate');
}

function pageHeader(title, subtitle, actions = '') {
  return `<div class="page-head"><h2>${esc(title)}</h2>${actions ? `<div class="page-actions">${actions}</div>` : ''}</div>`;
}

function emptyState(title, text, action = '') {
  return `<div class="empty"><div class="empty-mark">${icon('layers', 26)}</div><h3>${esc(title)}</h3><p>${text}</p>${action}</div>`;
}

function kpi(label, value, sub = '', tone = '') {
  return `<div class="kpi ${tone}"><div class="kpi-label">${esc(label)}</div><div class="kpi-value">${value}</div>${sub ? `<div class="kpi-sub">${sub}</div>` : ''}</div>`;
}

function progressBar(rate, tone = '') {
  const pct = Number.isFinite(rate) ? Math.min(100, Math.max(0, rate * 100)) : 0;
  return `<div class="progress ${tone}"><span style="width:${pct.toFixed(1)}%"></span></div>`;
}

function renderMarkdownLite(source) {
  const lines = esc(source ?? '').split(/\r?\n/);
  const out = [];
  let listType = null;
  const closeList = () => {
    if (listType) {
      out.push(listType === 'ul' ? '</ul>' : '</ol>');
      listType = null;
    }
  };
  const inline = (text) => text
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      closeList();
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = Math.min(4, heading[1].length + 2);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    if (ul) {
      if (listType !== 'ul') {
        closeList();
        out.push('<ul>');
        listType = 'ul';
      }
      out.push(`<li>${inline(ul[1])}</li>`);
      continue;
    }
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) {
      if (listType !== 'ol') {
        closeList();
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${inline(ol[1])}</li>`);
      continue;
    }
    if (line.startsWith('&gt;')) {
      closeList();
      out.push(`<blockquote>${inline(line.slice(4))}</blockquote>`);
      continue;
    }
    closeList();
    out.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  return out.join('');
}

function errorMessage(error) {
  return error?.message || '操作失败，请稍后再试。';
}

/* --------------------------- app shell ---------------------------- */

function renderShell() {
  const nav = NAV.find((n) => n.id === app.route) ?? NAV[0];
  document.title = `${nav.label} · 本机灵活账本`;
  const initial = esc((app.user?.username ?? '?').slice(0, 1).toUpperCase());
  const mobileRoutes = ['dashboard', 'transactions', 'budget'];
  root.innerHTML = `
    <div class="app-shell">
      <aside class="sidebar">
        <a class="brand-lockup small" href="#/dashboard">
          <div class="brand-seal">${icon('layers', 21)}</div>
          <div><strong>本机灵活账本</strong><span>LOCAL FLEX LEDGER</span></div>
        </a>
        <nav class="nav" aria-label="主导航">
          ${NAV.map((n) => `<a href="#/${n.id}" class="nav-item ${n.id === app.route ? 'active' : ''}" ${n.id === app.route ? 'aria-current="page"' : ''}>${icon(n.icon, 18)}<span>${esc(n.label.replace('账户与储蓄', '账户').replace('课时收入', '课时').replace('比赛代管', '代管').replace('月度对账', '对账').replace('AI 总结', 'AI 总结'))}</span></a>`).join('')}
        </nav>
        <div class="sidebar-bottom">
          <div class="sidebar-user">
            <div class="avatar">${initial}</div>
            <div class="sidebar-user-name"><strong>${esc(app.user?.username ?? '')}</strong><span>${icon('lock', 11)} 本机加密</span></div>
            <button class="icon-btn light" type="button" data-action="logout" title="退出登录" aria-label="退出登录">${icon('logout', 17)}</button>
          </div>
        </div>
      </aside>
      <main class="main-col">
        <header class="topbar">
          <div class="topbar-context"><strong>${esc(nav.label)}</strong></div>
          <div class="topbar-mobile-brand">
            <span class="brand-seal">${icon('layers', 17)}</span>
            <strong>${esc(nav.label)}</strong>
          </div>
          <div class="topbar-right">
            <label class="month-picker" title="切换当前月份">
              <span>${icon('budget', 15)}</span>
              <input type="month" id="monthPicker" value="${esc(app.month)}" aria-label="当前月份">
            </label>
            <button type="button" id="saveBadge" class="sync-pill ok" data-action="sync-info" aria-label="多端同步"></button>
            <button class="icon-btn top-logout" type="button" data-action="logout" title="退出登录" aria-label="退出登录">${icon('logout', 16)}</button>
          </div>
        </header>
        ${app.syncConflict
          ? `<button type="button" class="sync-banner danger" data-action="sync-info">${icon('sync', 16)}<span>其他设备有新版本</span><b>处理</b></button>`
          : app.pendingRemote
            ? `<button type="button" class="sync-banner" data-action="sync-info">${icon('sync', 16)}<span>有新的同步更新</span><b>查看</b></button>`
            : ''}
        <div id="view" class="view"></div>
      </main>
      <nav class="mobile-bar" aria-label="手机导航">
        <a href="#/dashboard" class="${app.route === 'dashboard' ? 'active' : ''}">${icon('dashboard', 20)}<span>总览</span></a>
        <a href="#/transactions" class="${app.route === 'transactions' ? 'active' : ''}">${icon('ledger', 20)}<span>流水</span></a>
        <button type="button" class="mobile-fab" data-action="tx-new" aria-label="记一笔">${icon('plus', 25)}</button>
        <a href="#/budget" class="${app.route === 'budget' ? 'active' : ''}">${icon('budget', 20)}<span>预算</span></a>
        <button type="button" class="${mobileRoutes.includes(app.route) ? '' : 'active'}" data-action="mobile-more">${icon('more', 21)}<span>更多</span></button>
      </nav>
    </div>`;
  renderView();
  updateSaveBadge();
}

function renderView() {
  const view = document.getElementById('view');
  if (!view || !app.state) return;
  const routes = {
    dashboard: renderDashboard,
    transactions: renderTransactions,
    budget: renderBudget,
    lessons: renderLessons,
    competitions: renderCompetitions,
    memos: renderMemos,
    accounts: renderAccounts,
    reconcile: renderReconcile,
    ai: renderAiPage,
    settings: renderSettings,
  };
  const fn = routes[app.route] ?? renderDashboard;
  view.innerHTML = fn();
}

/* --------------------------- dashboard ---------------------------- */

function recentTransactions(limit = 6) {
  return app.state.transactions
    .filter((tx) => !isVoid(tx))
    .slice()
    .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')) || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    .slice(0, limit);
}

function hasAnyLedgerData() {
  const s = app.state;
  return (
    s.transactions.length > 0 ||
    s.budgets.length > 0 ||
    s.lessons.length > 0 ||
    s.competitions.length > 0 ||
    s.memos.length > 0 ||
    s.accounts.some((a) => a.openingBalance !== null)
  );
}

function renderDashboardLegacy() {
  const state = app.state;
  const month = app.month;
  const ms = monthSummary(state, month);
  const acct = accountBalances(state);
  const custody = custodySummary(state);
  const budget = budgetSummary(state, month);
  const rec = reconcileFor(state, month);
  const available = overallAvailable(state, month);
  const goal = state.preferences.savingsGoal;
  const savingsRate = goal && goal > 0 && acct.savingsBalance !== null ? acct.savingsBalance / goal : null;
  const trend = trendData(state, month, 6);
  const trendMax = Math.max(1, ...trend.map((t) => Math.max(t.income, t.expense)));
  const recent = recentTransactions(6);
  const breakdown = attributeBreakdown(state, month);
  const showActual = ms.hasEntries;
  const show = (value) => (showActual ? fmtMoney(value) : '暂无');
  const onboarding = !hasAnyLedgerData();

  const cardsOne = [
    kpi('本月实际个人收入', show(ms.personalIncome), showActual ? '已到账，不含报销到账' : '本月暂无有效流水', 'tone-green'),
    kpi('本月实际个人支出', show(ms.expense), showActual ? '只统计个人支出属性' : '本月暂无有效流水', 'tone-red'),
    kpi('本月报销到账', show(ms.reimbursement), showActual ? '单独列示，不计入课时收入' : '本月暂无有效流水', 'tone-gold'),
    kpi('本月个人资金净变动', show(ms.net), showActual ? '收入 + 报销 − 支出' : '本月暂无有效流水', 'tone-dark'),
  ].join('');
  const cardsTwo = [
    kpi('账面总余额', acct.complete ? fmtMoney(acct.totalBalance) : '待盘点', acct.complete ? `含锁定资产 ${fmtMoney(acct.lockedBalance)}` : `${acct.unknownAccounts.length} 个账户未填期初`, ''),
    kpi('可用账户余额', acct.complete ? fmtMoney(acct.usableBalance) : '待盘点', '不含锁定定期', ''),
    kpi('应有代管资金结存', custody.required === null ? '待填' : fmtMoney(custody.required), custody.events.length ? `${custody.events.length} 个比赛/活动` : '暂无代管事项', 'tone-gold'),
    kpi('储蓄目标完成率', savingsRate === null ? (goal ? '待盘点' : '未设目标') : fmtPercent(acct.savingsBalance, goal), goal ? `目标 ${fmtMoney(goal)}` : '可在「账户与储蓄」设置', ''),
  ].join('');
  const cardsThree = [
    kpi('代管资金尚需补回', custody.shortage === null ? '待填' : fmtMoney(custody.shortage), custody.shortage === null ? '在「比赛代管」核实占用与补回' : '被个人占用 − 已补回', custody.shortage > 0 ? 'tone-red' : ''),
    kpi('近期个人待付款义务', rec.obligations === null ? '待填' : fmtMoney(rec.obligations), rec.obligations === null ? '到「月度对账」填写' : '尚未支付且未入流水', ''),
    kpi('个人可用资金（估算）', available === null ? '待填' : fmtMoney(available), '可用账户余额 − 代管结存 − 近期义务', 'tone-primary'),
    kpi('本月预算余量', budget.hasBudget ? fmtMoney(budget.remaining) : '未设预算', budget.hasBudget ? `预算 ${fmtMoney(budget.totalBudget)} · 已用 ${fmtPercent(budget.actual, budget.totalBudget)}` : '到「预算」添加本月科目', budget.hasBudget && budget.remaining < 0 ? 'tone-red' : ''),
  ].join('');

  const onboardingHtml = onboarding
    ? `<section class="onboarding">
        <div class="onboarding-mark">${icon('sparkles', 26)}</div>
        <div class="onboarding-copy"><p class="eyebrow">START HERE</p><h3>这是一个干净的本机账本模板</h3><p>先用三分钟做三件事：盘点账户期初 → 记下第一笔真实流水 → 设一个本月预算。所有数字只存在你的电脑里。</p></div>
        <div class="onboarding-steps">
          <a href="#/accounts" class="onboard-step"><span>1</span><div><strong>盘点账户</strong><small>填写期初余额</small></div>${icon('chevron', 16)}</a>
          <button class="onboard-step" type="button" data-action="tx-new"><span>2</span><div><strong>记一笔</strong><small>真实资金进出</small></div>${icon('chevron', 16)}</button>
          <a href="#/budget" class="onboard-step"><span>3</span><div><strong>设预算</strong><small>本月计划支出</small></div>${icon('chevron', 16)}</a>
        </div>
      </section>`
    : '';

  const breakdownHtml = showActual
    ? `<table class="table compact breakdown-table">
        <thead><tr><th>资金属性</th><th class="num">进入账户</th><th class="num">离开账户</th><th class="num">净影响</th></tr></thead>
        <tbody>${breakdown.map((r) => `<tr><td><span class="attr-dot ${impactTone(r.impact)}"></span>${esc(r.name)}</td><td class="num">${fmtMoney(r.inflow)}</td><td class="num">${fmtMoney(r.outflow)}</td><td class="num ${r.net > 0 ? 'pos' : r.net < 0 ? 'neg' : ''}">${fmtSigned(r.net)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td>合计（全部资金进出）</td><td class="num">${fmtMoney(breakdown.reduce((n, r) => n + r.inflow, 0))}</td><td class="num">${fmtMoney(breakdown.reduce((n, r) => n + r.outflow, 0))}</td><td class="num">${fmtSigned(breakdown.reduce((n, r) => n + r.net, 0))}</td></tr></tfoot>
      </table>`
    : emptyState('本月还没有流水', '记下第一笔实际发生的资金进出，资金属性会自动区分个人收入、支出与往来。', `<button class="btn primary small" type="button" data-action="tx-new">${icon('plus', 16)} 记一笔</button>`);

  const trendHtml = `<div class="trend-chart" role="img" aria-label="近六个月收入与支出柱状图">
      <div class="trend-legend"><span><i class="legend-dot income"></i>资金流入</span><span><i class="legend-dot expense"></i>个人支出</span></div>
      <div class="trend-bars">
        ${trend.map((t) => `<div class="trend-col ${t.month === month ? 'current' : ''}">
          <div class="trend-bar-area">
            <span class="bar income" style="height:${t.income ? Math.max(5, (t.income / trendMax) * 100) : 0}%" title="${esc(monthLabel(t.month))} 流入 ${fmtMoney(t.income)}"></span>
            <span class="bar expense" style="height:${t.expense ? Math.max(5, (t.expense / trendMax) * 100) : 0}%" title="${esc(monthLabel(t.month))} 支出 ${fmtMoney(t.expense)}"></span>
          </div>
          <span class="trend-label">${Number(t.month.slice(5))}月</span>
        </div>`).join('')}
      </div>
    </div>`;

  const recentHtml = recent.length
    ? `<div class="table-wrap"><table class="table compact recent-table"><thead><tr><th>日期</th><th>摘要</th><th class="num">金额</th></tr></thead><tbody>${recent.map((tx) => {
        const attr = attributeOf(state, tx);
        return `<tr><td class="nowrap muted">${esc(fmtDate(tx.date))}</td><td><button class="linklike" type="button" data-action="tx-edit" data-id="${esc(tx.id)}">${esc(tx.desc || '未填写摘要')}</button><small class="subline">${esc(attr?.name ?? '未设置属性')}</small></td><td class="num ${tx.flow === 'in' ? 'pos' : 'neg'}">${tx.flow === 'in' ? '+' : '−'}${fmtMoney(tx.amount)}</td></tr>`;
      }).join('')}</tbody></table></div>`
    : `<div class="soft-empty">本月还没有可显示的流水。<button class="linklike" type="button" data-action="tx-new">记下第一笔 →</button></div>`;

  const budgetTop = budget.hasBudget
    ? `<div class="budget-snapshot">
        <div class="snapshot-top"><div><span>本月预算</span><strong>${fmtMoney(budget.totalBudget)}</strong></div><div><span>已使用</span><strong class="${budget.remaining < 0 ? 'neg' : ''}">${fmtMoney(budget.actual)}</strong></div><div><span>余量</span><strong class="${budget.remaining < 0 ? 'neg' : 'pos'}">${fmtMoney(budget.remaining)}</strong></div></div>
        ${progressBar(budget.rate, budget.rate > 1 ? 'over' : '')}
        <div class="snapshot-lines">${budget.rows.slice().sort((a, b) => b.actual - a.actual).slice(0, 5).map((r) => `<div class="snapshot-line"><div><span>${esc(r.categoryName)}</span><small>${fmtMoney(r.actual)} / ${r.amount === null ? '—' : fmtMoney(r.amount)}</small></div>${progressBar(r.rate, r.rate > 1 ? 'over' : '')}</div>`).join('')}</div>
        ${budget.unbudgetedActual > 0 ? `<p class="tiny-warning">另有未列入预算的个人支出 ${fmtMoney(budget.unbudgetedActual)}</p>` : ''}
        <a class="linklike" href="#/budget">查看预算详情 →</a>
      </div>`
    : `<div class="soft-empty">本月尚未设预算。预算不是限死消费，是提前给必要支出留位置。<br><a class="linklike" href="#/budget">去设置本月预算 →</a></div>`;

  return `
    ${pageHeader(
      `${monthLabel(month)} · 总览`,
      `这是你本机上的数字。${showActual ? `本月已录入 ${ms.count} 笔有效流水。` : '本月尚无有效流水，卡片以“—”代替 0。'}`,
      `<button class="btn ghost" type="button" data-action="go-reconcile">${icon('check', 16)} 月度对账</button><button class="btn primary" type="button" data-action="tx-new">${icon('plus', 16)} 记一笔</button>`,
    )}
    ${onboardingHtml}
    <section class="kpi-grid four">${cardsOne}</section>
    <section class="kpi-grid four">${cardsTwo}</section>
    <section class="kpi-grid four">${cardsThree}</section>
    <div class="dash-grid">
      <section class="card pad">
        <div class="card-head"><div><p class="eyebrow">CASH FLOW</p><h3>本月资金属性明细</h3></div><span class="hint">代收、划转、往来不进个人收支</span></div>
        ${breakdownHtml}
      </section>
      <section class="card pad">
        <div class="card-head"><div><p class="eyebrow">LAST 6 MONTHS</p><h3>近六个月走势</h3></div></div>
        ${trendHtml}
      </section>
    </div>
    <div class="dash-grid even">
      <section class="card pad">
        <div class="card-head"><div><p class="eyebrow">RECENT</p><h3>最近流水</h3></div><a class="linklike" href="#/transactions">全部流水 →</a></div>
        ${recentHtml}
      </section>
      <section class="card pad">
        <div class="card-head"><div><p class="eyebrow">BUDGET PULSE</p><h3>预算脉搏</h3></div><a class="linklike" href="#/budget">编辑预算 →</a></div>
        ${budgetTop}
      </section>
    </div>
    <p class="dashboard-foot">${icon('lock', 14)} 所有计算都在本机完成；除非你在「AI 总结」里主动点击调用，否则没有任何财务数据离开这台电脑。</p>`;
}

/* --------------------------- dashboard v2 ------------------------- */

function renderDashboard() {
  const state = app.state;
  const month = app.month;
  const ms = monthSummary(state, month);
  const acct = accountBalances(state);
  const custody = custodySummary(state);
  const budget = budgetSummary(state, month);
  const lessons = lessonsSummary(state);
  const memos = memoSummary(state);
  const rec = reconcileFor(state, month);
  const available = overallAvailable(state, month);
  const goal = state.preferences.savingsGoal;
  const recent = recentTransactions(5);
  const trend = trendData(state, month, 6);
  const trendMax = Math.max(1, ...trend.map((t) => Math.max(t.income, t.expense)));
  const show = (value) => (ms.hasEntries ? fmtMoney(value) : '暂无');
  const heroValue = available !== null ? fmtMoney(available) : acct.complete ? fmtMoney(acct.totalBalance) : '待盘点';
  const heroLabel = available !== null ? '可用资金' : '账面总余额';

  const alerts = [];
  if (!acct.complete) alerts.push({ href: '#/accounts', text: `${acct.unknownAccounts.length} 个账户待盘点`, tone: 'amber', icon: 'wallet' });
  if (budget.hasBudget && budget.remaining < 0) alerts.push({ href: '#/budget', text: `预算超支 ${fmtMoney(-budget.remaining)}`, tone: 'red', icon: 'budget' });
  if (custody.shortage > 0) alerts.push({ href: '#/competitions', text: `代管待补回 ${fmtMoney(custody.shortage)}`, tone: 'red', icon: 'users' });
  if (lessons.outstanding !== null && lessons.outstanding > 0) alerts.push({ href: '#/lessons', text: `未收课时 ${fmtMoney(lessons.outstanding)}`, tone: 'gold', icon: 'book' });
  if (memos.confirmedPending > 0) alerts.push({ href: '#/memos', text: `待落实 ${fmtMoney(memos.confirmedPending)}`, tone: 'amber', icon: 'bookmark' });
  if (rec.obligations === null && hasAnyLedgerData()) alerts.push({ href: '#/reconcile', text: '待填近期义务', tone: 'slate', icon: 'check' });

  const alertsHtml = alerts.length
    ? `<div class="home-alerts">${alerts.slice(0, 6).map((a) => `<a class="alert-chip ${a.tone}" href="${a.href}">${icon(a.icon, 15)}<span>${esc(a.text)}</span>${icon('chevron', 13)}</a>`).join('')}</div>`
    : '';

  const trendHtml = `<div class="trend-chart" role="img" aria-label="近六个月收入与支出柱状图">
      <div class="trend-bars">
        ${trend.map((t) => `<div class="trend-col ${t.month === month ? 'current' : ''}">
          <div class="trend-bar-area">
            <span class="bar income" style="height:${t.income ? Math.max(4, (t.income / trendMax) * 100) : 0}%" title="${esc(monthLabel(t.month))} 收入 ${fmtMoney(t.income)}"></span>
            <span class="bar expense" style="height:${t.expense ? Math.max(4, (t.expense / trendMax) * 100) : 0}%" title="${esc(monthLabel(t.month))} 支出 ${fmtMoney(t.expense)}"></span>
          </div>
          <span class="trend-label">${Number(t.month.slice(5))}月</span>
        </div>`).join('')}
      </div>
      <div class="trend-legend"><span><i class="legend-dot income"></i>收入</span><span><i class="legend-dot expense"></i>支出</span></div>
    </div>`;

  const colors = ['#1f8068', '#d5a145', '#d77b5f', '#4d86a8', '#8a70b3', '#7b9b66', '#bc7b9e', '#918565'];
  const catRows = [...budget.byCat.entries()]
    .map(([id, amount]) => ({ name: state.categories.find((c) => c.id === id)?.name ?? '未分类', amount }))
    .filter((r) => r.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const expenseTotal = catRows.reduce((n, r) => n + r.amount, 0);
  const topCats = catRows.slice(0, 6);
  const otherAmount = catRows.slice(6).reduce((n, r) => n + r.amount, 0);
  if (otherAmount > 0) topCats.push({ name: '其他', amount: otherAmount });
  let cursor = 0;
  const donutParts = [];
  topCats.forEach((r, i) => {
    const start = cursor;
    cursor += expenseTotal > 0 ? (r.amount / expenseTotal) * 100 : 0;
    donutParts.push(`${colors[i % colors.length]} ${start.toFixed(2)}% ${cursor.toFixed(2)}%`);
  });
  const categoriesHtml = expenseTotal > 0
    ? `<div class="category-chart">
        <div class="donut" style="background:conic-gradient(${donutParts.join(',')})"><div><strong>${fmtMoney(expenseTotal)}</strong><span>本月支出</span></div></div>
        <div class="donut-legend">${topCats.map((r, i) => `<div><i style="background:${colors[i % colors.length]}"></i><span>${esc(r.name)}</span><small>${fmtPercent(r.amount, expenseTotal, 0)}</small><b>${fmtMoney(r.amount)}</b></div>`).join('')}</div>
      </div>`
    : `<div class="soft-empty">本月还没有支出记录。<button class="linklike" type="button" data-action="tx-new">记一笔 →</button></div>`;
  const chartMode = app.dashChart === 'categories' ? 'categories' : 'trend';
  const chartHtml = `<section class="card pad chart-card">
      <div class="card-head"><h3>${chartMode === 'trend' ? '收支趋势' : '支出分类'}</h3><div class="seg-control"><button type="button" data-action="dash-chart" data-mode="trend" class="${chartMode === 'trend' ? 'active' : ''}">趋势</button><button type="button" data-action="dash-chart" data-mode="categories" class="${chartMode === 'categories' ? 'active' : ''}">分类</button></div></div>
      ${chartMode === 'trend' ? trendHtml : categoriesHtml}
    </section>`;

  const budgetHtml = budget.hasBudget
    ? `<div class="budget-mini">
        <div class="budget-mini-head"><div><span>剩余</span><strong class="${budget.remaining < 0 ? 'neg' : 'pos'}">${fmtMoney(budget.remaining)}</strong></div><div class="mini-ring" style="--pct:${Math.min(100, Math.max(0, (budget.rate ?? 0) * 100)).toFixed(1)}"><span>${(Math.min(1, budget.rate ?? 0) * 100).toFixed(0)}%</span></div></div>
        ${progressBar(budget.rate, budget.rate > 1 ? 'over' : '')}
        <div class="budget-mini-meta"><span>已用 ${fmtMoney(budget.actual)}</span><span>预算 ${fmtMoney(budget.totalBudget)}</span></div>
        <div class="budget-mini-list">${budget.rows.slice().sort((a, b) => b.actual - a.actual).slice(0, 3).map((r) => `<div><span>${esc(r.categoryName)}</span><b class="${r.remaining !== null && r.remaining < 0 ? 'neg' : ''}">${fmtMoney(r.actual)}</b></div>`).join('')}</div>
        <a class="more-link" href="#/budget">管理预算 ${icon('chevron', 14)}</a>
      </div>`
    : `<div class="soft-empty">本月未设预算。<a class="linklike" href="#/budget">去设置 →</a></div>`;
  const budgetCard = `<section class="card pad budget-card"><div class="card-head"><h3>预算</h3><a class="more-link" href="#/budget">全部 ${icon('chevron', 14)}</a></div>${budgetHtml}</section>`;

  const recentHtml = recent.length
    ? `<div class="recent-list">${recent.map((tx) => {
        const attr = attributeOf(state, tx);
        const cat = categoryOf(state, tx);
        return `<button type="button" class="recent-row" data-action="tx-edit" data-id="${esc(tx.id)}">
          <span class="tx-ico ${impactTone(attr?.impact)}">${icon(tx.flow === 'in' ? 'arrowDown' : 'arrowUp', 16)}</span>
          <span class="recent-main"><strong>${esc(tx.desc || '未填写摘要')}</strong><small>${esc(cat?.name ?? '未分类')} · ${esc(fmtDate(tx.date).slice(5))}</small></span>
          <span class="recent-amt ${tx.flow === 'in' ? 'pos' : 'neg'}">${tx.flow === 'in' ? '+' : '−'}${fmtMoney(tx.amount)}</span>
        </button>`;
      }).join('')}</div>`
    : `<div class="soft-empty">还没有流水。<button class="linklike" type="button" data-action="tx-new">记下第一笔 →</button></div>`;

  const savingsChip = goal && acct.savingsBalance !== null
    ? `<span class="hero-chip">${icon('budget', 13)} 储蓄 ${fmtPercent(acct.savingsBalance, goal)}</span>`
    : '';
  const budgetChip = budget.hasBudget ? `<span class="hero-chip ${budget.remaining < 0 ? 'warn' : ''}">${icon('budget', 13)} 预算余量 ${fmtMoney(budget.remaining)}</span>` : '';

  return `
    <div class="home-top">
      <section class="home-hero">
        <div class="hero-glow"></div>
        <div class="hero-topline"><span>${esc(monthLabel(month))}</span><span class="hero-type">${heroLabel}${available === null ? ' · 估算' : ''}</span></div>
        <div class="home-balance">${heroValue}</div>
        <div class="hero-chips">
          <span class="hero-chip">${icon('wallet', 13)} 账面 ${acct.complete ? fmtMoney(acct.totalBalance) : '待盘点'}</span>
          ${budgetChip}${savingsChip}
        </div>
        <div class="hero-actions"><button class="btn hero-primary" type="button" data-action="tx-new">${icon('plus', 17)} 记一笔</button><a class="btn hero-ghost" href="#/reconcile">${icon('check', 16)} 对账</a></div>
      </section>
      <section class="home-metrics">
        <div class="metric"><span>收入</span><strong class="pos">${show(ms.personalIncome)}</strong><small>报销 ${show(ms.reimbursement)}</small></div>
        <div class="metric"><span>支出</span><strong class="neg">${show(ms.expense)}</strong><small>${ms.hasEntries ? `${ms.count} 笔有效` : '本月暂无'}</small></div>
        <div class="metric"><span>结余</span><strong>${show(ms.net)}</strong><small>收入 + 报销 − 支出</small></div>
        <div class="metric"><span>代管</span><strong>${custody.required === null ? '待填' : fmtMoney(custody.required)}</strong><small>${custody.shortage > 0 ? `<span class="neg">缺口 ${fmtMoney(custody.shortage)}</span>` : '应有结存'}</small></div>
      </section>
    </div>
    ${alertsHtml}
    <div class="home-grid">${chartHtml}${budgetCard}</div>
    <section class="card pad recent-card">
      <div class="card-head"><h3>最近流水</h3><a class="more-link" href="#/transactions">全部 ${icon('chevron', 14)}</a></div>
      ${recentHtml}
    </section>`;
}

/* --------------------------- transactions ------------------------- */

function filteredTransactions() {
  const f = app.txFilters;
  const q = f.search.trim().toLowerCase();
  return app.state.transactions
    .filter((tx) => {
      if (f.month !== 'all' && tx.date.slice(0, 7) !== f.month) return false;
      if (f.attr && tx.attributeId !== f.attr) return false;
      if (f.category && tx.categoryId !== f.category) return false;
      if (f.account && tx.accountId !== f.account) return false;
      if (f.status === 'active' && isVoid(tx)) return false;
      if (f.status === 'void' && !isVoid(tx)) return false;
      if (q) {
        const hay = `${tx.desc ?? ''} ${tx.party ?? ''} ${tx.note ?? ''} ${tx.voucher ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .slice()
    .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')) || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
}

function transactionTableHtml() {
  const state = app.state;
  const rows = filteredTransactions();
  const validRows = rows.filter((t) => !isVoid(t));
  const totalIn = validRows.filter((t) => t.flow === 'in').reduce((n, t) => n + (Number(t.amount) || 0), 0);
  const totalOut = validRows.filter((t) => t.flow === 'out').reduce((n, t) => n + (Number(t.amount) || 0), 0);
  const personal = validRows.reduce((n, t) => n + transactionPersonalImpact(state, t), 0);
  const voidCount = rows.length - validRows.length;
  if (!rows.length) {
    const anyThere = state.transactions.some((t) => (app.txFilters.month === 'all' || t.date.slice(0, 7) === app.txFilters.month));
    return `<div class="card pad">${emptyState(
      anyThere ? '没有符合筛选的流水' : '还没有流水记录',
      anyThere ? '换一个月份、关键词或筛选条件试试。' : '记录实际发生的资金进出：收入写流入，消费写流出，往来与划转也照实记。',
      anyThere ? '' : `<button class="btn primary small" type="button" data-action="tx-new">${icon('plus', 16)} 记一笔</button>`,
    )}</div>`;
  }
  return `<section class="card table-card">
      <div class="table-summary">
        <div><span>显示 <strong>${validRows.length}</strong> 笔有效${voidCount ? `，另有 <strong>${voidCount}</strong> 笔作废` : ''}</span></div>
        <div class="summary-pills"><span class="pill positive">流入 ${fmtMoney(totalIn)}</span><span class="pill negative">流出 ${fmtMoney(totalOut)}</span><span class="pill neutral">个人净影响 ${fmtSigned(personal)}</span></div>
      </div>
      <div class="table-wrap"><table class="table tx-table">
        <thead><tr><th>日期</th><th>摘要</th><th>资金属性</th><th>分类</th><th class="num">收入</th><th class="num">支出</th><th>账户</th><th>状态</th><th class="actions-col">操作</th></tr></thead>
        <tbody>${rows.map((tx) => {
          const attr = attributeOf(state, tx);
          const cat = categoryOf(state, tx);
          const acc = accountOf(state, tx);
          const voided = isVoid(tx);
          return `<tr class="${voided ? 'is-void' : ''}">
            <td class="nowrap muted">${esc(fmtDate(tx.date))}</td>
            <td class="desc-cell"><span class="strong">${esc(tx.desc || '未填写摘要')}</span>${tx.party ? `<small class="subline">${esc(tx.party)}</small>` : ''}${tx.note ? `<small class="note-line" title="${esc(tx.note)}">${esc(truncate(tx.note, 44))}</small>` : ''}</td>
            <td>${badge(attr?.name ?? '未设置', impactTone(attr?.impact))}</td>
            <td>${esc(cat?.name ?? '未分类')}</td>
            <td class="num ${tx.flow === 'in' ? 'pos' : 'faint'}">${tx.flow === 'in' ? fmtMoney(tx.amount) : '—'}</td>
            <td class="num ${tx.flow === 'out' ? 'neg' : 'faint'}">${tx.flow === 'out' ? fmtMoney(tx.amount) : '—'}</td>
            <td>${esc(acc?.name ?? '未匹配账户')}</td>
            <td>${voided ? badge('作废', 'mute') : statusBadge(tx.status || '已确认')}</td>
            <td class="row-actions"><button class="icon-btn" type="button" data-action="tx-edit" data-id="${esc(tx.id)}" title="编辑">${icon('edit', 16)}</button><button class="icon-btn ${voided ? '' : 'hover-danger'}" type="button" data-action="${voided ? 'tx-restore' : 'tx-void'}" data-id="${esc(tx.id)}" title="${voided ? '恢复有效' : '标为作废'}">${icon(voided ? 'check' : 'trash', 16)}</button></td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>
    </section>`;
}

function renderTransactions() {
  const f = app.txFilters;
  const months = new Set(stateMonths());
  months.add(app.month);
  if (f.month !== 'all') months.add(f.month);
  const monthOptions = [...months].filter(isValidMonth).sort().reverse().map((m) => opt(m, monthLabel(m), m === f.month)).join('');
  const filtersActive = f.search || f.attr || f.category || f.account || f.status !== 'active' || f.month !== app.month;
  return `
    ${pageHeader('流水账', '', `<button class="btn primary" type="button" data-action="tx-new">${icon('plus', 16)} 记一笔</button>`)}
    <section class="card pad filters-card">
      <div class="filters-row">
        <label class="search-box">${icon('ledger', 17)}<input id="txSearch" type="search" placeholder="搜索摘要、对方、备注、凭证号…" value="${esc(f.search)}" autocomplete="off"></label>
        <select id="txMonthFilter" data-tx-filter="month" aria-label="筛选月份">${monthOptions}${opt('all', '全部月份', f.month === 'all')}</select>
        <select id="txAttrFilter" data-tx-filter="attr" aria-label="筛选资金属性">${opt('', '全部资金属性', !f.attr)}${attrSelectOptions(f.attr)}</select>
        <select id="txCategoryFilter" data-tx-filter="category" aria-label="筛选分类">${opt('', '全部分类', !f.category)}${categorySelectOptions(f.category)}</select>
        <select id="txAccountFilter" data-tx-filter="account" aria-label="筛选账户">${opt('', '全部账户', !f.account)}${accountSelectOptions(f.account)}</select>
        <select id="txStatusFilter" data-tx-filter="status" aria-label="筛选状态">${opt('active', '有效流水', f.status === 'active')}${opt('void', '仅看作废', f.status === 'void')}${opt('all', '有效 + 作废', f.status === 'all')}</select>
        ${filtersActive ? `<button class="btn ghost small" type="button" data-action="tx-clear-filters">重置筛选</button>` : ''}
      </div>
    </section>
    <div id="txResults">${transactionTableHtml()}</div>
    <p class="page-footnote">口径：资金属性决定是否计入个人收支；收入金额表示钱进入账户，支出金额表示钱离开账户。代收代付、储蓄划转、其他往来会影响账户余额，但不会直接变成收入或消费。</p>`;
}

function stateMonths() {
  const set = new Set();
  for (const tx of app.state.transactions) if (isValidMonth(tx.date?.slice(0, 7))) set.add(tx.date.slice(0, 7));
  for (const b of app.state.budgets) if (isValidMonth(b.month)) set.add(b.month);
  for (const l of app.state.lessons) if (isValidMonth(l.month)) set.add(l.month);
  for (const m of Object.keys(app.state.reconciliations ?? {})) if (isValidMonth(m)) set.add(m);
  return [...set];
}

function refreshTxResults() {
  const target = document.getElementById('txResults');
  if (target) target.innerHTML = transactionTableHtml();
}

/* ----------------------------- budget ----------------------------- */

function renderBudget() {
  const state = app.state;
  const month = app.month;
  const bs = budgetSummary(state, month);
  const prev = previousMonth(month);
  const prevCount = budgetsForMonth(state, prev).length;
  const ms = monthSummary(state, month);
  const rowsHtml = bs.rows.length
    ? `<div class="table-wrap"><table class="table budget-table">
        <thead><tr><th>分类</th><th class="num">月度预算</th><th class="num">本月实际</th><th class="num">余量</th><th>使用进度</th><th>备注</th><th class="actions-col">操作</th></tr></thead>
        <tbody>${bs.rows.map((r) => {
          const over = r.remaining !== null && r.remaining < 0;
          return `<tr>
            <td><span class="strong">${esc(r.categoryName)}</span></td>
            <td class="num">${fmtMoney(r.amount)}</td>
            <td class="num">${fmtMoney(r.actual)}</td>
            <td class="num ${over ? 'neg' : r.remaining > 0 ? 'pos' : ''}">${r.remaining === null ? '—' : `${over ? '超 ' : ''}${fmtMoney(Math.abs(r.remaining))}`}</td>
            <td class="progress-cell">${progressBar(r.rate, over ? 'over' : '')}<small class="muted">${r.rate === null ? '—' : fmtPercent(r.actual, r.amount)}</small></td>
            <td class="note-cell">${esc(r.note || '—')}</td>
            <td class="row-actions"><button class="icon-btn" type="button" data-action="budget-edit" data-id="${esc(r.id)}" title="编辑">${icon('edit', 16)}</button><button class="icon-btn hover-danger" type="button" data-action="budget-delete" data-id="${esc(r.id)}" title="删除">${icon('trash', 16)}</button></td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>`
    : emptyState('本月还没有预算科目', '预算不是限制生活，而是提前把必要支出留出来。先添加餐饮、交通、医疗等本月需要的科目。', `<button class="btn primary small" type="button" data-action="budget-new">${icon('plus', 16)} 添加预算科目</button>`);
  const unbudgeted = bs.unbudgetedActual > 0
    ? `<div class="inline-alert amber">${icon('info', 17)}<div><strong>有 ${fmtMoney(bs.unbudgetedActual)} 的个人支出还没有列入预算表</strong><span>可以新增对应分类的预算，或查看流水里是否分类不合适。</span></div></div>`
    : '';
  const copyAction = prevCount > 0 ? `<button class="btn ghost" type="button" data-action="budget-copy-prev">${icon('copy', 16)} 复制上月预算（${prevCount} 项）</button>` : '';
  return `
    ${pageHeader('预算', '', `${copyAction}<button class="btn primary" type="button" data-action="budget-new">${icon('plus', 16)} 添加预算</button>`)}
    <section class="kpi-grid four">
      ${kpi('月度预算合计', bs.hasBudget ? fmtMoney(bs.totalBudget) : '未设预算', bs.hasBudget ? `${bs.rows.length} 个预算科目` : '先添加一个科目', 'tone-gold')}
      ${kpi('本月实际个人支出', fmtMoney(ms.expense), ms.hasEntries ? `来自 ${ms.count} 笔有效流水` : '本月暂无有效流水', 'tone-red')}
      ${kpi('预算余量', bs.hasBudget ? fmtMoney(bs.remaining) : '—', bs.hasBudget ? (bs.remaining < 0 ? '已超过预算，控制在非必要支出' : '预算合计 − 实际支出') : '设预算后自动计算', bs.hasBudget && bs.remaining < 0 ? 'tone-red' : 'tone-green')}
      ${kpi('预算执行率', bs.rate !== null ? fmtPercent(bs.actual, bs.totalBudget) : '—', bs.rate !== null && bs.rate > 1 ? '超过 100%，请看超支分类' : '实际支出 ÷ 预算合计', bs.rate !== null && bs.rate > 1 ? 'tone-red' : '')}
    </section>
    ${unbudgeted}
    <section class="card table-card">${rowsHtml}</section>
    <div class="two-notes">
      <div class="note-card">${icon('info', 18)}<div><strong>预算不是实际支出</strong><p>只有流水账中资金属性为「个人支出」、方向为流出的有效记录才计入“本月实际”。应计课时、预计收入、代收朋友款、储蓄划转都不算。</p></div></div>
      <div class="note-card">${icon('shield', 18)}<div><strong>必要餐食和医疗不压缩</strong><p>预算余量不是越高越好。先保障必要需求，再看可调整的弹性支出；储蓄不能建立在饿肚子或停药上。</p></div></div>
    </div>`;
}

/* ----------------------------- lessons ---------------------------- */

function renderLessons() {
  const state = app.state;
  const ls = lessonsSummary(state);
  const rowsHtml = ls.rows.length
    ? `<div class="table-wrap"><table class="table lessons-table">
        <thead><tr><th>归属月份</th><th>来源 / 机构</th><th>项目 / 计费依据</th><th class="num">已完成应计</th><th class="num">后续预计</th><th class="num">已到账</th><th class="num">未收（自动）</th><th>状态 / 备注</th><th class="actions-col">操作</th></tr></thead>
        <tbody>${ls.rows.map((l) => `<tr>
          <td class="nowrap muted">${esc(l.month ?? '—')}</td>
          <td><span class="strong">${esc(l.source || '未填写')}</span></td>
          <td class="desc-cell">${esc(l.basis || '—')}</td>
          <td class="num">${l.accrued === null ? '—' : fmtMoney(l.accrued)}</td>
          <td class="num">${l.expected === null ? '—' : fmtMoney(l.expected)}</td>
          <td class="num ${l.received === null ? 'faint' : 'pos'}">${l.received === null ? '待填' : fmtMoney(l.received)}</td>
          <td class="num">${l.due === null ? '<span class="badge amber">待填</span>' : `<strong class="${l.due > 0 ? 'pos' : ''}">${fmtMoney(l.due)}</strong>`}</td>
          <td class="note-cell">${l.status ? statusBadge(l.status) : ''}${l.note ? `<small class="note-line">${esc(l.note)}</small>` : ''}</td>
          <td class="row-actions"><button class="icon-btn" type="button" data-action="lesson-edit" data-id="${esc(l.id)}" title="编辑">${icon('edit', 16)}</button><button class="icon-btn hover-danger" type="button" data-action="lesson-delete" data-id="${esc(l.id)}" title="删除">${icon('trash', 16)}</button></td>
        </tr>`).join('')}</tbody>
      </table></div>`
    : emptyState('还没有课时收入记录', '把已完成但未必到账的应计、后续预计、实际到账分开记。预计与应计都不会自动进入总览的真实收入。', `<button class="btn primary small" type="button" data-action="lesson-new">${icon('plus', 16)} 添加一条收入记录</button>`);
  const receivedWarning = ls.pendingReceivedRows > 0
    ? `<span class="kpi-sub warn-text">${ls.pendingReceivedRows} 行到账金额未填，合计只含已填行；未收暂不能完整计算</span>`
    : `<span class="kpi-sub">按实际到账流水填写</span>`;
  return `
    ${pageHeader('课时', '', `<button class="btn primary" type="button" data-action="lesson-new">${icon('plus', 16)} 添加课程</button>`)}
    <section class="kpi-grid five">
      ${kpi('已完成应计', fmtMoney(ls.accrued), '已经上完课、按约定应计的金额', 'tone-gold')}
      ${kpi('后续预计', fmtMoney(ls.expected), '还没上完，不是应收', '')}
      ${kpi('已到账', fmtMoney(ls.received), receivedWarning, 'tone-green')}
      ${kpi('未收课时费', ls.outstanding === null ? '待补录' : fmtMoney(ls.outstanding), ls.outstanding === null ? `${ls.pendingOutstanding} 行缺少到账数值` : '已完成应计 − 已到账', ls.outstanding === null ? 'tone-red' : 'tone-red')}
      ${kpi('预计总额', fmtMoney(ls.expectedTotal), '已到账前都只是预期', 'tone-dark')}
    </section>
    <section class="card table-card">${rowsHtml}</section>
    <div class="two-notes">
      <div class="note-card">${icon('info', 18)}<div><strong>三种金额不要混</strong><p>已完成应计＝课上完了，按约定单价应收；后续预计＝课还没上完，不算应收；已到账＝实际收到。</p></div></div>
      <div class="note-card">${icon('lock', 18)}<div><strong>到账后记得记流水</strong><p>这里的到账只是核对表。总览的“本月实际个人收入”来自流水账里资金属性为「个人收入」的实际到账；两处请对得上。</p></div></div>
    </div>`;
}

/* --------------------------- competitions ------------------------- */

function statItem(label, value, { tone = '', sub = '' } = {}) {
  return `<div class="stat-item ${tone}"><span>${esc(label)}</span><strong>${value}</strong>${sub ? `<small>${sub}</small>` : ''}</div>`;
}

function renderCompetitions() {
  const state = app.state;
  const custody = custodySummary(state);
  const events = custody.events;
  const eventsHtml = events
    .map((ev) => {
      const participantsHtml = ev.participants.length
        ? `<div class="table-wrap"><table class="table compact participants-table">
            <thead><tr><th>参与者</th><th>角色</th><th class="num">已实收（代管）</th><th class="num">已退对方</th><th class="num">最终应承担净费用</th><th>清算结果</th><th class="actions-col">操作</th></tr></thead>
            <tbody>${ev.participants.map((p) => {
              let settlementHtml = '—';
              if (!p.isSelf) {
                if (p.settlement === null) settlementHtml = badge('待填', 'amber');
                else if (p.settlement > 0) settlementHtml = `<span class="pos strong">应退 ${fmtMoney(p.settlement)}</span>`;
                else if (p.settlement < 0) settlementHtml = `<span class="neg strong">应补 ${fmtMoney(Math.abs(p.settlement))}</span>`;
                else settlementHtml = badge('已结清', 'green');
              }
              return `<tr>
                <td><span class="strong">${esc(p.name || '未命名')}</span>${p.note ? `<small class="note-line">${esc(p.note)}</small>` : ''}</td>
                <td>${p.isSelf ? badge('本人', 'dark') : badge('朋友', 'gold')}</td>
                <td class="num">${p.isSelf ? '—' : p.received === null ? '待填' : fmtMoney(p.received)}</td>
                <td class="num">${p.isSelf ? '—' : fmtMoney(p.refunded ?? 0)}</td>
                <td class="num">${p.finalShare === null ? '待填' : fmtMoney(p.finalShare)}</td>
                <td>${settlementHtml}</td>
                <td class="row-actions"><button class="icon-btn" type="button" data-action="participant-edit" data-event="${esc(ev.id)}" data-id="${esc(p.id)}" title="编辑参与者">${icon('edit', 16)}</button><button class="icon-btn hover-danger" type="button" data-action="participant-delete" data-event="${esc(ev.id)}" data-id="${esc(p.id)}" title="删除参与者">${icon('trash', 16)}</button></td>
              </tr>`;
            }).join('')}</tbody>
          </table></div>`
        : `<div class="soft-empty">还没有参与者。添加本人和朋友的份额，才能计算分摊和应退金额。</div>`;
      const diffTone = ev.allocationDiff !== null && Math.abs(ev.allocationDiff) > 1 ? 'tone-red' : '';
      return `<section class="card pad comp-card">
        <div class="card-head comp-head">
          <div><p class="eyebrow">EVENT · 代管专项</p><h3>${esc(ev.title || '未命名比赛 / 活动')}</h3>${ev.note ? `<p class="comp-note">${esc(ev.note)}</p>` : ''}</div>
          <div class="page-actions">
            <button class="btn ghost small" type="button" data-action="comp-edit" data-id="${esc(ev.id)}">${icon('edit', 15)} 编辑活动</button>
            <button class="btn ghost danger-text small" type="button" data-action="comp-delete" data-id="${esc(ev.id)}">${icon('trash', 15)} 删除</button>
          </div>
        </div>
        <div class="section-label"><span>① 费用与分摊</span><i></i></div>
        <div class="stat-grid five">
          ${statItem('报名/费用总额', ev.totalFee === null ? '待填' : fmtMoney(ev.totalFee), { sub: '三个人或以上合计' })}
          ${statItem('实际已支付', ev.actualPaid === null ? '待填' : fmtMoney(ev.actualPaid), { sub: '向主办方等实际付款' })}
          ${statItem('已收到退款', ev.refundReceived === null ? '待填' : fmtMoney(ev.refundReceived), { sub: '不要预设会全退' })}
          ${statItem('尚未退回净成本', ev.netCost === null ? '待填' : fmtMoney(ev.netCost), { sub: '实际支付 − 已收退款', tone: 'emphasize' })}
          ${statItem('分摊勾稽差异', ev.allocationDiff === null ? '待填' : fmtSigned(ev.allocationDiff), { sub: '净成本 − 最终份额合计；应接近 0', tone: diffTone })}
        </div>

        <div class="section-label"><span>② 每个参与者的清算</span><i></i></div>
        ${participantsHtml}
        <div class="table-actions"><button class="btn ghost small" type="button" data-action="participant-new" data-event="${esc(ev.id)}">${icon('plus', 15)} 添加参与者</button><span class="hint">清算结果 = 已实收 − 已退对方 − 最终应承担；正数=应退朋友，负数=朋友应补。</span></div>

        <div class="section-label"><span>③ 代管资金盘点</span><i></i></div>
        <div class="custody-panel">
          <div class="stat-grid three">
            ${statItem('已实收朋友份额', ev.custodyReceived === null ? '待填' : fmtMoney(ev.custodyReceived), { sub: '仅朋友行，不含本人' })}
            ${statItem('已退朋友款', fmtMoney(ev.custodyRefunded), { sub: '已实际返还给朋友' })}
            ${statItem('已用于替朋友代付的合规支出', ev.paidForFriends === null ? '待填' : fmtMoney(ev.paidForFriends), { sub: '不含你自己的份额；在编辑活动里填写' })}
            ${statItem('应有代管资金结存', ev.requiredCustody === null ? '待填' : fmtMoney(ev.requiredCustody), { sub: '实收 − 已退 − 合规代付', tone: 'emphasize' })}
            ${statItem('已被个人占用（累计）', ev.occupied === null ? '待填' : fmtMoney(ev.occupied), { sub: '含被用于生活费等的部分；待核实' })}
            ${statItem('已补回金额', fmtMoney(ev.replenished ?? 0), { sub: '补回是资金归位，不是新消费' })}
            ${statItem('尚需补回', ev.shortage === null ? '待填' : fmtMoney(ev.shortage), { sub: 'max(0, 占用 − 已补回)', tone: ev.shortage > 0 ? 'tone-red' : '' })}
            ${statItem('实际可辨认代管资金', ev.actualCustody === null ? '待填' : fmtMoney(ev.actualCustody), { sub: '盘点单独存放或能明确指认的余额' })}
            ${statItem('盘点差异（实际 − 应有）', ev.custodyDiff === null ? '待填' : fmtSigned(ev.custodyDiff), { sub: '应为 0；负数=缺口/被占用', tone: ev.custodyDiff !== null && ev.custodyDiff !== 0 ? 'tone-red' : '' })}
          </div>
          <div class="custody-side">
            ${statItem('尚应退给朋友的净额', ev.refundDue === null ? '待填' : fmtMoney(ev.refundDue), { sub: '由清算结果正数相加；不是额外可用资金', tone: 'tone-gold' })}
            <div class="custody-tip">${icon('shield', 16)}<p>代管款不是你的收入。已实收但未用于朋友份额的钱应单独保管，不能当作个人可用余额。</p></div>
          </div>
        </div>
      </section>`;
    })
    .join('');

  const aggregate = events.length
    ? `<section class="kpi-grid three">
        ${kpi('所有活动应有代管结存', custody.required === null ? '待填' : fmtMoney(custody.required), custody.required === null ? '有活动尚未核实朋友收款/合规代付' : '会从个人可用资金中扣除', 'tone-gold')}
        ${kpi('所有活动尚需补回', custody.shortage === null ? '待填' : fmtMoney(custody.shortage), custody.shortage === null ? '有活动未核实占用情况' : '优先补回，避免与个人钱混同', custody.shortage > 0 ? 'tone-red' : '')}
        ${kpi('尚应退朋友的净额', custody.refundDue === null ? '待填' : fmtMoney(custody.refundDue), '按最终分摊与已收退款计算', '')}
      </section>`
    : '';
  return `
    ${pageHeader('比赛代管', '', `<button class="btn primary" type="button" data-action="comp-new">${icon('plus', 16)} 新建活动</button>`)}
    ${aggregate}
    ${events.length ? eventsHtml : `<section class="card pad">${emptyState('还没有代管活动', '如果朋友把比赛报名费等份额转给你代交，或你替多人先垫付，就在这类专项里单独记。它会帮你算清“有多少钱其实属于朋友”。', `<button class="btn primary small" type="button" data-action="comp-new">${icon('plus', 16)} 新建第一个代管活动</button>`)}${'</section>'}`}
    <div class="two-notes">
      <div class="note-card">${icon('info', 18)}<div><strong>流水账仍要照常记</strong><p>收到朋友份额记「收入」列、资金属性「代收代付」、分类「代收朋友款」；退朋友款记「支出」列、同样用「代收代付」。它们不进个人收入/支出，但会改变账户现金。</p></div></div>
      <div class="note-card">${icon('shield', 18)}<div><strong>不要预设应退多少</strong><p>退款金额、实付、最终分摊都由实际发生决定。没有证据时留空显示“待填”，不要用“总额 900”直接假设最终要退 600。动了代管款做生活费，也照常记个人支出，并在这里填“被个人占用”。</p></div></div>
    </div>`;
}

/* ------------------------------ memos ----------------------------- */

function renderMemos() {
  const state = app.state;
  const ms = memoSummary(state);
  const rows = ms.rows.length
    ? `<div class="table-wrap"><table class="table memos-table">
        <thead><tr><th>事项</th><th>类型</th><th>来源 / 对象</th><th class="num">预计 / 申请</th><th class="num">已批准 / 已确认</th><th class="num">已到账 / 已支付</th><th class="num">尚待落实（自动）</th><th>状态</th><th class="actions-col">操作</th></tr></thead>
        <tbody>${ms.rows.map((m) => `<tr>
          <td class="desc-cell"><span class="strong">${esc(m.item || '未填写事项')}</span>${m.note ? `<small class="note-line" title="${esc(m.note)}">${esc(truncate(m.note, 42))}</small>` : ''}</td>
          <td>${badge(m.type || '其他备查', m.type === '待批报销' ? 'amber' : m.type === '预计收入' ? 'green' : m.type === '待付款义务' ? 'red' : 'slate')}</td>
          <td>${esc(m.source || '—')}</td>
          <td class="num">${m.estimated === null ? '—' : fmtMoney(m.estimated)}</td>
          <td class="num">${m.approved === null ? '—' : fmtMoney(m.approved)}</td>
          <td class="num">${m.paid === null ? '—' : fmtMoney(m.paid)}</td>
          <td class="num"><strong>${m.pending === null ? '<span class="badge amber">待确认</span>' : fmtMoney(m.pending)}</strong></td>
          <td>${statusBadge(m.status || '待确认')}</td>
          <td class="row-actions"><button class="icon-btn" type="button" data-action="memo-edit" data-id="${esc(m.id)}" title="编辑">${icon('edit', 16)}</button><button class="icon-btn hover-danger" type="button" data-action="memo-delete" data-id="${esc(m.id)}" title="删除">${icon('trash', 16)}</button></td>
        </tr>`).join('')}</tbody>
      </table></div>`
    : emptyState('备查还是空的', '待批报销、预计收入、待付款义务先放这里做备忘。它们不会计入总览的实际收支或可用资金；真的到账或付款时，再去记流水。', `<button class="btn primary small" type="button" data-action="memo-new">${icon('plus', 16)} 添加备查事项</button>`);
  return `
    ${pageHeader('备查', '', `<button class="btn primary" type="button" data-action="memo-new">${icon('plus', 16)} 添加事项</button>`)}
    <section class="kpi-grid three">
      ${kpi('已确认、尚未到账或支付合计', fmtMoney(ms.confirmedPending), '只统计已填“已批准/已确认”金额的尚待落实部分', 'tone-gold')}
      ${kpi('备查事项', `${ms.rows.length} 项`, ms.unknownCount ? `其中 ${ms.unknownCount} 项尚未确认` : '状态可自行维护', '')}
      ${kpi('预计 / 申请金额合计', fmtMoney(ms.rows.reduce((n, m) => n + (m.estimated ?? 0), 0)), '仅作参考，绝不当作可用资金', 'tone-dark')}
    </section>
    <section class="card table-card">${rows}</section>
    <div class="two-notes">
      <div class="note-card">${icon('info', 18)}<div><strong>获批 ≠ 到账</strong><p>待批报销、预计收入、待批生活费都先放这里。只有实际到账才记流水：报销记资金属性「报销到账」，收入记「个人收入」，实际付款记「个人支出」。</p></div></div>
      <div class="note-card">${icon('shield', 18)}<div><strong>避免一笔钱记两次</strong><p>已经入流水账的实际付款或到账，请不要又把同一金额当作待收或待付来扣减。</p></div></div>
    </div>`;
}

/* ---------------------------- accounts ---------------------------- */

function renderAccounts() {
  const state = app.state;
  const acct = accountBalances(state);
  const goal = state.preferences.savingsGoal;
  const bs = budgetSummary(state, app.month);
  const coverage = acct.complete && bs.hasBudget && bs.totalBudget > 0 ? acct.usableBalance / bs.totalBudget : null;
  const rate = goal && goal > 0 && acct.savingsBalance !== null ? acct.savingsBalance / goal : null;
  const rowsHtml = acct.rows.length
    ? `<div class="table-wrap"><table class="table accounts-table">
        <thead><tr><th>账户</th><th>类型</th><th>流动性</th><th class="num">期初余额</th><th class="num">累计流入</th><th class="num">累计流出</th><th class="num">当前余额（自动）</th><th>储蓄计划</th><th>备注</th><th class="actions-col">操作</th></tr></thead>
        <tbody>${acct.rows.map((a) => `<tr>
          <td><span class="strong">${esc(a.name)}</span></td>
          <td>${esc(a.type || '未分类')}</td>
          <td>${a.liquidity === 'locked' ? badge('锁定', 'dark') : badge('可用', 'green')}</td>
          <td class="num">${a.openingKnown ? fmtMoney(a.openingBalance) : '<span class="badge amber">待盘点</span>'}</td>
          <td class="num">${fmtMoney(a.inflow)}</td>
          <td class="num">${fmtMoney(a.outflow)}</td>
          <td class="num"><strong class="${a.balance !== null && a.balance < 0 ? 'neg' : ''}">${a.balance === null ? '—' : fmtMoney(a.balance)}</strong></td>
          <td>${a.savingsPlan ? badge('是', 'green') : badge('否', 'mute')}</td>
          <td class="note-cell">${esc(a.note || '—')}</td>
          <td class="row-actions"><button class="icon-btn" type="button" data-action="account-edit" data-id="${esc(a.id)}" title="编辑">${icon('edit', 16)}</button><button class="icon-btn hover-danger" type="button" data-action="account-delete" data-id="${esc(a.id)}" title="删除">${icon('trash', 16)}</button></td>
        </tr>`).join('')}</tbody>
      </table></div>`
    : emptyState('还没有账户', '先添加一个你实际使用的钱袋子：微信、支付宝、银行卡、现金，或定期存款。', `<button class="btn primary small" type="button" data-action="account-new">${icon('plus', 16)} 新增账户</button>`);
  const unknownBanner = acct.unknownAccounts.length
    ? `<div class="inline-alert amber">${icon('info', 17)}<div><strong>还有 ${acct.unknownAccounts.length} 个账户没有填期初余额</strong><span>${acct.unknownAccounts.map((a) => esc(a.name)).join('、')}。在盘点清楚前，总余额和可用资金会显示“待盘点”，不会拿 0 充数。</span></div></div>`
    : '';
  return `
    ${pageHeader('账户与储蓄', '', `<button class="btn ghost" type="button" data-action="savings-goal-edit">${icon('budget', 16)} 储蓄目标</button><button class="btn primary" type="button" data-action="account-new">${icon('plus', 16)} 新增账户</button>`)}
    <section class="kpi-grid five">
      ${kpi('账面总余额', acct.complete ? fmtMoney(acct.totalBalance) : '待盘点', acct.complete ? '含锁定资产' : `${acct.unknownAccounts.length} 个账户未填期初`, 'tone-dark')}
      ${kpi('可用账户余额', acct.complete ? fmtMoney(acct.usableBalance) : '待盘点', '流动性标为“可用”的账户', 'tone-green')}
      ${kpi('锁定账户余额', acct.complete ? fmtMoney(acct.lockedBalance) : '待盘点', '定期等，仍是资产但不灵活', '')}
      ${kpi('储蓄计划余额', acct.savingsBalance === null ? '待盘点' : fmtMoney(acct.savingsBalance), acct.rows.some((r) => r.savingsPlan) ? '已标记纳入储蓄计划的账户' : '尚未标记任何账户', 'tone-gold')}
      ${kpi('储蓄目标完成率', rate === null ? (goal ? '待盘点' : '未设目标') : fmtPercent(acct.savingsBalance, goal), goal ? `目标 ${fmtMoney(goal)}` : '点右上角设置目标', 'tone-primary')}
    </section>
    ${unknownBanner}
    <div class="savings-strip card pad">
      <div class="savings-strip-copy">
        <p class="eyebrow">SAVINGS PLAN</p>
        <h3>${goal ? `目标 ${fmtMoney(goal)}` : '还没有设置储蓄目标'}</h3>
        <p>${goal && acct.savingsBalance !== null ? `已标记余额 ${fmtMoney(acct.savingsBalance)}，完成 ${fmtPercent(acct.savingsBalance, goal)}。` : '目标只是方向。先盘点账户，再把属于该计划的账户标记为“纳入储蓄计划”。'}</p>
        <p class="muted small">静态覆盖月数：${coverage === null ? '需要已盘点账户与本月预算' : `${coverage.toFixed(2)} 个月（可用账户余额 ÷ 本月预算 ${fmtMoney(bs.totalBudget)}）`}。它没有扣除代管资金与近期义务，不是现金流预测。</p>
      </div>
      ${goal ? `<div class="savings-ring" style="--pct:${Math.max(0, Math.min(100, (rate ?? 0) * 100)).toFixed(1)}"><div><strong>${rate === null ? '—' : `${(rate * 100).toFixed(0)}%`}</strong><span>已达成</span></div></div>` : `<button class="btn ghost" type="button" data-action="savings-goal-edit">设置储蓄目标</button>`}
    </div>
    <section class="card table-card">${rowsHtml}</section>
    <div class="two-notes">
      <div class="note-card">${icon('info', 18)}<div><strong>期初余额只填一次</strong><p>第一次使用先按实际盘点填每个账户的期初余额；已知确实为 0 就填 0，未知就留空。之后余额由已录入流水自动滚动。</p></div></div>
      <div class="note-card">${icon('shield', 18)}<div><strong>存定期之前</strong><p>先扣除应有代管资金结存与尚未支付的近期个人义务，再看「总览」的个人可用资金估算。必要餐食、医疗和流动性优先，不要为了目标收益把自己锁死。</p></div></div>
    </div>`;
}

/* ---------------------------- reconcile --------------------------- */

function renderReconcile() {
  const state = app.state;
  const month = app.month;
  const r = reconciliationSummary(state, month);
  const mSev = r.ms;
  const rec = r.rec;
  const diffTone = r.diff === null ? '' : Math.abs(r.diff) <= 1 ? 'good' : 'bad';
  const conclusion = r.diff === null
    ? `${icon('info', 18)} 待盘点：请先补齐账户期初、代管应有结存和期初个人资金。`
    : Math.abs(r.diff) <= 1
      ? `${icon('check', 18)} 一致：个人资金盘点与账面推算相符。`
      : `${icon('info', 18)} 有差异 ${fmtSigned(r.diff)}，请逐笔核对未入账流水、期初口径或重复扣减。`;
  const checklistHtml = CHECKLIST.map((item) => {
    const value = rec.checklist?.[item.id] ?? '未做';
    return `<li class="check-item ${value === '已做' ? 'done' : value === '不适用' ? 'na' : ''}">
      <span class="check-num">${icon(value === '已做' ? 'check' : 'info', 16)}</span>
      <span class="check-text">${esc(item.text)}</span>
      <select data-checklist="${esc(item.id)}" aria-label="${esc(item.text)}">${opt('未做', '未做', value === '未做')}${opt('已做', '已做', value === '已做')}${opt('不适用', '不适用', value === '不适用')}</select>
    </li>`;
  }).join('');
  const doneCount = CHECKLIST.filter((i) => ['已做', '不适用'].includes(rec.checklist?.[i.id] ?? '未做')).length;
  const actualRow = (label, value, cls = '') => `<div class="calc-row ${cls}"><span>${esc(label)}</span><strong>${value}</strong></div>`;
  return `
    ${pageHeader('月度对账', '', `<button class="btn ghost" type="button" data-action="go-transactions">${icon('ledger', 16)} 去流水</button>`)}
    <div class="recon-grid">
      <section class="card pad recon-card">
        <div class="card-head"><div><p class="eyebrow">STEP 01</p><h3>个人资金滚动表</h3></div>${badge('自动引用本月流水', 'mint')}</div>
        ${actualRow('期初个人资金（含锁定资产）', `<span class="inline-input"><span>¥</span><input type="text" inputmode="decimal" data-recon-field="openingFunds" value="${esc(moneyInputValue(rec.openingFunds))}" placeholder="待填" aria-label="期初个人资金"></span>`, 'input-row')}
        ${actualRow('加：实际个人收入（不含报销）', fmtMoney(mSev.personalIncome))}
        ${actualRow('加：报销到账', fmtMoney(mSev.reimbursement))}
        ${actualRow('减：实际个人支出', `− ${fmtMoney(mSev.expense)}`)}
        ${actualRow('等于：期末个人资金（账面推算）', r.formulaEnding === null ? '<span class="pending">待填</span>' : fmtMoney(r.formulaEnding), 'total')}
        <p class="recon-hint">个人资金余额 = 期初个人资金 + 实际个人收入 + 报销到账 − 实际个人支出。内部储蓄划转不影响总额；代收代付、其他往来不进这条公式。期初应包含自己的定期等资产，不含代管资金。</p>
      </section>
      <section class="card pad recon-card">
        <div class="card-head"><div><p class="eyebrow">STEP 02</p><h3>月末盘点与交叉核对</h3></div>${badge('实际 vs 推算', 'mint')}</div>
        ${actualRow('账面总余额（含锁定账户）', r.acct.complete ? fmtMoney(r.acct.totalBalance) : '<span class="pending">待盘点</span>')}
        ${actualRow('减：应有代管资金结存', r.custody.required === null ? '<span class="pending">待填</span>' : fmtMoney(r.custody.required))}
        ${actualRow('等于：个人资金盘点（含锁定资产）', r.personalCheck === null ? '<span class="pending">待填</span>' : fmtMoney(r.personalCheck))}
        ${actualRow('减：尚未支付的近期个人义务', `<span class="inline-input"><span>¥</span><input type="text" inputmode="decimal" data-recon-field="obligations" value="${esc(moneyInputValue(rec.obligations))}" placeholder="待填（没有请填 0）" aria-label="近期个人待付款义务"></span>`, 'input-row')}
        ${actualRow('减：锁定账户余额', r.acct.complete ? fmtMoney(r.acct.lockedBalance) : '<span class="pending">待盘点</span>')}
        ${actualRow('等于：个人可用资金（盘点口径）', r.availableCheck === null ? '<span class="pending">待填</span>' : fmtMoney(r.availableCheck), 'total')}
        <div class="recon-result ${diffTone}">${conclusion}</div>
      </section>
    </div>
    <section class="kpi-grid four">
      ${kpi('盘点差额', r.diff === null ? '待盘点' : fmtSigned(r.diff), '个人资金盘点 − 账面推算', diffTone === 'bad' ? 'tone-red' : diffTone === 'good' ? 'tone-green' : '')}
      ${kpi('未收课时费', r.lessons.outstanding === null ? '待补录' : fmtMoney(r.lessons.outstanding), r.lessons.outstanding === null ? `${r.lessons.pendingOutstanding} 行到账金额未填` : '来自「课时收入」', r.lessons.outstanding === null ? 'tone-red' : '')}
      ${kpi('尚需补回代管资金', r.custody.shortage === null ? '待填' : fmtMoney(r.custody.shortage), '来自「比赛代管」：占用 − 已补回', r.custody.shortage > 0 ? 'tone-red' : '')}
      ${kpi('尚应退给朋友的净额', r.custody.refundDue === null ? '待填' : fmtMoney(r.custody.refundDue), '来自清算结果正数合计；不等于是额外缺口', '')}
    </section>
    <section class="card pad checklist-card">
      <div class="card-head"><div><p class="eyebrow">STEP 03</p><h3>月末对账清单</h3></div><span class="check-progress"><strong>${doneCount}</strong> / ${CHECKLIST.length} 已确认</span></div>
      <ol class="checklist">${checklistHtml}</ol>
      <label class="field recon-note-field"><span>本月对账备注（可选）</span><textarea data-recon-note rows="2" placeholder="记录差异原因、下月要跟进的事…">${esc(rec.note ?? '')}</textarea></label>
    </section>
    <p class="page-footnote">建议顺序：① 在「账户与储蓄」盘一次期初（一次即可）→ ② 录全本月实际流水 → ③ 补「课时收入」「比赛代管」「备查」→ ④ 在本页填期初个人资金与近期义务 → ⑤ 看核对结论和清单。必要餐食、医疗不拿来压缩储蓄。</p>`;
}

/* ------------------------------ AI page ---------------------------- */

function aiMessagesFor(state, month, { anonymous = false } = {}) {
  const payload = buildAiPayload(state, month, { includeNames: !anonymous });
  const system = [
    '你是一位谨慎、实事求是、尊重个人隐私的个人财务分析助手。',
    '只根据用户给出的汇总数据分析，不编造任何金额、事实或身份信息；缺失、null、待填或待核实的数据要明确当作未知，不能当作 0。',
    '请用简体中文和 Markdown 输出，结构为：',
    '1. 本月概况（实际收入、实际支出、报销、净变动、预算执行）',
    '2. 值得注意的地方（超预算分类、代管资金、应计/未收、流动性、数据缺口）',
    '3. 3–5 条具体、温和、可执行的建议',
    '提醒：必要餐食和医疗不应被压缩来凑储蓄；预计收入和待批报销不是现金。不要索要个人信息，也不要假设用户身份。',
  ].join('\n');
  const monthText = monthLabel(month);
  const includeText = anonymous
    ? '分类名称已匿名化（分类1、分类2…）。'
    : '分类名称为用户自定义名称；其中只包含汇总金额，不包含任何原始流水摘要、备注、对方或凭证。';
  const user = [
    `以下是 ${monthText} 的本机账本汇总数据（JSON，金额单位：人民币元）。`,
    includeText,
    '请严格基于这些数据总结，不要额外假设。数据：',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
  ].join('\n');
  return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], payload };
}

function renderAiResult() {
  if (app.ai.loading) {
    return `<div class="ai-thinking"><span class="spinner"></span><div><strong>正在生成总结…</strong><p>本地服务正在转发你刚刚预览的汇总数据到你配置的 API。账本原文仍在本机。</p></div></div>`;
  }
  if (app.ai.error) {
    return `<div class="inline-alert red">${icon('info', 18)}<div><strong>没有生成成功</strong><span>${esc(app.ai.error)}</span></div></div>`;
  }
  const r = app.ai.result;
  if (!r) return '';
  const sourceLabel = r.source === 'local' ? '本地统计摘要 · 未联网' : `API 总结${r.model ? ` · ${r.model}` : ''}`;
  return `<section class="card pad ai-result-card">
      <div class="card-head"><div><p class="eyebrow">${r.source === 'local' ? 'LOCAL SUMMARY' : 'AI SUMMARY'}</p><h3>${r.source === 'local' ? '本地统计摘要' : 'AI 总结'}</h3></div><div class="ai-result-meta">${badge(sourceLabel, r.source === 'local' ? 'green' : 'gold')}<button class="btn ghost small" type="button" data-action="ai-copy">${icon('copy', 15)} 复制</button></div></div>
      <div class="ai-markdown">${renderMarkdownLite(r.text)}</div>
      <p class="ai-result-foot">生成于 ${esc(fmtDateTime(r.at))}${r.usage?.total_tokens ? ` · 约使用 ${esc(r.usage.total_tokens)} tokens` : ''}${r.source === 'api' ? ' · 由你配置的 API 生成，内容仅供辅助参考，请核对数字。' : ' · 完全由本机模板生成，没有发送网络请求。'}</p>
    </section>`;
}

function renderAiPage() {
  const cfg = app.ai.config;
  const { messages } = aiMessagesFor(app.state, app.month, { anonymous: cfg.anonymous });
  const providerRequestPreview = JSON.stringify({ model: cfg.model, messages, temperature: 0.3, stream: false }, null, 2);
  const configDisabled = app.ai.loading ? 'disabled' : '';
  return `
    ${pageHeader('AI 总结', '', '')}
    <div class="inline-alert privacy">${icon('shield', 19)}<div><strong>隐私边界要讲清楚</strong><span>本应用不上传、不云同步账本。但调用云端大模型做总结，本质上就是把你选择发送的内容交给该 API 提供方处理；使用前请确认你信任该服务商，或改用本机 Ollama 模型，或只点“本地统计摘要”。</span></div></div>
    <div class="ai-grid">
      <section class="card pad ai-config-card">
        <div class="card-head"><div><p class="eyebrow">CONNECTION</p><h3>API 配置</h3></div>${badge('仅保存在此浏览器', 'mint')}</div>
        <form data-form="ai-config" id="aiConfigForm" class="form-stack" autocomplete="off">
          <label class="field"><span>服务商</span><select id="aiPreset" name="preset">${Object.entries(AI_PRESETS).map(([id, p]) => opt(id, p.label, cfg.preset === id)).join('')}</select></label>
          <label class="field"><span>接口地址</span><input id="aiEndpoint" name="endpoint" type="url" value="${esc(cfg.endpoint)}" placeholder="https://…/v1/chat/completions" spellcheck="false" required></label>
          <div class="form-row">
            <label class="field grow"><span>模型</span><input id="aiModel" name="model" type="text" value="${esc(cfg.model)}" placeholder="deepseek-chat" spellcheck="false" required></label>
            <label class="field grow"><span>API Key</span><input id="aiApiKey" name="apiKey" type="password" value="${esc(cfg.apiKey)}" placeholder="sk-… 或留空" autocomplete="new-password" spellcheck="false"></label>
          </div>
          <div class="check-row">
            <label class="check-label"><input type="checkbox" id="aiRemember" name="rememberKey" ${cfg.rememberKey ? 'checked' : ''}><span>记住 API Key</span></label>
            <label class="check-label"><input type="checkbox" id="aiAnonymous" name="anonymous" ${cfg.anonymous ? 'checked' : ''}><span>匿名化分类名</span></label>
          </div>
          <div class="form-actions"><button class="btn ghost" type="submit">${icon('check', 16)} 保存配置</button></div>
        </form>
      </section>
      <section class="card pad ai-preview-card">
        <div class="card-head"><h3>发送预览</h3><div class="head-badges">${badge('仅汇总', 'green')}${badge(monthLabel(app.month), 'mint')}</div></div>
        <p class="hint">下面就是点击“调用 API”时发送给提供方的请求体（不显示 <code>Authorization</code> 密钥头）。分类名称是否显示由上面的匿名化开关决定。这里没有原始流水、备注、对方或账户名称。</p>
        <details class="preview-details" open><summary>展开 / 收起预览 <span class="muted">共 ${providerRequestPreview.length} 个字符 · 发给 ${esc(cfg.model || '未填写模型')}</span></summary><pre class="code-preview">${esc(providerRequestPreview)}</pre></details>
        <div class="ai-actions"><button class="btn ghost" type="button" data-action="ai-local" ${configDisabled}>${icon('lock', 16)} 本地摘要</button><button class="btn primary" type="button" data-action="ai-run" ${configDisabled}>${icon('sparkles', 16)} ${app.ai.loading ? '生成中…' : '生成总结'}</button></div>
      </section>
    </div>
    ${renderAiResult()}
    <div class="two-notes">
      <div class="note-card">${icon('info', 18)}<div><strong>仅汇总，不给原始账本</strong><p>发送给 API 的是本月实际收支、预算执行、分类汇总、账户合计/储蓄进度、代管与应计汇总、数据缺口。不会发送任何一笔流水的摘要、备注、对方、凭证号、账号密码、API Key 或数据库文件。</p></div></div>
      <div class="note-card">${icon('key', 18)}<div><strong>API Key 只存在你的浏览器</strong><p>它会随请求经过本机 localhost 服务转发给你填写的 API，但服务端不落盘、不写日志、不放进加密账本。若使用云端模型，对方仍会收到你预览的汇总数据。</p></div></div>
    </div>`;
}

/* ----------------------------- settings --------------------------- */

function renderSettings() {
  const state = app.state;
  const txCountByAttr = new Map();
  const txCountByCat = new Map();
  const budgetCountByCat = new Map();
  for (const tx of state.transactions) {
    txCountByAttr.set(tx.attributeId, (txCountByAttr.get(tx.attributeId) ?? 0) + 1);
    txCountByCat.set(tx.categoryId, (txCountByCat.get(tx.categoryId) ?? 0) + 1);
  }
  for (const b of state.budgets) budgetCountByCat.set(b.categoryId, (budgetCountByCat.get(b.categoryId) ?? 0) + 1);
  const attrRows = state.attributes
    .map((a) => `<tr><td><span class="strong">${esc(a.name)}</span>${a.builtin ? ' <span class="tiny-tag">内置</span>' : ''}</td><td>${badge(IMPACT_LABELS[a.impact] ?? '不计个人收支', a.impact === 'income' ? 'green' : a.impact === 'expense' ? 'red' : 'slate')}</td><td class="note-cell">${esc(a.note || '—')}</td><td>${txCountByAttr.get(a.id) ?? 0} 笔流水</td><td class="row-actions"><button class="icon-btn" type="button" data-action="attr-edit" data-id="${esc(a.id)}" title="编辑">${icon('edit', 16)}</button>${a.builtin ? '' : `<button class="icon-btn hover-danger" type="button" data-action="attr-delete" data-id="${esc(a.id)}" title="删除">${icon('trash', 16)}</button>`}</td></tr>`)
    .join('');
  const catRows = state.categories
    .map((c) => {
      const used = (txCountByCat.get(c.id) ?? 0) + (budgetCountByCat.get(c.id) ?? 0);
      return `<tr><td><span class="strong">${esc(c.name)}</span></td><td>${badge(DIRECTIONS[c.direction] ?? '其他', c.direction === 'income' ? 'green' : c.direction === 'expense' ? 'red' : 'slate')}</td><td class="note-cell">${esc(c.note || '—')}</td><td>${used ? `${used} 处使用` : '<span class="muted">未使用</span>'}</td><td class="row-actions"><button class="icon-btn" type="button" data-action="cat-edit" data-id="${esc(c.id)}" title="编辑">${icon('edit', 16)}</button><button class="icon-btn hover-danger" type="button" data-action="cat-delete" data-id="${esc(c.id)}" title="删除">${icon('trash', 16)}</button></td></tr>`;
    })
    .join('');
  return `
    ${pageHeader('设置', '', '')}
    <div class="settings-grid">
      <section class="card table-card">
        <div class="card-head pad-inline"><div><p class="eyebrow">ATTRIBUTES</p><h3>资金属性</h3></div><button class="btn ghost small" type="button" data-action="attr-new">${icon('plus', 15)} 添加属性</button></div>
        <div class="table-wrap"><table class="table compact settings-table"><thead><tr><th>名称</th><th>个人资金影响</th><th>说明</th><th>使用</th><th class="actions-col">操作</th></tr></thead><tbody>${attrRows}</tbody></table></div>
        <p class="card-footnote">内置 6 个属性的内部识别码固定，可以改显示名和说明，但不能删除。自定义属性的影响方式可自选；收入类只在“流入”时计入，支出类只在“流出”时计入。</p>
      </section>
      <section class="card table-card">
        <div class="card-head pad-inline"><div><p class="eyebrow">CATEGORIES</p><h3>收支分类</h3></div><button class="btn ghost small" type="button" data-action="cat-new">${icon('plus', 15)} 添加分类</button></div>
        <div class="table-wrap"><table class="table compact settings-table"><thead><tr><th>名称</th><th>默认方向</th><th>备注</th><th>使用</th><th class="actions-col">操作</th></tr></thead><tbody>${catRows}</tbody></table></div>
        <p class="card-footnote">分类可以改名字、改方向、加备注。已经被流水或预算使用的分类不能直接删除；可先修改名称继续使用。</p>
      </section>
    </div>
    <div class="settings-bottom">
      <section class="card pad">
        <div class="card-head"><div><p class="eyebrow">ACCOUNT & SECURITY</p><h3>本机账号</h3></div></div>
        <div class="account-meta">
          <div class="avatar big">${esc((app.user?.username ?? '?').slice(0, 1).toUpperCase())}</div>
          <div><strong>${esc(app.user?.username ?? '')}</strong><span>创建于 ${esc(fmtDateTime(app.user?.createdAt))} · 最近保存 ${esc(fmtDateTime(app.lastSavedAt ?? app.user?.updatedAt))}</span><p>每个本机账号独立目录、独立盐值、独立 AES-256-GCM 密钥。密码忘记无法恢复，请自己保管好并定期导出加密之外的自有备份。</p></div>
        </div>
        <div class="form-actions wrap">
          ${app.user?.githubLogin ? `<span class="github-linked">${icon('github', 16)} @${esc(app.user.githubLogin)}</span>` : app.githubEnabled ? `<button class="btn ghost" type="button" data-action="github-link">${icon('github', 16)} 绑定 GitHub</button>` : ''}
          <button class="btn ghost" type="button" data-action="change-password">${icon('key', 16)} 修改密码</button><button class="btn ghost" type="button" data-action="logout">${icon('logout', 16)} 退出登录</button>
        </div>
        <div class="danger-zone"><div><strong>删除本机账号</strong><p>永久删除此账号的加密账本和登录记录，无法撤销。若还需要数据请先导出备份。</p></div><button class="btn danger-ghost small" type="button" data-action="delete-account">${icon('trash', 15)} 删除账号</button></div>
      </section>
      <section class="card pad">
        <div class="card-head"><div><p class="eyebrow">BACKUP & PORTABILITY</p><h3>数据与备份</h3></div></div>
        <p class="settings-desc">账本加密保存在本机；导出的 JSON 为明文，请妥善保管。</p>
        <div class="backup-actions"><button class="btn primary" type="button" data-action="export-json">${icon('download', 16)} 导出明文备份 JSON</button><label class="btn ghost file-btn">${icon('upload', 16)} 导入备份 JSON<input id="importFile" type="file" accept=".json,application/json" hidden></label></div>
        <div class="danger-zone neutral"><div><strong>恢复为空白模板</strong><p>清空本账号当前全部账本数据，恢复初始的通用分类、账户与空白记录。此操作不可撤销。</p></div><button class="btn danger-ghost small" type="button" data-action="reset-template">${icon('trash', 15)} 清空为模板</button></div>
      </section>
    </div>
    <div class="inline-alert privacy">${icon('shield', 18)}<div><strong>开源只保留代码与模板</strong><span>公开仓库不包含任何真实账本、账号、密码、API Key 或示例个人数据。<code>data/</code> 与本地密钥存储均已加入 <code>.gitignore</code>；需要公开演示时请使用合成示例。</span></div></div>`;
}

/* ================================================================== */
/* MODALS: create / edit forms                                        */
/* ================================================================== */

function findTx(id) {
  return app.state.transactions.find((t) => t.id === id);
}

function openTxModal(tx = null) {
  const state = app.state;
  const editing = Boolean(tx);
  const firstExpense = state.categories.find((c) => c.direction === 'expense')?.id ?? state.categories[0]?.id ?? '';
  const firstAccount = (state.accounts.find((a) => a.liquidity === 'usable') ?? state.accounts[0])?.id ?? '';
  const draft = tx
    ? { ...tx }
    : { date: app.month === currentMonth() ? todayISO() : `${app.month}-01`, desc: '', attributeId: 'attr_expense', flow: 'out', amount: null, categoryId: firstExpense, accountId: firstAccount, party: '', voucher: '', status: '已确认', note: '' };
  const statusOptions = [opt('已确认', '已确认', draft.status === '已确认'), opt('待核对', '待核对', draft.status === '待核对')];
  if (draft.status === 'void' || draft.status === '作废') statusOptions.push(opt('void', '作废（不计汇总）', true));
  const body = `
    <div class="form-grid two">
      <label class="field"><span>日期 *</span><input name="date" type="date" value="${esc(draft.date ?? '')}" required></label>
      <label class="field"><span>摘要 *</span><input name="desc" type="text" value="${esc(draft.desc ?? '')}" maxlength="120" placeholder="这笔钱是什么？例如：午餐、工资、退朋友款" required></label>
      <label class="field"><span>资金属性 * <small>决定是否计入个人收支</small></span><select name="attributeId" id="txAttr" required>${attrSelectOptions(draft.attributeId)}</select></label>
      <div class="field"><span>资金方向 *</span><div class="segmented">
        <label><input type="radio" name="flow" value="in" ${draft.flow === 'in' ? 'checked' : ''}><span>${icon('arrowDown', 15)} 流入账户</span></label>
        <label><input type="radio" name="flow" value="out" ${draft.flow !== 'in' ? 'checked' : ''}><span>${icon('arrowUp', 15)} 流出账户</span></label>
      </div></div>
      <label class="field"><span>金额（元） *</span><input name="amount" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.amount))}" placeholder="0.00" required></label>
      <label class="field"><span>分类 *</span><select name="categoryId" required><option value="">请选择分类</option>${categorySelectOptions(draft.categoryId)}</select></label>
      <label class="field"><span>账户 *</span><select name="accountId" required><option value="">请选择账户</option>${accountSelectOptions(draft.accountId)}</select></label>
      <label class="field"><span>状态</span><select name="status">${statusOptions.join('')}</select></label>
      <label class="field"><span>对方 / 项目 <small>可选</small></span><input name="party" type="text" value="${esc(draft.party ?? '')}" maxlength="80" placeholder="机构、朋友、商家…"></label>
      <label class="field"><span>凭证号 <small>可选</small></span><input name="voucher" type="text" value="${esc(draft.voucher ?? '')}" maxlength="60" placeholder="收据号 / 流水号"></label>
      <label class="field span-2"><span>备注 / 凭证位置 <small>可选</small></span><textarea name="note" rows="2" maxlength="500" placeholder="补充说明、凭证链接或存放位置…">${esc(draft.note ?? '')}</textarea></label>
    </div>
    <div class="modal-tip">${icon('info', 15)} 同一笔钱性质不同就拆行。例如一笔活动报名费：个人份额记「个人支出／相应支出分类」，朋友的份额按实际选择「代收代付」；若为朋友垫付，按实际选择往来并跟踪应收。</div>`;
  openModal({
    title: editing ? '编辑流水' : '记一笔实际流水',
    eyebrow: editing ? 'EDIT TRANSACTION' : 'NEW TRANSACTION',
    body,
    formId: 'tx',
    submitLabel: editing ? '保存修改' : '记下这笔',
    wide: true,
    onSubmit: async (fd) => {
      const date = String(fd.get('date') ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isValidMonth(date.slice(0, 7))) throw new Error('请填写有效日期。');
      const desc = String(fd.get('desc') ?? '').trim();
      if (!desc) throw new Error('请填写摘要。');
      const attributeId = String(fd.get('attributeId') ?? '');
      if (!state.attributes.some((a) => a.id === attributeId)) throw new Error('请选择有效的资金属性。');
      const flow = fd.get('flow') === 'in' ? 'in' : 'out';
      const amount = parseAmountField(fd.get('amount'));
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('金额请填写大于 0 的数字。');
      const categoryId = String(fd.get('categoryId') ?? '');
      if (!state.categories.some((c) => c.id === categoryId)) throw new Error('请选择一个有效分类。');
      const accountId = String(fd.get('accountId') ?? '');
      if (!state.accounts.some((a) => a.id === accountId)) throw new Error('请选择一个有效账户。');
      const status = String(fd.get('status') ?? '已确认');
      const now = new Date().toISOString();
      const record = {
        id: tx?.id ?? uid('tx'),
        date,
        desc,
        attributeId,
        flow,
        amount,
        categoryId,
        accountId,
        party: String(fd.get('party') ?? '').trim(),
        voucher: String(fd.get('voucher') ?? '').trim(),
        status,
        note: String(fd.get('note') ?? '').trim(),
        createdAt: tx?.createdAt ?? now,
        updatedAt: now,
      };
      if (tx) Object.assign(tx, record);
      else state.transactions.push(record);
      markDirty();
      toast(editing ? '流水已更新' : '已记下这笔流水', 'success');
      return true;
    },
  });
}

function openBudgetModal(budget = null) {
  const state = app.state;
  const editing = Boolean(budget);
  const draft = budget ?? { month: app.month, categoryId: state.categories.find((c) => c.direction === 'expense')?.id ?? '', amount: null, note: '' };
  const body = `
    <div class="form-grid two">
      <label class="field"><span>月份 *</span><input name="month" type="month" value="${esc(draft.month)}" required></label>
      <label class="field"><span>支出分类 *</span><select name="categoryId" required><option value="">请选择支出分类</option>${categorySelectOptions(draft.categoryId, { expenseOnly: true })}</select></label>
      <label class="field"><span>月度预算金额（元） *</span><input name="amount" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.amount))}" placeholder="0.00" required></label>
      <label class="field"><span>备注 <small>可选</small></span><input name="note" type="text" value="${esc(draft.note ?? '')}" maxlength="120" placeholder="口径、上限或待核实说明"></label>
    </div>
    <div class="modal-tip">${icon('info', 15)} 同一月份、同一分类只保留一条预算。实际支出来自流水里该分类的个人支出，已作废不计。</div>`;
  openModal({
    title: editing ? '编辑预算科目' : '添加预算科目',
    eyebrow: 'MONTHLY BUDGET',
    body,
    formId: 'budget',
    submitLabel: editing ? '保存修改' : '添加预算',
    onSubmit: async (fd) => {
      const month = String(fd.get('month') ?? '');
      if (!isValidMonth(month)) throw new Error('请选择有效月份。');
      const categoryId = String(fd.get('categoryId') ?? '');
      const category = state.categories.find((c) => c.id === categoryId);
      if (!category || category.direction !== 'expense') throw new Error('请选择一个支出分类。');
      const amount = parseAmountField(fd.get('amount'));
      if (!Number.isFinite(amount)) throw new Error('预算金额请填写非负数字。');
      const conflict = state.budgets.find((b) => b.month === month && b.categoryId === categoryId && b.id !== budget?.id);
      if (conflict) throw new Error(`这个月份已经有「${category.name}」的预算了，请直接编辑原条目。`);
      const record = { id: budget?.id ?? uid('bud'), month, categoryId, amount, note: String(fd.get('note') ?? '').trim() };
      if (budget) Object.assign(budget, record);
      else state.budgets.push(record);
      markDirty();
      toast(editing ? '预算已更新' : '已添加预算科目', 'success');
      return true;
    },
  });
}

function openLessonModal(lesson = null) {
  const state = app.state;
  const editing = Boolean(lesson);
  const draft = lesson ?? { month: app.month, source: '', basis: '', accrued: null, expected: null, received: null, status: '待核对', note: '' };
  const body = `
    <div class="form-grid two">
      <label class="field"><span>归属月份 *</span><input name="month" type="month" value="${esc(draft.month ?? app.month)}" required></label>
      <label class="field"><span>来源 / 机构 *</span><input name="source" type="text" value="${esc(draft.source ?? '')}" maxlength="80" placeholder="例如：机构名、家教来源" required></label>
      <label class="field span-2"><span>项目 / 计费依据</span><input name="basis" type="text" value="${esc(draft.basis ?? '')}" maxlength="200" placeholder="例如：10 小时 × 单价；费率暂定请写明"></label>
      <label class="field"><span>已完成应计（元） <small>可空</small></span><input name="accrued" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.accrued))}" placeholder="已经上完课的应计金额"></label>
      <label class="field"><span>后续预计（元） <small>可空</small></span><input name="expected" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.expected))}" placeholder="还没上完，不算应收"></label>
      <label class="field"><span>已到账（元） <small>未知先留空</small></span><input name="received" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.received))}" placeholder="实际收到的金额"></label>
      <label class="field"><span>状态</span><input name="status" type="text" value="${esc(draft.status ?? '')}" maxlength="40" placeholder="待核对 / 已核对 / 已确认"></label>
      <label class="field span-2"><span>备注 / 凭证</span><textarea name="note" rows="2" maxlength="400" placeholder="收费口径、未来时长、到账凭证等">${esc(draft.note ?? '')}</textarea></label>
    </div>
    <div class="modal-tip">${icon('info', 15)} 只有“已到账”填了数值，未收 = 已完成应计 − 已到账 才会自动算出；留空显示待填。预计金额不参与未收。</div>`;
  openModal({
    title: editing ? '编辑课时收入' : '添加课时收入记录',
    eyebrow: 'LESSON INCOME',
    body,
    formId: 'lesson',
    submitLabel: editing ? '保存修改' : '添加记录',
    wide: true,
    onSubmit: async (fd) => {
      const month = String(fd.get('month') ?? '');
      if (!isValidMonth(month)) throw new Error('请选择归属月份。');
      const source = String(fd.get('source') ?? '').trim();
      if (!source) throw new Error('请填写来源或机构。');
      const num = (key) => {
        const raw = String(fd.get(key) ?? '').trim();
        if (raw === '') return null;
        const cents = parseAmountField(raw);
        if (!Number.isFinite(cents)) throw new Error('金额请填写非负数字，或留空表示未知。');
        return cents;
      };
      const record = {
        id: lesson?.id ?? uid('lesson'),
        month,
        source,
        basis: String(fd.get('basis') ?? '').trim(),
        accrued: num('accrued'),
        expected: num('expected'),
        received: num('received'),
        status: String(fd.get('status') ?? '').trim(),
        note: String(fd.get('note') ?? '').trim(),
      };
      if (lesson) Object.assign(lesson, record);
      else state.lessons.push(record);
      markDirty();
      toast(editing ? '课时记录已更新' : '已添加课时记录', 'success');
      return true;
    },
  });
}

function openCompetitionModal(ev = null) {
  const state = app.state;
  const editing = Boolean(ev);
  const draft = ev ?? { title: '', totalFee: null, actualPaid: null, refundReceived: null, paidForFriends: null, occupied: null, replenished: null, actualCustody: null, note: '' };
  const body = `
    <div class="form-grid two">
      <label class="field span-2"><span>活动名称 *</span><input name="title" type="text" value="${esc(draft.title ?? '')}" maxlength="100" placeholder="例如：三人报名某比赛" required></label>
      <label class="field"><span>报名 / 费用总额（元）</span><input name="totalFee" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.totalFee))}" placeholder="未知留空"></label>
      <label class="field"><span>实际已支付给主办方（元）</span><input name="actualPaid" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.actualPaid))}" placeholder="待核实可留空"></label>
      <label class="field"><span>已收到主办方退款（元）</span><input name="refundReceived" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.refundReceived))}" placeholder="待核实可留空"></label>
      <label class="field"><span>已用于替朋友代付的合规支出（元）</span><input name="paidForFriends" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.paidForFriends))}" placeholder="不含你自己的份额；未知留空"></label>
      <label class="field"><span>已被个人占用（累计，元）</span><input name="occupied" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.occupied))}" placeholder="被拿去生活等；未知留空"></label>
      <label class="field"><span>已补回金额（元）</span><input name="replenished" type="text" inputmode="decimal" value="${esc(draft.replenished === null || draft.replenished === undefined ? '' : moneyInputValue(draft.replenished))}" placeholder="尚未补回可填 0"></label>
      <label class="field"><span>实际可辨认代管资金（盘点，元）</span><input name="actualCustody" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.actualCustody))}" placeholder="单独存放或能明确指认的余额；未知留空"></label>
      <label class="field span-2"><span>备注 / 依据</span><textarea name="note" rows="2" maxlength="500" placeholder="退款规则、分摊约定、凭证位置…">${esc(draft.note ?? '')}</textarea></label>
    </div>
    <div class="modal-tip">${icon('shield', 15)} 实际支付、退款、最终分摊未核实时就留空，页面会显示“待填”。预计支出若就是本人最终份额，只记一次；不要凭空预设应退朋友总额。</div>`;
  openModal({
    title: editing ? '编辑代管活动' : '新建比赛 / 活动',
    eyebrow: 'CUSTODY EVENT',
    body,
    formId: 'comp',
    submitLabel: editing ? '保存修改' : '创建活动',
    wide: true,
    onSubmit: async (fd) => {
      const title = String(fd.get('title') ?? '').trim();
      if (!title) throw new Error('请填写活动名称。');
      const num = (key, { fallback = null } = {}) => {
        const raw = String(fd.get(key) ?? '').trim();
        if (raw === '') return fallback;
        const cents = parseAmountField(raw);
        if (!Number.isFinite(cents)) throw new Error('金额请填写非负数字，或留空。');
        return cents;
      };
      const fields = {
        title,
        totalFee: num('totalFee'),
        actualPaid: num('actualPaid'),
        refundReceived: num('refundReceived'),
        paidForFriends: num('paidForFriends'),
        occupied: num('occupied'),
        replenished: num('replenished', { fallback: 0 }),
        actualCustody: num('actualCustody'),
        note: String(fd.get('note') ?? '').trim(),
      };
      if (ev) {
        Object.assign(ev, fields);
      } else {
        const fresh = newCompetition();
        Object.assign(fresh, fields);
        if (fresh.participants[0]) fresh.participants[0].name = '本人';
        if (fresh.participants[1]) fresh.participants[1].name = '朋友 A';
        state.competitions.push(fresh);
      }
      markDirty();
      toast(editing ? '活动已更新' : '已创建代管活动', 'success');
      return true;
    },
  });
}

function openParticipantModal(eventId, participant = null) {
  const ev = app.state.competitions.find((c) => c.id === eventId);
  if (!ev) return toast('找不到这个活动。', 'error');
  const editing = Boolean(participant);
  const draft = participant ?? { name: '', isSelf: false, received: null, refunded: 0, finalShare: null, note: '' };
  const body = `
    <div class="form-grid two">
      <label class="field"><span>姓名 / 称呼 *</span><input name="name" type="text" value="${esc(draft.name ?? '')}" maxlength="40" placeholder="本人或朋友称呼" required></label>
      <label class="field checkbox-field"><span>身份</span><label class="check-label"><input type="checkbox" name="isSelf" ${draft.isSelf ? 'checked' : ''}><span>这是我本人（本人行不计算对朋友清算）</span></label></label>
      <label class="field"><span>已实收对方款（代管，元） <small>未知留空</small></span><input name="received" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.received))}" placeholder="实际收到的对方份额"></label>
      <label class="field"><span>已退对方款（元）</span><input name="refunded" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.refunded ?? 0))}" placeholder="尚未退可填 0"></label>
      <label class="field"><span>最终应承担净费用（元）</span><input name="finalShare" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.finalShare))}" placeholder="最终分摊约定金额；未知留空"></label>
      <label class="field"><span>备注</span><input name="note" type="text" value="${esc(draft.note ?? '')}" maxlength="120" placeholder="收款状态、约定等"></label>
    </div>
    <div class="modal-tip">${icon('info', 15)} 朋友清算结果 = 已实收 − 已退对方 − 最终应承担净费用。正数表示应退朋友，负数表示朋友应补。本人行只参与最终份额合计。若确认从未经手对方款，已实收可填 0；状态不明请留空。</div>`;
  openModal({
    title: editing ? '编辑参与者' : '添加参与者',
    eyebrow: esc(ev.title || '代管活动'),
    body,
    formId: 'participant',
    submitLabel: editing ? '保存修改' : '添加参与者',
    onSubmit: async (fd) => {
      const name = String(fd.get('name') ?? '').trim();
      if (!name) throw new Error('请填写参与者姓名或称呼。');
      const num = (key, { fallback = null } = {}) => {
        const raw = String(fd.get(key) ?? '').trim();
        if (raw === '') return fallback;
        const cents = parseAmountField(raw);
        if (!Number.isFinite(cents)) throw new Error('金额请填写非负数字，或留空。');
        return cents;
      };
      const record = {
        id: participant?.id ?? uid('part'),
        name,
        isSelf: fd.get('isSelf') === 'on',
        received: num('received'),
        refunded: num('refunded', { fallback: 0 }),
        finalShare: num('finalShare'),
        note: String(fd.get('note') ?? '').trim(),
      };
      if (participant) Object.assign(participant, record);
      else ev.participants.push(record);
      markDirty();
      toast(editing ? '参与者已更新' : '已添加参与者', 'success');
      return true;
    },
  });
}

function openMemoModal(memo = null) {
  const state = app.state;
  const editing = Boolean(memo);
  const draft = memo ?? { item: '', type: '待批报销', source: '', estimated: null, approved: null, paid: null, status: '待确认', note: '' };
  const types = ['待批报销', '预计收入', '待付款义务', '应收垫款', '其他备查'];
  const statuses = ['待确认', '待批', '待支付', '已批准待收', '已到账', '已支付', '已取消', '不适用'];
  const body = `
    <div class="form-grid two">
      <label class="field span-2"><span>事项 *</span><input name="item" type="text" value="${esc(draft.item ?? '')}" maxlength="100" placeholder="例如：医疗报销申请、下月生活费、某笔待付款" required></label>
      <label class="field"><span>类型</span><select name="type">${types.map((t) => opt(t, t, draft.type === t)).join('')}</select></label>
      <label class="field"><span>来源 / 对象</span><input name="source" type="text" value="${esc(draft.source ?? '')}" maxlength="80" placeholder="例如：家庭、单位、某机构"></label>
      <label class="field"><span>预计 / 申请金额（元）</span><input name="estimated" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.estimated))}" placeholder="可空"></label>
      <label class="field"><span>已批准 / 已确认金额（元）</span><input name="approved" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.approved))}" placeholder="尚未批准留空"></label>
      <label class="field"><span>已到账 / 已支付（元）</span><input name="paid" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.paid))}" placeholder="实际发生的部分"></label>
      <label class="field"><span>状态</span><input name="status" type="text" value="${esc(draft.status ?? '')}" maxlength="40" list="memoStatusList" placeholder="待确认 / 已批准待收 …"><datalist id="memoStatusList">${statuses.map((s) => `<option value="${esc(s)}">`).join('')}</datalist></label>
      <label class="field span-2"><span>备注 / 依据</span><textarea name="note" rows="2" maxlength="400" placeholder="为什么待批、凭证在哪、何时跟进…">${esc(draft.note ?? '')}</textarea></label>
    </div>
    <div class="modal-tip">${icon('info', 15)} 本表不进入实际收支。只有真的到账或付款时，才到「流水账」登记。尚待落实 = 已批准金额 − 已到账/已支付；批准金额留空则显示待确认。</div>`;
  openModal({
    title: editing ? '编辑备查事项' : '添加备查事项',
    eyebrow: 'MEMO / PENDING',
    body,
    formId: 'memo',
    submitLabel: editing ? '保存修改' : '添加备查',
    wide: true,
    onSubmit: async (fd) => {
      const item = String(fd.get('item') ?? '').trim();
      if (!item) throw new Error('请填写事项。');
      const num = (key) => {
        const raw = String(fd.get(key) ?? '').trim();
        if (raw === '') return null;
        const cents = parseAmountField(raw);
        if (!Number.isFinite(cents)) throw new Error('金额请填写非负数字，或留空。');
        return cents;
      };
      const record = {
        id: memo?.id ?? uid('memo'),
        item,
        type: String(fd.get('type') ?? '其他备查'),
        source: String(fd.get('source') ?? '').trim(),
        estimated: num('estimated'),
        approved: num('approved'),
        paid: num('paid'),
        status: String(fd.get('status') ?? '').trim(),
        note: String(fd.get('note') ?? '').trim(),
      };
      if (memo) Object.assign(memo, record);
      else state.memos.push(record);
      markDirty();
      toast(editing ? '备查事项已更新' : '已添加备查事项', 'success');
      return true;
    },
  });
}

function openAccountModal(account = null) {
  const state = app.state;
  const editing = Boolean(account);
  const draft = account ?? { name: '', type: '电子钱包', liquidity: 'usable', openingBalance: null, savingsPlan: false, note: '' };
  const types = ['电子钱包', '银行账户', '现金', '定期存款', '投资账户', '其他'];
  const body = `
    <div class="form-grid two">
      <label class="field"><span>账户名称 *</span><input name="name" type="text" value="${esc(draft.name ?? '')}" maxlength="50" placeholder="例如：微信钱包、某银行卡" required></label>
      <label class="field"><span>账户类型</span><input name="type" type="text" value="${esc(draft.type ?? '')}" maxlength="40" list="accountTypeList"><datalist id="accountTypeList">${types.map((t) => `<option value="${esc(t)}">`).join('')}</datalist></label>
      <label class="field"><span>流动性</span><select name="liquidity">${opt('usable', '可用 · 可随时用于日常', draft.liquidity !== 'locked')}${opt('locked', '锁定 · 定期等不易动用', draft.liquidity === 'locked')}</select></label>
      <label class="field"><span>期初余额（元） <small>未知请留空</small></span><input name="openingBalance" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft.openingBalance))}" placeholder="已盘点填金额；不知道留空"></label>
      <div class="field span-2 checkbox-field"><label class="check-label"><input type="checkbox" name="savingsPlan" ${draft.savingsPlan ? 'checked' : ''}><span>纳入储蓄计划统计（用于计算目标完成率，不改变账面归属）</span></label></div>
      <label class="field span-2"><span>备注</span><input name="note" type="text" value="${esc(draft.note ?? '')}" maxlength="160" placeholder="口径、开户行、到期日等"></label>
    </div>
    <div class="modal-tip">${icon('info', 15)} 期初余额只在第一次盘点时填一次。之后当前余额 = 期初 + 流水账累计流入 − 累计流出。已知确实为 0 才填 0；不知道请留空。</div>`;
  openModal({
    title: editing ? '编辑账户' : '新增账户',
    eyebrow: 'ACCOUNT',
    body,
    formId: 'account',
    submitLabel: editing ? '保存修改' : '添加账户',
    wide: true,
    onSubmit: async (fd) => {
      const name = String(fd.get('name') ?? '').trim();
      if (!name) throw new Error('请填写账户名称。');
      if (state.accounts.some((a) => a.name === name && a.id !== account?.id)) throw new Error('已经有同名账户，请换一个名称或直接编辑原账户。');
      const raw = String(fd.get('openingBalance') ?? '').trim();
      let openingBalance = null;
      if (raw !== '') {
        const cents = parseAmountField(raw);
        if (!Number.isFinite(cents)) throw new Error('期初余额请填写非负数字，或留空表示未知。');
        openingBalance = cents;
      }
      const record = {
        id: account?.id ?? uid('acc'),
        name,
        type: String(fd.get('type') ?? '').trim() || '其他',
        liquidity: fd.get('liquidity') === 'locked' ? 'locked' : 'usable',
        openingBalance,
        savingsPlan: fd.get('savingsPlan') === 'on',
        note: String(fd.get('note') ?? '').trim(),
      };
      if (account) Object.assign(account, record);
      else state.accounts.push(record);
      markDirty();
      toast(editing ? '账户已更新' : '已新增账户', 'success');
      return true;
    },
  });
}

function openSavingsGoalModal() {
  const draft = app.state.preferences.savingsGoal;
  const body = `
    <label class="field"><span>储蓄目标金额（元） <small>留空清除目标</small></span><input name="goal" type="text" inputmode="decimal" value="${esc(moneyInputValue(draft))}" placeholder="例如：10000"></label>
    <div class="modal-tip">${icon('info', 15)} 目标只是方向，不是现有余额。完成率 = 已标记“纳入储蓄计划”的账户当前余额 ÷ 目标。请先按实际盘点账户。</div>`;
  openModal({
    title: '设置储蓄目标',
    eyebrow: 'SAVINGS GOAL',
    body,
    formId: 'savings-goal',
    submitLabel: '保存目标',
    onSubmit: async (fd) => {
      const raw = String(fd.get('goal') ?? '').trim();
      if (raw === '') {
        app.state.preferences.savingsGoal = null;
      } else {
        const cents = parseAmountField(raw);
        if (!Number.isFinite(cents)) throw new Error('目标金额请填写非负数字，或留空。');
        app.state.preferences.savingsGoal = cents;
      }
      markDirty();
      toast('储蓄目标已更新', 'success');
      return true;
    },
  });
}

function openAttrModal(attr = null) {
  const state = app.state;
  const editing = Boolean(attr);
  const draft = attr ?? { name: '', impact: 'expense', note: '' };
  const builtin = Boolean(attr?.builtin);
  const usage = attr ? state.transactions.filter((t) => t.attributeId === attr.id).length : 0;
  const impactField = builtin
    ? `<input type="hidden" name="impact" value="${esc(draft.impact)}"><div class="field"><span>个人资金影响</span><div class="static-field">${esc(IMPACT_LABELS[draft.impact] ?? '')} <small>内置属性不可改影响方式</small></div></div>`
    : `<label class="field"><span>个人资金影响 *</span><select name="impact">${opt('income', '计入个人收入（仅流入时）', draft.impact === 'income')}${opt('expense', '计入个人支出（仅流出时）', draft.impact === 'expense')}${opt('none', '不计个人收支（往来/划转）', draft.impact === 'none')}</select></label>`;
  const body = `
    <div class="form-grid two">
      <label class="field"><span>属性名称 *</span><input name="name" type="text" value="${esc(draft.name)}" maxlength="40" required></label>
      ${impactField}
      <label class="field span-2"><span>说明</span><textarea name="note" rows="2" maxlength="200">${esc(draft.note ?? '')}</textarea></label>
    </div>
    ${usage ? `<div class="modal-tip">${icon('info', 15)} 这个属性已被 ${usage} 笔流水使用。修改影响方式会重新计算历史汇总，请确认你确实要改变口径。</div>` : ''}`;
  openModal({
    title: editing ? '编辑资金属性' : '添加资金属性',
    eyebrow: 'ATTRIBUTE',
    body,
    formId: 'attr',
    submitLabel: editing ? '保存修改' : '添加属性',
    onSubmit: async (fd) => {
      const name = String(fd.get('name') ?? '').trim();
      if (!name) throw new Error('请填写属性名称。');
      if (state.attributes.some((a) => a.name === name && a.id !== attr?.id)) throw new Error('已有同名资金属性。');
      const impact = builtin ? attr.impact : String(fd.get('impact') ?? 'none');
      if (!['income', 'expense', 'none'].includes(impact)) throw new Error('请选择有效的个人资金影响方式。');
      const record = { id: attr?.id ?? uid('attr'), name, impact, note: String(fd.get('note') ?? '').trim(), builtin: builtin };
      if (attr) Object.assign(attr, record);
      else state.attributes.push(record);
      markDirty();
      toast(editing ? '属性已更新' : '已添加属性', 'success');
      return true;
    },
  });
}

function openCategoryModal(cat = null) {
  const state = app.state;
  const editing = Boolean(cat);
  const draft = cat ?? { name: '', direction: 'expense', note: '' };
  const usage = cat ? state.transactions.filter((t) => t.categoryId === cat.id).length + state.budgets.filter((b) => b.categoryId === cat.id).length : 0;
  const body = `
    <div class="form-grid two">
      <label class="field"><span>分类名称 *</span><input name="name" type="text" value="${esc(draft.name ?? '')}" maxlength="40" required></label>
      <label class="field"><span>默认方向 *</span><select name="direction">${opt('expense', '支出', draft.direction === 'expense')}${opt('income', '收入', draft.direction === 'income')}${opt('other', '往来 / 划转', draft.direction === 'other')}</select></label>
      <label class="field span-2"><span>备注 / 口径</span><textarea name="note" rows="2" maxlength="200">${esc(draft.note ?? '')}</textarea></label>
    </div>
    ${usage ? `<div class="modal-tip">${icon('info', 15)} 这个分类已被 ${usage} 处流水或预算使用。修改名称会同步显示在新旧记录上；删除前需要先处理这些记录。</div>` : ''}`;
  openModal({
    title: editing ? '编辑分类' : '添加分类',
    eyebrow: 'CATEGORY',
    body,
    formId: 'category',
    submitLabel: editing ? '保存修改' : '添加分类',
    onSubmit: async (fd) => {
      const name = String(fd.get('name') ?? '').trim();
      if (!name) throw new Error('请填写分类名称。');
      if (state.categories.some((c) => c.name === name && c.id !== cat?.id)) throw new Error('已有同名分类。');
      const direction = String(fd.get('direction') ?? 'expense');
      if (!['income', 'expense', 'other'].includes(direction)) throw new Error('请选择默认方向。');
      const record = { id: cat?.id ?? uid('cat'), name, direction, note: String(fd.get('note') ?? '').trim() };
      if (cat) Object.assign(cat, record);
      else state.categories.push(record);
      markDirty();
      toast(editing ? '分类已更新' : '已添加分类', 'success');
      return true;
    },
  });
}

function openChangePasswordModal() {
  const body = `
    <div class="form-grid">
      <label class="field"><span>当前密码 *</span><input name="oldPassword" type="password" autocomplete="current-password" required></label>
      <label class="field"><span>新密码 * <small>至少 8 个字符</small></span><input name="newPassword" type="password" autocomplete="new-password" minlength="8" required></label>
      <label class="field"><span>确认新密码 *</span><input name="confirm" type="password" autocomplete="new-password" required></label>
    </div>
    <div class="modal-tip">${icon('lock', 15)} 修改密码会用新密码重新派生密钥并重新加密整个账本，旧密码立即失效，其他已登录会话会被退出。请记牢新密码，忘记无法恢复。</div>`;
  openModal({
    title: '修改本机密码',
    eyebrow: 'SECURITY',
    body,
    formId: 'change-password',
    submitLabel: '修改密码并重新加密',
    onSubmit: async (fd) => {
      const oldPassword = String(fd.get('oldPassword') ?? '');
      const newPassword = String(fd.get('newPassword') ?? '');
      if (newPassword.length < 8) throw new Error('新密码至少需要 8 个字符。');
      if (newPassword !== String(fd.get('confirm') ?? '')) throw new Error('两次输入的新密码不一致。');
      if (newPassword === oldPassword) throw new Error('新密码不能与原密码相同。');
      const response = await api('/api/auth/change-password', { method: 'POST', body: { oldPassword, newPassword } });
      app.user = response.user ?? app.user;
      toast('密码已修改，账本已用新密钥重新加密', 'success');
      return true;
    },
  });
}

function openDeleteAccountModal() {
  const body = `
    <p class="confirm-message">确定要永久删除本机账号 <strong>${esc(app.user?.username ?? '')}</strong> 吗？<br>这会删除此账号的加密账本、登录记录与备份副本，<strong>无法撤销</strong>。</p>
    <label class="field"><span>输入当前密码确认 *</span><input name="password" type="password" autocomplete="current-password" required></label>`;
  openModal({
    title: '删除本机账号',
    eyebrow: 'IRREVERSIBLE',
    body,
    formId: 'delete-account',
    submitLabel: '永久删除账号',
    danger: true,
    onSubmit: async (fd) => {
      const password = String(fd.get('password') ?? '');
      if (!password) throw new Error('请输入当前密码。');
      await api('/api/auth/account', { method: 'DELETE', body: { password } });
      const uidForCleanup = app.user?.id;
      if (uidForCleanup) {
        localStorage.removeItem(`flexledger:ai:meta:${uidForCleanup}`);
        localStorage.removeItem(`flexledger:ai:key:${uidForCleanup}`);
        localStorage.removeItem(`flexledger:month:${uidForCleanup}`);
        sessionStorage.removeItem(`flexledger:ai:key:${uidForCleanup}`);
      }
      app.user = null;
      app.state = null;
      disconnectSync();
      app.revision = 0;
      app.syncConflict = null;
      app.pendingRemote = null;
      app.serverInfo = null;
      app.ai.result = null;
      app.ai.error = '';
      history.replaceState(null, '', location.pathname);
      toast('本机账号已删除', 'success');
      return true;
    },
  });
}

/* ================================================================== */
/* ACTIONS: persistence-adjacent UI actions                           */
/* ================================================================== */

async function enterApp(user) {
  app.user = user;
  const data = await api('/api/state');
  app.state = normalizeState(data.state);
  app.revision = Number.isInteger(data.revision) ? data.revision : 0;
  app.user.revision = app.revision;
  app.lastSavedAt = data.updatedAt ?? user.updatedAt ?? null;
  app.syncConflict = null;
  app.pendingRemote = null;
  app.saveStatus = 'saved';
  app.saveError = '';
  app.serverInfo = null;
  const storedMonth = localStorage.getItem(`flexledger:month:${user.id}`);
  app.month = isValidMonth(storedMonth) ? storedMonth : currentMonth();
  app.txFilters = { month: app.month, search: '', attr: '', category: '', account: '', status: 'active' };
  app.ai.result = null;
  app.ai.error = '';
  app.ai.loading = false;
  loadAiConfig();
  app.route = routeFromHash();
  if (!location.hash) history.replaceState(null, '', `${location.pathname}#/dashboard`);
  renderShell();
  connectSync();
}

async function logout() {
  try {
    await flushSave();
  } catch {
    /* already reported */
  }
  const uidForCleanup = app.user?.id;
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    /* ignore local logout errors */
  }
  disconnectSync();
  if (uidForCleanup) sessionStorage.removeItem(`flexledger:ai:key:${uidForCleanup}`);
  app.user = null;
  app.state = null;
  app.revision = 0;
  app.syncConflict = null;
  app.pendingRemote = null;
  app.connection = 'connecting';
  app.serverInfo = null;
  app.ai.result = null;
  app.ai.error = '';
  app.ai.loading = false;
  app.ai.config = { preset: 'deepseek', endpoint: AI_PRESETS.deepseek.endpoint, model: AI_PRESETS.deepseek.model, apiKey: '', rememberKey: false, anonymous: false };
  app.authMode = 'login';
  app.githubPending = null;
  history.replaceState(null, '', location.pathname);
  renderAuth();
  toast('已退出，并清除本次会话的 API Key', 'success');
}

function exportJsonBackup() {
  const data = snapshotForExport(app.state);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `local-flex-ledger-backup-${todayISO()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  toast('已导出明文备份 JSON。请放在安全位置，不要上传到公开仓库。', 'success');
}

async function handleImportFile(file) {
  const input = document.getElementById('importFile');
  if (!file) return;
  try {
    if (file.size > 5 * 1024 * 1024) throw new Error('备份文件过大（上限约 5 MB）。');
    const text = await file.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('文件不是有效的 JSON。');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('备份文件格式不正确。');
    const candidate = normalizeState(parsed);
    const ok = await askConfirm({
      title: '导入备份并覆盖当前账本？',
      message: `这会把当前账号的所有数据替换为文件 <strong>${esc(file.name)}</strong> 中的内容。建议先导出当前备份。此操作不可撤销，确定继续吗？`,
      confirmLabel: '覆盖并导入',
      danger: true,
    });
    if (!ok) {
      if (input) input.value = '';
      return;
    }
    app.state = candidate;
    markDirty();
    renderView();
    toast('备份已导入，正在保存到本机加密账本', 'success');
  } catch (error) {
    toast(errorMessage(error), 'error');
    if (input) input.value = '';
  }
}

function readAiConfigFromForm(form) {
  const fd = new FormData(form);
  const cfg = {
    preset: String(fd.get('preset') ?? 'custom'),
    endpoint: String(fd.get('endpoint') ?? '').trim(),
    model: String(fd.get('model') ?? '').trim(),
    apiKey: String(fd.get('apiKey') ?? '').trim(),
    rememberKey: fd.get('rememberKey') === 'on',
    anonymous: fd.get('anonymous') === 'on',
  };
  let url;
  try {
    url = new URL(cfg.endpoint);
  } catch {
    throw new Error('API 地址格式不正确。');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('API 地址只支持 http 或 https。');
  if (!cfg.model) throw new Error('请填写模型名称。');
  return cfg;
}

function runLocalSummary() {
  const text = buildLocalSummaryText(app.state, app.month);
  app.ai.result = { source: 'local', text, model: null, usage: null, at: new Date().toISOString(), month: app.month };
  app.ai.error = '';
  renderView();
  const card = document.querySelector('.ai-result-card');
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runAiSummary() {
  if (app.ai.loading) return;
  const form = document.getElementById('aiConfigForm');
  if (form) {
      try {
        const cfg = readAiConfigFromForm(form);
        persistAiConfig(cfg);
      } catch (error) {
      app.ai.error = errorMessage(error);
      renderAiFeedbackOnly();
      toast(errorMessage(error), 'error');
      return;
    }
  }
  const cfg = app.ai.config;
  const { messages } = aiMessagesFor(app.state, app.month, { anonymous: cfg.anonymous });
  app.ai.loading = true;
  app.ai.error = '';
  app.ai.result = null;
  renderView();
  try {
    const response = await api('/api/ai/summarize', {
      method: 'POST',
      body: { endpoint: cfg.endpoint, apiKey: cfg.apiKey, model: cfg.model, messages },
    });
    app.ai.result = { source: 'api', text: response.text, model: response.model, usage: response.usage ?? null, at: new Date().toISOString(), month: app.month };
    app.ai.error = '';
  } catch (error) {
    app.ai.error = errorMessage(error);
  } finally {
    app.ai.loading = false;
    if (app.route === 'ai') renderView();
    maybeApplyRemote();
  }
}

function renderAiFeedbackOnly() {
  // Current implementation simply re-renders the AI page; kept as a named helper
  // to make the feedback path explicit.
  if (app.route === 'ai') renderView();
}

/* ================================================================== */
/* EVENT HANDLERS                                                     */
/* ================================================================== */

async function handleAuthSubmit(form) {
  if (app.authBusy) return;
  const fd = new FormData(form);
  const username = String(fd.get('username') ?? '').trim();
  const password = String(fd.get('password') ?? '');
  const confirm = String(fd.get('confirm') ?? '');
  const errEl = document.getElementById('authError');
  const setError = (text) => {
    if (errEl) errEl.textContent = text;
  };
  if (!username || !password) return setError('请填写用户名和密码。');
  if (app.authMode === 'register') {
    if (password.length < 8) return setError('密码至少需要 8 个字符。');
    if (password !== confirm) return setError('两次输入的密码不一致。');
  }
  app.authBusy = true;
  const btn = form.querySelector('button[type=submit]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = app.authMode === 'register' ? '正在创建加密保险库…' : '正在验证并解密…';
  }
  try {
    const path = app.authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const response = await api(path, { method: 'POST', body: { username, password } });
    app.authBusy = false;
    await enterApp(response.user);
    toast(app.authMode === 'register' ? '本机账号已创建，账本已加密保存' : '已解锁本机账本', 'success');
  } catch (error) {
    app.authBusy = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = app.authMode === 'register' ? '创建并进入' : '解锁我的账本';
    }
    setError(errorMessage(error));
  }
}

async function handleGithubComplete(form) {
  if (app.authBusy) return;
  const pending = app.githubPending;
  if (!pending) {
    renderAuth();
    return;
  }
  const fd = new FormData(form);
  const password = String(fd.get('password') ?? '');
  const confirm = String(fd.get('confirm') ?? '');
  const errEl = document.getElementById('authError');
  const setError = (text) => {
    if (errEl) errEl.textContent = text;
  };
  if (!password) return setError('请输入账本密码。');
  if (pending.isNew) {
    if (password.length < 8) return setError('账本密码至少需要 8 个字符。');
    if (password !== confirm) return setError('两次输入的密码不一致。');
  }
  app.authBusy = true;
  const btn = form.querySelector('button[type=submit]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = pending.isNew ? '正在创建…' : '正在解锁…';
  }
  try {
    const response = await api('/api/auth/github/complete', { method: 'POST', body: { password } });
    app.authBusy = false;
    app.githubPending = null;
    await enterApp(response.user);
    toast(pending.isNew ? 'GitHub 账号已创建，账本已加密保存' : '已通过 GitHub 登录', 'success');
  } catch (error) {
    app.authBusy = false;
    if (error.code === 'GITHUB_TICKET_INVALID' || error.status === 401 && /过期/.test(error.message)) {
      app.githubPending = null;
      renderAuth();
      const freshError = document.getElementById('authError');
      if (freshError) freshError.textContent = 'GitHub 登录状态已过期，请重新登录。';
      return;
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = pending.isNew ? '创建并进入' : '解锁';
    }
    setError(errorMessage(error));
  }
}

async function handleAction(el, event) {
  const action = el.dataset.action;
  const id = el.dataset.id;
  const state = app.state;
  switch (action) {
    case 'auth-tab':
      app.authMode = el.dataset.mode === 'register' ? 'register' : 'login';
      app.authBusy = false;
      renderAuth();
      return;
    case 'github-cancel':
      try {
        await api('/api/auth/github/cancel', { method: 'POST' });
      } catch {
        /* ignore */
      }
      app.githubPending = null;
      app.authBusy = false;
      renderAuth();
      return;
    case 'github-link':
      try {
        const response = await api('/api/auth/github/link/start', { method: 'POST', body: {} });
        if (response.authorizeUrl) location.href = response.authorizeUrl;
      } catch (error) {
        toast(errorMessage(error), 'error');
      }
      return;
    case 'modal-close':
      closeModal(false);
      return;
    case 'sync-info':
      await openSyncInfo();
      return;
    case 'sync-now':
      await syncNow();
      return;
    case 'copy-text': {
      const text = el.dataset.text ?? '';
      try {
        await navigator.clipboard.writeText(text);
        toast('已复制', 'success');
      } catch {
        toast('复制失败，请手动选择', 'error');
      }
      return;
    }
    case 'conflict-reload':
      closeModal(false);
      await loadRemoteConflict();
      return;
    case 'conflict-overwrite':
      closeModal(false);
      await overwriteLocalConflict();
      return;
    case 'mobile-more':
      openMoreSheet();
      return;
    case 'modal-nav':
      closeModal(false);
      location.hash = `#/${el.dataset.route}`;
      return;
    case 'dash-chart':
      app.dashChart = el.dataset.mode === 'categories' ? 'categories' : 'trend';
      renderView();
      return;
    case 'logout':
      await logout();
      return;
    case 'go-reconcile':
      location.hash = '#/reconcile';
      return;
    case 'go-transactions':
      location.hash = '#/transactions';
      return;
    case 'tx-new':
      openTxModal();
      return;
    case 'tx-edit': {
      const tx = findTx(id);
      if (tx) openTxModal(tx);
      return;
    }
    case 'tx-void': {
      const tx = findTx(id);
      if (!tx) return;
      tx.status = 'void';
      tx.updatedAt = new Date().toISOString();
      markDirty();
      renderView();
      toast('已标为作废；不再计入任何汇总', 'success');
      return;
    }
    case 'tx-restore': {
      const tx = findTx(id);
      if (!tx) return;
      tx.status = '已确认';
      tx.updatedAt = new Date().toISOString();
      markDirty();
      renderView();
      toast('已恢复为有效流水', 'success');
      return;
    }
    case 'tx-clear-filters':
      app.txFilters = { month: app.month, search: '', attr: '', category: '', account: '', status: 'active' };
      renderView();
      return;
    case 'budget-new':
      openBudgetModal();
      return;
    case 'budget-edit': {
      const b = state.budgets.find((x) => x.id === id);
      if (b) openBudgetModal(b);
      return;
    }
    case 'budget-delete': {
      const b = state.budgets.find((x) => x.id === id);
      if (!b) return;
      const ok = await askConfirm({ title: '删除这条预算？', message: `将删除 ${esc(b.month)} 的预算科目。实际流水不会被删除。`, confirmLabel: '删除预算' });
      if (!ok) return;
      state.budgets = state.budgets.filter((x) => x.id !== id);
      markDirty();
      renderView();
      toast('预算科目已删除', 'success');
      return;
    }
    case 'budget-copy-prev': {
      const prev = previousMonth(app.month);
      if (!budgetsForMonth(state, prev).length) return toast('上个月没有可复制的预算。', 'info');
      const existing = new Set(budgetsForMonth(state, app.month).map((b) => b.categoryId));
      const copies = nextMonthBudgets(state, prev, app.month).filter((b) => !existing.has(b.categoryId));
      if (!copies.length) return toast('本月已经包含上月所有预算科目。', 'info');
      state.budgets.push(...copies);
      markDirty();
      renderView();
      toast(`已复制 ${copies.length} 项上月预算到本月`, 'success');
      return;
    }
    case 'lesson-new':
      openLessonModal();
      return;
    case 'lesson-edit': {
      const l = state.lessons.find((x) => x.id === id);
      if (l) openLessonModal(l);
      return;
    }
    case 'lesson-delete': {
      const l = state.lessons.find((x) => x.id === id);
      if (!l) return;
      const ok = await askConfirm({ title: '删除这条课时记录？', message: `将删除「${esc(l.source || '未命名')}」 ${esc(l.month ?? '')} 的记录。已经记入流水账的金额不会自动删除。`, confirmLabel: '删除记录' });
      if (!ok) return;
      state.lessons = state.lessons.filter((x) => x.id !== id);
      markDirty();
      renderView();
      toast('课时记录已删除', 'success');
      return;
    }
    case 'comp-new':
      openCompetitionModal();
      return;
    case 'comp-edit': {
      const ev = state.competitions.find((x) => x.id === id);
      if (ev) openCompetitionModal(ev);
      return;
    }
    case 'comp-delete': {
      const ev = state.competitions.find((x) => x.id === id);
      if (!ev) return;
      const ok = await askConfirm({ title: '删除这个代管活动？', message: `将删除「${esc(ev.title || '未命名活动')}」及其所有参与者、分摊和清算记录。已经录入的流水不会自动删除。`, confirmLabel: '删除活动' });
      if (!ok) return;
      state.competitions = state.competitions.filter((x) => x.id !== id);
      markDirty();
      renderView();
      toast('代管活动已删除', 'success');
      return;
    }
    case 'participant-new': {
      openParticipantModal(el.dataset.event);
      return;
    }
    case 'participant-edit': {
      const ev = state.competitions.find((x) => x.id === el.dataset.event);
      const p = ev?.participants.find((x) => x.id === id);
      if (p) openParticipantModal(ev.id, p);
      return;
    }
    case 'participant-delete': {
      const ev = state.competitions.find((x) => x.id === el.dataset.event);
      const p = ev?.participants.find((x) => x.id === id);
      if (!ev || !p) return;
      const ok = await askConfirm({ title: '删除这个参与者？', message: `将删除「${esc(p.name || '未命名')}」的份额、已收与退款记录。`, confirmLabel: '删除参与者' });
      if (!ok) return;
      ev.participants = ev.participants.filter((x) => x.id !== id);
      markDirty();
      renderView();
      toast('参与者已删除', 'success');
      return;
    }
    case 'memo-new':
      openMemoModal();
      return;
    case 'memo-edit': {
      const m = state.memos.find((x) => x.id === id);
      if (m) openMemoModal(m);
      return;
    }
    case 'memo-delete': {
      const m = state.memos.find((x) => x.id === id);
      if (!m) return;
      const ok = await askConfirm({ title: '删除这条备查事项？', message: `将删除「${esc(m.item || '未命名事项')}」。实际流水不受影响。`, confirmLabel: '删除事项' });
      if (!ok) return;
      state.memos = state.memos.filter((x) => x.id !== id);
      markDirty();
      renderView();
      toast('备查事项已删除', 'success');
      return;
    }
    case 'account-new':
      openAccountModal();
      return;
    case 'account-edit': {
      const a = state.accounts.find((x) => x.id === id);
      if (a) openAccountModal(a);
      return;
    }
    case 'account-delete': {
      const a = state.accounts.find((x) => x.id === id);
      if (!a) return;
      const used = state.transactions.filter((t) => t.accountId === id).length;
      if (used > 0) {
        toast(`这个账户已被 ${used} 笔流水使用，不能直接删除。可以改名或把它保留为历史账户。`, 'error');
        return;
      }
      const ok = await askConfirm({ title: '删除这个账户？', message: `将删除账户「${esc(a.name)}」。它还没有任何流水。`, confirmLabel: '删除账户' });
      if (!ok) return;
      state.accounts = state.accounts.filter((x) => x.id !== id);
      markDirty();
      renderView();
      toast('账户已删除', 'success');
      return;
    }
    case 'savings-goal-edit':
      openSavingsGoalModal();
      return;
    case 'attr-new':
      openAttrModal();
      return;
    case 'attr-edit': {
      const a = state.attributes.find((x) => x.id === id);
      if (a) openAttrModal(a);
      return;
    }
    case 'attr-delete': {
      const a = state.attributes.find((x) => x.id === id);
      if (!a) return;
      if (a.builtin) return toast('内置资金属性不能删除；可以修改显示名称和说明。', 'error');
      const used = state.transactions.filter((t) => t.attributeId === id).length;
      if (used > 0) return toast(`这个属性已被 ${used} 笔流水使用，不能删除。`, 'error');
      const ok = await askConfirm({ title: '删除这个资金属性？', message: `将删除自定义属性「${esc(a.name)}」。`, confirmLabel: '删除属性' });
      if (!ok) return;
      state.attributes = state.attributes.filter((x) => x.id !== id);
      markDirty();
      renderView();
      toast('资金属性已删除', 'success');
      return;
    }
    case 'cat-new':
      openCategoryModal();
      return;
    case 'cat-edit': {
      const c = state.categories.find((x) => x.id === id);
      if (c) openCategoryModal(c);
      return;
    }
    case 'cat-delete': {
      const c = state.categories.find((x) => x.id === id);
      if (!c) return;
      const usedTx = state.transactions.filter((t) => t.categoryId === id).length;
      const usedBud = state.budgets.filter((b) => b.categoryId === id).length;
      if (usedTx + usedBud > 0) return toast(`这个分类已被 ${usedTx} 笔流水、${usedBud} 条预算使用，不能直接删除。可以先改名继续使用。`, 'error');
      const ok = await askConfirm({ title: '删除这个分类？', message: `将删除分类「${esc(c.name)}」。`, confirmLabel: '删除分类' });
      if (!ok) return;
      state.categories = state.categories.filter((x) => x.id !== id);
      markDirty();
      renderView();
      toast('分类已删除', 'success');
      return;
    }
    case 'export-json':
      exportJsonBackup();
      return;
    case 'reset-template': {
      const ok = await askConfirm({ title: '清空为空白模板？', message: '将删除当前账号全部流水、预算、课时、代管、备查与账户期初设置，恢复通用空白模板。此操作不可撤销，建议先导出备份。', confirmLabel: '确认清空', danger: true });
      if (!ok) return;
      app.state = defaultState();
      markDirty();
      renderView();
      toast('已恢复为空白模板', 'success');
      return;
    }
    case 'change-password':
      openChangePasswordModal();
      return;
    case 'delete-account':
      openDeleteAccountModal();
      return;
    case 'ai-local':
      runLocalSummary();
      return;
    case 'ai-run':
      await runAiSummary();
      return;
    case 'ai-copy': {
      const text = app.ai.result?.text;
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        toast('已复制总结文本', 'success');
      } catch {
        toast('浏览器不允许访问剪贴板，请手动选择文本复制。', 'error');
      }
      return;
    }
    default:
      return;
  }
}

document.addEventListener('click', async (event) => {
  const el = event.target.closest('[data-action]');
  if (!el) return;
  if (el.tagName === 'A') return;
  event.preventDefault();
  try {
    await handleAction(el, event);
  } catch (error) {
    toast(errorMessage(error), 'error');
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const kind = form.dataset.form;
  if (kind === 'auth') {
    await handleAuthSubmit(form);
    return;
  }
  if (kind === 'github-complete') {
    await handleGithubComplete(form);
    return;
  }
  if (kind === 'confirm') {
    closeModal(true);
    return;
  }
  if (kind === 'ai-config') {
    try {
      const cfg = readAiConfigFromForm(form);
      persistAiConfig(cfg);
      app.ai.error = '';
      toast('API 配置已保存在此浏览器', 'success');
      renderView();
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
    return;
  }
  if (app.modal && kind === app.modal.formId) {
    const submit = form.querySelector('button[type=submit]');
    if (submit) submit.disabled = true;
    try {
      await app.modal.onSubmit(new FormData(form), form);
      closeModal(true);
      if (app.user && app.state) renderView();
      else renderAuth();
    } catch (error) {
      showModalError(errorMessage(error));
      if (submit) submit.disabled = false;
    }
  }
});

document.addEventListener('change', async (event) => {
  const t = event.target;
  if (!(t instanceof HTMLElement)) return;
  if (t.id === 'monthPicker') {
    if (!isValidMonth(t.value) || !app.user) return;
    app.month = t.value;
    app.txFilters.month = t.value;
    localStorage.setItem(`flexledger:month:${app.user.id}`, app.month);
    app.ai.result = null;
    app.ai.error = '';
    renderShell();
    return;
  }
  if (t.dataset.txFilter) {
    app.txFilters[t.dataset.txFilter] = t.value;
    renderView();
    return;
  }
  if (t.id === 'txSearch') {
    renderView();
    return;
  }
  if (t.dataset.reconField) {
    const month = app.month;
    const field = t.dataset.reconField;
    app.state.reconciliations[month] ??= {};
    const rec = app.state.reconciliations[month];
    const raw = t.value.trim();
    if (raw === '') rec[field] = null;
    else {
      const cents = parseMoney(raw);
      if (cents === null || cents < 0) {
        toast('金额请填写非负数字，或留空表示待填。', 'error');
        renderView();
        return;
      }
      rec[field] = cents;
    }
    markDirty();
    renderView();
    return;
  }
  if (t.dataset.checklist) {
    const month = app.month;
    app.state.reconciliations[month] ??= {};
    app.state.reconciliations[month].checklist ??= {};
    app.state.reconciliations[month].checklist[t.dataset.checklist] = t.value;
    markDirty();
    renderView();
    return;
  }
  if (t.dataset.reconNote !== undefined) {
    const month = app.month;
    app.state.reconciliations[month] ??= {};
    app.state.reconciliations[month].note = t.value;
    markDirty();
    return;
  }
  if (t.id === 'importFile') {
    const file = t.files?.[0];
    await handleImportFile(file);
    return;
  }
  if (t.id === 'txAttr') {
    const attr = app.state.attributes.find((a) => a.id === t.value);
    if (attr) {
      const form = t.closest('form');
      const target = attr.impact === 'income' ? 'in' : attr.impact === 'expense' ? 'out' : null;
      if (form && target) {
        const radio = form.querySelector(`input[name="flow"][value="${target}"]`);
        if (radio) radio.checked = true;
      }
    }
    return;
  }
  if (t.id === 'aiPreset') {
    const preset = AI_PRESETS[t.value];
    if (preset && t.value !== 'custom') {
      const endpoint = document.getElementById('aiEndpoint');
      const model = document.getElementById('aiModel');
      if (endpoint) endpoint.value = preset.endpoint;
      if (model) model.value = preset.model;
    }
    return;
  }
  if (t.id === 'aiAnonymous') {
    const form = document.getElementById('aiConfigForm');
    if (!form) return;
    try {
      const cfg = readAiConfigFromForm(form);
      persistAiConfig(cfg);
      renderView();
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
    return;
  }
});

document.addEventListener('input', (event) => {
  const t = event.target;
  if (!(t instanceof HTMLElement)) return;
  if (t.id === 'txSearch') {
    app.txFilters.search = t.value;
    refreshTxResults();
  } else if (t.id === 'aiAnonymous') {
    // Some browsers fire input before change for checkboxes; change handles it.
  }
});

modalEl.addEventListener('cancel', (event) => {
  event.preventDefault();
  closeModal(false);
});
modalEl.addEventListener('click', (event) => {
  if (event.target === modalEl) closeModal(false);
});

window.addEventListener('hashchange', () => {
  if (!app.user || !app.state) return;
  const next = routeFromHash();
  if (next === app.route) return;
  app.route = next;
  renderShell();
  window.scrollTo({ top: 0, behavior: 'instant' });
});

window.addEventListener('beforeunload', (event) => {
  if (savePending || app.saveStatus === 'saving') {
    flushSave();
    event.preventDefault();
    event.returnValue = '';
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && app.user && (savePending || app.saveStatus === 'saving')) {
    flushSave();
  }
  if (document.visibilityState === 'visible' && app.user) pollSync();
});

let syncPollBusy = false;
async function pollSync() {
  if (syncPollBusy || !app.user || document.hidden || app.syncConflict) return;
  if (app.saveStatus === 'saving' || savePending) return;
  syncPollBusy = true;
  try {
    const meta = await api('/api/state/meta');
    if (app.connection !== 'online') {
      app.connection = 'online';
      updateSaveBadge();
    }
    if (meta.revision > app.revision) await handleRemoteUpdate({ ...meta, clientId: null });
  } catch (error) {
    if (error.code === 'NETWORK' || error.status === 401) {
      if (app.connection !== 'offline') {
        app.connection = 'offline';
        updateSaveBadge();
      }
    }
  } finally {
    syncPollBusy = false;
  }
}
setInterval(pollSync, 6000);

/* ------------------------------- boot ----------------------------- */

async function init() {
  try {
    const info = await api('/api/server-info');
    app.serverInfo = info;
    app.githubEnabled = Boolean(info.githubOAuth);
  } catch {
    /* keep defaults */
  }
  const params = new URLSearchParams(location.search);
  const ghError = params.get('github_error');
  const ghLinked = params.get('github_linked');
  const ghAuth = params.get('github_auth');
  if (params.has('github_error') || params.has('github_linked') || params.has('github_auth')) {
    history.replaceState(null, '', `${location.pathname}${location.hash}`);
  }
  try {
    const me = await api('/api/auth/me');
    await enterApp(me.user);
    if (ghLinked) toast('GitHub 已绑定', 'success');
    if (ghError) toast(`GitHub：${ghError}`, 'error');
  } catch {
    app.user = null;
    app.authMode = 'login';
    app.githubPending = null;
    try {
      const pending = await api('/api/auth/github/pending');
      if (pending.pending) app.githubPending = pending;
    } catch {
      /* GitHub login may be disabled or offline */
    }
    renderAuth();
    const errEl = document.getElementById('authError');
    if (ghError && errEl) errEl.textContent = `GitHub：${ghError}`;
    else if (ghAuth && !app.githubPending && errEl) errEl.textContent = 'GitHub 登录状态已过期，请重试。';
  }
}

init();
