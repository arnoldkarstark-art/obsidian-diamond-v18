import { fetchLiveQuotes, refreshExtraQuotes } from "./polymarket-data.mjs";
import { evaluateExtraMarkets, evaluatePolymarket } from "./polymarket-signals.mjs";
import { matchAnalysisDetails, soccerForecast, SOCCER_OUTCOMES } from "./soccer-forecast.mjs";

const dialog = document.getElementById("pm-analysis-dialog");
const body = document.getElementById("pm-analysis-body");
const status = document.getElementById("pm-analysis-status");
const DETAIL_TTL = 5 * 60_000;
const detailsById = new Map();
const format = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Yerevan", day: "numeric", month: "short" });
const namedSides = { home: "Home", draw: "Draw", away: "Away" };
let requestNumber = 0;

const display = (value) => value == null || value === "" ? "—" : esc(value);
const number = (value, digits = 1, suffix = "") => Number.isFinite(value) ? value.toFixed(digits) + suffix : "—";
const percent = (value) => Number.isFinite(value) ? number(value * 100, 1, "%") : "—";
const cents = (value) => Number.isFinite(value) ? number(value * 100, 1, "¢") : "—";
const gap = (value) => Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${number(value, 1, " pp")}` : "—";
const label = (play) => `${play.side} ${play.side === "NO" ? `Double Chance ${play.label}` : namedSides[play.outcome]}`;

export function matchStub(row) {
  return {
    match_id: row.match_id, home_id: row.home_team_id, away_id: row.away_team_id,
    home_name: row.home, away_name: row.away, league_name: row.league, league_id: row.league_id,
    country_code: row.country_code, kickoff_utc: row.kickoff_utc,
  };
}

function liveAnalysis(row) {
  const old = detailsById.get(String(row.match_id));
  if (old?.expires > Date.now()) return old.promise;
  const id = String(row.match_id);
  const promise = ObsidianEngine.analyzeMatchById(id, {
    recordMemory: false, matchStub: findMatchInSlate(id) || matchStub(row),
  }).then((analysis) => {
    if (!analysis || String(analysis.match_id) !== id) throw new Error("Match details unavailable");
    // With unavailable sources, Standard can still return a stub-based estimate.
    const hasTelemetry = analysis.finished || analysis.xi_confirmed ||
      [analysis.home, analysis.away].some((team) => Number.isFinite(team?.metrics?.xg_pm)) ||
      analysis.sources_used?.some((source) => /^(FotMob|ESPN \(|API-FB)/.test(source));
    if (!hasTelemetry && row.analysis_details) throw new Error("Stored match detail is more complete");
    return analysis;
  }).catch((error) => {
    if (detailsById.get(id)?.promise === promise) detailsById.delete(id);
    throw error;
  });
  detailsById.set(id, { expires: Date.now() + DETAIL_TTL, promise });
  if (detailsById.size > 40) detailsById.delete(detailsById.keys().next().value);
  return promise;
}

async function liveQuotesFor(row) {
  const ids = SOCCER_OUTCOMES.map((outcome) => row.polymarket?.market_ids?.[outcome]);
  if (!ids.every(Boolean)) throw new Error("Market identifiers unavailable");
  const extras = row.polymarket.extra_markets;
  const allIds = [...ids, ...Object.values(extras || {}).map(({ id }) => id)];
  const quotes = await fetchLiveQuotes(allIds);
  return {
    source: ids.every((id) => quotes.has(id)) ? "live" : "unavailable",
    quotes: Object.fromEntries(SOCCER_OUTCOMES.map((outcome, index) => [outcome, quotes.get(ids[index])])),
    extras: refreshExtraQuotes(extras, quotes, new Set(allIds)),
  };
}

function section(title, contents) {
  return `<section class="pm-analysis-section"><h3>${title}</h3>${contents}</section>`;
}

function dataTable(headers, rows) {
  return `<div class="table-wrap"><table><thead><tr>
    ${headers.map((value) => `<th scope="col">${display(value)}</th>`).join("")}</tr></thead><tbody>
    ${rows.map((row) => `<tr>${row.map((value) => `<td>${display(value)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function trackSummary(side, plays) {
  const ranked = plays.filter((play) => play.side === side && play.tier)
    .sort((a, b) => a.tier.localeCompare(b.tier) || b.gap_pp - a.gap_pp);
  const best = ranked[0];
  return best ? `${label(best)} · Tier ${best.tier} · ${gap(best.gap_pp)}` : `${side} · no qualifying play`;
}

const priceHeaders = ["Taker Ask / All-in", "Taker Edge", "Maker Limit Target (0% fee) / Edge"];
const pricingCells = (play) => [
  `${cents(play.ask)} / ${cents(play.taker_all_in)}`, gap(play.taker_gap_pp),
  play.maker_limit === null ? "—" : `${cents(play.maker_limit)} / ${gap(play.maker_gap_pp)}`,
];

function renderThesis(row, quotes, source, record) {
  const evaluation = evaluatePolymarket(row, quotes);
  const frozen = record && Object.hasOwn(record, "signal");
  const best = source === "unavailable" ? null : frozen ? record.signal : evaluation.best;
  const bestPlay = best && evaluation.plays.find(({ side, outcome }) => side === best.side && outcome === best.outcome);
  const explanation = source === "unavailable" ? "A regulation-time result contract is closed or unavailable." :
    frozen && !best ? "No qualifying signal was recorded for this scan." :
    best ? (best.reasons || bestPlay?.reasons || []).join(" · ") :
    [...new Set(evaluation.plays.flatMap((play) => play.reasons))].slice(0, 4).join(" · ");
  const headline = best ? `Tier ${best.tier} · ${label(best)} · ${gap(best.gap_pp)} · ${number(best.units, 2, "u")} ¼-Kelly (paper)` : "PASS";
  const rows = evaluation.plays.map((play) => [
    label(play), percent(play.model_prob), percent(play.effective_prob), percent(play.market_midpoint), percent(play.bookmaker_prob),
    ...pricingCells(play),
    [play.tier ? `Tier ${play.tier}` : play.reasons[0],
      play.model_market_divergence && play.tier && "Model-Market Divergence Caution",
      play.cross_market_confirmed && "Cross-market confirmed"].filter(Boolean).join(" · "),
  ]);
  return section("Polymarket Quant Thesis", `<p><strong>${esc(headline)}</strong></p>
    <p>${display(explanation)}${best?.cross_market_confirmed ? ' · <strong class="pm-positive">Cross-market confirmed</strong>' : ""}</p>
    <p>${esc(trackSummary("YES", evaluation.plays))} · ${esc(trackSummary("NO", evaluation.plays))}</p>
    ${dataTable(["Play", "Model", "Adjusted", "Market midpoint", "Sportsbook devig", ...priceHeaders, "Decision"], rows)}
    <p>Maker targets require a resting order and a fill at the displayed price.</p>`);
}

function renderExtras(row, extras) {
  const plays = evaluateExtraMarkets(row, extras);
  const qualified = plays.filter((play) => play.qualifies).sort((a, b) => b.taker_gap_pp - a.taker_gap_pp);
  return section("Totals & BTTS", qualified.length
    ? dataTable(["Play", "Model", "Adjusted", "Market midpoint", ...priceHeaders], qualified.map((play) => [
      play.label, percent(play.model_prob), percent(play.effective_prob), percent(play.market_midpoint), ...pricingCells(play),
    ]))
    : `<p>${plays.length ? "No Totals or BTTS play meets the 4 pp after-fee threshold." : "No verified Totals or BTTS prices and forecast available."}</p>`);
}

function renderGoals(row, details) {
  const data = details.goals || {};
  const home = data.home_lambda ?? row.home_lambda;
  const away = data.away_lambda ?? row.away_lambda;
  const total = data.total_lambda ?? (Number.isFinite(home) && Number.isFinite(away) ? home + away : null);
  const scores = (data.top_scores || []).slice(0, 4).map(({ score, prob }) => `${display(score)} · ${number(prob, 1, "%")}`);
  return section("Dixon–Coles Score & Goal Model", `
    <p>Projected score <strong>${display(data.projected_score || row.projected_score)}</strong> · Home λ ${number(home, 2)} · Away λ ${number(away, 2)} · Total λ ${number(total, 2)}</p>
    <p>Top scores ${scores.join(" | ") || "—"}</p>
    <p>Over 2.5 ${Number.isFinite(data.over_2_5) ? number(data.over_2_5, 1, "%") : percent(row.totals?.over_2_5)}
    · Over 3.5 ${Number.isFinite(data.over_3_5) ? number(data.over_3_5, 1, "%") : percent(row.totals?.over_3_5)}
    · BTTS ${Number.isFinite(data.btts) ? number(data.btts, 1, "%") : percent(row.totals?.btts_yes)}
    · Corners λ ${number(data.corners_lambda, 2)}</p>`);
}

function renderTelemetry(row, details) {
  const home = details.home || {};
  const away = details.away || {};
  const weather = details.weather;
  const absences = (details.absences || []).filter(({ tier }) => /\b[SA]\b/i.test(tier));
  return section("Team Telemetry Comparison", `${dataTable(["Metric", row.home, row.away], [
    ["xG/90", number(home.xg, 2), number(away.xg, 2)], ["xGA/90", number(home.xga, 2), number(away.xga, 2)],
    ["Formation", home.formation, away.formation], ["Rest days", number(home.rest_days), number(away.rest_days)],
  ])}
    <p><strong>Tier S/A absences</strong> · ${absences.length ? absences.map(({ player, team, tier, status: availability }) =>
      esc(`${player} (${team}, ${tier}, ${availability})`)).join(" · ") : details.absences ? "No flagged players in this analysis." : "—"}</p>
    <p><strong>Kickoff weather · Open-Meteo</strong> · ${weather ?
      `${display(weather.city)} · ${display(weather.condition)} · ${number(weather.temp_c, 1, "°C")} · Wind ${number(weather.wind_kmh, 1, " km/h")} · Rain ${number(weather.rain_prob, 0, "%")}` : "—"}</p>`);
}

function renderAudit(row, details) {
  const personas = ["Neville", "Henry", "Keane"];
  const filters = details.filters || row.standard_filters || [];
  return section("3-Persona Summary & 13 Titanium Filters", `
    ${personas.map((name) => `<p><strong>${name}</strong> · ${display(details.personas?.[name.toLowerCase()])}</p>`).join("")}
    <ul class="pm-analysis-filters">${filters.map(({ name, status: result, detail }) =>
      `<li><span class="pm-analysis-badge" data-status="${esc(result)}">${display(result)}</span>
      <strong>${display(name)}</strong>${detail ? ` · ${esc(detail)}` : ""}</li>`).join("")}</ul>
    <p><strong>Failure Condition</strong> · ${display(details.failure_condition)}</p>
    <p><strong>Live Hedge Trigger</strong> · ${display(details.live_hedge_trigger)}</p>`);
}

function render(row, quotes, source, details, record, extras) {
  body.innerHTML = [
    renderThesis(row, quotes, source, record),
    renderExtras(row, extras),
    renderGoals(row, details),
    renderTelemetry(row, details),
    renderAudit(row, details),
  ].join("");
}

function latestDetails(stored, live) {
  const withData = (before, after) => ({
    ...before, ...Object.fromEntries(Object.entries(after || {})
      .filter(([, value]) => value != null && value !== "" && value !== "DATA GAP")),
  });
  return {
    ...withData(stored, live),
    goals: withData(stored.goals, live.goals),
    home: withData(stored.home, live.home),
    away: withData(stored.away, live.away),
  };
}

export async function openMatchAnalysis(row, quotes, source, record = null, extras = record?.extra_markets ?? row.polymarket?.extra_markets) {
  const active = ++requestNumber;
  const fixture = document.getElementById("pm-analysis-fixture");
  fixture.textContent = `${row.home} vs ${row.away} · ${row.league} · ${format.format(new Date(row.kickoff_utc))} · ${fmtKickoff(row.kickoff_utc)}`;
  let details = row.analysis_details || {};
  let model = row;
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  render(model, quotes, source, details, record, extras);
  const quoteLabel = () => record ? "Recorded forecast and quotes" :
    source === "live" ? "Live Polymarket quotes" : source === "unavailable" ? "Market unavailable" : "Snapshot quotes";
  if (!navigator.onLine) {
    status.textContent = `Offline · stored analysis · ${quoteLabel()}`;
    return;
  }
  status.textContent = `Loading Standard analysis · ${quoteLabel()}`;
  let telemetry = "Loading Standard analysis";
  const update = () => {
    if (requestNumber !== active || !dialog.open) return;
    status.textContent = `${telemetry} · ${quoteLabel()}`;
    render(model, quotes, source, details, record, extras);
  };
  const work = [liveAnalysis(row).then((analysis) => {
    details = latestDetails(details, matchAnalysisDetails(analysis));
    const forecast = record ? null : soccerForecast(analysis);
    if (forecast && (forecast.has_xg_data || !row.has_xg_data || forecast.xi_confirmed && !row.xi_confirmed)) model = forecast;
    telemetry = record ? "Current Standard telemetry" : "Live Standard analysis";
  }).catch(() => { telemetry = "Stored Standard analysis"; }).then(update)];
  if (!record && source !== "live") {
    work.push(liveQuotesFor(row).then((live) => {
      quotes = live.quotes;
      source = live.source;
      extras = live.extras;
    }).catch(() => {}).then(update));
  }
  await Promise.all(work);
}

dialog.addEventListener("click", (event) => {
  if (event.target === dialog) dialog.close();
});
dialog.addEventListener("close", () => { if (!dialog.open) requestNumber++; });
