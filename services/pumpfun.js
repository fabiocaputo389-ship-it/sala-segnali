'use strict';

const bs58 = require('bs58');
const { Connection, Keypair, PublicKey, VersionedTransaction } = require('@solana/web3.js');

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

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

  async getTokenBalanceUi(mint) {
    if (!this.keypair) return 0;
    const pk = new PublicKey(this.validateMint(mint));
    const accounts = await this.connection.getParsedTokenAccountsByOwner(this.keypair.publicKey, { mint: pk });
    return (accounts.value || []).reduce(
      (s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmount || 0),
      0
    );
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
    const [info, largest, walletBalance] = await Promise.all([
      this.connection.getParsedAccountInfo(pk),
      this.connection.getTokenLargestAccounts(pk).catch(() => null),
      this.getTokenBalanceUi(validMint).catch(() => 0)
    ]);
    const parsed = info?.value?.data?.parsed?.info || null;
    return {
      mint: validMint,
      exists: !!info?.value,
      ownerProgram: info?.value?.owner?.toBase58?.() || null,
      decimals: parsed?.decimals ?? null,
      supply: parsed?.supply ?? null,
      mintAuthority: parsed?.mintAuthority ?? null,
      freezeAuthority: parsed?.freezeAuthority ?? null,
      walletBalanceUi: walletBalance,
      topHolders: (largest?.value || []).slice(0, 5).map(h => ({
        address: h.address.toBase58(),
        uiAmount: h.uiAmount
      }))
    };
  }

  async _buildSimulateAndSend(payload) {
    if (!this.keypair) throw new Error('SOLANA_PRIVATE_KEY non impostata sul server');
    if (this._busy) throw new Error('Esecuzione Solana già in corso');
    this._busy = true;
    try {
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
    } finally {
      this._busy = false;
    }
  }

  async buy({ mint, solAmount, slippagePct = 15, priorityFeeSol = 0.0015, pool = 'auto', blockFreeze = true }) {
    const validMint = this.validateMint(mint);
    const amount = Number(solAmount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Importo SOL non valido');

    if (blockFreeze) {
      const meta = await this.inspectMint(validMint);
      if (meta.freezeAuthority) throw new Error('Bloccato: freezeAuthority attiva');
    }

    const r = await this._buildSimulateAndSend({
      action: 'buy',
      mint: validMint,
      amount,
      denominatedInSol: 'true',
      slippage: Number(slippagePct),
      priorityFee: Number(priorityFeeSol),
      pool
    });
    const balanceAfter = await this.getTokenBalanceUi(validMint).catch(() => null);
    this.log('ok', `PUMP BUY ${validMint} · ${amount} SOL · tx ${r.signature}`);
    return { ...r, mint: validMint, balanceAfter };
  }

  async sell({ mint, amount = '100%', slippagePct = 25, priorityFeeSol = 0.002, pool = 'auto' }) {
    const validMint = this.validateMint(mint);
    const r = await this._buildSimulateAndSend({
      action: 'sell',
      mint: validMint,
      amount: String(amount),
      denominatedInSol: 'false',
      slippage: Number(slippagePct),
      priorityFee: Number(priorityFeeSol),
      pool
    });
    const balanceAfter = await this.getTokenBalanceUi(validMint).catch(() => null);
    this.log('ok', `PUMP SELL ${validMint} (${amount}) · tx ${r.signature}`);
    return { ...r, mint: validMint, balanceAfter };
  }

  async panicSellAll(slippagePct = 40, priorityFeeSol = 0.004) {
    if (!this.keypair) return [];
    const tokens = await this.getWalletTokens().catch(() => []);
    const results = [];
    for (const t of tokens) {
      try {
        const r = await this.sell({ mint: t.mint, amount: '100%', slippagePct, priorityFeeSol });
        results.push({ mint: t.mint, ok: true, signature: r.signature });
      } catch (e) {
        results.push({ mint: t.mint, ok: false, error: e.message });
      }
    }
    return results;
  }
}

module.exports = { PumpFunService };
