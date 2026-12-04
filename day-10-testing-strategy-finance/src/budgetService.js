import { categorizeExpense, normalizeCategory } from './categorizer.js';

export const WARNING_THRESHOLD_PERCENT = 80;
export const EXCEEDED_THRESHOLD_PERCENT = 100;

/**
 * Converts a dollar amount (number) or integer cents to safe integer cents.
 * Rounds to the nearest cent to avoid IEEE-754 floating-point drift.
 */
export function toCents(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new TypeError('Amount must be a finite number');
  }
  return Math.round(amount * 100);
}

/**
 * Extracts a YYYY-MM month key in UTC from an ISO-8601 date string.
 */
export function toMonthKey(isoDate) {
  if (typeof isoDate !== 'string' || !isoDate.trim()) {
    throw new TypeError('Date must be a non-empty ISO-8601 string');
  }
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) {
    throw new TypeError(`Invalid date: ${isoDate}`);
  }
  const year = parsed.getUTCFullYear();
  const month = String(parsed.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * Computes the monthly budget alert status for a given category spend and limit.
 * All monetary inputs are integer cents.
 */
export function evaluateBudgetAlert({ month, category, spentCents, limitCents }) {
  if (!Number.isInteger(limitCents) || limitCents < 0) {
    throw new TypeError('limitCents must be a non-negative integer');
  }
  if (!Number.isInteger(spentCents)) {
    throw new TypeError('spentCents must be an integer');
  }

  const effectiveSpentCents = Math.max(0, spentCents);

  // Zero-budget guard: avoid 0/0 = NaN or spend/0 = Infinity.
  if (limitCents === 0) {
    const status = effectiveSpentCents > 0 ? 'EXCEEDED' : 'OK';
    return {
      month,
      category,
      spentCents: effectiveSpentCents,
      limitCents,
      remainingCents: limitCents - effectiveSpentCents,
      utilizationPercent: effectiveSpentCents > 0 ? 100 : 0,
      status,
    };
  }

  // Use integer-scaled basis points (x10000) to avoid floating-point boundary errors
  // at exact 80% and 100% thresholds.
  const utilizationBasisPoints = Math.round((effectiveSpentCents * 10000) / limitCents);
  const utilizationPercent = Number((utilizationBasisPoints / 100).toFixed(2));

  let status = 'OK';
  if (effectiveSpentCents >= limitCents) {
    status = 'EXCEEDED';
  } else if (utilizationBasisPoints >= WARNING_THRESHOLD_PERCENT * 100) {
    status = 'WARNING';
  }

  return {
    month,
    category,
    spentCents: effectiveSpentCents,
    limitCents,
    remainingCents: limitCents - effectiveSpentCents,
    utilizationPercent,
    status,
  };
}

/**
 * Creates an isolated in-memory finance store for expenses and monthly budgets.
 */
export function createFinanceStore() {
  const expenses = [];
  const budgets = new Map(); // key: `${month}::${category}` -> limitCents
  let nextId = 1;

  function budgetKey(month, category) {
    return `${month}::${normalizeCategory(category)}`;
  }

  function setBudget({ month, category, limitCents }) {
    if (!/^\d{4}-\d{2}$/.test(month)) {
      throw new TypeError('month must be in YYYY-MM format');
    }
    if (!Number.isInteger(limitCents) || limitCents < 0) {
      throw new TypeError('limitCents must be a non-negative integer');
    }
    const normalizedCategory = normalizeCategory(category);
    budgets.set(budgetKey(month, normalizedCategory), limitCents);
    return { month, category: normalizedCategory, limitCents };
  }

  function getCategorySpendCents(month, category) {
    const normalizedCategory = normalizeCategory(category);
    return expenses
      .filter((e) => e.month === month && e.category === normalizedCategory)
      .reduce((sum, e) => sum + e.amountCents, 0);
  }

  function addExpense({ merchant, description = '', amountCents, date, category }) {
    if (typeof merchant !== 'string' || !merchant.trim()) {
      throw new TypeError('merchant is required');
    }
    if (!Number.isInteger(amountCents) || amountCents === 0) {
      throw new TypeError('amountCents must be a non-zero integer');
    }

    const month = toMonthKey(date);
    const resolvedCategory = categorizeExpense({ merchant, description, category });
    const expense = {
      id: `exp_${nextId++}`,
      merchant: merchant.trim(),
      description: description.trim(),
      amountCents,
      date,
      month,
      category: resolvedCategory,
    };
    expenses.push(expense);

    const limitCents = budgets.get(budgetKey(month, resolvedCategory));
    const budgetAlert =
      limitCents !== undefined
        ? evaluateBudgetAlert({
            month,
            category: resolvedCategory,
            spentCents: getCategorySpendCents(month, resolvedCategory),
            limitCents,
          })
        : null;

    return { expense, budgetAlert };
  }

  function getMonthlyAlerts(month) {
    if (!/^\d{4}-\d{2}$/.test(month)) {
      throw new TypeError('month must be in YYYY-MM format');
    }
    const alerts = [];
    for (const [key, limitCents] of budgets.entries()) {
      const [budgetMonth, category] = key.split('::');
      if (budgetMonth !== month) continue;
      alerts.push(
        evaluateBudgetAlert({
          month,
          category,
          spentCents: getCategorySpendCents(month, category),
          limitCents,
        })
      );
    }
    return alerts;
  }

  function listExpenses() {
    return [...expenses];
  }

  return {
    setBudget,
    addExpense,
    getCategorySpendCents,
    getMonthlyAlerts,
    listExpenses,
  };
}
