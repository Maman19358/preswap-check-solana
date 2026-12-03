/**
 * PreSwap Check — frontend. No framework, no build step.
 * Talks only to /api/check, which holds the CoinGecko API key server-side.
 * The key never reaches the browser.
 */
"use strict";

const EXAMPLES = [
  { label: "USDC", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  { label: "BONK", address: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { label: "WIF", address: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { label: "Jellykit", address: "As3rxG4S3zAfWiKfxdJmZNP2YERkif94yio9MZ7Jpump" },
  { label: "LIBRA", address: "Bo9jh3wsmcC2AjakLWzNmKJ3SgtZmXEcSaW7L2FAvUsU" },
];

const form = document.getElementById("check-form");
const input = document.getElementById("address");
const button = document.getElementById("check-btn");
const formError = document.getElementById("form-error");
const loading = document.getElementById("loading");
const result = document.getElementById("result");

function isSolanaAddress(value) {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

function shortAddress(value) {
  if (!value || value.length < 12) return value || "";
  return value.slice(0, 4) + "…" + value.slice(-4);
}

function fmtUsd(n) {
  if (typeof n !== "number" || Number.isNaN(n)) return "—";
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  return "$" + n.toFixed(0);
}

function fmtPct(n) {
  if (typeof n !== "number" || Number.isNaN(n)) return "—";
  return n.toFixed(1) + "%";
}

function verdictLine(verdict, score) {
  if (verdict === "SAFE") {
    return `Score ${score}/100 — this token passes the checks. Still do your own research before swapping.`;
  }
  if (verdict === "CAUTION") {
    return `Score ${score}/100 — some warning signs. Read the yellow and red cards below before you decide.`;
  }
  return `Score ${score}/100 — several red flags. Do not swap into this token without understanding exactly why.`;
}

function renderResult(data) {
  const banner = document.getElementById("verdict-banner");
  const verdictClass = data.verdict.toLowerCase();
  banner.className = verdictClass;
  banner.innerHTML =
    `<p class="verdict-word">${data.verdict} · ${data.score}/100</p>` +
    `<p class="verdict-line">${verdictLine(data.verdict, data.score)}</p>`;

  const t = data.token || {};
  document.getElementById("token-head").innerHTML =
    `<h2>${escapeHtml(t.name || "Unknown token")} (${escapeHtml(t.symbol || "?")})</h2>` +
    `<p class="facts">` +
    `<span>Price ${t.price_usd != null ? "$" + t.price_usd : "—"}</span>` +
    `<span>FDV ${fmtUsd(t.fdv_usd)}</span>` +
    `<span>Market cap ${fmtUsd(t.market_cap_usd)}</span>` +
    `<span>${t.holders_count != null ? t.holders_count.toLocaleString("en-US") + " holders" : "holders unknown"}</span>` +
    `</p>`;

  const gatesEl = document.getElementById("gates");
  gatesEl.innerHTML = "";
  for (const g of data.gates || []) {
    const card = document.createElement("div");
    card.className = `gate ${g.status}`;
    const points = g.max > 0 ? `<span class="points">${g.points}/${g.max} pts</span>` : "";
    card.innerHTML =
      `<span class="status">${escapeHtml(g.status)}</span>` +
      `<h3>${escapeHtml(g.title)} ${points}</h3>` +
      `<p>${escapeHtml(g.detail)}</p>`;
    gatesEl.appendChild(card);
  }

  const holdersNote = document.getElementById("holders-note");
  holdersNote.textContent =
    "Concentration is a risk signal, not proof of a bundle — public data cannot prove wallets share one owner." +
    (t.holders_last_updated
      ? ` Holder data is Beta, last updated ${new Date(t.holders_last_updated).toUTCString()}.`
      : "");

  const tbody = document.querySelector("#holders-table tbody");
  tbody.innerHTML = "";
  for (const h of t.top_holders || []) {
    const tr = document.createElement("tr");
    tr.innerHTML =
      `<td>${h.rank}</td>` +
      `<td class="mono">${escapeHtml(shortAddress(h.address))}</td>` +
      `<td>${escapeHtml(h.label || "—")}</td>` +
      `<td>${fmtPct(h.percentage)}</td>`;
    tbody.appendChild(tr);
  }
  if ((t.top_holders || []).length === 0) {
    tbody.innerHTML = `<tr><td colspan="4">No holder list available for this token.</td></tr>`;
  }

  const meta = document.getElementById("meta-line");
  const parts = ["Data by CoinGecko API."];
  if (data.fetched_at) parts.push(`Checked ${new Date(data.fetched_at).toUTCString()}.`);
  if (data.cached) parts.push("Served from a 60-second cache.");
  meta.textContent = parts.join(" ");

  result.hidden = false;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function check(address) {
  formError.hidden = true;
  result.hidden = true;
  loading.hidden = false;
  button.disabled = true;
  try {
    const res = await fetch(`/api/check?address=${encodeURIComponent(address)}`);
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `Check failed (HTTP ${res.status})`);
    }
    renderResult(data);
  } catch (err) {
    formError.textContent = err.message;
    formError.hidden = false;
  } finally {
    loading.hidden = true;
    button.disabled = false;
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const address = input.value.trim();
  if (!isSolanaAddress(address)) {
    formError.textContent =
      "That does not look like a Solana token address (base58, 32–44 characters).";
    formError.hidden = false;
    return;
  }
  check(address);
});

// One-click examples.
const examplesEl = document.getElementById("examples");
for (const ex of EXAMPLES) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = ex.label;
  btn.addEventListener("click", () => {
    input.value = ex.address;
    check(ex.address);
  });
  examplesEl.appendChild(btn);
}
