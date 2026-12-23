/* Data shape, pure calculations and helpers for the local ledger. */

import { fmtMoney, lastMonths, shiftMonth, uid } from './utils.js';

export const IMPACT_LABELS = {
  income: '计入个人收入',
  expense: '计入个人支出',
  none: '不计个人收支',
};

export const DIRECTIONS = {
  income: '收入',
  expense: '支出',
  other: '往来 / 划转',
};

export function defaultState() {
  return {
    version: 1,
    preferences: { savingsGoal: null },
    attributes: [
      { id: 'attr_income', name: '个人收入', impact: 'income', note: '实际到账的工资、课时费、生活费、其他个人收入', builtin: true },
      { id: 'attr_expense', name: '个人支出', impact: 'expense', note: '实际支付的日常、医疗、学习等支出', builtin: true },
      { id: 'attr_reimb', name: '报销到账', impact: 'income', note: '实际到账的报销或退款，单独统计', builtin: true },
      { id: 'attr_custody', name: '代收代付', impact: 'none', note: '代收朋友款、退朋友款、代付；不是个人收入/支出', builtin: true },
      { id: 'attr_transfer', name: '储蓄划转', impact: 'none', note: '自己的账户之间移动；转出、转入各记一行', builtin: true },
      { id: 'attr_other', name: '其他往来', impact: 'none', note: '借款、还款、押金、垫付、收回垫款等', builtin: true },
    ],
    categories: [
      { id: 'cat_salary', name: '工资', direction: 'income', note: '固定工作收入' },
      { id: 'cat_side', name: '副业/课时', direction: 'income', note: '兼职、课时费、项目收入' },
      { id: 'cat_family', name: '家庭/生活费', direction: 'income', note: '家庭给的生活费或支持' },
      { id: 'cat_other_income', name: '其他收入', direction: 'income', note: '' },
      { id: 'cat_food', name: '餐饮', direction: 'expense', note: '一日三餐、饮品、零食' },
      { id: 'cat_transport', name: '交通', direction: 'expense', note: '公交、地铁、打车、车票' },
      { id: 'cat_daily', name: '日用品', direction: 'expense', note: '' },
      { id: 'cat_housing', name: '住房', direction: 'expense', note: '房租、水电、物业、通讯' },
      { id: 'cat_medical', name: '医疗', direction: 'expense', note: '就诊、药品、医保外支出' },
      { id: 'cat_study', name: '学习', direction: 'expense', note: '书籍、课程、考试' },
      { id: 'cat_fun', name: '休闲娱乐', direction: 'expense', note: '' },
      { id: 'cat_social', name: '社交/人情', direction: 'expense', note: '' },
      { id: 'cat_other_expense', name: '其他支出', direction: 'expense', note: '' },
      { id: 'cat_internal', name: '内部划转', direction: 'other', note: '自己的账户之间转账' },
      { id: 'cat_custody_in', name: '代收朋友款', direction: 'other', note: '收到朋友份额，配“代收代付”' },
      { id: 'cat_custody_out', name: '退朋友款', direction: 'other', note: '退给朋友，配“代收代付”' },
      { id: 'cat_reimb', name: '报销', direction: 'other', note: '报销到账或退回，配“报销到账”' },
      { id: 'cat_other', name: '其他往来', direction: 'other', note: '押金、借款、垫付等' },
    ],
    accounts: [
      { id: 'acc_wechat', name: '微信钱包', type: '电子钱包', liquidity: 'usable', openingBalance: null, savingsPlan: false, note: '' },
      { id: 'acc_alipay', name: '支付宝', type: '电子钱包', liquidity: 'usable', openingBalance: null, savingsPlan: false, note: '' },
      { id: 'acc_bank', name: '银行卡（活期）', type: '银行账户', liquidity: 'usable', openingBalance: null, savingsPlan: false, note: '' },
      { id: 'acc_cash', name: '现金', type: '现金', liquidity: 'usable', openingBalance: null, savingsPlan: false, note: '' },
      { id: 'acc_deposit', name: '定期存款', type: '定期存款', liquidity: 'locked', openingBalance: null, savingsPlan: false, note: '' },
    ],
    transactions: [],
    budgets: [],
    lessons: [],
    competitions: [],
    memos: [],
    reconciliations: {},
  };
}

function arr(value) {
  return Array.isArray(value) ? value : null;
}

/** Merge an arbitrary saved object into the current template shape. */
export function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const state = structuredClone(base);
  state.version = 1;
  if (raw.preferences && typeof raw.preferences === 'object') {
    state.preferences = { ...state.preferences, ...raw.preferences };
  }
  for (const key of ['attributes', 'categories', 'accounts', 'transactions', 'budgets', 'lessons', 'competitions', 'memos']) {
    const value = arr(raw[key]);
    if (value) state[key] = value;
  }
  if (raw.reconciliations && typeof raw.reconciliations === 'object' && !Array.isArray(raw.reconciliations)) {
    state.reconciliations = raw.reconciliations;
  }
  // Old/missing ids should never crash a render.
  for (const tx of state.transactions) {
    if (!tx.id) tx.id = uid('tx');
  }
  for (const account of state.accounts) {
    if (!account.id) account.id = uid('acc');
    if (!['usable', 'locked'].includes(account.liquidity)) account.liquidity = 'usable';
    if (account.openingBalance === undefined) account.openingBalance = null;
    account.savingsPlan = Boolean(account.savingsPlan);
  }
  for (const category of state.categories) {
    if (!category.id) category.id = uid('cat');
    if (!['income', 'expense', 'other'].includes(category.direction)) category.direction = category.direction === '支出' ? 'expense' : category.direction === '收入' ? 'income' : 'other';
  }
  for (const attr of state.attributes) {
    if (!attr.id) attr.id = uid('attr');
    if (!['income', 'expense', 'none'].includes(attr.impact)) {
      attr.impact = attr.impact && String(attr.impact).includes('收入') ? 'income' : attr.impact && String(attr.impact).includes('支出') ? 'expense' : 'none';
    }
  }
  state.budgets = state.budgets.map((b) => ({ ...b, amount: moneyOrNull(b.amount) }));
  state.lessons = state.lessons.map((l) => ({
    ...l,
    accrued: moneyOrNull(l.accrued),
    expected: moneyOrNull(l.expected),
    received: moneyOrNull(l.received),
  }));
  state.memos = state.memos.map((m) => ({
    ...m,
    estimated: moneyOrNull(m.estimated),
    approved: moneyOrNull(m.approved),
    paid: moneyOrNull(m.paid),
  }));
  state.competitions = state.competitions.map(normalizeCompetition);
  return state;
}

function moneyOrNull(v) {
  return v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
}

function normalizeCompetition(raw) {
  return {
    id: raw.id ?? uid('comp'),
    title: raw.title ?? '',
    totalFee: moneyOrNull(raw.totalFee),
    actualPaid: moneyOrNull(raw.actualPaid),
    refundReceived: moneyOrNull(raw.refundReceived),
    paidForFriends: moneyOrNull(raw.paidForFriends),
    occupied: moneyOrNull(raw.occupied),
    replenished: moneyOrNull(raw.replenished) ?? 0,
    actualCustody: moneyOrNull(raw.actualCustody),
    note: raw.note ?? '',
    participants: Array.isArray(raw.participants)
      ? raw.participants.map((p) => ({
          id: p.id ?? uid('part'),
          name: p.name ?? '',
          isSelf: Boolean(p.isSelf),
          finalShare: moneyOrNull(p.finalShare),
          received: moneyOrNull(p.received),
          refunded: moneyOrNull(p.refunded) ?? 0,
          note: p.note ?? '',
        }))
      : [],
  };
}

export function newCompetition() {
  return normalizeCompetition({ title: '新比赛 / 活动', participants: [{ name: '', isSelf: true }, { name: '', isSelf: false }] });
}

/* ------------------------------------------------------------------ */
/* lookups                                                             */
/* ------------------------------------------------------------------ */

function maps(state) {
  return {
    attrById: new Map(state.attributes.map((a) => [a.id, a])),
    catById: new Map(state.categories.map((c) => [c.id, c])),
    accById: new Map(state.accounts.map((a) => [a.id, a])),
  };
}

export function findAttribute(state, id) {
  return state.attributes.find((a) => a.id === id) ?? state.attributes[0];
}

export function findCategory(state, id) {
  return state.categories.find((c) => c.id === id);
}

export function findAccount(state, id) {
  return state.accounts.find((a) => a.id === id);
}

export function isVoid(tx) {
  return tx.status === 'void' || tx.status === '作废';
}

export function attributeOf(state, tx) {
  return state.attributes.find((a) => a.id === tx.attributeId);
}

export function categoryOf(state, tx) {
  return state.categories.find((c) => c.id === tx.categoryId);
}

export function accountOf(state, tx) {
  return state.accounts.find((a) => a.id === tx.accountId);
}

/* ------------------------------------------------------------------ */
/* transactions & personal money                                       */
/* ------------------------------------------------------------------ */

export function inMonth(tx, month) {
  return typeof tx.date === 'string' && tx.date.slice(0, 7) === month;
}

export function monthTransactions(state, month) {
  return state.transactions.filter((tx) => !isVoid(tx) && inMonth(tx, month));
}

export function transactionPersonalImpact(state, tx) {
  if (isVoid(tx)) return 0;
  const attr = attributeOf(state, tx);
  if (!attr) return 0;
  if (attr.impact === 'income' && tx.flow === 'in') return Number(tx.amount) || 0;
  if (attr.impact === 'expense' && tx.flow === 'out') return -(Number(tx.amount) || 0);
  return 0;
}

export function monthSummary(state, month) {
  const tx = monthTransactions(state, month);
  let income = 0;
  let reimbursement = 0;
  let expense = 0;
  const byAttr = new Map();
  for (const t of tx) {
    const attr = attributeOf(state, t);
    const amount = Number(t.amount) || 0;
    if (!byAttr.has(t.attributeId)) byAttr.set(t.attributeId, { inflow: 0, outflow: 0 });
    if (t.flow === 'in') byAttr.get(t.attributeId).inflow += amount;
    else byAttr.get(t.attributeId).outflow += amount;
    if (!attr) continue;
    if (attr.impact === 'income' && t.flow === 'in') {
      income += amount;
      if (attr.id === 'attr_reimb') reimbursement += amount;
    } else if (attr.impact === 'expense' && t.flow === 'out') {
      expense += amount;
    }
  }
  const personalIncome = income - reimbursement;
  return {
    hasEntries: tx.length > 0,
    count: tx.length,
    personalIncome,
    reimbursement,
    totalIncome: income,
    expense,
    net: income - expense,
    byAttr,
  };
}

export function attributeBreakdown(state, month) {
  const s = monthSummary(state, month);
  return state.attributes.map((attr) => {
    const row = s.byAttr.get(attr.id) ?? { inflow: 0, outflow: 0 };
    return {
      ...attr,
      inflow: row.inflow,
      outflow: row.outflow,
      net: row.inflow - row.outflow,
      personal: attr.impact === 'income' ? row.inflow : attr.impact === 'expense' ? -row.outflow : 0,
    };
  });
}

/* ------------------------------------------------------------------ */
/* accounts                                                            */
/* ------------------------------------------------------------------ */

export function accountBalances(state) {
  const inflow = new Map();
  const outflow = new Map();
  for (const tx of state.transactions) {
    if (isVoid(tx)) continue;
    const amount = Number(tx.amount) || 0;
    if (tx.flow === 'in') inflow.set(tx.accountId, (inflow.get(tx.accountId) ?? 0) + amount);
    else outflow.set(tx.accountId, (outflow.get(tx.accountId) ?? 0) + amount);
  }
  const rows = state.accounts.map((acc) => {
    const inn = inflow.get(acc.id) ?? 0;
    const out = outflow.get(acc.id) ?? 0;
    const known = Number.isFinite(acc.openingBalance);
    return {
      ...acc,
      inflow: inn,
      outflow: out,
      balance: known ? acc.openingBalance + inn - out : null,
      openingKnown: known,
    };
  });
  const complete = rows.every((r) => r.openingKnown);
  const unknownAccounts = rows.filter((r) => !r.openingKnown);
  const sumKnown = (predicate) => rows.reduce((n, r) => n + (predicate(r) ? (r.balance ?? 0) : 0), 0);
  const totalBalance = complete ? sumKnown(() => true) : null;
  const usableBalance = complete ? sumKnown((r) => r.liquidity === 'usable') : null;
  const lockedBalance = complete ? sumKnown((r) => r.liquidity === 'locked') : null;
  const savingAccounts = rows.filter((r) => r.savingsPlan);
  const savingsComplete = savingAccounts.every((r) => r.openingKnown);
  const savingsBalance = savingsComplete ? savingAccounts.reduce((n, r) => n + (r.balance ?? 0), 0) : null;
  return { rows, complete, unknownAccounts, totalBalance, usableBalance, lockedBalance, savingsBalance, savingsComplete };
}

/* ------------------------------------------------------------------ */
/* budgets                                                             */
/* ------------------------------------------------------------------ */

export function budgetsForMonth(state, month) {
  return state.budgets.filter((b) => b.month === month);
}

export function expenseByCategory(state, month) {
  const map = new Map();
  for (const tx of monthTransactions(state, month)) {
    const attr = attributeOf(state, tx);
    if (!attr || attr.impact !== 'expense' || tx.flow !== 'out') continue;
    map.set(tx.categoryId, (map.get(tx.categoryId) ?? 0) + (Number(tx.amount) || 0));
  }
  return map;
}

export function budgetSummary(state, month) {
  const items = budgetsForMonth(state, month).map((b) => {
    const category = state.categories.find((c) => c.id === b.categoryId);
    return { ...b, categoryName: category?.name ?? b.name ?? '未命名科目', direction: category?.direction ?? 'expense' };
  });
  const ms = monthSummary(state, month);
  const byCat = expenseByCategory(state, month);
  items.sort((a, b) => a.categoryName.localeCompare(b.categoryName, 'zh-CN'));
  const totalBudget = items.reduce((n, b) => n + (b.amount ?? 0), 0);
  const budgetedIds = new Set(items.map((b) => b.categoryId));
  let budgetedActual = 0;
  const rows = items.map((b) => {
    const actual = byCat.get(b.categoryId) ?? 0;
    budgetedActual += actual;
    return { ...b, actual, remaining: b.amount === null ? null : b.amount - actual, rate: b.amount ? actual / b.amount : null };
  });
  return {
    hasBudget: items.length > 0,
    rows,
    totalBudget,
    actual: ms.expense,
    remaining: items.length ? totalBudget - ms.expense : null,
    rate: totalBudget > 0 ? ms.expense / totalBudget : null,
    unbudgetedActual: Math.max(0, ms.expense - budgetedActual),
    byCat,
    budgetedIds,
  };
}

/* ------------------------------------------------------------------ */
/* lessons                                                             */
/* ------------------------------------------------------------------ */

export function lessonsSummary(state) {
  let accrued = 0;
  let expected = 0;
  let received = 0;
  let outstanding = 0;
  let pendingOutstanding = 0;
  let pendingReceivedRows = 0;
  const rows = state.lessons
    .slice()
    .sort((a, b) => String(b.month ?? '').localeCompare(String(a.month ?? '')))
    .map((l) => {
      accrued += l.accrued ?? 0;
      expected += l.expected ?? 0;
      received += l.received ?? 0;
      let due = null;
      if (l.accrued !== null && l.accrued !== undefined) {
        if (l.received !== null && l.received !== undefined) {
          due = l.accrued - l.received;
          outstanding += due;
        } else {
          pendingOutstanding += 1;
          due = null;
        }
      }
      if (l.accrued !== null && l.accrued !== undefined && (l.received === null || l.received === undefined)) pendingReceivedRows += 1;
      return { ...l, due };
    });
  return {
    rows,
    accrued,
    expected,
    received,
    outstanding: pendingOutstanding === 0 ? outstanding : null,
    outstandingPartial: outstanding,
    pendingOutstanding,
    pendingReceivedRows,
    expectedTotal: accrued + expected,
  };
}

/* ------------------------------------------------------------------ */
/* competition & custody                                               */
/* ------------------------------------------------------------------ */

export function computeCompetition(ev) {
  const netCost = ev.actualPaid !== null && ev.actualPaid !== undefined && ev.refundReceived !== null && ev.refundReceived !== undefined
    ? ev.actualPaid - ev.refundReceived
    : null;
  const sharesKnown = ev.participants.length > 0 && ev.participants.every((p) => p.finalShare !== null && p.finalShare !== undefined);
  const sharesTotal = sharesKnown ? ev.participants.reduce((n, p) => n + p.finalShare, 0) : null;
  const allocationDiff = netCost !== null && sharesTotal !== null ? netCost - sharesTotal : null;
  const friends = ev.participants.filter((p) => !p.isSelf);
  const participants = ev.participants.map((p) => {
    let settlement = null;
    if (!p.isSelf && p.received !== null && p.received !== undefined && p.finalShare !== null && p.finalShare !== undefined) {
      settlement = p.received - (p.refunded ?? 0) - p.finalShare;
    }
    return { ...p, settlement };
  });
  const friendsWithSettlement = participants.filter((p) => !p.isSelf);
  const receivedKnown = friendsWithSettlement.every((p) => p.received !== null && p.received !== undefined);
  const custodyReceived = receivedKnown ? friendsWithSettlement.reduce((n, p) => n + p.received, 0) : null;
  const custodyRefunded = friendsWithSettlement.reduce((n, p) => n + (p.refunded ?? 0), 0);
  const paidForFriends = ev.paidForFriends;
  const requiredCustody = custodyReceived !== null && paidForFriends !== null && paidForFriends !== undefined
    ? custodyReceived - custodyRefunded - paidForFriends
    : friendsWithSettlement.length === 0
      ? 0
      : null;
  const occupied = ev.occupied ?? null;
  const replenished = ev.replenished ?? 0;
  const shortage = occupied !== null ? Math.max(0, occupied - replenished) : null;
  const actualCustody = ev.actualCustody ?? null;
  const custodyDiff = requiredCustody !== null && actualCustody !== null ? actualCustody - requiredCustody : null;
  const allSettlementsKnown = friendsWithSettlement.every((p) => p.settlement !== null);
  const refundDue = allSettlementsKnown ? friendsWithSettlement.reduce((n, p) => n + Math.max(0, p.settlement), 0) : null;
  return {
    ...ev,
    participants,
    netCost,
    sharesTotal,
    allocationDiff,
    custodyReceived,
    custodyRefunded,
    requiredCustody,
    shortage,
    custodyDiff,
    refundDue,
    friendsCount: friendsWithSettlement.length,
  };
}

export function custodySummary(state) {
  const events = state.competitions.map(computeCompetition);
  const required = events.every((e) => e.requiredCustody !== null) ? events.reduce((n, e) => n + (e.requiredCustody ?? 0), 0) : null;
  const shortage = events.every((e) => e.shortage !== null) ? events.reduce((n, e) => n + (e.shortage ?? 0), 0) : null;
  const refundDue = events.every((e) => e.refundDue !== null) ? events.reduce((n, e) => n + (e.refundDue ?? 0), 0) : null;
  return { events, required, shortage, refundDue };
}

/* ------------------------------------------------------------------ */
/* pending memos                                                       */
/* ------------------------------------------------------------------ */

export function memoSummary(state) {
  let confirmedPending = 0;
  let unknownCount = 0;
  const rows = state.memos.map((m) => {
    let pending = null;
    if (m.approved !== null && m.approved !== undefined) {
      pending = m.approved - (m.paid ?? 0);
      confirmedPending += pending;
    } else {
      unknownCount += 1;
    }
    return { ...m, pending };
  });
  return { rows, confirmedPending, unknownCount };
}

/* ------------------------------------------------------------------ */
/* reconciliation                                                      */
/* ------------------------------------------------------------------ */

export const CHECKLIST = [
  { id: 'c1', text: '已导出并保存本月微信、支付宝、银行卡、现金等流水与凭证' },
  { id: 'c2', text: '所有实际收付已录入「流水账」，录错的已改正或标为作废' },
  { id: 'c3', text: '「账户与储蓄」每个已用账户期初和余额已盘点，账面余额与实际相符' },
  { id: 'c4', text: '「课时收入」已区分已完成应计、后续预计、已到账、未收；预计未算现金' },
  { id: 'c5', text: '「比赛代管」已核对实收、实际支付、退款、最终分摊与朋友清算' },
  { id: 'c6', text: '已确认代管资金未被个人占用；若占用，已填“尚需补回”并优先补回' },
  { id: 'c7', text: '「备查」的待批报销、预计收入、待付款未计入实际收支或可用资金' },
  { id: 'c8', text: '近期到期个人付款义务已填，且没有和已支付或已入流水重复扣减' },
  { id: 'c9', text: '个人资金滚动表与盘点口径一致（差异为 0 或已查明原因）' },
  { id: 'c10', text: '下月必要餐食、医疗和流动性已评估；没有靠压缩必要需求来凑储蓄' },
];

export function reconcileFor(state, month) {
  const r = state.reconciliations?.[month] ?? {};
  return { openingFunds: r.openingFunds ?? null, obligations: r.obligations ?? null, checklist: r.checklist ?? {}, note: r.note ?? '' };
}

export function reconciliationSummary(state, month) {
  const rec = reconcileFor(state, month);
  const ms = monthSummary(state, month);
  const acct = accountBalances(state);
  const custody = custodySummary(state);
  const lessons = lessonsSummary(state);
  const hasAny = ms.hasEntries || rec.openingFunds !== null;
  const formulaEnding = rec.openingFunds !== null ? rec.openingFunds + ms.totalIncome - ms.expense : null;
  const personalCheck = acct.complete && custody.required !== null ? acct.totalBalance - custody.required : null;
  const diff = personalCheck !== null && formulaEnding !== null ? personalCheck - formulaEnding : null;
  const availableCheck = acct.complete && custody.required !== null && rec.obligations !== null
    ? acct.usableBalance - custody.required - rec.obligations
    : null;
  return {
    rec,
    ms,
    acct,
    custody,
    lessons,
    hasAny,
    formulaEnding,
    personalCheck,
    diff,
    availableCheck,
    obligations: rec.obligations,
  };
}

export function overallAvailable(state, month) {
  const acct = accountBalances(state);
  const custody = custodySummary(state);
  const rec = reconcileFor(state, month);
  if (!acct.complete || custody.required === null || rec.obligations === null) return null;
  return acct.usableBalance - custody.required - rec.obligations;
}

/** Aggregated numeric-only summary used both by local text summary and API prompt. */
export function buildMonthlySummary(state, month, { includeNames = true } = {}) {
  const ms = monthSummary(state, month);
  const budget = budgetSummary(state, month);
  const acct = accountBalances(state);
  const custody = custodySummary(state);
  const lessons = lessonsSummary(state);
  const memos = memoSummary(state);
  const byCategory = [...budget.byCat.entries()]
    .map(([catId, amount]) => ({
      categoryId: catId,
      name: state.categories.find((c) => c.id === catId)?.name ?? '未分类',
      amount,
    }))
    .filter((row) => row.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const incomeByCategory = new Map();
  for (const tx of monthTransactions(state, month)) {
    const attr = attributeOf(state, tx);
    if (attr?.impact === 'income' && tx.flow === 'in') {
      incomeByCategory.set(tx.categoryId, (incomeByCategory.get(tx.categoryId) ?? 0) + tx.amount);
    }
  }
  const incomeRows = [...incomeByCategory.entries()].map(([catId, amount]) => ({
    name: state.categories.find((c) => c.id === catId)?.name ?? '未分类',
    amount,
  }));
  const budgetRows = budget.rows.map((r) => ({ category: r.categoryName, budget: r.amount, actual: r.actual, remaining: r.remaining }));
  const yuan = (cents) => (cents === null || cents === undefined ? null : Math.round(cents) / 100);
  const dataQuality = [];
  if (!ms.hasEntries) dataQuality.push('本月流水账尚无任何有效流水记录');
  if (!budget.hasBudget) dataQuality.push('本月尚未设置预算');
  if (!acct.complete) dataQuality.push(`有 ${acct.unknownAccounts.length} 个账户期初余额尚未盘点`);
  if (custody.required === null) dataQuality.push('比赛代管资金应有结存待核实');
  if (custody.shortage === null) dataQuality.push('代管资金占用/补回情况待核实');
  if (lessons.pendingOutstanding > 0) dataQuality.push(`课时收入有 ${lessons.pendingOutstanding} 行未填到账金额，未收无法完整计算`);
  if (memos.unknownCount > 0) dataQuality.push(`备查中有 ${memos.unknownCount} 项尚未确认`);

  const out = {
    month: includeNames ? month : undefined,
    currency: 'CNY',
    actual: {
      personalIncome: yuan(ms.personalIncome),
      reimbursementReceived: yuan(ms.reimbursement),
      personalExpense: yuan(ms.expense),
      netPersonalChange: yuan(ms.net),
      validTransactionCount: ms.count,
    },
    budget: budget.hasBudget
      ? {
          totalBudget: yuan(budget.totalBudget),
          actualExpense: yuan(budget.actual),
          remaining: yuan(budget.remaining),
          executionRatePercent: budget.rate === null ? null : Math.round(budget.rate * 1000) / 10,
          lines: includeNames ? budgetRows.map((r) => ({ category: r.category, budget: yuan(r.budget), actual: yuan(r.actual), remaining: yuan(r.remaining) })) : undefined,
          unbudgetedActual: yuan(budget.unbudgetedActual),
        }
      : null,
    expenseByCategory: includeNames ? byCategory.map((r) => ({ category: r.name, amount: yuan(r.amount) })) : byCategory.map((r, i) => ({ category: `分类${i + 1}`, amount: yuan(r.amount) })),
    incomeByCategory: includeNames ? incomeRows.map((r) => ({ category: r.name, amount: yuan(r.amount) })) : incomeRows.map((r, i) => ({ category: `收入分类${i + 1}`, amount: yuan(r.amount) })),
    accounts: {
      allOpeningBalancesKnown: acct.complete,
      unknownAccountCount: acct.unknownAccounts.length,
      totalBalance: yuan(acct.totalBalance),
      usableBalance: yuan(acct.usableBalance),
      lockedBalance: yuan(acct.lockedBalance),
      savingsPlanBalance: yuan(acct.savingsBalance),
      savingsGoal: yuan(state.preferences.savingsGoal),
      savingsProgressPercent: state.preferences.savingsGoal && acct.savingsBalance !== null ? Math.round((acct.savingsBalance / state.preferences.savingsGoal) * 1000) / 10 : null,
    },
    custody: {
      requiredCustodyBalance: yuan(custody.required),
      shortageToRestore: yuan(custody.shortage),
      netRefundDueToFriends: yuan(custody.refundDue),
    },
    lessons: {
      accruedCompleted: yuan(lessons.accrued),
      expectedLater: yuan(lessons.expected),
      received: yuan(lessons.received),
      outstanding: lessons.outstanding === null ? null : yuan(lessons.outstanding),
      rowsPendingReceipt: lessons.pendingOutstanding,
    },
    pendingMemos: { confirmedPendingTotal: yuan(memos.confirmedPending), unknownCount: memos.unknownCount },
    dataQualityNotes: dataQuality,
  };
  if (!includeNames) {
    delete out.month;
    delete out.budget?.lines;
  }
  return out;
}

/** Deterministic local summary — no network call. */
export function buildLocalSummaryText(state, month) {
  const s = buildMonthlySummary(state, month, { includeNames: true });
  const ms = monthSummary(state, month);
  const yuanText = (v) => fmtMoney(v === null ? null : Math.round(v * 100));
  const lines = [];
  lines.push(`## ${month} 本地统计摘要`);
  if (!ms.hasEntries) lines.push('- 本月尚无有效流水记录，下面的数字只代表当前已录入情况。');
  lines.push(`- 实际个人收入（不含报销到账）：${yuanText(s.actual.personalIncome)}`);
  lines.push(`- 报销到账：${yuanText(s.actual.reimbursementReceived)}`);
  lines.push(`- 实际个人支出：${yuanText(s.actual.personalExpense)}`);
  lines.push(`- 个人资金净变动：${yuanText(s.actual.netPersonalChange)}`);
  if (s.budget) {
    lines.push(`- 预算合计：${yuanText(s.budget.totalBudget)}；预算余量：${yuanText(s.budget.remaining)}；执行率：${s.budget.executionRatePercent ?? '—'}%`);
    const over = s.budget.lines.filter((l) => l.budget !== null && l.actual > l.budget);
    if (over.length) lines.push(`- 超预算分类：${over.map((l) => `${l.category}（超出 ${yuanText(l.actual - l.budget)}）`).join('、')}`);
  } else lines.push('- 本月尚未设置预算。');
  if (s.expenseByCategory.length) lines.push(`- 支出分类：${s.expenseByCategory.map((r) => `${r.category} ${yuanText(r.amount)}`).join('；')}`);
  lines.push(`- 账户总余额：${s.accounts.allOpeningBalancesKnown ? yuanText(s.accounts.totalBalance) : '待盘点'}；可用账户余额：${s.accounts.allOpeningBalancesKnown ? yuanText(s.accounts.usableBalance) : '待盘点'}`);
  if (s.accounts.savingsGoal) lines.push(`- 储蓄计划：${yuanText(s.accounts.savingsPlanBalance)} / ${yuanText(s.accounts.savingsGoal)}（${s.accounts.savingsProgressPercent ?? '—'}%）`);
  lines.push(`- 应有代管资金结存：${s.custody.requiredCustodyBalance === null ? '待核实' : yuanText(s.custody.requiredCustodyBalance)}；代管缺口：${s.custody.shortageToRestore === null ? '待核实' : yuanText(s.custody.shortageToRestore)}`);
  lines.push(`- 课时收入：已完成应计 ${yuanText(s.lessons.accruedCompleted)}；已到账 ${yuanText(s.lessons.received)}；未收 ${s.lessons.outstanding === null ? '部分待填' : yuanText(s.lessons.outstanding)}`);
  lines.push(`- 备查中已确认尚未到账/支付：${yuanText(s.pendingMemos.confirmedPendingTotal)}`);
  if (s.dataQualityNotes.length) lines.push(`- 数据缺口：${s.dataQualityNotes.join('；')}`);
  lines.push('', '> 以上为本地统计，没有向任何外部服务发送数据。');
  return lines.join('\n');
}

/** Aggregate descriptions for the optional external AI prompt. */
export function buildAiPayload(state, month, { includeNames = true } = {}) {
  return buildMonthlySummary(state, month, { includeNames });
}

export function trendData(state, month, count = 6) {
  return lastMonths(month, count).map((m) => {
    const s = monthSummary(state, m);
    return { month: m, income: s.totalIncome, expense: s.expense, hasEntries: s.hasEntries };
  });
}

export function snapshotForExport(state) {
  const copy = structuredClone(state);
  copy.exportedAt = new Date().toISOString();
  return copy;
}

export function nextMonthBudgets(state, fromMonth, toMonth) {
  return budgetsForMonth(state, fromMonth).map((b) => ({ ...b, id: uid('bud'), month: toMonth }));
}
