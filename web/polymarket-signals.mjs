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

function vetoReason(forecast, outcome, side) {
  if (forecast.vetoed) return "Standard fixture veto";
  if (outcome !== "draw") {
    const team = side === "YES" ? outcome : outcome === "home" ? "away" : "home";
    if (forecast[`${team}_injury_shock`] ?? forecast.paper_risk?.[`${team}_injury_shock`] ??
        forecast.star_shock ?? forecast.paper_risk?.injury_shock) {
      return `${team === "home" ? "Home" : "Away"} injury shock`;
    }
  }
  if (forecast.drift_trap && (side === "YES" || outcome === "away")) return "Sharp odds drift";
  if (side === "YES" && forecast.balanced_1x2_veto) return "Balanced 1X2 veto";
  if (side === "YES" && outcome === "away" && forecast.foundation_home_fortress) return "Home fortress veto";
  if (side === "YES" && (forecast.paper_risk?.blocked_yes?.includes(outcome) ||
      forecast.outcome_vetoes?.[outcome]?.some((reason) => /Star-Shock|Auto Edge-Policy/i.test(reason)))) {
    return "Standard outcome veto";
  }
  return "";
}

export function evaluatePolymarket(forecast, quotes) {
  const thin = forecast.has_xg_data !== true || forecast.bookmaker_anchored !== true;
  const cautions = [
    thin && "Missing xG or bookmaker anchor",
    !forecast.xi_confirmed && "Starting XI unconfirmed",
    forecast.fatigue_flagged && "Fatigue · half-size allowance",
    forecast.drift_trap && "Sharp odds drift",
    !(forecast.data_confidence >= 68) && "Data confidence below 68",
  ].filter(Boolean);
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
      const veto = vetoReason(forecast, outcome, side);
      const shortOdds = allIn !== null && allIn > 0.8;
      const tier = !veto && edge !== null && edge + 1e-10 >= MIN_EDGE
        ? (cautions.length || shortOdds ? "B" : "A") : null;
      const reduced = !forecast.xi_confirmed || forecast.fatigue_flagged || forecast.has_xg_data !== true;
      const units = tier ? Math.min(0.75, (edge / (1 - allIn)) * 25) * (reduced ? 0.5 : 1) : 0;
      const reasons = veto ? [veto] : allIn === null ? ["Quote or fee unavailable"] :
        effectiveProb === null ? ["No valid market midpoint for thin-data adjustment"] :
        !tier ? ["After-fee edge below 4 pp"] :
        tier === "B" ? [...cautions, ...(shortOdds ? ["All-in price above 80¢"] : [])] :
        ["Confirmed XI · verified xG · confidence ≥68 · price ≤80¢ · edge ≥4 pp"];
      plays.push({
        outcome, side, label: (yes ? YES_LABELS : NO_LABELS)[outcome], ask, all_in: allIn,
        model_prob: yes ? model : 1 - model, effective_prob: effectiveProb, gap_pp: edge === null ? null : edge * 100,
        net_ev_pct: edge === null ? null : edge / allIn * 100,
        tier, units, blocked: Boolean(veto), short_odds: shortOdds, reasons,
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
