export const SOCCER_OUTCOMES = ["home", "draw", "away"];

function bookmakerProbabilities(odds) {
  if (!["espn", "api_football"].includes(odds?.source)) return null;
  const prices = [odds.home_win, odds.draw, odds.away_win];
  if (!prices.every((value) => Number.isFinite(value) && value > 1)) return null;
  const weights = prices.map((value) => 1 / value);
  const total = weights.reduce((sum, value) => sum + value, 0);
  return Object.fromEntries(SOCCER_OUTCOMES.map((outcome, index) => [outcome, weights[index] / total]));
}

function goalProbabilities(goal) {
  const totals = {};
  for (const [first, second, value] of [
    ["over_2_5", "under_2_5", goal?.p_over_2_5],
    ["over_3_5", "under_3_5", goal?.p_over_3_5],
    ["btts_yes", "btts_no", goal?.p_btts_yes],
  ]) {
    if (!Number.isFinite(value) || value < 0 || value > 100) continue;
    totals[first] = value / 100;
    totals[second] = 1 - totals[first];
  }
  return totals;
}

export function matchAnalysisDetails(analysis) {
  const team = (value) => ({
    formation: value?.formation, xg: value?.metrics?.xg_pm, xga: value?.metrics?.xga_pm,
    rest_days: value?.metrics?.rest_days,
  });
  const goal = analysis.goal_model || {};
  const weather = analysis.weather;
  return {
    goals: {
      projected_score: goal.projected_score, home_lambda: goal.home_lambda, away_lambda: goal.away_lambda,
      total_lambda: goal.total_lambda, top_scores: goal.top_scores?.slice(0, 4),
      over_2_5: goal.p_over_2_5, over_3_5: goal.p_over_3_5, btts: goal.p_btts_yes,
      corners_lambda: analysis.corners_model?.total_corners_lambda,
    },
    home: team(analysis.home), away: team(analysis.away),
    absences: analysis.star_watchlist?.map(({ team, player, tier, status }) => ({ team, player, tier, status })),
    weather: weather ? {
      city: weather.city, condition: weather.condition, temp_c: weather.temp_c, wind_kmh: weather.wind_kmh,
      rain_prob: weather.rain_prob,
    } : null,
    personas: analysis.personas,
    filters: analysis.filters?.map(({ name, status, detail }) => ({ name, status, detail })),
    failure_condition: analysis.risk_audit?.failure_condition,
    live_hedge_trigger: analysis.risk_audit?.live_hedge_trigger,
  };
}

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
  const bookmaker = bookmakerProbabilities(analysis.odds);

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
    ...(bookmaker ? { bookmaker_1x2: bookmaker } : {}),
    totals: goalProbabilities(analysis.goal_model),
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
    home_injury_shock: Boolean(risk.home_injury_shock),
    away_injury_shock: Boolean(risk.away_injury_shock),
    drift_trap: Boolean(risk.drift_trap),
    balanced_1x2_veto: balanced,
    veto_1x2: balanced || Boolean(risk.drift_trap),
    foundation_home_fortress: risk.foundation_home_fortress ?? Boolean(hasVeto("away", "Foundation Rule")),
    standard_filters: filters,
    outcome_vetoes: Object.fromEntries(SOCCER_OUTCOMES.map((outcome) => [outcome, markets[outcome]?.veto_reasons || []])),
    filter_warnings: filters.filter((filter) => ["WARN", "FAIL"].includes(filter.status))
      .sort((a, b) => Number(b.status === "FAIL") - Number(a.status === "FAIL")).slice(0, 4).map((filter) => filter.name),
    analysis_details: matchAnalysisDetails(analysis),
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
