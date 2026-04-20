# ⛨ Shield — Rug Score Everywhere + Safe Swap from Any Chain

> Every Solana token you see online, scored for rug risk. Buy the safe ones from any chain. Block the dangerous ones automatically.

**Shield** is a Chrome extension that passively overlays real-time rug-pull
risk scores on every Solana token across the web — and lets you **buy safe via
cross-chain swap (LI.FI)** or **block dangerous trades via AI agent skill**.
**"The first cross-chain swap that refuses to execute on a rug pull. Score < 30 → LI.FI never gets called."**
Built for the [Solana Frontier Hackathon](https://colosseum.com).
Runs in local host yet*

---

## What Shield Does

```
You browse the web (DEXScreener, Twitter, Jupiter, Telegram)
        ↓
Shield detects Solana token address
        ↓
8 security checks in <200ms (RugCheck + RPC)
        ↓
Color-coded badge injected inline
   🟢 72 Safe   🟡 51 Caution   🔴 14 Danger
        ↓
Hover badge → full security tooltip
        ↓
Click "Buy Safe via LI.FI" → cross-chain swap from any chain
        ↓
Score < 30? → 🛑 SWAP BLOCKED (LI.FI never called)
```

---

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│  Chrome Extension  (Manifest V3, two-world content scripts)  │
│                                                              │
│   ── isolated world ──                                       │
│   • content.js        — DOM scanner, badge, tooltip          │
│   • lifi.js           — LI.FI orchestration (routes + status)│
│                                                              │
│   ── MAIN world ──                                           │
│   • lifi-bridge.js    — wallet access via postMessage        │
│   • vendor/solana-web3.min.js — VersionedTransaction support │
└───────────────────────────┬──────────────────────────────────┘
                            │
             ┌──────────────▼──────────────┐
             │   Shield Backend (Node)     │
             │   • /api/scan               │
             │   • /api/lifi/*  proxy      │
             │   • /api/ai/buy-safe        │
             │   • USDC / x402 payments    │
             └──────────────┬──────────────┘
                            │
    ┌───────────────────────┼───────────────────────┐
    │                       │                       │
    ▼                       ▼                       ▼
Alchemy RPC +           LI.FI  (20+             RugCheck + GoldRush
Jupiter Tokens          bridges, 60+ chains,    (on-chain risk data)
(scoring inputs)        integrator="shield-     
                        extension")
```

---

## Hackathon Tracks

### 1. LI.FI — Execution Layer
**The main integration.** Click "Buy Safe via LI.FI" on any Shield-scored
token and the extension orchestrates a real cross-chain swap:
`/advanced/routes` → per-step `/advanced/stepTransaction` → sign (EVM or
Solana) → `/status` polling until DONE. Six LI.FI endpoints, integrator ID on
every call, both EVM and SVM transaction paths.

**First cross-chain swap that blocks rug pulls.** See
[`LIFI-INTEGRATION.md`](./LIFI-INTEGRATION.md) for judges.

### 2. Quicknode — Data Backbone
Shield's scoring engine runs on RPC infrastructure. Every badge = a Quicknode
(or Alchemy) call. 8 parallel security checks (`getAccountInfo`,
`getTokenLargestAccounts`, `getSignaturesForAddress`) in <200ms.

### 3. Jupiter — Agent Skill + Smart Trading
Shield as an **Agent Skill** (`SKILL.md`) for AI agents using Jupiter. Any
agent that trades via Jupiter CLI gets rug-checking for free. Plus: Jupiter
Tokens API data enhances Shield scoring, Trigger API enables auto-exit,
Recurring API enables rug-aware DCA.

---

## Security Checks

| Check | What It Detects |
|-------|-----------------|
| Mint Authority | Can team print unlimited tokens? |
| Freeze Authority | Can team freeze your wallet? |
| LP Lock | Is liquidity locked or pullable? |
| Top Holder % | Whale concentration risk |
| Dev Wallet % | Insider holding risk |
| Honeypot | Can you actually sell? |
| Liquidity Depth | How much real liquidity exists? |
| Token Age | How new is this token? |

---

## Revenue Model

- **$0.01 USDC per scan** via x402 on Solana — primary revenue
- **LI.FI integrator fee share** — scales with cross-chain swap volume
- **Free tier**: 10 scans/day for 3 days
- Revenue wallet: `A59AVvijPfVC62vxpWqHevgc5FEaQ6bEEmdvSdMYDebs⛨ …`

---

## Project Structure

```
shield/
├── backend/
│   ├── server.js              # /api/scan + /api/lifi/* proxy + /api/ai/buy-safe
│   ├── goldrush.js
│   ├── credits.js
│   ├── package.json
│   ├── Dockerfile
│   └── render.yaml
├── extension/
│   ├── manifest.json          # MV3, two-world content scripts
│   ├── src/
│   │   ├── content.js         # DOM scanner + badge + tooltip ("Buy Safe" button)
│   │   ├── content.css        # Badge + tooltip styles
│   │   ├── lifi.js            # LI.FI orchestration (real execution)
│   │   ├── lifi.css           # Swap modal + progress tracker
│   │   ├── lifi-bridge.js     # MAIN-world wallet bridge (Phantom, MetaMask)
│   │   ├── background.js      # Service worker + free tier
│   │   ├── popup.html + .js   # Dashboard
│   │   └── vendor/
│   │       └── solana-web3.min.js   # Vendored @solana/web3.js (453KB)
│   ├── demo/
│   │   └── index.html         # Standalone interactive demo
│   └── icons/
├── skills/
│   └── shield-rug-check/
│       ├── SKILL.md           # Agent Skill (Jupiter + LI.FI)
│       └── scripts/
│           ├── scan.js                # Shield-only CLI
│           └── cross-chain-buy.js     # Shield + LI.FI cross-chain CLI
├── jupiter/
│   ├── shield-jupiter.js      # 5 Jupiter APIs integration
│   └── test.js                # Endpoint test suite
├── DEPLOY.md
├── DX-REPORT.md               # Jupiter DX feedback
├── LIFI-INTEGRATION.md        # LI.FI integration guide for judges
└── README.md
```

---

## Quick Start

### Backend

```bash
cd backend && npm install && node server.js
```

Boots on `:3001` with routes for scoring, LI.FI proxy, and the AI agent
endpoint.

### Extension

```bash
# Optional: edit SHIELD_API in extension/src/content.js if not using prod
# chrome://extensions → Developer Mode → Load Unpacked → extension/
```

Once loaded, browse to any site with a Solana token (DEXScreener, Solscan,
Twitter posts, etc.). Badges appear inline. Hover → tooltip with 8 checks.
Click **"Buy Safe via LI.FI"** → cross-chain swap modal.

### AI Agent Skill (Jupiter + LI.FI)

```bash
# Install skill
cp -r skills/shield-rug-check ~/.claude/skills/

# Local scan
node skills/shield-rug-check/scripts/scan.js <TOKEN_MINT>

# Cross-chain dry run
node skills/shield-rug-check/scripts/cross-chain-buy.js \
  <TOKEN_MINT> 8453 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 25

# Test all Jupiter endpoints
JUPITER_API_KEY=xxx node jupiter/test.js
```

---

## Demo

- Live: [shieldme.netlify.app](https://shieldme.netlify.app)

---

## Tech Stack

Chrome Extension (Manifest V3, two-world content scripts) ·
RugCheck API · Alchemy RPC · GoldRush · **LI.FI** (cross-chain execution,
20+ bridges, 60+ chains) · Jupiter APIs (Swap V2, Tokens, Price, Trigger,
Recurring) · `@solana/web3.js` (vendored for VersionedTransaction) ·
x402 micropayments · Solana

---

## License

MIT
