'use strict';
/**
 * Servizio Solana / Phantom / Pump.fun (zero dipendenze esterne, fetch nativo).
 * - Decodifica chiave privata Base58 (64 byte secretKey o 32 byte seed) o JSON array di byte.
 * - Firma transazioni versioned (v0) restituite da PumpPortal Local Trade API.
 * - Controlli sicurezza on-chain: mint/freeze authority, top holders, wallet tokens e panic sell-all.
 */
const crypto = require('crypto');

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = (() => {
  const m = new Map();
  for (let i = 0; i < BASE58_ALPHABET.length; i++) m.set(BASE58_ALPHABET[i], i);
  return m;
})();

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

function decodeBase58(str) {
  const s = String(str || '').trim();
  if (!s) throw new Error('Stringa Base58 vuota');
  const bytes = [0];
  for (let i = 0; i < s.length; i++) {
    const val = BASE58_MAP.get(s[i]);
    if (val === undefined) throw new Error('Carattere Base58 non valido');
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let i = 0; i < s.length && s[i] === '1'; i++) bytes.push(0);
  return Buffer.from(bytes.reverse());
}

function encodeBase58(buf) {
  const b = Buffer.from(buf);
  if (!b.length) return '';
  const digits = [0];
  for (let i = 0; i < b.length; i++) {
    let carry = b[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '';
  for (let i = 0; i < b.length && b[i] === 0; i++) out += '1';
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]];
  return out;
}

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function signEd25519(messageBytes, seed32) {
  const keyObj = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed32]),
    format: 'der',
    type: 'pkcs8'
  });
  return crypto.sign(null, messageBytes, keyObj);
}

function parseKeypair(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  let secretBytes;
  if (trimmed.startsWith('[')) {
    const arr = JSON.parse(trimmed);
    if (!Array.isArray(arr)) throw new Error('SOLANA_PRIVATE_KEY JSON non valido');
    secretBytes = Buffer.from(arr);
  } else {
    secretBytes = decodeBase58(trimmed);
  }
  if (secretBytes.length === 64) {
    const seed = secretBytes.subarray(0, 32);
    const pub = secretBytes.subarray(32, 64);
    return { secretKey: secretBytes, seed, publicKeyBytes: pub, publicKey: encodeBase58(pub) };
  }
  if (secretBytes.length === 32) {
    const keyObj = crypto.createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519_PREFIX, secretBytes]),
      format: 'der',
      type: 'pkcs8'
    });
    const spki = crypto.createPublicKey(keyObj).export({ format: 'der', type: 'spki' });
    const pub = spki.subarray(spki.length - 32);
    return { secretKey: Buffer.concat([secretBytes, pub]), seed: secretBytes, publicKeyBytes: pub, publicKey: encodeBase58(pub) };
  }
  throw new Error('SOLANA_PRIVATE_KEY deve essere 32 o 64 byte (Base58 o array JSON)');
}

function readCompactU16(buf, offset) {
  let value = 0, shift = 0, pos = offset;
  for (;;) {
    if (pos >= buf.length) throw new Error('Compact-u16 fuori dai limiti');
    const elem = buf[pos++];
    value |= (elem & 0x7f) << shift;
    if ((elem & 0x80) === 0) break;
    shift += 7;
  }
  return { value, nextOffset: pos };
}

function signVersionedTransaction(txBytes, keypair) {
  const buf = Buffer.from(txBytes);
  const sigCountInfo = readCompactU16(buf, 0);
  const sigCount = sigCountInfo.value;
  const sigsStart = sigCountInfo.nextOffset;
  const msgStart = sigsStart + sigCount * 64;
  if (msgStart >= buf.length) throw new Error('Transazione versioned troncata');

  const message = buf.subarray(msgStart);
  const staticAccountKeysCountInfo = readCompactU16(message, 3);
  const staticKeysStart = staticAccountKeysCountInfo.nextOffset;
  const staticKeysCount = staticAccountKeysCountInfo.value;

  let signerIndex = -1;
  for (let i = 0; i < staticKeysCount; i++) {
    const start = staticKeysStart + i * 32;
    const end = start + 32;
    if (end > message.length) break;
    if (message.subarray(start, end).equals(keypair.publicKeyBytes)) {
      signerIndex = i;
      break;
    }
  }
  if (signerIndex < 0 || signerIndex >= sigCount) {
    throw new Error('Wallet del server non presente tra i firmatari richiesti dalla transazione');
  }

  const signature = signEd25519(message, keypair.seed);
  const signed = Buffer.from(buf);
  signature.copy(signed, sigsStart + signerIndex * 64);
  return signed;
}

class PumpFunService {
  constructor({ log } = {}) {
    this.log = log || (() => {});
    this.rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
    this.portalUrl = process.env.PUMPPORTAL_API_URL || 'https://pumpportal.fun/api/trade-local';
    this.keypair = null;
    this.initError = '';
    try {
      if (process.env.SOLANA_PRIVATE_KEY) {
        this.keypair = parseKeypair(process.env.SOLANA_PRIVATE_KEY);
        this.log('ok', `Wallet Solana/Phantom configurato: ${this.keypair.publicKey}`);
      }
    } catch (e) {
      this.initError = e.message;
      this.log('err', `SOLANA_PRIVATE_KEY non valida: ${e.message}`);
    }
  }

  isConfigured() { return !!this.keypair; }
  getWalletAddress() { return this.keypair ? this.keypair.publicKey : ''; }

  validateAddress(addr, label = 'Indirizzo Solana') {
    const m = String(addr || '').trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)) throw new Error(`${label} non valido (Base58)`);
    const decoded = decodeBase58(m);
    if (decoded.length !== 32) throw new Error(`${label} non valido (lunghezza chiave != 32 byte)`);
    return m;
  }

  validateMint(mint) {
    return this.validateAddress(mint, 'Mint / Contract Address');
  }

  async rpc(method, params = []) {
    const r = await fetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(12000)
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) throw new Error(`RPC HTTP ${r.status}`);
    if (j.error) throw new Error(`RPC ${j.error.message || JSON.stringify(j.error)}`);
    return j.result;
  }

  async getSolBalanceFor(address) {
    const owner = this.validateAddress(address, 'Wallet Solana');
    const res = await this.rpc('getBalance', [owner, { commitment: 'confirmed' }]);
    return (res?.value ?? 0) / 1e9;
  }

  async getSolBalance() {
    if (!this.keypair) return null;
    return this.getSolBalanceFor(this.keypair.publicKey);
  }

  async getWalletTokensFor(address) {
    const owner = this.validateAddress(address, 'Wallet Solana');
    const byMint = new Map();
    for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      try {
        const res = await this.rpc('getTokenAccountsByOwner', [
          owner,
          { programId },
          { encoding: 'jsonParsed', commitment: 'confirmed' }
        ]);
        for (const item of res?.value || []) {
          const info = item?.account?.data?.parsed?.info;
          if (!info) continue;
          const mint = info.mint;
          const uiAmount = Number(info.tokenAmount?.uiAmount ?? 0);
          const decimals = Number(info.tokenAmount?.decimals ?? 0);
          const rawAmount = String(info.tokenAmount?.amount ?? '0');
          if (!mint || uiAmount <= 0) continue;
          const prev = byMint.get(mint);
          if (prev) {
            prev.amount += uiAmount;
            prev.rawAmount = (BigInt(prev.rawAmount) + BigInt(rawAmount)).toString();
          } else {
            byMint.set(mint, { mint, amount: uiAmount, decimals, rawAmount, programId });
          }
        }
      } catch (_) { /* ignora programmi non supportati dall'RPC */ }
    }
    return [...byMint.values()].sort((a, b) => b.amount - a.amount);
  }

  async getWalletTokens() {
    if (!this.keypair) return [];
    return this.getWalletTokensFor(this.keypair.publicKey);
  }

  async inspectMint(mint) {
    const validMint = this.validateMint(mint);
    const [supplyRes, acctRes, largestRes, walletTokens] = await Promise.all([
      this.rpc('getTokenSupply', [validMint, { commitment: 'confirmed' }]).catch(() => null),
      this.rpc('getAccountInfo', [validMint, { encoding: 'jsonParsed', commitment: 'confirmed' }]).catch(() => null),
      this.rpc('getTokenLargestAccounts', [validMint, { commitment: 'confirmed' }]).catch(() => ({ value: [] })),
      this.getWalletTokens().catch(() => [])
    ]);

    const parsedInfo = acctRes?.value?.data?.parsed?.info || {};
    const supplyUi = Number(supplyRes?.value?.uiAmount ?? 0);
    const decimals = Number(supplyRes?.value?.decimals ?? parsedInfo.decimals ?? 0);

    const topHolders = (largestRes?.value || []).slice(0, 5).map(h => {
      const ui = Number(h.uiAmount ?? 0);
      const pct = supplyUi > 0 ? (ui / supplyUi) * 100 : 0;
      return { address: h.address, amount: ui, pct: +pct.toFixed(2) };
    });

    const walletToken = walletTokens.find(t => t.mint === validMint) || null;
    const top1Pct = topHolders[0]?.pct ?? null;
    const top5Pct = +topHolders.reduce((s, x) => s + x.pct, 0).toFixed(2);

    return {
      mint: validMint,
      exists: !!acctRes?.value,
      decimals,
      supplyUi,
      mintAuthority: parsedInfo.mintAuthority || null,
      freezeAuthority: parsedInfo.freezeAuthority || null,
      walletBalanceUi: walletToken ? walletToken.amount : 0,
      walletBalanceRaw: walletToken ? walletToken.rawAmount : '0',
      topHolders,
      top1Pct,
      top5Pct
    };
  }

  async assertSafetyChecks(mint, { blockFreeze = true, blockMintAuth = true } = {}) {
    if (!blockFreeze && !blockMintAuth) return;
    const meta = await this.inspectMint(mint);
    if (!meta.exists) return;
    if (blockFreeze && meta.freezeAuthority) {
      throw new Error(`Bloccato: Freeze Authority attiva (${meta.freezeAuthority})`);
    }
    if (blockMintAuth && meta.mintAuthority) {
      throw new Error(`Bloccato: Mint Authority attiva (${meta.mintAuthority})`);
    }
  }

  async sendPortalTrade(body) {
    if (!this.keypair) {
      throw new Error(this.initError || 'SOLANA_PRIVATE_KEY non configurata sul server');
    }
    const res = await fetch(this.portalUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`PumpPortal ${res.status}: ${txt.slice(0, 180)}`);
    }
    const rawTx = Buffer.from(await res.arrayBuffer());
    const signedTx = signVersionedTransaction(rawTx, this.keypair);
    const sig = await this.rpc('sendTransaction', [
      signedTx.toString('base64'),
      { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 }
    ]);
    return sig;
  }

  async buy({ mint, solAmount, slippagePct = 15, priorityFeeSol = 0.0015, pool = 'auto', blockFreeze = true, blockMintAuth = true }) {
    const validMint = this.validateMint(mint);
    const amount = Number(solAmount);
    if (!isFinite(amount) || amount <= 0) throw new Error('Importo SOL non valido');
    await this.assertSafetyChecks(validMint, { blockFreeze, blockMintAuth });

    const signature = await this.sendPortalTrade({
      publicKey: this.keypair.publicKey,
      action: 'buy',
      mint: validMint,
      denominatedInSol: 'true',
      amount,
      slippage: Number(slippagePct) || 15,
      priorityFee: Number(priorityFeeSol) || 0.0015,
      pool: pool || 'auto'
    });
    this.log('ok', `SOLANA BUY ${amount} SOL su ${validMint} · tx ${signature}`);
    return { ok: true, action: 'buy', mint: validMint, solAmount: amount, signature };
  }

  async sell({ mint, amount = '100%', slippagePct = 25, priorityFeeSol = 0.0015, pool = 'auto' }) {
    const validMint = this.validateMint(mint);
    const tokens = await this.getWalletTokens();
    const holding = tokens.find(t => t.mint === validMint);
    if (!holding || holding.amount <= 0) throw new Error('Nessun saldo del token nel wallet');

    let sellAmount;
    const rawStr = String(amount).trim();
    if (rawStr.endsWith('%')) {
      const pct = Math.min(100, Math.max(1, parseFloat(rawStr)));
      sellAmount = pct === 100 ? holding.rawAmount : `${pct}%`;
    } else {
      const uiAmt = Number(rawStr);
      if (!isFinite(uiAmt) || uiAmt <= 0) throw new Error('Quantità di vendita non valida');
      sellAmount = Math.min(uiAmt, holding.amount);
    }

    const signature = await this.sendPortalTrade({
      publicKey: this.keypair.publicKey,
      action: 'sell',
      mint: validMint,
      denominatedInSol: 'false',
      amount: sellAmount,
      slippage: Number(slippagePct) || 25,
      priorityFee: Number(priorityFeeSol) || 0.0015,
      pool: pool || 'auto'
    });
    this.log('ok', `SOLANA SELL (${rawStr}) ${validMint} · tx ${signature}`);
    return { ok: true, action: 'sell', mint: validMint, amount: sellAmount, signature };
  }

  async panicSellAll() {
    if (!this.keypair) return [];
    const tokens = await this.getWalletTokens();
    const results = [];
    for (const t of tokens) {
      if (t.mint === WSOL_MINT) continue;
      try {
        const r = await this.sell({ mint: t.mint, amount: '100%', slippagePct: 40, priorityFeeSol: 0.002, pool: 'auto' });
        results.push({ mint: t.mint, ok: true, signature: r.signature });
      } catch (e) {
        results.push({ mint: t.mint, ok: false, error: e.message });
      }
    }
    return results;
  }
}

module.exports = { PumpFunService };
