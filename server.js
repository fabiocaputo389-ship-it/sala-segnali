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
