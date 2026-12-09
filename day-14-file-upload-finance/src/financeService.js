import crypto from "node:crypto";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors.js";

const DEFAULT_BUDGETS = {
  groceries: 500,
  dining: 250,
  utilities: 300,
  transport: 200,
  other: 400,
};

const CATEGORY_KEYWORDS = [
  { category: "groceries", pattern: /market|grocery|supermarket|trader|whole foods|aldi/i },
  { category: "dining", pattern: /cafe|coffee|restaurant|bistro|pizza|burger|dining/i },
  { category: "utilities", pattern: /electric|water|internet|gas bill|utility|comcast/i },
  { category: "transport", pattern: /uber|lyft|metro|transit|fuel|gas station|parking/i },
];

export function categorizeExpense(description, providedCategory) {
  const normalized = (providedCategory || "").trim().toLowerCase();
  if (normalized && normalized !== "uncategorized" && normalized !== "auto") {
    return normalized;
  }
  for (const rule of CATEGORY_KEYWORDS) {
    if (rule.pattern.test(description)) {
      return rule.category;
    }
  }
  return "other";
}

export class MetadataStore {
  constructor({ simulateSaveFailure = false } = {}) {
    this.files = new Map();
    this.simulateSaveFailure = simulateSaveFailure;
  }

  async save(record) {
    if (this.simulateSaveFailure) {
      throw new Error("Simulated metadata database failure");
    }
    this.files.set(record.fileId, { ...record });
    return { ...record };
  }

  async getById(fileId) {
    const rec = this.files.get(fileId);
    return rec ? { ...rec } : null;
  }

  async deleteById(fileId) {
    return this.files.delete(fileId);
  }

  async listByOwner(ownerId) {
    const results = [];
    for (const rec of this.files.values()) {
      if (rec.ownerId === ownerId) {
        results.push({ ...rec });
      }
    }
    return results;
  }
}

export class FinanceStore {
  constructor() {
    this.expenses = new Map();
    this.budgetsByUser = new Map();
  }

  getBudgets(ownerId) {
    if (!this.budgetsByUser.has(ownerId)) {
      this.budgetsByUser.set(ownerId, { ...DEFAULT_BUDGETS });
    }
    return { ...this.budgetsByUser.get(ownerId) };
  }

  setBudget(ownerId, category, monthlyLimit) {
    if (typeof category !== "string" || !category.trim()) {
      throw new ValidationError("Category is required");
    }
    if (!Number.isFinite(monthlyLimit) || monthlyLimit <= 0) {
      throw new ValidationError("Monthly budget limit must be a positive number");
    }
    const budgets = this.getBudgets(ownerId);
    budgets[category.trim().toLowerCase()] = Math.round(monthlyLimit * 100) / 100;
    this.budgetsByUser.set(ownerId, budgets);
    return budgets;
  }

  createExpense(ownerId, { date, description, category, amount, receiptFileId = null, sourceFileId = null }) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) {
      throw new ValidationError("Invalid date format (expected YYYY-MM-DD)");
    }
    if (typeof description !== "string" || !description.trim()) {
      throw new ValidationError("Description is required");
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new ValidationError("Amount must be a positive number");
    }

    const expense = {
      id: `exp_${crypto.randomUUID()}`,
      ownerId,
      date,
      description: description.trim(),
      category: categorizeExpense(description, category),
      amount: Math.round(amount * 100) / 100,
      receiptFileId,
      sourceFileId,
      createdAt: new Date().toISOString(),
    };
    this.expenses.set(expense.id, expense);
    return { ...expense };
  }

  getExpenseForOwner(expenseId, ownerId) {
    const expense = this.expenses.get(expenseId);
    if (!expense) {
      throw new NotFoundError("Expense not found");
    }
    if (expense.ownerId !== ownerId) {
      throw new ForbiddenError("You do not have permission to modify this expense");
    }
    return expense;
  }

  attachReceipt(expenseId, ownerId, fileId) {
    const expense = this.getExpenseForOwner(expenseId, ownerId);
    expense.receiptFileId = fileId;
    return { ...expense };
  }

  importStatementRows(ownerId, rows, sourceFileId) {
    const created = [];
    const affectedMonths = new Set();
    for (const row of rows) {
      const expense = this.createExpense(ownerId, {
        ...row,
        sourceFileId,
      });
      created.push(expense);
      affectedMonths.add(row.date.slice(0, 7));
    }

    const alertsByMonth = {};
    for (const month of affectedMonths) {
      alertsByMonth[month] = this.evaluateMonthlyAlerts(ownerId, month);
    }

    return {
      importedCount: created.length,
      expenses: created,
      alertsByMonth,
    };
  }

  evaluateMonthlyAlerts(ownerId, month) {
    if (!/^\d{4}-\d{2}$/.test(month || "")) {
      throw new ValidationError("Month must be in YYYY-MM format");
    }

    const budgets = this.getBudgets(ownerId);
    const spentByCategory = {};

    for (const exp of this.expenses.values()) {
      if (exp.ownerId === ownerId && exp.date.startsWith(month)) {
        spentByCategory[exp.category] =
          Math.round(((spentByCategory[exp.category] || 0) + exp.amount) * 100) / 100;
      }
    }

    const categories = new Set([...Object.keys(budgets), ...Object.keys(spentByCategory)]);
    const alerts = [];
    const summary = {};

    for (const cat of categories) {
      const spent = spentByCategory[cat] || 0;
      const limit = budgets[cat] ?? null;
      const ratio = limit ? spent / limit : null;
      let status = "OK";
      if (limit && ratio >= 1) {
        status = "EXCEEDED";
      } else if (limit && ratio >= 0.8) {
        status = "WARNING";
      }

      summary[cat] = {
        spent,
        limit,
        utilizationPct: limit ? Math.round(ratio * 1000) / 10 : null,
        status,
      };

      if (status !== "OK") {
        alerts.push({
          month,
          category: cat,
          spent,
          limit,
          utilizationPct: summary[cat].utilizationPct,
          severity: status,
          message:
            status === "EXCEEDED"
              ? `Monthly ${cat} budget exceeded (${spent} / ${limit})`
              : `Monthly ${cat} budget at ${summary[cat].utilizationPct}% (${spent} / ${limit})`,
        });
      }
    }

    return { month, summary, alerts };
  }
}
