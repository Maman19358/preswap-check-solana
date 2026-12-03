/**
 * Local dev server for PreSwap Check. No dependencies, no API key.
 *
 * Serves the static frontend and answers /api/check from SAVED
 * CoinGecko fixtures (real responses captured 3 Dec 2026) instead of
 * the live API, so the full UI can be tested locally without any key.
 * The scoring runs through the real api/check.js code path.
 *
 *   npm run dev                       # serves test/fixtures (3 tokens)
 *   FIXTURES_DIR=/path/to/fixtures npm run dev   # all 10 test tokens
 *
 * Production (Vercel) is different: /api/check.js calls the live
 * CoinGecko API with COINGECKO_API_KEY from the environment.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { scoreToken, normalizeApiResponses, isSolanaAddress } = require("../api/check.js");

const ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const FIXTURES_DIR =
  process.env.FIXTURES_DIR || path.join(ROOT, "test", "fixtures");
const PORT = Number(process.env.PORT || 8080);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

// address -> symbol, from the saved *_info.json fixtures.
const byAddress = new Map();
for (const file of fs.readdirSync(FIXTURES_DIR)) {
  if (!file.endsWith("_info.json")) continue;
  const symbol = file.replace("_info.json", "");
  const info = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, file), "utf8"));
  const address = info && info.data && info.data.attributes && info.data.attributes.address;
  if (address) byAddress.set(address, symbol);
}
console.log(`fixtures: ${byAddress.size} tokens from ${FIXTURES_DIR}`);

function loadFixtureSet(symbol) {
  const read = (name) =>
    JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, `${symbol}_${name}.json`), "utf8"));
  return {
    info: read("info"),
    token: read("token"),
    pools: read("pools"),
    holders: read("holders"),
    pool: read("pool"),
  };
}

function handleCheck(url, res) {
  const address = url.searchParams.get("address");
  if (!isSolanaAddress(address)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Provide a valid Solana token address." }));
    return;
  }
  const symbol = byAddress.get(address);
  if (!symbol) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error:
          "Local demo only knows the saved test tokens. Try USDC, BONK, WIF, LIBRA or one of the other fixture tokens.",
      })
    );
    return;
  }
  const normalized = normalizeApiResponses(loadFixtureSet(symbol));
  normalized.address = address;
  const result = scoreToken(normalized);
  result.address = address;
  result.fetched_at = new Date().toISOString();
  result.data_by = "CoinGecko API (saved fixture, 3 Dec 2026)";
  result.demo = true;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(result));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/api/check") {
    handleCheck(url, res);
    return;
  }
  let filePath = path.join(ROOT, url.pathname === "/" ? "index.html" : url.pathname);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end("forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`PreSwap Check dev server: http://localhost:${PORT}`);
  console.log("Try: /api/check?address=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v (USDC)");
});
