import {
  fetchSoccerEvents, fixtureMatches, mergePredictionRecords, predictionRecord, refreshPredictionResults,
} from "./polymarket-data.mjs";
import { isFreshForecast, soccerForecast, SOCCER_OUTCOMES } from "./soccer-forecast.mjs";

const MEMORY_KEY = "enginebola_polymarket_memory_v1";
const MARKET_CACHE_MS = 5 * 60_000;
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
const models = new Map();
const requests = new Set();
const modelNotes = new Map();
let mode = "standard";
let view = "matches";
let events = [];
let forecasts = [];
let scheduled = [];
let marketsFetchedAt = 0;
let marketError = "";
let memoryNotice = "";
let privateRecords = readSavedRecords();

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
  return `<div><div class="pm-card-meta">
    <span>${esc(event.league)}</span>
    <time datetime="${esc(event.kickoff)}">${dateLabel.format(new Date(event.kickoff))} · ${fmtKickoff(event.kickoff)}</time>
    </div><h2>${esc(event.home)} vs. ${esc(event.away)}</h2></div>`;
}

function outcomeGrid(asks, model, result) {
  return `<div class="pm-outcomes">${SOCCER_OUTCOMES.map((outcome) => {
    const ask = asks[outcome];
    const probability = model?.probabilities?.[outcome];
    return `<div class="pm-outcome" data-winner="${result === outcome}">
      <strong>${labels[outcome]}</strong>
      <span class="pm-price">${Number.isFinite(ask) ? `YES ${(100 * ask).toFixed(1)}¢` : "YES —"}</span>
      <span class="pm-model">${Number.isFinite(probability) ? `Model ${(100 * probability).toFixed(1)}%` : "Model —"}</span>
      </div>`;
  }).join("")}</div>`;
}

function forecastLabel(model) {
  return `${model.xi_confirmed ? "Confirmed XI" : "Pre-lineup forecast"}${model.bookmaker_anchored ? " · Bookmaker-anchored" : ""}`;
}

function currentModel(event) {
  const requested = models.get(event.slug);
  if (isFreshForecast(requested) && fixtureMatches(event, requested)) return requested;
  const candidates = forecasts.filter((row) => isFreshForecast(row) && fixtureMatches(event, row));
  return candidates.length === 1 ? candidates[0] : null;
}

function matchCard(event) {
  const model = currentModel(event);
  const forecast = model && !model.vetoed ? model : null;
  const ask = Object.fromEntries(SOCCER_OUTCOMES.map((outcome) => [outcome, event.contracts[outcome].ask]));
  const waiting = requests.has(event.slug);
  const saved = forecast && privateRecords.some((row) => row.slug === event.slug &&
    row.forecast.generated_at === forecast.generated_at && row.kickoff === event.kickoff);
  const message = modelNotes.get(event.slug) || (model?.vetoed ? "EngineBola withheld this prediction." :
    forecast ? forecastLabel(forecast) : "Run EngineBola for this fixture.");

  const action = forecast
    ? `<button type="button" class="btn btn-secondary" data-save="${event.slug}" ${saved ? "disabled" : ""}>${saved ? "Saved to Memory" : "Save to Memory"}</button>`
    : `<button type="button" class="btn btn-secondary" data-analyze="${event.slug}" ${waiting ? "disabled" : ""}>${waiting ? "Analyzing…" : "Analyze match"}</button>`;
  return `<article class="pm-card">
    ${cardHeader(event)}
    ${outcomeGrid(ask, forecast)}
    <p class="pm-card-note">${esc(message)}</p>
    <div class="pm-card-actions">${eventLink(event.slug)}${action}</div>
    </article>`;
}

function renderMatches() {
  const active = events.filter((event) => Date.parse(event.kickoff) > Date.now());
  const query = search.value.trim().toLowerCase();
  const visible = active.filter((event) => (!date.value || date.value === day.format(new Date(event.kickoff))) &&
    `${event.home} ${event.away} ${event.league}`.toLowerCase().includes(query));
  const status = byId("pm-match-status");
  if (marketError) status.textContent = marketError;
  else if (byId("pm-refresh-matches").disabled) status.textContent = "Checking open soccer markets…";
  else if (!active.length) status.textContent = "No upcoming soccer matches with open 1X2 markets.";
  else if (!visible.length) status.textContent = "No matches meet these filters.";
  else status.textContent = `${visible.length} of ${active.length} ${active.length === 1 ? "match" : "matches"} · Indicative YES asks before fees`;
  matchList.innerHTML = visible.map(matchCard).join("");
}

function renderMemory() {
  const records = [...privateRecords, ...scheduled].sort((a, b) => b.kickoff.localeCompare(a.kickoff));
  byId("pm-memory-status").textContent = memoryNotice ||
    (records.length ? `${records.length} ${records.length === 1 ? "forecast" : "forecasts"} · YES asks at time of recording` : "No Polymarket forecasts recorded yet.");
  memoryList.innerHTML = records.map((record) => {
    const result = record.result === "other" ? "Other settlement" :
      record.result ? `Resolved · ${labels[record.result]}` : "Pending";
    const origin = record.source === "scheduled" ? "Scheduled" : "Saved here";
    return `<article class="pm-card">${cardHeader(record)}
      <div class="pm-card-meta"><span>${origin} · ${dateLabel.format(new Date(record.saved_at))}</span><strong>${esc(result)}</strong></div>
      ${outcomeGrid(record.asks, record.forecast, record.result)}
      <p class="pm-card-note">${forecastLabel(record.forecast)}</p>
      <div class="pm-card-actions">${eventLink(record.slug)}</div>
      </article>`;
  }).join("");
}

async function loadMatches(force = false) {
  const refresh = byId("pm-refresh-matches");
  if (refresh.disabled || (!force && Date.now() - marketsFetchedAt < MARKET_CACHE_MS)) {
    renderMatches();
    return;
  }
  refresh.disabled = true;
  marketError = "";
  renderMatches();
  const result = await Promise.allSettled([
    fetchSoccerEvents(),
    fetch("./data/dawn_soccer.json", { cache: "no-store", signal: AbortSignal.timeout(6_000) })
      .then((response) => response.ok ? response.json() : null),
  ]);
  const [marketResponse, forecastResponse] = result;
  if (marketResponse.status === "fulfilled") {
    const firstLoad = !marketsFetchedAt;
    marketsFetchedAt = Date.now();
    events = marketResponse.value;
    const selected = date.value;
    const dates = new Map(events.map((event) => [
      day.format(new Date(event.kickoff)), dateLabel.format(new Date(event.kickoff)),
    ]));
    date.replaceChildren(new Option("Next 7 days", ""),
      ...Array.from(dates, ([value, label]) => new Option(label, value)));
    if (firstLoad && dates.size) date.value = dates.keys().next().value;
    else if (dates.has(selected)) date.value = selected;
  } else {
    events = [];
    marketsFetchedAt = 0;
    marketError = "Could not verify open Polymarket soccer markets. Try Refresh.";
  }
  const feed = forecastResponse.status === "fulfilled" ? forecastResponse.value : null;
  forecasts = feed?.schema_version === 1 && Array.isArray(feed.forecasts) ? feed.forecasts : [];
  refresh.disabled = false;
  renderMatches();
}

async function analyze(event) {
  if (requests.has(event.slug)) return;
  requests.add(event.slug);
  modelNotes.delete(event.slug);
  renderMatches();
  try {
    const timestamp = Date.parse(event.kickoff);
    const days = [timestamp, timestamp - 86_400_000, timestamp + 86_400_000]
      .map((value) => new Date(value).toISOString().slice(0, 10));
    const slates = await Promise.all(days.map((value) => ObsidianEngine.fetchMatchesByDate(value).catch(() => null)));
    const matching = new Map();
    for (const slate of slates) {
      for (const match of (slate?.leagues || []).flatMap((league) => league.matches || [])) {
        const fixture = {
          home: match.home_name, away: match.away_name, league: match.league_name,
          country_code: match.country_code, kickoff_utc: match.kickoff_utc,
        };
        if (match.state === "UPCOMING" && fixtureMatches(event, fixture)) matching.set(match.match_id, match);
      }
    }
    if (!slates.some(Boolean)) throw new Error("EngineBola fixture sources are temporarily unavailable.");
    if (matching.size !== 1) throw new Error("EngineBola could not verify an exact match in its fixture data.");
    const match = matching.values().next().value;
    const analysis = await ObsidianEngine.analyzeMatchById(match.match_id, { matchStub: match, recordMemory: false });
    const model = soccerForecast(analysis);
    if (!model || !fixtureMatches(event, model)) throw new Error("EngineBola did not return a verified pre-match forecast.");
    models.set(event.slug, model);
  } catch (error) {
    modelNotes.set(event.slug, error.message || "EngineBola could not analyze this fixture.");
  } finally {
    requests.delete(event.slug);
    renderMatches();
    if (mode === "polymarket" && view === "matches") {
      matchList.querySelector(`[data-save="${event.slug}"], [data-analyze="${event.slug}"]`)?.focus({ preventScroll: true });
    }
  }
}

async function loadMemory(checkResults = false) {
  const refresh = byId("pm-refresh-memory");
  if (refresh.disabled) return;
  refresh.disabled = true;
  memoryNotice = checkResults ? "Checking Polymarket results…" : "Loading scheduled forecasts…";
  privateRecords = readSavedRecords();
  renderMemory();
  try {
    const response = await fetch("./data/polymarket_memory.json", { cache: "no-store", signal: AbortSignal.timeout(6_000) });
    if (!response.ok) throw new Error();
    const payload = await response.json();
    if (payload.schema_version !== 1 || !Array.isArray(payload.predictions)) throw new Error();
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
  else loadMemory();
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
    else url.searchParams.delete("mode");
    history.replaceState(history.state, "", url);
    window.scrollTo(0, 0);
  }
  if (isPolymarket) setView(view);
}

for (const button of modeButtons) button.addEventListener("click", () => setMode(button.dataset.marketMode, true));
for (const button of viewButtons) button.addEventListener("click", () => setView(button.dataset.pmView));
search.addEventListener("input", renderMatches);
date.addEventListener("change", renderMatches);
byId("pm-refresh-matches").addEventListener("click", () => loadMatches(true));
byId("pm-refresh-memory").addEventListener("click", () => loadMemory(true));
matchList.addEventListener("click", (click) => {
  const button = click.target.closest("[data-analyze], [data-save]");
  if (!button) return;
  const event = events.find((row) => row.slug === (button.dataset.analyze || button.dataset.save));
  if (!event) return;
  if (button.hasAttribute("data-analyze")) {
    analyze(event);
    return;
  }
  const record = predictionRecord(event, currentModel(event), "browser");
  if (!record) {
    modelNotes.set(event.slug, "This fixture or forecast has expired. Refresh the market list.");
    renderMatches();
    return;
  }
  try {
    saveRecords(mergePredictionRecords(readSavedRecords(), [record]));
    showToast("Saved in Polymarket Memory");
    renderMatches();
  } catch {
    modelNotes.set(event.slug, "This browser could not save the forecast.");
    renderMatches();
  }
});
window.addEventListener("storage", (event) => {
  if (event.key !== MEMORY_KEY && event.key !== null) return;
  privateRecords = readSavedRecords();
  if (mode !== "polymarket") return;
  if (view === "matches") renderMatches();
  else renderMemory();
});
setInterval(() => {
  if (mode === "polymarket" && view === "matches" && !document.hidden) loadMatches();
}, MARKET_CACHE_MS);
setMode(new URLSearchParams(location.search).get("mode") === "polymarket" ? "polymarket" : "standard");
