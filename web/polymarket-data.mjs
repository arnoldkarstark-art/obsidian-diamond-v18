import { isFreshForecast, SOCCER_OUTCOMES } from "./soccer-forecast.mjs";

const GAMMA_MARKETS = "https://gamma-api.polymarket.com/markets/keyset";
const GAMMA_EVENTS = "https://gamma-api.polymarket.com/events/keyset";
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
  const outcomes = jsonArray(market.outcomes);
  const primary = market.sportsMarketType === "totals" ? "Over" : "Yes";
  const index = outcomes.length === 2 ? outcomes.indexOf(primary) : -1;
  const tokens = jsonArray(market.clobTokenIds);
  const firstAsk = price(market.bestAsk);
  const firstBid = market.bestBid < 1 ? price(market.bestBid) : null;
  return {
    id: String(market.id),
    ask: index === 0 ? firstAsk : index === 1 && firstBid !== null ? price(1 - firstBid) : null,
    bid: index === 0 ? firstBid : index === 1 && firstAsk !== null ? price(1 - firstAsk) : null,
    liquidity: positiveNumber(market.liquidityNum ?? market.liquidity),
    volume: positiveNumber(market.volumeNum ?? market.volume),
    feesEnabled: market.feesEnabled ?? null,
    feeSchedule: market.feeSchedule ?? null,
    tick_size: positiveNumber(market.orderPriceMinTickSize),
    condition_id: market.conditionId ?? null,
    ...(index >= 0 && tokens.length === 2 ? { primary_token: tokens[index], secondary_token: tokens[1 - index] } : {}),
  };
}

function regulationTime(market) {
  const rules = String(market.description || "").toLowerCase().replace(/\s+/g, " ");
  return /\bfirst 90 minutes\b[^.]{0,80}\bstoppage time\b/.test(rules);
}

function isOpen(market) {
  return market.active === true && market.closed === false && market.acceptingOrders === true;
}

function regulationContract(market, home, away) {
  if (market.sportsMarketType !== "moneyline" || !/^\d+$/.test(market.id) ||
      yesIndex(market) < 0) return null;
  if (!regulationTime(market)) return null;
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

function extraContract(market) {
  if (!/^\d+$/.test(market.id) || !regulationTime(market)) return null;
  const outcomes = jsonArray(market.outcomes);
  const question = String(market.question || "").trim();
  if (market.sportsMarketType === "totals" && outcomes.length === 2 && ["Over", "Under"].every((side) => outcomes.includes(side))) {
    const line = String(market.line);
    if (["2.5", "3.5"].includes(line) && question.match(/:\s*O\/U\s+(2\.5|3\.5)$/i)?.[1] === line) {
      const key = line.replace(".", "_");
      return { key: `totals_${key}`, primary_key: `over_${key}`, secondary_key: `under_${key}` };
    }
  }
  if (["both_teams_to_score", "btts"].includes(market.sportsMarketType) && yesIndex(market) >= 0 &&
      /:\s*Both Teams to Score\??$/i.test(question)) {
    return { key: "btts", primary_key: "btts_yes", secondary_key: "btts_no" };
  }
  return null;
}

function attachExtraMarkets(events, markets) {
  const bySlug = new Map(events.map((event) => [event.slug, event]));
  const attached = new Map();
  for (const market of markets) {
    if (!isOpen(market)) continue;
    const contract = extraContract(market);
    if (!contract) continue;
    for (const event of market.events || []) {
      if (!event.slug || event.live || event.ended) continue;
      const parent = bySlug.get(event.slug.replace(/-more-markets$/, ""));
      if (!parent || Date.parse(event.startTime) !== Date.parse(parent.kickoff)) continue;
      if (event.slug !== parent.slug) {
        const [home, away, extra] = String(event.title || "").replace(/\s*[-–]\s*More Markets$/i, "").split(/\s+vs\.?\s+/i);
        if (!parent.game_id || String(event.gameId || "") !== parent.game_id ||
            event.seriesSlug !== parent.series_slug || extra ||
            teamKey(home) !== teamKey(parent.home) || teamKey(away) !== teamKey(parent.away)) continue;
      }
      const row = attached.get(parent.slug) || new Map();
      const prior = row.get(contract.key);
      if (prior === null || prior && prior.id !== String(market.id)) row.set(contract.key, null);
      else row.set(contract.key, { ...quote(market), ...contract, event_slug: event.slug });
      attached.set(parent.slug, row);
    }
  }
  for (const event of events) {
    const entries = [...(attached.get(event.slug) || [])].filter(([, market]) => market !== null);
    if (entries.length) event.extra_markets = Object.fromEntries(entries);
  }
  return events;
}

export function parseOpenSoccerEvents(markets, start, end) {
  const events = new Map();
  for (const market of markets) {
    if (!isOpen(market) || market.sportsMarketType !== "moneyline") continue;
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
          game_id: String(event.gameId || ""),
          series_slug: event.seriesSlug,
          contracts: {},
          ambiguous: false,
        });
      }
      const listing = events.get(event.slug);
      const previous = listing.contracts[outcome];
      if (previous && previous.id !== String(market.id)) listing.ambiguous = true;
      listing.contracts[outcome] = quote(market);
    }
  }
  const complete = [...events.values()]
    .filter(({ ambiguous, contracts }) => !ambiguous && SOCCER_OUTCOMES.every((outcome) => contracts[outcome]))
    .sort((a, b) => a.kickoff.localeCompare(b.kickoff) || a.slug.localeCompare(b.slug));
  return attachExtraMarkets(complete, markets);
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
    .filter(isOpen)
    .map((market) => [String(market.id), quote(market)]));
}

export function refreshExtraQuotes(markets, quotes, checkedIds) {
  return Object.fromEntries(Object.entries(markets || {}).flatMap(([key, market]) => {
    const live = quotes.get(market.id);
    if (live) return [[key, { ...market, ...live }]];
    return checkedIds.has(market.id) ? [] : [[key, market]];
  }));
}

export async function fetchSoccerExtraMarkets(verifiedEvents) {
  const batchSize = 12;
  const markets = [];
  // Limit requests to fixtures already verified against Engine Bola.
  for (let index = 0; index < verifiedEvents.length; index += batchSize) {
    const params = new URLSearchParams({ closed: "false", limit: "30" });
    for (const event of verifiedEvents.slice(index, index + batchSize)) {
      params.append("slug", event.slug);
      params.append("slug", `${event.slug}-more-markets`);
    }
    const response = await fetch(`${GAMMA_EVENTS}?${params}`, { signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error(`Polymarket additional markets returned HTTP ${response.status}.`);
    const payload = await response.json();
    if (!Array.isArray(payload.events)) throw new Error("Polymarket returned an invalid event listing.");
    for (const event of payload.events) {
      for (const market of event.markets || []) {
        if (["totals", "btts", "both_teams_to_score"].includes(market.sportsMarketType)) {
          markets.push({ ...market, events: [event] });
        }
      }
    }
  }
  return attachExtraMarkets(verifiedEvents, markets);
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
    ...(event.extra_markets ? {
      extra_markets: Object.fromEntries(Object.entries(event.extra_markets).map(([key, {
        primary_key, secondary_key, ask, bid, feesEnabled, feeSchedule, tick_size,
      }]) => [key, { primary_key, secondary_key, ask, bid, feesEnabled, feeSchedule, tick_size }])),
    } : {}),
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
  return [...bySlug.values()].sort((a, b) => b.kickoff.localeCompare(a.kickoff)).slice(0, MAX_MEMORY)
    .map((row) => {
      const forecast = { ...row.forecast };
      delete forecast.analysis_details;
      delete forecast.standard_filters;
      delete forecast.polymarket;
      return { ...row, forecast };
    });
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
