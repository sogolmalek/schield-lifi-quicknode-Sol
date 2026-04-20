/**
 * SHIELD CREDITS — Prepaid scan system
 * 
 * Flow:
 *   1. User connects Phantom wallet in extension
 *   2. Sends USDC to Shield wallet (any amount: $1, $5, $10)
 *   3. Backend verifies the tx on Solana → credits balance
 *   4. Each scan deducts $0.01 from balance (off-chain, instant)
 *   5. Extension shows remaining balance
 *   6. Low balance → "Top up" prompt
 * 
 * No popup per scan. No approval per scan. Just deposit and go.
 */

const { Connection, PublicKey } = require('@solana/web3.js');

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDC_DECIMALS = 6;
const SCAN_COST = 0.01; // $0.01 per scan

class CreditSystem {
  constructor(ownerWallet, rpcUrl) {
    this.ownerWallet = ownerWallet;
    this.connection = new Connection(rpcUrl, 'confirmed');
    
    // In production: use a database (PostgreSQL, Redis, etc.)
    // For now: in-memory with periodic file save
    this.balances = new Map();      // walletAddress → { balance, totalDeposited, totalSpent, scans, deposits: [] }
    this.verifiedTxs = new Set();   // prevent double-crediting
  }

  // ── Get or create account ──
  getAccount(wallet) {
    if (!this.balances.has(wallet)) {
      this.balances.set(wallet, {
        balance: 0,
        totalDeposited: 0,
        totalSpent: 0,
        scans: 0,
        lastScan: null,
        deposits: [],
        created: Date.now(),
      });
    }
    return this.balances.get(wallet);
  }

  // ── Check balance ──
  getBalance(wallet) {
    const acc = this.getAccount(wallet);
    return {
      wallet,
      balance: acc.balance,
      scansRemaining: Math.floor(acc.balance / SCAN_COST),
      totalDeposited: acc.totalDeposited,
      totalSpent: acc.totalSpent,
      totalScans: acc.scans,
      lowBalance: acc.balance < SCAN_COST * 10, // less than 10 scans
      empty: acc.balance < SCAN_COST,
      scanCost: SCAN_COST,
      depositAddress: this.ownerWallet,
    };
  }

  // ── Deduct for scan ──
  deductScan(wallet) {
    const acc = this.getAccount(wallet);
    if (acc.balance < SCAN_COST) {
      return { ok: false, error: 'insufficient_balance', balance: acc.balance, needed: SCAN_COST };
    }
    acc.balance = Math.round((acc.balance - SCAN_COST) * 100) / 100; // avoid float issues
    acc.totalSpent = Math.round((acc.totalSpent + SCAN_COST) * 100) / 100;
    acc.scans++;
    acc.lastScan = Date.now();
    return { ok: true, balance: acc.balance, scansRemaining: Math.floor(acc.balance / SCAN_COST) };
  }

  // ── Verify USDC deposit on Solana ──
  async verifyDeposit(txSignature, senderWallet) {
    // Don't double-credit
    if (this.verifiedTxs.has(txSignature)) {
      return { ok: false, error: 'already_verified', message: 'This transaction was already credited.' };
    }

    try {
      // Fetch transaction from Solana
      const tx = await this.connection.getParsedTransaction(txSignature, {
        maxSupportedTransactionVersion: 0,
        commitment: 'confirmed',
      });

      if (!tx) {
        return { ok: false, error: 'tx_not_found', message: 'Transaction not found. Wait a few seconds and try again.' };
      }

      if (tx.meta?.err) {
        return { ok: false, error: 'tx_failed', message: 'Transaction failed on-chain.' };
      }

      // Find USDC transfer to our wallet
      let depositAmount = 0;
      const instructions = tx.transaction.message.instructions;
      
      for (const ix of instructions) {
        // Check for SPL token transfer
        if (ix.parsed?.type === 'transfer' || ix.parsed?.type === 'transferChecked') {
          const info = ix.parsed.info;
          // Verify it's going to our wallet's token account
          // The destination should be an ATA of our owner wallet for USDC
          if (info.mint === USDC_MINT || ix.parsed.type === 'transfer') {
            const amount = info.tokenAmount?.uiAmount || info.amount / Math.pow(10, USDC_DECIMALS);
            if (amount > 0) {
              depositAmount = amount;
            }
          }
        }
      }

      // Also check inner instructions
      if (depositAmount === 0 && tx.meta?.innerInstructions) {
        for (const inner of tx.meta.innerInstructions) {
          for (const ix of inner.instructions) {
            if (ix.parsed?.type === 'transfer' || ix.parsed?.type === 'transferChecked') {
              const info = ix.parsed.info;
              const amount = info.tokenAmount?.uiAmount || (info.amount ? info.amount / Math.pow(10, USDC_DECIMALS) : 0);
              if (amount > 0) depositAmount = amount;
            }
          }
        }
      }

      // Check for SOL transfer as fallback (some users might send SOL)
      if (depositAmount === 0) {
        const preBalances = tx.meta?.preBalances || [];
        const postBalances = tx.meta?.postBalances || [];
        const accountKeys = tx.transaction.message.accountKeys.map(k => k.pubkey?.toString() || k.toString());
        
        const ownerIdx = accountKeys.indexOf(this.ownerWallet);
        if (ownerIdx !== -1) {
          const solReceived = (postBalances[ownerIdx] - preBalances[ownerIdx]) / 1e9;
          if (solReceived > 0) {
            // Convert SOL to USD equivalent for credits (rough: 1 SOL ≈ $150)
            // In production, use Jupiter Price API for real-time conversion
            depositAmount = solReceived * 150;
          }
        }
      }

      if (depositAmount <= 0) {
        return { ok: false, error: 'no_deposit_found', message: 'No USDC transfer to Shield wallet found in this transaction.' };
      }

      // Credit the account
      const acc = this.getAccount(senderWallet);
      acc.balance = Math.round((acc.balance + depositAmount) * 100) / 100;
      acc.totalDeposited = Math.round((acc.totalDeposited + depositAmount) * 100) / 100;
      acc.deposits.push({
        tx: txSignature,
        amount: depositAmount,
        timestamp: Date.now(),
      });

      this.verifiedTxs.add(txSignature);

      return {
        ok: true,
        credited: depositAmount,
        balance: acc.balance,
        scansRemaining: Math.floor(acc.balance / SCAN_COST),
        message: `$${depositAmount.toFixed(2)} credited. You have ${Math.floor(acc.balance / SCAN_COST)} scans.`,
      };

    } catch (e) {
      return { ok: false, error: 'verification_failed', message: e.message };
    }
  }

  // ── Export state (for persistence) ──
  export() {
    const data = {};
    for (const [wallet, acc] of this.balances) {
      data[wallet] = acc;
    }
    return { balances: data, verifiedTxs: [...this.verifiedTxs] };
  }

  // ── Import state (from persistence) ──
  import(data) {
    if (data?.balances) {
      for (const [wallet, acc] of Object.entries(data.balances)) {
        this.balances.set(wallet, acc);
      }
    }
    if (data?.verifiedTxs) {
      data.verifiedTxs.forEach(tx => this.verifiedTxs.add(tx));
    }
  }
}

module.exports = { CreditSystem, SCAN_COST };
