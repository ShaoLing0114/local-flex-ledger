#!/usr/bin/env node
/**
 * Create a fully synthetic demo state. Every name, amount and transaction here
 * is made up for UI previews and import tests. It is NOT anyone's real ledger.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultState, normalizeState, monthSummary } from '../public/js/store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const state = defaultState();
const yuan = (n) => Math.round(n * 100);
const now = '2026-12-01T00:00:00.000Z';

const accountOpening = {
  acc_wechat: yuan(1200),
  acc_alipay: yuan(500),
  acc_bank: yuan(4200),
  acc_cash: yuan(200),
  acc_deposit: yuan(2000),
};
for (const acc of state.accounts) {
  acc.openingBalance = accountOpening[acc.id];
  acc.note = acc.id === 'acc_deposit' ? '合成示例：已标记为储蓄计划' : '合成演示账户';
}
state.accounts.find((a) => a.id === 'acc_deposit').savingsPlan = true;
state.preferences.savingsGoal = yuan(6000);

let seq = 0;
function tx(date, desc, attributeId, flow, amount, categoryId, accountId, extra = {}) {
  seq += 1;
  state.transactions.push({
    id: `demo_tx_${String(seq).padStart(3, '0')}`,
    date,
    desc,
    attributeId,
    flow,
    amount: yuan(amount),
    categoryId,
    accountId,
    party: extra.party ?? '',
    voucher: extra.voucher ?? '',
    status: extra.status ?? '已确认',
    note: extra.note ?? '合成示例数据，不代表任何真实个人账本',
    createdAt: now,
    updatedAt: now,
  });
}

// A few synthetic months so the six-month trend is visible.
const history = [
  ['2026-07', 4200, 2150],
  ['2026-08', 4250, 2260],
  ['2026-09', 4300, 2190],
  ['2026-10', 4400, 2330],
  ['2026-11', 4500, 2410],
];
for (const [month, income, spend] of history) {
  tx(`${month}-05`, '示例工资（合成）', 'attr_income', 'in', income, 'cat_salary', 'acc_bank');
  tx(`${month}-18`, '示例生活支出（合成）', 'attr_expense', 'out', spend, 'cat_food', 'acc_bank');
}

// Current month: a deliberately generic mini story.
tx('2026-12-01', '示例工资（合成）', 'attr_income', 'in', 4800, 'cat_salary', 'acc_bank', { party: '示例公司' });
tx('2026-12-02', '示例午餐（合成）', 'attr_expense', 'out', 12.5, 'cat_food', 'acc_wechat');
tx('2026-12-03', '示例地铁（合成）', 'attr_expense', 'out', 4, 'cat_transport', 'acc_alipay');
tx('2026-12-05', '示例聚餐食材（合成）', 'attr_expense', 'out', 68, 'cat_food', 'acc_wechat');
tx('2026-12-06', '示例日用品（合成）', 'attr_expense', 'out', 86, 'cat_daily', 'acc_wechat');
tx('2026-12-08', '示例兼课收入（合成）', 'attr_income', 'in', 1200, 'cat_side', 'acc_wechat');
tx('2026-12-09', '示例药品（合成）', 'attr_expense', 'out', 156, 'cat_medical', 'acc_alipay', { party: '示例药店' });
tx('2026-12-10', '示例课程报名（合成）', 'attr_expense', 'out', 79, 'cat_study', 'acc_alipay', { party: '示例机构' });
tx('2026-12-11', '收到朋友甲活动份额（合成）', 'attr_custody', 'in', 430, 'cat_custody_in', 'acc_wechat', { party: '朋友甲' });
tx('2026-12-11', '收到朋友乙活动份额（合成）', 'attr_custody', 'in', 370, 'cat_custody_in', 'acc_wechat', { party: '朋友乙' });
tx('2026-12-12', '转入定期示例（合成）', 'attr_transfer', 'out', 1000, 'cat_internal', 'acc_bank');
tx('2026-12-13', '定期转入示例（合成）', 'attr_transfer', 'in', 1000, 'cat_internal', 'acc_deposit');
tx('2026-12-14', '示例电影票（合成）', 'attr_expense', 'out', 45, 'cat_fun', 'acc_wechat');
tx('2026-12-15', '示例门诊报销到账（合成）', 'attr_reimb', 'in', 50, 'cat_reimb', 'acc_alipay');
tx('2026-12-16', '示例房租（合成）', 'attr_expense', 'out', 1500, 'cat_housing', 'acc_bank', { party: '示例房东' });
tx('2026-12-17', '示例朋友礼物（合成）', 'attr_expense', 'out', 60, 'cat_social', 'acc_wechat');
tx('2026-12-18', '示例早餐（合成）', 'attr_expense', 'out', 30, 'cat_food', 'acc_cash');
tx('2026-12-19', '示例快递与杂费（合成）', 'attr_expense', 'out', 25, 'cat_other_expense', 'acc_alipay');
tx('2026-12-20', '示例活期利息（合成）', 'attr_income', 'in', 3.25, 'cat_other_income', 'acc_bank');
tx('2026-12-21', '重复录入的示例（已作废）', 'attr_expense', 'out', 999, 'cat_food', 'acc_wechat', { status: 'void', note: '故意放入的作废示例行，不应计入汇总' });
tx('2026-12-22', '示例复诊（合成）', 'attr_expense', 'out', 88, 'cat_medical', 'acc_alipay');
tx('2026-12-23', '示例公交卡（合成）', 'attr_expense', 'out', 60, 'cat_transport', 'acc_wechat');

const budgetPlan = [
  ['cat_food', 1200, '示例：餐饮预算'],
  ['cat_transport', 200, '示例：交通预算'],
  ['cat_daily', 150, '示例：日用品预算'],
  ['cat_housing', 1800, '示例：住房预算'],
  ['cat_medical', 500, '示例：医疗预算'],
  ['cat_study', 50, '示例：学习预算（故意设低以展示超支提醒）'],
  ['cat_fun', 200, '示例：娱乐预算'],
  ['cat_social', 200, '示例：社交预算'],
  ['cat_other_expense', 100, '示例：其他支出预算'],
];
state.budgets = budgetPlan.map(([categoryId, amount, note], i) => ({
  id: `demo_budget_${i + 1}`,
  month: '2026-12',
  categoryId,
  amount: yuan(amount),
  note,
}));

state.lessons = [
  { id: 'demo_lesson_1', month: '2026-11', source: '示例机构 A', basis: '合成示例：已完成 6 小时 × 100 元', accrued: yuan(600), expected: null, received: yuan(600), status: '已核对', note: '合成示例，不代表任何真实机构或个人。' },
  { id: 'demo_lesson_2', month: '2026-12', source: '示例机构 A', basis: '合成示例：8 小时 × 120 元', accrued: yuan(960), expected: yuan(240), received: yuan(720), status: '已确认', note: '合成示例：预计 2 小时尚未上课。' },
  { id: 'demo_lesson_3', month: '2026-12', source: '示例家教 B', basis: '合成示例：10 小时 × 80 元', accrued: yuan(800), expected: null, received: yuan(800), status: '已确认', note: '合成示例：已到账。' },
];

state.competitions = [
  {
    id: 'demo_comp_1',
    title: '示例三人活动报名（合成）',
    totalFee: yuan(1250),
    actualPaid: yuan(1250),
    refundReceived: 0,
    paidForFriends: 0,
    occupied: yuan(150),
    replenished: yuan(50),
    actualCustody: yuan(700),
    note: '合成示例：用于演示分摊与代管缺口，不对应任何真实活动或真实朋友。',
    participants: [
      { id: 'demo_part_1', name: '本人（示例）', isSelf: true, finalShare: yuan(450), received: null, refunded: 0, note: '合成示例' },
      { id: 'demo_part_2', name: '朋友甲（示例）', isSelf: false, finalShare: yuan(430), received: yuan(430), refunded: 0, note: '合成示例：已收 430' },
      { id: 'demo_part_3', name: '朋友乙（示例）', isSelf: false, finalShare: yuan(370), received: yuan(370), refunded: 0, note: '合成示例：已收 370' },
    ],
  },
];

state.memos = [
  { id: 'demo_memo_1', item: '示例门诊报销申请（合成）', type: '待批报销', source: '示例单位', estimated: yuan(200), approved: null, paid: null, status: '待批', note: '合成示例：尚未批准，不是现金。' },
  { id: 'demo_memo_2', item: '示例下月生活费（合成）', type: '预计收入', source: '家庭示例', estimated: yuan(1500), approved: null, paid: null, status: '待确认', note: '合成示例：预计收入不计可用资金。' },
  { id: 'demo_memo_3', item: '示例考试报名费（合成）', type: '待付款义务', source: '示例机构', estimated: yuan(120), approved: yuan(120), paid: 0, status: '已批准待付', note: '合成示例：已批准但未支付。' },
];

// Make the synthetic opening balance for December line up with the synthetic history.
let openingTotal = 0;
for (const value of Object.values(accountOpening)) openingTotal += value;
let historyNet = 0;
for (const [month] of history) historyNet += monthSummary(state, month).net;
state.reconciliations = {
  '2026-12': {
    openingFunds: openingTotal + historyNet,
    obligations: yuan(120),
    checklist: { c1: '已做', c2: '已做', c3: '已做', c4: '已做', c5: '已做', c6: '已做', c7: '已做', c8: '已做', c9: '已做', c10: '未做' },
    note: '这是合成演示备注：请按自己的真实数据重新对账。',
  },
};

const normalized = normalizeState(state);
const out = path.join(root, 'examples', 'demo-state.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
console.log(`Wrote ${out} (${fs.statSync(out).size} bytes)`);
