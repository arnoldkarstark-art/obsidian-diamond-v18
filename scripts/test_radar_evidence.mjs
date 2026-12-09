import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createFileBackedStorage, loadEngine } from "./engine_runtime.mjs";
import { explainRadarEvidence, operationsReply } from "../web/enginebola-ops.mjs";

const storage = createFileBackedStorage("data/memory.json");
const engine = loadEngine(process.cwd(), storage, () => {
  throw new Error("Unexpected network call");
});
const now = Date.now();
const day = 86_400_000;
const at = time => new Date(time).toISOString();
const cutoff = now - 3 * day;
const history = Array.from({ length: 12 }, (_, i) => ({
  match_id: `training-${i}`, league_id: "47", league_name: "Premier League",
  home_team: "Home", away_team: "Away", kickoff_utc: at(now - (10 + i) * day),
  pre_xi: { captured_at: at(now - (11 + i) * day), lines: [] },
  result: { hg: 1, ag: 0, settled_at: at(now - (9 + i) * day) },
}));
history.push({
  ...history[0], match_id: "future-result",
  result: { hg: 5, ag: 4, settled_at: at(cutoff + day) },
});
history.push({
  ...history[0], match_id: "reserve-result", home_team: "Home II",
  result: { hg: 5, ag: 4, settled_at: at(cutoff - day) },
});
history.push({ ...history[0], match_id: "other-league", league_id: "55" });
const kickoff = at(now + day);
const rows = ["over_2_5", "over_3_5", "over_4_5"].map(key => ({
  key, model: .5, market: .4, odds: 2, odds_source: "Fixture book",
}));
const a = {
  match_id: "espn:42", league_id: "47", league_name: "Premier League",
  home: { name: "Home", metrics: {} }, away: { name: "Away", metrics: {} },
  match_date: kickoff.slice(0, 10), kickoff_utc: kickoff, xi_confirmed: false,
  xi_status: "PRE-XI", risk_audit: { has_xg_data: false, data_confidence: 55 },
  verdict: { tier_code: "TIER_4", primary_bet: "Over 2.5", bookmaker_odds: 2 },
  goal_model: { total_lambda: 3, projected_score: "2–1" },
  all_markets: rows.map(({ key }) => ({ key, model_prob: 50, baseline_prob: 49, bookmaker_odds: 2 })),
  value_banker: { captured_at: at(cutoff), rows },
};

engine.importBackup(JSON.stringify({ predictions: [], radar_observations: history }));
assert.equal(engine.recordRadarObservations([a]), 1);
let ledger = engine.radarObservations();
const entry = ledger.find(record => record.match_id === "espn:42");
assert.equal(entry.pre_xi.shadow_sample, 12);
assert.equal(entry.pre_xi.lines[0].forecast, .5);
assert.equal(entry.pre_xi.lines[0].shadow, .75 * .5 + .25 / 14);
assert.equal(entry.pre_xi.evidence.status, "pass");
assert.equal(entry.pre_xi.evidence.factors.find(f => f.label === "xG / xGA").available, false);
assert.match(explainRadarEvidence({
  match: { home_name: "Home", away_name: "Away", kickoff_utc: kickoff },
  status: "pass", evidence: entry.pre_xi.evidence,
}), /PASS.*Veto risiko.*xG \/ xGA kurang.*Model 50.0%.*Pasar 40.0%/s);
assert.equal(engine.listPredictions().length, 0);

// Earlier forecast survives rescans. Confirmed XI needs its own history.
assert.equal(engine.recordRadarObservations([{
  ...a, value_banker: { ...a.value_banker, captured_at: at(cutoff + 1000) },
  all_markets: a.all_markets.map(line => ({ ...line, model_prob: 99 })),
}, { ...a, xi_confirmed: true }]), 1);
ledger = engine.radarObservations();
const updated = ledger.find(record => record.match_id === "espn:42");
assert.equal(updated.pre_xi.lines[0].forecast, .5);
assert.equal(updated.confirmed.shadow_sample, 0);
assert.equal(updated.confirmed.lines[0].shadow, null);

// A snapshot made after kickoff cannot enter the audit.
assert.equal(engine.recordRadarObservations([{
  ...a, match_id: "late", kickoff_utc: at(cutoff - 1000),
}]), 0);
updated.kickoff_utc = at(now - 2 * day);
updated.result = { hg: 1, ag: 0, settled_at: at(now - day) };
storage.setItem("obsidian_v18_radar_observations", JSON.stringify(ledger));
const line = engine.radarEvaluation().lines.find(row => row.stage === "pre_xi" && row.key === "over_4_5");
assert.equal(line.shadow_count, 1);
assert.equal(line.forecast_brier_shadow, .25);
assert.ok(line.shadow_brier < line.forecast_brier_shadow);
console.log("Radar evidence, frozen snapshots, chronological league prior, separate XI stages, and paired Brier passed.");

const bankerLine = { key: "over_1_5", label: "Over 1.5", model: .93, blended: .92, market: .88, odds: 1.16,
  odds_source: "Fixture book", edge: 6.72, upside: false, reason: null };
const banker = { ...a, match_id: "espn:banker", xi_confirmed: true,
  value_banker: { confirmed: true, captured_at: at(now - 1000), pick: bankerLine.key, rows: [bankerLine] } };
const watch = { ...banker, match_id: "espn:watch", xi_confirmed: false,
  value_banker: { ...banker.value_banker, confirmed: false, rows: [{ ...bankerLine, reason: "Menunggu XI resmi" }] } };
const brief = engine.valueBankerBrief([banker, banker, watch, { ...banker, match_id: "expired", kickoff_utc: at(cutoff) }], now);
assert.equal(brief.fixtures, 2);
assert.equal(brief.picks.length, 1);
assert.equal(brief.watch[0].reason, "Menunggu XI resmi");
assert.equal(brief.without_odds, 0);
assert.equal(engine.valueBankerBrief([{ ...watch, value_banker: { ...watch.value_banker,
  rows: [{ ...bankerLine, market: null, odds: null }] } }], now).without_odds, 1);
assert.equal(engine.valueBankerBrief([watch], now).picks.length, 0);
assert.equal(engine.valueBankerBrief([{ ...banker, value_banker: {
  ...banker.value_banker, rows: [{ ...bankerLine, edge: 2.99 }],
} }], now).picks.length, 0);
engine.recordRadarObservations([banker, watch]);
const paper = engine.radarObservations();
const recordedBanker = paper.find(row => row.match_id === banker.match_id);
assert.equal(recordedBanker.banker_pick.odds, 1.16);
assert.equal(paper.find(row => row.match_id === watch.match_id).banker_pick, null);
recordedBanker.kickoff_utc = at(now - 30_000);
recordedBanker.banker_pick.captured_at = at(now - day);
recordedBanker.result = { hg: 2, ag: 1, settled_at: at(now - 1000) };
engine.importBackup(JSON.stringify({ predictions: [], radar_observations: paper }));
const single = engine.valueBankerReport().singles;
assert.equal(single.settled, 1);
assert.equal(single.wins, 1);
assert.ok(Math.abs(single.roi - .16) < 1e-9);
assert.ok(single.hit_rate_lower95 < .9);
const earlier = { match_id: banker.match_id, source_type: "AUTO", match_date: recordedBanker.match_date,
  kickoff_utc: recordedBanker.kickoff_utc, value_banker: { confirmed: { pick: bankerLine.key,
    captured_at: at(now - 2 * day), rows: [{ ...bankerLine, odds: 1.21 }] } } };
engine.importBackup(JSON.stringify({ predictions: [earlier], radar_observations: paper }));
const deduped = engine.valueBankerReport().singles;
assert.equal(deduped.settled, 1);
assert.equal(deduped.wins, 1);
assert.ok(Math.abs(deduped.roi - .21) < 1e-9);
console.log("Banker gates, watchlist distinction, and paper ROI passed.");

const goalFixture = (id, odds, market, hg, stage = "pre_xi") => ({
  match_id: id, kickoff_utc: at(now - 2 * day),
  [stage]: { captured_at: at(now - 3 * day),
    lines: [{ key: "over_3_5", forecast: .5, model: .5, market, odds }] },
  result: { hg, ag: 1, settled_at: at(now - day) },
});
const earlierWin = goalFixture("won", 2.1, .4, 3);
earlierWin.kickoff_utc = at(now - 4 * day);
earlierWin.pre_xi.captured_at = at(now - 5 * day);
// A newer verified fixture without a goals forecast cannot move the cutoff.
const noGoals = goalFixture("no-goals", 2.4, .4, 3);
noGoals.kickoff_utc = at(now - day);
noGoals.pre_xi.lines[0].key = "home_over_0_5";
const late = goalFixture("late-quote", 2.4, .4, 3);
late.pre_xi.captured_at = late.kickoff_utc;
const future = goalFixture("future-settlement", 2.4, .4, 3);
future.result.settled_at = at(now + day);
storage.setItem("obsidian_v18_radar_observations", JSON.stringify([
  earlierWin,
  goalFixture("lost", 2.4, .4, 2),
  goalFixture("small-edge", 1.9, .4, 3),
  goalFixture("no-paired-quote", 2.9, null, 3),
  goalFixture("confirmed", 2.2, .4, 3, "confirmed"),
  late, future, noGoals,
]));
const audit = engine.radarEvaluation();
const goalRows = audit.lines.filter(row => row.key === "over_3_5");
const [pre, confirmed] = goalRows;
assert.equal(audit.latest_goal_day, at(now - 2 * day).slice(0, 10));
assert.equal(pre.goal_paper.earlier.observed, 1);
assert.ok(Math.abs(pre.goal_paper.earlier.roi - 1.1) < 1e-9);
assert.equal(pre.goal_paper.latest.observed, 3);
assert.equal(pre.goal_paper.latest.count, 1);
assert.equal(pre.goal_paper.latest.roi, -1);
assert.equal(confirmed.goal_paper.earlier.roi, null);
assert.match(operationsReply("radar", {}, null, null, audit),
  /terbaru 0\/1 menang · 2\/3 ada odds · ROI simulasi -100\.0% · sebelumnya 1\/1 menang · 1\/1 ada odds · ROI simulasi 110\.0%/);
assert.equal(pre.count, 4);
assert.equal(pre.goal_paper.priced, 3);
assert.equal(pre.goal_paper.count, 2);
assert.equal(pre.goal_paper.wins, 1);
assert.ok(Math.abs(pre.goal_paper.expected_roi - .125) < 1e-9);
assert.ok(Math.abs(pre.goal_paper.roi - .05) < 1e-9);
assert.equal(confirmed.goal_paper.count, 1);
assert.ok(Math.abs(confirmed.goal_paper.roi - 1.2) < 1e-9);
assert.match(operationsReply("radar", {}, null, null, audit),
  /Uji value Over 3.5 · Pra-XI · 3\/4 dengan odds · 1\/2 menang · EV 12\.5% · ROI simulasi 5\.0%/);
console.log("Goal-line paper ROI, real odds coverage, EV threshold, date cohorts, and Copilot output passed.");

// Exercise the inline parser without an API key or a network call.
const source = readFileSync("index.html", "utf8");
const start = source.indexOf("  function completeTotals(");
const end = source.indexOf("  async function fetchApiFootballEnrichment(", start);
assert.ok(start >= 0 && end > start);
const { completeTotals, apiFootballTotalPairs } = runInNewContext(
  source.slice(start, end) + "\n({ completeTotals, apiFootballTotalPairs });");
const market = (name, entries) => ({ name, values: Object.entries(entries).map(([value, odd]) => ({ value, odd })) });
const totals = entries => market("Goals Over/Under", entries);
const pairs = apiFootballTotalPairs([
  { name: "Priority Book", bets: [totals({ "Over 4.5": "3.2", "Over 3.5": "2.32", "Under 3.5": "1.62" }),
    market("Goals Over/Under - Home", { "Over 0.5": "1.29", "Under 0.5": "3.45" })] },
  { name: "Other Partial", bets: [totals({ "Under 4.5": "1.21" })] },
  { name: "Complete Book", bets: [totals({ "Over 4.5": "3.4", "Under 4.5": "1.24",
    "Over 3.5": "2.5", "Under 3.5": "1.52", "Over 2.5": "999x", "Under 2.5": "2.1" }),
    market("Goals Over/Under First Half", { "Over 2.5": "7", "Under 2.5": "1.12" })] },
], at(now));
assert.equal(pairs["match_4.5"].provider, "Complete Book (API-FB)");
assert.equal(pairs["match_4.5"].odds_updated_at, at(now));
assert.equal(pairs["match_4.5"].over, 3.4);
assert.equal(pairs["match_4.5"].under, 1.24);
assert.equal(pairs["match_3.5"].provider, "Priority Book (API-FB)");
assert.equal(pairs["home_0.5"].over, 1.29);
assert.equal(pairs["match_2.5"], undefined);
const merged = { ...pairs, ...completeTotals({ "match_4.5": { over: 3.9, under: null },
  "match_3.5": { over: 2.27, under: 1.7, provider: "ESPN" } }) };
assert.equal(merged["match_4.5"].provider, "Complete Book (API-FB)");
assert.equal(merged["match_3.5"].provider, "ESPN");
console.log("API-Football exact, same-book totals and ESPN fallback passed.");

const noQuote = goalFixture("fills-later", null, null, 3);
const quote = structuredClone(noQuote);
quote.pre_xi.captured_at = at(now - 3 * day + 1000);
Object.assign(quote.pre_xi.lines[0], { forecast: .6, model: .6, market: .5, odds: 2, odds_source: "Complete Book" });
const replacement = structuredClone(quote);
replacement.pre_xi.captured_at = at(now - 3 * day + 2000);
replacement.pre_xi.lines[0].odds = 3;
const afterKickoff = structuredClone(quote);
afterKickoff.pre_xi.captured_at = afterKickoff.kickoff_utc;
afterKickoff.pre_xi.lines[0].odds = 4;
delete noQuote.result;
storage.removeItem("obsidian_v18_radar_observations");
for (const item of [noQuote, replacement, quote, afterKickoff]) {
  engine.importBackup(JSON.stringify({ predictions: [], radar_observations: [item] }));
}
const frozenGoal = engine.radarObservations()[0].pre_xi;
assert.equal(frozenGoal.lines[0].forecast, .5);
assert.equal(frozenGoal.lines[0].odds, null);
const frozenQuote = frozenGoal.paper_quotes["over_3_5"];
assert.equal(frozenQuote.odds, 2);
assert.equal(frozenQuote.odds_source, "Complete Book");
assert.equal(frozenQuote.captured_at, quote.pre_xi.captured_at);
const updatedPaper = engine.radarEvaluation().lines.find(row => row.key === "over_3_5" && row.stage === "pre_xi");
assert.equal(updatedPaper.paired, 0);
assert.equal(updatedPaper.goal_paper.count, 1);
assert.ok(Math.abs(updatedPaper.goal_paper.expected_roi - .2) < 1e-9);
assert.equal(updatedPaper.goal_paper.roi, 1);
console.log("First complete pre-kickoff odds preserve the corresponding forecast and the original Radar snapshot.");

const upcomingGoal = goalFixture("upcoming-goal", 2.25, .4, 3);
upcomingGoal.kickoff_utc = at(now + day);
delete upcomingGoal.result;
const invalidQuote = goalFixture("invalid-price", null, null, 3);
invalidQuote.pre_xi.paper_quotes = { over_3_5: {
  ...frozenQuote, captured_at: invalidQuote.kickoff_utc,
} };
engine.importBackup(JSON.stringify({ predictions: [], radar_observations: [upcomingGoal, invalidQuote] }));
const audited = engine.radarEvaluation();
const coverage = audited.goal_odds_coverage.find(row => row.stage === "pre_xi" && row.key === "over_3_5");
assert.equal(coverage.observed, 3);
assert.equal(coverage.first, 1);
assert.equal(coverage.later, 1);
assert.equal(coverage.missing, 1);
assert.ok(Math.abs(coverage.median_minutes_before_kickoff - (3600 - 1 / 120)) < 1e-8);
assert.match(operationsReply("radar", {}, null, null, audited),
  /Cakupan odds Over 3.5 · Pra-XI · 2\/3 proyeksi · 1 scan pertama · 1 susulan · 1 tanpa pasangan/);
assert.ok(Math.abs(updatedPaper.goal_paper.hit_rate_lower95 - 1 / (1 + 1.645 ** 2)) < 1e-9);
console.log("Odds coverage includes pending forecasts, rejects post-kickoff odds, and reports hit rate uncertainty.");

const freshnessFixture = (id, sourceOffset) => {
  const item = goalFixture(id, 2.2, .4, 3);
  item.pre_xi.lines[0].odds_updated_at = at(now - 3 * day + sourceOffset);
  return item;
};
const stalePrice = freshnessFixture("stale-pair", -3 * 3600000 - 1);
const expiredPrice = freshnessFixture("expired", -4 * 3600000);
const futurePrice = freshnessFixture("future-pair", 1);
const boundaryPrice = freshnessFixture("three-hours", -3 * 3600000);
const refreshPrice = structuredClone(stalePrice);
refreshPrice.pre_xi.captured_at = at(now - 3 * day + 60000);
Object.assign(refreshPrice.pre_xi.lines[0], {
  odds_updated_at: at(now - 3 * day + 30000), forecast: .6, odds: 2,
});
storage.removeItem("obsidian_v18_radar_observations");
engine.importBackup(JSON.stringify({ predictions: [], radar_observations: [
  stalePrice, expiredPrice, futurePrice, boundaryPrice, refreshPrice,
] }));
const freshnessAudit = engine.radarEvaluation();
const marketFreshness = freshnessAudit.goal_odds_coverage.find(row => row.stage === "pre_xi" && row.key === "over_3_5");
assert.equal(marketFreshness.rejected_first, 3);
assert.equal(marketFreshness.first, 1);
assert.equal(marketFreshness.later, 1);
assert.equal(marketFreshness.source_timed, 2);
assert.equal(marketFreshness.missing, 2);
const freshnessPaper = freshnessAudit.lines.find(row => row.stage === "pre_xi" && row.key === "over_3_5");
assert.equal(freshnessPaper.paired, 1);
assert.equal(freshnessPaper.goal_paper.count, 2);
assert.ok(Math.abs(freshnessPaper.goal_paper.expected_roi - .15) < 1e-9);
assert.match(operationsReply("radar", {}, null, null, freshnessAudit),
  /2 dengan waktu sumber · 3 ditolak di scan pertama/);
console.log("Timestamped API odds keep their original update time, reject stale/future prices, and accept fresh rescans.");

storage.removeItem("obsidian_v18_radar_observations");
const underKickoff = at(now - 2 * day);
const legacy45 = goalFixture("under45", 3, .36, 3);
legacy45.pre_xi.lines[0].key = "over_4_5";
legacy45.pre_xi.lines[0].forecast = .2;
engine.importBackup(JSON.stringify({ predictions: [], radar_observations: [legacy45] }));
let underAudit = engine.radarEvaluation();
const under45 = audit => audit.lines.find(row => row.key === "under_4_5" && row.stage === "pre_xi");
assert.equal(under45(underAudit).forecast_rate, .8);
assert.equal(under45(underAudit).goal_paper.priced, 0);
assert.equal(under45(underAudit).rate, 1);
const rescan = {
  ...a, match_id: legacy45.match_id, kickoff_utc: underKickoff,
  odds: { banker_totals: { "match_4.5": { over: 3, under: 1.5, provider: "Fixture book",
    odds_updated_at: at(now - 3 * day) } } },
  all_markets: a.all_markets.map(row => row.key === "over_4_5" ? { ...row, model_prob: 25 } : row),
  value_banker: { ...a.value_banker, captured_at: at(now - 3 * day + 1000) }
};
assert.equal(engine.recordRadarObservations([rescan, { ...rescan, match_id: "new-under" }]), 2);
const storedUnder = engine.radarObservations().find(row => row.match_id === "new-under")
  .pre_xi.lines.find(line => line.key === "under_4_5");
assert.equal(storedUnder.forecast, .75);
assert.equal(storedUnder.odds, 1.5);
assert.equal(storedUnder.odds_source, "Fixture book");
const fiveGoals = goalFixture("five-goals", null, null, 4);
fiveGoals.pre_xi.lines = [
  { key: "over_4_5", forecast: .2, model: .2 },
  { key: "under_2_5", forecast: .6, model: .6, market: .5, odds: 2 },
  { key: "under_3_5", forecast: .6, model: .6, market: .5, odds: 2 },
];
engine.importBackup(JSON.stringify({ predictions: [], radar_observations: [fiveGoals] }));
underAudit = engine.radarEvaluation();
assert.equal(under45(underAudit).rate, .5);
assert.equal(under45(underAudit).goal_paper.count, 1);
assert.equal(under45(underAudit).goal_paper.wins, 1);
assert.equal(under45(underAudit).goal_paper.roi, .5);
assert.ok(Math.abs(under45(underAudit).goal_paper.expected_roi - .125) < 1e-9);
assert.equal(underAudit.goal_odds_coverage.find(row => row.key === "under_4_5" && row.stage === "pre_xi").later, 1);
for (const key of ["under_2_5", "under_3_5"]) {
  assert.equal(underAudit.lines.find(row => row.key === key && row.stage === "pre_xi").goal_paper.roi, -1);
}
assert.match(operationsReply("radar", {}, null, null, underAudit), /Uji value Under 4\.5.*ROI simulasi 50\.0%/);
console.log("Under 2.5/3.5/4.5 paper audit uses Under prices, retains frozen forecasts, and settles the correct score.");

// Normal analysis entry point with a high Over 4.5 market anchor and no Over 3.5 quote.
const fixtureId = 95001;
const homeName = "North County", awayName = "South Town";
const fixtures = { response: [{ fixture: { id: fixtureId },
  teams: { home: { name: homeName }, away: { name: awayName } } }] };
const oddsFeed = { response: [{ fixture: { id: fixtureId }, update: at(now - 1000),
  bookmakers: [{ name: "Fixture book", bets: [{ name: "Goals Over/Under", values: [
    { value: "Over 4.5", odd: "1.02" }, { value: "Under 4.5", odd: "51" },
  ] }] }] }] };
const model = loadEngine(process.cwd(), createFileBackedStorage(""), async url => ({
  ok: true,
  json: async () => url.includes("/odds?") ? oddsFeed : url.includes("/fixtures?") ? fixtures : {},
}));
model.resetWeights();
model.setAfKey("offline-test-key");
const modelStub = { league_id: "eng.1", home_name: homeName, away_name: awayName, kickoff_utc: kickoff };
const analyzed = await model.analyzeMatchById(`espn:${fixtureId}`, { matchStub: modelStub, recordMemory: false });
const unanchored = await model.analyzeMatchById(`espn:${fixtureId}`, { matchStub: modelStub,
  recordMemory: false, marketAnchored: false });
const marketFor = (analysis, key) => analysis.all_markets.find(market => market.key === key);
const o45 = marketFor(analyzed, "over_4_5");
const o35 = marketFor(analyzed, "over_3_5");
const impliedO45 = 51 / (51 + 1.02);
const unreconciledO45 = (1 - .3) * o45.pure_prob + .3 * impliedO45 * 100;
assert.equal(o45.bookmaker_odds, 1.02);
assert.equal(analyzed.lambda_market_anchored, false);
assert.ok(unreconciledO45 > o35.pure_prob, "fixture must reproduce the crossing");
assert.equal(o45.model_prob, o35.model_prob);
assert.ok(Math.abs(o45.model_prob - (unreconciledO45 + o35.pure_prob) / 2) < .11);
assert.equal(o45.fair_odds, +(100 / o45.model_prob).toFixed(2));
for (const result of [analyzed, unanchored]) {
  const goals = result.goal_model;
  const thresholds = [1, 2, 3, 4].map(n => goals[`p_over_${n}_5`]);
  assert.ok(thresholds.every((prob, i) => i === 0 || prob <= thresholds[i - 1]));
  for (const n of [2, 3, 4]) {
    assert.ok(Math.abs(goals[`p_over_${n}_5`] + goals[`p_under_${n}_5`] - 100) < 1e-9);
    assert.equal(goals[`p_over_${n}_5`], marketFor(result, `over_${n}_5`).model_prob);
    if (n < 4) assert.equal(goals[`p_under_${n}_5`], marketFor(result, `under_${n}_5`).model_prob);
  }
}
assert.equal(marketFor(unanchored, "over_4_5").model_prob, marketFor(unanchored, "over_4_5").pure_prob);
console.log("Crossed goal lines are pooled before pricing; exported totals and Under complements stay coherent.");
