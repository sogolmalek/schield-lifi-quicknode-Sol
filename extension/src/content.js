/**
 * SHIELD — Content Script
 *   1. Detect Solana token addresses (URL path + page text).
 *   2. Scan via Shield API → score + tier + checks.
 *   3. Inject a badge inline.  Hover → full tooltip.
 *   4. Tooltip has a "Buy Safe via LI.FI" button that opens the cross-chain
 *      swap modal (blocks if score < 30).
 *   5. Also shows a floating bar at the top for URL-detected tokens.
 */
(() => {
  'use strict';

  // Configurable. Automatically uses prod URL if not running locally.
  const SHIELD_API =
    (typeof location !== 'undefined' && location.hostname === 'localhost')
      ? 'http://localhost:3001'
      : 'https://shield-api.onrender.com';

  const SOLANA_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
  const SKIP = new Set([
    '11111111111111111111111111111111',
    'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    'So11111111111111111111111111111111111111112',
    'ComputeBudget111111111111111111111111111111',
    'Vote111111111111111111111111111111111111111',
    'Stake11111111111111111111111111111111111111',
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  ]);

  const cache = new Map();
  let fp = localStorage.getItem('shield_fp') ||
    (Math.random().toString(36).slice(2) + Date.now().toString(36));
  localStorage.setItem('shield_fp', fp);

  // Respond to the MAIN-world bridge's request for the vendored @solana/web3.js URL.
  // (Only the isolated world has access to chrome.runtime.getURL.)
  const SOL_WEB3_URL = chrome.runtime.getURL('src/vendor/solana-web3.min.js');
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const m = ev.data;
    if (!m || m.type !== 'SHIELD_SOL_WEB3_URL_REQ') return;
    window.postMessage({ type: 'SHIELD_SOL_WEB3_URL_RES', id: m.id, url: SOL_WEB3_URL }, '*');
  });

  function valid(addr) {
    if (!addr || addr.length < 32 || addr.length > 44) return false;
    if (SKIP.has(addr)) return false;
    if (/[0OIl]/.test(addr)) return false;
    return true;
  }

  // Helper to call the MAIN-world bridge from content script (isolated world)
  function bridgeCallFromContent(action, payload, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = `cs_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const listener = (ev) => {
        if (ev.source !== window) return;
        const m = ev.data;
        if (!m || m.type !== 'SHIELD_LIFI_RES' || m.id !== id) return;
        window.removeEventListener('message', listener);
        if (m.ok) resolve(m.data);
        else reject(new Error(m.error || 'Bridge call failed'));
      };
      window.addEventListener('message', listener);
      window.postMessage({ type: 'SHIELD_LIFI_REQ', id, action, payload }, '*');
      setTimeout(() => {
        window.removeEventListener('message', listener);
        reject(new Error(`Bridge timeout: ${action}`));
      }, timeoutMs);
    });
  }

  // ─────────────────────────────────────────────────────────────────
  // Scan API
  // ─────────────────────────────────────────────────────────────────
  async function scan(mint) {
    if (cache.has(mint)) return cache.get(mint);
    const pending = (async () => {
      try {
        const wallet = localStorage.getItem('shield_wallet') || null;
        const r = await fetch(`${SHIELD_API}/api/scan`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: mint, fingerprint: fp, wallet }),
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) {
          if (r.status === 402) return { score: -1, blocked: true, reason: 'deposit' };
          return null;
        }
        const data = await r.json();
        try {
          chrome.storage?.local?.get(['shieldScanCount', 'shieldRugsSaved'], (d) => {
            const count = (d.shieldScanCount || 0) + 1;
            const rugs = (d.shieldRugsSaved || 0) + (data.score < 50 ? 1 : 0);
            chrome.storage.local.set({ shieldScanCount: count, shieldRugsSaved: rugs });
          });
        } catch {}
        return data;
      } catch (err) {
        console.log('[Shield] Scan error:', err.message);
        return null;
      }
    })();
    cache.set(mint, pending);
    const result = await pending;
    if (result) cache.set(mint, result);  // overwrite promise with resolved value
    else cache.delete(mint);
    return result;
  }

  // ─────────────────────────────────────────────────────────────────
  // Tooltip with Buy Safe button — the bridge between scoring and LI.FI
  // ─────────────────────────────────────────────────────────────────
  let currentTooltip = null;

  function showTooltip(target, mint, data) {
    hideTooltip();
    const tier = data.tier || 'caution';
    const color = { safe: '#34D399', caution: '#FBBF24', warning: '#F59E0B', danger: '#EF4444' }[tier] || '#FBBF24';
    const blockedForSwap = data.score < 30;

    const tip = document.createElement('div');
    tip.className = 'shield-tip';
    tip.innerHTML = `
      <div class="shield-tip-head" style="border-bottom-color:${color}22">
        <div class="shield-tip-score" style="color:${color}">${data.score ?? '—'}<span class="shield-tip-slash">/100</span></div>
        <div class="shield-tip-verdict" style="color:${color};background:${color}18">${escapeHtml(data.verdict || '—')}</div>
      </div>
      <div class="shield-tip-checks">
        ${renderChecks(data.checks || {})}
      </div>
      <div class="shield-tip-addr">${mint.slice(0, 8)}…${mint.slice(-6)}</div>
      <div class="shield-tip-actions">
        <button class="shield-tip-buy ${blockedForSwap ? 'shield-tip-buy-blocked' : ''}" data-action="buy">
          ${blockedForSwap ? '🛑 Swap blocked (score < 30)' : '⛨ Buy Safe via LI.FI'}
        </button>
      </div>
      <div class="shield-tip-footer">
        <span>⛨ SHIELD</span>
        <span>·</span>
        <span>${data.meta?.source || 'rugcheck+rpc'}</span>
        <span>·</span>
        <span>${data.meta?.latencyMs ?? '—'}ms</span>
      </div>
    `;
    document.body.appendChild(tip);

    // Position near target
    const rect = target.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - tipRect.width / 2 + window.scrollX;
    let top = rect.bottom + 8 + window.scrollY;
    // Flip up if off-screen bottom
    if (rect.bottom + tipRect.height + 8 > window.innerHeight) {
      top = rect.top - tipRect.height - 8 + window.scrollY;
    }
    left = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, left));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;

    currentTooltip = { tip, target, mint, data };

    tip.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      if (btn.dataset.action === 'buy') {
        hideTooltip();
        openBuySafe(mint, data);
      }
    });

    tip.addEventListener('mouseenter', () => { tip.__hover = true; });
    tip.addEventListener('mouseleave', () => { tip.__hover = false; setTimeout(() => { if (!tip.__hover) hideTooltip(); }, 200); });
  }

  function hideTooltip() {
    if (currentTooltip) {
      currentTooltip.tip.remove();
      currentTooltip = null;
    }
  }

  function renderChecks(checks) {
    const order = ['mintAuth', 'freezeAuth', 'lpLock', 'topHolder', 'devWallet', 'honeypot', 'risks', 'age'];
    const rows = [];
    for (const key of order) {
      const c = checks[key];
      if (!c) continue;
      const cls = c.pass ? 'pass' : (c.warn ? 'warn' : 'fail');
      const icon = c.pass ? '✓' : (c.warn ? '!' : '✗');
      rows.push(`
        <div class="shield-tip-row">
          <span class="shield-tip-label">${escapeHtml(c.label)}</span>
          <span class="shield-tip-value shield-tip-${cls}">${icon} ${escapeHtml(String(c.value))}</span>
        </div>`);
    }
    return rows.join('');
  }

  function openBuySafe(mint, data) {
    if (!globalThis.ShieldLifi) {
      console.warn('[Shield] LI.FI module not loaded yet');
      return;
    }
    globalThis.ShieldLifi.openSwapModal({
      tokenAddress: mint,
      shieldScore: data.score,
      shieldTier: data.tier,
      shieldVerdict: data.verdict,
      tokenSymbol: data.symbol || data.rugcheckScore ? undefined : undefined,
    });
  }

  // ─────────────────────────────────────────────────────────────────
  // Floating top-bar (URL-detected tokens)
  // ─────────────────────────────────────────────────────────────────
  function showBar(mint) {
    if (document.getElementById('shield-bar')) return;
    injectBarStyles();

    const bar = document.createElement('div');
    bar.id = 'shield-bar';
    bar.innerHTML = `
      <span class="sb-logo">⛨ SHIELD</span>
      <span class="sb-loading">Scanning token…</span>
    `;
    document.body.appendChild(bar);
    document.body.style.marginTop = '44px';

    scan(mint).then((r) => {
      if (!r) {
        bar.innerHTML = `
          <span class="sb-logo">⛨ SHIELD</span>
          <span style="color:#fbbf24">Could not scan this token</span>
          <button class="sb-close">✕</button>`;
        bar.querySelector('.sb-close').addEventListener('click', closeBar);
        return;
      }
      if (r.blocked) {
        bar.innerHTML = `
          <span class="sb-logo">⛨ SHIELD</span>
          <span style="color:#fbbf24">Free scans used up</span>
          <button class="sb-connect-btn">👻 Connect Phantom</button>
          <button class="sb-free-btn">🔄 Retry Free</button>
          <button class="sb-close">✕</button>`;
        bar.querySelector('.sb-close').addEventListener('click', closeBar);
        bar.querySelector('.sb-connect-btn')?.addEventListener('click', async () => {
          try {
            bar.querySelector('.sb-connect-btn').textContent = 'Connecting…';
            const result = await bridgeCallFromContent('connectSolana', {});
            if (result?.address) {
              localStorage.setItem('shield_wallet', result.address);
              chrome.storage?.local?.set({ shieldWalletConnected: true, shieldWalletAddr: result.address });
              bar.querySelector('.sb-connect-btn').textContent = '✓ ' + result.address.slice(0,4) + '…' + result.address.slice(-4);
              // Re-scan with wallet
              cache.delete(mint);
              setTimeout(() => { closeBar(); showBar(mint); }, 500);
            }
          } catch (e) {
            bar.querySelector('.sb-connect-btn').textContent = 'Failed — try again';
            console.error('[Shield] Wallet connect error:', e);
          }
        });
        bar.querySelector('.sb-free-btn')?.addEventListener('click', () => {
          // Reset fingerprint to get a new free tier window
          fp = Math.random().toString(36).slice(2) + Date.now().toString(36);
          localStorage.setItem('shield_fp', fp);
          cache.delete(mint);
          closeBar();
          showBar(mint);
        });
        return;
      }

      const tier = r.tier || 'caution';
      const checks = Object.entries(r.checks || {}).slice(0, 5).map(([, c]) =>
        `<span class="sb-chk ${c.pass ? 'ok' : 'bad'}">${c.pass ? '✓' : '✗'} ${escapeHtml(c.label)}: ${escapeHtml(String(c.value))}</span>`
      ).join('');

      const blockedForSwap = r.score < 30;
      bar.innerHTML = `
        <span class="sb-logo">⛨</span>
        <span class="sb-score ${tier}">${r.score}</span>
        <span class="sb-verdict">${escapeHtml(r.verdict || '')}</span>
        <span class="sb-addr">${mint.slice(0, 6)}…${mint.slice(-4)}</span>
        <span class="sb-checks">${checks}</span>
        <button class="sb-buy ${blockedForSwap ? 'sb-buy-blocked' : ''}">
          ${blockedForSwap ? '🛑 Blocked' : '⛨ Buy Safe via LI.FI'}
        </button>
        <button class="sb-close">✕</button>`;
      bar.querySelector('.sb-close').addEventListener('click', closeBar);
      bar.querySelector('.sb-buy').addEventListener('click', () => openBuySafe(mint, r));
    });
  }

  function closeBar() {
    document.getElementById('shield-bar')?.remove();
    document.body.style.marginTop = '0';
  }

  function injectBarStyles() {
    if (document.getElementById('shield-bar-style')) return;
    const style = document.createElement('style');
    style.id = 'shield-bar-style';
    style.textContent = `
      #shield-bar{position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#0d0f14;border-bottom:2px solid rgba(139,92,246,.4);padding:10px 16px;display:flex;align-items:center;gap:12px;font-family:-apple-system,system-ui,sans-serif;font-size:13px;color:#e4e7ef;box-shadow:0 4px 24px rgba(0,0,0,.6);transform:translateY(-100%);animation:shieldSlide .4s ease forwards}
      @keyframes shieldSlide{to{transform:translateY(0)}}
      .sb-logo{font-family:monospace;font-weight:700;color:#a78bfa;letter-spacing:2px;font-size:12px}
      .sb-score{font-family:monospace;font-weight:700;font-size:18px;padding:2px 12px;border-radius:6px}
      .sb-score.safe{color:#34d399;background:rgba(52,211,153,.12)}
      .sb-score.caution{color:#fbbf24;background:rgba(251,191,36,.12)}
      .sb-score.warning{color:#f59e0b;background:rgba(245,158,11,.12)}
      .sb-score.danger{color:#ef4444;background:rgba(239,68,68,.12)}
      .sb-verdict{color:rgba(255,255,255,.5);font-size:12px}
      .sb-checks{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}
      .sb-chk{font-family:monospace;font-size:10px;padding:2px 8px;border-radius:4px;background:rgba(255,255,255,.04)}
      .sb-chk.ok{color:#34d399}.sb-chk.bad{color:#ef4444}
      .sb-close{background:none;border:1px solid rgba(255,255,255,.08);color:rgba(255,255,255,.4);font-size:14px;cursor:pointer;padding:2px 8px;border-radius:4px}
      .sb-close:hover{color:#fff;border-color:rgba(255,255,255,.2)}
      .sb-addr{font-family:monospace;font-size:11px;color:rgba(255,255,255,.25)}
      .sb-loading{color:#fbbf24;animation:sbBlink 1s infinite}
      @keyframes sbBlink{0%,100%{opacity:1}50%{opacity:.3}}
      .sb-buy{background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;border:none;padding:6px 12px;border-radius:6px;font-size:11px;font-weight:600;cursor:pointer;font-family:inherit;transition:all .15s}
      .sb-buy:hover{background:linear-gradient(135deg,#818cf8,#a78bfa);transform:translateY(-1px);box-shadow:0 4px 12px rgba(99,102,241,.3)}
      .sb-buy.sb-buy-blocked{background:#991b1b;cursor:not-allowed}
      .sb-buy.sb-buy-blocked:hover{transform:none;box-shadow:none}
      .sb-connect-btn{background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;border:none;padding:6px 14px;border-radius:6px;font-size:11px;font-weight:600;cursor:pointer;font-family:inherit;transition:all .15s}
      .sb-connect-btn:hover{background:linear-gradient(135deg,#818cf8,#a78bfa);box-shadow:0 4px 12px rgba(99,102,241,.3)}
      .sb-free-btn{background:rgba(251,191,36,.1);color:#fbbf24;border:1px solid rgba(251,191,36,.2);padding:6px 12px;border-radius:6px;font-size:11px;font-weight:600;cursor:pointer;font-family:inherit;transition:all .15s}
      .sb-free-btn:hover{background:rgba(251,191,36,.18);border-color:rgba(251,191,36,.4)}
    `;
    document.head.appendChild(style);
  }

  // ─────────────────────────────────────────────────────────────────
  // URL detection
  // ─────────────────────────────────────────────────────────────────
  const URL_PATTERNS = [
    /dexscreener\.com\/solana\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /solscan\.io\/(?:token|account)\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /birdeye\.so\/token\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /solana\.fm\/address\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /explorer\.solana\.com\/address\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /defined\.fi\/solana\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /pump\.fun\/(?:coin|token)\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /dextools\.io\/.*\/solana.*\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /gecko(?:terminal)?\.com\/solana.*\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /jup\.ag.*(?:inputMint|outputMint)=([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /jupiter\.ag.*(?:inputMint|outputMint)=([1-9A-HJ-NP-Za-km-z]{32,44})/,
    /raydium\.io.*\/([1-9A-HJ-NP-Za-km-z]{32,44})/,
  ];

  function detectURL() {
    const url = location.href;
    for (const re of URL_PATTERNS) {
      const m = url.match(re);
      if (m && valid(m[1])) {
        console.log('[Shield] Token from URL:', m[1]);
        showBar(m[1]);
        return;
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Text scanning — inject tiny ⛨ badge on any Solana address in text
  // ─────────────────────────────────────────────────────────────────
  const scanned = new WeakSet();
  const tierColor = { safe: '#34D399', caution: '#FBBF24', warning: '#F59E0B', danger: '#EF4444' };
  let textScanTimer = null;

  function scanText() {
    if (!document.body) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) {
      if (node.textContent.length >= 32 && !scanned.has(node)) nodes.push(node);
      if (nodes.length >= 10) break; // throttle per pass
    }

    for (const tn of nodes) {
      scanned.add(tn);
      const parent = tn.parentElement;
      if (!parent) continue;
      const tag = parent.tagName?.toLowerCase();
      if (['script', 'style', 'textarea', 'input', 'noscript'].includes(tag)) continue;
      if (parent.closest?.('#shield-bar, .shield-lifi-overlay, .shield-tip')) continue;

      const matches = [...tn.textContent.matchAll(SOLANA_RE)].filter(m => valid(m[0]));
      if (!matches.length) continue;

      const addr = matches[0][0];
      const badge = document.createElement('span');
      badge.className = 'shield-mini-badge';
      badge.style.cssText = 'display:inline-block;font-family:monospace;font-size:10px;padding:1px 6px;border-radius:4px;margin-left:4px;cursor:pointer;vertical-align:middle;user-select:none;background:rgba(139,92,246,.15);color:#a78bfa;transition:all .15s';
      badge.textContent = '⛨ …';
      badge.title = 'Shield — scanning…';
      parent.appendChild(badge);

      scan(addr).then((r) => {
        if (!r || r.blocked) { badge.remove(); return; }
        badge.textContent = `⛨ ${r.score}`;
        badge.style.color = tierColor[r.tier] || '#a78bfa';
        badge.style.background = `${tierColor[r.tier]}15`;
        badge.title = `Shield Score: ${r.score}/100 — ${r.verdict}. Click for details.`;

        badge.addEventListener('mouseenter', () => showTooltip(badge, addr, r));
        badge.addEventListener('mouseleave', () => setTimeout(() => {
          if (!currentTooltip?.tip?.__hover) hideTooltip();
        }, 150));
        badge.addEventListener('click', (e) => {
          e.preventDefault(); e.stopPropagation();
          openBuySafe(addr, r);
        });
      }).catch(() => badge.remove());
    }
  }

  function scheduleTextScan() {
    if (textScanTimer) return;
    textScanTimer = setTimeout(() => { textScanTimer = null; scanText(); }, 600);
  }

  // ─────────────────────────────────────────────────────────────────
  // Popup ↔ content bridge (Phantom connection from extension popup)
  // ─────────────────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'SHIELD_CONNECT_WALLET') {
      (async () => {
        try {
          // Use the MAIN-world bridge for wallet access
          const id = `popup_${Date.now()}`;
          const promise = new Promise((resolve, reject) => {
            const listener = (ev) => {
              if (ev.source !== window) return;
              const m = ev.data;
              if (!m || m.type !== 'SHIELD_LIFI_RES' || m.id !== id) return;
              window.removeEventListener('message', listener);
              if (m.ok) resolve(m.data);
              else reject(new Error(m.error));
            };
            window.addEventListener('message', listener);
            setTimeout(() => { window.removeEventListener('message', listener); reject(new Error('timeout')); }, 30000);
          });
          window.postMessage({ type: 'SHIELD_LIFI_REQ', id, action: 'connectSolana' }, '*');
          const result = await promise;
          localStorage.setItem('shield_wallet', result.address);
          sendResponse({ address: result.address });
        } catch (e) { sendResponse({ error: e.message }); }
      })();
      return true;
    }
    if (msg.type === 'SHIELD_STORE_WALLET') {
      localStorage.setItem('shield_wallet', msg.address);
      sendResponse({ ok: true });
    }
    if (msg.type === 'SHIELD_CLEAR_WALLET') {
      localStorage.removeItem('shield_wallet');
      sendResponse({ ok: true });
    }
    if (msg.type === 'SHIELD_DEPOSIT') {
      const amt = msg.amount || '5';
      const rec = msg.recipient || 'A59AVvijPfVC62vxpWqHevgc5FEaQ6bEEmdvSdMYDebs';
      window.open(`https://phantom.app/ul/transfer?recipient=${rec}&amount=${amt}&splToken=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&label=Shield+Credits`, '_blank');
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === 'SHIELD_OPEN_BUY') {
      if (msg.token) {
        scan(msg.token).then((r) => {
          if (r && !r.blocked) openBuySafe(msg.token, r);
          else globalThis.ShieldLifi?.openSwapModal({ tokenAddress: msg.token });
        });
      }
      sendResponse({ ok: true });
      return true;
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // Utils
  // ─────────────────────────────────────────────────────────────────
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }

  // ─────────────────────────────────────────────────────────────────
  // Boot
  // ─────────────────────────────────────────────────────────────────
  function start() {
    console.log('[Shield] ⛨ Active — API:', SHIELD_API);
    setTimeout(detectURL, 1500);
    setTimeout(scanText, 2500);

    // Observe DOM mutations for dynamic content (SPAs)
    const mo = new MutationObserver(() => scheduleTextScan());
    mo.observe(document.body, { childList: true, subtree: true, characterData: false });

    // Watch URL changes
    let lastURL = location.href;
    setInterval(() => {
      if (location.href !== lastURL) {
        lastURL = location.href;
        closeBar();
        setTimeout(detectURL, 1000);
      }
    }, 1500);

    // Hide tooltip on scroll
    window.addEventListener('scroll', hideTooltip, { passive: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
