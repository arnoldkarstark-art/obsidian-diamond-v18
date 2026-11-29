import fs from "node:fs";

const SEARCHABLE_OUTCOMES = {
  home: "1x2_home",
  draw: "1x2_draw",
  away: "1x2_away",
};

export function buildDawnSoccerFeed(analyses, previous, now = new Date()) {
  const entries = new Map(
    (previous?.schema_version === 1 && Array.isArray(previous.forecasts) ? previous.forecasts : [])
      .filter((entry) => entry?.match_id && Date.parse(entry.kickoff_utc) > now.getTime())
      .map((entry) => [entry.match_id, entry])
  );
  const generatedAt = now.toISOString();

  for (const analysis of analyses) {
    if (!analysis?.match_id) continue;
    const matchId = String(analysis.match_id);
    const kickoff = Date.parse(analysis.kickoff_utc);
    const home = analysis.home?.name;
    const away = analysis.away?.name;
    if (!(kickoff > now.getTime()) || analysis.is_live || analysis.finished ||
        !home || !away || !analysis.league_name) {
      entries.delete(matchId);
      continue;
    }

    const raw = Object.entries(SEARCHABLE_OUTCOMES).map(([outcome, key]) => [
      outcome,
      analysis.all_markets?.find((market) => market.key === key)?.raw_prob,
    ]);
    const total = raw.reduce((sum, [, value]) => sum + value, 0);
    if (raw.some(([, value]) => !Number.isFinite(value) || value < 0 || value > 100) ||
        Math.abs(total - 100) > 0.2) {
      entries.delete(matchId);
      continue;
    }

    const kickoffUtc = new Date(kickoff).toISOString();
    const vetoed = analysis.verdict?.tier_code === "TIER_4";
    const existing = entries.get(matchId);
    if (existing?.xi_confirmed && !analysis.xi_confirmed &&
        existing.kickoff_utc === kickoffUtc && !vetoed) continue;

    entries.set(matchId, {
      match_id: matchId,
      league: analysis.league_name,
      country_code: analysis.country_code || "",
      home,
      away,
      kickoff_utc: kickoffUtc,
      generated_at: generatedAt,
      xi_confirmed: Boolean(analysis.xi_confirmed),
      bookmaker_anchored: Boolean(analysis.lambda_market_anchored),
      vetoed,
      probabilities: Object.fromEntries(raw.map(([outcome, value]) => [outcome, value / total])),
    });
  }

  const forecasts = [...entries.values()].sort((a, b) => a.kickoff_utc.localeCompare(b.kickoff_utc));
  return { schema_version: 1, generated_at: generatedAt, forecasts };
}

export function writeDawnSoccerFeed(filename, analyses) {
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(filename, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }

  const feed = buildDawnSoccerFeed(analyses, previous);
  const temporaryPath = `${filename}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(feed, null, 2) + "\n", "utf8");
  fs.renameSync(temporaryPath, filename);
  return feed.forecasts.length;
}
