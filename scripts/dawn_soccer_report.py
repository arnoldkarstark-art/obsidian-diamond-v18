#!/usr/bin/env python3
"""Compare EngineBola's pre-match soccer forecasts with public Polymarket quotes."""

import argparse
import json
import re
import unicodedata
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


FEED_URL = "https://enginebola.web.id/data/dawn_soccer.json"
GAMMA_MARKETS = "https://gamma-api.polymarket.com/markets"
CLOB_BOOK = "https://clob.polymarket.com/book"
SOCCER_TAG = 100350
OUTCOMES = ("home", "draw", "away")
QUOTE_SHARES = Decimal(10)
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
}


def get_json(url, **query):
    if query:
        url = f"{url}?{urlencode(query)}"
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
    club_designators = {"fc", "afc", "cf", "sc", "fk", "ac", "rc", "rcd", "ssc"}
    while parts and parts[0] in club_designators:
        parts.pop(0)
    while parts and parts[-1] in club_designators:
        parts.pop()
    return " ".join(parts)


def league_key(value, country_code=""):
    league = re.sub(r"(?: 20\d{2}){1,2}$", "", normalized(value))
    if league == "serie a" and country_code.upper() in {"BR", "BRA"}:
        return "brazil serie a"
    return LEAGUE_ALIASES.get(league, league)


def matches_fixture(event, forecast, kickoff):
    parts = re.split(r"\s+vs\.?\s+", event.get("title") or "", flags=re.IGNORECASE)
    event_start = utc_time(event.get("startTime"))
    competition = league_key(event.get("seriesSlug"))
    return (
        len(parts) == 2
        and event_start is not None
        and abs(event_start - kickoff) <= KICKOFF_TOLERANCE
        and bool(competition)
        and competition == league_key(forecast["league"], forecast.get("country_code") or "")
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


def print_report(payload, now):
    forecasts = eligible_forecasts(payload, now)
    active_kickoffs = [kickoff for row, kickoff, _ in forecasts if not row.get("vetoed")]
    print(f"EngineBola soccer | {now.isoformat(timespec='seconds')} | {QUOTE_SHARES} shares per simulated quote")
    if not forecasts:
        print("No fresh upcoming forecasts available.")
        return
    markets = open_moneylines(active_kickoffs) if active_kickoffs else {}
    for row, kickoff, probabilities in sorted(forecasts, key=lambda item: item[1]):
        fixture = f"{row['home']} vs. {row['away']} ({row['league']}, {kickoff:%Y-%m-%d %H:%M UTC})"
        if row.get("vetoed"):
            print(f"{fixture} | SKIP: EngineBola veto")
            continue
        slug, result = match_contracts(markets, row, kickoff)
        if not slug:
            print(f"{fixture} | SKIP: {result}")
            continue
        flags = "confirmed lineups" if row.get("xi_confirmed") else "pre-lineup forecast"
        if row.get("bookmaker_anchored"):
            flags += ", bookmaker-anchored model"
        print(f"{fixture} | {flags} | https://polymarket.com/event/{slug}")
        for outcome, probability in probabilities.items():
            token, market = result[outcome]
            try:
                price, all_in = simulated_quote(token, market)
            except (URLError, ValueError, TypeError, InvalidOperation, KeyError) as error:
                print(f"  {outcome:<4} model {probability:.1%} | SKIP quote: {error}")
                continue
            quote = f"estimated fill {price * 100:.2f}¢"
            if all_in is None:
                print(f"  {outcome:<4} model {probability:.1%} | {quote} | fee estimate unavailable")
            else:
                gap = (probability - all_in) * 100
                print(f"  {outcome:<4} model {probability:.1%} | {quote} | all-in {all_in * 100:.2f}¢ | gap {gap:+.2f} pp")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--feed-file", type=Path, help="Read a local copy of the EngineBola forecast JSON.")
    args = parser.parse_args()
    try:
        if args.feed_file:
            payload = json.loads(args.feed_file.read_text(encoding="utf-8"))
        else:
            payload = get_json(FEED_URL)
        print_report(payload, datetime.now(timezone.utc))
    except HTTPError as error:
        if error.url == FEED_URL and error.code == 404:
            parser.exit(1, "The feed will be available after the updated EngineBola job publishes it.\n")
        parser.exit(1, f"Could not load report data: HTTP {error.code}.\n")
    except (OSError, ValueError) as error:
        parser.exit(1, f"Could not generate the report: {error}\n")


if __name__ == "__main__":
    main()
