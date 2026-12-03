# PreSwap Check — check a Solana token before you swap

> **Status: Phase 1 — work in progress.** The checker works locally and
> is tested against real CoinGecko data. Deployment, final README,
> screenshots and demo video come in later phases.

Paste a Solana token address, get a plain-language safety score (0–100)
across 7 gates: fresh, holders, bundle concentration, liquidity,
dev (mint/freeze/honeypot), supply, and narrative (manual only).
No wallet needed.

## Run locally

```bash
npm test        # scoring tests on real saved CoinGecko responses
npm run dev     # http://localhost:8080 — full UI on saved fixtures, no key needed
```

## Structure

- `index.html`, `style.css`, `app.js` — static frontend (vanilla JS)
- `api/check.js` — Vercel serverless function: CoinGecko proxy + 7-gate scoring
- `test/` — scoring tests + 3 representative fixtures (WIF, LIBRA, BONK)
- `scripts/dev-server.mjs` — local dev server (fixture-backed `/api/check`)

## Deploy

Needs a Vercel project linked to this repo with `COINGECKO_API_KEY` set
as an environment variable. See `.env.example`. The key never goes in
code, logs, or the browser.

Data by [CoinGecko API](https://www.coingecko.com/en/api).
