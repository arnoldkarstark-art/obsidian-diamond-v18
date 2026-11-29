import { SOCCER_OUTCOMES } from "./soccer-forecast.mjs";

export const MIN_EDGE = 0.04;
export const LOW_LIQUIDITY = 500;
const NO_LABELS = { home: "X2", draw: "12", away: "1X" };
const YES_LABELS = { home: "W1", draw: "X", away: "W2" };

const validPrice = (value) => Number.isFinite(value) && value > 0 && value < 1;

export function marketProbabilities(quotes) {
  const mids = SOCCER_OUTCOMES.map((outcome) => {
    const { ask, bid } = quotes?.[outcome] || {};
    return validPrice(ask) && validPrice(bid) && bid <= ask ? (bid + ask) / 2 : null;
  });
  if (mids.includes(null)) return null;
  const total = mids.reduce((sum, value) => sum + value, 0);
  return Object.fromEntries(SOCCER_OUTCOMES.map((outcome, index) => [outcome, mids[index] / total]));
}

export function estimatedFee(quote, ask) {
  if (quote.feesEnabled === false) return 0;
  const rate = quote.feeSchedule?.rate;
  if (quote.feesEnabled !== true || quote.feeSchedule?.exponent !== 1 ||
      !Number.isFinite(rate) || rate < 0 || rate > 1) return null;
  return rate * ask * (1 - ask);
}

export function evaluatePolymarket(forecast, quotes) {
  const thin = forecast.has_xg_data !== true || forecast.bookmaker_anchored !== true;
  const caution = thin || !forecast.xi_confirmed || forecast.fatigue_flagged || forecast.star_shock ||
    forecast.drift_trap || !(forecast.data_confidence >= 68);
  const market = marketProbabilities(quotes);
  const plays = [];
  for (const outcome of SOCCER_OUTCOMES) {
    const quote = quotes?.[outcome] || {};
    const model = forecast.probabilities[outcome];
    const adjusted = thin ? market && model * 0.7 + market[outcome] * 0.3 : model;
    for (const side of ["YES", "NO"]) {
      const yes = side === "YES";
      const ask = yes ? quote.ask : validPrice(quote.bid) ? 1 - quote.bid : null;
      const fee = validPrice(ask) ? estimatedFee(quote, ask) : null;
      const allIn = fee === null || ask + fee >= 1 ? null : ask + fee;
      const effectiveProb = adjusted === null ? null : yes ? adjusted : 1 - adjusted;
      const edge = allIn === null || effectiveProb === null ? null : effectiveProb - allIn;
      const blocked = forecast.vetoed || (yes && (forecast.balanced_1x2_veto || forecast.drift_trap ||
        (outcome === "away" && forecast.foundation_home_fortress))) ||
        (!yes && outcome === "away" && forecast.drift_trap);
      const shortOdds = allIn !== null && allIn > 0.8;
      const tier = !blocked && edge !== null && edge + 1e-10 >= MIN_EDGE
        ? (caution || shortOdds ? "B" : "A") : null;
      const reduced = !forecast.xi_confirmed || forecast.fatigue_flagged || forecast.has_xg_data !== true;
      const units = tier ? Math.min(0.75, (edge / (1 - allIn)) * 25) * (reduced ? 0.5 : 1) : 0;
      plays.push({
        outcome, side, label: (yes ? YES_LABELS : NO_LABELS)[outcome], ask, all_in: allIn,
        effective_prob: effectiveProb, gap_pp: edge === null ? null : edge * 100,
        net_ev_pct: edge === null ? null : edge / allIn * 100,
        tier, units, blocked: Boolean(blocked), short_odds: shortOdds,
      });
    }
  }
  const ranked = plays.filter((play) => play.tier)
    .sort((a, b) => a.tier.localeCompare(b.tier) || b.gap_pp - a.gap_pp);
  return { plays, best: ranked[0] || null, market, thin };
}

export function recordAnalytics(records) {
  const settled = records.filter((record) => SOCCER_OUTCOMES.includes(record.result));
  const result = { tracked: records.length, resolved: records.filter((record) => record.result).length,
    hits: 0, scored: settled.length, brierCount: 0, modelBrier: 0, marketBrier: 0,
    pnl: 0, stake: 0, clvTotal: 0, clvCount: 0, signalWins: 0, signals: 0 };
  for (const row of settled) {
    const model = row.forecast.probabilities;
    const top = SOCCER_OUTCOMES.reduce((best, outcome) => model[outcome] > model[best] ? outcome : best);
    if (top === row.result) result.hits++;
    const market = marketProbabilities(row.quotes);
    if (market) {
      result.brierCount++;
      for (const outcome of SOCCER_OUTCOMES) {
        const settledValue = outcome === row.result ? 1 : 0;
        result.modelBrier += (model[outcome] - settledValue) ** 2;
        result.marketBrier += (market[outcome] - settledValue) ** 2;
      }
    }
    const signal = row.signal;
    if (!signal || !(signal.units > 0) || !validPrice(signal.all_in) || signal.gap_pp < 4 - 1e-8) continue;
    const win = (row.result === signal.outcome) === (signal.side === "YES");
    result.signals++;
    if (win) result.signalWins++;
    result.stake += signal.units;
    result.pnl += win ? signal.units * (1 / signal.all_in - 1) : -signal.units;
    const closingBid = row.closing_bids?.[signal.outcome];
    const closingAsk = signal.side === "YES" ? row.closing_asks?.[signal.outcome] :
      validPrice(closingBid) ? 1 - closingBid : null;
    if (validPrice(closingAsk) && validPrice(signal.ask)) {
      result.clvCount++;
      result.clvTotal += (closingAsk - signal.ask) * 100;
    }
  }
  return result;
}
