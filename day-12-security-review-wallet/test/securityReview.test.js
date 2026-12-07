import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { signToken } from '../src/auth.js';
import { WalletService } from '../src/walletService.js';
import { createApp } from '../src/app.js';

describe('Day 12 – Security Review: Digital Wallet Simulator', () => {
  const testSecret = crypto.randomBytes(32).toString('hex');
  let server;
  let baseUrl;
  let walletService;
  let aliceToken;
  let bobToken;
  let logs;

  beforeEach(async () => {
    logs = [];
    walletService = new WalletService();
    walletService.seedWallet({
      walletId: 'wallet_alice',
      ownerId: 'usr_alice',
      balanceCents: 10000, // $100.00
      accountRef: '4111111111114242',
    });
    walletService.seedWallet({
      walletId: 'wallet_bob',
      ownerId: 'usr_bob',
      balanceCents: 5000, // $50.00
      accountRef: '5500000000008888',
    });

    aliceToken = signToken({ sub: 'usr_alice', walletId: 'wallet_alice' }, testSecret);
    bobToken = signToken({ sub: 'usr_bob', walletId: 'wallet_bob' }, testSecret);

    server = createApp({
      walletService,
      authSecret: testSecret,
      logger: (entry) => logs.push(entry),
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('1. Broken Access Control (IDOR): blocks reading another user ledger or spoofing fromWalletId', async () => {
    // Alice attempts to read Bob's ledger
    const ledgerRes = await fetch(`${baseUrl}/api/wallets/wallet_bob/ledger`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(ledgerRes.status, 403);

    // Alice attempts to initiate payment from Bob's wallet
    const spoofRes = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem_idor_attempt_01',
      },
      body: JSON.stringify({
        fromWalletId: 'wallet_bob',
        toWalletId: 'wallet_alice',
        amountCents: 2500,
      }),
    });
    assert.equal(spoofRes.status, 403);
    assert.equal(walletService.getWalletSummary('wallet_bob').balanceCents, 5000);
  });

  it('2. Idempotency: replays exact same payment safely (200) and rejects tampered payload (409)', async () => {
    const payload = { toWalletId: 'wallet_bob', amountCents: 3000, memo: 'Dinner split' };

    // First call -> 201 Created
    const res1 = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem_dinner_001',
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res1.status, 201);
    assert.equal(res1.headers.get('x-idempotent-replay'), 'false');
    const body1 = await res1.json();

    // Exact replay -> 200 OK, no double debit
    const res2 = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem_dinner_001',
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('x-idempotent-replay'), 'true');
    const body2 = await res2.json();
    assert.equal(body2.transactionId, body1.transactionId);
    assert.equal(walletService.getWalletSummary('wallet_alice').balanceCents, 7000);

    // Tampered replay (same key, different amount) -> 409 Conflict
    const res3 = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem_dinner_001',
      },
      body: JSON.stringify({ ...payload, amountCents: 9900 }),
    });
    assert.equal(res3.status, 409);
  });

  it('3. Injection & Input Validation: rejects negative/float amounts, XSS memo, and __proto__ pollution', async () => {
    const badPayloads = [
      { toWalletId: 'wallet_bob', amountCents: -500, memo: 'Negative transfer' },
      { toWalletId: 'wallet_bob', amountCents: 12.34, memo: 'Float cents' },
      { toWalletId: 'wallet_bob', amountCents: 100, memo: '<script>alert(1)</script>' },
    ];

    for (let i = 0; i < badPayloads.length; i += 1) {
      const res = await fetch(`${baseUrl}/api/payments`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': `idem_bad_input_${i}`,
        },
        body: JSON.stringify(badPayloads[i]),
      });
      assert.equal(res.status, 400);
    }

    // Raw JSON with literal __proto__ key
    const protoRes = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem_proto_attack_01',
      },
      body: '{"toWalletId":"wallet_bob","amountCents":100,"__proto__":{"isAdmin":true}}',
    });
    assert.equal(protoRes.status, 400);
  });

  it('4. Sensitive-Data Exposure & Secrets Handling: masks account refs, redacts logs, and requires authSecret', async () => {
    // Requires explicit non-trivial authSecret
    assert.throws(() => createApp({ walletService, authSecret: '' }), /WALLET_AUTH_SECRET/);

    // Invalid token triggers redacted auth_failed log
    const unauthRes = await fetch(`${baseUrl}/api/wallets/wallet_alice/ledger`, {
      headers: { Authorization: 'Bearer leaked.secret.token' },
    });
    assert.equal(unauthRes.status, 401);
    assert.equal(logs[0].authorization, '[REDACTED]');

    // Valid ledger response masks raw accountRef (never exposes 4111111111114242)
    const okRes = await fetch(`${baseUrl}/api/wallets/wallet_alice/ledger`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(okRes.status, 200);
    const bodyText = await okRes.text();
    assert.ok(bodyText.includes('****4242'));
    assert.ok(!bodyText.includes('4111111111114242'));
    assert.ok(!bodyText.includes(testSecret));
  });

  it('5. Race-Condition Double-Spend: concurrent $80 payments from $100 wallet allow only 1 success', async () => {
    const requests = Array.from({ length: 5 }, (_, idx) =>
      fetch(`${baseUrl}/api/payments`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': `idem_concurrent_0${idx}`,
        },
        body: JSON.stringify({ toWalletId: 'wallet_bob', amountCents: 8000, memo: 'Race test' }),
      })
    );

    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);

    assert.deepEqual(statuses, [201, 422, 422, 422, 422]);
    assert.equal(walletService.getWalletSummary('wallet_alice').balanceCents, 2000);
    assert.equal(walletService.getWalletSummary('wallet_bob').balanceCents, 13000);
  });
});
