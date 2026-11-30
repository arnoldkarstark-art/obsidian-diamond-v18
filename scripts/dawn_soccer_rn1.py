#!/usr/bin/env python3
"""Observe RN1 soccer fills and run a standalone paper-only copy account."""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_CEILING
import json
from math import sqrt
from pathlib import Path
import re
from urllib.error import URLError

from dawn_soccer_paper import CENT, MAX_BOOK_AGE, MAX_SPREAD, STARTING_CASH, cash_and_equity, fill_cost, levels, number
from dawn_soccer_report import CLOB_BOOK, GAMMA_MARKETS_KEYSET, fee_rate, get_json, json_array, utc_time


WALLET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea"
TRADES = "https://data-api.polymarket.com/v2/trades"
SOCCER_TAG = 100350
MAX_DELAY = timedelta(minutes=8)
MIN_BEFORE_KICKOFF = timedelta(minutes=5)
MAX_PRICE_INCREASE = Decimal("0.01")
MIN_EDGE = Decimal("0.03")
MAX_ALL_IN = Decimal("0.80")
RISK_CAP = Decimal("0.32")
MIN_TRAIN, MIN_TEST = 40, 20
MIN_WIN_BOUND = Decimal("0.60")
REGULATION = re.compile(r"\bfirst 90 minutes\b[^.]{0,80}\bstoppage time\b", re.I)
CONDITION = re.compile(r"0x[0-9a-f]{64}")
SLUG = re.compile(r"[a-z0-9-]+")


def start_ledger():
    return {"schema_version": 1, "wallet": WALLET, "starting_cash": str(STARTING_CASH),
            "observations": [], "skips": [], "patterns": [], "latest": None}


def latest_buys(now):
    trades, cursor = [], None
    for _ in range(3):
        params = {"user": WALLET, "limit": 1000, "taker_only": "false", "side": "BUY"}
        if cursor:
            params["cursor"] = cursor
        page = get_json(TRADES, **params)
        batch = page["data"]
        for trade in batch:
            ts = trade.get("timestamp")
            if (trade.get("side") != "BUY" or trade.get("proxy_wallet", "").lower() != WALLET or
                    not isinstance(ts, (float, int)) or not now.timestamp() - MAX_DELAY.total_seconds() <= ts <= now.timestamp()):
                continue
            condition = trade.get("condition_id", "")
            token = trade.get("token_id", "")
            price = number(trade.get("price"))
            if (isinstance(condition, str) and CONDITION.fullmatch(condition) and isinstance(token, str) and
                    token.isascii() and token.isdecimal() and price is not None and 0 < price < 1):
                trades.append(trade)
        next_cursor = page.get("pagination", {}).get("next_cursor")
        if not batch or not next_cursor or batch[-1]["timestamp"] < now.timestamp() - MAX_DELAY.total_seconds():
            return sorted(trades, key=lambda t: (t["timestamp"], t["condition_id"], t["token_id"]))
        if next_cursor == cursor:
            break
        cursor = next_cursor
    raise ValueError("RN1 feed window exceeded pagination budget")


def markets_by_condition(conditions, *, open_only, soccer_only=False):
    params = {"closed": "false" if open_only else "any", "limit": 75}
    if open_only or soccer_only:
        params["tag_id"] = SOCCER_TAG
    ids = sorted(set(conditions))
    batches = [ids[i:i + 50] for i in range(0, len(ids), 50)]

    def fetch_batch(batch):
        return get_json(GAMMA_MARKETS_KEYSET, condition_ids=batch, **params)["markets"]

    with ThreadPoolExecutor(max_workers=5) as pool:
        return {market["conditionId"]: market for batch in pool.map(fetch_batch, batches) for market in batch}


def eligible_contract(trade, market, now):
    if market.get("active") is not True or market.get("closed") is not False or market.get("acceptingOrders") is not True:
        return None
    if not REGULATION.search(" ".join(str(market.get("description", "")).split())):
        return None
    outcomes = json_array(market.get("outcomes")) or []
    tokens = json_array(market.get("clobTokenIds")) or []
    family = market.get("sportsMarketType")
    expected = {"Over", "Under"} if family == "totals" else {"Yes", "No"}
    if len(outcomes) != 2 or set(outcomes) != expected or len(tokens) != 2 or trade["token_id"] not in tokens:
        return None
    outcome = outcomes[tokens.index(trade["token_id"])]
    if outcome != trade.get("outcome"):
        return None
    if family == "totals" and str(market.get("line")) in {"2.5", "3.5"}:
        family = f"Totals {market['line']}"
    elif family == "moneyline":
        family = f"1X2 {outcome.upper()}"
    elif family in {"both_teams_to_score", "btts"}:
        family = f"BTTS {outcome.upper()}"
    else:
        return None

    slug = trade.get("event_slug") or ""
    event = next((event for event in (market.get("events") or []) if event.get("slug") == slug), {})
    kickoff = utc_time(event.get("startTime"))
    if (not SLUG.fullmatch(slug) or not kickoff or not event.get("gameId") or event.get("live") or event.get("ended") or
            not MIN_BEFORE_KICKOFF <= kickoff - now <= timedelta(hours=24)):
        return None
    price = number(trade["price"])
    band = "<50¢" if price < Decimal("0.50") else "50–69¢" if price < Decimal("0.70") else "≥70¢"
    return {"game_id": str(event["gameId"]), "slug": slug, "kickoff": kickoff.isoformat(),
            "title": market["question"], "outcome": outcome, "family": family, "pattern": f"{family} · {band}",
            "token_id": trade["token_id"], "condition_id": trade["condition_id"],
            "source_price": str(price), "source_at": datetime.fromtimestamp(trade["timestamp"], timezone.utc).isoformat()}


def executable_quote(signal, market, now):
    token = signal["token_id"]
    book = get_json(CLOB_BOOK, token_id=token)
    stamp = number(book.get("timestamp"))
    minimum = number(book.get("min_order_size"))
    rate = fee_rate(market)
    if (book.get("asset_id") != token or book.get("market") != signal["condition_id"] or
            stamp is None or not minimum or not 0 < minimum <= 10000 or rate is None):
        return None, "Quote atau minimum tidak valid"
    age = now - datetime.fromtimestamp(float(stamp) / 1000, timezone.utc)
    if not -timedelta(seconds=10) <= age <= MAX_BOOK_AGE:
        return None, "Order book kedaluwarsa"
    asks, bids = levels(book, "asks"), levels(book, "bids")
    if not asks or not bids or not 0 <= asks[0][0] - bids[-1][0] <= MAX_SPREAD:
        return None, "Spread atau likuiditas"
    size = int(minimum.to_integral_value(rounding=ROUND_CEILING))
    max_price = Decimal(signal["source_price"]) + MAX_PRICE_INCREASE
    filled = fill_cost([(price, qty) for price, qty in asks if price <= max_price], size, rate)
    if filled is None:
        return None, "Harga naik >1¢ atau kedalaman kurang"
    ask_price = filled[0] / size
    return {"shares": size, "fill_price": str(ask_price), "cost": str(filled[1]),
            "slippage_pp": float((ask_price - Decimal(signal["source_price"])) * 100),
            "observed_at": now.isoformat(), "status": "open", "paper": False}, None


def settle(rows, now):
    pending = [r for r in rows if r["status"] == "open" and utc_time(r["kickoff"]) <= now]
    markets = markets_by_condition((row["condition_id"] for row in pending), open_only=False)
    for row in pending:
        market = markets.get(row["condition_id"], {})
        if market.get("closed") is not True or str(market.get("umaResolutionStatus")).lower() != "resolved":
            continue
        tokens = json_array(market.get("clobTokenIds")) or []
        outcomes = json_array(market.get("outcomes")) or []
        prices = [number(price) for price in (json_array(market.get("outcomePrices")) or [])]
        if (len(tokens) != 2 or len(outcomes) != 2 or len(prices) != 2 or row["token_id"] not in tokens or
                any(price is None or not 0 <= price <= 1 for price in prices) or sum(prices) != 1):
            continue
        index = tokens.index(row["token_id"])
        if outcomes[index] != row["outcome"]:
            continue
        payout = (prices[index] * row["shares"]).quantize(CENT)
        row.update(status="settled", settled_at=now.isoformat(), payout=str(payout),
                   payout_per_share=str(prices[index]), pnl=str(payout - Decimal(row["cost"])))


def outcome_stats(rows):
    count = len(rows)
    if not count:
        return {"count": 0, "wins": 0, "roi_pct": None, "win_lower": None}
    wins = sum(Decimal(row["payout_per_share"]) == 1 for row in rows)
    rate = wins / count
    z = 1.644853626951
    bound = (rate + z*z/(2*count) - z*sqrt(rate*(1-rate)/count + z*z/(4*count*count))) / (1+z*z/count)
    cost = sum(Decimal(row["cost"]) for row in rows)
    roi = sum(Decimal(row["pnl"]) for row in rows) / cost
    return {"count": count, "wins": wins, "roi_pct": round(float(100 * roi), 4), "win_lower": round(max(0, bound), 6)}


def patterns_for(rows):
    groups = defaultdict(list)
    for row in rows:
        if row["status"] == "settled" and Decimal(row["payout_per_share"]) in (0, 1):
            groups[row["pattern"]].append(row)
    result = {}
    for pattern, group in groups.items():
        ordered = sorted(group, key=lambda row: row["observed_at"])
        holdout = ordered[-MIN_TEST:] if len(ordered) >= MIN_TEST else ordered
        cutoff = utc_time(holdout[0]["observed_at"])
        training = [row for row in ordered[:-len(holdout)] if utc_time(row["settled_at"]) <= cutoff]
        train, test = outcome_stats(training), outcome_stats(holdout)
        passed = (train["count"] >= MIN_TRAIN and test["count"] >= MIN_TEST and
                  min(train["roi_pct"], test["roi_pct"]) > 0 and min(train["win_lower"], test["win_lower"]) >= MIN_WIN_BOUND)
        result[pattern] = {"pattern": pattern, "train": train, "test": test, "qualified": passed,
                           "settled": len(ordered)}
    return result


def paper_decision(pattern, row, positions):
    if not pattern or not pattern["qualified"]:
        return "Pola belum lolos validasi"
    lower = Decimal(str(min(pattern["train"]["win_lower"], pattern["test"]["win_lower"])))
    cost = Decimal(row["cost"])
    all_in = cost / row["shares"]
    if all_in > MAX_ALL_IN or lower - all_in < MIN_EDGE:
        return "Edge konservatif setelah fee terlalu kecil"
    if any(position["status"] == "open" for position in positions):
        return "Batas satu posisi aktif"
    cash, equity, _ = cash_and_equity(positions)
    if cost > min(cash, RISK_CAP * equity):
        return "Minimum order melebihi batas risiko"
    row.update(paper=True, paper_win_lower=str(lower), paper_edge_pp=float((lower - all_in) * 100))
    positions.append(row)
    return "PAPER FILL"


def run(ledger, now):
    rows = ledger["observations"]
    reasons = Counter()
    try:
        settle(rows, now)
    except (URLError, ValueError, KeyError, TypeError):
        reasons["Data settlement tidak tersedia"] += 1
    patterns = patterns_for(rows)
    positions = [row for row in rows if row["paper"]]
    try:
        trades = latest_buys(now)
        markets = markets_by_condition((t["condition_id"] for t in trades), open_only=True)
    except (URLError, ValueError, KeyError, TypeError, AttributeError) as error:
        trades, markets = [], {}
        reasons["Feed RN1 atau metadata tidak tersedia"] += 1
        print(f"Public data unavailable: {error}")
    fixture_ids = {row["game_id"] for row in rows}
    attempted = set()
    skips = {row["game_id"]: row for row in ledger["skips"]}
    eligible = 0
    for trade in trades:
        market = markets.get(trade["condition_id"])
        if not market:
            continue
        try:
            signal = eligible_contract(trade, market, now)
        except (ValueError, KeyError, TypeError):
            continue
        if not signal or signal["game_id"] in fixture_ids or signal["game_id"] in attempted:
            continue
        game_id = signal["game_id"]
        attempted.add(game_id)
        eligible += 1
        try:
            quote, reason = executable_quote(signal, market, datetime.now(timezone.utc))
        except (URLError, ValueError, KeyError, TypeError, ArithmeticError):
            quote, reason = None, "Order book tidak tersedia"
        if quote:
            observed_at = utc_time(quote["observed_at"])
            if (utc_time(signal["kickoff"]) - observed_at < MIN_BEFORE_KICKOFF or
                    observed_at - utc_time(signal["source_at"]) > MAX_DELAY):
                quote, reason = None, "Jendela pre-match atau usia sinyal terlewati"
        if not quote:
            reasons[reason] += 1
            skips[game_id] = {**signal, "observed_at": now.isoformat(), "decision": reason, "status": "skipped"}
            continue
        row = {**signal, **quote}
        decision = ("Data settlement tidak tersedia" if reasons["Data settlement tidak tersedia"] else
                    paper_decision(patterns.get(row["pattern"]), row, positions))
        row["decision"] = decision
        if not row["paper"]:
            reasons[decision] += 1
        rows.append(row)
        fixture_ids.add(game_id)
        skips.pop(game_id, None)

    cash, equity, exposure = cash_and_equity(positions)
    ledger["skips"] = sorted(skips.values(), key=lambda row: row["observed_at"])[-120:]
    ledger["patterns"] = sorted(patterns.values(), key=lambda group: (-group["settled"], group["pattern"]))
    ledger["latest"] = {"at": now.isoformat(), "source_fills": len(trades), "eligible_fixtures": eligible,
                        "cash": str(cash), "equity": str(equity), "exposure": str(exposure), "reasons": dict(reasons),
                        "open": sum(row["status"] == "open" for row in positions)}
    return ledger["latest"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger", type=Path, default=Path("data/polymarket_rn1_paper.json"))
    args = parser.parse_args()
    before = args.ledger.read_text(encoding="utf-8") if args.ledger.exists() else ""
    ledger = json.loads(before) if before else start_ledger()
    if ledger["schema_version"] != 1 or ledger["wallet"] != WALLET or Decimal(ledger["starting_cash"]) != STARTING_CASH:
        parser.error("unsupported RN1 paper ledger")
    now = datetime.now(timezone.utc)
    previous = ledger["latest"]
    summary = run(ledger, now)
    print(json.dumps(summary, ensure_ascii=True))
    ledger["latest"] = previous
    if before and ledger == json.loads(before) and previous and now - utc_time(previous["at"]) < timedelta(minutes=30):
        return
    ledger["latest"] = summary
    temp = args.ledger.with_suffix(".tmp")
    temp.write_text(json.dumps(ledger, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    temp.replace(args.ledger)


if __name__ == "__main__":
    main()
