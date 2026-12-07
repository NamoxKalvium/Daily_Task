import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function maskAccountRef(rawRef) {
  if (!rawRef || typeof rawRef !== 'string') return '****0000';
  const digits = rawRef.replace(/\s+/g, '');
  const tail = digits.slice(-4).padStart(4, '*');
  return `****${tail}`;
}

function hashPaymentPayload({ callerWalletId, toWalletId, amountCents, memo }) {
  const canonical = JSON.stringify({
    callerWalletId,
    toWalletId,
    amountCents,
    memo: memo ?? '',
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export class WalletService {
  constructor() {
    this.wallets = new Map();
    this.ledger = [];
    this.idempotencyStore = new Map();
    this._lockChain = Promise.resolve();
  }

  _withLock(fn) {
    const next = this._lockChain.then(fn, fn);
    this._lockChain = next.catch(() => {});
    return next;
  }

  seedWallet({ walletId, ownerId, balanceCents, accountRef }) {
    if (!Number.isSafeInteger(balanceCents) || balanceCents < 0) {
      throw new Error('Initial balanceCents must be a non-negative integer');
    }
    this.wallets.set(walletId, {
      walletId,
      ownerId,
      balanceCents,
      maskedAccountRef: maskAccountRef(accountRef),
    });
  }

  getWalletSummary(walletId) {
    const wallet = this.wallets.get(walletId);
    if (!wallet) return null;
    return {
      walletId: wallet.walletId,
      balanceCents: wallet.balanceCents,
      maskedAccountRef: wallet.maskedAccountRef,
    };
  }

  getLedger(walletId, { search } = {}) {
    const wallet = this.wallets.get(walletId);
    if (!wallet) throw new HttpError(404, 'Wallet not found');

    let entries = this.ledger.filter((entry) => entry.walletId === walletId);
    if (typeof search === 'string' && search.trim() !== '') {
      // Safe literal substring match (no RegExp/eval/query-operator injection)
      const needle = search.trim().toLowerCase();
      entries = entries.filter(
        (entry) =>
          entry.memo.toLowerCase().includes(needle) ||
          entry.counterpartyWalletId.toLowerCase().includes(needle)
      );
    }

    return {
      wallet: this.getWalletSummary(walletId),
      entries: entries.map((e) => ({ ...e })),
    };
  }

  async executeIdempotentPayment({
    callerWalletId,
    toWalletId,
    amountCents,
    memo = '',
    idempotencyKey,
  }) {
    return this._withLock(async () => {
      // Simulated async I/O boundary to exercise concurrency/race-condition protection
      await Promise.resolve();

      const scopedKey = `${callerWalletId}:${idempotencyKey}`;
      const payloadHash = hashPaymentPayload({
        callerWalletId,
        toWalletId,
        amountCents,
        memo,
      });

      const existing = this.idempotencyStore.get(scopedKey);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          throw new HttpError(
            409,
            'Idempotency-Key already used with a different payment payload'
          );
        }
        return {
          replayed: true,
          ...existing.response,
        };
      }

      const fromWallet = this.wallets.get(callerWalletId);
      const toWallet = this.wallets.get(toWalletId);
      if (!fromWallet || !toWallet) {
        throw new HttpError(404, 'Source or destination wallet not found');
      }
      if (callerWalletId === toWalletId) {
        throw new HttpError(400, 'Cannot transfer to the same wallet');
      }
      if (fromWallet.balanceCents < amountCents) {
        throw new HttpError(422, 'Insufficient funds');
      }

      const transactionId = `tx_${crypto.randomUUID().slice(0, 12)}`;
      const createdAt = new Date().toISOString();

      fromWallet.balanceCents -= amountCents;
      toWallet.balanceCents += amountCents;

      this.ledger.push(
        Object.freeze({
          entryId: `le_${crypto.randomUUID().slice(0, 12)}`,
          transactionId,
          walletId: callerWalletId,
          counterpartyWalletId: toWalletId,
          direction: 'DEBIT',
          amountCents,
          memo,
          balanceAfterCents: fromWallet.balanceCents,
          createdAt,
        }),
        Object.freeze({
          entryId: `le_${crypto.randomUUID().slice(0, 12)}`,
          transactionId,
          walletId: toWalletId,
          counterpartyWalletId: callerWalletId,
          direction: 'CREDIT',
          amountCents,
          memo,
          balanceAfterCents: toWallet.balanceCents,
          createdAt,
        })
      );

      const response = {
        transactionId,
        fromWalletId: callerWalletId,
        toWalletId,
        amountCents,
        memo,
        balanceAfterCents: fromWallet.balanceCents,
        createdAt,
      };

      this.idempotencyStore.set(scopedKey, {
        payloadHash,
        response,
      });

      return {
        replayed: false,
        ...response,
      };
    });
  }
}
