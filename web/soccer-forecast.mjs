export const SOCCER_OUTCOMES = ["home", "draw", "away"];

export function soccerForecast(analysis, now = new Date()) {
  const kickoff = Date.parse(analysis?.kickoff_utc);
  if (!analysis?.match_id || !(kickoff > now.getTime()) || analysis.is_live ||
      analysis.finished || !analysis.home?.name || !analysis.away?.name || !analysis.league_name) {
    return null;
  }

  const raw = SOCCER_OUTCOMES.map((outcome) => [
    outcome, analysis.all_markets?.find((market) => market.key === `1x2_${outcome}`)?.raw_prob,
  ]);
  const total = raw.reduce((sum, [, value]) => sum + value, 0);
  if (raw.some(([, value]) => !Number.isFinite(value) || value < 0 || value > 100) ||
      Math.abs(total - 100) > 0.2) {
    return null;
  }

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
    probabilities: Object.fromEntries(raw.map(([outcome, value]) => [outcome, value / total])),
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
