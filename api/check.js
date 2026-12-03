/**
 * Pre-swap token check — CoinGecko Long Tail hackathon, Consumer track.
 *
 * One serverless function: proxies the CoinGecko Pro API (key stays on the
 * server, never in the browser) and scores a Solana token against the
 * 7-gate screening checklist:
 *   1. Fresh — how old is the oldest pool (token age proxy)
 *   2. Holders — how many wallets hold it
 *   3. Concentration — top-10 holder share (bundle risk, partial: the API
 *      cannot prove several wallets share one owner)
 *   4. Liquidity — reserve size + locked liquidity share
 *   5. Dev — mint / freeze authority, honeypot flag, CoinGecko trust score
 *   6. Supply — is total supply inside the 500M-1B sweet spot
 *   7. Narrative — manual note only, never auto-scored
 * Plus: sell pressure from the token's own trading pair (h24 buys/sells).
 *
 * Thresholds are set from real data (see test/score.test.mjs, 10 real
 * tokens). Two data truths shape them:
 * - Top-10 share alone does not separate safe from risky: RAY (82.9%) and
 *   USDT (61.7%) are established tokens whose big holders are exchanges
 *   and protocol treasuries, while the LIBRA rug sits at 98.8%.
 * - Mint authority "yes" is normal for stablecoins (USDC/USDT) but a red
 *   flag for a fresh memecoin, so its severity depends on token maturity.
 *
 * Data by CoinGecko API. Holder data is Beta — last_updated is surfaced.
 */

"use strict";

const API_BASE = "https://pro-api.coingecko.com/api/v3";
const NETWORK = "solana";
const CACHE_TTL_MS = 60 * 1000; // CoinGecko data refreshes about once a minute.

// In-memory cache, one entry per address. Serverless instances are
// ephemeral, so this only helps repeat checks inside one warm instance.
const cache = new Map();

const SUPPLY_MIN = 500_000_000;
const SUPPLY_MAX = 1_000_000_000;

// A token counts as "established" when its oldest pool is older than 180
// days and its fully diluted valuation is above $10M. Established tokens
// get softer treatment on mint/freeze authority and on unlocked liquidity
// (big concentrated-liquidity pools are normally unlocked).
const ESTABLISHED_AGE_MS = 180 * 24 * 60 * 60 * 1000;
const ESTABLISHED_FDV_USD = 10_000_000;

function isEstablished(ageMs, fdvUsd) {
  return (
    typeof ageMs === "number" &&
    ageMs > ESTABLISHED_AGE_MS &&
    typeof fdvUsd === "number" &&
    fdvUsd > ESTABLISHED_FDV_USD
  );
}

function parseMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

// CoinGecko's onchain API returns most decimal fields as STRINGS
// ("35.7641", "7946447487.3291", "0.0") while a few (gt_score,
// holders.count, transaction counts) are real numbers. Coerce both;
// null / missing / non-numeric stays null. Never coerce null to 0:
// a null locked_liquidity_percentage means UNKNOWN, not zero.
function toNum(value) {
  if (value == null) return null;
  if (typeof value === "number") return Number.isNaN(value) ? null : value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isNaN(n) ? null : n;
  }
  return null;
}

function fmtAge(ms) {
  if (ms == null) return "unknown age";
  const hours = ms / 3_600_000;
  if (hours < 1) return "less than an hour old";
  if (hours < 24) return `${Math.floor(hours)} hour${hours < 2 ? "" : "s"} old`;
  const days = hours / 24;
  if (days < 30) return `${Math.floor(days)} day${days < 2 ? "" : "s"} old`;
  const months = days / 30;
  if (months < 12) return `${Math.floor(months)} month${months < 2 ? "" : "s"} old`;
  return `${(months / 12).toFixed(1)} years old`;
}

function fmtUsd(n) {
  if (typeof n !== "number" || Number.isNaN(n)) return "unknown";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

function fmtNum(n) {
  if (typeof n !== "number" || Number.isNaN(n)) return "unknown";
  return n.toLocaleString("en-US");
}

function fmtPct(n) {
  if (typeof n !== "number" || Number.isNaN(n)) return "unknown";
  return `${n.toFixed(1)}%`;
}

/**
 * Pick the pools that matter from the Top Pools list. The list is the
 * API's own "top" ranking (NOT sorted by reserve), so the top pool is
 * data[0] — the pool the API ranks first — and the pool-data call in
 * fetchAll targets that same pool, so reserve and lock always describe
 * ONE pool instead of two different ones.
 * - oldest: the earliest pool_created_at (token age proxy)
 * - top: the first pool in the list (liquidity read)
 * - ownPair: the first pool where the token is the base asset (name
 *   starts with the token symbol, e.g. "BONK / USDC"). Sell pressure
 *   is only meaningful there: in a "MONERO / SOL" pool the buys/sells
 *   count MONERO trades, not SOL trades.
 */
function pickPools(poolsList, symbol) {
  let oldest = null;
  let top = null;
  let ownPair = null;
  for (const row of poolsList || []) {
    const a = row && row.attributes;
    if (!a) continue;
    const created = parseMs(a.pool_created_at);
    if (created != null && (!oldest || created < oldest.created)) {
      oldest = { created, row: a };
    }
    if (!top) {
      top = { row: a };
    }
    const name = typeof a.name === "string" ? a.name : "";
    const isBase =
      symbol && name.toUpperCase().startsWith(symbol.toUpperCase() + " /");
    if (isBase && !ownPair) {
      ownPair = { row: a };
    }
  }
  return { oldest, top, ownPair };
}

/**
 * Normalize the five raw CoinGecko responses into the flat shape the
 * scorer reads. Kept separate so tests can feed saved fixtures through
 * the exact same path the live handler uses.
 */
function normalizeApiResponses({ info, token, pools, holders, pool }) {
  const infoAttrs = (info && info.data && info.data.attributes) || {};
  const tokenAttrs = (token && token.data && token.data.attributes) || {};
  const poolsList = (pools && Array.isArray(pools.data) && pools.data) || [];
  const holdersAttrs =
    (holders && holders.data && holders.data.attributes) || {};
  const poolAttrs = (pool && pool.data && pool.data.attributes) || {};
  return { infoAttrs, tokenAttrs, poolsList, holdersAttrs, poolAttrs };
}

/**
 * Score one token. Input is the normalized shape from
 * normalizeApiResponses(). Pure function — no network, no env.
 * Returns { score, verdict, gates, token }.
 */
function scoreToken(input, nowMs = Date.now()) {
  const { infoAttrs, tokenAttrs, poolsList, holdersAttrs, poolAttrs } = input;

  const symbol = infoAttrs.symbol || tokenAttrs.symbol || "?";
  const name = infoAttrs.name || tokenAttrs.name || "Unknown token";
  const holdersInfo = infoAttrs.holders || {};
  const distribution = holdersInfo.distribution_percentage || {};
  const top10 = toNum(distribution.top_10);
  const holdersCount = toNum(holdersInfo.count);
  const holdersUpdated = holdersInfo.last_updated || null;
  const topHoldersList = Array.isArray(holdersAttrs.holders)
    ? holdersAttrs.holders
    : [];
  const top1 =
    topHoldersList.length > 0
      ? toNum(topHoldersList[0].percentage)
      : null;

  const supply = toNum(tokenAttrs.normalized_total_supply);
  const fdv = toNum(tokenAttrs.fdv_usd);
  const price = toNum(tokenAttrs.price_usd);
  const vol24 = tokenAttrs.volume_usd
    ? toNum(tokenAttrs.volume_usd.h24)
    : null;

  const { oldest, top, ownPair } = pickPools(poolsList, symbol);
  const ageMs = oldest ? nowMs - oldest.created : null;
  const established = isEstablished(ageMs, fdv);

  const reserve = top ? toNum(top.row.reserve_in_usd) : null;
  // locked_liquidity_percentage can be null: that means UNKNOWN, never 0.
  const locked = poolAttrs ? toNum(poolAttrs.locked_liquidity_percentage) : null;
  const poolReserve = poolAttrs
    ? toNum(poolAttrs.reserve_in_usd) ?? reserve
    : reserve;

  const mint = infoAttrs.mint_authority ?? null; // "yes" | "no" | null
  const freeze = infoAttrs.freeze_authority ?? null;
  const honeypot = infoAttrs.is_honeypot ?? null; // true | false | "unknown"
  const gtScore = toNum(infoAttrs.gt_score);

  const gates = [];
  let score = 0;

  // Gate 1 — Fresh (max 10). New is unproven, so fresh is a warning,
  // never a pass. Age comes from the OLDEST pool in the top-20 list:
  // the top pool of an old token can be a brand-new pairing.
  {
    let pts;
    let status;
    let detail;
    if (ageMs == null) {
      pts = 0;
      status = "unknown";
      detail = "No pool found, so the token age cannot be read.";
    } else if (ageMs < 24 * 3_600_000) {
      pts = 0;
      status = "fail";
      detail = `Launched ${fmtAge(ageMs)} — less than a day old. Brand-new tokens have no track record yet.`;
    } else if (ageMs < 5 * 24 * 3_600_000) {
      pts = 5;
      status = "warn";
      detail = `Launched ${fmtAge(ageMs)} — still very new. Early buyers take the biggest risk.`;
    } else {
      pts = 10;
      status = "pass";
      detail = `Launched ${fmtAge(ageMs)} — old enough to have a history.`;
    }
    score += pts;
    gates.push({ id: "fresh", title: "Fresh — token age", status, points: pts, max: 10, detail });
  }

  // Gate 2 — Holders (max 10).
  {
    let pts;
    let status;
    let detail;
    if (holdersCount == null) {
      pts = 0;
      status = "unknown";
      detail = "Holder count is not available for this token.";
    } else if (holdersCount >= 50_000) {
      pts = 10;
      status = "pass";
      detail = `${fmtNum(holdersCount)} holders — widely held.`;
    } else if (holdersCount >= 5_000) {
      pts = 5;
      status = "warn";
      detail = `${fmtNum(holdersCount)} holders — a small community so far.`;
    } else {
      pts = 0;
      status = "fail";
      detail = `Only ${fmtNum(holdersCount)} holders — very few people hold this token.`;
    }
    score += pts;
    gates.push({ id: "holders", title: "Holders — how many wallets", status, points: pts, max: 10, detail });
  }

  // Gate 3 — Concentration / bundle risk (max 20). Partial by design:
  // the API cannot prove several wallets share one owner, so this is
  // concentration risk, not a bundle verdict. With over a million
  // holders the top-10 share is mostly exchanges and custodians, so the
  // penalty is floored there.
  {
    let pts;
    let status;
    let detail;
    if (top10 == null) {
      pts = 0;
      status = "unknown";
      detail = "Top-10 holder share is not available for this token.";
    } else {
      if (top10 > 90) {
        pts = 0;
        status = "fail";
      } else if (top10 > 60) {
        pts = 8;
        status = "warn";
      } else if (top10 > 30) {
        pts = 15;
        status = "pass";
      } else {
        pts = 20;
        status = "pass";
      }
      if (holdersCount != null && holdersCount >= 1_000_000) {
        pts = Math.max(pts, 15);
        status = pts >= 15 ? "pass" : status;
      }
      if (top1 != null && top1 > 45 && pts > 8) {
        pts = 8;
        status = "warn";
      }
      detail =
        `Top 10 holders own ${fmtPct(top10)}` +
        (top1 != null ? `, the largest single wallet owns ${fmtPct(top1)}` : "") +
        ". " +
        (status === "fail"
          ? "Almost everything sits in a few wallets — one of them selling can crash the price."
          : status === "warn"
            ? "Ownership is concentrated. Check who the big wallets are before buying."
            : "Ownership is spread out enough for this gate.");
      if (holdersCount != null && holdersCount >= 1_000_000) {
        detail += " With over a million holders, the big wallets are usually exchanges and custodians.";
      }
      detail += " Note: this shows concentration, not proof of a bundle — the API cannot prove wallets share one owner.";
    }
    score += pts;
    gates.push({ id: "concentration", title: "Bundle — top holder concentration", status, points: pts, max: 20, detail });
  }

  // Gate 4 — Liquidity (max 20): reserve size + locked share.
  {
    let reservePts;
    let reserveNote;
    if (reserve == null) {
      reservePts = 0;
      reserveNote = "liquidity size is unknown";
    } else if (reserve < 10_000) {
      reservePts = 0;
      reserveNote = `only ${fmtUsd(reserve)} of liquidity — very thin`;
    } else if (reserve < 100_000) {
      reservePts = 10;
      reserveNote = `${fmtUsd(reserve)} of liquidity — thin`;
    } else {
      reservePts = 20;
      reserveNote = `${fmtUsd(reserve)} of liquidity`;
    }
    let lockPts;
    let lockNote;
    let lockStatus;
    if (locked == null) {
      lockPts = 10;
      lockNote = "locked share unknown";
      lockStatus = "unknown";
    } else if (locked >= 80) {
      lockPts = 20;
      lockNote = `${fmtPct(locked)} of liquidity locked`;
      lockStatus = "pass";
    } else if (locked >= 20) {
      lockPts = 10;
      lockNote = `only ${fmtPct(locked)} of liquidity locked`;
      lockStatus = "warn";
    } else if (established) {
      // Big concentrated-liquidity pools (Raydium/Orca CLMM) are
      // normally unlocked — 0% locked is expected there, not a rug sign.
      lockPts = 20;
      lockNote = `${fmtPct(locked)} locked, but this is an established token with a large pool — unlocked CLMM liquidity is normal here`;
      lockStatus = "pass";
    } else {
      lockPts = 0;
      lockNote = `only ${fmtPct(locked)} of liquidity locked — the pool owner can pull it`;
      lockStatus = "fail";
    }
    const pts = Math.round((reservePts + lockPts) / 2);
    const status =
      reservePts === 0 || lockStatus === "fail"
        ? "fail"
        : lockStatus === "unknown" || reservePts === 10
          ? "warn"
          : "pass";
    score += pts;
    gates.push({
      id: "liquidity",
      title: "Liquidity — size and lock",
      status,
      points: pts,
      max: 20,
      detail: `Top pool holds ${reserveNote}; ${lockNote}.`,
    });
  }

  // Gate 5 — Dev (max 20): mint authority (10) + freeze authority (5)
  // + trust score (5). Mint "yes" is normal for stablecoins but a red
  // flag for a fresh memecoin, so severity depends on maturity.
  {
    let pts = 0;
    const notes = [];
    if (honeypot === true) {
      pts = 0;
      notes.push("Flagged as a honeypot: you may not be able to sell after buying.");
    } else {
      if (mint === "no") {
        pts += 10;
        notes.push("Mint authority is off — no one can print more tokens.");
      } else if (mint === "yes") {
        if (established) {
          pts += 5;
          notes.push("Mint authority is on — normal for stablecoins, but the supply can still grow.");
        } else {
          notes.push("Mint authority is ON — the creator can print more tokens at any time.");
        }
      } else {
        pts += 5;
        notes.push("Mint authority status is unknown.");
      }
      if (freeze === "no") {
        pts += 5;
        notes.push("Freeze authority is off — wallets cannot be frozen.");
      } else if (freeze === "yes") {
        if (established) {
          pts += 2;
          notes.push("Freeze authority is on — normal for stablecoins.");
        } else {
          notes.push("Freeze authority is ON — wallets holding this token can be frozen.");
        }
      } else {
        pts += 2;
        notes.push("Freeze authority status is unknown.");
      }
      if (gtScore == null) {
        pts += 2;
        notes.push("No CoinGecko trust score available.");
      } else if (gtScore >= 70) {
        pts += 5;
        notes.push(`CoinGecko trust score ${gtScore.toFixed(0)}/100 — high.`);
      } else if (gtScore >= 50) {
        pts += 3;
        notes.push(`CoinGecko trust score ${gtScore.toFixed(0)}/100 — middling.`);
      } else {
        notes.push(`CoinGecko trust score ${gtScore.toFixed(0)}/100 — low.`);
      }
      if (honeypot === false) {
        notes.push("Not flagged as a honeypot.");
      } else if (honeypot === "unknown" || honeypot == null) {
        notes.push("Honeypot status is not confirmed either way.");
      }
    }
    const status = honeypot === true ? "fail" : pts >= 15 ? "pass" : pts >= 8 ? "warn" : "fail";
    score += pts;
    gates.push({ id: "dev", title: "Dev — mint, freeze, honeypot", status, points: pts, max: 20, detail: notes.join(" ") });
  }

  // Gate 6 — Supply (max 10): inside the 500M–1B sweet spot.
  {
    let pts;
    let status;
    let detail;
    if (supply == null) {
      pts = 0;
      status = "unknown";
      detail = "Total supply is not available for this token.";
    } else if (supply >= SUPPLY_MIN && supply <= SUPPLY_MAX) {
      pts = 10;
      status = "pass";
      detail = `Total supply ${fmtNum(Math.round(supply))} — inside the 500M–1B sweet spot.`;
    } else {
      pts = 5;
      status = "warn";
      detail = `Total supply ${fmtNum(Math.round(supply))} — outside the preferred 500M–1B range. A different supply is not unsafe by itself, just outside the usual memecoin sweet spot.`;
    }
    score += pts;
    gates.push({ id: "supply", title: "Supply — 500M to 1B sweet spot", status, points: pts, max: 10, detail });
  }

  // Sell pressure (max 10): h24 sells vs buys in the token's own pair.
  // Plus a "dead token" check: almost no volume and almost no liquidity.
  {
    let pts;
    let status;
    let detail;
    const dead =
      (vol24 == null || vol24 < 1000) && (poolReserve == null || poolReserve < 10_000);
    if (dead) {
      pts = 0;
      status = "fail";
      detail = `Almost no trading in the last 24 hours (${vol24 == null ? "no volume data" : fmtUsd(vol24)}) and only ${fmtUsd(poolReserve)} of liquidity — this token looks abandoned.`;
    } else if (!ownPair) {
      pts = 5;
      status = "unknown";
      detail = "No direct trading pair for this token in the top pools, so buy/sell pressure cannot be read.";
    } else {
      const tx = (ownPair.row.transactions || {}).h24 || {};
      const buys = toNum(tx.buys) ?? 0;
      const sells = toNum(tx.sells) ?? 0;
      const total = buys + sells;
      if (total < 10) {
        pts = 5;
        status = "unknown";
        detail = `Only ${total} trades in the last 24 hours — too little activity to read sell pressure.`;
      } else if (sells > 2 * buys) {
        pts = 0;
        status = "fail";
        detail = `${fmtNum(sells)} sells vs ${fmtNum(buys)} buys in the last 24 hours — sellers dominate.`;
      } else if (sells > 1.5 * buys) {
        pts = 5;
        status = "warn";
        detail = `${fmtNum(sells)} sells vs ${fmtNum(buys)} buys in the last 24 hours — more selling than buying.`;
      } else {
        pts = 10;
        status = "pass";
        detail = `${fmtNum(buys)} buys vs ${fmtNum(sells)} sells in the last 24 hours — buying keeps up with selling.`;
      }
    }
    score += pts;
    gates.push({ id: "sell-pressure", title: "Sell pressure — 24h buys vs sells", status, points: pts, max: 10, detail });
  }

  // Gate 7 — Narrative: manual only, never auto-scored.
  {
    const websites = Array.isArray(infoAttrs.websites) ? infoAttrs.websites.length : 0;
    const socials = Array.isArray(infoAttrs.socials) ? infoAttrs.socials.length : 0;
    gates.push({
      id: "narrative",
      title: "Narrative — your own call",
      status: "manual",
      points: 0,
      max: 0,
      detail:
        `The API lists ${websites} website${websites === 1 ? "" : "s"} and ${socials} social link${socials === 1 ? "" : "s"} for this token — too thin to judge a story from. ` +
        "Narrative is a human judgement: does this token have a story people care about? Check its X account and community yourself before deciding.",
    });
  }

  // Verdict. A token younger than 5 days can never score SAFE — it has
  // no track record yet, however clean its other gates look.
  let verdict;
  if (score >= 75) verdict = "SAFE";
  else if (score >= 50) verdict = "CAUTION";
  else verdict = "RISKY";
  if (ageMs != null && ageMs < 5 * 24 * 3_600_000 && verdict === "SAFE") {
    verdict = "CAUTION";
  }

  return {
    score,
    verdict,
    gates,
    token: {
      address: input.address || null,
      name,
      symbol,
      price_usd: price,
      fdv_usd: fdv,
      market_cap_usd: toNum(tokenAttrs.market_cap_usd),
      holders_count: holdersCount,
      holders_last_updated: holdersUpdated,
      top_holders_last_updated: holdersAttrs.last_updated_at || null,
      top_holders: topHoldersList.slice(0, 10).map((h) => ({
        rank: h.rank,
        address: h.address,
        label: h.label || null,
        percentage: toNum(h.percentage),
      })),
      top_pool: top
        ? {
            name: top.row.name,
            address: top.row.address,
            reserve_in_usd: reserve,
            locked_liquidity_percentage: locked,
            pool_created_at: top.row.pool_created_at,
          }
        : null,
      oldest_pool_created_at: oldest ? oldest.row.pool_created_at : null,
      age_ms: ageMs,
    },
  };
}

/** Fetch the five CoinGecko responses for one address. */
async function fetchAll(address) {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    throw new Error("COINGECKO_API_KEY is not set");
  }
  const headers = { "x-cg-pro-api-key": key, Accept: "application/json" };
  async function get(path) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(API_BASE + path, { headers, signal: ctrl.signal });
      if (!res.ok) {
        throw new Error(`CoinGecko ${path} -> HTTP ${res.status}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }
  const [info, token, pools, holders] = await Promise.all([
    get(`/onchain/networks/${NETWORK}/tokens/${address}/info`),
    get(`/onchain/networks/${NETWORK}/tokens/${address}`),
    get(`/onchain/networks/${NETWORK}/tokens/${address}/pools`),
    get(`/onchain/networks/${NETWORK}/tokens/${address}/top_holders?holders=10`),
  ]);
  // Pool data for the top pool (data[0] of the Top Pools list) so the
  // liquidity + lock read describes the same pool the scorer uses.
  let pool = null;
  const poolsList = (pools && Array.isArray(pools.data) && pools.data) || [];
  const topAddr =
    poolsList.length > 0 && poolsList[0] && poolsList[0].attributes
      ? poolsList[0].attributes.address
      : null;
  if (topAddr) {
    pool = await get(`/onchain/networks/${NETWORK}/pools/${topAddr}`);
  }
  return { info, token, pools, holders, pool };
}

function isSolanaAddress(address) {
  return typeof address === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
}

/** Vercel serverless handler: GET /api/check?address=<solana mint>. */
async function handler(req, res) {
  const address =
    (req.query && req.query.address) || (req.url ? new URL(req.url, "http://x").searchParams.get("address") : null);
  if (!isSolanaAddress(address)) {
    res.status(400).json({
      error: "Provide a valid Solana token address, e.g. ?address=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    });
    return;
  }
  const cached = cache.get(address);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    res.status(200).json({ ...cached.result, cached: true });
    return;
  }
  try {
    const raw = await fetchAll(address);
    const normalized = normalizeApiResponses(raw);
    normalized.address = address;
    const result = scoreToken(normalized);
    result.address = address;
    result.fetched_at = new Date().toISOString();
    result.data_by = "CoinGecko API";
    cache.set(address, { at: Date.now(), result });
    res.status(200).json({ ...result, cached: false });
  } catch (err) {
    // Never leak the API key or upstream body: only the status line.
    res.status(502).json({ error: `Upstream check failed: ${err.message}` });
  }
}

module.exports = handler;
module.exports.scoreToken = scoreToken;
module.exports.normalizeApiResponses = normalizeApiResponses;
module.exports.fetchAll = fetchAll;
module.exports.isSolanaAddress = isSolanaAddress;
