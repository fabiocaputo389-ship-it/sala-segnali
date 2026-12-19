# Sala Segnali BingX

Scanner multi-mercato (crypto, azioni, materie prime, forex, indici) con punteggio 0-100,
esecuzione automatica su BingX Futures, SL + 3 TP, break-even, limiti di rischio, posizioni e ordini aperti,
grafici, trade manuale e inserimento chiavi API dall'interfaccia.

## Avvio su Render
1. Carica questa cartella su un repo GitHub.
2. Render > New > Web Service. Build: `npm install`. Start: `npm start`.
3. Variabili ambiente:
   - `APP_PASSWORD` (obbligatoria, lunga): password per entrare nella sala
   - `BINGX_API_KEY`, `BINGX_API_SECRET` (opzionali: altrimenti le inserisci dalla scheda "API BingX")
4. Apri l'URL, entra, parti in modalita DEMO (VST, saldo virtuale).

## Locale
```
npm install
APP_PASSWORD=la-tua-password npm start
```

## Sicurezza
- Chiave BingX con soli permessi Lettura + Trading Futures, MAI prelievo. Limita all'IP del server se puoi.
- Le chiavi inserite da interfaccia stanno solo in memoria.
- Auto-trade spento di default. Pulsante PANIC: spegne tutto e chiude ogni posizione.
- Stop giornaliero, rischio % per trade, massimo posizioni, cooldown per simbolo.
- Se lo stop loss non puo essere piazzato, la posizione viene chiusa subito.

## Nota
Nessuna strategia garantisce profitti. Prova a lungo in DEMO prima di passare a LIVE.
