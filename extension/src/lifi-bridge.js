/**
 * SHIELD — LI.FI Wallet Bridge (MAIN world)
 *
 * Lives in the page's MAIN world so it has direct access to window.solana and
 * window.ethereum. The content script (isolated world) talks to this via
 * window.postMessage.
 *
 * For Solana transactions we dynamically load @solana/web3.js (vendored from
 * this extension) so VersionedTransaction.deserialize works — Phantom's
 * signAndSendTransaction requires a real VersionedTransaction instance.
 *
 * Message protocol (from isolated world → bridge):
 *   { type: 'SHIELD_LIFI_REQ', id, action, payload }
 *
 *   action ∈ {
 *     'detectWallets',
 *     'connectSolana', 'connectEvm',
 *     'signAndSendSolana',   // payload: { txBase64, rpcUrl? }
 *     'signAndSendEvm',      // payload: { tx }
 *     'switchEvmChain',      // payload: { chainId }
 *     'getEvmAddress', 'getSolanaAddress'
 *   }
 *
 * Response: { type: 'SHIELD_LIFI_RES', id, ok, data?, error? }
 */
(() => {
  'use strict';
  if (window.__SHIELD_BRIDGE_LOADED__) return;
  window.__SHIELD_BRIDGE_LOADED__ = true;

  const LOG = (...a) => console.log('[Shield Bridge]', ...a);
  const PUBLIC_SOLANA_RPC = 'https://api.mainnet-beta.solana.com';

  function reply(id, ok, data, error) {
    window.postMessage({ type: 'SHIELD_LIFI_RES', id, ok, data, error }, '*');
  }

  // ─────────────────────────────────────────────────────────────────
  // Solana web3.js loader (vendored — injected by isolated content script)
  // ─────────────────────────────────────────────────────────────────
  //
  // The isolated-world content script posts { type: 'SHIELD_SOL_WEB3_URL', url }
  // once on boot so we know where to fetch the vendored bundle. We then inject
  // it as a <script> tag into the page to make `solanaWeb3` available globally.
  let solanaWeb3Promise = null;

  function getSolanaWeb3() {
    if (window.solanaWeb3) return Promise.resolve(window.solanaWeb3);
    if (solanaWeb3Promise) return solanaWeb3Promise;

    solanaWeb3Promise = new Promise((resolve, reject) => {
      // Request URL from content script (has access to chrome.runtime.getURL)
      const reqId = `solweb3_${Date.now()}`;
      const listener = (ev) => {
        if (ev.source !== window) return;
        const m = ev.data;
        if (!m || m.type !== 'SHIELD_SOL_WEB3_URL_RES' || m.id !== reqId) return;
        window.removeEventListener('message', listener);
        const url = m.url;
        if (!url) { reject(new Error('No web3.js URL from extension')); return; }
        const s = document.createElement('script');
        s.src = url;
        s.onload = () => {
          if (window.solanaWeb3) resolve(window.solanaWeb3);
          else reject(new Error('web3.js loaded but solanaWeb3 global missing'));
        };
        s.onerror = () => reject(new Error('Failed to load vendored @solana/web3.js'));
        (document.head || document.documentElement).appendChild(s);
      };
      window.addEventListener('message', listener);
      window.postMessage({ type: 'SHIELD_SOL_WEB3_URL_REQ', id: reqId }, '*');

      // Timeout after 10s
      setTimeout(() => {
        window.removeEventListener('message', listener);
        if (!window.solanaWeb3) reject(new Error('Timed out loading @solana/web3.js'));
      }, 10000);
    });
    return solanaWeb3Promise;
  }

  // ─────────────────────────────────────────────────────────────────
  // Wallet detection + connection
  // ─────────────────────────────────────────────────────────────────
  function getSolanaProvider() {
    return window.phantom?.solana ||
      (window.solana?.isPhantom ? window.solana : null) ||
      window.solana || null;
  }

  function getEvmProvider() {
    return window.ethereum || null;
  }

  async function detectWallets() {
    return {
      solana: !!getSolanaProvider(),
      solanaIsPhantom: !!(window.phantom?.solana?.isPhantom || window.solana?.isPhantom),
      evm: !!getEvmProvider(),
      evmIsMetaMask: !!(window.ethereum?.isMetaMask),
    };
  }

  async function connectSolana() {
    const provider = getSolanaProvider();
    if (!provider) throw new Error('No Solana wallet found. Install Phantom from phantom.app');
    const resp = await provider.connect();
    return { address: resp.publicKey.toString() };
  }

  async function connectEvm() {
    const provider = getEvmProvider();
    if (!provider) throw new Error('No EVM wallet found. Install MetaMask or another EVM wallet.');
    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    const chainIdHex = await provider.request({ method: 'eth_chainId' });
    return { address: accounts[0], chainId: parseInt(chainIdHex, 16) };
  }

  async function getSolanaAddress() {
    const provider = getSolanaProvider();
    if (!provider?.publicKey) return { address: null };
    return { address: provider.publicKey.toString() };
  }

  async function getEvmAddress() {
    const provider = getEvmProvider();
    if (!provider) return { address: null };
    try {
      const accounts = await provider.request({ method: 'eth_accounts' });
      const chainIdHex = await provider.request({ method: 'eth_chainId' });
      return { address: accounts[0] || null, chainId: parseInt(chainIdHex, 16) };
    } catch { return { address: null }; }
  }

  async function switchEvmChain({ chainId }) {
    const provider = getEvmProvider();
    if (!provider) throw new Error('No EVM wallet');
    const hex = '0x' + Number(chainId).toString(16);
    try {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hex }] });
      return { chainId: Number(chainId) };
    } catch (err) {
      if (err?.code === 4902) {
        throw new Error(`Chain ${chainId} is not added to your wallet. Please add it first.`);
      }
      throw err;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // EVM tx sign & send
  // ─────────────────────────────────────────────────────────────────
  async function signAndSendEvm({ tx }) {
    const provider = getEvmProvider();
    if (!provider) throw new Error('No EVM wallet');

    if (tx.chainId) {
      const currentHex = await provider.request({ method: 'eth_chainId' });
      if (parseInt(currentHex, 16) !== Number(tx.chainId)) {
        await switchEvmChain({ chainId: tx.chainId });
      }
    }

    const accounts = await provider.request({ method: 'eth_accounts' });
    const from = accounts[0];
    if (!from) throw new Error('No account connected');

    const params = {
      from,
      to: tx.to,
      data: tx.data,
      value: tx.value || '0x0',
    };
    if (tx.gasLimit) params.gas = tx.gasLimit;
    if (tx.gasPrice) params.gasPrice = tx.gasPrice;
    if (tx.maxFeePerGas) params.maxFeePerGas = tx.maxFeePerGas;
    if (tx.maxPriorityFeePerGas) params.maxPriorityFeePerGas = tx.maxPriorityFeePerGas;

    const hash = await provider.request({
      method: 'eth_sendTransaction',
      params: [params],
    });
    return { txHash: hash, from };
  }

  // ─────────────────────────────────────────────────────────────────
  // Solana tx sign & send (real VersionedTransaction path)
  // ─────────────────────────────────────────────────────────────────
  async function signAndSendSolana({ txBase64, rpcUrl }) {
    const provider = getSolanaProvider();
    if (!provider) throw new Error('No Solana wallet found. Install Phantom.');
    if (!provider.publicKey) await provider.connect();

    const web3 = await getSolanaWeb3();
    const raw = Uint8Array.from(atob(txBase64), c => c.charCodeAt(0));
    const tx = web3.VersionedTransaction.deserialize(raw);

    // Preferred: Phantom's signAndSendTransaction (refreshes blockhash if stale)
    if (typeof provider.signAndSendTransaction === 'function') {
      const res = await provider.signAndSendTransaction(tx);
      const signature = res.signature || res;
      return { signature };
    }

    // Fallback: signTransaction → submit via public RPC
    const signed = await provider.signTransaction(tx);
    const connection = new web3.Connection(rpcUrl || PUBLIC_SOLANA_RPC, 'confirmed');
    const signature = await connection.sendRawTransaction(signed.serialize(), {
      skipPreflight: true,
      maxRetries: 5,
    });
    return { signature };
  }

  // ─────────────────────────────────────────────────────────────────
  // Router
  // ─────────────────────────────────────────────────────────────────
  window.addEventListener('message', async (ev) => {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || msg.type !== 'SHIELD_LIFI_REQ') return;

    const { id, action, payload } = msg;
    try {
      let data;
      switch (action) {
        case 'detectWallets':     data = await detectWallets(); break;
        case 'connectSolana':     data = await connectSolana(); break;
        case 'connectEvm':        data = await connectEvm(); break;
        case 'getSolanaAddress':  data = await getSolanaAddress(); break;
        case 'getEvmAddress':     data = await getEvmAddress(); break;
        case 'switchEvmChain':    data = await switchEvmChain(payload || {}); break;
        case 'signAndSendEvm':    data = await signAndSendEvm(payload || {}); break;
        case 'signAndSendSolana': data = await signAndSendSolana(payload || {}); break;
        default: throw new Error(`Unknown action: ${action}`);
      }
      reply(id, true, data);
    } catch (err) {
      LOG('error in', action, err);
      reply(id, false, null, err?.message || String(err));
    }
  });

  LOG('ready');
})();
