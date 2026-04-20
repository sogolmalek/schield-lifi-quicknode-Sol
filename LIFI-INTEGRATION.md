# Shield × LI.FI — Integration Guide

> For LI.FI hackathon judges. How Shield integrates LI.FI, where the code lives,
> and how to verify the integration is real.

---

## TL;DR

Shield is a Chrome extension that scores every Solana token you see on the web
for rug-pull risk. **LI.FI is the execution layer**: once a token clears Shield's
security check, one click opens a cross-chain swap flow that lets users buy
that token from any of 60+ chains via any of 20+ bridges — without ever leaving
the page they're on.

**The novel piece**: Shield is the first cross-chain swap that *refuses to
execute* when the destination token fails a rug check. Score below 30 → the
LI.FI modal never opens. The user sees a blocked screen instead.

---

## Integration surface

| LI.FI endpoint           | Where Shield uses it                                    | Purpose                               |
|--------------------------|----------------------------------------------------------|---------------------------------------|
| `POST /v1/advanced/routes`        | `extension/src/lifi.js::getRoutes`            | Get optimal cross-chain path          |
| `POST /v1/advanced/stepTransaction` | `extension/src/lifi.js::getStepTransaction`  | Build signable tx for each step       |
| `GET /v1/status`                   | `extension/src/lifi.js::getStatus`           | Poll bridge status until DONE         |
| `GET /v1/token`                    | `skills/.../cross-chain-buy.js::getTokenMeta` | Resolve source token decimals         |
| `GET /v1/connections` (proxied)    | `backend/server.js::/api/lifi/connections`    | Available source→Solana paths         |
| `GET /v1/tools` (proxied)          | `backend/server.js::/api/lifi/tools`          | Bridge + exchange catalog             |
| `GET /v1/chains` (proxied)         | `backend/server.js::/api/lifi/chains`         | Chain list for UI selector            |

**Integrator ID**: every request includes `x-lifi-integrator: shield-extension`
(extension direct) or `shield-agent-skill` (AI agent CLI). Attaches volume to
Shield on the LI.FI partner dashboard.

---

## File map

```
extension/src/
├── lifi.js              ← LI.FI orchestration: routes → stepTx → sign → status
├── lifi-bridge.js       ← MAIN-world wallet bridge (Phantom, MetaMask)
├── content.js           ← "Buy Safe via LI.FI" button wiring
├── lifi.css             ← Swap modal + progress tracker styles
└── vendor/
    └── solana-web3.min.js  ← Vendored @solana/web3.js for VersionedTransaction

backend/
└── server.js            ← /api/lifi/* proxy (CORS-safe, integrator ID attached)

skills/shield-rug-check/scripts/
├── scan.js              ← Shield-only CLI (existed in v1)
└── cross-chain-buy.js   ← v2: Shield-scan → LI.FI route → sign → status (CLI)
```

---

## User flow (Chrome extension)

```
  1. User browses DEXScreener / Solscan / Twitter
  2. Shield's content script detects a Solana token address
  3. Backend scans:  RugCheck + RPC  →  score + tier
  4. Badge injected inline (green / yellow / red)
  5. Hover → tooltip with 8 checks
  6. Click "Buy Safe via LI.FI"
       ├── score < 30 → blocked modal (LI.FI never called)
       └── score ≥ 30 → swap modal opens
  7. User picks source chain (Ethereum / Arbitrum / Base / ... / Solana)
  8. User picks pay-with token (USDC or native)
  9. User enters amount
 10. "Get Quote" → POST /v1/advanced/routes
      → best route + up to 3 alternates displayed (tool-chain, time, gas)
 11. "Connect wallet & swap"
      → bridge connects Phantom or MetaMask in MAIN world
      → chain switch if needed (eth_chainId / wallet_switchEthereumChain)
 12. For each step in route.steps:
       a. POST /v1/advanced/stepTransaction
       b. Sign:
          - EVM  → eth_sendTransaction
          - SOL  → VersionedTransaction.deserialize → signAndSendTransaction
       c. Poll GET /v1/status  { txHash, bridge, fromChain, toChain }
          → update progress row until DONE/FAILED
 13. Success → explorer links for every tx, both source and destination chains
```

---

## How to verify the integration is real

### 1. Check the integrator header is on every call

```bash
curl -s http://localhost:3001/
# → "lifi":{"integrator":"shield-extension","hasApiKey":false,"chains":"60+","bridges":"20+"}
```

### 2. Hit the live LI.FI routes endpoint through Shield's proxy

```bash
curl -s -X POST http://localhost:3001/api/lifi/routes \
  -H "Content-Type: application/json" \
  -d '{
    "fromChainId": 8453,
    "toChainId": 1151111081099710,
    "fromTokenAddress": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "toTokenAddress": "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    "fromAmount": "10000000"
  }' | jq '.routes[0].steps[].toolDetails.name'
# → "Mayan"   (or Allbridge, deBridge, etc.)
```

### 3. Exercise the AI-agent endpoint

```bash
curl -s -X POST http://localhost:3001/api/ai/buy-safe \
  -H "Content-Type: application/json" \
  -d '{
    "token": "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    "fromChainId": 8453,
    "fromToken": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "fromAmount": "10000000",
    "maxRiskScoreAllowed": 50
  }' | jq '{blocked, score, steps: .steps[0]}'
```

Expected shapes:
- `blocked: true` + `reason` — if score below threshold
- `blocked: false` + `score` + `route` + `steps` — if safe

### 4. Rug-block verification (negative path)

Pick a token with a known low score (or set threshold high) and confirm the
swap modal never renders — the block modal appears instead.

```bash
curl -s -X POST http://localhost:3001/api/ai/buy-safe \
  -H "Content-Type: application/json" \
  -d '{
    "token": "<any-low-score-mint>",
    "fromChainId": 8453,
    "fromToken": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "fromAmount": "10000000",
    "maxRiskScoreAllowed": 80
  }' | jq '{blocked, score, reason}'
# → { "blocked": true, "score": <n>, "reason": "Token scored ... (threshold 80)" }
```

### 5. CLI agent end-to-end (dry run, no keys needed)

```bash
node skills/shield-rug-check/scripts/cross-chain-buy.js \
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 \
  8453 \
  0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
  25
```

Prints the Shield scan, then the full LI.FI route — tools, receive amount,
time, gas — without submitting anything.

---

## Why this meets the LI.FI track criteria

**Real-world usefulness.** Every rug pull starts with someone buying a
dangerous token. Shield sits at that exact choke point: the moment before the
buy. Solving this at the execution layer (not the UI layer) is the only
version that actually prevents losses.

**Product quality.** The extension is Manifest V3, the bridge uses a proper
MAIN-world isolation pattern so it works on any site, Solana transactions use
a real `VersionedTransaction` (vendored `@solana/web3.js`), EVM transactions
use `eth_sendTransaction` directly, and every step's status is tracked live.
No Jumper redirect, no iframe wrapper — native execution.

**Depth of LI.FI integration.** LI.FI is not a feature inside Shield; it *is*
Shield's execution layer. Remove LI.FI and Shield can only *show* scores — it
cannot *act* on them. Six LI.FI endpoints, integrator attribution, step-by-step
signing, status polling, both EVM and SVM transaction paths.

**UX.** The user never leaves the page they're on. They don't pick bridges,
compare chains, or figure out which DEX has liquidity. Shield scans, LI.FI
routes, the wallet signs. The whole thing is a hover + two clicks.

**Post-hackathon potential.** Two revenue paths are already live in the code:
x402 micropayments at $0.01/scan (primary — rug-check as a utility) and the
LI.FI integrator fee share (secondary — scales with cross-chain volume).
The AI-agent skill is reusable — any agent in the Jupiter/Claude/Cursor
ecosystem gets Shield + LI.FI for free by loading the SKILL.md.

---

## Known limitations and future work

- **Solana source CLI signing is browser-only.** The CLI agent skill does EVM
  source chains with `ethers`. For Solana source chains the browser Phantom
  flow works; CLI private-key signing isn't included (by design — agents
  shouldn't ship with hot Solana keys).
- **`allowSwitchChain`** is set to `true`, but some exotic chain configs may
  still require the user to add the chain to their wallet manually.
- **Widget embed mode is not yet wired** — Shield uses the LI.FI API/SDK path
  rather than the iframe widget. Adding a widget fallback is a trivial v2.1.
- **Status polling is a simple 5s interval**. For production, webhooks or
  WebSocket status would be an upgrade.

---

## Support

For issues with the integration: support channel per the bounty spec.
For issues with Shield itself: thumbs-down in Claude, or `shieldme.netlify.app`.
