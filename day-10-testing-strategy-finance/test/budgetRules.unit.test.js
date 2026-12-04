import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFinanceStore,
  evaluateBudgetAlert,
  toCents,
} from '../src/budgetService.js';
import { categorizeExpense } from '../src/categorizer.js';

describe('Business-Rule Edge Cases (Unit Tests)', () => {
  let store;

  beforeEach(() => {
    store = createFinanceStore();
  });

  /**
   * Edge Case 1: Floating-point precision & exact 80% / 100% alert thresholds
   *
   * Setup:
   * - Configure a $100.00 (10000 cents) monthly budget for Groceries in 2026-12.
   * - Add fractional dollar amounts ($0.10 + $0.20 + $79.70 = $80.00) using toCents(),
   *   then add $19.99 ($99.99 total), then add $0.01 ($100.00 total).
   *
   * Assertions:
   * - At $80.00 (exact 80%), utilizationPercent === 80 and status === 'WARNING'.
   * - At $99.99 (99.99%), status remains 'WARNING' and remainingCents === 1.
   * - At $100.00 (exact 100%), status === 'EXCEEDED' and remainingCents === 0.
   *
   * Bugs Prevented:
   * - IEEE-754 floating-point drift (e.g. 0.1 + 0.2 = 0.30000000000000004 or
   *   79.99999999999999% failing >= 80% checks).
   * - Off-by-one comparison (> instead of >=) failing to fire EXCEEDED when
   *   spending hits 100.00% of the budget.
   */
  it('Edge Case 1: enforces exact 80% WARNING and 100% EXCEEDED thresholds without float drift', () => {
    store.setBudget({ month: '2026-12', category: 'Groceries', limitCents: 10000 });

    store.addExpense({
      merchant: 'Aldi',
      amountCents: toCents(0.1),
      date: '2026-12-01T10:00:00Z',
    });
    store.addExpense({
      merchant: 'Aldi',
      amountCents: toCents(0.2),
      date: '2026-12-02T10:00:00Z',
    });
    const atEighty = store.addExpense({
      merchant: 'Whole Foods',
      amountCents: toCents(79.7),
      date: '2026-12-03T10:00:00Z',
    });

    assert.equal(atEighty.budgetAlert.spentCents, 8000);
    assert.equal(atEighty.budgetAlert.utilizationPercent, 80);
    assert.equal(atEighty.budgetAlert.status, 'WARNING');

    const atNinetyNineNinetyNine = store.addExpense({
      merchant: 'Kroger',
      amountCents: toCents(19.99),
      date: '2026-12-04T10:00:00Z',
    });

    assert.equal(atNinetyNineNinetyNine.budgetAlert.spentCents, 9999);
    assert.equal(atNinetyNineNinetyNine.budgetAlert.remainingCents, 1);
    assert.equal(atNinetyNineNinetyNine.budgetAlert.status, 'WARNING');

    const atHundred = store.addExpense({
      merchant: 'Safeway',
      amountCents: toCents(0.01),
      date: '2026-12-05T10:00:00Z',
    });

    assert.equal(atHundred.budgetAlert.spentCents, 10000);
    assert.equal(atHundred.budgetAlert.remainingCents, 0);
    assert.equal(atHundred.budgetAlert.utilizationPercent, 100);
    assert.equal(atHundred.budgetAlert.status, 'EXCEEDED');
  });

  /**
   * Edge Case 2: Refunds/reversals & UTC month-boundary isolation
   *
   * Setup:
   * - Configure a $100.00 Dining budget for 2026-12.
   * - Record a $120.00 charge in 2026-11 (2026-11-30T23:59:59Z) — prior month.
   * - Record a $110.00 charge in 2026-12 (2026-12-01T00:00:00Z) -> EXCEEDED.
   * - Record a -$40.00 refund in 2026-12 -> net spend $70.00 -> OK.
   * - Record a -$100.00 refund in 2026-12 -> net spend -$30.00 -> clamped to 0 for alert.
   *
   * Assertions:
   * - November expense does not leak into December's Dining spend.
   * - December $110.00 triggers EXCEEDED; -$40.00 refund downgrades alert to OK (70%).
   * - Net negative spend after large refund clamps spentCents to 0 and utilizationPercent to 0.
   *
   * Bugs Prevented:
   * - Month-end UTC boundary bugs bleeding November transactions into December budgets.
   * - Refunds being rejected or treated as positive charges, keeping false EXCEEDED alerts active.
   * - Negative utilization percentages (-30%) confusing downstream notification UIs.
   */
  it('Edge Case 2: isolates UTC month boundaries and downgrades alerts on refunds', () => {
    store.setBudget({ month: '2026-12', category: 'Dining', limitCents: 10000 });

    // Adjacent month transaction: must not affect 2026-12
    store.addExpense({
      merchant: 'Bistro',
      amountCents: 12000,
      date: '2026-11-30T23:59:59Z',
    });

    const overBudget = store.addExpense({
      merchant: 'Bistro',
      amountCents: 11000,
      date: '2026-12-01T00:00:00Z',
    });
    assert.equal(overBudget.expense.month, '2026-12');
    assert.equal(overBudget.budgetAlert.spentCents, 11000);
    assert.equal(overBudget.budgetAlert.status, 'EXCEEDED');

    // Partial refund brings net spend down to $70.00 (70% -> OK)
    const afterRefund = store.addExpense({
      merchant: 'Bistro Refund',
      amountCents: -4000,
      date: '2026-12-02T12:00:00Z',
    });
    assert.equal(afterRefund.budgetAlert.spentCents, 7000);
    assert.equal(afterRefund.budgetAlert.utilizationPercent, 70);
    assert.equal(afterRefund.budgetAlert.status, 'OK');

    // Large credit clamps effective alert spend at 0 instead of negative %
    const afterLargeCredit = store.addExpense({
      merchant: 'Bistro Credit',
      amountCents: -10000,
      date: '2026-12-03T12:00:00Z',
    });
    assert.equal(afterLargeCredit.budgetAlert.spentCents, 0);
    assert.equal(afterLargeCredit.budgetAlert.utilizationPercent, 0);
    assert.equal(afterLargeCredit.budgetAlert.status, 'OK');
  });

  /**
   * Edge Case 3: Categorization keyword precedence, normalization & zero-limit budget guard
   *
   * Setup:
   * - Categorize "UBER EATS *ORDER 123" (contains both "uber eats" and "uber").
   * - Categorize "  groceries  " as an explicit category override on a Starbucks merchant.
   * - Categorize an unknown merchant "" with empty description.
   * - Evaluate a $0.00 budget (limitCents: 0) with 0 spent vs 500 cents spent.
   *
   * Assertions:
   * - "UBER EATS *ORDER 123" resolves to 'Dining', not 'Transport'.
   * - Explicit override "  groceries  " normalizes to 'Groceries' (beats merchant keyword).
   * - Missing/blank merchant & description falls back to 'Uncategorized'.
   * - Zero-limit budget returns finite utilizationPercent (0 when spent=0 -> OK; 100 when spent>0 -> EXCEEDED).
   *
   * Bugs Prevented:
   * - Substring collision classifying "Uber Eats" food delivery as "Transport".
   * - Duplicate budget buckets caused by inconsistent casing/whitespace ("groceries" vs "Groceries").
   * - Division-by-zero producing NaN/Infinity utilization on categories with a $0 freeze budget.
   */
  it('Edge Case 3: resolves keyword precedence, normalizes overrides, and guards zero-limit budgets', () => {
    assert.equal(
      categorizeExpense({ merchant: 'UBER EATS *ORDER 123' }),
      'Dining'
    );
    assert.equal(
      categorizeExpense({ merchant: 'Starbucks', category: '  groceries  ' }),
      'Groceries'
    );
    assert.equal(categorizeExpense({ merchant: '   ', description: '' }), 'Uncategorized');

    const zeroSpendZeroLimit = evaluateBudgetAlert({
      month: '2026-12',
      category: 'Entertainment',
      spentCents: 0,
      limitCents: 0,
    });
    assert.equal(zeroSpendZeroLimit.status, 'OK');
    assert.equal(zeroSpendZeroLimit.utilizationPercent, 0);
    assert.ok(Number.isFinite(zeroSpendZeroLimit.utilizationPercent));

    const nonZeroSpendZeroLimit = evaluateBudgetAlert({
      month: '2026-12',
      category: 'Entertainment',
      spentCents: 500,
      limitCents: 0,
    });
    assert.equal(nonZeroSpendZeroLimit.status, 'EXCEEDED');
    assert.equal(nonZeroSpendZeroLimit.utilizationPercent, 100);
    assert.ok(Number.isFinite(nonZeroSpendZeroLimit.utilizationPercent));
  });
});
