import { fetchLiveQuotes, refreshExtraQuotes, refreshPredictionResults } from "./polymarket-data.mjs";
import { evaluateExtraMarkets, evaluatePolymarket, LOW_LIQUIDITY, recordAnalytics } from "./polymarket-signals.mjs";
import { isFreshForecast, SOCCER_OUTCOMES } from "./soccer-forecast.mjs";
import { loadPaperTrading, loadRn1Paper, loadSavedLiveTrading } from "./polymarket-trading.mjs";
import { matchStub, openMatchAnalysis } from "./polymarket-analysis.mjs";

const MEMORY_KEY = "enginebola_polymarket_memory_v1";
const MARKET_CACHE_MS = 5 * 60_000;
const DATA_ROOT = location.hostname === "enginebola.web.id"
  ? "https://raw.githubusercontent.com/arnoldkarstark-art/obsidian-diamond-v18/main/data/"
  : "./data/";
const labels = { home: "Home", draw: "Draw", away: "Away" };
const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Yerevan", dateStyle: "short" });
const dateLabel = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Yerevan", weekday: "short", month: "short", day: "numeric",
});
const byId = (id) => document.getElementById(id);
const modeButtons = document.querySelectorAll(".market-mode-switch button");
const viewButtons = document.querySelectorAll("[data-pm-view]");
const matchList = byId("pm-match-list");
const memoryList = byId("pm-memory-list");
const search = byId("pm-search");
const date = byId("pm-date");
const sort = byId("pm-sort");
let mode = "standard";
const initialTab = new URLSearchParams(location.search).get("pm");
let view = [...viewButtons].some((button) => button.dataset.pmView === initialTab) ? initialTab : "matches";
let events = [];
let feedGeneratedAt = "";
let scheduled = [];
let marketsFetchedAt = 0;
let marketError = "";
let memoryNotice = "";
let privateRecords = readSavedRecords();
let liveQuotes = new Map();
let checkedIds = new Set();
let liveTimer;
let quoteRequest = 0;
let matchFilter = "all";
let historyFilter = "all";

function readSavedRecords() {
  try {
    const payload = JSON.parse(localStorage.getItem(MEMORY_KEY));
    return Array.isArray(payload) ? payload : [];
  } catch {
    return [];
  }
}

function saveRecords(records) {
  localStorage.setItem(MEMORY_KEY, JSON.stringify(records));
  privateRecords = records;
}

function eventLink(slug) {
  return `<a href="https://polymarket.com/event/${encodeURIComponent(slug)}" target="_blank" rel="noopener noreferrer">Open on Polymarket ↗</a>`;
}

function cardHeader(event) {
  const model = event.forecast || event;
  const club = (team, id) => `<span class="pm-fixture-title">${teamCrestHtml(id, team, event.league,
    model.country_code, "", "", "pm-crest")}${esc(team)}</span>`;
  return `<div><div class="pm-card-meta">
    <span class="pm-league">${lgEmojiOf(event.league, model.country_code, "", model.league_id)} ${esc(event.league)}</span>
    <time datetime="${esc(event.kickoff)}">${dateLabel.format(new Date(event.kickoff))} · ${fmtKickoff(event.kickoff)}</time>
    </div><h2 class="pm-fixture-title">${club(event.home, model.home_team_id)} vs. ${club(event.away, model.away_team_id)}</h2></div>`;
}

const cents = (value) => Number.isFinite(value) ? `${(value * 100).toFixed(1)}¢` : "—";
const signed = (value, unit = "") => Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${value.toFixed(1)}${unit}` : "—";

function outcomeGrid(quotes, model, evaluated, result) {
  return `<div class="pm-outcomes">${SOCCER_OUTCOMES.map((outcome) => {
    const [yes, no] = evaluated.plays.filter((play) => play.outcome === outcome);
    const quote = quotes[outcome];
    const wide = Number.isFinite(quote.ask) && Number.isFinite(quote.bid) && quote.ask - quote.bid >= 0.06 - 1e-8;
    const low = Number.isFinite(quote.liquidity) && quote.liquidity < LOW_LIQUIDITY;
    const edge = (play) => play.blocked ? "Veto" : signed(play.gap_pp, "pp");
    return `<div class="pm-outcome" data-winner="${result === outcome}">
      <strong>${labels[outcome]}</strong>
      <span class="pm-price">YES ${cents(yes.ask)} · <span class="${yes.gap_pp > 0 && !yes.blocked ? "pm-positive" : ""}">${edge(yes)}</span></span>
      <span class="pm-price">NO ${no.label} ${cents(no.ask)} · <span class="${no.gap_pp > 0 && !no.blocked ? "pm-positive" : ""}">${edge(no)}</span></span>
      <span class="pm-model">Model ${(100 * model.probabilities[outcome]).toFixed(1)}%</span>
      ${model.raw_probabilities ? `<span>Raw ${(100 * model.raw_probabilities[outcome]).toFixed(1)}%</span>` : ""}
      ${wide || low ? `<span class="pm-caution">${[wide && "Wide spread", low && "Low liquidity"].filter(Boolean).join(" · ")}</span>` : ""}
      ${yes.model_market_divergence || no.model_market_divergence ? `<span class="pm-caution">${yes.model_market_divergence ? "YES" : "NO"} · Divergence caution</span>` : ""}
      ${yes.short_odds || no.short_odds ? '<span class="pm-caution">Short-odds trap · ≤0.75u</span>' : ""}
      </div>`;
  }).join("")}</div>`;
}

function forecastLabel(model) {
  const xi = model.xi_confirmed ? "XI✓" : "Pre-XI";
  const xg = model.has_xg_data === true ? "xG✓" : "No-xG Caution";
  return `${xi} · ${xg}${model.bookmaker_anchored ? " · Bookmaker-anchored" : " · Unanchored"}${model.fatigue_flagged ? " · Fatigue" : ""}`;
}

function signalStrip(signal, closed = false) {
  if (closed) return '<p class="pm-signal">PASS · Market unavailable</p>';
  if (!signal) return '<p class="pm-signal">PASS · No qualifying edge</p>';
  const track = signal.side === "NO" ? "Safe NO · Double Chance" : "Value YES · 1X2";
  const tier = signal.tier === "A" ? "Tier A · High Conviction" : "Tier B · Watchlist";
  return `<p class="pm-signal"><strong>${track} ${signal.label}</strong> · ${tier} ·
    Taker ${cents(signal.ask)} (${cents(signal.all_in)} all-in) · ${signed(signal.gap_pp, "pp")} · ${signal.units.toFixed(2)}u paper
    ${signal.short_odds ? '<span class="pm-caution">· Short-Odds Trap · ≤0.75u</span>' : ""}
    ${signal.cross_market_confirmed ? '<span class="pm-positive">· Cross-market confirmed</span>' : ""}
    ${signal.model_market_divergence ? '<span class="pm-caution">· Model-Market Divergence Caution</span>' : ""}
    ${Number.isFinite(signal.maker_limit) ? `<br>Maker Limit Target (0% fee) ${cents(signal.maker_limit)} · ${signed(signal.maker_gap_pp, "pp")}` : ""}</p>`;
}

function snapshotQuotes(row) {
  return Object.fromEntries(SOCCER_OUTCOMES.map((outcome) =>
    [outcome, row.quotes?.[outcome] || { ask: row.asks?.[outcome], bid: row.bids?.[outcome] }]));
}

function forecastDetails(row) {
  const projection = row.projected_score ? `Proj ${esc(row.projected_score)} · λ ${esc(row.home_lambda)}–${esc(row.away_lambda)}` : "";
  const warnings = row.filter_warnings?.length ? `<p class="pm-card-note pm-caution">${esc(row.filter_warnings.join(" · "))}</p>` : "";
  return `<p class="pm-card-note">${forecastLabel(row)}${projection ? ` · ${projection}` : ""}</p>${warnings}`;
}

function auditButton(row) {
  return row.match_id ? `<button type="button" class="btn btn-secondary" data-pm-audit="${esc(row.match_id)}">Deep Audit</button>` : "";
}

function analysisButton(slug, viewName) {
  return `<button type="button" class="btn btn-secondary" data-pm-analysis="${viewName}"
    data-pm-analysis-slug="${esc(slug)}" aria-haspopup="dialog">Analisa</button>`;
}

function matchCard({ row, quotes, evaluated, source, extras }) {
  const { slug, kickoff, home, away } = row.polymarket;
  const strongestExtra = evaluateExtraMarkets(row, extras)
    .filter((play) => play.qualifies && play.taker_gap_pp >= 5 - 1e-8)
    .sort((a, b) => b.taker_gap_pp - a.taker_gap_pp)[0];
  return `<article class="pm-card">
    ${cardHeader({ ...row, kickoff, home: home || row.home, away: away || row.away })}
    ${outcomeGrid(quotes, row, evaluated)}
    ${forecastDetails(row)}
    ${signalStrip(evaluated.best, source === "unavailable")}
    ${strongestExtra ? `<p class="pm-card-note"><span class="pm-extra-chip">${strongestExtra.label} · ${signed(strongestExtra.taker_gap_pp, "pp")}</span></p>` : ""}
    <div class="pm-card-actions">${eventLink(slug)}${analysisButton(slug, "matches")}${auditButton(row)}</div>
    </article>`;
}

function requestedRows(active = events.filter((event) => isFreshForecast(event) && Date.parse(event.polymarket.kickoff) > Date.now())) {
  const query = search.value.trim().toLowerCase();
  return active.filter((event) => (!date.value || date.value === day.format(new Date(event.polymarket.kickoff))) &&
    `${event.home} ${event.away} ${event.league} ${event.polymarket.home || ""} ${event.polymarket.away || ""}`.toLowerCase().includes(query));
}

function pricedRow(row) {
  const ids = SOCCER_OUTCOMES.map((outcome) => row.polymarket.market_ids?.[outcome]);
  const available = ids.every((id) => liveQuotes.has(id));
  const checked = ids.every((id) => checkedIds.has(id));
  const source = available ? "live" : checked ? "unavailable" : "snapshot";
  const quotes = available ? Object.fromEntries(SOCCER_OUTCOMES.map((outcome, i) => [outcome, liveQuotes.get(ids[i])])) :
    checked ? snapshotQuotes({}) : snapshotQuotes(row.polymarket);
  const extras = refreshExtraQuotes(row.polymarket.extra_markets, liveQuotes, checkedIds);
  return { row, quotes, source, extras, evaluated: evaluatePolymarket(row, quotes) };
}

function renderMatches() {
  const active = events.filter((event) => isFreshForecast(event) && Date.parse(event.polymarket.kickoff) > Date.now());
  const visible = requestedRows(active).map(pricedRow).filter(({ row, evaluated }) => (
    matchFilter === "all" || (matchFilter === "xi" && row.xi_confirmed) ||
    (matchFilter === "edge" && evaluated.best) || (matchFilter === "tier-a" && evaluated.best?.tier === "A")));
  if (sort.value === "edge") visible.sort((a, b) => (b.evaluated.best?.gap_pp ?? -Infinity) - (a.evaluated.best?.gap_pp ?? -Infinity));
  if (sort.value === "xi") visible.sort((a, b) => Number(b.row.xi_confirmed) - Number(a.row.xi_confirmed));
  const liveCount = visible.filter(({ source }) => source === "live").length;
  const quoteStatus = liveCount ? (liveCount === visible.length ? "Live quotes" : "Live + snapshot quotes") :
    `Snapshot quotes · ${fmtKickoff(feedGeneratedAt)}`;
  const status = byId("pm-match-status");
  if (marketError) status.textContent = marketError;
  else if (byId("pm-refresh-matches").disabled) status.textContent = "Loading automatic forecasts…";
  else if (!active.length) status.textContent = "No verified upcoming forecasts. The automatic scan refreshes twice an hour.";
  else if (!visible.length) status.textContent = "No matches meet these filters.";
  else status.textContent = `${visible.length} of ${active.length} ${active.length === 1 ? "match" : "matches"} · ${quoteStatus}`;
  matchList.innerHTML = visible.map(matchCard).join("");
  window.__ebPolymarketContext = active.map(pricedRow).map(({ row, evaluated, source, extras }) => ({
    home: row.home, away: row.away, probabilities: row.probabilities, lineup: forecastLabel(row),
    plays: evaluated.plays, signal: evaluated.best, source,
    extra_plays: evaluateExtraMarkets(row, extras).filter((play) => play.qualifies),
  })).sort((a, b) => (b.signal?.gap_pp || 0) - (a.signal?.gap_pp || 0));
  if (mode === "polymarket") window.__ebAiRefreshContext?.();
}

function updateLiveQuotes() {
  const request = ++quoteRequest;
  clearTimeout(liveTimer);
  liveTimer = setTimeout(async () => {
    const ids = requestedRows().flatMap(({ polymarket }) => [
      ...Object.values(polymarket.market_ids || {}),
      ...Object.values(polymarket.extra_markets || {}).map(({ id }) => id),
    ]);
    if (!ids.length) return;
    try {
      const results = await fetchLiveQuotes(ids);
      if (request !== quoteRequest) return;
      liveQuotes = results;
      checkedIds = new Set(ids);
    } catch {
      if (request !== quoteRequest) return;
      liveQuotes = new Map();
      checkedIds = new Set();
    }
    renderMatches();
  }, 250);
}

function memoryRecords() {
  const bySlug = new Map();
  for (const row of [...privateRecords, ...scheduled]) {
    const old = bySlug.get(row.slug);
    if (!old || Boolean(row.result) > Boolean(old.result) ||
        (Boolean(row.result) === Boolean(old.result) && row.saved_at >= old.saved_at)) bySlug.set(row.slug, row);
  }
  return [...bySlug.values()].sort((a, b) => b.kickoff.localeCompare(a.kickoff));
}

function renderMemory() {
  const records = memoryRecords();
  const stats = recordAnalytics(records);
  const ratio = (value, count) => count ? `${(100 * value / count).toFixed(1)}%` : "—";
  const brier = (value) => stats.brierCount ? (value / stats.brierCount).toFixed(3) : "—";
  const pairs = [
    ["Confirmed XI", (row) => row.forecast.xi_confirmed],
    ["Pre-XI", (row) => !row.forecast.xi_confirmed],
    ["Has xG", (row) => row.forecast.has_xg_data === true],
    ["No xG", (row) => row.forecast.has_xg_data === false],
    ["Safe NO", (row) => row.signal?.side === "NO"],
    ["Value YES", (row) => row.signal?.side === "YES"],
  ];
  const split = pairs.map(([name, predicate]) => {
    const group = recordAnalytics(records.filter(predicate));
    return `${name} ${group.signals} signals · ${ratio(group.signalWins, group.signals)} won · ${ratio(group.pnl, group.stake)} ROI`;
  });
  const kpis = [
    ["Tracked / Resolved", `${stats.tracked} / ${stats.resolved}`],
    ["Top-Pick Hit Rate", ratio(stats.hits, stats.scored), `${stats.hits} / ${stats.scored} outcomes`],
    ["Paper +EV P&L / ROI", `${signed(stats.pnl, "u")} / ${ratio(stats.pnl, stats.stake)}`, `${stats.signals} settled signals`],
    ["Average Polymarket CLV", stats.clvCount ? signed(stats.clvTotal / stats.clvCount, "¢") : "—", `${stats.clvCount} with closing quotes`],
    ["Model / Market Brier", `${brier(stats.modelBrier)} / ${brier(stats.marketBrier)}`, `${stats.brierCount} paired fixtures`],
  ];
  byId("pm-memory-kpis").innerHTML = kpis.map(([name, value, note]) =>
    `<div class="pm-kpi"><span>${name}</span><strong>${value}</strong>${note ? `<small>${note}</small>` : ""}</div>`).join("") +
    `<p class="pm-breakdown">${split.join(" | ")}</p>`;
  const displayed = records.filter((row) => historyFilter === "all" ||
    (historyFilter === "pending" && !row.result) || (historyFilter === "resolved" && row.result) ||
    (historyFilter === "edge" && row.signal));
  byId("pm-memory-status").textContent = memoryNotice ||
    (!records.length ? "No Polymarket forecasts recorded yet." : !displayed.length ?
      "No records meet this filter." : `${displayed.length} of ${records.length} · Quotes at time of recording`);
  memoryList.innerHTML = displayed.map((record) => {
    const result = record.result === "other" ? "Other settlement" :
      record.result ? `Resolved · ${labels[record.result]}` : "Pending";
    const origin = record.source === "scheduled" ? "Scheduled" : "Saved here";
    const quotes = snapshotQuotes(record);
    const evaluated = evaluatePolymarket(record.forecast, quotes);
    return `<article class="pm-card">${cardHeader(record)}
      <div class="pm-card-meta"><span>${origin} · ${dateLabel.format(new Date(record.saved_at))}</span><strong>${esc(result)}</strong></div>
      ${outcomeGrid(quotes, record.forecast, evaluated, record.result)}
      ${forecastDetails(record.forecast)}
      ${record.pre_xi_snapshot ? `<p class="pm-card-note">Pre-XI H/D/A ${SOCCER_OUTCOMES.map((key) => (record.pre_xi_snapshot.probabilities[key] * 100).toFixed(1) + "%").join(" · ")}</p>` : ""}
      ${record.signal ? signalStrip(record.signal) : ""}
      <div class="pm-card-actions">${eventLink(record.slug)}${analysisButton(record.slug, "memory")}${auditButton(record.forecast)}</div>
      </article>`;
  }).join("");
}

async function loadMatches(force = false) {
  const refresh = byId("pm-refresh-matches");
  if (refresh.disabled || (!force && Date.now() - marketsFetchedAt < MARKET_CACHE_MS)) {
    renderMatches();
    if (!refresh.disabled) updateLiveQuotes();
    return;
  }
  refresh.disabled = true;
  marketError = "";
  renderMatches();
  try {
    const payload = await loadData("polymarket_soccer.json", "forecasts");
    const firstLoad = !marketsFetchedAt;
    feedGeneratedAt = payload.generated_at;
    events = payload.forecasts.filter((row) => isFreshForecast(row) && !row.vetoed &&
      typeof row.polymarket?.slug === "string" && row.polymarket.asks &&
      Date.parse(row.polymarket.kickoff) > Date.now());
    marketsFetchedAt = Date.now();
    const selected = date.value;
    const dates = new Map(events.map((event) => [
      day.format(new Date(event.polymarket.kickoff)), dateLabel.format(new Date(event.polymarket.kickoff)),
    ]));
    date.replaceChildren(new Option("All upcoming", ""),
      ...Array.from(dates, ([value, label]) => new Option(label, value)));
    if (firstLoad && dates.size) date.value = dates.keys().next().value;
    else if (dates.has(selected)) date.value = selected;
  } catch {
    marketError = "Automatic forecasts are temporarily unavailable. Try Refresh.";
  }
  refresh.disabled = false;
  renderMatches();
  updateLiveQuotes();
}

async function loadData(file, field) {
  const response = await fetch(DATA_ROOT + file, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Forecast data returned HTTP ${response.status}.`);
  const payload = await response.json();
  if (payload.schema_version !== 1 || !Array.isArray(payload[field])) {
    throw new Error("Unexpected Polymarket data format.");
  }
  return payload;
}

async function loadMemory(checkResults = false) {
  const refresh = byId("pm-refresh-memory");
  if (refresh.disabled) return;
  refresh.disabled = true;
  memoryNotice = checkResults ? "Checking Polymarket results…" : "Loading scheduled forecasts…";
  privateRecords = readSavedRecords();
  renderMemory();
  try {
    const payload = await loadData("polymarket_memory.json", "predictions");
    scheduled = payload.predictions;
    memoryNotice = "";
  } catch {
    memoryNotice = "Scheduled Polymarket memory is temporarily unavailable.";
  }
  if (checkResults) {
    try {
      const previous = readSavedRecords();
      const updated = await refreshPredictionResults([...previous, ...scheduled]);
      const resolved = updated.slice(0, previous.length);
      const latest = readSavedRecords();
      const withResults = latest.map((row) => {
        const match = resolved.find((result) => result.slug === row.slug && result.saved_at === row.saved_at);
        return match?.result ? { ...row, result: match.result } : row;
      });
      if (JSON.stringify(latest) !== JSON.stringify(withResults)) saveRecords(withResults);
      else privateRecords = latest;
      scheduled = updated.slice(previous.length);
    } catch {
      memoryNotice = "Could not refresh Polymarket results. Try again later.";
    }
  }
  refresh.disabled = false;
  renderMemory();
}

function setView(next) {
  view = next;
  for (const button of viewButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.pmView === next));
    byId(button.getAttribute("aria-controls")).classList.toggle("hidden", button.dataset.pmView !== next);
  }
  if (next === "matches") loadMatches();
  else if (next === "memory") loadMemory();
  else if (next === "paper") loadPaperTrading();
  else if (next === "rn1") loadRn1Paper();
  else if (next === "live") loadSavedLiveTrading();
  const url = new URL(location.href);
  if (mode === "polymarket") {
    if (next === "matches") url.searchParams.delete("pm");
    else url.searchParams.set("pm", next);
    history.replaceState(history.state, "", url);
  }
}

function setMode(next, updateUrl = false) {
  mode = next;
  const isPolymarket = next === "polymarket";
  document.body.dataset.marketMode = next;
  byId("standard-navigation").classList.toggle("hidden", isPolymarket);
  byId("polymarket-navigation").classList.toggle("hidden", !isPolymarket);
  byId("polymarket-workspace").classList.toggle("hidden", !isPolymarket);
  byId("market-mode-subtitle").textContent = isPolymarket ? "Quant Football · Polymarket" : "Quant Football · 1xBet Engine";
  for (const button of modeButtons) button.setAttribute("aria-pressed", String(button.dataset.marketMode === next));
  if (updateUrl) {
    const url = new URL(location.href);
    if (isPolymarket) url.searchParams.set("mode", "polymarket");
    else {
      url.searchParams.delete("mode");
      url.searchParams.delete("pm");
    }
    history.replaceState(history.state, "", url);
    window.scrollTo(0, 0);
  }
  if (isPolymarket) setView(view);
  window.__ebAiRefreshContext?.();
}

for (const button of modeButtons) button.addEventListener("click", () => setMode(button.dataset.marketMode, true));
for (const button of viewButtons) button.addEventListener("click", () => setView(button.dataset.pmView));
search.addEventListener("input", renderMatches);
date.addEventListener("change", renderMatches);
search.addEventListener("input", updateLiveQuotes);
date.addEventListener("change", updateLiveQuotes);
sort.addEventListener("change", renderMatches);
for (const button of document.querySelectorAll("[data-pm-filter], [data-pm-history]")) {
  button.addEventListener("click", () => {
    for (const sibling of button.parentElement.querySelectorAll("button")) {
      sibling.setAttribute("aria-pressed", String(sibling === button));
    }
    if (button.dataset.pmFilter) {
      matchFilter = button.dataset.pmFilter;
      renderMatches();
    } else {
      historyFilter = button.dataset.pmHistory;
      renderMemory();
    }
  });
}
byId("polymarket-workspace").addEventListener("click", (event) => {
  const analyses = event.target.closest("[data-pm-analysis]");
  if (analyses) {
    const slug = analyses.dataset.pmAnalysisSlug;
    if (analyses.dataset.pmAnalysis === "memory") {
      const record = memoryRecords().find((item) => item.slug === slug);
      if (record) openMatchAnalysis(record.forecast, snapshotQuotes(record), "snapshot", record);
    } else {
      const row = events.find((item) => item.polymarket.slug === slug);
      if (row) {
        const { quotes, source, extras } = pricedRow(row);
        openMatchAnalysis(row, quotes, source, null, extras);
      }
    }
    return;
  }
  const target = event.target.closest("[data-pm-audit]");
  if (!target) return;
  const id = target.dataset.pmAudit;
  const row = events.find((item) => item.match_id === id) ||
    [...scheduled, ...privateRecords].find((item) => item.forecast.match_id === id)?.forecast;
  if (!row) return;
  setMode("standard", true);
  switchView("matches");
  selectMatch(id, { recordMemory: false, matchStub: matchStub(row) });
});
byId("pm-refresh-matches").addEventListener("click", () => loadMatches(true));
byId("pm-refresh-memory").addEventListener("click", () => loadMemory(true));
window.addEventListener("storage", (event) => {
  if (event.key !== MEMORY_KEY && event.key !== null) return;
  privateRecords = readSavedRecords();
  if (mode !== "polymarket") return;
  if (view === "matches") renderMatches();
  else if (view === "memory") renderMemory();
});
setInterval(() => {
  if (mode === "polymarket" && view === "matches" && !document.hidden) loadMatches();
  if (mode === "polymarket" && view === "paper" && !document.hidden) loadPaperTrading();
  if (mode === "polymarket" && view === "rn1" && !document.hidden) loadRn1Paper();
}, MARKET_CACHE_MS);
setMode(new URLSearchParams(location.search).get("mode") === "polymarket" ? "polymarket" : "standard");
