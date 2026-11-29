import fs from "node:fs";
import {
  fetchSoccerEvents, fixtureMatches, mergePredictionRecords, predictionRecord, refreshPredictionResults,
} from "../web/polymarket-data.mjs";
import { soccerForecast } from "../web/soccer-forecast.mjs";

export async function publishPolymarketMemory(filename, analyses, now = new Date()) {
  const previous = JSON.parse(fs.readFileSync(filename, "utf8"));
  if (previous.schema_version !== 1 || !Array.isArray(previous.predictions)) {
    throw new Error("Unsupported Polymarket memory format.");
  }
  const forecasts = analyses.map((analysis) => soccerForecast(analysis, now))
    .filter((forecast) => forecast && !forecast.vetoed);
  const [marketResult, settlementResult] = await Promise.allSettled([
    forecasts.length ? fetchSoccerEvents(now.getTime()) : [],
    refreshPredictionResults(previous.predictions, now.getTime()),
  ]);
  for (const result of [marketResult, settlementResult]) {
    if (result.status === "rejected") {
      console.warn(`::warning title=Polymarket memory data unavailable::${result.reason.message}`);
    }
  }
  const records = settlementResult.status === "fulfilled" ? settlementResult.value : previous.predictions;
  const events = marketResult.status === "fulfilled" ? marketResult.value : [];
  const additions = [];
  for (const forecast of forecasts) {
    const eligible = events.filter((event) => fixtureMatches(event, forecast));
    if (eligible.length !== 1) continue;
    const record = predictionRecord(eligible[0], forecast, "scheduled", now.getTime());
    if (record) additions.push(record);
  }
  const predictions = mergePredictionRecords(records, additions);
  if (JSON.stringify(predictions) === JSON.stringify(previous.predictions)) return predictions.length;
  const temporary = `${filename}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ schema_version: 1, predictions }, null, 2) + "\n", "utf8");
  fs.renameSync(temporary, filename);
  return predictions.length;
}
