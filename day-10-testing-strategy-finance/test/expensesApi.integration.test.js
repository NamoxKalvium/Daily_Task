import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createFinanceStore } from '../src/budgetService.js';

describe('POST /expenses (API Integration Test)', () => {
  let server;
  let baseUrl;
  let store;

  before(async () => {
    // Use a mutable wrapper so each test gets a fresh in-memory store
    // without restarting the HTTP listener.
    const proxyStore = {
      setBudget: (...args) => store.setBudget(...args),
      addExpense: (...args) => store.addExpense(...args),
      getMonthlyAlerts: (...args) => store.getMonthlyAlerts(...args),
    };
    server = createApp(proxyStore);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    store = createFinanceStore();
  });

  /**
   * Integration Test: POST /expenses end-to-end flow (routing, JSON parsing,
   * auto-categorization, persistence, and budget alert evaluation)
   *
   * Setup:
   * - Start the real HTTP server on an ephemeral port (127.0.0.1:0) with an
   *   isolated in-memory store reset before each test.
   * - Seed a $50.00 (5000 cents) Dining budget for 2026-12 via PUT /budgets/2026-12/Dining.
   *
   * Assertions:
   * - POST /expenses with { merchant: "Uber Eats", amount: 42.5, date: "2026-12-04T12:00:00Z" }
   *   returns HTTP 201.
   * - Response body auto-categorizes the expense as "Dining", converts amount to 4250 cents,
   *   and returns budgetAlert with status "WARNING" (85% utilization).
   * - Subsequent GET /budgets/2026-12/alerts confirms the persisted Dining spend is 4250 cents.
   * - Invalid POST /expenses (missing merchant / zero amount) returns HTTP 400 and does not
   *   corrupt existing budget state.
   *
   * Bugs Prevented:
   * - Request body parsing or dollar-to-cents conversion mismatch between HTTP layer and
   *   domain service (e.g. passing float dollars into an integer-cents service).
   * - Route handler failing to return or persist the computed budget alert alongside the
   *   newly created expense.
   * - Invalid payloads returning 500 Internal Server Error or partially mutating store state.
   */
  it('creates an expense, auto-categorizes it, persists spend, and returns a WARNING budget alert', async () => {
    const budgetRes = await fetch(`${baseUrl}/budgets/2026-12/Dining`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limitCents: 5000 }),
    });
    assert.equal(budgetRes.status, 200);

    const expenseRes = await fetch(`${baseUrl}/expenses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        merchant: 'Uber Eats',
        description: 'Lunch bowl',
        amount: 42.5,
        date: '2026-12-04T12:00:00Z',
      }),
    });

    assert.equal(expenseRes.status, 201);
    const created = await expenseRes.json();
    assert.equal(created.expense.category, 'Dining');
    assert.equal(created.expense.amountCents, 4250);
    assert.equal(created.expense.month, '2026-12');
    assert.equal(created.budgetAlert.status, 'WARNING');
    assert.equal(created.budgetAlert.utilizationPercent, 85);

    // Verify state was persisted by querying the alerts endpoint
    const alertsRes = await fetch(`${baseUrl}/budgets/2026-12/alerts`);
    assert.equal(alertsRes.status, 200);
    const { alerts } = await alertsRes.json();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].spentCents, 4250);
    assert.equal(alerts[0].status, 'WARNING');
  });

  it('returns 400 on invalid expense payload without mutating budget state', async () => {
    await fetch(`${baseUrl}/budgets/2026-12/Dining`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limitCents: 5000 }),
    });

    const badRes = await fetch(`${baseUrl}/expenses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        merchant: '',
        amount: 0,
        date: '2026-12-04T12:00:00Z',
      }),
    });

    assert.equal(badRes.status, 400);
    const errorBody = await badRes.json();
    assert.ok(errorBody.error);

    const alertsRes = await fetch(`${baseUrl}/budgets/2026-12/alerts`);
    const { alerts } = await alertsRes.json();
    assert.equal(alerts[0].spentCents, 0);
    assert.equal(alerts[0].status, 'OK');
  });
});
