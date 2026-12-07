import { WalletService } from './walletService.js';
import { createApp } from './app.js';

const PORT = Number(process.env.PORT || 3012);
const AUTH_SECRET = process.env.WALLET_AUTH_SECRET;

if (!AUTH_SECRET || AUTH_SECRET.length < 16) {
  console.error('FATAL: WALLET_AUTH_SECRET env var must be set (>= 16 characters).');
  process.exit(1);
}

const walletService = new WalletService();
walletService.seedWallet({
  walletId: 'wallet_alice',
  ownerId: 'usr_alice',
  balanceCents: 25000,
  accountRef: '4111111111114242',
});
walletService.seedWallet({
  walletId: 'wallet_bob',
  ownerId: 'usr_bob',
  balanceCents: 10000,
  accountRef: '5500000000008888',
});

const server = createApp({ walletService, authSecret: AUTH_SECRET });
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Hardened Digital Wallet API listening on http://127.0.0.1:${PORT}`);
});
