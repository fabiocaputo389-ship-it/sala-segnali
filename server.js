// BingX Proxy per Render — firma HMAC, leva dinamica, normalizzazione e telemetria
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

const BASE = 'https://open-api.bingx.com';
const REQUEST_TIMEOUT_MS = Number(process.env.BINGX_TIMEOUT_MS || 12000);
const CACHE_TTL_MS = Number(process.env.PROXY_CACHE_TTL_MS || 2500);
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = Number(process.env.PROXY_RATE_MAX || 180);

const responseCache = new Map();
const rateBuckets = new Map();

function sign(params, secret) {
  const qs = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  const sig = crypto.createHmac('sha256', secret).update(qs).digest('hex');
  return `${qs}&signature=${sig}`;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeSymbol(raw) {
  if (raw === undefined || raw === null) return '';
  const cleaned = String(raw)
    .trim()
    .toUpperCase()
    .replace(/USDT\.P$/i, 'USDT')
    .replace(/[_\s:/]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!/^[A-Z0-9]{2,15}-[A-Z0-9]{2,10}$/.test(cleaned)) return '';
  return cleaned;
}

function normalizeDirection(raw) {
  const v = String(raw || '').trim().toUpperCase();
  if (v === 'LONG' || v === 'BUY') return { positionSide: 'LONG', orderSide: 'BUY' };
  if (v === 'SHORT' || v === 'SELL') return { positionSide: 'SHORT', orderSide: 'SELL' };
  return null;
}

function normalizeTriggerObj(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  let obj = raw;
  if (typeof obj === 'string') {
    let trimmed = obj.trim();
    if (!trimmed) return null;
    // Gestisce eventuale doppia serializzazione/escape proveniente da WebView
    for (let i = 0; i < 2; i += 1) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string') {
          trimmed = parsed.trim();
          continue;
        }
        obj = parsed;
        break;
      } catch (_) {
        return null;
      }
    }
  }
  if (typeof obj !== 'object' || Array.isArray(obj)) return null;

  const type = String(obj.type || 'STOP_MARKET').trim().toUpperCase();
  const stopPrice = Number(String(obj.stopPrice ?? obj.price ?? '').replace(',', '.'));
  if (!Number.isFinite(stopPrice) || stopPrice <= 0) return null;

  const normalized = {
    type,
    stopPrice // float64, NON stringa
  };
  if (obj.workingType) {
    normalized.workingType = String(obj.workingType).trim().toUpperCase();
  }
  return JSON.stringify(normalized);
}

/**
 * Leva dinamica basata sul capitale (USDT):
 * - <= $2.00: 20x
 * - <= $10.00: 10x
 * - <= $25.00: 5x
 * - <= $100.00: 3x
 * - > $100.00: 2x
 * Sempre clampata a [1, MAX_LEVERAGE].
 */
function computeDynamicLeverage(equityUsdt, overrideMax) {
  const envMax = Number(process.env.MAX_LEVERAGE || 20);
  const cap = Number.isFinite(overrideMax) && overrideMax > 0
    ? Math.min(envMax, Math.trunc(overrideMax))
    : envMax;
  const eq = Number(equityUsdt);

  let lev;
  if (!Number.isFinite(eq) || eq <= 0) lev = 3;
  else if (eq <= 2) lev = 20;
  else if (eq <= 10) lev = 10;
  else if (eq <= 25) lev = 5;
  else if (eq <= 100) lev = 3;
  else lev = 2;

  return Math.max(1, Math.min(cap, lev));
}

function checkRateLimit(key) {
  const now = Date.now();
  const entry = rateBuckets.get(key) || { count: 0, resetAt: now + RATE_WINDOW_MS };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + RATE_WINDOW_MS;
  }
  entry.count += 1;
  rateBuckets.set(key, entry);
  return entry.count <= RATE_MAX_REQ;
}

function getCached(cacheKey) {
  const item = responseCache.get(cacheKey);
  if (!item) return null;
  if (Date.now() > item.expiresAt) {
    responseCache.delete(cacheKey);
    return null;
  }
  return item.payload;
}

function setCached(cacheKey, payload, ttlMs = CACHE_TTL_MS) {
  if (responseCache.size > 2000) responseCache.clear();
  responseCache.set(cacheKey, { payload, expiresAt: Date.now() + ttlMs });
}

async function bingxSignedRequest(method, path, params, apiKey, apiSecret) {
  const q = Object.assign({}, params, { timestamp: String(Date.now()), recvWindow: '5000' });
  const qs = sign(q, apiSecret);
  const url = method === 'GET' ? `${BASE}${path}?${qs}` : `${BASE}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const opts = {
      method,
      headers: { 'X-BX-APIKEY': apiKey },
      signal: controller.signal
    };
    if (method !== 'GET') {
      opts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      opts.body = qs;
    }
    const r = await fetch(url, opts);
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = null;
    }
    return { ok: r.ok, status: r.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function requireProxyAuth(req, res, next) {
  const expectedToken = String(process.env.BINGX_PROXY_TOKEN || '').trim();
  const providedToken = String(req.headers['x-proxy-token'] || '').trim();
  if (!timingSafeEqualStr(providedToken, expectedToken)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const rateKey = `${req.ip || 'unknown'}:${providedToken.slice(0, 10)}`;
  if (!checkRateLimit(rateKey)) {
    return res.status(429).json({ error: 'proxy_rate_limited', retryAfterMs: RATE_WINDOW_MS });
  }
  return next();
}

function getCredentials(res) {
  const apiKey = String(process.env.BINGX_API_KEY || '').trim();
  const apiSecret = String(process.env.BINGX_SECRET_KEY || '').trim();
  if (!apiKey || !apiSecret) {
    res.status(400).json({ error: 'missing_keys' });
    return null;
  }
  return { apiKey, apiSecret };
}

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'bingx-proxy', version: '3.2-pro' });
});

app.get('/api/bingx/health', requireProxyAuth, (req, res) => {
  res.json({
    ok: true,
    hasKeys: Boolean(process.env.BINGX_API_KEY && process.env.BINGX_SECRET_KEY),
    maxLeverage: Number(process.env.MAX_LEVERAGE || 20),
    cacheEntries: responseCache.size
  });
});

app.post('/api/bingx/leverage-preview', requireProxyAuth, (req, res) => {
  const equity = Number(String((req.body && req.body.equityUsdt) ?? 0).replace(',', '.'));
  const maxLev = Number((req.body && req.body.maxLeverage) ?? process.env.MAX_LEVERAGE ?? 20);
  const leverage = computeDynamicLeverage(equity, maxLev);
  res.json({ equityUsdt: equity, leverage, maxLeverage: maxLev });
});

app.post('/api/bingx/income', requireProxyAuth, async (req, res) => {
  const creds = getCredentials(res);
  if (!creds) return;
  const body = req.body || {};
  const params = {};
  const sym = normalizeSymbol(body.symbol);
  if (sym) params.symbol = sym;
  if (body.incomeType) params.incomeType = String(body.incomeType).trim();
  params.limit = String(Math.min(1000, Math.max(1, Number(body.limit || 100))));
  try {
    const out = await bingxSignedRequest('GET', '/openApi/swap/v2/user/income', params, creds.apiKey, creds.apiSecret);
    return res.status(out.status).type('application/json').send(out.text);
  } catch (e) {
    return res.status(502).json({ error: 'proxy_upstream_failed', message: String(e) });
  }
});

app.post('/api/bingx', requireProxyAuth, async (req, res) => {
  const creds = getCredentials(res);
  if (!creds) return;

  const body = req.body || {};
  const method = String(body.method || 'GET').toUpperCase();
  const path = String(body.path || '').trim();
  const rawParams = Object.assign({}, body.params || {});

  const allowedMethods = {
    '/openApi/swap/v2/quote/price': 'GET',
    '/openApi/swap/v2/user/balance': 'GET',
    '/openApi/swap/v2/user/positions': 'GET',
    '/openApi/swap/v2/user/income': 'GET',
    '/openApi/swap/v2/trade/leverage': 'POST',
    '/openApi/swap/v2/trade/order': 'POST'
  };

  if (allowedMethods[path] !== method) {
    return res.status(400).json({ error: 'bad_path_or_method' });
  }

  const params = {};
  if (rawParams.symbol !== undefined) {
    const sym = normalizeSymbol(rawParams.symbol);
    if (!sym) return res.status(400).json({ error: 'invalid_symbol', raw: rawParams.symbol });
    params.symbol = sym;
  }

  let currentEquity = Number(String(body.equityUsdt ?? rawParams.equityUsdt ?? '').replace(',', '.'));
  const needsEquity =
    path === '/openApi/swap/v2/trade/leverage' &&
    body.autoLeverage !== false &&
    (!Number.isFinite(currentEquity) || currentEquity <= 0);

  if (needsEquity) {
    const balCacheKey = `bal:${creds.apiKey.slice(-6)}`;
    let balPayload = getCached(balCacheKey);
    if (!balPayload) {
      const balRes = await bingxSignedRequest('GET', '/openApi/swap/v2/user/balance', {}, creds.apiKey, creds.apiSecret);
      if (balRes.ok && balRes.json && balRes.json.data) {
        balPayload = balRes.json.data;
        setCached(balCacheKey, balPayload, 4000);
      }
    }
    const balObj = Array.isArray(balPayload)
      ? balPayload.find((x) => x.asset === 'USDT')
      : balPayload && balPayload.balance;
    if (balObj) {
      currentEquity = Number(balObj.equity ?? balObj.balance ?? balObj.availableMargin ?? NaN);
    }
  }

  if (path === '/openApi/swap/v2/trade/leverage') {
    if (!params.symbol) return res.status(400).json({ error: 'missing_symbol' });
    const dir = normalizeDirection(rawParams.side || rawParams.positionSide || body.side);
    if (!dir) return res.status(400).json({ error: 'invalid_side_or_positionSide' });

    const useAuto = body.autoLeverage !== false && (rawParams.leverage === undefined || body.forceDynamic === true);
    const maxLev = Number(body.maxLeverage ?? rawParams.maxLeverage ?? process.env.MAX_LEVERAGE ?? 20);
    const manualLev = Number(rawParams.leverage);
    const leverage = useAuto
      ? computeDynamicLeverage(currentEquity, maxLev)
      : (Number.isFinite(manualLev) && manualLev >= 1 ? Math.min(Math.trunc(manualLev), Math.trunc(maxLev)) : computeDynamicLeverage(currentEquity, maxLev));

    params.side = dir.positionSide;
    params.leverage = String(leverage);
  }

  if (path === '/openApi/swap/v2/trade/order') {
    if (!params.symbol) return res.status(400).json({ error: 'missing_symbol' });
    const dir = normalizeDirection(rawParams.side || body.side);
    if (!dir) return res.status(400).json({ error: 'invalid_side' });

    const posSide = rawParams.positionSide
      ? normalizeDirection(rawParams.positionSide)?.positionSide
      : dir.positionSide;
    if (!posSide) return res.status(400).json({ error: 'invalid_positionSide' });

    const qty = Number(String(rawParams.quantity ?? '').replace(',', '.'));
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'invalid_quantity' });

    params.side = dir.orderSide;
    params.positionSide = posSide;
    params.type = String(rawParams.type || 'MARKET').toUpperCase();
    params.quantity = String(qty);

    if (rawParams.price !== undefined && params.type !== 'MARKET') {
      const px = Number(String(rawParams.price).replace(',', '.'));
      if (!Number.isFinite(px) || px <= 0) return res.status(400).json({ error: 'invalid_price' });
      params.price = String(px);
    }

    const slJson = normalizeTriggerObj(rawParams.stopLoss);
    const tpJson = normalizeTriggerObj(rawParams.takeProfit);
    if (rawParams.stopLoss !== undefined && rawParams.stopLoss !== null && !slJson) {
      return res.status(400).json({ error: 'invalid_stopLoss_format' });
    }
    if (rawParams.takeProfit !== undefined && rawParams.takeProfit !== null && !tpJson) {
      return res.status(400).json({ error: 'invalid_takeProfit_format' });
    }
    if (slJson) params.stopLoss = slJson;
    if (tpJson) params.takeProfit = tpJson;
  }

  const cacheKey = method === 'GET' ? `GET:${path}:${params.symbol || ''}` : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached) return res.status(200).type('application/json').send(cached);
  }

  try {
    const out = await bingxSignedRequest(method, path, params, creds.apiKey, creds.apiSecret);
    if (cacheKey && out.ok) setCached(cacheKey, out.text);
    return res.status(out.status).type('application/json').send(out.text);
  } catch (e) {
    const isAbort = e && e.name === 'AbortError';
    return res.status(isAbort ? 504 : 502).json({
      error: isAbort ? 'proxy_upstream_timeout' : 'proxy_upstream_failed',
      message: String(e)
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`BingX proxy v3.2-pro in ascolto su ${PORT}`);
});
