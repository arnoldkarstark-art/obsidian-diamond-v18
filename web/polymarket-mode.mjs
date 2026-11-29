import { refreshPredictionResults } from "./polymarket-data.mjs";
import { isFreshForecast, SOCCER_OUTCOMES } from "./soccer-forecast.mjs";
import { loadPaperTrading } from "./polymarket-trading.mjs";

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

function matchCard(row) {
  const { slug, kickoff, asks, home, away } = row.polymarket;
  return `<article class="pm-card">
    ${cardHeader({ ...row, kickoff, home: home || row.home, away: away || row.away })}
    ${outcomeGrid(asks, row)}
    <p class="pm-card-note">${forecastLabel(row)} · ${fmtKickoff(row.generated_at)}</p>
    <div class="pm-card-actions">${eventLink(slug)}</div>
    </article>`;
}

function renderMatches() {
  const active = events.filter((event) => Date.parse(event.polymarket.kickoff) > Date.now());
  const query = search.value.trim().toLowerCase();
  const visible = active.filter((event) => (!date.value || date.value === day.format(new Date(event.polymarket.kickoff))) &&
    `${event.home} ${event.away} ${event.league} ${event.polymarket.home || ""} ${event.polymarket.away || ""}`.toLowerCase().includes(query));
  const status = byId("pm-match-status");
  if (marketError) status.textContent = marketError;
  else if (byId("pm-refresh-matches").disabled) status.textContent = "Loading automatic forecasts…";
  else if (!active.length) status.textContent = "No verified upcoming forecasts. The automatic scan refreshes twice an hour.";
  else if (!visible.length) status.textContent = "No matches meet these filters.";
  else status.textContent = `${visible.length} of ${active.length} ${active.length === 1 ? "match" : "matches"} · YES asks at the last scan • ${fmtKickoff(feedGeneratedAt)}`;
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
}

for (const button of modeButtons) button.addEventListener("click", () => setMode(button.dataset.marketMode, true));
for (const button of viewButtons) button.addEventListener("click", () => setView(button.dataset.pmView));
search.addEventListener("input", renderMatches);
date.addEventListener("change", renderMatches);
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
}, MARKET_CACHE_MS);
setMode(new URLSearchParams(location.search).get("mode") === "polymarket" ? "polymarket" : "standard");
