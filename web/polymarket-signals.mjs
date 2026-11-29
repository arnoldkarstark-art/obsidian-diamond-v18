import { SOCCER_OUTCOMES } from "./soccer-forecast.mjs";

export const MIN_EDGE = 0.04;
export const LOW_LIQUIDITY = 500;
const NO_LABELS = { home: "X2", draw: "12", away: "1X" };
const YES_LABELS = { home: "W1", draw: "X", away: "W2" };

const validPrice = (value) => Number.isFinite(value) && value > 0 && value < 1;
const validProbability = (value) => Number.isFinite(value) && value >= 0 && value <= 1;

function midpoint(quote) {
  const { ask, bid } = quote || {};
  return validPrice(ask) && validPrice(bid) && bid <= ask ? (bid + ask) / 2 : null;
}

export function marketProbabilities(quotes) {
  const mids = SOCCER_OUTCOMES.map((outcome) => midpoint(quotes?.[outcome]));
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

function pricePlay(quote, inverse, probability) {
  const ask = inverse ? validPrice(quote.bid) ? 1 - quote.bid : null : quote.ask ?? null;
  const bid = inverse ? validPrice(quote.ask) ? 1 - quote.ask : null : quote.bid ?? null;
  const fee = validPrice(ask) ? estimatedFee(quote, ask) : null;
  const allIn = fee === null || ask + fee >= 1 ? null : ask + fee;
  const probabilitiesKnown = validProbability(probability);
  const twoSided = validPrice(ask) && validPrice(bid) && ask > bid;
  let maker = null;
  if (twoSided && (quote.feesEnabled === false || (quote.feesEnabled === true && quote.feeSchedule?.takerOnly === true))) {
    const tick = validPrice(quote.tick_size) ? quote.tick_size : 0.01;
    const target = ask - bid + 1e-10 >= 0.02 ? Math.min(ask - 0.01, bid + 0.01) : bid;
    const rounded = Number((Math.floor((target + 1e-10) / tick) * tick).toFixed(10));
    if (validPrice(rounded) && rounded < ask - 1e-10) maker = rounded;
  }
  return {
    ask, bid,
    market_midpoint: twoSided || validPrice(ask) && ask === bid ? (ask + bid) / 2 : null,
    taker_all_in: allIn,
    taker_gap_pp: allIn !== null && probabilitiesKnown ? (probability - allIn) * 100 : null,
    maker_limit: maker,
    maker_gap_pp: maker !== null && probabilitiesKnown ? (probability - maker) * 100 : null,
  };
}

export function heavyFavoriteDivergence(forecast, quotes) {
  for (const outcome of ["home", "away"]) {
    const quote = quotes?.[outcome];
    const market = midpoint(quote);
    const book = forecast.bookmaker_1x2?.[outcome];
    const model = forecast.probabilities?.[outcome];
    if (market !== null && market >= 0.72 - 1e-10 && quote.liquidity >= 50_000 &&
        validProbability(book) && Math.abs(book - market) <= 0.06 + 1e-10 &&
        validProbability(model) && market - model >= 0.12 - 1e-10) return outcome;
  }
  return null;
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
  const divergentFavorite = heavyFavoriteDivergence(forecast, quotes);
  const plays = [];
  for (const outcome of SOCCER_OUTCOMES) {
    const quote = quotes?.[outcome] || {};
    const model = forecast.probabilities[outcome];
    const adjusted = thin ? market && model * 0.7 + market[outcome] * 0.3 : model;
    for (const side of ["YES", "NO"]) {
      const yes = side === "YES";
      const effectiveProb = adjusted === null ? null : yes ? adjusted : 1 - adjusted;
      const modelProb = yes ? model : 1 - model;
      const reference = forecast.bookmaker_1x2?.[outcome];
      const bookProb = validProbability(reference) ? yes ? reference : 1 - reference : null;
      const pricing = pricePlay(quote, !yes, effectiveProb);
      const { taker_all_in: allIn, market_midpoint: mid } = pricing;
      const edge = pricing.taker_gap_pp === null ? null : pricing.taker_gap_pp / 100;
      const crossConfirmed = bookProb !== null && allIn !== null && (bookProb > allIn ||
        (mid !== null && bookProb > mid && modelProb > mid && Math.abs(bookProb - modelProb) <= 0.03 + 1e-10));
      const divergence = divergentFavorite !== null && (yes ? outcome !== divergentFavorite : outcome === divergentFavorite);
      const veto = vetoReason(forecast, outcome, side);
      const shortOdds = allIn !== null && allIn > 0.8;
      const tier = !veto && edge !== null && edge + 1e-10 >= MIN_EDGE
        ? (cautions.length || shortOdds || divergence ? "B" : "A") : null;
      const reduced = !forecast.xi_confirmed || forecast.fatigue_flagged || forecast.has_xg_data !== true;
      const units = tier ? Math.min(0.75, (edge / (1 - allIn)) * 25) * (reduced ? 0.5 : 1) : 0;
      const reasons = veto ? [veto] : allIn === null ? ["Quote or fee unavailable"] :
        effectiveProb === null ? ["No valid market midpoint for thin-data adjustment"] :
        !tier ? ["After-fee edge below 4 pp"] :
        tier === "B" ? [...cautions, ...(shortOdds ? ["All-in price above 80¢"] : [])] :
        ["Confirmed XI · verified xG · confidence ≥68 · price ≤80¢ · edge ≥4 pp"];
      if (divergence) reasons.unshift("Model-Market Divergence Caution");
      plays.push({
        outcome, side, label: (yes ? YES_LABELS : NO_LABELS)[outcome], ...pricing, all_in: allIn,
        model_prob: modelProb, effective_prob: effectiveProb, gap_pp: pricing.taker_gap_pp,
        bookmaker_prob: bookProb, cross_market_confirmed: crossConfirmed, model_market_divergence: divergence,
        net_ev_pct: edge === null ? null : edge / allIn * 100,
        tier, units, blocked: Boolean(veto), short_odds: shortOdds, reasons,
      });
    }
  }
  const ranked = plays.filter((play) => play.tier)
    .sort((a, b) => a.tier.localeCompare(b.tier) || b.gap_pp - a.gap_pp);
  return { plays, best: ranked[0] || null, market, thin };
}

const EXTRA_LABELS = {
  over_2_5: "Over 2.5", under_2_5: "Under 2.5", over_3_5: "Over 3.5", under_3_5: "Under 3.5",
  btts_yes: "BTTS Yes", btts_no: "BTTS No",
};

export function evaluateExtraMarkets(forecast, markets) {
  const plays = [];
  const thin = forecast.has_xg_data !== true || forecast.bookmaker_anchored !== true;
  for (const quote of Object.values(markets || {})) {
    const mid = midpoint(quote);
    for (const [key, inverse] of [[quote.primary_key, false], [quote.secondary_key, true]]) {
      const model = forecast.totals?.[key];
      if (!Object.hasOwn(EXTRA_LABELS, key) || !validProbability(model)) continue;
      const probability = thin ? mid === null ? null : model * 0.7 + (inverse ? 1 - mid : mid) * 0.3 : model;
      const pricing = pricePlay(quote, inverse, probability);
      plays.push({
        key, label: EXTRA_LABELS[key], model_prob: model, effective_prob: probability, ...pricing,
        qualifies: !forecast.vetoed && pricing.taker_gap_pp !== null && pricing.taker_gap_pp >= MIN_EDGE * 100 - 1e-8,
      });
    }
  }
  return plays;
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
