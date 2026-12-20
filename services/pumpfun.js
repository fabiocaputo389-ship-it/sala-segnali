'use strict';

const bs58 = require('bs58');
const { Connection, Keypair, PublicKey, VersionedTransaction } = require('@solana/web3.js');

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

class PumpFunService {
  constructor(opts = {}) {
    this.rpcUrl = opts.rpcUrl || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
    this.connection = new Connection(this.rpcUrl, { commitment: 'confirmed' });
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.keypair = this._loadKeypair(process.env.SOLANA_PRIVATE_KEY || '');
    this._busy = false;
  }

  _loadKeypair(secret) {
    if (!secret) return null;
    const raw = secret.trim();
    if (raw.startsWith('[')) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
    }
    return Keypair.fromSecretKey(bs58.decode(raw));
  }

  isConfigured() {
    return !!this.keypair;
  }

  getWalletAddress() {
    return this.keypair ? this.keypair.publicKey.toBase58() : '';
  }

  validateAddress(addr, label = 'Indirizzo Solana') {
    const m = String(addr || '').trim();
    if (!BASE58_RE.test(m)) throw new Error(`${label} non valido`);
    return m;
  }

  validateMint(mint) {
    return this.validateAddress(mint, 'Contract Address (mint) Solana');
  }

  async getSolBalanceFor(address) {
    const pk = new PublicKey(this.validateAddress(address, 'Wallet Solana'));
    const lamports = await this.connection.getBalance(pk, 'confirmed');
    return lamports / 1e9;
  }

  async getSolBalance() {
    if (!this.keypair) return null;
    return this.getSolBalanceFor(this.keypair.publicKey.toBase58());
  }

  async getTokenBalanceRawAndUi(mint) {
    if (!this.keypair) return { raw: '0', ui: 0, decimals: 0 };
    const pk = new PublicKey(this.validateMint(mint));
    const [v1, v2] = await Promise.all([
      this.connection.getParsedTokenAccountsByOwner(this.keypair.publicKey, { programId: TOKEN_PROGRAM_ID }).catch(() => ({ value: [] })),
      this.connection.getParsedTokenAccountsByOwner(this.keypair.publicKey, { programId: TOKEN_2022_PROGRAM_ID }).catch(() => ({ value: [] }))
    ]);
    let rawSum = 0n;
    let uiSum = 0;
    let decimals = 0;
    for (const a of [...(v1.value || []), ...(v2.value || [])]) {
      const info = a.account?.data?.parsed?.info;
      if (!info || info.mint !== mint) continue;
      rawSum += BigInt(info.tokenAmount.amount || '0');
      uiSum += Number(info.tokenAmount.uiAmount || 0);
      decimals = Number(info.tokenAmount.decimals || 0);
    }
    return { raw: rawSum.toString(), ui: uiSum, decimals };
  }

  async getTokenBalanceUi(mint) {
    const b = await this.getTokenBalanceRawAndUi(mint);
    return b.ui;
  }

  async getWalletTokensFor(address) {
    const pk = new PublicKey(this.validateAddress(address, 'Wallet Solana'));
    const [v1, v2] = await Promise.all([
      this.connection.getParsedTokenAccountsByOwner(pk, { programId: TOKEN_PROGRAM_ID }).catch(() => ({ value: [] })),
      this.connection.getParsedTokenAccountsByOwner(pk, { programId: TOKEN_2022_PROGRAM_ID }).catch(() => ({ value: [] }))
    ]);
    return [...(v1.value || []), ...(v2.value || [])]
      .map(a => {
        const info = a.account.data.parsed.info;
        return {
          mint: info.mint,
          amount: Number(info.tokenAmount.uiAmount || 0),
          rawAmount: String(info.tokenAmount.amount || '0'),
          decimals: info.tokenAmount.decimals
        };
      })
      .filter(t => t.amount > 0);
  }

  async getWalletTokens() {
    if (!this.keypair) return [];
    return this.getWalletTokensFor(this.keypair.publicKey.toBase58());
  }

  async inspectMint(mint) {
    const validMint = this.validateMint(mint);
    const pk = new PublicKey(validMint);
    const [infoRes, largestRes, balRes] = await Promise.allSettled([
      this.connection.getParsedAccountInfo(pk),
      this.connection.getTokenLargestAccounts(pk),
      this.getTokenBalanceRawAndUi(validMint)
    ]);
    const info = infoRes.status === 'fulfilled' ? infoRes.value : null;
    const largest = largestRes.status === 'fulfilled' ? largestRes.value : null;
    const bal = balRes.status === 'fulfilled' ? balRes.value : { raw: '0', ui: 0, decimals: 0 };
    const parsed = info?.value?.data?.parsed?.info || null;
    const supplyNum = parsed?.supply ? Number(parsed.supply) / Math.pow(10, parsed.decimals || 0) : null;
    const holders = (largest?.value || []).slice(0, 5).map(h => ({
      address: h.address.toBase58(),
      uiAmount: h.uiAmount,
      pctSupply: supplyNum && h.uiAmount != null ? (h.uiAmount / supplyNum) * 100 : null
    }));
    const top1Pct = holders[0]?.pctSupply ?? null;
    const top5Pct = holders.reduce((s, h) => s + (h.pctSupply || 0), 0);

    return {
      mint: validMint,
      exists: !!info?.value,
      ownerProgram: info?.value?.owner?.toBase58?.() || null,
      decimals: parsed?.decimals ?? null,
      supply: parsed?.supply ?? null,
      mintAuthority: parsed?.mintAuthority ?? null,
      freezeAuthority: parsed?.freezeAuthority ?? null,
      walletBalanceUi: bal.ui,
      walletBalanceRaw: bal.raw,
      topHolders: holders,
      top1Pct,
      top5Pct
    };
  }

  async _simulateAndSendTx(tx) {
    tx.sign([this.keypair]);
    const sim = await this.connection.simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: true
    });
    if (sim.value.err) {
      throw new Error(`Simulazione fallita: ${JSON.stringify(sim.value.err)}`);
    }
    const sig = await this.connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
      maxRetries: 3
    });
    const latest = await this.connection.getLatestBlockhash('confirmed');
    const conf = await this.connection.confirmTransaction({ signature: sig, ...latest }, 'confirmed');
    if (conf.value.err) {
      throw new Error(`Tx fallita on-chain: ${JSON.stringify(conf.value.err)}`);
    }
    return { signature: sig, unitsConsumed: sim.value.unitsConsumed || 0 };
  }

  async _swapJupiter({ inputMint, outputMint, amountRaw, slippagePct = 15, priorityFeeSol = 0.0015 }) {
    const slippageBps = Math.max(10, Math.min(9900, Math.round(Number(slippagePct) * 100)));
    const bases = [
      process.env.JUPITER_API_URL || 'https://lite-api.jup.ag/swap/v1',
      'https://api.jup.ag/swap/v1'
    ];
    let quote = null;
    let baseUsed = bases[0];
    let lastErr = '';

    for (const base of bases) {
      try {
        const qUrl = `${base}/quote?inputMint=${encodeURIComponent(inputMint)}&outputMint=${encodeURIComponent(outputMint)}&amount=${encodeURIComponent(String(amountRaw))}&slippageBps=${slippageBps}`;
        const qr = await fetch(qUrl, { signal: AbortSignal.timeout(9000) });
        if (!qr.ok) { lastErr = `Jupiter quote ${qr.status}`; continue; }
        quote = await qr.json();
        if (!quote || !quote.outAmount) { lastErr = 'Nessuna rotta Jupiter'; continue; }
        baseUsed = base;
        break;
      } catch (e) {
        lastErr = e.message;
      }
    }
    if (!quote) throw new Error(`Jupiter non disponibile (${lastErr})`);

    const prioLamports = Math.max(0, Math.round(Number(priorityFeeSol) * 1e9));
    const sr = await fetch(`${baseUsed}/swap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: this.keypair.publicKey.toBase58(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: prioLamports || 'auto'
      }),
      signal: AbortSignal.timeout(12000)
    });
    if (!sr.ok) {
      const txt = await sr.text();
      throw new Error(`Jupiter swap ${sr.status}: ${txt.slice(0, 180)}`);
    }
    const sj = await sr.json();
    if (!sj.swapTransaction) throw new Error('swapTransaction assente da Jupiter');

    const tx = VersionedTransaction.deserialize(Buffer.from(sj.swapTransaction, 'base64'));
    const sent = await this._simulateAndSendTx(tx);
    return {
      ...sent,
      route: 'jupiter',
      outAmount: quote.outAmount,
      priceImpactPct: quote.priceImpactPct ? Number(quote.priceImpactPct) : null
    };
  }

  async _swapPumpPortal(payload) {
    const res = await fetch('https://pumpportal.fun/api/trade-local', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        publicKey: this.keypair.publicKey.toBase58(),
        ...payload
      }),
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`PumpPortal ${res.status}: ${txt.slice(0, 180)}`);
    }
    const tx = VersionedTransaction.deserialize(new Uint8Array(await res.arrayBuffer()));
    const sent = await this._simulateAndSendTx(tx);
    return { ...sent, route: 'pumpportal' };
  }

  async buy({ mint, solAmount, slippagePct = 15, priorityFeeSol = 0.0015, pool = 'auto', blockFreeze = true, blockMintAuth = false }) {
    if (!this.keypair) throw new Error('SOLANA_PRIVATE_KEY non impostata sul server');
    if (this._busy) throw new Error('Esecuzione Solana già in corso');
    const validMint = this.validateMint(mint);
    const amount = Number(solAmount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Importo SOL non valido');

    if (blockFreeze || blockMintAuth) {
      const meta = await this.inspectMint(validMint);
      if (blockFreeze && meta.freezeAuthority) throw new Error('Bloccato: freezeAuthority attiva');
      if (blockMintAuth && meta.mintAuthority) throw new Error('Bloccato: mintAuthority attiva');
    }

    this._busy = true;
    try {
      let r;
      if (pool === 'jupiter') {
        r = await this._swapJupiter({
          inputMint: WSOL_MINT,
          outputMint: validMint,
          amountRaw: Math.round(amount * 1e9),
          slippagePct,
          priorityFeeSol
        });
      } else {
        try {
          r = await this._swapPumpPortal({
            action: 'buy',
            mint: validMint,
            amount,
            denominatedInSol: 'true',
            slippage: Number(slippagePct),
            priorityFee: Number(priorityFeeSol),
            pool
          });
        } catch (pumpErr) {
          if (pool !== 'auto') throw pumpErr;
          r = await this._swapJupiter({
            inputMint: WSOL_MINT,
            outputMint: validMint,
            amountRaw: Math.round(amount * 1e9),
            slippagePct,
            priorityFeeSol
          });
        }
      }

      const balAfter = await this.getTokenBalanceRawAndUi(validMint).catch(() => ({ ui: null, raw: null }));
      this.log('ok', `PHANTOM BUY [${r.route}] ${validMint} · ${amount} SOL · tx ${r.signature}`);
      return { ...r, mint: validMint, balanceAfter: balAfter.ui, rawBalanceAfter: balAfter.raw };
    } finally {
      this._busy = false;
    }
  }

  async sell({ mint, amount = '100%', slippagePct = 25, priorityFeeSol = 0.002, pool = 'auto' }) {
    if (!this.keypair) throw new Error('SOLANA_PRIVATE_KEY non impostata sul server');
    if (this._busy) throw new Error('Esecuzione Solana già in corso');
    const validMint = this.validateMint(mint);
    const balBefore = await this.getTokenBalanceRawAndUi(validMint);
    if (BigInt(balBefore.raw || '0') <= 0n) throw new Error('Saldo token 0 sul wallet');

    let sellAmountParam = String(amount);
    let rawToSell = BigInt(balBefore.raw);
    const pctMatch = sellAmountParam.trim().match(/^(\d+(?:\.\d+)?)%$/);
    if (pctMatch) {
      const pct = Math.max(1, Math.min(100, Number(pctMatch[1])));
      rawToSell = (rawToSell * BigInt(Math.round(pct * 100))) / 10000n;
      if (rawToSell <= 0n) rawToSell = BigInt(balBefore.raw);
    }

    this._busy = true;
    try {
      let r;
      if (pool === 'jupiter') {
        r = await this._swapJupiter({
          inputMint: validMint,
          outputMint: WSOL_MINT,
          amountRaw: rawToSell.toString(),
          slippagePct,
          priorityFeeSol
        });
      } else {
        try {
          r = await this._swapPumpPortal({
            action: 'sell',
            mint: validMint,
            amount: sellAmountParam,
            denominatedInSol: 'false',
            slippage: Number(slippagePct),
            priorityFee: Number(priorityFeeSol),
            pool
          });
        } catch (pumpErr) {
          if (pool !== 'auto') throw pumpErr;
          r = await this._swapJupiter({
            inputMint: validMint,
            outputMint: WSOL_MINT,
            amountRaw: rawToSell.toString(),
            slippagePct,
            priorityFeeSol
          });
        }
      }

      const balAfter = await this.getTokenBalanceRawAndUi(validMint).catch(() => ({ ui: null, raw: null }));
      this.log('ok', `PHANTOM SELL [${r.route}] ${validMint} (${sellAmountParam}) · tx ${r.signature}`);
      return { ...r, mint: validMint, balanceAfter: balAfter.ui, rawBalanceAfter: balAfter.raw };
    } finally {
      this._busy = false;
    }
  }

  async panicSellAll(slippagePct = 40, priorityFeeSol = 0.004) {
    if (!this.keypair) return [];
    const tokens = await this.getWalletTokens().catch(() => []);
    const results = [];
    for (const t of tokens) {
      if (t.mint === WSOL_MINT) continue;
      try {
        const r = await this.sell({ mint: t.mint, amount: '100%', slippagePct, priorityFeeSol, pool: 'auto' });
        results.push({ mint: t.mint, ok: true, signature: r.signature, route: r.route });
      } catch (e) {
        results.push({ mint: t.mint, ok: false, error: e.message });
      }
    }
    return results;
  }
}

module.exports = { PumpFunService };
