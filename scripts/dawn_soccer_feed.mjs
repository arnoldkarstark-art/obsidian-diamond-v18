import fs from "node:fs";
import { soccerForecast } from "../web/soccer-forecast.mjs";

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
    const forecast = soccerForecast(analysis, now);
    if (!forecast) {
      entries.delete(matchId);
      continue;
    }

    const existing = entries.get(matchId);
    if (existing?.xi_confirmed && !forecast.xi_confirmed &&
        existing.kickoff_utc === forecast.kickoff_utc && !forecast.vetoed) continue;

    entries.set(matchId, forecast);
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
