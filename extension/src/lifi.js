/**
 * SHIELD × LI.FI — Cross-Chain Safe Swap (Real Execution)
 *
 *   User clicks "Buy Safe via LI.FI" on a Shield-scored token.
 *   If score < 30 → block.
 *   Otherwise:
 *     1. Fetch routes via LI.FI  (/v1/advanced/routes)
 *     2. Show best route + alternatives
 *     3. On confirm:
 *        a. Connect wallet (Solana or EVM depending on source chain)
 *        b. For each step → getStepTransaction → sign & send
 *           • EVM  → window.ethereum.eth_sendTransaction (via MAIN-world bridge)
 *           • SOL  → phantom.signAndSendTransaction        (via MAIN-world bridge)
 *        c. Poll /v1/status until DONE
 *     4. Show success with explorer links
 *
 *   Integrator ID "shield-extension" is sent on every route/quote call so
 *   LI.FI attributes hackathon volume properly.
 */
(() => {
  'use strict';

  const LIFI_API = 'https://li.quest/v1';
  const SHIELD_API = 'http://localhost:3001';            // proxy (CORS-safe)
  const INTEGRATOR = 'shield-extension';
  const SOLANA_CHAIN_ID = 1151111081099710;
  // LI.FI uses the System Program address to represent native SOL in API requests.
  // Wrapped SOL (wSOL) is a separate SPL token.
  const SOLANA_NATIVE = '11111111111111111111111111111111';
  const SOLANA_WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
  const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  // ─────────────────────────────────────────────────────────────────
  // Chain + token data (curated set — keeps UI tight and predictable)
  // ─────────────────────────────────────────────────────────────────
  const SOURCE_CHAINS = [
    { id: 1,              name: 'Ethereum',  short: 'ETH', kind: 'evm', icon: '⟠', native: { symbol: 'ETH',  decimals: 18 } },
    { id: 42161,          name: 'Arbitrum',  short: 'ARB', kind: 'evm', icon: '◆', native: { symbol: 'ETH',  decimals: 18 } },
    { id: 8453,           name: 'Base',      short: 'BASE',kind: 'evm', icon: '⬚', native: { symbol: 'ETH',  decimals: 18 } },
    { id: 10,             name: 'Optimism',  short: 'OP',  kind: 'evm', icon: '⬢', native: { symbol: 'ETH',  decimals: 18 } },
    { id: 137,            name: 'Polygon',   short: 'POL', kind: 'evm', icon: '⬣', native: { symbol: 'POL',  decimals: 18 } },
    { id: 56,             name: 'BSC',       short: 'BSC', kind: 'evm', icon: '◈', native: { symbol: 'BNB',  decimals: 18 } },
    { id: SOLANA_CHAIN_ID, name: 'Solana',   short: 'SOL', kind: 'svm', icon: '◎', native: { symbol: 'SOL',  decimals: 9  } },
  ];

  const USDC_BY_CHAIN = {
    1:     { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
    42161: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
    8453:  { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
    10:    { address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 },
    137:   { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 },
    56:    { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 }, // USDC on BSC uses 18
    [SOLANA_CHAIN_ID]: { address: SOLANA_USDC, decimals: 6 },
  };

  const NATIVE_ADDRESS_EVM = '0x0000000000000000000000000000000000000000';

  // ─────────────────────────────────────────────────────────────────
  // MAIN-world bridge RPC
  // ─────────────────────────────────────────────────────────────────
  const bridgeCalls = new Map();
  let bridgeSeq = 0;

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const m = ev.data;
    if (!m || m.type !== 'SHIELD_LIFI_RES') return;
    const pending = bridgeCalls.get(m.id);
    if (!pending) return;
    bridgeCalls.delete(m.id);
    if (m.ok) pending.resolve(m.data);
    else pending.reject(new Error(m.error || 'Bridge error'));
  });

  function bridgeCall(action, payload, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
      const id = `shield_${++bridgeSeq}_${Date.now()}`;
      bridgeCalls.set(id, { resolve, reject });
      window.postMessage({ type: 'SHIELD_LIFI_REQ', id, action, payload }, '*');
      setTimeout(() => {
        if (bridgeCalls.has(id)) {
          bridgeCalls.delete(id);
          reject(new Error(`Bridge timeout: ${action}`));
        }
      }, timeoutMs);
    });
  }

  // ─────────────────────────────────────────────────────────────────
  // LI.FI API helpers (with backend-proxy fallback on CORS failure)
  // ─────────────────────────────────────────────────────────────────
  async function lifiFetch(path, options = {}, useProxy = false) {
    const url = useProxy ? `${SHIELD_API}/api/lifi/proxy` : `${LIFI_API}${path}`;
    const init = useProxy
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path, method: options.method || 'GET', query: options.query, body: options.body }),
          signal: AbortSignal.timeout(30000),
        }
      : {
          method: options.method || 'GET',
          headers: { 'Content-Type': 'application/json', 'x-lifi-integrator': INTEGRATOR, ...(options.headers || {}) },
          body: options.body ? JSON.stringify(options.body) : undefined,
          signal: AbortSignal.timeout(30000),
        };

    const finalUrl = useProxy ? url : `${url}${options.query ? '?' + new URLSearchParams(options.query) : ''}`;
    const res = await fetch(finalUrl, init);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
      throw new Error(err.message || `LI.FI ${path} failed (${res.status})`);
    }
    return res.json();
  }

  async function withFallback(fn) {
    try {
      return await fn(false);
    } catch (err) {
      // CORS errors / opaque failures → try backend proxy
      console.warn('[Shield LI.FI] Direct call failed, falling back to proxy:', err.message);
      return await fn(true);
    }
  }

  async function getRoutes({ fromChainId, fromToken, toChainId, toToken, fromAmount, fromAddress, toAddress, slippage = 0.03 }) {
    const body = {
      fromChainId, toChainId, fromTokenAddress: fromToken, toTokenAddress: toToken,
      fromAmount, fromAddress, toAddress,
      options: {
        slippage,
        integrator: INTEGRATOR,
        order: 'RECOMMENDED',
        allowSwitchChain: true,
      },
    };
    return withFallback((useProxy) => lifiFetch('/advanced/routes', { method: 'POST', body }, useProxy));
  }

  async function getStepTransaction(step) {
    // LI.FI requires the full step object back to build the tx
    return withFallback((useProxy) => lifiFetch('/advanced/stepTransaction', { method: 'POST', body: step }, useProxy));
  }

  async function getStatus({ txHash, bridge, fromChain, toChain }) {
    const query = { txHash, fromChain: String(fromChain), toChain: String(toChain) };
    if (bridge) query.bridge = bridge;
    return withFallback((useProxy) => lifiFetch('/status', { method: 'GET', query }, useProxy));
  }

  async function getConnections({ fromChain, toChain }) {
    return withFallback((useProxy) =>
      lifiFetch('/connections', { method: 'GET', query: { fromChain: String(fromChain), toChain: String(toChain) } }, useProxy)
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // UI — main modal
  // ─────────────────────────────────────────────────────────────────
  function openSwapModal({ tokenAddress, shieldScore, shieldTier, shieldVerdict, tokenSymbol, tokenName }) {
    // Hard block very risky tokens
    if (typeof shieldScore === 'number' && shieldScore < 30) {
      openBlockedModal(tokenAddress, shieldScore, shieldVerdict || 'Extreme Risk');
      return;
    }

    document.querySelector('.shield-lifi-overlay')?.remove();

    const color = tierColor(shieldTier);
    const overlay = document.createElement('div');
    overlay.className = 'shield-lifi-overlay';
    overlay.innerHTML = `
      <div class="shield-lifi-modal">
        <header class="shield-lifi-header">
          <div class="shield-lifi-title">
            <span class="shield-lifi-logo">⛨</span>
            <span>Shield Safe Swap</span>
            <span class="shield-lifi-powered">via LI.FI</span>
          </div>
          <button class="shield-lifi-close" aria-label="Close">✕</button>
        </header>

        <div class="shield-lifi-score-bar" style="border-left: 3px solid ${color}">
          <div class="shield-lifi-score-info">
            <span class="shield-lifi-score-label">Shield Score</span>
            <span class="shield-lifi-score-value" style="color:${color}">
              ${shieldScore ?? '—'}/100 · ${shieldVerdict || 'Not scanned'}
            </span>
          </div>
          ${shieldScore != null && shieldScore < 50
            ? `<div class="shield-lifi-warning-text">⚠ Moderate risk — proceed with caution</div>`
            : ''}
        </div>

        <div class="shield-lifi-token-target">
          <span class="shield-lifi-label">Buying on Solana</span>
          <span class="shield-lifi-token-meta">
            ${tokenSymbol ? `<strong>${escapeHtml(tokenSymbol)}</strong>` : ''}
            <span class="shield-lifi-addr">${tokenAddress.slice(0, 6)}…${tokenAddress.slice(-4)}</span>
          </span>
        </div>

        <div class="shield-lifi-form">
          <div class="shield-lifi-field">
            <label class="shield-lifi-label">Pay from</label>
            <div class="shield-lifi-chain-grid" id="shieldChainGrid">
              ${SOURCE_CHAINS.map((c, i) => `
                <button type="button" class="shield-chain-btn ${i === 0 ? 'active' : ''}" data-chain="${c.id}">
                  <span class="shield-chain-icon">${c.icon}</span>
                  <span class="shield-chain-name">${c.short}</span>
                </button>`).join('')}
            </div>
          </div>

          <div class="shield-lifi-field">
            <label class="shield-lifi-label">Pay with</label>
            <div class="shield-lifi-pay-row">
              <select id="shieldLifiPayToken" class="shield-lifi-select shield-lifi-select-sm">
                <option value="usdc" selected>USDC</option>
                <option value="native">Native token</option>
              </select>
              <input type="number" id="shieldLifiAmount" class="shield-lifi-input"
                     placeholder="10.00" value="10" min="0.01" step="0.01" />
            </div>
          </div>

          <div id="shieldLifiQuoteBox" class="shield-lifi-quote-box" style="display:none">
            <div class="shield-lifi-quote-row">
              <span>You receive</span>
              <span id="shieldLifiReceive" class="shield-lifi-receive">—</span>
            </div>
            <div class="shield-lifi-quote-row shield-lifi-quote-detail">
              <span>Route</span>
              <span id="shieldLifiRoute">—</span>
            </div>
            <div class="shield-lifi-quote-row shield-lifi-quote-detail">
              <span>Est. time</span>
              <span id="shieldLifiTime">—</span>
            </div>
            <div class="shield-lifi-quote-row shield-lifi-quote-detail">
              <span>Fees</span>
              <span id="shieldLifiFees">—</span>
            </div>
            <details class="shield-lifi-alt" id="shieldLifiAltWrap" style="display:none">
              <summary>Other routes</summary>
              <div id="shieldLifiAltList"></div>
            </details>
          </div>

          <div id="shieldLifiLoading" class="shield-lifi-loading" style="display:none">
            <div class="shield-lifi-spinner"></div>
            <span id="shieldLifiLoadingText">Finding best route across 20+ bridges…</span>
          </div>

          <div id="shieldLifiProgress" class="shield-lifi-progress" style="display:none"></div>

          <div id="shieldLifiError" class="shield-lifi-error" style="display:none"></div>

          <button id="shieldLifiQuoteBtn" class="shield-lifi-btn shield-lifi-btn-quote">
            Get Quote via LI.FI
          </button>
          <button id="shieldLifiSwapBtn" class="shield-lifi-btn shield-lifi-btn-swap" style="display:none" disabled>
            Connect wallet to swap
          </button>
        </div>

        <footer class="shield-lifi-footer">
          <span>⛨ Shield verifies</span><span>·</span>
          <span>LI.FI routes</span><span>·</span>
          <span>You approve</span>
        </footer>
      </div>
    `;
    document.body.appendChild(overlay);

    // ── Wire up ──
    const modal = overlay.querySelector('.shield-lifi-modal');
    const close = () => { overlay.remove(); document.removeEventListener('keydown', escHandler); };
    overlay.querySelector('.shield-lifi-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    const escHandler = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', escHandler);

    // Chain selector
    const chainGrid = overlay.querySelector('#shieldChainGrid');
    let selectedChainId = SOURCE_CHAINS[0].id;
    chainGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('.shield-chain-btn');
      if (!btn) return;
      chainGrid.querySelectorAll('.shield-chain-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      selectedChainId = parseInt(btn.dataset.chain);
      // reset quote state
      overlay.querySelector('#shieldLifiQuoteBox').style.display = 'none';
      overlay.querySelector('#shieldLifiSwapBtn').style.display = 'none';
      overlay.querySelector('#shieldLifiQuoteBtn').style.display = 'block';
      overlay.querySelector('#shieldLifiError').style.display = 'none';
    });

    // Quote button
    overlay.querySelector('#shieldLifiQuoteBtn').addEventListener('click', () =>
      onGetQuote(overlay, { tokenAddress, getSelectedChain: () => selectedChainId })
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Quote flow
  // ─────────────────────────────────────────────────────────────────
  async function onGetQuote(overlay, { tokenAddress, getSelectedChain }) {
    const chainId = getSelectedChain();
    const payType = overlay.querySelector('#shieldLifiPayToken').value;
    const amount = parseFloat(overlay.querySelector('#shieldLifiAmount').value);

    if (!amount || amount <= 0) return showError(overlay, 'Enter a valid amount > 0');

    // Resolve source token + decimals
    let fromToken, fromDecimals;
    if (payType === 'usdc') {
      const usdc = USDC_BY_CHAIN[chainId];
      if (!usdc) return showError(overlay, 'USDC not configured for this chain');
      fromToken = usdc.address;
      fromDecimals = usdc.decimals;
    } else {
      const chain = SOURCE_CHAINS.find(c => c.id === chainId);
      fromToken = chainId === SOLANA_CHAIN_ID ? SOLANA_NATIVE : NATIVE_ADDRESS_EVM;
      fromDecimals = chain.native.decimals;
    }

    const fromAmount = toBaseUnits(amount, fromDecimals);

    // Resolve addresses (best-effort — if not connected yet, LI.FI accepts undefined)
    const addresses = await tryGetAddresses();

    toggleState(overlay, 'loading', 'Finding best route across 20+ bridges…');

    try {
      const routeRes = await getRoutes({
        fromChainId: chainId,
        fromToken,
        toChainId: SOLANA_CHAIN_ID,
        toToken: tokenAddress,
        fromAmount,
        fromAddress: chainId === SOLANA_CHAIN_ID ? addresses.solana : addresses.evm,
        toAddress: addresses.solana || undefined,
      });

      const routes = routeRes.routes || [];
      if (!routes.length) {
        throw new Error('No routes found. Try a different chain, pay-with token, or amount.');
      }

      renderQuote(overlay, routes);
      toggleState(overlay, 'quote');
    } catch (err) {
      console.error('[Shield LI.FI] Quote failed:', err);
      showError(overlay, err.message || 'Failed to get quote');
      toggleState(overlay, 'quote-failed');
    }
  }

  function renderQuote(overlay, routes) {
    const best = routes[0];
    window.__shieldLifiRoute = best;
    window.__shieldLifiRoutes = routes;

    const summary = summarizeRoute(best);
    overlay.querySelector('#shieldLifiReceive').textContent =
      `${summary.receiveFormatted} ${summary.toSymbol}`;
    overlay.querySelector('#shieldLifiRoute').textContent = summary.toolChain;
    overlay.querySelector('#shieldLifiTime').textContent = summary.durationText;
    overlay.querySelector('#shieldLifiFees').textContent = `~$${summary.gasUSD.toFixed(2)} gas`;

    // Alternative routes (up to 2 more)
    const alts = routes.slice(1, 4);
    if (alts.length) {
      const altWrap = overlay.querySelector('#shieldLifiAltWrap');
      const altList = overlay.querySelector('#shieldLifiAltList');
      altList.innerHTML = alts.map((r, i) => {
        const s = summarizeRoute(r);
        return `<button type="button" class="shield-alt-route" data-idx="${i + 1}">
          <span>${s.toolChain}</span>
          <span>${s.receiveFormatted} · ${s.durationText}</span>
        </button>`;
      }).join('');
      altWrap.style.display = 'block';
      altList.addEventListener('click', (e) => {
        const btn = e.target.closest('.shield-alt-route');
        if (!btn) return;
        const idx = parseInt(btn.dataset.idx);
        const selected = routes[idx];
        window.__shieldLifiRoute = selected;
        renderQuote(overlay, [selected, ...routes.filter((_, i) => i !== idx)]);
      });
    }

    // Swap button
    const swapBtn = overlay.querySelector('#shieldLifiSwapBtn');
    swapBtn.disabled = false;
    swapBtn.textContent = 'Connect wallet & swap';
    swapBtn.onclick = () => onExecute(overlay);
  }

  // ─────────────────────────────────────────────────────────────────
  // Execute — the real deal
  // ─────────────────────────────────────────────────────────────────
  async function onExecute(overlay) {
    const route = window.__shieldLifiRoute;
    if (!route) return showError(overlay, 'No route selected');

    const swapBtn = overlay.querySelector('#shieldLifiSwapBtn');
    swapBtn.disabled = true;
    overlay.querySelector('#shieldLifiError').style.display = 'none';
    const progress = overlay.querySelector('#shieldLifiProgress');
    progress.style.display = 'block';
    progress.innerHTML = '';

    try {
      // 1. Detect wallets
      const wallets = await bridgeCall('detectWallets', {}, 5000);
      const fromIsSolana = route.fromChainId === SOLANA_CHAIN_ID;

      // 2. Connect appropriate wallet
      if (fromIsSolana) {
        if (!wallets.solana) throw new Error('Phantom (or other Solana wallet) not found. Install from phantom.app');
        appendProgress(progress, 'connect', 'Connecting Solana wallet…');
        const conn = await bridgeCall('connectSolana', {});
        route.fromAddress = conn.address;
        markProgress(progress, 'connect', 'done', `Connected: ${short(conn.address)}`);
      } else {
        if (!wallets.evm) throw new Error('No EVM wallet found. Install MetaMask or similar.');
        appendProgress(progress, 'connect', 'Connecting EVM wallet…');
        const conn = await bridgeCall('connectEvm', {});
        route.fromAddress = conn.address;
        if (conn.chainId !== route.fromChainId) {
          markProgress(progress, 'connect', 'pending', `Switching to chain ${route.fromChainId}…`);
          await bridgeCall('switchEvmChain', { chainId: route.fromChainId });
        }
        markProgress(progress, 'connect', 'done', `Connected: ${short(conn.address)}`);
      }

      // Solana receive address (destination)
      if (!route.toAddress) {
        if (wallets.solana) {
          const sol = await bridgeCall('getSolanaAddress', {}).catch(() => ({ address: null }));
          if (!sol.address) {
            const c = await bridgeCall('connectSolana', {});
            route.toAddress = c.address;
          } else {
            route.toAddress = sol.address;
          }
        } else {
          throw new Error('Destination Solana wallet required. Install Phantom.');
        }
      }

      // 3. Execute each step
      const steps = route.steps || [];
      let currentStep = 0;
      const txHashes = [];

      for (const step of steps) {
        currentStep++;
        const stepLabel = `step-${currentStep}`;
        const toolName = step.toolDetails?.name || step.tool || 'step';
        appendProgress(progress, stepLabel, `Step ${currentStep}/${steps.length}: ${toolName} — building transaction…`);

        // Always resolve fresh transaction via stepTransaction (LI.FI recommends this)
        const stepWithAddrs = {
          ...step,
          action: {
            ...step.action,
            fromAddress: step.action?.fromAddress || route.fromAddress,
            toAddress: step.action?.toAddress || route.toAddress,
          },
        };
        const stepTx = await getStepTransaction(stepWithAddrs);
        const txRequest = stepTx.transactionRequest;
        if (!txRequest) throw new Error(`LI.FI did not return a transaction for step ${currentStep}`);

        // Sign & send
        markProgress(progress, stepLabel, 'pending', `Step ${currentStep}/${steps.length}: ${toolName} — awaiting wallet approval…`);

        let txHash;
        const stepIsSolana = (step.action?.fromChainId === SOLANA_CHAIN_ID);
        if (stepIsSolana) {
          // Solana transaction: LI.FI returns base64-encoded VersionedTransaction in .data
          const data = typeof txRequest === 'string' ? txRequest : txRequest.data;
          if (!data) throw new Error('Solana step returned no transaction data');
          const sendRes = await bridgeCall('signAndSendSolana', { txBase64: data });
          txHash = sendRes.signature;
        } else {
          // EVM transaction
          const sendRes = await bridgeCall('signAndSendEvm', {
            tx: {
              to: txRequest.to,
              data: txRequest.data,
              value: txRequest.value,
              chainId: txRequest.chainId || step.action?.fromChainId,
              gasLimit: txRequest.gasLimit,
              gasPrice: txRequest.gasPrice,
              maxFeePerGas: txRequest.maxFeePerGas,
              maxPriorityFeePerGas: txRequest.maxPriorityFeePerGas,
            },
          });
          txHash = sendRes.txHash;
        }
        txHashes.push({ step: currentStep, tool: toolName, hash: txHash, chainId: step.action?.fromChainId });

        const explorer = explorerLink(step.action?.fromChainId, txHash);
        markProgress(progress, stepLabel, 'done',
          `Step ${currentStep}/${steps.length}: ${toolName} submitted — <a href="${explorer}" target="_blank" rel="noopener">${short(txHash)}</a>`
        );

        // 4. Poll status until this step reaches its destination
        //    (for single-step same-chain we still get confirmation; for bridges LI.FI tracks it)
        appendProgress(progress, `${stepLabel}-status`, `Waiting for ${toolName} to confirm on destination chain…`);
        const finalStatus = await pollStatus({
          txHash,
          bridge: step.tool,
          fromChain: step.action?.fromChainId,
          toChain: step.action?.toChainId,
          onUpdate: (s) => {
            const sub = s.substatus ? ` (${s.substatus})` : '';
            markProgress(progress, `${stepLabel}-status`, 'pending', `${toolName}: ${s.status}${sub}…`);
          },
        });

        if (finalStatus.status === 'DONE') {
          const destHash = finalStatus.receiving?.txHash || txHash;
          const destExplorer = explorerLink(step.action?.toChainId, destHash);
          markProgress(progress, `${stepLabel}-status`, 'done',
            `${toolName} confirmed — <a href="${destExplorer}" target="_blank" rel="noopener">view on destination</a>`
          );
        } else {
          throw new Error(`${toolName} step ${finalStatus.status}: ${finalStatus.substatus || 'unknown error'}`);
        }
      }

      // 5. Success
      appendProgress(progress, 'done', `🎉 Swap complete! You now hold the token on Solana.`, 'success');
      swapBtn.textContent = 'Swap another';
      swapBtn.disabled = false;
      swapBtn.onclick = () => {
        progress.innerHTML = '';
        progress.style.display = 'none';
        overlay.querySelector('#shieldLifiQuoteBox').style.display = 'none';
        overlay.querySelector('#shieldLifiQuoteBtn').style.display = 'block';
        overlay.querySelector('#shieldLifiSwapBtn').style.display = 'none';
      };

      // Notify background for stats
      try {
        chrome.runtime?.sendMessage?.({ type: 'LIFI_SWAP_DONE', txHashes, token: route.toToken?.address });
      } catch {}
    } catch (err) {
      console.error('[Shield LI.FI] Execute failed:', err);
      showError(overlay, err.message || 'Swap failed');
      swapBtn.disabled = false;
      swapBtn.textContent = 'Try again';
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Status polling
  // ─────────────────────────────────────────────────────────────────
  async function pollStatus({ txHash, bridge, fromChain, toChain, onUpdate }) {
    const start = Date.now();
    const maxMs = 10 * 60 * 1000; // 10 min hard cap
    let lastStatus = '';

    while (Date.now() - start < maxMs) {
      try {
        const s = await getStatus({ txHash, bridge, fromChain, toChain });
        if (s.status !== lastStatus) {
          lastStatus = s.status;
          onUpdate?.(s);
        }
        if (s.status === 'DONE' || s.status === 'FAILED') return s;
      } catch (err) {
        // Transient network issues → keep polling
        console.warn('[Shield LI.FI] Status poll error:', err.message);
      }
      await sleep(5000);
    }
    throw new Error('Status poll timed out after 10 min');
  }

  // ─────────────────────────────────────────────────────────────────
  // Blocked modal (score < 30)
  // ─────────────────────────────────────────────────────────────────
  function openBlockedModal(tokenAddress, score, verdict) {
    document.querySelector('.shield-lifi-overlay')?.remove();
    const overlay = document.createElement('div');
    overlay.className = 'shield-lifi-overlay';
    overlay.innerHTML = `
      <div class="shield-lifi-modal shield-lifi-blocked">
        <header class="shield-lifi-header">
          <div class="shield-lifi-title">
            <span class="shield-lifi-logo">⛨</span>
            <span>Swap blocked by Shield</span>
          </div>
          <button class="shield-lifi-close">✕</button>
        </header>
        <div class="shield-lifi-blocked-content">
          <div class="shield-lifi-blocked-icon">🛑</div>
          <div class="shield-lifi-blocked-score">Score: ${score}/100</div>
          <div class="shield-lifi-blocked-verdict">${escapeHtml(verdict)}</div>
          <p class="shield-lifi-blocked-text">
            Shield blocked this swap because the token scored below 30.
            High risk of rug pull detected — do not buy.
          </p>
          <div class="shield-lifi-blocked-addr">${escapeHtml(tokenAddress)}</div>
          <button class="shield-lifi-btn shield-lifi-btn-close">I understand — close</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.querySelector('.shield-lifi-close').addEventListener('click', close);
    overlay.querySelector('.shield-lifi-btn-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  }

  // ─────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────
  function toBaseUnits(amount, decimals) {
    // Safe multiplier without floating-point drift for reasonable magnitudes
    const [int, frac = ''] = String(amount).split('.');
    const padded = (frac + '0'.repeat(decimals)).slice(0, decimals);
    const combined = (int + padded).replace(/^0+/, '') || '0';
    return combined;
  }

  function summarizeRoute(route) {
    const steps = route.steps || [];
    const toolChain = steps.map(s => s.toolDetails?.name || s.tool || '?').join(' → ');
    const duration = steps.reduce((t, s) => t + (s.estimate?.executionDuration || 0), 0);
    const durationText = duration > 60 ? `~${Math.ceil(duration / 60)} min` : `~${duration}s`;
    const gasUSD = parseFloat(route.gasCostUSD || 0) ||
      steps.reduce((t, s) => t + parseFloat(s.estimate?.gasCosts?.[0]?.amountUSD || 0), 0);
    const toAmount = route.toAmountMin || route.toAmount || '0';
    const toDecimals = route.toToken?.decimals ?? 9;
    const toSymbol = route.toToken?.symbol || '';
    const receive = parseFloat(toAmount) / 10 ** toDecimals;
    const receiveFormatted = receive.toLocaleString(undefined, { maximumFractionDigits: 6 });
    return { toolChain, duration, durationText, gasUSD, receive, receiveFormatted, toSymbol };
  }

  async function tryGetAddresses() {
    const [sol, evm] = await Promise.all([
      bridgeCall('getSolanaAddress', {}, 3000).catch(() => ({ address: null })),
      bridgeCall('getEvmAddress', {}, 3000).catch(() => ({ address: null })),
    ]);
    return { solana: sol.address, evm: evm.address };
  }

  function tierColor(tier) {
    return ({ safe: '#34D399', caution: '#FBBF24', warning: '#F59E0B', danger: '#EF4444' })[tier] || '#FBBF24';
  }

  function toggleState(overlay, state, loadingText) {
    const q = overlay.querySelector('#shieldLifiQuoteBtn');
    const s = overlay.querySelector('#shieldLifiSwapBtn');
    const l = overlay.querySelector('#shieldLifiLoading');
    const lt = overlay.querySelector('#shieldLifiLoadingText');
    const qb = overlay.querySelector('#shieldLifiQuoteBox');
    const err = overlay.querySelector('#shieldLifiError');

    if (state === 'loading') {
      q.style.display = 'none'; s.style.display = 'none'; l.style.display = 'flex';
      qb.style.display = 'none'; err.style.display = 'none';
      if (loadingText) lt.textContent = loadingText;
    } else if (state === 'quote') {
      q.style.display = 'none'; s.style.display = 'block'; l.style.display = 'none';
      qb.style.display = 'block';
    } else if (state === 'quote-failed') {
      q.style.display = 'block'; s.style.display = 'none'; l.style.display = 'none';
      qb.style.display = 'none';
    }
  }

  function showError(overlay, msg) {
    const el = overlay.querySelector('#shieldLifiError');
    el.textContent = msg;
    el.style.display = 'block';
  }

  function appendProgress(container, key, text, kind = 'pending') {
    const row = document.createElement('div');
    row.className = `shield-progress-row shield-progress-${kind}`;
    row.dataset.key = key;
    row.innerHTML = `<span class="shield-progress-dot"></span><span class="shield-progress-text">${text}</span>`;
    container.appendChild(row);
  }

  function markProgress(container, key, kind, text) {
    const row = container.querySelector(`.shield-progress-row[data-key="${key}"]`);
    if (!row) { appendProgress(container, key, text, kind); return; }
    row.className = `shield-progress-row shield-progress-${kind}`;
    row.querySelector('.shield-progress-text').innerHTML = text;
  }

  function short(s) { return s ? `${s.slice(0, 6)}…${s.slice(-4)}` : ''; }

  function explorerLink(chainId, hash) {
    if (!hash) return '#';
    const map = {
      1:     `https://etherscan.io/tx/${hash}`,
      42161: `https://arbiscan.io/tx/${hash}`,
      8453:  `https://basescan.org/tx/${hash}`,
      10:    `https://optimistic.etherscan.io/tx/${hash}`,
      137:   `https://polygonscan.com/tx/${hash}`,
      56:    `https://bscscan.com/tx/${hash}`,
      [SOLANA_CHAIN_ID]: `https://solscan.io/tx/${hash}`,
    };
    return map[chainId] || `https://etherscan.io/tx/${hash}`;
  }

  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // ─────────────────────────────────────────────────────────────────
  // Public API for content.js
  // ─────────────────────────────────────────────────────────────────
  globalThis.ShieldLifi = {
    openSwapModal,
    openBlockedModal,
    // legacy alias used by older tooltip code
    createSwapModal: (tokenAddress, shieldScore, shieldTier, shieldVerdict, tokenSymbol) =>
      openSwapModal({ tokenAddress, shieldScore, shieldTier, shieldVerdict, tokenSymbol }),
  };

  console.log('[Shield LI.FI] ready');
})();
