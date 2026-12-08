import assert from "node:assert/strict";
import { createFileBackedStorage, loadEngine } from "./engine_runtime.mjs";
import { explainRadarEvidence } from "../web/enginebola-ops.mjs";

const engine = loadEngine(process.cwd(), createFileBackedStorage("data/memory.json"), () => {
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
engine.importBackup(JSON.stringify({ predictions: [], radar_observations: ledger }));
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
