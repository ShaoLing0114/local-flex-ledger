/* Small shared helpers. No dependencies, no network. */

export const yuanFormatter = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'CNY',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export function uid(prefix = 'id') {
  if (globalThis.crypto?.randomUUID) return `${prefix}_${globalThis.crypto.randomUUID()}`;
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/** Parse a user-entered yuan amount into integer cents. Empty/invalid -> null. */
export function parseMoney(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value * 100);
  const cleaned = String(value).trim().replace(/[¥￥,\s，]/g, '');
  if (cleaned === '') return null;
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

/** Strict non-negative amount parser for form submission. Returns integer cents or null. */
export function parseAmountField(value, { optional = false } = {}) {
  if (value === null || value === undefined || String(value).trim() === '') return optional ? null : NaN;
  const cents = parseMoney(value);
  if (cents === null || cents < 0) return NaN;
  return cents;
}

export function fmtMoney(cents, { sign = false } = {}) {
  if (cents === null || cents === undefined || !Number.isFinite(Number(cents))) return '—';
  const value = Number(cents) / 100;
  const text = yuanFormatter.format(value);
  if (sign && value > 0) return `+${text}`;
  return text;
}

export function fmtSigned(cents) {
  if (cents === null || cents === undefined) return '—';
  if (cents > 0) return `+${fmtMoney(cents)}`;
  if (cents < 0) return `−${fmtMoney(Math.abs(cents))}`;
  return fmtMoney(0);
}

export function fmtPercent(numerator, denominator, digits = 1) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return '—';
  return `${((numerator / denominator) * 100).toFixed(digits)}%`;
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function isValidMonth(value) {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

export function monthLabel(month) {
  if (!isValidMonth(month)) return String(month ?? '');
  const [y, m] = month.split('-').map(Number);
  return `${y}年${m}月`;
}

export function shiftMonth(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function previousMonth(month) {
  return shiftMonth(month, -1);
}

export function lastMonths(month, count = 6) {
  const out = [];
  for (let i = count - 1; i >= 0; i -= 1) out.push(shiftMonth(month, -i));
  return out;
}

export function fmtDate(iso) {
  if (!iso) return '—';
  return String(iso).slice(0, 10);
}

export function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function truncate(text, max = 60) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function debounce(fn, wait = 250) {
  let timer;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

export function safeJsonParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error };
  }
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Build a native DOM node from an HTML string. Scripts inserted this way do not execute. */
export function htmlToElement(html) {
  const template = document.createElement('template');
  template.innerHTML = html.trim();
  return template.content.firstElementChild;
}
