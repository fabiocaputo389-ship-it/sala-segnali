'use strict';
/**
 * SALA SEGNALI BINGX + PHANTOM/SOLANA BOT — server
 * Scanner multi-mercato + esecuzione reale su BingX Futures + bot mercato completo su Solana/Phantom.
 * Node >= 18 (usa fetch nativo).
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PumpFunService } = require('./services/pumpfun');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const CFG_FILE = path.join(DATA_DIR, 'config.json');
const PHANTOM_CFG_FILE = path.join(DATA_DIR, 'phantom_config.json');
const TRADES_FILE = path.join(DATA_DIR, 'trades.json');
const PHANTOM_POS_FILE = path.join(DATA_DIR, 'phantom_positions.json');
const PHANTOM_WALLETS_FILE = path.join(DATA_DIR, 'phantom_wallets.json');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* ignore */ }

let APP_PASSWORD = process.env.APP_PASSWORD;
if (!APP_PASSWORD) {
  APP_PASSWORD = crypto.randomBytes(6).toString('hex');
  console.log('\n[!] APP_PASSWORD non impostata. Password temporanea generata: ' + APP_PASSWORD + '\n    Impostala come variabile ambiente per averla fissa.\n');
}

// ───────────────────────── Config BingX ─────────────────────────
const DEFAULT_CFG = {
  mode: 'demo',
  autoTrade: false,
  scanIntervalSec: 60,
  categories: ['crypto'],
  universeSize: 40,
  minQuoteVolume: 2000000,
  timeframe: '15m',
  htf: '1h',
  minScore: 75,
  allowLong: true,
  allowShort: true,
  riskPct: 1,
  maxMarginPct: 25,
  maxPositions: 3,
  leverage: 5,
  marginType: 'ISOLATED',
  slAtr: 1.5,
  tp1R: 1, tp2R: 2, tp3R: 3,
  tp1Pct: 40, tp2Pct: 30, tp3Pct: 30,
  breakeven: true,
  cooldownMin: 60,
  dailyLossLimitPct: 5,
  blacklist: ''
};
let cfg = { ...DEFAULT_CFG };
try { cfg = { ...DEFAULT_CFG, ...JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) }; } catch (e) { /* default */ }
const saveCfg = () => { try { fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2)); } catch (e) { /* ignore */ } };

// ───────────────────────── Config Bot Phantom / Solana ─────────────────────────
const DEFAULT_PHANTOM_CFG = {
  autoBuy: false,
  autoManage: true,
  scanIntervalSec: 45,
  minScore: 72,
  minLiquidityUsd: 25000,
  minVolume24hUsd: 50000,
  minBuys24h: 40,
  maxPriceImpactPct: 8,
  maxTop1Pct: 25,
  blockFreeze: true,
  blockMintAuth: true,
  buySolAmount: 0.05,
  maxDailySol: 0.5,
  maxOpenPositions: 4,
  slippageBuyPct: 15,
  slippageSellPct: 25,
  priorityFeeSol: 0.0015,
  pool: 'auto',
  tpPct: 45,
  slPct: 22,
  cooldownMin: 30,
  blacklistMints: ''
};
let pCfg = { ...DEFAULT_PHANTOM_CFG };
try { pCfg = { ...DEFAULT_PHANTOM_CFG, ...JSON.parse(fs.readFileSync(PHANTOM_CFG_FILE, 'utf8')) }; } catch (e) { /* default */ }
const savePCfg = () => { try { fs.writeFileSync(PHANTOM_CFG_FILE, JSON.stringify(pCfg, null, 2)); } catch (e) { /* ignore */ } };

let phantomTokenWallets = {};
try { phantomTokenWallets = JSON.parse(fs.readFileSync(PHANTOM_WALLETS_FILE, 'utf8')); } catch (e) { phantomTokenWallets = {}; }
const savePhantomTokenWallets = () => { try { fs.writeFileSync(PHANTOM_WALLETS_FILE, JSON.stringify(phantomTokenWallets, null, 2)); } catch (e) { /* ignore */ } };

function clamp(x, a, b) { if (!isFinite(x)) return a; return Math.min(b, Math.max(a, x)); }

const CFG_SCHEMA = {
  mode: v => (v === 'live' ? 'live' : 'demo'),
  autoTrade: v => !!v,
  scanIntervalSec: v => clamp(+v, 20, 3600),
  categories: v => (Array.isArray(v) ? v.filter(x => ['crypto', 'azioni', 'materie prime', 'forex', 'indici'].includes(x)) : ['crypto']),
  universeSize: v => clamp(Math.round(+v), 5, 150),
  minQuoteVolume: v => clamp(+v, 0, 1e12),
  timeframe: v => (['1m', '3m', '5m', '15m', '30m', '1h', '4h'].includes(v) ? v : '15m'),
  htf: v => (['15m', '30m', '1h', '4h', '1d'].includes(v) ? v : '1h'),
  minScore: v => clamp(+v, 40, 100),
  allowLong: v => !!v,
  allowShort: v => !!v,
  riskPct: v => clamp(+v, 0.05, 10),
  maxMarginPct: v => clamp(+v, 1, 100),
  maxPositions: v => clamp(Math.round(+v), 1, 30),
  leverage: v => clamp(Math.round(+v), 1, 125),
  marginType: v => (v === 'CROSSED' ? 'CROSSED' : 'ISOLATED'),
  slAtr: v => clamp(+v, 0.3, 10),
  tp1R: v => clamp(+v, 0.2, 20), tp2R: v => clamp(+v, 0.2, 30), tp3R: v => clamp(+v, 0.2, 50),
  tp1Pct: v => clamp(+v, 0, 100), tp2Pct: v => clamp(+v, 0, 100), tp3Pct: v => clamp(+v, 0, 100),
  breakeven: v => !!v,
  cooldownMin: v => clamp(+v, 0, 10080),
  dailyLossLimitPct: v => clamp(+v, 0.5, 100),
  blacklist: v => String(v || '').slice(0, 500)
};

const PHANTOM_CFG_SCHEMA = {
  autoBuy: v => !!v,
  autoManage: v => !!v,
  scanIntervalSec: v => clamp(+v, 20, 1800),
  minScore: v => clamp(+v, 30, 100),
  minLiquidityUsd: v => clamp(+v, 0, 1e9),
  minVolume24hUsd: v => clamp(+v, 0, 1e9),
  minBuys24h: v => clamp(Math.round(+v), 0, 1e6),
  maxPriceImpactPct: v => clamp(+v, 0.5, 95),
  maxTop1Pct: v => clamp(+v, 1, 100),
  blockFreeze: v => !!v,
  blockMintAuth: v => !!v,
  buySolAmount: v => clamp(+v, 0.001, 50),
  maxDailySol: v => clamp(+v, 0.005, 500),
  maxOpenPositions: v => clamp(Math.round(+v), 1, 30),
  slippageBuyPct: v => clamp(+v, 1, 99),
  slippageSellPct: v => clamp(+v, 1, 99),
  priorityFeeSol: v => clamp(+v, 0, 0.5),
  pool: v => (['auto', 'pump', 'raydium', 'jupiter'].includes(v) ? v : 'auto'),
  tpPct: v => clamp(+v, 5, 5000),
  slPct: v => clamp(+v, 3, 95),
  cooldownMin: v => clamp(+v, 0, 10080),
  blacklistMints: v => String(v || '').slice(0, 1000)
};

const IPFS_GATEWAYS = [
  'https://ipfs.io/ipfs/',
  'https://dweb.link/ipfs/',
  'https://w3s.link/ipfs/'
];
function expandAssetUrls(u) {
  if (!u) return [];
  const s = String(u).trim();
  if (s.startsWith('ipfs://')) {
    const cidPath = s.slice(7).replace(/^ipfs\//, '');
    return IPFS_GATEWAYS.map(g => g + cidPath);
  }
  if (s.startsWith('ar://')) return [`https://arweave.net/${s.slice(5)}`];
  if (/^https?:\/\//i.test(s)) return [s];
  return [];
}
function normalizeAssetUrl(u) { return expandAssetUrls(u)[0] || ''; }

// ───────────────────────── Log & Services ─────────────────────────
const LOG = [];
function log(lvl, msg) {
  LOG.unshift({ t: Date.now(), lvl, msg: String(msg) });
  if (LOG.length > 400) LOG.length = 400;
  console.log(`[${new Date().toISOString()}] ${lvl.toUpperCase()} ${msg}`);
}
const pump = new PumpFunService({ log });

const imgCache = new Map();
async function fetchProxiedImage(rawUrl) {
  const candidates = expandAssetUrls(rawUrl);
  if (!candidates.length) throw new Error('URL immagine non valido');
  const key = candidates[0];
  const hit = imgCache.get(key);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit;

  let lastErr = new Error('Impossibile scaricare immagine');
  for (const url of candidates) {
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) continue;
      const r = await fetch(url, {
        headers: { 'user-agent': 'sala-segnali/1.5', accept: 'image/*,*/*;q=0.8' },
        signal: AbortSignal.timeout(7000)
      });
      if (!r.ok) { lastErr = new Error(`HTTP ${r.status}`); continue; }
      const ct = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!ct.startsWith('image/')) { lastErr = new Error(`Content-Type non valido: ${ct || 'n/d'}`); continue; }
      const ab = await r.arrayBuffer();
      if (ab.byteLength === 0 || ab.byteLength > 2 * 1024 * 1024) { lastErr = new Error('Dimensione immagine non valida'); continue; }
      const entry = { t: Date.now(), contentType: ct, buf: Buffer.from(ab) };
      if (imgCache.size > 150) imgCache.delete(imgCache.keys().next().value);
      imgCache.set(key, entry);
      return entry;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

// ───────────────────────── BingX Client & Scanner ─────────────────────────
const HOSTS = { live: 'https://open-api.bingx.com', demo: 'https://open-api-vst.bingx.com' };
let keys = { apiKey: process.env.BINGX_API_KEY || '', secret: process.env.BINGX_API_SECRET || '' };
const hasKeys = () => !!(keys.apiKey && keys.secret);

async function bx(method, p, params = {}, signed = false) {
  const q = { ...params };
  if (signed) {
    if (!hasKeys()) throw new Error('Chiavi API non impostate');
    q.timestamp = Date.now();
    q.recvWindow = 10000;
  }
  const qs = Object.keys(q).filter(k => q[k] !== undefined && q[k] !== null && q[k] !== '').sort()
    .map(k => `${k}=${encodeURIComponent(q[k])}`).join('&');
  let url = (signed ? HOSTS[cfg.mode] : HOSTS.live) + p + '?' + qs;
  const headers = {};
  if (signed) {
    url += '&signature=' + crypto.createHmac('sha256', keys.secret).update(qs).digest('hex');
    headers['X-BX-APIKEY'] = keys.apiKey;
  }
  const r = await fetch(url, { method, headers, signal: AbortSignal.timeout(12000) });
  const txt = await r.text();
  let j;
  try { j = JSON.parse(txt); } catch (e) { throw new Error(`Risposta non valida (${r.status}): ${txt.slice(0, 120)}`); }
  if (j.code !== undefined && +j.code !== 0) throw new Error(`BingX ${j.code}: ${j.msg}`);
  return j.data;
}

function categoryOf(sym) {
  const b = sym.split('-')[0];
  if (/^NCSK/.test(b)) return 'azioni';
  if (/^NCCO/.test(b)) return 'materie prime';
  if (/^NCFX/.test(b)) return 'forex';
  if (/^NCSI/.test(b)) return 'indici';
  return 'crypto';
}
function nameOf(sym) {
  return sym.split('-')[0].replace(/^NC(SK|CO|FX|SI)/, '').replace(/2USD$/, '');
}

const cache = {};
async function cached(key, ttlMs, fn) {
  const c = cache[key];
  if (c && Date.now() - c.t < ttlMs) return c.v;
  if (c && c.p) return c.p;
  const p = fn().then(v => { cache[key] = { t: Date.now(), v }; return v; }).catch(e => { delete cache[key]; throw e; });
  cache[key] = { t: c ? c.t : 0, v: c ? c.v : undefined, p };
  return p;
}
const getContracts = () => cached('contracts', 10 * 60 * 1000, async () => {
  const d = await bx('GET', '/openApi/swap/v2/quote/contracts');
  const m = {};
  for (const c of d) {
    if (!c.symbol || !c.symbol.endsWith('-USDT')) continue;
    if (+c.status !== 1 && c.status !== undefined) continue;
    if (String(c.apiStateOpen) === 'false') continue;
    m[c.symbol] = {
      symbol: c.symbol, name: nameOf(c.symbol), cat: categoryOf(c.symbol),
      pricePrecision: +c.pricePrecision || 4, qtyPrecision: +c.quantityPrecision || 0,
      minQty: +c.tradeMinQuantity || 0, minNotional: +c.tradeMinUSDT || 0
    };
  }
  return m;
});
const getTickers = () => cached('tickers', 4000, async () => {
  const d = await bx('GET', '/openApi/swap/v2/quote/ticker');
  const m = {};
  for (const t of d) m[t.symbol] = { last: +t.lastPrice, chg: +t.priceChangePercent, high: +t.highPrice, low: +t.lowPrice, vol: +t.volume, qv: +t.quoteVolume };
  return m;
});
async function getKlines(symbol, interval, limit = 300) {
  const d = await bx('GET', '/openApi/swap/v2/quote/klines', { symbol, interval, limit });
  return d.map(k => ({ time: Math.floor(+k.time / 1000), open: +k.open, high: +k.high, low: +k.low, close: +k.close, volume: +k.volume }))
    .sort((a, b) => a.time - b.time);
}

const avg = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
function ema(v, p) { const k = 2 / (p + 1); const o = []; let e = v[0]; for (let i = 0; i < v.length; i++) { e = i === 0 ? v[0] : v[i] * k + e * (1 - k); o.push(e); } return o; }
function rsi(c, p = 14) {
  const o = new Array(c.length).fill(50); if (c.length <= p) return o;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= p; l /= p; o[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p;
    o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return o;
}
function atr(h, l, c, p = 14) {
  const n = c.length, tr = [h[0] - l[0]];
  for (let i = 1; i < n; i++) tr.push(Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])));
  const o = new Array(n).fill(0); let a = avg(tr.slice(0, p));
  for (let i = 0; i < p && i < n; i++) o[i] = a;
  for (let i = p; i < n; i++) { a = (a * (p - 1) + tr[i]) / p; o[i] = a; }
  return o;
}
function adx(h, l, c, p = 14) {
  const n = c.length, out = new Array(n).fill(0); if (n < p * 2 + 2) return out;
  let trS = 0, pS = 0, mS = 0; const dx = [];
  for (let i = 1; i < n; i++) {
    const up = h[i] - h[i - 1], dn = l[i - 1] - l[i];
    const pdm = up > dn && up > 0 ? up : 0, mdm = dn > up && dn > 0 ? dn : 0;
    const tr = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
    if (i <= p) { trS += tr; pS += pdm; mS += mdm; } else { trS = trS - trS / p + tr; pS = pS - pS / p + pdm; mS = mS - mS / p + mdm; }
    if (i >= p) { const pdi = 100 * pS / (trS || 1), mdi = 100 * mS / (trS || 1); dx[i] = 100 * Math.abs(pdi - mdi) / ((pdi + mdi) || 1); }
  }
  let a = 0; for (let i = p; i < 2 * p; i++) a += dx[i]; a /= p; out[2 * p - 1] = a;
  for (let i = 2 * p; i < n; i++) { a = (a * (p - 1) + dx[i]) / p; out[i] = a; }
  return out;
}

function analyze(k, kh) {
  if (!k || k.length < 120) return null;
  const c = k.map(x => x.close), h = k.map(x => x.high), l = k.map(x => x.low), v = k.map(x => x.volume);
  const n = c.length, i = n - 2;
  const e20 = ema(c, 20), e50 = ema(c, 50), e200 = ema(c, 200);
  const r = rsi(c), a = atr(h, l, c), ad = adx(h, l, c);
  const m12 = ema(c, 12), m26 = ema(c, 26);
  const macd = m12.map((x, j) => x - m26[j]), sg = ema(macd, 9), hist = macd.map((x, j) => x - sg[j]);
  const vr = v[i] / (avg(v.slice(i - 20, i)) || 1);
  const hh = Math.max(...h.slice(i - 20, i)), ll = Math.min(...l.slice(i - 20, i));
  let htf = 0;
  if (kh && kh.length > 60) {
    const hc = kh.map(x => x.close), a20 = ema(hc, 20), a50 = ema(hc, 50), j = hc.length - 2;
    htf = a20[j] > a50[j] && hc[j] > a50[j] ? 1 : a20[j] < a50[j] && hc[j] < a50[j] ? -1 : 0;
  }
  const atrPct = a[i] / c[i] * 100;
  const side = dir => {
    let s = 0; const why = [];
    if (dir * (c[i] - e50[i]) > 0) s += 8;
    if (dir * (e20[i] - e50[i]) > 0) { s += 8; why.push('EMA20/50'); }
    if (dir * (e50[i] - e200[i]) > 0) s += 9;
    if (htf === dir) { s += 20; why.push('Trend HTF'); } else if (htf === 0) s += 6;
    if (dir * hist[i] > 0) { s += 10; why.push('MACD'); }
    if (dir * (hist[i] - hist[i - 1]) > 0) s += 10;
    const rr = dir === 1 ? r[i] : 100 - r[i];
    if (rr >= 50 && rr <= 68) { s += 15; why.push('RSI'); } else if (rr >= 42 && rr < 50) s += 7; else if (rr > 68 && rr <= 75) s += 6;
    if (vr >= 1.5) { s += 10; why.push('Volume'); } else if (vr >= 1.2) s += 7; else if (vr >= 1) s += 3;
    if (ad[i] >= 25) { s += 10; why.push('ADX'); } else if (ad[i] >= 20) s += 6;
    if ((dir === 1 && c[i] > hh) || (dir === -1 && c[i] < ll)) { s += 5; why.push('Breakout'); }
    if (atrPct < 0.12 || atrPct > 7) s -= 10;
    return { s: clamp(s, 0, 100), why };
  };
  const L = side(1), S = side(-1);
  const long = L.s >= S.s;
  const best = long ? L : S;
  return {
    direction: long ? 'LONG' : 'SHORT', score: Math.round(best.s), reasons: best.why,
    price: c[n - 1], atr: a[i], atrPct, rsi: r[i], adx: ad[i], volRatio: vr, htf
  };
}

const scanState = { results: [], lastScan: 0, scanning: false, durationMs: 0, scanned: 0, errors: 0, history: [] };
let tradeLock = false;
async function pool(items, n, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (idx < items.length) { const it = items[idx++]; await fn(it); }
  });
  await Promise.all(workers);
}
function buildLevels(price, atrV, dir) {
  const sgn = dir === 'LONG' ? 1 : -1;
  const risk = cfg.slAtr * atrV;
  return { sl: price - sgn * risk, tps: [price + sgn * risk * cfg.tp1R, price + sgn * risk * cfg.tp2R, price + sgn * risk * cfg.tp3R] };
}
async function scan() {
  if (scanState.scanning) return;
  scanState.scanning = true;
  const t0 = Date.now(); let errors = 0;
  try {
    const [contracts, tickers] = await Promise.all([getContracts(), getTickers()]);
    const black = cfg.blacklist.split(/[\s,;]+/).filter(Boolean).map(s => s.toUpperCase());
    let uni = Object.values(contracts)
      .filter(c => cfg.categories.includes(c.cat))
      .filter(c => !black.some(b => c.symbol.toUpperCase().startsWith(b)))
      .map(c => ({ c, t: tickers[c.symbol] }))
      .filter(x => x.t && x.t.qv >= cfg.minQuoteVolume)
      .sort((a, b) => b.t.qv - a.t.qv)
      .slice(0, cfg.universeSize);
    const out = [];
    await pool(uni, 4, async ({ c, t }) => {
      try {
        const k = await getKlines(c.symbol, cfg.timeframe, 300);
        const kh = await cached(`kl:${c.symbol}:${cfg.htf}`, 5 * 60 * 1000, () => getKlines(c.symbol, cfg.htf, 120));
        const an = analyze(k, kh);
        if (!an) return;
        const lv = buildLevels(an.price, an.atr, an.direction);
        out.push({ symbol: c.symbol, name: c.name, cat: c.cat, ...an, ...lv, chg: t.chg, qv: t.qv, pp: c.pricePrecision, ts: Date.now() });
      } catch (e) { errors++; }
    });
    out.sort((a, b) => b.score - a.score);
    scanState.results = out; scanState.lastScan = Date.now(); scanState.scanned = out.length; scanState.errors = errors;
    for (const s of out.filter(x => x.score >= cfg.minScore).slice(0, 5)) {
      const last = scanState.history.find(h => h.symbol === s.symbol && h.direction === s.direction && Date.now() - h.ts < 30 * 60000);
      if (!last) scanState.history.unshift({ ...s });
    }
    if (scanState.history.length > 200) scanState.history.length = 200;
  } catch (e) { log('err', 'Scansione fallita: ' + e.message); }
  finally { scanState.durationMs = Date.now() - t0; scanState.scanning = false; }
  if (cfg.autoTrade) await autoTradeRound().catch(e => log('err', 'Auto-trade: ' + e.message));
}

let dual = null;
async function isHedge() {
  if (dual !== null) return dual;
  try { const d = await bx('GET', '/openApi/swap/v1/positionSide/dual', {}, true); dual = String(d.dualSidePosition) === 'true'; } catch (e) { dual = true; }
  return dual;
}
async function getBalance() {
  let raw;
  try { raw = await bx('GET', '/openApi/swap/v3/user/balance', {}, true); }
  catch (_) { raw = await bx('GET', '/openApi/swap/v2/user/balance', {}, true); }
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.balance) ? raw.balance : [raw?.balance || raw]);
  const b = list.find(x => x && ['USDT', 'VST'].includes(String(x.asset || '').toUpperCase())) || list[0] || {};
  return {
    asset: b.asset || 'USDT',
    balance: +(b.balance ?? b.walletBalance ?? 0) || 0,
    equity: +(b.equity ?? b.balance ?? b.walletBalance ?? 0) || 0,
    available: +(b.availableMargin ?? b.availableBalance ?? b.free ?? 0) || 0,
    used: +(b.usedMargin ?? b.initialMargin ?? 0) || 0,
    upnl: +(b.unrealizedProfit ?? 0) || 0,
    rpnl: +(b.realisedProfit ?? 0) || 0
  };
}
async function getPositions() {
  const d = await bx('GET', '/openApi/swap/v2/user/positions', {}, true);
  const tk = await getTickers().catch(() => ({}));
  return (d || []).filter(p => Math.abs(+p.positionAmt) > 0).map(p => {
    const amt = +p.positionAmt;
    const side = p.positionSide === 'LONG' || p.positionSide === 'SHORT' ? p.positionSide : (amt >= 0 ? 'LONG' : 'SHORT');
    const mark = +p.markPrice || (tk[p.symbol] ? tk[p.symbol].last : +p.avgPrice);
    const margin = +p.initialMargin || +p.margin || (Math.abs(amt) * +p.avgPrice / (+p.leverage || 1));
    const pnl = +p.unrealizedProfit;
    return {
      symbol: p.symbol, side, qty: Math.abs(amt), entry: +p.avgPrice, mark, pnl,
      pnlPct: margin ? pnl / margin * 100 : 0, lev: +p.leverage, liq: +p.liquidationPrice || 0,
      margin, value: Math.abs(amt) * mark, positionId: p.positionId, cat: categoryOf(p.symbol), name: nameOf(p.symbol)
    };
  });
}
async function getOpenOrders() {
  const d = await bx('GET', '/openApi/swap/v2/trade/openOrders', {}, true);
  return ((d && d.orders) || []).map(o => ({
    symbol: o.symbol, orderId: String(o.orderId), side: o.side, positionSide: o.positionSide, type: o.type,
    qty: +o.origQty, price: +o.price, stop: +o.stopPrice, status: o.status, time: +o.time
  }));
}
async function getIncome(limit = 50) {
  const d = await bx('GET', '/openApi/swap/v2/user/income', { limit }, true);
  return Array.isArray(d) ? d : (d?.income || []);
}
const dayStart = { date: '', equity: 0 };
let paused = '';
function trackDay(equity) {
  const d = new Date().toISOString().slice(0, 10);
  if (dayStart.date !== d) { dayStart.date = d; dayStart.equity = equity; if (paused.startsWith('Limite')) paused = ''; }
  if (dayStart.equity > 0 && cfg.autoTrade && !paused) {
    const dd = (equity - dayStart.equity) / dayStart.equity * 100;
    if (dd <= -cfg.dailyLossLimitPct) { paused = `Limite perdita giornaliera raggiunto (${dd.toFixed(2)}%)`; log('warn', paused + ' — auto-trade in pausa fino a domani'); }
  }
}

let trades = {};
try { trades = JSON.parse(fs.readFileSync(TRADES_FILE, 'utf8')); } catch (e) { trades = {}; }
const saveTrades = () => { try { fs.writeFileSync(TRADES_FILE, JSON.stringify(trades)); } catch (e) { /* ignore */ } };
const cooldowns = {};
const floorQty = (q, p) => { const f = Math.pow(10, p); return Math.floor(q * f + 1e-9) / f; };
const px = (v, p) => (+v).toFixed(p);
const oid = r => String((r && (r.order && r.order.orderId)) || (r && r.orderId) || '');

async function executePlan(plan) {
  if (tradeLock) throw new Error('Esecuzione BingX già in corso');
  tradeLock = true;
  try {
    const ct = (await getContracts())[plan.symbol];
    if (!ct) throw new Error('Contratto non trovato: ' + plan.symbol);
    const hedge = await isHedge();
    const long = plan.direction === 'LONG';
    const posSide = hedge ? (long ? 'LONG' : 'SHORT') : 'BOTH';
    const entrySide = long ? 'BUY' : 'SELL', exitSide = long ? 'SELL' : 'BUY';
    const qty = floorQty(plan.qty, ct.qtyPrecision);
    if (qty <= 0 || qty < ct.minQty) throw new Error(`Quantità ${qty} sotto il minimo (${ct.minQty})`);

    await bx('POST', '/openApi/swap/v2/trade/marginType', { symbol: plan.symbol, marginType: cfg.marginType }, true).catch(() => { });
    if (hedge) await bx('POST', '/openApi/swap/v2/trade/leverage', { symbol: plan.symbol, side: posSide, leverage: plan.leverage }, true).catch(e => log('warn', `Leva ${plan.symbol}: ${e.message}`));
    else {
      await bx('POST', '/openApi/swap/v2/trade/leverage', { symbol: plan.symbol, side: 'LONG', leverage: plan.leverage }, true).catch(() => { });
      await bx('POST', '/openApi/swap/v2/trade/leverage', { symbol: plan.symbol, side: 'SHORT', leverage: plan.leverage }, true).catch(() => { });
    }
    await bx('POST', '/openApi/swap/v2/trade/order', { symbol: plan.symbol, side: entrySide, positionSide: posSide, type: 'MARKET', quantity: qty }, true);
    log('ok', `ENTRATA ${plan.direction} ${plan.symbol} qty ${qty} lev ${plan.leverage}x (${plan.source})`);

    const t = { symbol: plan.symbol, direction: plan.direction, qty, entry: plan.entryRef, sl: plan.sl, tps: plan.tps, slOrderId: '', tpOrderIds: [], be: false, ts: Date.now(), score: plan.score || 0, source: plan.source };
    const key = plan.symbol + ':' + plan.direction;
    try {
      const sl = await bx('POST', '/openApi/swap/v2/trade/order', {
        symbol: plan.symbol, side: exitSide, positionSide: posSide, type: 'STOP_MARKET',
        stopPrice: px(plan.sl, ct.pricePrecision), closePosition: 'true', workingType: 'MARK_PRICE'
      }, true);
      t.slOrderId = oid(sl);
    } catch (e) {
      log('err', `STOP LOSS fallito su ${plan.symbol}: ${e.message} — chiudo la posizione per sicurezza`);
      await bx('POST', '/openApi/swap/v2/trade/order', { symbol: plan.symbol, side: exitSide, positionSide: posSide, type: 'MARKET', quantity: qty }, true).catch(x => log('err', 'Chiusura emergenza fallita: ' + x.message));
      throw new Error('Stop loss non piazzabile, posizione chiusa');
    }
    let remaining = qty; const tps = plan.tps.filter(x => x.pct > 0);
    const totalPct = tps.reduce((s, x) => s + x.pct, 0) || 1;
    for (let i = 0; i < tps.length; i++) {
      let q = i === tps.length - 1 ? remaining : floorQty(qty * tps[i].pct / totalPct, ct.qtyPrecision);
      if (q < ct.minQty || q <= 0) continue;
      if (q > remaining) q = remaining;
      try {
        const tp = await bx('POST', '/openApi/swap/v2/trade/order', {
          symbol: plan.symbol, side: exitSide, positionSide: posSide, type: 'TAKE_PROFIT_MARKET',
          stopPrice: px(tps[i].price, ct.pricePrecision), quantity: q, workingType: 'MARK_PRICE'
        }, true);
        t.tpOrderIds.push(oid(tp)); remaining = floorQty(remaining - q, ct.qtyPrecision);
      } catch (e) { log('warn', `TP${i + 1} ${plan.symbol}: ${e.message}`); }
    }
    trades[key] = t; saveTrades(); cooldowns[plan.symbol] = Date.now();
    return t;
  } finally { tradeLock = false; }
}
function sizePlan(symbol, direction, price, slDist, equity) {
  const riskAmt = equity * cfg.riskPct / 100;
  let qty = riskAmt / slDist;
  const maxNotional = equity * cfg.maxMarginPct / 100 * cfg.leverage;
  if (qty * price > maxNotional) qty = maxNotional / price;
  return qty;
}
async function autoTradeRound() {
  if (!hasKeys() || paused || tradeLock) return;
  const [bal, pos, ctr] = await Promise.all([getBalance(), getPositions(), getContracts()]);
  trackDay(bal.equity);
  if (paused) return;
  let slots = cfg.maxPositions - pos.length;
  if (slots <= 0) return;
  const open = new Set(pos.map(p => p.symbol));
  const cands = scanState.results.filter(s => s.score >= cfg.minScore
    && ((s.direction === 'LONG' && cfg.allowLong) || (s.direction === 'SHORT' && cfg.allowShort))
    && !open.has(s.symbol) && Date.now() - (cooldowns[s.symbol] || 0) > cfg.cooldownMin * 60000 && Date.now() - s.ts < cfg.scanIntervalSec * 3000);
  for (const s of cands) {
    if (slots <= 0) break;
    try {
      const ct = ctr[s.symbol]; const slDist = Math.abs(s.price - s.sl);
      if (!ct || slDist <= 0) continue;
      const qty = sizePlan(s.symbol, s.direction, s.price, slDist, bal.equity);
      if (qty * s.price < Math.max(ct.minNotional, 2)) continue;
      const pcts = [cfg.tp1Pct, cfg.tp2Pct, cfg.tp3Pct];
      await executePlan({ symbol: s.symbol, direction: s.direction, qty, leverage: cfg.leverage, sl: s.sl, tps: s.tps.map((p, i) => ({ price: p, pct: pcts[i] })), entryRef: s.price, score: s.score, source: `auto score ${s.score}` });
      slots--;
    } catch (e) { log('err', `Auto-trade ${s.symbol}: ${e.message}`); cooldowns[s.symbol] = Date.now(); }
  }
}
let manageBusy = false;
async function manageTrades() {
  if (manageBusy || !hasKeys() || !Object.keys(trades).length) return;
  manageBusy = true;
  try {
    const pos = await getPositions();
    for (const [key, t] of Object.entries(trades)) {
      const p = pos.find(x => x.symbol === t.symbol && x.side === t.direction);
      if (!p) { await bx('DELETE', '/openApi/swap/v2/trade/allOpenOrders', { symbol: t.symbol }, true).catch(() => { }); delete trades[key]; saveTrades(); continue; }
      if (cfg.breakeven && !t.be && t.tpOrderIds.length > 1 && p.qty <= t.qty * 0.9) {
        try {
          const ct = (await getContracts())[t.symbol]; const hedge = await isHedge(), long = t.direction === 'LONG';
          if (t.slOrderId) await bx('DELETE', '/openApi/swap/v2/trade/order', { symbol: t.symbol, orderId: t.slOrderId }, true).catch(() => { });
          const off = t.entry * 0.0006 * (long ? 1 : -1);
          const sl = await bx('POST', '/openApi/swap/v2/trade/order', { symbol: t.symbol, side: long ? 'SELL' : 'BUY', positionSide: hedge ? t.direction : 'BOTH', type: 'STOP_MARKET', stopPrice: px(t.entry + off, ct.pricePrecision), closePosition: 'true', workingType: 'MARK_PRICE' }, true);
          t.slOrderId = oid(sl); t.be = true; saveTrades();
        } catch (e) { log('err', `Break-even ${t.symbol}: ${e.message}`); }
      }
    }
  } finally { manageBusy = false; }
}

// ───────────────────────── Phantom / Solana Market Scanner & Bot ─────────────────────────
let phantomPositions = {};
try { phantomPositions = JSON.parse(fs.readFileSync(PHANTOM_POS_FILE, 'utf8')); } catch (e) { phantomPositions = {}; }
const savePhantomPos = () => { try { fs.writeFileSync(PHANTOM_POS_FILE, JSON.stringify(phantomPositions, null, 2)); } catch (e) { /* ignore */ } };

const phantomDay = { date: '', spentSol: 0 };
const phantomCooldowns = {};
const phantomScan = { signals: [], lastScan: 0, scanning: false, errors: 0 };

function addPhantomSpent(sol) {
  const d = new Date().toISOString().slice(0, 10);
  if (phantomDay.date !== d) { phantomDay.date = d; phantomDay.spentSol = 0; }
  phantomDay.spentSol += Number(sol) || 0;
}
function getPhantomSpentToday() {
  const d = new Date().toISOString().slice(0, 10);
  return phantomDay.date === d ? phantomDay.spentSol : 0;
}

function scorePhantomPair(pair) {
  const liq = Number(pair.liquidity?.usd || 0);
  const vol = Number(pair.volume?.h24 || 0);
  const buys = Number(pair.txns?.h24?.buys || 0);
  const sells = Number(pair.txns?.h24?.sells || 0);
  const m5 = Number(pair.priceChange?.m5 || 0);
  const h1 = Number(pair.priceChange?.h1 || 0);
  const h24 = Number(pair.priceChange?.h24 || 0);
  const ratio = liq > 0 ? vol / liq : 0;
  const buyRatio = (buys + sells) > 0 ? buys / (buys + sells) : 0.5;

  let score = 0;
  const reasons = [];
  if (liq >= 250000) { score += 25; reasons.push('Liq>250k'); } else if (liq >= 50000) { score += 16; reasons.push('Liq>50k'); } else if (liq >= 15000) { score += 8; }
  if (ratio >= 2 && ratio <= 18) { score += 25; reasons.push('Vol/Liq sano'); } else if (ratio > 0.8) { score += 14; reasons.push('Vol attivo'); }
  if (buyRatio >= 0.58 && (buys + sells) >= 80) { score += 22; reasons.push('Buy pressure'); } else if (buyRatio >= 0.52) { score += 12; }
  if (h1 >= 4 && h1 <= 90) { score += 15; reasons.push('Momentum 1h'); } else if (h1 > 0) { score += 7; }
  if (m5 > -8 && h24 > -25) { score += 13; reasons.push('No dump'); }

  const estImpactPct = liq > 0 ? Math.min(99, (pCfg.buySolAmount * 150 / liq) * 100) : 99;
  const passesFilters =
    liq >= pCfg.minLiquidityUsd &&
    vol >= pCfg.minVolume24hUsd &&
    buys >= pCfg.minBuys24h &&
    estImpactPct <= pCfg.maxPriceImpactPct;

  return {
    score: Math.round(clamp(score, 0, 100)),
    reasons,
    estImpactPct: +estImpactPct.toFixed(2),
    passesFilters
  };
}

async function scanPhantomMarket() {
  if (phantomScan.scanning) return;
  phantomScan.scanning = true;
  try {
    const [boostsR, profilesR] = await Promise.allSettled([
      fetch('https://api.dexscreener.com/token-boosts/latest/v1', { signal: AbortSignal.timeout(7000) }).then(r => r.ok ? r.json() : []),
      fetch('https://api.dexscreener.com/token-profiles/latest/v1', { signal: AbortSignal.timeout(7000) }).then(r => r.ok ? r.json() : [])
    ]);
    const mints = new Set();
    const imgMap = new Map();
    for (const src of [boostsR.value, profilesR.value]) {
      if (!Array.isArray(src)) continue;
      for (const item of src) {
        if (item?.chainId === 'solana' && item?.tokenAddress) {
          mints.add(item.tokenAddress);
          if (item.icon && !imgMap.has(item.tokenAddress)) imgMap.set(item.tokenAddress, normalizeAssetUrl(item.icon));
        }
      }
    }
    for (const m of Object.keys(phantomPositions)) mints.add(m);

    const list = [...mints].slice(0, 30);
    if (!list.length) { phantomScan.lastScan = Date.now(); return; }

    const pairRes = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${list.map(encodeURIComponent).join(',')}`, {
      signal: AbortSignal.timeout(8000)
    });
    const pairs = pairRes.ok ? await pairRes.json() : [];
    const byMint = new Map();
    if (Array.isArray(pairs)) {
      for (const p of pairs) {
        const m = p.baseToken?.address;
        if (!m) continue;
        const prev = byMint.get(m);
        if (!prev || (+p.liquidity?.usd || 0) > (+prev.liquidity?.usd || 0)) byMint.set(m, p);
      }
    }

    const black = new Set(pCfg.blacklistMints.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean));
    const signals = [];
    for (const [mint, p] of byMint.entries()) {
      if (black.has(mint)) continue;
      const ev = scorePhantomPair(p);
      signals.push({
        mint,
        name: p.baseToken?.name || mint.slice(0, 6),
        symbol: p.baseToken?.symbol || 'SPL',
        dexId: p.dexId || 'solana',
        url: p.url || '',
        image: normalizeAssetUrl(p.info?.imageUrl || imgMap.get(mint) || ''),
        priceUsd: p.priceUsd != null ? +p.priceUsd : null,
        liquidityUsd: p.liquidity?.usd != null ? +p.liquidity.usd : 0,
        volume24h: p.volume?.h24 != null ? +p.volume.h24 : 0,
        txns24h: { buys: p.txns?.h24?.buys ?? 0, sells: p.txns?.h24?.sells ?? 0 },
        changePct: { m5: p.priceChange?.m5 ?? null, h1: p.priceChange?.h1 ?? null, h24: p.priceChange?.h24 ?? null },
        ...ev,
        ts: Date.now()
      });
    }
    signals.sort((a, b) => b.score - a.score);
    phantomScan.signals = signals;
    phantomScan.lastScan = Date.now();
    phantomScan.errors = 0;

    if (pCfg.autoBuy && pump.isConfigured()) {
      await autoPhantomBuyRound(signals).catch(e => log('err', 'Phantom auto-buy: ' + e.message));
    }
    if (pCfg.autoManage && pump.isConfigured()) {
      await managePhantomPositions(byMint).catch(e => log('err', 'Phantom auto-manage: ' + e.message));
    }
  } catch (e) {
    phantomScan.errors++;
    log('err', 'Scanner Phantom: ' + e.message);
  } finally {
    phantomScan.scanning = false;
  }
}

async function autoPhantomBuyRound(signals) {
  const spent = getPhantomSpentToday();
  if (spent + pCfg.buySolAmount > pCfg.maxDailySol) return;
  const openCount = Object.keys(phantomPositions).length;
  if (openCount >= pCfg.maxOpenPositions) return;

  const solBal = await pump.getSolBalance().catch(() => 0);
  if (solBal == null || solBal < pCfg.buySolAmount + 0.01) return;

  const cands = signals.filter(s =>
    s.passesFilters &&
    s.score >= pCfg.minScore &&
    !phantomPositions[s.mint] &&
    Date.now() - (phantomCooldowns[s.mint] || 0) > pCfg.cooldownMin * 60000
  );

  let slots = pCfg.maxOpenPositions - openCount;
  let todaySpent = spent;
  for (const s of cands) {
    if (slots <= 0 || todaySpent + pCfg.buySolAmount > pCfg.maxDailySol) break;
    try {
      const meta = await pump.inspectMint(s.mint);
      if (pCfg.blockFreeze && meta.freezeAuthority) continue;
      if (pCfg.blockMintAuth && meta.mintAuthority) continue;
      if (meta.top1Pct != null && meta.top1Pct > pCfg.maxTop1Pct) continue;

      const tx = await pump.buy({
        mint: s.mint,
        solAmount: pCfg.buySolAmount,
        slippagePct: pCfg.slippageBuyPct,
        priorityFeeSol: pCfg.priorityFeeSol,
        pool: pCfg.pool,
        blockFreeze: pCfg.blockFreeze,
        blockMintAuth: pCfg.blockMintAuth
      });
      phantomPositions[s.mint] = {
        mint: s.mint,
        symbol: s.symbol,
        name: s.name,
        entryUsd: s.priceUsd || 0,
        spentSol: pCfg.buySolAmount,
        tpPct: pCfg.tpPct,
        slPct: pCfg.slPct,
        openedAt: Date.now(),
        txSignature: tx.signature
      };
      savePhantomPos();
      addPhantomSpent(pCfg.buySolAmount);
      phantomCooldowns[s.mint] = Date.now();
      todaySpent += pCfg.buySolAmount;
      slots--;
    } catch (e) {
      log('warn', `Auto-buy saltato ${s.symbol}: ${e.message}`);
      phantomCooldowns[s.mint] = Date.now();
    }
  }
}

async function managePhantomPositions(byMint) {
  const walletTokens = await pump.getWalletTokens().catch(() => []);
  const balanceMap = new Map(walletTokens.map(t => [t.mint, t.amount]));

  for (const [mint, pos] of Object.entries(phantomPositions)) {
    const bal = balanceMap.get(mint) || 0;
    if (bal <= 0) {
      delete phantomPositions[mint];
      savePhantomPos();
      continue;
    }
    const pair = byMint.get(mint);
    const curUsd = pair?.priceUsd != null ? Number(pair.priceUsd) : null;
    if (!curUsd || !pos.entryUsd) continue;
    const pnlPct = ((curUsd - pos.entryUsd) / pos.entryUsd) * 100;
    const hitTp = pnlPct >= (pos.tpPct ?? pCfg.tpPct);
    const hitSl = pnlPct <= -(pos.slPct ?? pCfg.slPct);
    if (hitTp || hitSl) {
      try {
        const res = await pump.sell({
          mint,
          amount: '100%',
          slippagePct: pCfg.slippageSellPct,
          priorityFeeSol: pCfg.priorityFeeSol,
          pool: pCfg.pool
        });
        log('ok', `PHANTOM AUTO-${hitTp ? 'TP' : 'SL'} ${pos.symbol} (${pnlPct.toFixed(1)}%) · tx ${res.signature}`);
        delete phantomPositions[mint];
        savePhantomPos();
      } catch (e) {
        log('err', `Auto-exit fallita ${pos.symbol}: ${e.message}`);
      }
    }
  }
}

// ───────────────────────── Server HTTP ─────────────────────────
const app = express();
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const fails = {};
app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  const ip = req.headers['x-forwarded-for'] || req.ip;
  const f = fails[ip];
  if (f && f.n >= 8 && Date.now() - f.t < 10 * 60000) return res.status(429).json({ error: 'Troppi tentativi, riprova tra qualche minuto' });
  const given = String(req.headers['x-app-password'] || '');
  const a = Buffer.from(given), b = Buffer.from(APP_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    fails[ip] = { n: (f ? f.n : 0) + 1, t: Date.now() };
    return res.status(401).json({ error: 'Password errata' });
  }
  delete fails[ip];
  next();
});
const wrap = fn => (req, res) => fn(req, res).catch(e => { log('err', `${req.method} ${req.path}: ${e.message}`); res.status(400).json({ error: e.message }); });

app.get('/api/health', (req, res) => res.json({ ok: true }));

let acctCache = { t: 0, v: null, err: '' };
app.get('/api/state', wrap(async (req, res) => {
  let account = null, positions = [], orders = [], accountError = '';
  if (hasKeys()) {
    if (Date.now() - acctCache.t > 2500) {
      try {
        const [b, p, o] = await Promise.all([getBalance(), getPositions(), getOpenOrders()]);
        trackDay(b.equity);
        acctCache = { t: Date.now(), v: { b, p, o }, err: '' };
      } catch (e) { acctCache = { t: Date.now(), v: acctCache.v, err: e.message }; }
    }
    if (acctCache.v) { account = { ...acctCache.v.b, dayPnl: dayStart.equity ? acctCache.v.b.equity - dayStart.equity : 0 }; positions = acctCache.v.p; orders = acctCache.v.o; }
    accountError = acctCache.err || '';
  }
  res.json({
    now: Date.now(), cfg, pCfg, keysSet: hasKeys(), keyHint: keys.apiKey ? keys.apiKey.slice(0, 4) + '…' + keys.apiKey.slice(-4) : '',
    account, accountError, positions, orders, paused,
    pumpConfigured: pump.isConfigured(), pumpWallet: pump.getWalletAddress(),
    phantomSpentToday: getPhantomSpentToday(), phantomPositionsCount: Object.keys(phantomPositions).length,
    scan: { last: scanState.lastScan, scanning: scanState.scanning, ms: scanState.durationMs, n: scanState.scanned, errors: scanState.errors },
    signals: scanState.results, history: scanState.history.slice(0, 60), trades, log: LOG.slice(0, 150)
  });
}));

app.post('/api/config', wrap(async (req, res) => {
  const prev = { mode: cfg.mode, auto: cfg.autoTrade };
  for (const [k, fn] of Object.entries(CFG_SCHEMA)) if (k in req.body) cfg[k] = fn(req.body[k]);
  if (cfg.mode !== prev.mode) { dual = null; acctCache = { t: 0, v: null, err: '' }; log('warn', `Modalità cambiata: ${cfg.mode.toUpperCase()}`); }
  if (cfg.autoTrade && !prev.auto) {
    if (!hasKeys()) { cfg.autoTrade = false; saveCfg(); throw new Error('Imposta prima le chiavi API'); }
    paused = ''; log('warn', `AUTO-TRADE ATTIVATO (${cfg.mode.toUpperCase()})`);
  }
  if (!cfg.autoTrade && prev.auto) log('warn', 'Auto-trade disattivato');
  saveCfg(); res.json({ ok: true, cfg });
}));

app.post('/api/keys', wrap(async (req, res) => {
  const apiKey = String(req.body.apiKey || '').trim(), secret = String(req.body.secret || '').trim();
  if (!apiKey || !secret) throw new Error('Inserisci API key e secret');
  const old = keys; keys = { apiKey, secret }; dual = null;
  try { const b = await getBalance(); acctCache = { t: 0, v: null, err: '' }; log('ok', `Chiavi API collegate (${cfg.mode.toUpperCase()}) — equity ${b.equity}`); res.json({ ok: true, balance: b }); }
  catch (e) { keys = old; throw new Error('Chiavi non valide o permessi/IP non corretti: ' + e.message); }
}));
app.delete('/api/keys', wrap(async (req, res) => {
  keys = { apiKey: '', secret: '' }; cfg.autoTrade = false; saveCfg(); acctCache = { t: 0, v: null, err: '' };
  log('warn', 'Chiavi API rimosse, auto-trade disattivato'); res.json({ ok: true });
}));

app.get('/api/market', wrap(async (req, res) => {
  const [c, t] = await Promise.all([getContracts(), getTickers()]);
  const sig = {}; scanState.results.forEach(s => { sig[s.symbol] = s; });
  res.json(Object.values(c).filter(x => t[x.symbol]).map(x => ({
    symbol: x.symbol, name: x.name, cat: x.cat, ...t[x.symbol], score: sig[x.symbol] ? sig[x.symbol].score : null, dir: sig[x.symbol] ? sig[x.symbol].direction : null
  })));
}));
app.get('/api/klines', wrap(async (req, res) => {
  const interval = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'].includes(req.query.interval) ? req.query.interval : '15m';
  res.json(await getKlines(String(req.query.symbol), interval, 300));
}));
app.get('/api/income', wrap(async (req, res) => {
  res.json(await getIncome(clamp(Math.round(+req.query.limit || 50), 1, 200)));
}));

// ───────────────────────── Phantom / Pump.fun API ─────────────────────────
app.get('/api/phantom/state', wrap(async (req, res) => {
  const [solBalance, tokens] = await Promise.all([
    pump.getSolBalance().catch(() => null),
    pump.getWalletTokens().catch(() => [])
  ]);
  res.json({
    configured: pump.isConfigured(),
    wallet: pump.getWalletAddress(),
    rpcUrl: pump.rpcUrl,
    solBalance,
    tokens,
    pCfg,
    tokenWallets: phantomTokenWallets,
    spentTodaySol: getPhantomSpentToday(),
    managedPositions: Object.values(phantomPositions),
    signals: phantomScan.signals,
    lastScan: phantomScan.lastScan,
    scanning: phantomScan.scanning
  });
}));
app.post('/api/phantom/config', wrap(async (req, res) => {
  for (const [k, fn] of Object.entries(PHANTOM_CFG_SCHEMA)) if (k in req.body) pCfg[k] = fn(req.body[k]);
  if (pCfg.autoBuy && !pump.isConfigured()) {
    pCfg.autoBuy = false;
    savePCfg();
    throw new Error('Imposta SOLANA_PRIVATE_KEY prima di attivare l\'auto-buy Phantom');
  }
  savePCfg();
  log('warn', `Bot Phantom aggiornato: autoBuy=${pCfg.autoBuy} autoManage=${pCfg.autoManage} minScore=${pCfg.minScore}`);
  res.json({ ok: true, pCfg });
}));
app.post('/api/phantom/token-wallet', wrap(async (req, res) => {
  const mint = pump.validateMint(req.body?.mint);
  const wallet = pump.validateAddress(req.body?.wallet, 'Wallet Phantom');
  const label = String(req.body?.label || '').trim().slice(0, 40);
  phantomTokenWallets[mint] = { mint, wallet, label, updatedAt: Date.now() };
  savePhantomTokenWallets();
  log('ok', `Wallet Phantom salvato per ${mint}: ${wallet}`);
  res.json({ ok: true, entry: phantomTokenWallets[mint], tokenWallets: phantomTokenWallets });
}));
app.delete('/api/phantom/token-wallet/:mint', wrap(async (req, res) => {
  const mint = pump.validateMint(req.params.mint);
  delete phantomTokenWallets[mint];
  savePhantomTokenWallets();
  log('warn', `Associazione wallet rimossa per ${mint}`);
  res.json({ ok: true, tokenWallets: phantomTokenWallets });
}));
app.post('/api/phantom/scan', wrap(async (req, res) => {
  scanPhantomMarket();
  res.json({ ok: true });
}));
app.get('/api/pump/state', wrap(async (req, res) => {
  const [solBalance, tokens] = await Promise.all([pump.getSolBalance().catch(() => null), pump.getWalletTokens().catch(() => [])]);
  res.json({ configured: pump.isConfigured(), wallet: pump.getWalletAddress(), rpcUrl: pump.rpcUrl, solBalance, tokens });
}));
app.get('/api/pump/wallet', wrap(async (req, res) => {
  const address = pump.validateAddress(req.query.address, 'Wallet Phantom/Solana');
  const [solBalance, tokens] = await Promise.all([pump.getSolBalanceFor(address), pump.getWalletTokensFor(address)]);
  res.json({ address, solBalance, tokens });
}));
app.get('/api/pump/inspect', wrap(async (req, res) => res.json(await pump.inspectMint(req.query.mint))));
app.get('/api/pump/image', wrap(async (req, res) => {
  const entry = await fetchProxiedImage(String(req.query.url || '').trim());
  res.setHeader('content-type', entry.contentType);
  res.setHeader('cache-control', 'public, max-age=600');
  res.send(entry.buf);
}));
app.get('/api/pump/coin', wrap(async (req, res) => {
  const mint = pump.validateMint(req.query.mint);

  const pumpEndpoints = [
    `https://frontend-api-v3.pump.fun/coins/${encodeURIComponent(mint)}`,
    `https://frontend-api.pump.fun/coins/${encodeURIComponent(mint)}`,
    `https://pump.fun/api/coins/${encodeURIComponent(mint)}`
  ];

  const fetchPumpCoin = async () => {
    for (const url of pumpEndpoints) {
      try {
        const r = await fetch(url, {
          headers: { 'user-agent': 'sala-segnali/1.5', accept: 'application/json' },
          signal: AbortSignal.timeout(5000)
        });
        if (!r.ok) continue;
        const j = await r.json().catch(() => null);
        if (j && (j.mint || j.name || j.symbol)) return j;
      } catch (_) { /* prova endpoint successivo */ }
    }
    return null;
  };

  const [metaRes, dexRes, pumpRes] = await Promise.allSettled([
    pump.inspectMint(mint),
    fetch(`https://api.dexscreener.com/tokens/v1/solana/${encodeURIComponent(mint)}`, { signal: AbortSignal.timeout(5500) })
      .then(r => (r.ok ? r.json() : null)),
    fetchPumpCoin()
  ]);

  const meta = metaRes.status === 'fulfilled' ? metaRes.value : {
    mint, exists: false, walletBalanceUi: 0, walletBalanceRaw: '0',
    mintAuthority: null, freezeAuthority: null, topHolders: [], top1Pct: null, top5Pct: 0
  };

  const pairs = Array.isArray(dexRes.status === 'fulfilled' ? dexRes.value : null) ? dexRes.value : [];
  pairs.sort((a, b) => (+b.liquidity?.usd || 0) - (+a.liquidity?.usd || 0));
  const best = pairs[0];

  const market = best ? {
    source: 'dexscreener',
    name: best.baseToken?.name || '',
    symbol: best.baseToken?.symbol || '',
    dexId: best.dexId || '',
    pairAddress: best.pairAddress || '',
    url: best.url || '',
    imageUrl: normalizeAssetUrl(best.info?.imageUrl || ''),
    priceUsd: best.priceUsd != null ? +best.priceUsd : null,
    priceNative: best.priceNative != null ? +best.priceNative : null,
    liquidityUsd: best.liquidity?.usd != null ? +best.liquidity.usd : null,
    fdv: best.fdv != null ? +best.fdv : null,
    marketCap: best.marketCap != null ? +best.marketCap : null,
    volume24h: best.volume?.h24 != null ? +best.volume.h24 : null,
    txns24h: { buys: best.txns?.h24?.buys ?? null, sells: best.txns?.h24?.sells ?? null },
    changePct: { m5: best.priceChange?.m5 ?? null, h1: best.priceChange?.h1 ?? null, h6: best.priceChange?.h6 ?? null, h24: best.priceChange?.h24 ?? null }
  } : null;

  const c = pumpRes.status === 'fulfilled' ? pumpRes.value : null;
  const pumpMeta = c ? {
    name: c.name || '',
    symbol: c.symbol || '',
    imageUri: normalizeAssetUrl(c.image_uri || ''),
    uri: normalizeAssetUrl(c.uri || c.metadata_uri || ''),
    description: c.description || '',
    complete: !!c.complete,
    raydiumPool: c.raydium_pool || null,
    virtualSolReserves: c.virtual_sol_reserves != null ? +c.virtual_sol_reserves / 1e9 : null,
    usdMarketCap: c.usd_market_cap != null ? +c.usd_market_cap : null
  } : null;

  let metaImg = '';
  if (!market?.imageUrl && !pumpMeta?.imageUri && pumpMeta?.uri) {
    for (const u of expandAssetUrls(pumpMeta.uri)) {
      try {
        const mr = await fetch(u, { signal: AbortSignal.timeout(4500) });
        if (mr.ok) {
          const mj = await mr.json();
          metaImg = normalizeAssetUrl(mj.image || mj.image_uri || '');
          if (metaImg) break;
        }
      } catch (_) { /* ignore */ }
    }
  }

  const image = market?.imageUrl || pumpMeta?.imageUri || metaImg || '';
  const estimatedValueUsd = (market?.priceUsd != null && meta.walletBalanceUi != null) ? market.priceUsd * meta.walletBalanceUi : null;
  const evalMetrics = best ? scorePhantomPair(best) : null;

  res.json({
    mint,
    name: market?.name || pumpMeta?.name || mint.slice(0, 6) + '…' + mint.slice(-4),
    symbol: market?.symbol || pumpMeta?.symbol || 'TOKEN',
    image,
    market,
    pump: pumpMeta,
    onChain: meta,
    evalMetrics,
    estimatedValueUsd,
    warnings: [
      ...(metaRes.status === 'rejected' ? ['RPC on-chain non disponibile'] : []),
      ...(!best && !c ? ['Nessuna coppia/metadata trovata su DexScreener o Pump.fun'] : [])
    ]
  });
}));

app.post('/api/pump/buy', wrap(async (req, res) => {
  const b = req.body || {};
  const solAmount = Number(b.solAmount ?? pCfg.buySolAmount);
  if (getPhantomSpentToday() + solAmount > pCfg.maxDailySol) {
    throw new Error(`Limite giornaliero Phantom superato (${pCfg.maxDailySol} SOL)`);
  }
  const r = await pump.buy({
    mint: b.mint,
    solAmount,
    slippagePct: b.slippagePct ?? pCfg.slippageBuyPct,
    priorityFeeSol: b.priorityFeeSol ?? pCfg.priorityFeeSol,
    pool: b.pool ?? pCfg.pool,
    blockFreeze: b.blockFreeze ?? pCfg.blockFreeze,
    blockMintAuth: b.blockMintAuth ?? pCfg.blockMintAuth
  });
  addPhantomSpent(solAmount);
  const info = await apiCoinSnapshot(b.mint);
  phantomPositions[r.mint] = {
    mint: r.mint,
    symbol: info.symbol,
    name: info.name,
    entryUsd: info.priceUsd || 0,
    spentSol: solAmount,
    tpPct: Number(b.tpPct ?? pCfg.tpPct),
    slPct: Number(b.slPct ?? pCfg.slPct),
    openedAt: Date.now(),
    txSignature: r.signature
  };
  savePhantomPos();
  res.json(r);
}));

app.post('/api/pump/sell', wrap(async (req, res) => {
  const b = req.body || {};
  const r = await pump.sell({
    mint: b.mint,
    amount: b.amount ?? '100%',
    slippagePct: b.slippagePct ?? pCfg.slippageSellPct,
    priorityFeeSol: b.priorityFeeSol ?? pCfg.priorityFeeSol,
    pool: b.pool ?? pCfg.pool
  });
  if (String(b.amount || '100%') === '100%' && phantomPositions[r.mint]) {
    delete phantomPositions[r.mint];
    savePhantomPos();
  }
  res.json(r);
}));

async function apiCoinSnapshot(mint) {
  try {
    const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${encodeURIComponent(mint)}`, { signal: AbortSignal.timeout(4000) });
    const arr = r.ok ? await r.json() : [];
    const best = Array.isArray(arr) ? arr[0] : null;
    return { name: best?.baseToken?.name || mint.slice(0, 6), symbol: best?.baseToken?.symbol || 'SPL', priceUsd: best?.priceUsd ? +best.priceUsd : 0 };
  } catch (_) { return { name: mint.slice(0, 6), symbol: 'SPL', priceUsd: 0 }; }
}

app.post('/api/scan', wrap(async (req, res) => { scan(); scanPhantomMarket(); res.json({ ok: true }); }));

app.post('/api/trade', wrap(async (req, res) => {
  const { symbol, direction, usdt, leverage, slPct, tpPct, useSignal } = req.body;
  const ct = (await getContracts())[symbol]; if (!ct) throw new Error('Simbolo non valido');
  const tk = (await getTickers())[symbol]; const price = tk.last;
  const long = direction === 'LONG'; const sg = long ? 1 : -1;
  const lev = clamp(Math.round(+leverage || cfg.leverage), 1, 125);
  let plan;
  const s = useSignal && scanState.results.find(x => x.symbol === symbol && x.direction === direction);
  if (s) {
    const bal = await getBalance(); const pcts = [cfg.tp1Pct, cfg.tp2Pct, cfg.tp3Pct];
    plan = { symbol, direction, qty: sizePlan(symbol, direction, price, Math.abs(price - s.sl), bal.equity), leverage: lev, sl: s.sl, tps: s.tps.map((p, i) => ({ price: p, pct: pcts[i] })), entryRef: price, score: s.score, source: 'manuale (segnale)' };
  } else {
    const notional = clamp(+usdt, 1, 1e7) * lev; const slp = clamp(+slPct || 2, 0.1, 50), tpp = clamp(+tpPct || 4, 0.1, 200);
    plan = { symbol, direction, qty: notional / price, leverage: lev, sl: price * (1 - sg * slp / 100), tps: [{ price: price * (1 + sg * tpp / 100), pct: 100 }], entryRef: price, source: 'manuale' };
  }
  const t = await executePlan(plan); acctCache.t = 0; res.json({ ok: true, trade: t });
}));

app.post('/api/close', wrap(async (req, res) => {
  const { symbol, side } = req.body; const pos = (await getPositions()).find(p => p.symbol === symbol && p.side === side);
  if (!pos) throw new Error('Posizione non trovata');
  await closePos(pos); acctCache.t = 0; res.json({ ok: true });
}));
async function closePos(p) {
  try { await bx('POST', '/openApi/swap/v1/trade/closePosition', { positionId: p.positionId }, true); }
  catch (e) {
    const hedge = await isHedge();
    await bx('POST', '/openApi/swap/v2/trade/order', { symbol: p.symbol, side: p.side === 'LONG' ? 'SELL' : 'BUY', positionSide: hedge ? p.side : 'BOTH', type: 'MARKET', quantity: p.qty }, true);
  }
  await bx('DELETE', '/openApi/swap/v2/trade/allOpenOrders', { symbol: p.symbol }, true).catch(() => { });
  log('ok', `Chiusa manualmente ${p.symbol} ${p.side}`);
}
app.post('/api/closeall', wrap(async (req, res) => {
  const pos = await getPositions(); for (const p of pos) await closePos(p).catch(e => log('err', `Chiusura ${p.symbol}: ${e.message}`));
  acctCache.t = 0; res.json({ ok: true, closed: pos.length });
}));
app.post('/api/cancel', wrap(async (req, res) => {
  const { symbol, orderId } = req.body; await bx('DELETE', '/openApi/swap/v2/trade/order', { symbol, orderId }, true); acctCache.t = 0; res.json({ ok: true });
}));
app.post('/api/panic', wrap(async (req, res) => {
  cfg.autoTrade = false; pCfg.autoBuy = false; saveCfg(); savePCfg();
  log('err', 'PANIC: auto-trade BingX + auto-buy Phantom OFF, chiusura posizioni + sell-all Solana');
  const pos = await getPositions().catch(() => []);
  for (const p of pos) await closePos(p).catch(e => log('err', `Chiusura ${p.symbol}: ${e.message}`));
  const pumpClosed = await pump.panicSellAll().catch(() => []);
  phantomPositions = {}; savePhantomPos();
  trades = {}; saveTrades(); acctCache.t = 0;
  res.json({ ok: true, closed: pos.length, pumpClosed });
}));

// ───────────────────────── Loop ─────────────────────────
(async function loop() {
  for (;;) {
    try { await scan(); } catch (e) { log('err', e.message); }
    await new Promise(r => setTimeout(r, cfg.scanIntervalSec * 1000));
  }
})();
(async function phantomLoop() {
  for (;;) {
    try { await scanPhantomMarket(); } catch (e) { log('err', e.message); }
    await new Promise(r => setTimeout(r, pCfg.scanIntervalSec * 1000));
  }
})();
setInterval(() => manageTrades().catch(e => log('warn', 'Gestione trade: ' + e.message)), 10000);

app.listen(PORT, () => log('info', `Sala Segnali avviata sulla porta ${PORT} — modalità ${cfg.mode.toUpperCase()}`));
