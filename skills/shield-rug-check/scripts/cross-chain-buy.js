#!/usr/bin/env node
/**
 * shield-cross-chain-buy — an AI-agent skill for Solana token buying from any chain.
 *
 *   Flow:
 *     1. Shield scans the destination token (block if score < 30)
 *     2. LI.FI finds the optimal route across 20+ bridges / 60+ chains
 *     3. Agent signs the transaction with its wallet
 *     4. Poll LI.FI /status until bridge completes
 *
 *   Usage:
 *     node cross-chain-buy.js <toTokenMint> <fromChainId> <fromTokenAddress> <amountHuman> [--wallet=0x..|<sol>] [--threshold=50] [--execute]
 *
 *   Examples:
 *
 *     # Dry run — just get scan + quote
 *     node cross-chain-buy.js DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 \
 *         8453 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 25
 *
 *     # Live execute (requires EVM_PRIVATE_KEY in env for source chain signing)
 *     EVM_PRIVATE_KEY=0x... SOLANA_ADDRESS=<sol> \
 *     node cross-chain-buy.js DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 \
 *         8453 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 25 --execute
 *
 *   Env:
 *     SHIELD_API           default https://shield-api.onrender.com
 *     EVM_PRIVATE_KEY      required for --execute when source chain is EVM
 *     EVM_RPC_URL          default public RPC for source chain (best-effort)
 *     SOLANA_ADDRESS       destination wallet on Solana (must be set)
 *     LIFI_INTEGRATOR      default 'shield-agent-skill'
 *
 *   This script is deliberately dependency-light. For --execute with EVM source
 *   chains it uses `ethers`, which most agent environments already have. Solana
 *   source chains are out of scope for node CLI signing — use the browser flow.
 */

const SHIELD_API = process.env.SHIELD_API || 'https://shield-api.onrender.com';
const LIFI_API = 'https://li.quest/v1';
const SOLANA_CHAIN_ID = 1151111081099710;
const INTEGRATOR = process.env.LIFI_INTEGRATOR || 'shield-agent-skill';

function parseArgs() {
  const args = process.argv.slice(2);
  if (args.length < 4) {
    console.error('Usage: cross-chain-buy.js <toTokenMint> <fromChainId> <fromTokenAddress> <amountHuman> [--wallet=] [--threshold=50] [--execute]');
    process.exit(1);
  }
  const [toToken, fromChainId, fromToken, amountHuman, ...rest] = args;
  const flags = {};
  for (const r of rest) {
    const [k, v] = r.replace(/^--/, '').split('=');
    flags[k] = v === undefined ? true : v;
  }
  return { toToken, fromChainId: parseInt(fromChainId), fromToken, amountHuman: parseFloat(amountHuman), flags };
}

function hdrs() {
  const h = { 'Content-Type': 'application/json', 'x-lifi-integrator': INTEGRATOR };
  if (process.env.LIFI_API_KEY) h['x-lifi-api-key'] = process.env.LIFI_API_KEY;
  return h;
}

async function shieldScan(token) {
  const r = await fetch(`${SHIELD_API}/api/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, fingerprint: 'agent_' + Date.now() }),
  });
  if (!r.ok) throw new Error(`Shield scan failed: HTTP ${r.status}`);
  return r.json();
}

async function getTokenMeta(chainId, address) {
  try {
    const r = await fetch(`${LIFI_API}/token?chain=${chainId}&token=${encodeURIComponent(address)}`, { headers: hdrs() });
    if (!r.ok) return null;
    return r.json();
  } catch { return null; }
}

async function getRoutes({ fromChainId, fromToken, toChainId, toToken, fromAmount, fromAddress, toAddress }) {
  const body = {
    fromChainId, toChainId, fromTokenAddress: fromToken, toTokenAddress: toToken,
    fromAmount, fromAddress, toAddress,
    options: { slippage: 0.03, order: 'RECOMMENDED', integrator: INTEGRATOR, allowSwitchChain: true },
  };
  const r = await fetch(`${LIFI_API}/advanced/routes`, {
    method: 'POST', headers: hdrs(), body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`LI.FI routes failed: HTTP ${r.status}`);
  return r.json();
}

async function getStepTransaction(step) {
  const r = await fetch(`${LIFI_API}/advanced/stepTransaction`, {
    method: 'POST', headers: hdrs(), body: JSON.stringify(step),
  });
  if (!r.ok) throw new Error(`LI.FI stepTransaction failed: HTTP ${r.status}`);
  return r.json();
}

async function getStatus({ txHash, bridge, fromChain, toChain }) {
  const params = new URLSearchParams({ txHash, fromChain: String(fromChain), toChain: String(toChain) });
  if (bridge) params.set('bridge', bridge);
  const r = await fetch(`${LIFI_API}/status?${params}`, { headers: hdrs() });
  if (!r.ok) throw new Error(`LI.FI status failed: HTTP ${r.status}`);
  return r.json();
}

function toBaseUnits(amount, decimals) {
  const [intPart, frac = ''] = String(amount).split('.');
  const padded = (frac + '0'.repeat(decimals)).slice(0, decimals);
  return (intPart + padded).replace(/^0+/, '') || '0';
}

function tierEmoji(score) {
  if (score >= 70) return '✅ SAFE';
  if (score >= 50) return '⚠️  MODERATE';
  if (score >= 30) return '⚠️  HIGH RISK';
  return '🛑 BLOCKED';
}

async function main() {
  const { toToken, fromChainId, fromToken, amountHuman, flags } = parseArgs();
  const threshold = parseInt(flags.threshold || '50');
  const walletEVM = flags.wallet || process.env.EVM_ADDRESS || null;
  const walletSOL = process.env.SOLANA_ADDRESS || null;

  console.log('\n⛨ SHIELD × LI.FI — Cross-Chain Safe Buy');
  console.log('─'.repeat(60));
  console.log(`  Token (Solana): ${toToken}`);
  console.log(`  From chain:     ${fromChainId}`);
  console.log(`  From token:     ${fromToken}`);
  console.log(`  Amount:         ${amountHuman}`);
  console.log(`  Risk threshold: ${threshold}`);
  console.log(`  Execute:        ${flags.execute ? 'YES' : 'no (dry run)'}`);
  console.log('─'.repeat(60));

  // 1. Shield scan
  console.log('\n[1/4] Shield scanning target token…');
  const scan = await shieldScan(toToken);
  console.log(`       Score: ${scan.score}/100 — ${tierEmoji(scan.score)} (${scan.verdict})`);
  if (scan.checks) {
    for (const [, c] of Object.entries(scan.checks)) {
      const mark = c.pass ? '✓' : (c.warn ? '!' : '✗');
      console.log(`         ${mark} ${c.label}: ${c.value}`);
    }
  }
  if (scan.score < threshold) {
    console.log(`\n🛑 BLOCKED — score ${scan.score} < threshold ${threshold}. Aborting.`);
    process.exit(2);
  }

  // 2. Get from-token decimals
  console.log('\n[2/4] Fetching source-token metadata…');
  const fromMeta = await getTokenMeta(fromChainId, fromToken);
  const fromDecimals = fromMeta?.decimals ?? 6;
  const fromSymbol = fromMeta?.symbol || fromToken.slice(0, 6);
  const fromAmount = toBaseUnits(amountHuman, fromDecimals);
  console.log(`       ${fromSymbol} (${fromDecimals} decimals) → ${fromAmount} base units`);

  // 3. Get route
  console.log('\n[3/4] Requesting LI.FI routes…');
  const routesRes = await getRoutes({
    fromChainId, fromToken, toChainId: SOLANA_CHAIN_ID, toToken, fromAmount,
    fromAddress: walletEVM, toAddress: walletSOL,
  });
  const route = routesRes.routes?.[0];
  if (!route) {
    console.error('       ❌ No routes available');
    process.exit(3);
  }
  const steps = route.steps || [];
  const toDecimals = route.toToken?.decimals ?? 9;
  const toSymbol = route.toToken?.symbol || '?';
  const receive = parseFloat(route.toAmountMin || route.toAmount || '0') / 10 ** toDecimals;
  const duration = steps.reduce((t, s) => t + (s.estimate?.executionDuration || 0), 0);
  const toolChain = steps.map(s => s.toolDetails?.name || s.tool).join(' → ');
  const gasUSD = parseFloat(route.gasCostUSD || 0) ||
    steps.reduce((t, s) => t + parseFloat(s.estimate?.gasCosts?.[0]?.amountUSD || 0), 0);

  console.log(`       Route:   ${toolChain}`);
  console.log(`       Receive: ${receive.toLocaleString(undefined, { maximumFractionDigits: 6 })} ${toSymbol}`);
  console.log(`       Time:    ~${Math.ceil(duration / 60)}m`);
  console.log(`       Gas:     ~$${gasUSD.toFixed(2)}`);
  console.log(`       Steps:   ${steps.length}`);

  if (!flags.execute) {
    console.log('\n[4/4] Dry run complete. Add --execute to sign + send.');
    return;
  }

  // 4. Execute — EVM source only for CLI (Solana source needs browser Phantom)
  if (fromChainId === SOLANA_CHAIN_ID) {
    console.error('\n❌ Solana source chain is not supported in CLI execute mode. Use the Shield Chrome extension instead.');
    process.exit(4);
  }

  let ethers;
  try { ethers = require('ethers'); }
  catch {
    console.error('\n❌ `ethers` not installed. Run: npm i ethers');
    process.exit(5);
  }

  const PK = process.env.EVM_PRIVATE_KEY;
  if (!PK) {
    console.error('\n❌ EVM_PRIVATE_KEY env var required for --execute on EVM source chains');
    process.exit(6);
  }
  const rpc = process.env.EVM_RPC_URL || defaultEvmRpc(fromChainId);
  const provider = new ethers.JsonRpcProvider(rpc);
  const signer = new ethers.Wallet(PK, provider);
  console.log(`\n[4/4] Executing with ${signer.address} on chain ${fromChainId}…`);

  const txHashes = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const tool = step.toolDetails?.name || step.tool;
    console.log(`\n       Step ${i + 1}/${steps.length}: ${tool}`);

    // Inject addresses so stepTransaction builds a real tx
    const s = {
      ...step,
      action: {
        ...step.action,
        fromAddress: step.action?.fromAddress || signer.address,
        toAddress:   step.action?.toAddress   || walletSOL,
      },
    };
    const stepTx = await getStepTransaction(s);
    const txReq = stepTx.transactionRequest;
    if (!txReq) throw new Error(`No transactionRequest for step ${i + 1}`);

    // Send
    const sent = await signer.sendTransaction({
      to: txReq.to,
      data: txReq.data,
      value: txReq.value || '0x0',
      gasLimit: txReq.gasLimit ? BigInt(txReq.gasLimit) : undefined,
    });
    console.log(`         tx: ${sent.hash}`);
    await sent.wait();
    console.log(`         confirmed on source chain`);
    txHashes.push(sent.hash);

    // Poll LI.FI status
    process.stdout.write(`         bridging: `);
    const start = Date.now();
    let status;
    while (Date.now() - start < 10 * 60 * 1000) {
      try {
        const r = await getStatus({
          txHash: sent.hash, bridge: step.tool,
          fromChain: step.action?.fromChainId, toChain: step.action?.toChainId,
        });
        status = r;
        process.stdout.write(`${r.status} `);
        if (r.status === 'DONE' || r.status === 'FAILED') break;
      } catch (e) { process.stdout.write(`. `); }
      await new Promise(r => setTimeout(r, 5000));
    }
    console.log('');
    if (status?.status !== 'DONE') {
      console.error(`         ❌ Bridge ${status?.status || 'timed out'}`);
      process.exit(7);
    }
    console.log(`         ✓ destination tx: ${status.receiving?.txHash || '(same tx)'}`);
  }

  console.log('\n🎉 Swap complete! Token delivered on Solana.');
  console.log('   Source tx hashes:', txHashes.join(', '));
}

function defaultEvmRpc(chainId) {
  const map = {
    1:     'https://eth.llamarpc.com',
    42161: 'https://arb1.arbitrum.io/rpc',
    8453:  'https://mainnet.base.org',
    10:    'https://mainnet.optimism.io',
    137:   'https://polygon-rpc.com',
    56:    'https://bsc-dataseed.binance.org',
  };
  return map[chainId] || null;
}

main().catch((e) => { console.error('\n❌ Fatal:', e.message); process.exit(1); });
