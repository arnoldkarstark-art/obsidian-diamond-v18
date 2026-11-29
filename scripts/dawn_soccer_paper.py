#!/usr/bin/env python3
"""Replay Engine Bola decisions against public Polymarket books with simulated funds."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_CEILING
import json
from pathlib import Path
from urllib.error import URLError

from dawn_soccer_report import (
    CLOB_BOOK, GAMMA_MARKETS_KEYSET, OUTCOMES, backs_injured_team, bookmaker_side, eligible_forecasts, fee_rate, get_json,
    heavy_favorite_divergence, json_array, open_published_markets, opposes_favorite, published_contracts,
    quote_midpoint, sportsbook_confirms, utc_time,
)


STARTING_CASH = Decimal("10")
MIN_EDGE = Decimal("0.04")
MAX_PRICE = Decimal("0.80")
MAX_SPREAD = Decimal("0.06")
MIN_PROBABILITY = Decimal("0.60")
CENT = Decimal("0.01")
NO_LABELS = {"home": "X2", "draw": "12", "away": "1X"}
MAX_BOOK_AGE = timedelta(minutes=2)
ENTRY_CUTOFF = timedelta(minutes=5)
ENTRY_HORIZON = timedelta(hours=2)


def number(value):
    try:
        converted = Decimal(str(value))
        return converted if converted.is_finite() else None
    except InvalidOperation:
        return None


def initial_account():
    return {"schema_version": 1, "starting_cash": str(STARTING_CASH), "positions": [], "runs": []}


def cash_and_equity(positions):
    cash = STARTING_CASH - sum(Decimal(row["cost"]) for row in positions)
    cash += sum(Decimal(row["payout"]) for row in positions if row["status"] == "settled")
    exposure = sum(Decimal(row["cost"]) for row in positions if row["status"] == "open")
    return cash, cash + exposure, exposure


def limits(equity):
    # The first phase allows exchange minimums on paper. Expansion reduces risk per fixture.
    if equity < 25:
        return 1, Decimal("0.32"), Decimal("0.32")
    if equity < 50:
        return 2, Decimal("0.15"), Decimal("0.30")
    return 3, Decimal("0.10"), Decimal("0.30")


def update_settlement(positions, now):
    pending = [row for row in positions if row["status"] == "open" and utc_time(row["kickoff"]) <= now]
    ids = sorted({row["market_id"] for row in pending})
    if not ids:
        return
    response = get_json(GAMMA_MARKETS_KEYSET, id=ids, closed="any", limit=100)
    result = {str(market["id"]): market for market in response["markets"]}
    for row in pending:
        market = result.get(row["market_id"])
        if not market or market.get("closed") is not True or market.get("umaResolutionStatus", "").lower() != "resolved":
            continue
        outcomes = json_array(market.get("outcomes")) or []
        prices = [number(p) for p in (json_array(market.get("outcomePrices")) or [])]
        if len(prices) != 2 or len(outcomes) != 2 or set(outcomes) != {"Yes", "No"}:
            continue
        if any(p is None or not 0 <= p <= 1 for p in prices) or sum(prices) != 1:
            continue
        token_ids = json_array(market.get("clobTokenIds")) or []
        index = outcomes.index(row["side"].title())
        if (len(token_ids) != 2 or token_ids[index] != row["token_id"] or
            market.get("conditionId") != row["condition_id"]):
            continue
        payout = (Decimal(row["shares"]) * prices[index]).quantize(CENT)
        row.update(status="settled", payout=str(payout), payout_per_share=str(prices[index]),
                   pnl=str(payout - Decimal(row["cost"])), settled_at=now.isoformat())


def qualified(row):
    risk = row.get("paper_risk") or {}
    return (row.get("xi_confirmed") is True and row.get("bookmaker_anchored") is True and
            not row.get("vetoed") and risk.get("xg") is True and (risk.get("confidence") or 0) >= 68 and
            risk.get("drift") is False)


def opportunities(row, contracts, probabilities, reasons=None):
    risk = row["paper_risk"]
    favorite = heavy_favorite_divergence(row, contracts, probabilities)
    for outcome in OUTCOMES:
        _, market = contracts[outcome]
        sides = json_array(market.get("outcomes"))
        tokens = json_array(market.get("clobTokenIds"))
        for side in ("YES", "NO"):
            yes = side == "YES"
            if backs_injured_team(risk, outcome, side):
                continue
            if yes and (risk["balanced"] or outcome in risk.get("blocked_yes", []) or
                        (outcome == "away" and risk["fortress"])):
                continue
            if opposes_favorite(favorite, outcome, side):
                if reasons is not None:
                    reasons["Model-Market Divergence Caution"] += 1
                continue
            probability = probabilities[outcome] if yes else 1 - probabilities[outcome]
            if probability < MIN_PROBABILITY:
                continue
            token = tokens[sides.index(side.title())]
            if isinstance(token, str) and token.isascii() and token.isdecimal() and market.get("conditionId"):
                yield row, outcome, side, token, market, probability


def fill_cost(asks, size, rate):
    remainder = Decimal(size)
    amount = Decimal(0)
    fee = Decimal(0)
    for price, available in asks:
        taken = min(remainder, available)
        amount += price * taken
        fee += rate * price * (1 - price) * taken
        remainder -= taken
        if not remainder:
            return amount, (amount + fee).quantize(CENT, rounding=ROUND_CEILING)
    return None


def levels(book, side):
    parsed = [(number(level.get("price")), number(level.get("size"))) for level in book.get(side, [])]
    return sorted((price, amount) for price, amount in parsed
                  if price is not None and amount is not None and 0 < price < 1 and amount > 0)


def price_candidate(candidate, available, equity):
    row, outcome, side, token, market, probability = candidate
    fatigue = row["paper_risk"].get("fatigue") is True
    full_budget = available
    if fatigue:
        available = min(available, equity * limits(equity)[1] / 2)
    try:
        book = get_json(CLOB_BOOK, token_id=token)
        rate = fee_rate(market)
        minimum = number(book.get("min_order_size"))
        stamp = number(book.get("timestamp"))
        if (book.get("asset_id") != token or book.get("market") != market["conditionId"] or
            rate is None or minimum is None or minimum <= 0 or stamp is None):
            return None, "Quote metadata unavailable"
        age = datetime.now(timezone.utc) - datetime.fromtimestamp(float(stamp) / 1000, timezone.utc)
        if not -timedelta(seconds=5) <= age <= MAX_BOOK_AGE:
            return None, "Stale order book"
        asks, bids = levels(book, "asks"), levels(book, "bids")
        if not asks or not bids or not 0 <= asks[0][0] - bids[-1][0] <= MAX_SPREAD:
            return None, "Spread or liquidity"
        minimum = int(minimum.to_integral_value(rounding=ROUND_CEILING))
        quote = fill_cost(asks, minimum, rate)
        if quote is None:
            return None, "Insufficient depth"
        if quote[1] > available:
            if fatigue and quote[1] <= full_budget:
                return None, "Minimum order exceeds fatigue-adjusted cap"
            return None, "Minimum order exceeds risk limit"
        unit_price = quote[1] / minimum
        edge = probability - unit_price
        if edge < MIN_EDGE or unit_price > MAX_PRICE:
            return None, "After-fee edge too small"
        target = min(available, max(quote[1], equity * edge / (1 - unit_price) / 4))
        size = minimum
        lo, hi = minimum + 1, int(target / asks[0][0])
        while lo <= hi:
            mid = (lo + hi) // 2
            larger = fill_cost(asks, mid, rate)
            if larger and larger[1] <= target and larger[1] / mid <= min(MAX_PRICE, probability - MIN_EDGE):
                size, quote, lo = mid, larger, mid + 1
            else:
                hi = mid - 1
        bookmaker = bookmaker_side(row, outcome, side)
        midpoint = quote_midpoint(market, side)
        return {
            "market_id": str(market["id"]), "condition_id": market["conditionId"], "token_id": token,
            "match_id": row["match_id"], "slug": row["polymarket"]["slug"],
            "home": row["home"], "away": row["away"], "league": row["league"],
            "kickoff": row["kickoff_utc"], "forecast_at": row["generated_at"],
            "side": side, "outcome": outcome, "status": "open",
            "label": outcome.title() if side == "YES" else NO_LABELS[outcome],
            "shares": size, "minimum_shares": minimum, "cost": str(quote[1]),
            "fatigue_haircut": fatigue,
            "fill_price": str(quote[0] / size), "probability": str(probability),
            "edge_pp": str((probability - quote[1] / size) * 100),
            "bookmaker_prob": str(bookmaker) if bookmaker is not None else None,
            "market_midpoint": str(midpoint) if midpoint is not None else None,
            "cross_market_confirmed": sportsbook_confirms(bookmaker, probability, midpoint, quote[1] / size),
        }, None
    except (URLError, ValueError, TypeError, InvalidOperation, OverflowError, KeyError, IndexError):
        return None, "Order book unavailable"


def run(payload, account, now):
    positions = account["positions"]
    reasons = Counter()
    try:
        update_settlement(positions, now)
    except (URLError, ValueError, KeyError, TypeError):
        reasons["Settlement feed unavailable"] += 1
    cash, equity, exposure = cash_and_equity(positions)
    slots, fraction, total_fraction = limits(equity)
    remaining = slots - sum(row["status"] == "open" for row in positions)
    candidates = []
    checked = 0
    known_ids = {row["match_id"] for row in positions}
    known_slugs = {row["slug"] for row in positions}
    paper_feed = {**payload, "forecasts": [
        {**row, "probabilities": (row.get("paper_risk") or {}).get("probabilities") or row["probabilities"]}
        for row in payload["forecasts"]
    ]}
    for row, kickoff, probabilities in eligible_forecasts(paper_feed, now):
        if not row.get("polymarket") or not ENTRY_CUTOFF <= kickoff - now <= ENTRY_HORIZON:
            continue
        checked += 1
        if row["match_id"] in known_ids or row["polymarket"]["slug"] in known_slugs:
            reasons["Fixture already recorded"] += 1
        elif not qualified(row) or not row["paper_risk"].get("probabilities"):
            reasons["Tier A requirements unmet"] += 1
        else:
            candidates.append((row, kickoff, probabilities))
    if remaining <= 0:
        reasons["Open position limit"] += 1
    elif cash <= 0 or equity * total_fraction <= exposure:
        reasons["No available risk budget"] += 1
    elif candidates and not reasons["Settlement feed unavailable"]:
        try:
            market_index = open_published_markets(candidates)
        except (URLError, ValueError, KeyError, TypeError):
            reasons["Market data unavailable"] += 1
            market_index = {}
        plays = []
        for row, kickoff, probabilities in candidates:
            slug, contracts = published_contracts(market_index, row, kickoff)
            if slug:
                eligible = list(opportunities(row, contracts, probabilities, reasons))
                if not eligible:
                    reasons["No side passes the probability and direction filters"] += 1
                plays.extend(eligible)
            else:
                reasons["Contract unavailable"] += 1
        plays.sort(key=lambda item: item[-1], reverse=True)
        available = min(cash, equity * fraction, equity * total_fraction - exposure)
        initial_available = available
        initial_equity = equity
        with ThreadPoolExecutor(max_workers=8) as pool:
            priced = pool.map(lambda play: price_candidate(play, initial_available, initial_equity), plays)
            for play, (position, reason) in zip(plays, priced):
                if position is None:
                    reasons[reason] += 1
                    continue
                if (position["match_id"] in known_ids or position["slug"] in known_slugs or
                    utc_time(position["kickoff"]) - datetime.now(timezone.utc) < ENTRY_CUTOFF):
                    continue
                if Decimal(position["cost"]) > available:
                    position, reason = price_candidate(play, available, equity)
                    if position is None:
                        reasons[reason] += 1
                        continue
                    if utc_time(position["kickoff"]) - datetime.now(timezone.utc) < ENTRY_CUTOFF:
                        continue
                position["opened_at"] = datetime.now(timezone.utc).isoformat()
                position["equity_at_entry"] = str(equity)
                positions.append(position)
                known_ids.add(position["match_id"])
                known_slugs.add(position["slug"])
                remaining -= 1
                cash, equity, exposure = cash_and_equity(positions)
                available = min(cash, equity * fraction, equity * total_fraction - exposure)
                if remaining <= 0:
                    break
    cash, equity, exposure = cash_and_equity(positions)
    summary = {"at": now.isoformat(), "cash": str(cash), "equity": str(equity), "exposure": str(exposure),
               "checked": checked, "qualified_fixtures": len(candidates), "reasons": dict(reasons.most_common()),
               "max_positions": slots}
    account["runs"] = [summary, *account["runs"]][:100]
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--feed-file", type=Path, default=Path("data/polymarket_soccer.json"))
    parser.add_argument("--ledger", type=Path, default=Path("data/polymarket_paper.json"))
    args = parser.parse_args()
    payload = json.loads(args.feed_file.read_text(encoding="utf-8"))
    account = json.loads(args.ledger.read_text(encoding="utf-8")) if args.ledger.exists() else initial_account()
    if account["schema_version"] != 1 or Decimal(account["starting_cash"]) != STARTING_CASH:
        parser.error("unsupported paper ledger")
    summary = run(payload, account, datetime.now(timezone.utc))
    temporary = args.ledger.with_suffix(".tmp")
    temporary.write_text(json.dumps(account, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    temporary.replace(args.ledger)
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
