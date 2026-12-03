/**
 * Score tests against REAL CoinGecko responses saved as fixtures.
 *
 * Run:  npm test
 *       FIXTURES_DIR=/path/to/fixtures node test/score.test.cjs
 *
 * Fixtures are the five raw API responses per token (info, token, pools,
 * holders, pool). The repo ships three representative sets in
 * test/fixtures (WIF = healthy, LIBRA = known rug, BONK = null locked
 * liquidity). The full 10-token set lives outside the repo and is run
 * with FIXTURES_DIR pointing at it.
 *
 * Expected verdicts come from the real data, not from guesses:
 * - WIF / USDC / SOL / BONK / USDT / RAY land SAFE.
 * - WARREN / TERMINUS land CAUTION (young, thin, few holders).
 * - JELLYKIT scores high on paper but is under 5 days old, so the
 *   under-5-days cap holds it at CAUTION.
 * - LIBRA lands RISKY: top-10 share 98.8%, $2.7K of liquidity, dead
 *   volume, trust score 42 — even though its mint is renounced and its
 *   supply sits inside the sweet spot.
 */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { scoreToken, normalizeApiResponses } = require("../api/check");

const FIXTURES_DIR =
  process.env.FIXTURES_DIR || path.join(__dirname, "fixtures");

// Fetch time of the fixtures (3 Dec 2026, ~13:00 UTC) so pool ages are
// computed against the day the data was captured, not "now".
const FIXTURE_NOW_MS = Date.parse("2026-12-03T13:00:00Z");

const EXPECTED = {
  USDC: "SAFE",
  SOL: "SAFE",
  BONK: "SAFE",
  USDT: "SAFE",
  RAY: "SAFE",
  WIF: "SAFE",
  WARREN: "CAUTION",
  JELLYKIT: "CAUTION",
  TERMINUS: "CAUTION",
  LIBRA: "RISKY",
};

function loadFixtureSet(symbol) {
  const read = (name) =>
    JSON.parse(
      fs.readFileSync(path.join(FIXTURES_DIR, `${symbol}_${name}.json`), "utf8")
    );
  return {
    info: read("info"),
    token: read("token"),
    pools: read("pools"),
    holders: read("holders"),
    pool: read("pool"),
  };
}

function symbolsPresent() {
  return fs
    .readdirSync(FIXTURES_DIR)
    .filter((f) => f.endsWith("_info.json"))
    .map((f) => f.replace("_info.json", ""))
    .sort();
}

for (const symbol of symbolsPresent()) {
  test(`${symbol} scores as expected`, () => {
    const raw = loadFixtureSet(symbol);
    const normalized = normalizeApiResponses(raw);
    normalized.address = "test-address";
    const result = scoreToken(normalized, FIXTURE_NOW_MS);

    assert.equal(
      result.verdict,
      EXPECTED[symbol],
      `${symbol}: expected ${EXPECTED[symbol]}, got ${result.verdict} (score ${result.score})`
    );
    assert.ok(
      Number.isInteger(result.score) && result.score >= 0 && result.score <= 100,
      `${symbol}: score ${result.score} out of range`
    );

    // Every gate is fully formed.
    const ids = result.gates.map((g) => g.id);
    for (const want of [
      "fresh",
      "holders",
      "concentration",
      "liquidity",
      "dev",
      "supply",
      "sell-pressure",
      "narrative",
    ]) {
      assert.ok(ids.includes(want), `${symbol}: missing gate ${want}`);
    }
    for (const g of result.gates) {
      assert.equal(typeof g.title, "string", `${symbol}/${g.id}: no title`);
      assert.equal(typeof g.detail, "string", `${symbol}/${g.id}: no detail`);
      assert.ok(
        ["pass", "warn", "fail", "unknown", "manual"].includes(g.status),
        `${symbol}/${g.id}: bad status ${g.status}`
      );
      assert.ok(
        Number.isInteger(g.points) && g.points >= 0 && g.points <= g.max,
        `${symbol}/${g.id}: bad points ${g.points}/${g.max}`
      );
    }

    // Narrative is never auto-scored.
    const narrative = result.gates.find((g) => g.id === "narrative");
    assert.equal(narrative.status, "manual");
    assert.equal(narrative.max, 0);

    // Holder data carries its Beta last_updated stamp.
    assert.ok(
      result.token.holders_last_updated,
      `${symbol}: holders_last_updated missing`
    );
  });
}

test("BONK: null locked liquidity reads as unknown, never zero", () => {
  if (!symbolsPresent().includes("BONK")) return;
  const result = scoreToken(
    normalizeApiResponses(loadFixtureSet("BONK")),
    FIXTURE_NOW_MS
  );
  const liq = result.gates.find((g) => g.id === "liquidity");
  assert.match(liq.detail, /unknown/i, "BONK lock detail must say unknown");
  assert.doesNotMatch(liq.detail, /0% of liquidity locked/);
  assert.equal(result.token.top_pool.locked_liquidity_percentage, null);
});

test("LIBRA: concentration and liquidity both fail", () => {
  if (!symbolsPresent().includes("LIBRA")) return;
  const result = scoreToken(
    normalizeApiResponses(loadFixtureSet("LIBRA")),
    FIXTURE_NOW_MS
  );
  const conc = result.gates.find((g) => g.id === "concentration");
  const liq = result.gates.find((g) => g.id === "liquidity");
  assert.equal(conc.status, "fail", "LIBRA top-10 98.8% must fail");
  assert.equal(conc.points, 0);
  assert.equal(liq.status, "fail", "LIBRA $2.7K reserve must fail");
  assert.ok(result.score < 50, `LIBRA score ${result.score} must be < 50`);
});

test("JELLYKIT: high paper score is capped at CAUTION while under 5 days old", () => {
  if (!symbolsPresent().includes("JELLYKIT")) return;
  const result = scoreToken(
    normalizeApiResponses(loadFixtureSet("JELLYKIT")),
    FIXTURE_NOW_MS
  );
  assert.equal(result.verdict, "CAUTION");
  assert.ok(result.score >= 70, `JELLYKIT score ${result.score} should be high on paper`);
});

test("WIF: clean across the board", () => {
  if (!symbolsPresent().includes("WIF")) return;
  const result = scoreToken(
    normalizeApiResponses(loadFixtureSet("WIF")),
    FIXTURE_NOW_MS
  );
  assert.equal(result.verdict, "SAFE");
  assert.ok(result.score >= 85, `WIF score ${result.score} should be >= 85`);
  for (const g of result.gates) {
    if (g.id !== "narrative") {
      assert.notEqual(g.status, "fail", `WIF gate ${g.id} must not fail`);
    }
  }
});
