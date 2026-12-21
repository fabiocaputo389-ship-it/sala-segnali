// BingX Proxy per Render — firma HMAC lato server
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const app = express();
app.use(cors());
app.use(express.json());
const BASE = 'https://open-api.bingx.com';
function sign(params, secret) {
  const qs = Object.keys(params).sort()
    .map(function(k){ return k + '=' + encodeURIComponent(params[k]); }).join('&');
  const sig = crypto.createHmac('sha256', secret).update(qs).digest('hex');
  return qs + '&signature=' + sig;
}
app.get('/', function(req, res){ res.json({ ok:true, service:'bingx-proxy' }); });
app.post('/api/bingx', async function(req, res){
  const expectedToken = String(process.env.BINGX_PROXY_TOKEN || '').trim();
  const providedToken = String(req.headers['x-proxy-token'] || '').trim();
  const expectedBuffer = Buffer.from(expectedToken);
  const providedBuffer = Buffer.from(providedToken);
  if (!expectedToken || providedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
    console.warn('[proxy 401]', {
      hasExpected: Boolean(expectedToken),
      expectedLen: expectedToken.length,
      providedLen: providedToken.length,
      ua: String(req.headers['user-agent'] || '').slice(0, 60)
    });
    return res.status(401).json({ error:'unauthorized' });
  }
  const body = req.body || {};
  const method = String(body.method || 'GET').toUpperCase();
  const path = body.path || '';
  const params = body.params || {};
  const apiKey = process.env.BINGX_API_KEY;
  const apiSecret = process.env.BINGX_SECRET_KEY;
  if (!apiKey || !apiSecret) return res.status(400).json({ error:'missing_keys' });
  const allowedMethods = {
    '/openApi/swap/v2/quote/price':'GET',
    '/openApi/swap/v2/user/balance':'GET',
    '/openApi/swap/v2/user/positions':'GET',
    '/openApi/swap/v2/trade/leverage':'POST',
    '/openApi/swap/v2/trade/order':'POST'
  };
  if (allowedMethods[path] !== method) return res.status(400).json({ error:'bad_path_or_method' });
  const q = Object.assign({}, params, { timestamp: String(Date.now()) });
  const url = BASE + path + '?' + sign(q, apiSecret);
  try {
    const r = await fetch(url, { method: method, headers: { 'X-BX-APIKEY': apiKey, 'Content-Type':'application/json' } });
    const t = await r.text();
    res.status(r.status).type('application/json').send(t);
  } catch (e) {
    res.status(502).json({ error:'proxy_upstream_failed', message:String(e) });
  }
});
const PORT = process.env.PORT || 3000;
app.listen(PORT, function(){ console.log('BingX proxy in ascolto su ' + PORT); });
