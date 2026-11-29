#!/usr/bin/env python3
"""Compare EngineBola's pre-match soccer forecasts with public Polymarket quotes."""

import argparse
import json
import re
import unicodedata
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


FEED_URL = "https://raw.githubusercontent.com/arnoldkarstark-art/obsidian-diamond-v18/main/data/polymarket_soccer.json"
GAMMA_MARKETS = "https://gamma-api.polymarket.com/markets"
GAMMA_MARKETS_KEYSET = f"{GAMMA_MARKETS}/keyset"
CLOB_BOOK = "https://clob.polymarket.com/book"
SOCCER_TAG = 100350
OUTCOMES = ("home", "draw", "away")
QUOTE_SHARES = Decimal(10)
PAPER_MIN_EDGE = Decimal("0.04")
MAX_FORECAST_AGE = timedelta(hours=24)
KICKOFF_TOLERANCE = timedelta(minutes=5)
PAGE_SIZE = 100
MAX_PAGES = 25

LEAGUE_ALIASES = {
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
    "europa league": "uefa europa league", "conference league": "uefa conference league",
    "uefa europa conference league": "uefa conference league", "dutch eredivisie": "eredivisie",
    "primeira liga": "liga portugal", "liga portugal betclic": "liga portugal",
    "turkish super lig": "super lig", "turkey super lig": "super lig",
    "belgian first division a": "belgian pro league", "jupiler pro league": "belgian pro league",
    "mls": "major league soccer", "saudi professional league": "saudi pro league",
    "roshn saudi league": "saudi pro league", "mexican liga mx": "liga mx",
    "scottish premier league": "scottish premiership",
}
TEAM_ALIASES = {
    "persita tangerang": "persita", "man utd": "manchester united", "man city": "manchester city",
    "spurs": "tottenham hotspur", "wolves": "wolverhampton wanderers", "psg": "paris saint germain",
    "inter": "inter milan", "athletic club": "athletic bilbao", "real betis": "betis",
}
CLUB_DESIGNATORS = set("sv vfb vfl tsg rb fsv ud cd sd ca as ss sk bk if nk sl gd fk ac fc afc cf sc rc rcd ssc".split())
NO_LABELS = {"home": "X2", "draw": "12", "away": "1X"}


def get_json(url, **query):
    if query:
        url = f"{url}?{urlencode(query, doseq=True)}"
    request = Request(url, headers={
        "Accept": "application/json",
        "User-Agent": "EngineBola-Dawn-Soccer-Report/1.0",
    })
    with urlopen(request, timeout=15) as response:
        return json.load(response)


def utc_time(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed.astimezone(timezone.utc) if parsed.tzinfo else None


def normalized(value):
    value = str(value or "").casefold().replace("&", " and ")
    ascii_text = unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode()
    return " ".join(re.findall(r"[a-z0-9]+", ascii_text))


def team_key(value):
    parts = normalized(value).split()
    while parts and parts[0] in CLUB_DESIGNATORS:
        parts.pop(0)
    while parts and parts[-1] in CLUB_DESIGNATORS:
        parts.pop()
    team = " ".join(parts)
    return TEAM_ALIASES.get(team, team)


def league_key(value, country_code=""):
    league = re.sub(r"(?: 20\d{2}){1,2}$", "", normalized(value))
    if league == "serie a" and country_code.upper() in {"BR", "BRA"}:
        return "brazil serie a"
    if league == "super league" and country_code.upper() in {"ID", "IDN"}:
        return "indonesia liga 1"
    return LEAGUE_ALIASES.get(league, league)


def matches_fixture(event, forecast, kickoff):
    parts = re.split(r"\s+vs\.?\s+", event.get("title") or "", flags=re.IGNORECASE)
    event_start = utc_time(event.get("startTime"))
    competitions = {league_key(event.get("seriesSlug"))}
    competitions.update(league_key(series.get("title")) for series in event.get("series") or [])
    competitions.discard("")
    return (
        len(parts) == 2
        and event_start is not None
        and abs(event_start - kickoff) <= KICKOFF_TOLERANCE
        and league_key(forecast["league"], forecast.get("country_code") or "") in competitions
        and team_key(parts[0]) == team_key(forecast["home"])
        and team_key(parts[1]) == team_key(forecast["away"])
    )


def open_moneylines(kickoffs):
    start = (min(kickoffs) - KICKOFF_TOLERANCE).replace(hour=0, minute=0, second=0, microsecond=0)
    end = (max(kickoffs) + KICKOFF_TOLERANCE).replace(hour=0, minute=0, second=0, microsecond=0)
    end += timedelta(days=1)
    by_event = defaultdict(list)
    for page in range(MAX_PAGES):
        markets = get_json(
            GAMMA_MARKETS,
            tag_id=SOCCER_TAG,
            sports_market_types="moneyline",
            closed="false",
            end_date_min=start.isoformat(),
            end_date_max=end.isoformat(),
            order="id",
            ascending="true",
            limit=PAGE_SIZE,
            offset=page * PAGE_SIZE,
        )
        if not isinstance(markets, list):
            raise ValueError("Polymarket returned an unexpected market response.")
        for market in markets:
            if (market.get("sportsMarketType") != "moneyline" or
                market.get("active") is not True or market.get("closed") is not False or
                market.get("acceptingOrders") is not True):
                continue
            for event in market.get("events") or []:
                if event.get("slug"):
                    by_event[event["slug"]].append((event, market))
        if len(markets) < PAGE_SIZE:
            return by_event
    raise ValueError("The soccer market lookup reached its page limit before finishing.")


def json_array(value):
    return json.loads(value) if isinstance(value, str) else value


def published_market_ids(row):
    market_ids = (row.get("polymarket") or {}).get("market_ids") or {}
    if set(market_ids) != set(OUTCOMES):
        return {}
    return market_ids if all(isinstance(value, str) and value.isascii() and value.isdecimal()
                             for value in market_ids.values()) else {}


def open_published_markets(forecasts):
    ids = sorted({value for row, _, _ in forecasts for value in published_market_ids(row).values()})
    markets_by_id = {}
    for i in range(0, len(ids), 90):
        payload = get_json(GAMMA_MARKETS_KEYSET, id=ids[i:i + 90], closed="false", limit=100)
        if not isinstance(payload.get("markets"), list):
            raise ValueError("Polymarket returned an unexpected market response.")
        for market in payload["markets"]:
            if (market.get("active") is True and market.get("closed") is False and
                market.get("acceptingOrders") is True and market.get("sportsMarketType") == "moneyline"):
                markets_by_id[market["id"]] = market
    return markets_by_id


def published_contracts(markets_by_id, row, kickoff):
    slug = row["polymarket"].get("slug")
    market_ids = published_market_ids(row)
    if not slug or not market_ids:
        return None, "incomplete published contract IDs"
    pairs = [
        (event, market) for market_id in market_ids.values() if (market := markets_by_id.get(market_id))
        for event in market.get("events") or [] if event.get("slug") == slug
    ]
    matched_slug, result = match_contracts({slug: pairs} if pairs else {}, row, kickoff)
    if matched_slug and any(result[outcome][1]["id"] != market_ids[outcome] for outcome in OUTCOMES):
        return None, "current contracts differ from the published fixture"
    return matched_slug, result


def match_contracts(market_groups, forecast, kickoff):
    candidates = [
        (slug, event_markets) for slug, event_markets in market_groups.items()
        if matches_fixture(event_markets[0][0], forecast, kickoff)
    ]
    if len(candidates) != 1:
        reason = "no exact soccer fixture" if not candidates else "ambiguous soccer fixture"
        return None, reason

    slug, event_markets = candidates[0]
    contracts = {}
    teams = {team_key(forecast["home"]): "home", team_key(forecast["away"]): "away"}
    for _, market in event_markets:
        rules = " ".join(str(market.get("description") or "").lower().split())
        if not re.search(r"\bfirst 90 minutes\b[^.]{0,80}\bstoppage time\b", rules):
            continue
        question = str(market.get("question") or "").strip()
        group = str(market.get("groupItemTitle") or "").strip()
        if group.casefold().startswith("draw") and question.casefold().endswith("end in a draw?"):
            outcome = "draw"
        else:
            win = re.fullmatch(r"Will (.+) win on \d{4}-\d{2}-\d{2}\?", question, re.IGNORECASE)
            outcome = teams.get(team_key(group))
            if not win or team_key(win[1]) != team_key(group):
                continue
        if not outcome:
            continue
        try:
            outcomes = json_array(market.get("outcomes"))
            tokens = json_array(market.get("clobTokenIds"))
            if sorted(outcomes) != ["No", "Yes"] or len(tokens) != 2:
                continue
            token = tokens[outcomes.index("Yes")]
            if not isinstance(token, str) or not token.isascii() or not token.isdecimal():
                continue
        except (TypeError, ValueError):
            continue
        if outcome in contracts and contracts[outcome][0] != token:
            return None, "ambiguous same-outcome contract"
        contracts[outcome] = (token, market)

    if set(contracts) != set(OUTCOMES):
        return None, "complete regulation-time home/draw/away contracts unavailable"
    return slug, contracts


def fee_rate(market):
    if market.get("feesEnabled") is False:
        return Decimal(0)
    schedule = market.get("feeSchedule") or {}
    if market.get("feesEnabled") is not True or schedule.get("exponent") != 1:
        return None
    rate = Decimal(str(schedule.get("rate", "NaN")))
    return rate if rate.is_finite() and 0 <= rate <= 1 else None


def simulated_quote(token, market):
    book = get_json(CLOB_BOOK, token_id=token)
    if book.get("asset_id") != token:
        raise ValueError("order book does not match the outcome")
    if market.get("conditionId") and book.get("market") != market["conditionId"]:
        raise ValueError("order book does not match the condition")

    asks = []
    for level in book.get("asks") or []:
        price = Decimal(level["price"])
        size = Decimal(level["size"])
        if price.is_finite() and size.is_finite() and 0 < price <= 1 and size > 0:
            asks.append((price, size))

    rate = fee_rate(market)
    remaining = QUOTE_SHARES
    cost = fee = Decimal(0)
    for price, available in sorted(asks):
        shares = min(available, remaining)
        cost += shares * price
        if rate is not None:
            fee += shares * rate * price * (1 - price)
        remaining -= shares
        if remaining == 0:
            return cost / QUOTE_SHARES, (cost + fee) / QUOTE_SHARES if rate is not None else None
    raise ValueError(f"fewer than {QUOTE_SHARES} shares available at the recorded asks")


def eligible_forecasts(payload, now):
    if payload.get("schema_version") != 1 or not isinstance(payload.get("forecasts"), list):
        raise ValueError("EngineBola returned an unsupported forecast feed.")
    forecasts = []
    for row in payload["forecasts"]:
        if not isinstance(row, dict) or not all(row.get(field) for field in ("match_id", "league", "home", "away")):
            continue
        kickoff = utc_time(row.get("kickoff_utc"))
        generated = utc_time(row.get("generated_at"))
        if (kickoff is None or kickoff <= now or generated is None or
            not timedelta(0) <= now - generated <= MAX_FORECAST_AGE):
            continue
        probabilities = row.get("probabilities")
        if not isinstance(probabilities, dict) or set(probabilities) != set(OUTCOMES):
            continue
        try:
            values = {key: Decimal(str(value)) for key, value in probabilities.items()}
        except InvalidOperation:
            continue
        if any(not value.is_finite() or not 0 <= value <= 1 for value in values.values()):
            continue
        if abs(sum(values.values()) - 1) > Decimal("0.000001"):
            continue
        forecasts.append((row, kickoff, values))
    return forecasts


def quote_midpoint(market, side="YES"):
    try:
        first = json_array(market.get("outcomes"))[0]
        ask, bid = (Decimal(str(market.get(key))) for key in ("bestAsk", "bestBid"))
        if first not in ("Yes", "No") or not ask.is_finite() or not bid.is_finite() or not 0 < bid <= ask < 1:
            return None
    except (InvalidOperation, IndexError, TypeError, ValueError):
        return None
    midpoint = (ask + bid) / 2
    return midpoint if first.upper() == side else 1 - midpoint


def market_probabilities(contracts):
    midpoints = {outcome: quote_midpoint(market) for outcome, (_, market) in contracts.items()}
    if any(value is None for value in midpoints.values()):
        return None
    total = sum(midpoints.values())
    return {outcome: midpoint / total for outcome, midpoint in midpoints.items()}


def bookmaker_side(row, outcome, side="YES"):
    book = row.get("bookmaker_1x2")
    if not isinstance(book, dict):
        return None
    try:
        fair = Decimal(str(book.get(outcome)))
        if not fair.is_finite() or not 0 <= fair <= 1:
            return None
    except InvalidOperation:
        return None
    return fair if side == "YES" else 1 - fair


def heavy_favorite_divergence(row, contracts, probabilities):
    for outcome in ("home", "away"):
        _, market = contracts[outcome]
        mid = quote_midpoint(market)
        book = bookmaker_side(row, outcome)
        if mid is None or book is None or mid < Decimal("0.72"):
            continue
        try:
            liquidity = Decimal(str(market.get("liquidityNum") or market.get("liquidity")))
            if not liquidity.is_finite() or liquidity < 50000:
                continue
        except InvalidOperation:
            continue
        if abs(book - mid) <= Decimal("0.06") and mid - probabilities[outcome] >= Decimal("0.12"):
            return outcome
    return None


def opposes_favorite(favorite, outcome, side):
    return favorite is not None and (outcome != favorite if side == "YES" else outcome == favorite)


def sportsbook_confirms(book, model, midpoint, all_in):
    return book is not None and (book > all_in or midpoint is not None and
                                  book > midpoint and model > midpoint and abs(book - model) <= Decimal("0.03"))


def polled_quotes(contracts, sides):
    def one(outcome, side):
        token, market = contracts[outcome]
        try:
            if side == "NO":
                tokens = json_array(market["clobTokenIds"])
                token = tokens[json_array(market["outcomes"]).index("No")]
                if not isinstance(token, str) or not token.isascii() or not token.isdecimal():
                    raise ValueError("invalid NO token")
            return simulated_quote(token, market)
        except (URLError, ValueError, TypeError, InvalidOperation, KeyError, IndexError) as error:
            return str(error)

    jobs = [(outcome, side) for outcome in OUTCOMES for side in sides]
    with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
        work = {job: pool.submit(one, *job) for job in jobs}
        return {job: task.result() for job, task in work.items()}


def backs_injured_team(risk, outcome, side):
    if outcome == "draw":
        return False
    team = outcome if side == "YES" else ("away" if outcome == "home" else "home")
    # Legacy global flags have no team attribution.
    legacy = bool(risk.get("injury_shock", risk.get("star_shock")))
    return risk.get(f"{team}_injury_shock", legacy) is True


def blocked_side(row, outcome, side):
    if backs_injured_team(row.get("paper_risk") or row, outcome, side):
        return True
    if side == "NO":
        return outcome == "away" and row.get("drift_trap")
    return (row.get("balanced_1x2_veto") or row.get("drift_trap") or
            (outcome == "away" and row.get("foundation_home_fortress")))


def print_report(payload, now, minimum_edge=PAPER_MIN_EDGE):
    forecasts = eligible_forecasts(payload, now)
    active_kickoffs = [kickoff for row, kickoff, _ in forecasts
                       if not row.get("vetoed") and not row.get("polymarket")]
    print(f"EngineBola soccer | {now.isoformat(timespec='seconds')} | {QUOTE_SHARES} shares per simulated quote")
    if not forecasts:
        print("No fresh upcoming forecasts available.")
        return
    markets = open_moneylines(active_kickoffs) if active_kickoffs else {}
    published = open_published_markets(forecasts)
    for row, kickoff, probabilities in sorted(forecasts, key=lambda item: item[1]):
        fixture = f"{row['home']} vs. {row['away']} ({row['league']}, {kickoff:%Y-%m-%d %H:%M UTC})"
        if row.get("vetoed"):
            print(f"{fixture} | SKIP: EngineBola veto")
            continue
        if row.get("polymarket"):
            slug, result = published_contracts(published, row, kickoff)
        else:
            slug, result = match_contracts(markets, row, kickoff)
        if not slug:
            print(f"{fixture} | SKIP: {result}")
            continue
        flags = "confirmed lineups" if row.get("xi_confirmed") else "pre-lineup forecast"
        if row.get("bookmaker_anchored"):
            flags += ", bookmaker-anchored model"
        print(f"{fixture} | {flags} | https://polymarket.com/event/{slug}")
        modern = isinstance(row.get("raw_probabilities"), dict)
        thin = modern and (row.get("has_xg_data") is not True or row.get("bookmaker_anchored") is not True)
        market = market_probabilities(result) if thin else None
        favorite = heavy_favorite_divergence(row, result, probabilities)
        quotes = polled_quotes(result, ("YES", "NO") if modern else ("YES",))
        candidates = []
        for (outcome, side), quote_result in quotes.items():
            label = f"{side} {outcome}" if side == "YES" else f"NO {outcome} (DC {NO_LABELS[outcome]})"
            if isinstance(quote_result, str):
                print(f"  {label} | SKIP quote: {quote_result}")
                continue
            price, all_in = quote_result
            quote = f"estimated fill {price * 100:.2f}¢"
            if all_in is None or not 0 < all_in < 1:
                print(f"  {label} | {quote} | fee or all-in price unavailable")
                continue
            if thin and market is None:
                print(f"  {label} | {quote} | PASS: no valid midpoint benchmark for thin-data adjustment")
                continue
            effective = probabilities[outcome]
            if thin:
                effective = effective * Decimal("0.7") + market[outcome] * Decimal("0.3")
            probability = effective if side == "YES" else 1 - effective
            gap = probability - all_in
            blocked = blocked_side(row, outcome, side)
            divergence = opposes_favorite(favorite, outcome, side)
            _, contract = result[outcome]
            sportsbook = bookmaker_side(row, outcome, side)
            mid = quote_midpoint(contract, side)
            raw_model = probabilities[outcome] if side == "YES" else 1 - probabilities[outcome]
            confirmed = sportsbook_confirms(sportsbook, raw_model, mid, all_in)
            notes = []
            if blocked:
                notes.append("Standard veto")
            if divergence:
                notes.append("Model-Market Divergence Caution")
            if confirmed:
                notes.append("Cross-market confirmed")
            suffix = "".join(f" | {note}" for note in notes)
            print(f"  {label} | model {probability:.1%} | {quote} | all-in {all_in * 100:.2f}¢ | gap {gap * 100:+.2f} pp{suffix}")
            if not blocked and not divergence and gap >= minimum_edge:
                high = (modern and row.get("xi_confirmed") and not thin and not row.get("drift_trap")
                        and not row.get("fatigue_flagged")
                        and (row.get("data_confidence") or 0) >= 68 and all_in <= Decimal("0.80"))
                candidates.append((bool(high), gap, label))
        if candidates:
            high, edge, label = max(candidates, key=lambda candidate: candidate[:2])
            tier = f" | Tier {'A' if high else 'B'}" if modern else ""
            print(f"  PAPER CANDIDATE {label} | after-fee gap {edge * 100:+.2f} pp{tier}")
        else:
            print(f"  PASS | no verified quote reaches the {minimum_edge * 100:g} pp paper threshold")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--feed-file", type=Path, help="Read a local copy of the EngineBola forecast JSON.")
    parser.add_argument("--min-edge-pp", type=Decimal, default=PAPER_MIN_EDGE * 100,
                        help="Minimum after-fee gap for paper candidates in percentage points (default: 4).")
    args = parser.parse_args()
    try:
        if args.feed_file:
            payload = json.loads(args.feed_file.read_text(encoding="utf-8"))
        else:
            payload = get_json(FEED_URL)
        if not args.min_edge_pp.is_finite() or not 0 < args.min_edge_pp <= 100:
            parser.error("--min-edge-pp must be greater than 0 and at most 100")
        print_report(payload, datetime.now(timezone.utc), args.min_edge_pp / 100)
    except HTTPError as error:
        if error.url == FEED_URL and error.code == 404:
            parser.exit(1, "The feed will be available after the updated EngineBola job publishes it.\n")
        parser.exit(1, f"Could not load report data: HTTP {error.code}.\n")
    except (OSError, ValueError) as error:
        parser.exit(1, f"Could not generate the report: {error}\n")


if __name__ == "__main__":
    main()
