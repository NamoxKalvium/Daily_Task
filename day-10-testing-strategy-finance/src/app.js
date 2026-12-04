import http from 'node:http';
import { createFinanceStore, toCents } from './budgetService.js';

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new SyntaxError('Invalid JSON payload');
  }
}

function resolveAmountCents(body) {
  if (Number.isInteger(body.amountCents)) {
    return body.amountCents;
  }
  if (typeof body.amount === 'number') {
    return toCents(body.amount);
  }
  throw new TypeError('amountCents (integer) or amount (number) is required');
}

function resolveLimitCents(body) {
  if (Number.isInteger(body.limitCents)) {
    return body.limitCents;
  }
  if (typeof body.limitAmount === 'number') {
    return toCents(body.limitAmount);
  }
  throw new TypeError('limitCents (integer) or limitAmount (number) is required');
}

/**
 * Creates an HTTP server for the personal finance tracker API.
 * Accepts an optional store instance so tests can inject an isolated store.
 */
export function createApp(store = createFinanceStore()) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    try {
      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { status: 'ok' });
      }

      if (req.method === 'POST' && path === '/expenses') {
        const body = await readJsonBody(req);
        const amountCents = resolveAmountCents(body);
        const result = store.addExpense({
          merchant: body.merchant,
          description: body.description ?? '',
          amountCents,
          date: body.date,
          category: body.category,
        });
        return sendJson(res, 201, result);
      }

      const setBudgetMatch = path.match(/^\/budgets\/([^/]+)\/([^/]+)$/);
      if (req.method === 'PUT' && setBudgetMatch) {
        const month = decodeURIComponent(setBudgetMatch[1]);
        const category = decodeURIComponent(setBudgetMatch[2]);
        const body = await readJsonBody(req);
        const limitCents = resolveLimitCents(body);
        const budget = store.setBudget({ month, category, limitCents });
        return sendJson(res, 200, budget);
      }

      const alertsMatch = path.match(/^\/budgets\/([^/]+)\/alerts$/);
      if (req.method === 'GET' && alertsMatch) {
        const month = decodeURIComponent(alertsMatch[1]);
        const alerts = store.getMonthlyAlerts(month);
        return sendJson(res, 200, { month, alerts });
      }

      return sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof TypeError) {
        return sendJson(res, 400, { error: err.message });
      }
      return sendJson(res, 500, { error: 'Internal Server Error' });
    }
  });

  return server;
}
