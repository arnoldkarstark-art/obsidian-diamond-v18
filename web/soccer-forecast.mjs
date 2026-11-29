export const SOCCER_OUTCOMES = ["home", "draw", "away"];

function normalizedProbabilities(markets, field) {
  const values = SOCCER_OUTCOMES.map((outcome) => markets[outcome]?.[field]);
  if (values.some((value) => !Number.isFinite(value) || value < 0 || value > 100)) return null;
  const total = values.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return null;
  return Object.fromEntries(SOCCER_OUTCOMES.map((outcome, i) => [outcome, values[i] / total]));
}

export function soccerForecast(analysis, now = new Date()) {
  const kickoff = Date.parse(analysis?.kickoff_utc);
  if (!analysis?.match_id || !(kickoff > now.getTime()) || analysis.is_live ||
      analysis.finished || !analysis.home?.name || !analysis.away?.name || !analysis.league_name) {
    return null;
  }

  const markets = Object.fromEntries(SOCCER_OUTCOMES.map((outcome) => [
    outcome, analysis.all_markets?.find((market) => market.key === `1x2_${outcome}`),
  ]));
  const probabilities = normalizedProbabilities(markets, "model_prob");
  const rawProbabilities = normalizedProbabilities(markets, "raw_prob");
  if (!probabilities || !rawProbabilities) return null;
  const risk = analysis.risk_audit || {};
  const filters = (analysis.filters || []).map(({ name, status }) => ({ name, status }));
  const hasVeto = (outcome, reason) => markets[outcome]?.veto_reasons?.some((entry) => entry.includes(reason));
  const balanced = risk.balanced_1x2_veto ?? Boolean(hasVeto("home", "Trap/Balanced") || hasVeto("away", "Trap/Balanced"));

  return {
    match_id: String(analysis.match_id),
    league: analysis.league_name,
    country_code: analysis.country_code || "",
    home: analysis.home.name,
    away: analysis.away.name,
    kickoff_utc: new Date(kickoff).toISOString(),
    generated_at: now.toISOString(),
    xi_confirmed: Boolean(analysis.xi_confirmed),
    bookmaker_anchored: Boolean(analysis.lambda_market_anchored),
    vetoed: analysis.verdict?.tier_code === "TIER_4",
    probabilities,
    raw_probabilities: rawProbabilities,
    home_team_id: analysis.home.id || "",
    away_team_id: analysis.away.id || "",
    league_id: analysis.league_id || "",
    has_xg_data: risk.has_xg_data ?? [analysis.home, analysis.away].every((team) => Number.isFinite(team.metrics?.xg_pm)),
    data_confidence: risk.data_confidence ?? null,
    chaos_index: risk.chaos_index ?? null,
    home_lambda: analysis.goal_model?.home_lambda ?? null,
    away_lambda: analysis.goal_model?.away_lambda ?? null,
    projected_score: analysis.goal_model?.projected_score || "",
    tier_code: analysis.verdict?.tier_code || "",
    primary_bet: analysis.verdict?.primary_bet || "",
    fatigue_flagged: Boolean(risk.fatigue_flagged),
    star_shock: Boolean(risk.star_shock),
    drift_trap: Boolean(risk.drift_trap),
    balanced_1x2_veto: balanced,
    veto_1x2: balanced || Boolean(risk.drift_trap),
    foundation_home_fortress: risk.foundation_home_fortress ?? Boolean(hasVeto("away", "Foundation Rule")),
    standard_filters: filters,
    outcome_vetoes: Object.fromEntries(SOCCER_OUTCOMES.map((outcome) => [outcome, markets[outcome]?.veto_reasons || []])),
    filter_warnings: filters.filter((filter) => ["WARN", "FAIL"].includes(filter.status))
      .sort((a, b) => Number(b.status === "FAIL") - Number(a.status === "FAIL")).slice(0, 4).map((filter) => filter.name),
  };
}

export function isFreshForecast(row, now = Date.now()) {
  const age = now - Date.parse(row?.generated_at);
  const values = SOCCER_OUTCOMES.map((outcome) => row?.probabilities?.[outcome]);
  return Boolean(row?.match_id && row.home && row.away && row.league) &&
    Date.parse(row.kickoff_utc) > now && age >= 0 && age <= 24 * 60 * 60 * 1000 &&
    values.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) &&
    Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) < 0.000001;
}
