import fs from "node:fs";
import path from "node:path";
import { createFileBackedStorage, loadEngine } from "./engine_runtime.mjs";
import { isFreshForecast, soccerForecast, SOCCER_OUTCOMES } from "../web/soccer-forecast.mjs";
import { evaluatePolymarket } from "../web/polymarket-signals.mjs";
import {
  fetchLiveQuotes, fetchSoccerEvents, fetchSoccerExtraMarkets, fixtureMatches, mergePredictionRecords, predictionRecord, refreshPredictionResults,
} from "../web/polymarket-data.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_ANALYSES = 64;
const BATCH_SIZE = 4;
const root = process.cwd();
const output = process.argv[2] || path.join(root, "data");

function readRows(file, field) {
  if (!fs.existsSync(file)) return [];
  const payload = JSON.parse(fs.readFileSync(file, "utf8"));
  if (payload.schema_version !== 1 || !Array.isArray(payload[field])) {
    throw new Error(`Unsupported Polymarket data in ${file}.`);
  }
  return payload[field];
}

function writeJson(file, payload) {
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(payload, null, 2) + "\n");
  fs.renameSync(temporary, file);
}

function isRecentEnough(age, toKickoff, forecast) {
  return forecast.raw_probabilities && forecast.totals && forecast.analysis_details && hasSideRisk(forecast) && age < 6 * HOUR &&
    (forecast.xi_confirmed || toKickoff > 75 * MINUTE || age < 25 * MINUTE);
}

function hasSideRisk(forecast) {
  return typeof forecast?.paper_risk?.home_injury_shock === "boolean" &&
    typeof forecast.paper_risk.away_injury_shock === "boolean";
}

function paperRisk(forecast) {
  return {
    probabilities: forecast.probabilities,
    xg: forecast.has_xg_data,
    confidence: forecast.data_confidence,
    fatigue: forecast.fatigue_flagged,
    drift: forecast.drift_trap,
    balanced: forecast.balanced_1x2_veto,
    fortress: forecast.foundation_home_fortress,
    injury_shock: forecast.star_shock,
    home_injury_shock: forecast.home_injury_shock,
    away_injury_shock: forecast.away_injury_shock,
    blocked_yes: SOCCER_OUTCOMES.filter((outcome) => forecast.outcome_vetoes[outcome].some((reason) =>
      /Trap\/Balanced|Foundation Rule|Star-Shock|Auto Edge-Policy/i.test(reason))),
  };
}

async function captureClosingQuotes(records) {
  const now = Date.now();
  const withinWindow = (row, time) => {
    const remaining = Date.parse(row.kickoff) - time;
    return !row.result && remaining <= 45 * MINUTE && remaining >= 2 * MINUTE;
  };
  const pending = records.filter((row) => withinWindow(row, now));
  if (!pending.length) return records;
  const current = await fetchLiveQuotes(pending.flatMap((row) => Object.values(row.market_ids)));
  const captured = Date.now();
  return records.map((row) => {
    if (!withinWindow(row, captured) || captured < Date.parse(row.saved_at)) return row;
    const quotes = SOCCER_OUTCOMES.map((outcome) => current.get(row.market_ids[outcome]));
    if (!quotes.every((quote) => quote && quote.bid > 0 && quote.ask >= quote.bid)) return row;
    return {
      ...row, closing_at: new Date(captured).toISOString(),
      closing_asks: Object.fromEntries(SOCCER_OUTCOMES.map((outcome, index) => [outcome, quotes[index].ask])),
      closing_bids: Object.fromEntries(SOCCER_OUTCOMES.map((outcome, index) => [outcome, quotes[index].bid])),
    };
  });
}

async function scan() {
  const now = Date.now();
  const cutoff = now + 48 * HOUR;
  const feedFile = path.join(output, "polymarket_soccer.json");
  const memoryFile = path.join(output, "polymarket_memory.json");
  const previous = new Map(readRows(feedFile, "forecasts").map((row) => [row.polymarket.slug, row]));
  const history = readRows(memoryFile, "predictions");
  const storage = createFileBackedStorage(path.join(root, "data", "memory.json"));
  if (!storage.getItem("obsidian_v18_live_weights")) {
    throw new Error("Standard Memory did not contain learned model weights.");
  }
  const eng = loadEngine(root, storage, (url, options = {}) =>
    fetch(url, { ...options, signal: options.signal || AbortSignal.timeout(12_000) }));

  const startDay = new Date(now - 12 * HOUR).toISOString().slice(0, 10);
  const endDay = new Date(cutoff + 12 * HOUR).toISOString().slice(0, 10);
  const days = [];
  for (let date = Date.parse(startDay); date <= Date.parse(endDay); date += 24 * HOUR) {
    days.push(new Date(date).toISOString().slice(0, 10));
  }
  const [events, ...slates] = await Promise.all([
    fetchSoccerEvents(now, cutoff),
    ...days.map((day) => eng.fetchMatchesByDate(day).catch(() => null)),
  ]);
  const fixtures = new Map();
  for (const slate of slates) {
    for (const match of (slate?.leagues || []).flatMap((league) => league.matches || [])) {
      if (match.state !== "UPCOMING") continue;
      fixtures.set(match.match_id, {
        home: match.home_name, away: match.away_name, league: match.league_name,
        country_code: match.country_code, kickoff_utc: match.kickoff_utc, match,
      });
    }
  }
  if (events.length && !fixtures.size) throw new Error("Engine Bola did not return any upcoming fixtures.");

  const candidates = [];
  const fixtureUse = new Map();
  for (const event of events) {
    const matches = [...fixtures.values()].filter((fixture) => fixtureMatches(event, fixture));
    if (matches.length !== 1) continue;
    const { match } = matches[0];
    candidates.push({ event, match });
    fixtureUse.set(match.match_id, (fixtureUse.get(match.match_id) || 0) + 1);
  }
  const verified = candidates.filter(({ match }) => fixtureUse.get(match.match_id) === 1);
  const extrasReady = fetchSoccerExtraMarkets(verified.map(({ event }) => event)).catch((error) => {
    console.warn(`[Polymarket Scan] Additional markets unavailable: ${error.message}`);
  });
  const verifiedSlugs = new Set(verified.map(({ event }) => event.slug));
  const unmatched = events.filter((event) => !verifiedSlugs.has(event.slug)).map((event) => event.slug);
  for (let index = 0; index < unmatched.length; index += 25) {
    console.log(`[Polymarket Scan] Unmatched: ${unmatched.slice(index, index + 25).join(", ")}`);
  }
  const forecasts = new Map();
  const analyses = [];
  for (const item of verified) {
    const { event } = item;
    const old = previous.get(event.slug);
    const oldMatches = isFreshForecast(old, now) && old.match_id === item.match.match_id &&
      old.polymarket.kickoff === event.kickoff && fixtureMatches(event, old);
    if (oldMatches) forecasts.set(event.slug, old);
    const age = now - Date.parse(old?.generated_at);
    if (!oldMatches || !isRecentEnough(age, Date.parse(event.kickoff) - now, old)) analyses.push(item);
  }

  for (let index = 0; index < Math.min(MAX_ANALYSES, analyses.length); index += BATCH_SIZE) {
    await Promise.all(analyses.slice(index, index + BATCH_SIZE).map(async ({ event, match }) => {
      try {
        const analysis = await eng.analyzeMatchById(match.match_id, { matchStub: match, recordMemory: false });
        const forecast = soccerForecast(analysis);
        if (!forecast || !fixtureMatches(event, forecast)) return;
        const old = forecasts.get(event.slug);
        if (hasSideRisk(old) && old.xi_confirmed && !forecast.xi_confirmed && !forecast.vetoed) return;
        forecasts.set(event.slug, { ...forecast, paper_risk: paperRisk(forecast) });
      } catch (error) {
        console.warn(`[Polymarket Scan] Could not analyze ${event.slug}: ${error.message}`);
      }
    }));
  }

  await extrasReady;
  const rows = [];
  const additions = [];
  for (const { event } of verified) {
    const forecast = forecasts.get(event.slug);
    const checkedAt = Date.now();
    if (!isFreshForecast(forecast, checkedAt) || forecast.vetoed || Date.parse(event.kickoff) <= checkedAt) continue;
    const record = predictionRecord(event, forecast, "scheduled", checkedAt);
    if (!record) continue;
    const earlier = previous.get(event.slug);
    if (earlier?.generated_at !== forecast.generated_at) {
      additions.push({ ...record, signal: evaluatePolymarket(forecast, record.quotes).best });
    }
    const { slug, kickoff, home, away, market_ids, asks, bids, quotes } = record;
    const model = { ...forecast };
    delete model.polymarket;
    rows.push({ ...model, polymarket: {
      slug, kickoff, home, away, market_ids, asks, bids, quotes,
      ...(event.extra_markets ? { extra_markets: event.extra_markets } : {}),
    } });
  }
  let settled = history;
  try {
    settled = await refreshPredictionResults(history);
  } catch (error) {
    console.warn(`[Polymarket Scan] Could not refresh settlements: ${error.message}`);
  }
  let records = mergePredictionRecords(settled, additions);
  try {
    records = await captureClosingQuotes(records);
  } catch (error) {
    console.warn(`[Polymarket Scan] Could not refresh closing quotes: ${error.message}`);
  }
  fs.mkdirSync(output, { recursive: true });
  writeJson(feedFile, { schema_version: 1, generated_at: new Date().toISOString(), forecasts: rows });
  writeJson(memoryFile, { schema_version: 1, predictions: records });
  console.log(`[Polymarket Scan] Open: ${events.length}; verified: ${verified.length}; published: ${rows.length}; newly recorded: ${additions.length}.`);
}

scan().catch((error) => {
  console.error(`[Polymarket Scan] ${error.message}`);
  process.exitCode = 1;
});
