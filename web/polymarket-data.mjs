import { isFreshForecast, SOCCER_OUTCOMES } from "./soccer-forecast.mjs";

const GAMMA_MARKETS = "https://gamma-api.polymarket.com/markets/keyset";
const SOCCER_TAG_ID = "100350";
const DAY = 86_400_000;
const KICKOFF_TOLERANCE = 5 * 60_000;
const MAX_MEMORY = 200;
const CLUB_DESIGNATORS = new Set("sv vfb vfl tsg rb fsv ud cd sd ca as ss sk bk if nk sl gd fk ac fc afc cf sc rc rcd ssc".split(" "));
const TEAM_ALIASES = {
  "persita tangerang": "persita", "man utd": "manchester united", "man city": "manchester city",
  spurs: "tottenham hotspur", wolves: "wolverhampton wanderers", psg: "paris saint germain",
  inter: "inter milan", "athletic club": "athletic bilbao", "real betis": "betis",
};
const LEAGUE_ALIASES = {
  "english premier league": "premier league",
  "england premier league": "premier league",
  "english championship": "championship",
  "efl championship": "championship",
  "laliga": "la liga",
  "la liga ea sports": "la liga",
  "spanish la liga": "la liga",
  "italian serie a": "serie a",
  "italy serie a": "serie a",
  "german bundesliga": "bundesliga",
  "french ligue 1": "ligue 1",
  "champions league": "uefa champions league",
  "brasileirao serie a": "brazil serie a",
  "brazilian serie a": "brazil serie a",
  "indonesia super league": "indonesia liga 1",
  "europa league": "uefa europa league",
  "conference league": "uefa conference league",
  "uefa europa conference league": "uefa conference league",
  "dutch eredivisie": "eredivisie",
  "primeira liga": "liga portugal", "liga portugal betclic": "liga portugal",
  "turkish super lig": "super lig", "turkey super lig": "super lig",
  "belgian first division a": "belgian pro league", "jupiler pro league": "belgian pro league",
  mls: "major league soccer", "saudi professional league": "saudi pro league",
  "roshn saudi league": "saudi pro league", "mexican liga mx": "liga mx",
  "scottish premier league": "scottish premiership",
};

function normalize(value) {
  return String(value || "").toLowerCase().replaceAll("&", " and ").normalize("NFKD")
    .replace(/\p{Mark}/gu, "").replace(/[^a-z0-9]+/g, " ").trim();
}

function teamKey(value) {
  const names = normalize(value).split(" ");
  while (CLUB_DESIGNATORS.has(names[0])) names.shift();
  while (CLUB_DESIGNATORS.has(names.at(-1))) names.pop();
  const team = names.join(" ");
  return Object.hasOwn(TEAM_ALIASES, team) ? TEAM_ALIASES[team] : team;
}

function leagueKey(value, country = "") {
  const league = normalize(value).replace(/(?: 20\d{2}){1,2}$/, "");
  if (league === "serie a" && ["BR", "BRA"].includes(country.toUpperCase())) return "brazil serie a";
  if (league === "super league" && ["ID", "IDN"].includes(country.toUpperCase())) return "indonesia liga 1";
  return Object.hasOwn(LEAGUE_ALIASES, league) ? LEAGUE_ALIASES[league] : league;
}

export function fixtureMatches(event, fixture) {
  const league = leagueKey(fixture.league, fixture.country_code);
  return Boolean(league) && event.leagueKeys.includes(league) &&
    Math.abs(Date.parse(event.kickoff) - Date.parse(fixture.kickoff_utc)) <= KICKOFF_TOLERANCE &&
    teamKey(event.home) === teamKey(fixture.home) &&
    teamKey(event.away) === teamKey(fixture.away);
}

function jsonArray(value) {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function yesIndex(market) {
  const outcomes = jsonArray(market.outcomes);
  return outcomes.length === 2 && outcomes.includes("No") ? outcomes.indexOf("Yes") : -1;
}

function price(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1 ? value : null;
}

function positiveNumber(value) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function quote(market) {
  const yesFirst = yesIndex(market) === 0;
  return {
    id: String(market.id),
    ask: yesFirst ? price(market.bestAsk) : null,
    bid: yesFirst && market.bestBid < 1 ? price(market.bestBid) : null,
    liquidity: positiveNumber(market.liquidityNum ?? market.liquidity),
    volume: positiveNumber(market.volumeNum ?? market.volume),
    feesEnabled: market.feesEnabled ?? null,
    feeSchedule: market.feeSchedule ?? null,
  };
}

function regulationContract(market, home, away) {
  if (market.sportsMarketType !== "moneyline" || !/^\d+$/.test(market.id) ||
      yesIndex(market) < 0) return null;
  const rules = String(market.description || "").toLowerCase().replace(/\s+/g, " ");
  if (!/\bfirst 90 minutes\b[^.]{0,80}\bstoppage time\b/.test(rules)) return null;
  const group = String(market.groupItemTitle || "").trim();
  const question = String(market.question || "").trim();
  const draw = /^draw\b/i.test(group) && /end in a draw\?$/i.test(question);
  if (draw) return "draw";
  const win = question.match(/^Will (.+) win on \d{4}-\d{2}-\d{2}\?$/i);
  if (!win || teamKey(win[1]) !== teamKey(group)) return null;
  if (teamKey(group) === teamKey(home)) return "home";
  if (teamKey(group) === teamKey(away)) return "away";
  return null;
}

export function parseOpenSoccerEvents(markets, start, end) {
  const events = new Map();
  for (const market of markets) {
    if (market.active !== true || market.closed !== false || market.acceptingOrders !== true) continue;
    for (const event of market.events || []) {
      const kickoff = Date.parse(event.startTime);
      const [home, away, extra] = String(event.title || "").split(/\s+vs\.?\s+/i);
      if (!event.slug || !/^[a-z0-9-]+$/.test(event.slug) || !home || !away || extra ||
          !(kickoff > start && kickoff <= end) || event.live || event.ended) continue;
      const outcome = regulationContract(market, home, away);
      if (!outcome) continue;
      if (!events.has(event.slug)) {
        const series = event.series?.[0]?.title;
        const name = (series || event.seriesSlug || "").replace(/-/g, " ").replace(/(?: 20\d{2}){1,2}$/, "");
        events.set(event.slug, {
          slug: event.slug,
          kickoff: new Date(kickoff).toISOString(),
          home, away,
          league: name || "Soccer",
          leagueKeys: [leagueKey(event.seriesSlug), leagueKey(series)].filter(Boolean),
          contracts: {},
          ambiguous: false,
        });
      }
      const listing = events.get(event.slug);
      const previous = listing.contracts[outcome];
      if (previous && previous.id !== market.id) listing.ambiguous = true;
      listing.contracts[outcome] = quote(market);
    }
  }
  return [...events.values()]
    .filter(({ ambiguous, contracts }) => !ambiguous && SOCCER_OUTCOMES.every((outcome) => contracts[outcome]))
    .sort((a, b) => a.kickoff.localeCompare(b.kickoff) || a.slug.localeCompare(b.slug));
}

async function requestMarkets(params) {
  const response = await fetch(`${GAMMA_MARKETS}?${params}`, { signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`Polymarket returned HTTP ${response.status}.`);
  const payload = await response.json();
  if (!Array.isArray(payload.markets)) throw new Error("Polymarket returned an invalid market list.");
  return payload;
}

export async function fetchLiveQuotes(marketIds) {
  const ids = [...new Set(marketIds.filter((id) => typeof id === "string" && /^\d+$/.test(id)))];
  const batches = [];
  for (let index = 0; index < ids.length; index += 90) {
    const params = new URLSearchParams({ closed: "false", limit: "100" });
    for (const id of ids.slice(index, index + 90)) params.append("id", id);
    batches.push(requestMarkets(params));
  }
  const pages = await Promise.all(batches);
  return new Map(pages.flatMap(({ markets }) => markets)
    .filter((market) => market.closed === false && market.active === true && market.acceptingOrders === true)
    .map((market) => [String(market.id), quote(market)]));
}

export async function fetchSoccerEvents(now = Date.now(), end = now + 7 * DAY) {
  const params = new URLSearchParams({
    tag_id: SOCCER_TAG_ID,
    sports_market_types: "moneyline",
    closed: "false",
    end_date_min: new Date(now - DAY).toISOString(),
    end_date_max: new Date(end + DAY).toISOString(),
    order: "id",
    ascending: "true",
    limit: "100",
  });
  const markets = [];
  const cursors = new Set();
  for (let page = 0; page < 25; page++) {
    const result = await requestMarkets(params);
    markets.push(...result.markets);
    if (!result.next_cursor) return parseOpenSoccerEvents(markets, now, end);
    if (cursors.has(result.next_cursor)) break;
    cursors.add(result.next_cursor);
    params.set("after_cursor", result.next_cursor);
  }
  throw new Error("Polymarket soccer pagination did not complete.");
}

export function predictionRecord(event, forecast, source, now = Date.now()) {
  if (!isFreshForecast(forecast, now) || forecast.vetoed || !fixtureMatches(event, forecast)) return null;
  return {
    slug: event.slug, home: event.home, away: event.away, league: forecast.league,
    kickoff: event.kickoff, source, forecast,
    saved_at: new Date(now).toISOString(),
    market_ids: Object.fromEntries(SOCCER_OUTCOMES.map((outcome) => [outcome, event.contracts[outcome].id])),
    asks: Object.fromEntries(SOCCER_OUTCOMES.map((outcome) => [outcome, event.contracts[outcome].ask])),
    bids: Object.fromEntries(SOCCER_OUTCOMES.map((outcome) => [outcome, event.contracts[outcome].bid])),
    quotes: event.contracts,
  };
}

export function mergePredictionRecords(records, additions) {
  const bySlug = new Map(records.map((row) => [row.slug, row]));
  for (const row of additions) {
    const previous = bySlug.get(row.slug);
    if (previous?.result) continue;
    if (previous?.kickoff === row.kickoff &&
        (previous.forecast.generated_at > row.forecast.generated_at ||
         (previous.forecast.xi_confirmed && !row.forecast.xi_confirmed))) continue;
    const sameFixture = previous?.kickoff === row.kickoff ? previous : null;
    const preXi = sameFixture?.pre_xi_snapshot ||
      (row.forecast.xi_confirmed && sameFixture && !sameFixture.forecast.xi_confirmed ? {
        saved_at: sameFixture.saved_at, probabilities: sameFixture.forecast.probabilities,
        asks: sameFixture.asks, bids: sameFixture.bids, signal: sameFixture.signal,
      } : null);
    bySlug.set(row.slug, {
      ...row,
      ...(preXi ? { pre_xi_snapshot: preXi } : {}),
      ...(sameFixture?.closing_at ? {
        closing_at: sameFixture.closing_at, closing_asks: sameFixture.closing_asks, closing_bids: sameFixture.closing_bids,
      } : {}),
    });
  }
  return [...bySlug.values()].sort((a, b) => b.kickoff.localeCompare(a.kickoff)).slice(0, MAX_MEMORY);
}

function resolvedYes(market) {
  const index = market ? yesIndex(market) : -1;
  const prices = jsonArray(market?.outcomePrices);
  if (market?.closed !== true || index < 0 || prices.length !== 2 ||
      String(market.umaResolutionStatus || "").toLowerCase() !== "resolved") return null;
  const [yes, no] = [prices[index], prices[1 - index]].map(Number);
  return Number.isFinite(yes) && yes >= 0 && yes <= 1 && yes + no === 1 ? yes : null;
}

export async function refreshPredictionResults(records, now = Date.now()) {
  const pending = records.filter((row) => !row.result && Date.parse(row.kickoff) + 2 * 60 * 60_000 <= now);
  const ids = [...new Set(pending.flatMap((row) => Object.values(row.market_ids)))];
  const markets = new Map();
  for (let index = 0; index < ids.length; index += 90) {
    const params = new URLSearchParams({ closed: "any", limit: "100" });
    for (const id of ids.slice(index, index + 90)) params.append("id", id);
    const result = await requestMarkets(params);
    for (const market of result.markets) markets.set(market.id, market);
  }
  const results = new Map();
  for (const row of pending) {
    const outcomes = SOCCER_OUTCOMES.map((outcome) => resolvedYes(markets.get(row.market_ids[outcome])));
    if (outcomes.includes(null)) continue;
    const winners = SOCCER_OUTCOMES.filter((_, index) => outcomes[index] === 1);
    const binary = outcomes.every((value) => value === 0 || value === 1);
    results.set(row, binary && winners.length === 1 ? winners[0] : "other");
  }
  return records.map((row) => results.has(row) ? { ...row, result: results.get(row) } : row);
}
