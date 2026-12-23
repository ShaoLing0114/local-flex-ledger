import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultState,
  normalizeState,
  monthSummary,
  budgetSummary,
  accountBalances,
  custodySummary,
  lessonsSummary,
  reconciliationSummary,
  buildMonthlySummary,
  buildLocalSummaryText,
  buildAiPayload,
} from '../public/js/store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const demo = normalizeState(JSON.parse(fs.readFileSync(path.join(root, 'examples', 'demo-state.json'), 'utf8')));

test('public blank template is empty and generic', () => {
  const serialized = JSON.stringify(defaultState());
  assert.equal(defaultState().transactions.length, 0);
  assert.equal(defaultState().budgets.length, 0);
  assert.equal(defaultState().lessons.length, 0);
  assert.equal(defaultState().competitions.length, 0);
  assert.equal(defaultState().memos.length, 0);
  assert.equal(defaultState().preferences.savingsGoal, null);
  assert.equal(serialized.includes('合成演示'), false);
  assert.equal(serialized.includes('示例'), false);
});

test('synthetic demo calculations stay internally consistent', () => {
  const ms = monthSummary(demo, '2026-12');
  assert.equal(ms.hasEntries, true);
  assert.equal(ms.count, 21); // the one void row is excluded
  assert.equal(ms.personalIncome, 600325);
  assert.equal(ms.reimbursement, 5000);
  assert.equal(ms.totalIncome, ms.personalIncome + ms.reimbursement);
  assert.equal(ms.expense, 221350);
  assert.equal(ms.net, 383975);

  const budget = budgetSummary(demo, '2026-12');
  assert.equal(budget.hasBudget, true);
  assert.equal(budget.totalBudget, 440000);
  assert.equal(budget.actual, 221350);
  assert.equal(budget.remaining, 218650);
  assert.equal(budget.unbudgetedActual, 0);
  const study = budget.rows.find((r) => r.categoryId === 'cat_study');
  assert.equal(study.remaining, -2900);

  const acct = accountBalances(demo);
  assert.equal(acct.complete, true);
  assert.equal(acct.totalBalance, 2304975);
  assert.equal(acct.usableBalance, 2004975);
  assert.equal(acct.lockedBalance, 300000);
  assert.equal(acct.savingsBalance, 300000);
  assert.equal(acct.totalBalance, acct.usableBalance + acct.lockedBalance);

  const custody = custodySummary(demo);
  assert.equal(custody.required, 80000);
  assert.equal(custody.shortage, 10000);
  assert.equal(custody.refundDue, 0);
  assert.equal(custody.events[0].netCost, 125000);
  assert.equal(custody.events[0].allocationDiff, 0);
  assert.equal(custody.events[0].custodyDiff, -10000);

  const lessons = lessonsSummary(demo);
  assert.equal(lessons.accrued, 236000);
  assert.equal(lessons.expected, 24000);
  assert.equal(lessons.received, 212000);
  assert.equal(lessons.outstanding, 24000);
  assert.equal(lessons.expectedTotal, 260000);

  const recon = reconciliationSummary(demo, '2026-12');
  assert.equal(recon.formulaEnding, 2224975);
  assert.equal(recon.personalCheck, 2224975);
  assert.equal(recon.diff, 0);
  assert.equal(recon.availableCheck, 1912975);
});

test('AI payload is aggregate-only and supports anonymised category names', () => {
  const named = buildMonthlySummary(demo, '2026-12', { includeNames: true });
  const text = JSON.stringify(named);
  assert.equal(text.includes('示例房租'), false);
  assert.equal(text.includes('示例公司'), false);
  assert.equal(text.includes('朋友甲'), false);
  assert.equal(text.includes('合成示例数据，不代表任何真实个人账本'), false);
  assert.equal(text.includes('住房'), true);

  const anonymous = buildAiPayload(demo, '2026-12', { includeNames: false });
  const anonText = JSON.stringify(anonymous);
  assert.equal('month' in anonymous, false);
  for (const name of ['住房', '医疗', '餐饮', '示例房租', '示例公司', '朋友甲', '合成示例']) {
    assert.equal(anonText.includes(name), false, `anonymous payload should not contain ${name}`);
  }
  assert.equal(typeof anonymous.actual.personalIncome, 'number');
  assert.ok(Array.isArray(anonymous.expenseByCategory));
  assert.ok(anonymous.expenseByCategory.every((r) => /^分类\d+$/.test(r.category)));

  const local = buildLocalSummaryText(demo, '2026-12');
  assert.match(local, /没有向任何外部服务发送数据/);
  assert.match(local, /住房 ¥1,500\.00/);
});
