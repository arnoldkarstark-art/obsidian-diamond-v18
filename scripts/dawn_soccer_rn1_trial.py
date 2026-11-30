#!/usr/bin/env python3
"""Replay $10 on each observed RN1 soccer buy and measure executable copies."""

import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_DOWN, ROUND_UP
from hashlib import sha256
import json
from pathlib import Path

from dawn_soccer_paper import CENT, MAX_BOOK_AGE, levels, number
from dawn_soccer_report import CLOB_BOOK, fee_rate, get_json, json_array, utc_time
from dawn_soccer_rn1 import CONDITION, MAX_DELAY, SLUG, TRADES, WALLET, markets_by_condition


BUDGET = Decimal("10")
DAY_SECONDS = 86_400
KEEP_DAYS = 7
PUBLIC_DATA_DELAY = 90
GAME_PHASES = ("Pra-kickoff >60m", "Pra-kickoff ≤60m", "Setelah kickoff")
ZERO = Decimal(0)


def initial_ledger():
    return {"schema_version": 1, "wallet": WALLET, "stake_per_fill": str(BUDGET), "first_timestamp": None,
            "through": None, "initial_sample_truncated": False, "groups": {}, "recent": [], "report": None}


def epoch(value):
    text = str(value)
    return datetime.fromtimestamp(int(text), timezone.utc) if text.isdecimal() and len(text) == 10 else None


def read_window(start, end, *, page_limit=16):
    args = dict(user=WALLET, start=start, end=end, side="BUY", taker_only="false", limit=1000)
    trades = []
    for _ in range(page_limit):
        page = get_json(TRADES, **args)
        trades.extend(page["data"])
        cursor = page.get("pagination", {}).get("next_cursor")
        if not cursor:
            return trades, True
        if cursor == args.get("cursor"):
            raise ValueError("RN1 trade cursor repeated")
        args["cursor"] = cursor
    return trades, False


def get_window(state, now):
    end = int(now.timestamp()) - PUBLIC_DATA_DELAY
    last = state["through"]
    if last is None:
        start = end - DAY_SECONDS + 1
        trades, complete = read_window(start, end)
        if not complete:
            # Keep only completely covered timestamp seconds at the sample boundary.
            start = min(trade["timestamp"] for trade in trades) + 1
            state["initial_sample_truncated"] = True
        state["first_timestamp"] = start
    else:
        start = last + 1
        if start > end:
            return [], last, 0
        end = min(end, start + 3599)
        trades, complete = read_window(start, end)
        while not complete and end > start:
            end = (start + end) // 2
            trades, complete = read_window(start, end)
        if not complete:
            raise ValueError("One timestamp exceeds the RN1 scan capacity")
    trades = [trade for trade in trades if start <= trade["timestamp"] <= end and
              trade.get("proxy_wallet", "").lower() == WALLET and trade.get("side") == "BUY"]
    return sorted(trades, key=lambda trade: trade["timestamp"]), end, len(trades)


def exact_outcome(market, token_id, outcome):
    outcomes = json_array(market.get("outcomes")) or []
    tokens = json_array(market.get("clobTokenIds")) or []
    if len(tokens) != len(outcomes) or token_id not in tokens:
        return None
    index = tokens.index(token_id)
    return index if outcomes[index] == outcome else None


def normalize_fill(trade, market):
    token = trade.get("token_id")
    slug = trade.get("event_slug") or ""
    price = number(trade.get("price"))
    time = epoch(trade["timestamp"])
    if (not isinstance(token, str) or not token.isascii() or not token.isdecimal() or not SLUG.fullmatch(slug) or
            price is None or not 0 < price < 1 or time is None or exact_outcome(market, token, trade.get("outcome")) is None):
        return None
    event = next((item for item in (market.get("events") or []) if item.get("slug") == slug), {})
    kickoff = utc_time(event.get("startTime")) or utc_time(market.get("gameStartTime"))
    if not kickoff or not event.get("gameId"):
        return None
    difference = kickoff - time
    phase = GAME_PHASES[0] if difference > timedelta(hours=1) else GAME_PHASES[1] if difference > timedelta(0) else GAME_PHASES[2]
    band = "<50¢" if price < Decimal(".50") else "50–69¢" if price < Decimal(".70") else "70–89¢" if price < Decimal(".90") else "≥90¢"
    raw_family = str(market.get("sportsMarketType") or "other").strip()
    family = {"moneyline": "1X2", "totals": "Totals", "spreads": "Handicap",
              "both_teams_to_score": "BTTS", "btts": "BTTS"}.get(raw_family, raw_family.replace("_", " ").title())
    return {"condition": trade["condition_id"], "token": token, "outcome": trade["outcome"],
            "game": str(event["gameId"]),
            "league": str(event.get("seriesSlug") or "unknown"), "slug": slug, "title": str(market["question"]),
            "phase": phase, "band": band, "family": family, "kickoff": kickoff.isoformat(),
            "time": trade["timestamp"], "source": str(price)}


def book_for(fill):
    book = get_json(CLOB_BOOK, token_id=fill["token"])
    stamp = number(book.get("timestamp"))
    minimum = number(book.get("min_order_size"))
    now = datetime.now(timezone.utc)
    if (book.get("asset_id") != fill["token"] or book.get("market") != fill["condition"] or
            stamp is None or minimum is None or minimum <= 0):
        return None
    staleness = now - datetime.fromtimestamp(float(stamp) / 1000, timezone.utc)
    if not -timedelta(seconds=10) <= staleness <= MAX_BOOK_AGE:
        return None
    return now, minimum, levels(book, "asks")


def stake_from_asks(asks, minimum, rate):
    remaining = BUDGET
    amount, shares, fee = ZERO, ZERO, ZERO
    residual = []
    for price, capacity in asks:
        fee_per_share = rate * price * (1 - price)
        unit = price + fee_per_share
        quantity = min(capacity, remaining / unit).quantize(CENT, rounding=ROUND_DOWN)
        residual.append((price, capacity - quantity))
        amount += quantity * price
        fee += quantity * fee_per_share
        shares += quantity
        remaining -= quantity * unit
    if shares < minimum:
        return None, "Minimum atau kedalaman tidak cukup"
    if remaining >= CENT:
        return None, "Kedalaman tidak cukup untuk US$10"
    cost = (amount + fee).quantize(CENT, rounding=ROUND_UP)
    asks[:] = [(price, quantity) for price, quantity in residual if quantity > 0]
    return {"shares": str(shares), "price": str((amount / shares).quantize(Decimal(".000001"))),
            "fee": str(fee.quantize(Decimal(".000001"))), "cost": str(cost)}, None


def copy_from_book(fill, market, snapshots, now):
    time = epoch(fill["time"])
    if now - time > MAX_DELAY:
        return None, "Di luar jendela pantauan (replay)"
    if not market.get("acceptingOrders") or market.get("closed") is not False or not market.get("active"):
        return None, "Market tidak menerima order"
    if fill["token"] not in snapshots or snapshots[fill["token"]] is None:
        return None, "Order book kedaluwarsa atau tidak tersedia"
    captured, minimum, asks = snapshots[fill["token"]]
    if captured - time > MAX_DELAY:
        return None, "Kutipan tiba di luar jendela pantauan"
    if fill["phase"] != GAME_PHASES[2] and captured >= utc_time(fill["kickoff"]):
        return None, "Harga baru tersedia setelah kickoff"
    rate = fee_rate(market)
    if rate is None:
        return None, "Fee tidak diketahui"
    return stake_from_asks(asks, minimum, rate)


def outcome_payout(market, token, outcome):
    if market.get("closed") is not True or str(market.get("umaResolutionStatus")).lower() != "resolved":
        return None
    index = exact_outcome(market, token, outcome)
    prices = [number(p) for p in (json_array(market.get("outcomePrices")) or [])]
    tokens = json_array(market.get("clobTokenIds")) or []
    if (index is None or len(prices) != len(tokens) or any(p is None or not 0 <= p <= 1 for p in prices)
            or abs(sum(prices) - 1) > Decimal(".000001")):
        return None
    return str(prices[index])


def group_key(fill):
    values = [fill[field] for field in ("condition", "token", "phase", "band")]
    return sha256("/".join([*values, str(fill["time"] // DAY_SECONDS)]).encode()).hexdigest()[:32]


def add_fill(ledger, fill, copy, reason):
    key = group_key(fill)
    groups = ledger["groups"]
    if key not in groups:
        groups[key] = {field: fill[field] for field in ("condition", "token", "outcome", "game", "league",
                                                        "family", "band", "phase", "kickoff")}
        groups[key].update(n=0, shares="0", live=0, copies=0, copy_shares="0", copy_cost="0",
                           matched_source_shares="0", slippage_sum="0", payout=None, day=fill["time"] // DAY_SECONDS)
    group = groups[key]
    source_shares = BUDGET / Decimal(fill["source"])
    group["n"] += 1
    group["shares"] = str(Decimal(group["shares"]) + source_shares)
    if reason != "Di luar jendela pantauan (replay)":
        group["live"] += 1
    if copy:
        group["copies"] += 1
        group["copy_shares"] = str(Decimal(group["copy_shares"]) + Decimal(copy["shares"]))
        group["copy_cost"] = str(Decimal(group["copy_cost"]) + Decimal(copy["cost"]))
        group["matched_source_shares"] = str(Decimal(group["matched_source_shares"]) + source_shares)
        slip = (Decimal(copy["price"]) - Decimal(fill["source"])) * 100
        group["slippage_sum"] = str(Decimal(group["slippage_sum"]) + slip)
        copy["slippage"] = float(slip)
    ledger["recent"].append({**{k: fill[k] for k in ("slug", "title", "outcome", "phase", "source", "time")},
                             "group": key, "copy": copy, "reason": reason})


def summarize(groups):
    n = sum(group["n"] for group in groups)
    settled = [g for g in groups if g["payout"] is not None]
    settled_count = sum(g["n"] for g in settled)
    wins = sum(g["n"] for g in settled if Decimal(g["payout"]) == 1)
    refunds = sum(g["n"] for g in settled if 0 < Decimal(g["payout"]) < 1)
    source_pnl = sum(Decimal(g["shares"]) * Decimal(g["payout"]) - BUDGET * g["n"] for g in settled)
    copied = sum(g["copies"] for g in groups)
    copied_settled = sum(g["copies"] for g in settled)
    copy_cost = sum(Decimal(g["copy_cost"]) for g in settled)
    copy_pnl = sum(Decimal(g["copy_shares"]) * Decimal(g["payout"]) - Decimal(g["copy_cost"]) for g in settled)
    matched_source_pnl = sum(Decimal(g["matched_source_shares"]) * Decimal(g["payout"]) - BUDGET * g["copies"] for g in settled)
    slippage = sum(Decimal(g["slippage_sum"]) for g in groups)
    return {"fills": n, "matches": len({g["game"] for g in groups}), "settled": settled_count,
            "settled_matches": len({g["game"] for g in settled}), "wins": wins, "partial": refunds,
            "source_pnl": float(round(source_pnl, 2)),
            "source_roi": float(round(100 * source_pnl / (BUDGET * settled_count), 3)) if settled_count else None,
            "live": sum(g["live"] for g in groups), "copied": copied, "copied_settled": copied_settled,
            "copy_pnl": float(round(copy_pnl, 2)),
            "copy_roi": float(round(100 * copy_pnl / copy_cost, 3)) if copy_cost else None,
            "matched_source_roi": float(round(100 * matched_source_pnl / (BUDGET * copied_settled), 3)) if copied_settled else None,
            "slippage": float(round(slippage / copied, 4)) if copied else None}


def report(ledger, now, read):
    values = list(ledger["groups"].values())
    by_dimension = {}
    for dimension in ("family", "phase", "band", "league"):
        groups = defaultdict(list)
        for value in values:
            groups[value[dimension]].append(value)
        by_dimension[dimension] = sorted(({"name": name, **summarize(items)} for name, items in groups.items()),
                                         key=lambda item: (-item["fills"], item["name"]))
    ledger["report"] = {"at": now.isoformat(), "wallet_fills_read": read, "summary": summarize(values),
                        "breakdown": by_dimension}


def run(ledger, now):
    oldest_day = int(now.timestamp()) // DAY_SECONDS - KEEP_DAYS + 1
    trades, through, count = get_window(ledger, now)
    conditions = {trade.get("condition_id") for trade in trades
                  if isinstance(trade.get("condition_id"), str) and CONDITION.fullmatch(trade["condition_id"])}
    soccer = markets_by_condition(conditions, open_only=False, soccer_only=True)
    fills = []
    for trade in trades:
        market = soccer.get(trade.get("condition_id"))
        if market and trade["timestamp"] // DAY_SECONDS >= oldest_day:
            normalized = normalize_fill(trade, market)
            if normalized:
                fills.append(normalized)

    def safe_book(fill):
        try:
            return book_for(fill)
        except (OSError, ValueError, KeyError, TypeError, ArithmeticError):
            return None

    live = {fill["token"]: fill for fill in fills if now - epoch(fill["time"]) <= MAX_DELAY and
            soccer[fill["condition"]].get("acceptingOrders") is True and not soccer[fill["condition"]].get("closed")}
    with ThreadPoolExecutor(max_workers=10) as pool:
        books = dict(zip(live, pool.map(safe_book, live.values())))
    for fill in fills:
        market = soccer[fill["condition"]]
        copy, reason = copy_from_book(fill, market, books, now)
        add_fill(ledger, fill, copy, reason)

    ledger["groups"] = {k: g for k, g in ledger["groups"].items() if g["day"] >= oldest_day}
    pending = [g for g in ledger["groups"].values() if g["payout"] is None and utc_time(g["kickoff"]) <= now]
    missing = {g["condition"] for g in pending if g["condition"] not in soccer}
    closure = {**soccer, **markets_by_condition(missing, open_only=False)}
    for group in pending:
        market = closure.get(group["condition"])
        if market:
            group["payout"] = outcome_payout(market, group["token"], group["outcome"])
            if group["payout"] is not None:
                for field in ("condition", "token", "outcome", "kickoff"):
                    del group[field]
    ledger["recent"] = [r for r in ledger["recent"] if r["group"] in ledger["groups"]][-150:]
    ledger["first_timestamp"] = max(ledger["first_timestamp"], oldest_day * DAY_SECONDS)
    ledger["through"] = through
    report(ledger, now, count)
    return ledger["report"]


def published(ledger):
    result = {key: value for key, value in ledger.items() if key not in ("groups", "recent")}
    result["recent"] = [{**{k: v for k, v in row.items() if k != "group"},
                         "payout": ledger["groups"][row["group"]]["payout"]} for row in ledger["recent"]]
    return result


def write_json(path, contents):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(contents, ensure_ascii=False, separators=(",", ":")) + "\n",
                    encoding="utf-8", newline="\n")
    temp.replace(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger", type=Path, default=Path("data/polymarket_rn1_trial.json"))
    args = parser.parse_args()
    state_file = args.ledger.with_name(args.ledger.stem + "_state.json")
    before = state_file.read_text(encoding="utf-8") if state_file.exists() else None
    ledger = json.loads(before) if before is not None else initial_ledger()
    if ledger["schema_version"] != 1 or ledger["wallet"] != WALLET or Decimal(ledger["stake_per_fill"]) != BUDGET:
        parser.error("unsupported RN1 trial ledger")
    now = datetime.now(timezone.utc)
    previous = ledger["report"]
    after = run(ledger, now)
    print(json.dumps(after["summary"], ensure_ascii=True))
    # Save cursor advances during active windows. Quiet periods can safely be read again.
    if (args.ledger.exists() and previous and after["summary"] == previous["summary"] and after["wallet_fills_read"] == 0
            and now - utc_time(previous["at"]) < timedelta(minutes=30)):
        return
    write_json(state_file, ledger)
    write_json(args.ledger, published(ledger))


if __name__ == "__main__":
    main()
