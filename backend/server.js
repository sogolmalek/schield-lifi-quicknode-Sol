/**
 * SHIELD Backend — Production Server
 *
 *   Responsibilities:
 *     • Token risk scoring (RugCheck + Solana RPC + optional GoldRush)
 *     • USDC payment verification + credit accounting
 *     • LI.FI proxy — CORS-safe wrapper for the extension, always attaches our
 *       integrator ID so volume is attributed to Shield on the LI.FI dashboard
 *     • AI agent endpoints — /api/ai/buy-safe for agent-driven safe swaps
 */
const express = require('express');
const cors = require('cors');
const { Connection, PublicKey } = require('@solana/web3.js');
const { ShieldGoldRush } = require('./goldrush');
const { CreditSystem, SCAN_COST } = require('./credits');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// ── Config ──────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
const ALCHEMY_RPC = process.env.ALCHEMY_RPC || 'https://solana-mainnet.g.alchemy.com/v2/FE1Fd3x7PlqkZYxMqQpP3orTaf1dsmG4';
const GOLDRUSH_KEY = process.env.GOLDRUSH_API_KEY || 'cqt_rQVgy4MyC3CgJcgvVBR3BFgR9Dgm';
const OWNER_WALLET = 'A59AVvijPfVC62vxpWqHevgc5FEaQ6bEEmdvSdMYDebs';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const FREE_SCANS_PER_DAY = 10;
const FREE_TRIAL_DAYS = 3;
const RUGCHECK_API = 'https://api.rugcheck.xyz/v1';
const LIFI_API = 'https://li.quest/v1';
const LIFI_INTEGRATOR = process.env.LIFI_INTEGRATOR || 'shield-extension';
const LIFI_API_KEY = process.env.LIFI_API_KEY || ''; // optional, gets higher rate limits
const SOLANA_CHAIN_ID = 1151111081099710;

const connection = new Connection(ALCHEMY_RPC, 'confirmed');
const goldRush = GOLDRUSH_KEY ? new ShieldGoldRush(GOLDRUSH_KEY) : null;
const credits = new CreditSystem(OWNER_WALLET, ALCHEMY_RPC);

// Load saved credit balances
try { const saved = JSON.parse(fs.readFileSync('credits-state.json', 'utf8')); credits.import(saved); } catch {}
setInterval(() => {
  try { fs.writeFileSync('credits-state.json', JSON.stringify(credits.export())); } catch {}
}, 5 * 60 * 1000);

// In-memory stores
const userState = new Map();
const scanCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

// ── Health ──────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({
    name: 'Shield API',
    version: '2.0.0',
    status: 'live',
    owner: OWNER_WALLET,
    pricing: '$0.01 USDC/scan via x402',
    freeTier: `${FREE_SCANS_PER_DAY} scans/day for ${FREE_TRIAL_DAYS} days`,
    dataSources: {
      rugcheck: true,
      alchemy: true,
      goldrush: !!goldRush,
    },
    integrations: {
      lifi: { integrator: LIFI_INTEGRATOR, hasApiKey: !!LIFI_API_KEY, chains: '60+', bridges: '20+' },
    },
  });
});

// ═══════════════════════════════════════════════════════════════════
// GOLDRUSH (unchanged)
// ═══════════════════════════════════════════════════════════════════
app.get('/api/wallet/risk/:address', async (req, res) => {
  if (!goldRush) return res.status(503).json({ error: 'GoldRush not configured' });
  try { res.json(await goldRush.scoreWalletRisk(req.params.address)); }
  catch (e) { res.status(500).json({ error: 'wallet_risk_failed', message: e.message }); }
});
app.get('/api/wallet/balances/:address', async (req, res) => {
  if (!goldRush) return res.status(503).json({ error: 'GoldRush not configured' });
  try { res.json(await goldRush.getWalletBalances(req.params.address)); }
  catch (e) { res.status(500).json({ error: 'balances_failed', message: e.message }); }
});
app.get('/api/token/holders/:mint', async (req, res) => {
  if (!goldRush) return res.status(503).json({ error: 'GoldRush not configured' });
  try {
    const holders = await goldRush.getTokenHolders(req.params.mint);
    res.json({ mint: req.params.mint, holders: holders || [], source: 'goldrush' });
  } catch (e) { res.status(500).json({ error: 'holders_failed', message: e.message }); }
});
app.get('/api/token/transactions/:address', async (req, res) => {
  if (!goldRush) return res.status(503).json({ error: 'GoldRush not configured' });
  try {
    const txs = await goldRush.getTransactions(req.params.address, parseInt(req.query.limit || '20'));
    res.json({ address: req.params.address, transactions: txs || [], source: 'goldrush' });
  } catch (e) { res.status(500).json({ error: 'transactions_failed', message: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════
// CREDIT SYSTEM
// ═══════════════════════════════════════════════════════════════════
app.get('/api/credits/:wallet', (req, res) => {
  res.json(credits.getBalance(req.params.wallet));
});

app.post('/api/credits/deposit', async (req, res) => {
  const { txSignature, wallet } = req.body;
  if (!txSignature || !wallet) return res.status(400).json({ ok: false, error: 'txSignature and wallet required' });
  const result = await credits.verifyDeposit(txSignature, wallet);
  try { fs.writeFileSync('credits-state.json', JSON.stringify(credits.export())); } catch {}
  res.json(result);
});

// Unified scan endpoint — free tier OR credits
app.post('/api/scan', async (req, res) => {
  const { token, wallet, fingerprint } = req.body;
  if (!token) return res.status(400).json({ error: 'token address required' });

  let billingType = 'free';
  let billingInfo = {};
  let refundOnFail = false;

  if (wallet) {
    const bal = credits.getBalance(wallet);
    if (bal.balance >= SCAN_COST) {
      const deduct = credits.deductScan(wallet);
      if (!deduct.ok) return res.status(402).json({ error: 'insufficient_balance', ...deduct, depositAddress: OWNER_WALLET });
      billingType = 'credits';
      billingInfo = { balance: deduct.balance, scansRemaining: deduct.scansRemaining, cost: SCAN_COST };
      refundOnFail = true;
    } else {
      const fp = fingerprint || wallet;
      const user = getOrCreateUser(fp);
      const today = new Date().toDateString();
      if (user.lastReset !== today) { user.scansToday = 0; user.lastReset = today; }
      const daysSince = Math.floor((Date.now() - user.firstSeen) / 86400000);
      if (daysSince >= FREE_TRIAL_DAYS || user.scansToday >= FREE_SCANS_PER_DAY) {
        return res.status(402).json({
          error: 'deposit_required', balance: 0, depositAddress: OWNER_WALLET, scanCost: SCAN_COST,
          message: `Deposit USDC to ${OWNER_WALLET}. $1 = 100 scans.`,
        });
      }
      user.scansToday++; user.totalScans++;
      billingType = 'free_trial';
      billingInfo = { scansRemaining: FREE_SCANS_PER_DAY - user.scansToday };
    }
  } else {
    const fp = fingerprint || 'anonymous';
    const user = getOrCreateUser(fp);
    const today = new Date().toDateString();
    if (user.lastReset !== today) { user.scansToday = 0; user.lastReset = today; }
    const daysSince = Math.floor((Date.now() - user.firstSeen) / 86400000);
    if (daysSince >= FREE_TRIAL_DAYS || user.scansToday >= FREE_SCANS_PER_DAY) {
      return res.status(402).json({
        error: 'connect_wallet', depositAddress: OWNER_WALLET, scanCost: SCAN_COST,
        message: 'Connect Phantom wallet and deposit USDC to continue.',
      });
    }
    user.scansToday++; user.totalScans++;
    billingType = 'free_trial';
    billingInfo = { scansRemaining: FREE_SCANS_PER_DAY - user.scansToday };
  }

  try {
    const result = await scoreTok(token);
    res.json({ ...result, billing: { type: billingType, ...billingInfo } });
  } catch (e) {
    if (refundOnFail && wallet) {
      const acc = credits.getAccount(wallet);
      acc.balance = Math.round((acc.balance + SCAN_COST) * 100) / 100;
    }
    res.status(500).json({ error: 'scan_failed', message: e.message });
  }
});

app.post('/api/scan/batch', async (req, res) => {
  const { tokens } = req.body;
  if (!tokens?.length) return res.status(400).json({ error: 'tokens array required' });
  if (tokens.length > 20) return res.status(400).json({ error: 'max 20 tokens per batch' });

  const results = await Promise.allSettled(tokens.map(t => scoreTok(t)));
  res.json({
    results: results.map((r, i) => ({
      token: tokens[i],
      ...(r.status === 'fulfilled' ? r.value : { error: r.reason?.message }),
    })),
  });
});

app.get('/api/status/:fingerprint', (req, res) => {
  const user = userState.get(req.params.fingerprint);
  if (!user) return res.json({ isNew: true, freeScansLeft: FREE_SCANS_PER_DAY, trialDaysLeft: FREE_TRIAL_DAYS });
  const daysSince = Math.floor((Date.now() - user.firstSeen) / 86400000);
  const today = new Date().toDateString();
  const scansToday = user.lastReset === today ? user.scansToday : 0;
  res.json({
    isNew: false,
    freeScansLeft: Math.max(0, FREE_SCANS_PER_DAY - scansToday),
    trialDaysLeft: Math.max(0, FREE_TRIAL_DAYS - daysSince),
    trialActive: daysSince < FREE_TRIAL_DAYS,
    totalScans: user.totalScans,
  });
});

// ═══════════════════════════════════════════════════════════════════
// SCORING ENGINE
// ═══════════════════════════════════════════════════════════════════
async function scoreTok(mintAddress) {
  const cached = scanCache.get(mintAddress);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.result;

  const start = Date.now();
  const [rugcheckResult, rpcResult, goldRushResult] = await Promise.allSettled([
    (async () => {
      const rcRes = await fetch(`${RUGCHECK_API}/tokens/${mintAddress}/report/summary`, {
        signal: AbortSignal.timeout(6000),
      });
      return rcRes.ok ? rcRes.json() : null;
    })(),
    getRPCData(mintAddress),
    goldRush ? goldRush.enhanceTokenScore(mintAddress, 50) : null,
  ]);

  const rugcheckData = rugcheckResult.status === 'fulfilled' ? rugcheckResult.value : null;
  const rpcData = rpcResult.status === 'fulfilled' ? rpcResult.value : {};
  const grData = goldRushResult.status === 'fulfilled' ? goldRushResult.value : null;

  const result = buildScore(mintAddress, rugcheckData, rpcData, Date.now() - start);

  if (grData && grData.adjustment !== 0) {
    result.score = Math.max(0, Math.min(100, result.score + grData.adjustment));
    result.tier = result.score >= 70 ? 'safe' : result.score >= 50 ? 'caution' : result.score >= 30 ? 'warning' : 'danger';
    result.verdict = result.score >= 70 ? 'Low Risk' : result.score >= 50 ? 'Moderate' : result.score >= 30 ? 'High Risk' : 'Extreme Risk';
    result.goldrushInsights = grData.insights;
    result.sources.goldrush = true;
  }

  scanCache.set(mintAddress, { result, timestamp: Date.now() });
  return result;
}

async function getRPCData(mintAddress) {
  const mint = new PublicKey(mintAddress);
  const [accountInfo, largestAccounts, supply] = await Promise.allSettled([
    connection.getParsedAccountInfo(mint),
    connection.getTokenLargestAccounts(mint),
    connection.getTokenSupply(mint),
  ]);

  const parsed = accountInfo.status === 'fulfilled'
    ? accountInfo.value?.value?.data?.parsed?.info : null;
  const holders = largestAccounts.status === 'fulfilled'
    ? largestAccounts.value?.value || [] : [];
  const totalSupply = supply.status === 'fulfilled'
    ? parseFloat(supply.value?.value?.uiAmount || 0) : 0;

  let topHolderPct = 0, top5Pct = 0;
  if (holders.length > 0 && totalSupply > 0) {
    topHolderPct = (parseFloat(holders[0]?.uiAmount || 0) / totalSupply) * 100;
    top5Pct = holders.slice(0, 5).reduce((s, h) => s + parseFloat(h.uiAmount || 0), 0) / totalSupply * 100;
  }

  let ageHours = 0;
  try {
    const sigs = await connection.getSignaturesForAddress(mint, { limit: 1 });
    if (sigs.length > 0 && sigs[0].blockTime) {
      ageHours = Math.floor((Date.now() / 1000 - sigs[0].blockTime) / 3600);
    }
  } catch {}

  return {
    mintAuthority: parsed?.mintAuthority || null,
    freezeAuthority: parsed?.freezeAuthority || null,
    totalSupply,
    topHolderPct: Math.round(topHolderPct * 10) / 10,
    top5Pct: Math.round(top5Pct * 10) / 10,
    holderCount: holders.length,
    ageHours,
  };
}

function buildScore(address, rc, rpc, latencyMs) {
  let score = rc?.score_normalised != null ? Math.round(rc.score_normalised * 10) : 50;

  const mintAuthActive = rpc.mintAuthority != null && rpc.mintAuthority !== '';
  if (mintAuthActive) score -= 15;
  else if (rpc.mintAuthority === null) score += 5;

  const freezeAuthActive = rpc.freezeAuthority != null && rpc.freezeAuthority !== '';
  if (freezeAuthActive) score -= 10;
  else if (rpc.freezeAuthority === null) score += 3;

  const lpLockedPct = rc?.lpLockedPct || 0;
  if (lpLockedPct > 80) score += 5;
  else if (lpLockedPct < 5) score -= 5;

  const topHolderPct = rpc.topHolderPct || 0;
  if (topHolderPct > 50) score -= 10;
  else if (topHolderPct > 30) score -= 5;
  else if (topHolderPct < 10) score += 3;

  const devWalletPct = rpc.top5Pct > 50 ? Math.round(rpc.top5Pct - 40) : 5;
  const isHoneypot = rc?.risks?.some(r => r.name?.toLowerCase().includes('honeypot')) ?? false;
  if (isHoneypot) score -= 30;
  const hasFreezable = rc?.risks?.some(r => r.name?.toLowerCase().includes('freeze')) ?? false;
  if (hasFreezable) score -= 5;

  const ageHours = rpc.ageHours || 0;
  if (ageHours > 168) score += 3;
  else if (ageHours < 24) score -= 5;

  score = Math.max(0, Math.min(100, score));
  const tier = score >= 70 ? 'safe' : score >= 50 ? 'caution' : score >= 30 ? 'warning' : 'danger';

  return {
    score, tier,
    verdict: score >= 70 ? 'Low Risk' : score >= 50 ? 'Moderate' : score >= 30 ? 'High Risk' : 'Extreme Risk',
    address,
    checks: {
      mintAuth:   { pass: !mintAuthActive,            label: 'Mint Authority',   value: mintAuthActive ? 'Active' : 'Revoked' },
      freezeAuth: { pass: !freezeAuthActive,          label: 'Freeze Authority', value: freezeAuthActive ? 'Active' : 'Revoked' },
      lpLock:     { pass: lpLockedPct > 50,           label: 'LP Locked',        value: lpLockedPct > 0 ? Math.round(lpLockedPct) + '%' : 'Unknown' },
      topHolder:  { pass: topHolderPct < 25,
                    warn: topHolderPct >= 25 && topHolderPct < 40,
                    label: 'Top Holder',      value: Math.round(topHolderPct) + '%' },
      devWallet:  { pass: devWalletPct < 10,
                    warn: devWalletPct >= 10 && devWalletPct < 20,
                    label: 'Dev Wallet',      value: Math.round(devWalletPct) + '%' },
      honeypot:   { pass: !isHoneypot,                label: 'Honeypot',         value: isHoneypot ? 'Detected' : 'Clean' },
      risks:      { pass: (rc?.risks?.length || 0) < 3, label: 'Risk Flags',      value: (rc?.risks?.length || 0) + ' found' },
      age:        { pass: ageHours > 72,
                    warn: ageHours >= 24 && ageHours < 72,
                    label: 'Token Age',
                    value: ageHours > 48 ? Math.floor(ageHours / 24) + 'd' : ageHours + 'h' },
    },
    rugcheckScore: rc?.score_normalised ?? null,
    riskFlags: (rc?.risks || []).map(r => r.name),
    sources: { rugcheck: !!rc, rpc: Object.keys(rpc).length > 0 },
    meta: { latencyMs, source: rc ? 'rugcheck+rpc' : 'rpc-only', timestamp: Date.now() },
  };
}

// ═══════════════════════════════════════════════════════════════════
// LI.FI PROXY — always attaches integrator header
// ═══════════════════════════════════════════════════════════════════
function lifiHeaders() {
  const h = { 'Content-Type': 'application/json', 'x-lifi-integrator': LIFI_INTEGRATOR };
  if (LIFI_API_KEY) h['x-lifi-api-key'] = LIFI_API_KEY;
  return h;
}

/**
 * Generic proxy — lets the extension call any LI.FI endpoint through a
 * CORS-safe channel. Used as fallback when direct calls are blocked.
 *
 * POST body: { path, method, query?, body? }
 */
app.post('/api/lifi/proxy', async (req, res) => {
  try {
    const { path, method = 'GET', query, body } = req.body || {};
    if (!path || typeof path !== 'string' || !path.startsWith('/')) {
      return res.status(400).json({ error: 'path must start with /' });
    }
    const url = `${LIFI_API}${path}${query ? '?' + new URLSearchParams(query) : ''}`;
    const init = { method, headers: lifiHeaders(), signal: AbortSignal.timeout(30000) };
    if (body && method !== 'GET') init.body = JSON.stringify(injectIntegrator(body));
    const lifiRes = await fetch(url, init);
    const data = await lifiRes.json().catch(() => ({}));
    res.status(lifiRes.status).json(data);
  } catch (e) {
    res.status(500).json({ error: 'lifi_proxy_failed', message: e.message });
  }
});

// Direct named endpoints (kept for back-compat and clarity)
app.post('/api/lifi/routes', async (req, res) => {
  try {
    const lifiRes = await fetch(`${LIFI_API}/advanced/routes`, {
      method: 'POST',
      headers: lifiHeaders(),
      body: JSON.stringify(injectIntegrator(req.body)),
      signal: AbortSignal.timeout(30000),
    });
    const data = await lifiRes.json();
    res.status(lifiRes.status).json(data);
  } catch (e) { res.status(500).json({ error: 'lifi_routes_failed', message: e.message }); }
});

app.post('/api/lifi/step-transaction', async (req, res) => {
  try {
    const lifiRes = await fetch(`${LIFI_API}/advanced/stepTransaction`, {
      method: 'POST',
      headers: lifiHeaders(),
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(30000),
    });
    const data = await lifiRes.json();
    res.status(lifiRes.status).json(data);
  } catch (e) { res.status(500).json({ error: 'lifi_step_tx_failed', message: e.message }); }
});

app.get('/api/lifi/quote', async (req, res) => {
  try {
    const params = new URLSearchParams({ ...req.query, integrator: LIFI_INTEGRATOR });
    const lifiRes = await fetch(`${LIFI_API}/quote?${params}`, {
      headers: lifiHeaders(),
      signal: AbortSignal.timeout(20000),
    });
    const data = await lifiRes.json();
    res.status(lifiRes.status).json(data);
  } catch (e) { res.status(500).json({ error: 'lifi_quote_failed', message: e.message }); }
});

app.get('/api/lifi/status', async (req, res) => {
  try {
    const params = new URLSearchParams(req.query);
    const lifiRes = await fetch(`${LIFI_API}/status?${params}`, {
      headers: lifiHeaders(),
      signal: AbortSignal.timeout(15000),
    });
    const data = await lifiRes.json();
    res.status(lifiRes.status).json(data);
  } catch (e) { res.status(500).json({ error: 'lifi_status_failed', message: e.message }); }
});

app.get('/api/lifi/chains', async (req, res) => {
  try {
    const lifiRes = await fetch(`${LIFI_API}/chains`, {
      headers: lifiHeaders(),
      signal: AbortSignal.timeout(10000),
    });
    res.json(await lifiRes.json());
  } catch (e) { res.status(500).json({ error: 'lifi_chains_failed', message: e.message }); }
});

app.get('/api/lifi/tokens', async (req, res) => {
  try {
    const params = new URLSearchParams(req.query);
    const lifiRes = await fetch(`${LIFI_API}/tokens?${params}`, {
      headers: lifiHeaders(),
      signal: AbortSignal.timeout(15000),
    });
    res.json(await lifiRes.json());
  } catch (e) { res.status(500).json({ error: 'lifi_tokens_failed', message: e.message }); }
});

app.get('/api/lifi/token', async (req, res) => {
  try {
    const params = new URLSearchParams(req.query);
    const lifiRes = await fetch(`${LIFI_API}/token?${params}`, {
      headers: lifiHeaders(),
      signal: AbortSignal.timeout(10000),
    });
    res.json(await lifiRes.json());
  } catch (e) { res.status(500).json({ error: 'lifi_token_failed', message: e.message }); }
});

app.get('/api/lifi/tools', async (req, res) => {
  try {
    const lifiRes = await fetch(`${LIFI_API}/tools`, {
      headers: lifiHeaders(),
      signal: AbortSignal.timeout(10000),
    });
    res.json(await lifiRes.json());
  } catch (e) { res.status(500).json({ error: 'lifi_tools_failed', message: e.message }); }
});

app.get('/api/lifi/connections', async (req, res) => {
  try {
    const params = new URLSearchParams(req.query);
    const lifiRes = await fetch(`${LIFI_API}/connections?${params}`, {
      headers: lifiHeaders(),
      signal: AbortSignal.timeout(15000),
    });
    res.json(await lifiRes.json());
  } catch (e) { res.status(500).json({ error: 'lifi_connections_failed', message: e.message }); }
});

/**
 * One-shot endpoint — scan the token AND (if safe) return a ready-to-execute
 * LI.FI route. Used by external agents / partner integrations.
 */
app.post('/api/scan-and-swap', async (req, res) => {
  const { token, fromChainId, fromToken, fromAmount, fromAddress, toAddress } = req.body || {};
  if (!token) return res.status(400).json({ error: 'token required' });

  try {
    const score = await scoreTok(token);
    if (score.score < 30) {
      return res.json({
        ...score,
        swap: { blocked: true, reason: `Token scored ${score.score}/100 — too risky to swap` },
      });
    }
    let swap = null;
    if (fromChainId && fromToken && fromAmount) {
      const routeRes = await fetch(`${LIFI_API}/advanced/routes`, {
        method: 'POST',
        headers: lifiHeaders(),
        body: JSON.stringify(injectIntegrator({
          fromChainId: parseInt(fromChainId),
          toChainId: SOLANA_CHAIN_ID,
          fromTokenAddress: fromToken,
          toTokenAddress: token,
          fromAmount: String(fromAmount),
          fromAddress,
          toAddress,
          options: { slippage: 0.03, order: 'RECOMMENDED' },
        })),
        signal: AbortSignal.timeout(25000),
      });
      swap = await routeRes.json();
    }
    res.json({ ...score, swap });
  } catch (e) {
    res.status(500).json({ error: 'scan_swap_failed', message: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════
// AI AGENT ENDPOINTS
// ═══════════════════════════════════════════════════════════════════
/**
 * POST /api/ai/buy-safe
 *
 * One-call endpoint for AI agents that want to buy a token safely.
 *   body: { token, fromChainId, fromToken, fromAmount, fromAddress, toAddress, maxRiskScore? }
 *
 *   Returns:
 *     if token too risky → { blocked: true, score, reason }
 *     otherwise          → { blocked: false, score, route, steps[] }
 *
 *   The agent then:
 *     1. Calls GET stepTransaction for each step (or POST /api/lifi/step-transaction)
 *     2. Signs + submits
 *     3. Polls /api/lifi/status until DONE
 */
app.post('/api/ai/buy-safe', async (req, res) => {
  const {
    token, fromChainId, fromToken, fromAmount, fromAddress, toAddress,
    maxRiskScoreAllowed = 50, // blocks anything below this
  } = req.body || {};
  if (!token || !fromChainId || !fromToken || !fromAmount) {
    return res.status(400).json({ error: 'token, fromChainId, fromToken, fromAmount required' });
  }

  try {
    const score = await scoreTok(token);
    if (score.score < maxRiskScoreAllowed) {
      return res.json({
        blocked: true,
        score: score.score,
        tier: score.tier,
        verdict: score.verdict,
        checks: score.checks,
        reason: `Token scored ${score.score}/100 (threshold ${maxRiskScoreAllowed}).`,
      });
    }
    const routeRes = await fetch(`${LIFI_API}/advanced/routes`, {
      method: 'POST',
      headers: lifiHeaders(),
      body: JSON.stringify(injectIntegrator({
        fromChainId: parseInt(fromChainId),
        toChainId: SOLANA_CHAIN_ID,
        fromTokenAddress: fromToken,
        toTokenAddress: token,
        fromAmount: String(fromAmount),
        fromAddress, toAddress,
        options: { slippage: 0.03, order: 'RECOMMENDED' },
      })),
      signal: AbortSignal.timeout(25000),
    });
    const data = await routeRes.json();
    const route = data.routes?.[0];
    if (!route) return res.json({ blocked: true, score: score.score, reason: 'No LI.FI route available' });

    res.json({
      blocked: false,
      score: score.score,
      tier: score.tier,
      verdict: score.verdict,
      route: {
        id: route.id,
        fromAmount: route.fromAmount,
        toAmount: route.toAmount,
        toAmountMin: route.toAmountMin,
        gasCostUSD: route.gasCostUSD,
      },
      steps: (route.steps || []).map(s => ({
        tool: s.tool,
        toolName: s.toolDetails?.name,
        type: s.type,
        estimateSeconds: s.estimate?.executionDuration,
        fromChainId: s.action?.fromChainId,
        toChainId: s.action?.toChainId,
      })),
      fullRoute: route, // send full blob so agent can call stepTransaction
    });
  } catch (e) {
    res.status(500).json({ error: 'ai_buy_safe_failed', message: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════
function injectIntegrator(body) {
  if (!body || typeof body !== 'object') return body;
  return {
    ...body,
    options: {
      ...(body.options || {}),
      integrator: body.options?.integrator || LIFI_INTEGRATOR,
    },
  };
}

function getOrCreateUser(fp) {
  if (!userState.has(fp)) {
    userState.set(fp, {
      firstSeen: Date.now(),
      scansToday: 0,
      lastReset: new Date().toDateString(),
      totalScans: 0,
    });
  }
  return userState.get(fp);
}

// ═══════════════════════════════════════════════════════════════════
// Start
// ═══════════════════════════════════════════════════════════════════
app.listen(PORT, () => {
  console.log(`\n⛨ SHIELD API live on port ${PORT}`);
  console.log(`  Owner wallet: ${OWNER_WALLET}`);
  console.log(`  RPC:          ${ALCHEMY_RPC.slice(0, 40)}…`);
  console.log(`  GoldRush:     ${goldRush ? 'enabled' : 'disabled'}`);
  console.log(`  LI.FI:        integrator="${LIFI_INTEGRATOR}"${LIFI_API_KEY ? ' (with API key)' : ''}`);
  console.log(`  Free tier:    ${FREE_SCANS_PER_DAY}/day for ${FREE_TRIAL_DAYS} days`);
  console.log(`  Paid:         $0.01 USDC/scan\n`);
});
