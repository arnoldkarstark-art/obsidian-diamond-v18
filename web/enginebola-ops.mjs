const OWNER_REPO = "arnoldkarstark-art/obsidian-diamond-v18";
const PUBLIC_DATA = `https://raw.githubusercontent.com/${OWNER_REPO}/main/data/`;
const HOUR = 3_600_000;
const dateTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Yerevan", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
});
const STANDARD_MARKETS = ["sniper_picks", "top_anchors", "value_boosters", "top_goals", "top_corners", "top_btts"];
const SETTLED = new Set(["WON", "HALF_WON", "PUSH", "HALF_LOST", "LOST"]);

const FEEDS = {
  daily: ["daily_picks.json", "Standard Radar", 18 * HOUR, d => Date.parse(d.generated_at), d => Number.isInteger(d.scanned)],
  telegram: ["telegram_status.json", "Telegram", 18 * HOUR, d => Math.max(...["briefing", "confirmed_xi"]
    .map(key => Date.parse(d[key]?.at)).filter(Number.isFinite)), d => d.schema_version === 1],
  dawn: ["dawn_soccer.json", "Dawn", 18 * HOUR, d => Date.parse(d.generated_at), d => d.schema_version === 1 && Array.isArray(d.forecasts)],
  polymarket: ["polymarket_soccer.json", "Polymarket Soccer", 2 * HOUR, d => Date.parse(d.generated_at),
    d => d.schema_version === 1 && Array.isArray(d.forecasts)],
  paper: ["polymarket_paper.json", "Paper Trading", 2 * HOUR, d => Date.parse(d.runs[0]?.at),
    d => d.schema_version === 1 && Array.isArray(d.runs) && Array.isArray(d.positions)],
  rn1: ["polymarket_rn1_trial.json", "RN1 Paper Copy", 2 * HOUR, d => Date.parse(d.report?.at),
    d => d.schema_version === 1],
};

const finiteNumber = v => (typeof v === "number" || typeof v === "string" && v !== "") && Number.isFinite(Number(v));
const goalLineLabel = key => key.replace(/^(over|under)_(\d+)_(\d+)$/,
  (_, side, goals, fraction) => `${side === "over" ? "Over" : "Under"} ${goals}.${fraction}`);
export const printPercent = value => finiteNumber(value) ? `${(100 * value).toFixed(1)}%` : "—";
export const printTime = at => Number.isFinite(at) ? `${dateTime.format(at)} AMT` : "—";
const money = value => finiteNumber(value) ? `US$${Number(value).toFixed(2)}` : "—";
const distinct = values => new Set(values.filter(Boolean)).size;

export function isUpcoming(kickoff, now = Date.now()) {
  return Date.parse(kickoff) > now;
}

export function operationsIntent(prompt) {
  const query = String(prompt || "").trim().toLowerCase();
  if (/^(?:kenapa|mengapa|kok).*\btop\s+pick\b/.test(query) ||
      /^(?:(?:cek|lihat|status|kenapa) telegram|status top pick)\b/.test(query)) return "telegram";
  if (/^(?:cek |lihat )?(?:status engine bola|status data|monitoring|kesehatan data)\b/.test(query)) return "feeds";
  if (/^(?:cek |lihat )?(?:status paper|hasil simulasi|evaluasi rn1|hasil rn1|status pol[y]?market)\b/.test(query)) return "paper";
  if (/^(?:cek |lihat )?(?:evaluasi value banker|rekor value banker|hasil value banker)\b/.test(query)) return "value";
  if (/^(?:cek |lihat )?(?:evaluasi radar|audit radar|akurasi gol)\b/.test(query)) return "radar";
  if (/^(?:audit laga ini|audit pertandingan aktif|bukti laga ini)\b/.test(query)) return "match";
  if (/^(?:audit rekor kita|audit hasil|evaluasi standard|kenapa pick kalah|hasil standard)\b/.test(query)) return "results";
  return null;
}

export async function loadOperations(fetcher = globalThis.fetch, previous = {}, root = "./data/") {
  const entries = await Promise.all(Object.entries(FEEDS).map(async ([key, [file, , , stamp, valid]]) => {
    try {
      const request = url => fetcher(url, { cache: "no-store", signal: AbortSignal.timeout(8_000) });
      const read = async base => {
        const response = await request(base + file);
        if (!response?.ok) throw new Error("Feed unavailable");
        const data = await response.json();
        if (!valid(data)) throw new Error("Unexpected feed");
        return data;
      };
      const publicSite = globalThis.location?.hostname === "enginebola.web.id";
      const data = await read(publicSite ? PUBLIC_DATA : root).catch(() => read(publicSite ? root : PUBLIC_DATA));
      const at = stamp(data);
      const old = previous[key];
      if (Number.isFinite(old?.at) && (!Number.isFinite(at) || at < old.at)) {
        return [key, { ...old, cached: true }];
      }
      return [key, { data, at, cached: false }];
    } catch {
      return [key, previous[key]?.data ? { ...previous[key], cached: true } : { data: null, at: NaN, cached: false }];
    }
  }));
  return Object.fromEntries(entries);
}

function statusFor(item, maxAge, now) {
  if (!item?.data) return "unavailable";
  if (!Number.isFinite(item.at) || item.at > now + 5 * 60_000) return "unknown";
  return now - item.at > maxAge ? "stale" : "fresh";
}

export const feedStatusLabels = {
  unavailable: "Tidak tersedia", unknown: "Waktu belum terverifikasi", stale: "Perlu pembaruan", fresh: "Terkini",
};

const CHANNEL_LABELS = {
  published: "Channel terkonfirmasi", bot_api: "Channel terkirim via Bot API", queued: "Channel masuk antrean",
  failed: "Pengiriman channel gagal", not_requested: "Tanpa publikasi channel",
};
const statusLabel = row => row?.outcome === "no_update" ? "Belum ada XI baru" :
  row?.outcome === "not_configured" ? "Telegram belum dikonfigurasi" :
  row ? CHANNEL_LABELS[row.channel] || "Pengiriman belum terverifikasi" : "Belum ada log";

function withDelivery(row, now) {
  if (!row) return null;
  const at = Date.parse(row.at);
  const phase = statusFor({ data: row, at }, 18 * HOUR, now);
  return {
    label: statusLabel(row), at, phase,
    link: /^\d+$/.test(String(row.public_message_id ?? ""))
      ? `https://t.me/enginebola/${row.public_message_id}` : /^\d+$/.test(String(row.run_id ?? ""))
        ? `https://github.com/${OWNER_REPO}/actions/runs/${row.run_id}` : null,
    updates: row.updates, attempted: row.attempted, previews: row.previews, picks: row.picks,
    api_delivered: row.api_delivered, api_failed: row.api_failed, custom_emojis: row.custom_emojis,
  };
}

export function summarizeOperations(loaded, now = Date.now()) {
  const feeds = Object.entries(FEEDS).map(([key, [, label, maxAge]]) => {
    const item = loaded[key];
    return { key, label, phase: statusFor(item, maxAge, now), at: item?.at, cached: item?.cached };
  });
  const freshness = key => feeds.find(feed => feed.key === key).phase === "fresh";
  const daily = loaded.daily?.data;
  const upcomingPicks = freshness("daily") ? distinct(STANDARD_MARKETS.flatMap(key => daily[key] || [])
    .filter(row => isUpcoming(row.kickoff_utc, now)).map(row => row.match_id)) : null;
  const verified = key => freshness(key) ? loaded[key].data.forecasts.filter(row =>
    isUpcoming(row.polymarket?.kickoff ?? row.kickoff_utc, now)).length : null;
  const paper = loaded.paper?.data;
  const rn1 = loaded.rn1?.data?.report?.summary;
  return {
    feeds,
    daily: daily ? { fresh: freshness("daily"), scanned: daily.scanned, attempted: daily.attempted,
      review: daily.fallback_review, coverage: daily.coverage, upcomingPicks } : null,
    telegram: { briefing: withDelivery(loaded.telegram?.data?.briefing, now),
      xi: withDelivery(loaded.telegram?.data?.confirmed_xi, now) },
    dawn: verified("dawn"), polymarket: verified("polymarket"),
    paper: paper?.runs[0] ? { fresh: freshness("paper"), last: paper.runs[0], open: paper.positions.filter(r => r.status === "open").length } : null,
    rn1: rn1 ? { fresh: freshness("rn1"), ...rn1 } : null,
  };
}

const lastPredictionTime = row => {
  const times = [row.created_at, row.updated_at, row.xi_shift?.after?.confirmed_at].filter(Boolean).map(Date.parse);
  return times.length && times.every(Number.isFinite) ? Math.max(...times) : NaN;
};

export function summarizeStandard(records = [], now = Date.now()) {
  const settled = records.filter(r => r.source_type === "AUTO" && SETTLED.has(r.status) &&
    Date.parse(r.settled_at) <= now && lastPredictionTime(r) < Date.parse(r.kickoff_utc));
  const unique = new Map();
  for (const row of settled) {
    const prior = unique.get(row.match_id);
    if (row.match_id && (!prior || lastPredictionTime(row) > lastPredictionTime(prior))) unique.set(row.match_id, row);
  }
  const trusted = [...unique.values()];
  const quoted = trusted.filter(r => finiteNumber(r.bookmaker_odds) && Number(r.bookmaker_odds) > 1 &&
    finiteNumber(r.stake_units) && Number(r.stake_units) > 0);
  const units = quoted.reduce((sum, r) => sum + Number(r.stake_units), 0);
  const pnl = quoted.reduce((sum, r) => {
    const price = Number(r.bookmaker_odds), size = Number(r.stake_units);
    const result = { WON: price - 1, HALF_WON: (price - 1) / 2, PUSH: 0, HALF_LOST: -.5, LOST: -1 };
    return sum + size * result[r.status];
  }, 0);
  const binary = trusted.filter(r => ["WON", "LOST"].includes(r.status) &&
    finiteNumber(r.model_prob) && Number(r.model_prob) >= 0 && Number(r.model_prob) <= 100);
  const brier = binary.length ? binary.reduce((sum, r) =>
    sum + (Number(r.model_prob) / 100 - Number(r.status === "WON")) ** 2, 0) / binary.length : null;
  return {
    settled: trusted.length, won: trusted.filter(r => r.status === "WON").length,
    overdue: records.filter(r => r.status === "PENDING" && Date.parse(r.kickoff_utc) <= now - 3 * HOUR).length,
    lost: trusted.filter(r => r.status === "LOST").length, push: trusted.filter(r => r.status === "PUSH").length,
    half: trusted.filter(r => r.status === "HALF_WON" || r.status === "HALF_LOST").length,
    priced: quoted.length, roi: units > 0 ? pnl / units : null, brier, scored: binary.length,
    recent: trusted.filter(r => r.status === "LOST").sort((a, b) => Date.parse(b.settled_at) - Date.parse(a.settled_at)).slice(0, 3),
  };
}

export function explainMatch(match, now = Date.now()) {
  if (!match?.match_id) return "Pilih satu laga di Standard, lalu buka **Audit laga aktif**.";
  const m = match.verdict || {};
  const risk = match.risk_audit || {};
  const goals = match.goal_model || {};
  const reasons = [match.xi_confirmed !== true && "XI belum resmi", risk.has_xg_data !== true && "xG belum lengkap",
    risk.fatigue_flagged && "flag fatigue", risk.star_shock && "absensi pemain kunci", risk.drift_trap && "pergeseran odds",
    !(m.bookmaker_odds > 1) && "odds yang ditawarkan belum tercatat", m.tier_code === "TIER_4" && "veto model"].filter(Boolean);
  const options = (match.value_banker?.rows || []).filter(r => r.upside || r.key?.endsWith("over_0_5"));
  const state = match.finished ? "Selesai" : match.is_live ? "Sedang live" :
    isUpcoming(match.kickoff_utc, now) ? "Pra-kickoff" : "Kickoff sudah lewat atau belum terverifikasi";
  return [
    `**Audit ${match.home?.name} vs ${match.away?.name}**`,
    `- ${state} · ${printTime(Date.parse(match.kickoff_utc))} · Sumber ${(match.sources_used || []).join(", ") || "—"}`,
    `- ${match.xi_confirmed ? "XI resmi" : "XI belum resmi"} · Proyeksi ${goals.projected_score || "—"} · λ total ${goals.total_lambda ?? "—"}`,
    finiteNumber(goals.p_over_3_5) && finiteNumber(goals.p_over_4_5) ?
      `- Model gol · Over 3.5 ${goals.p_over_3_5}% · Over 4.5 ${goals.p_over_4_5}%` : null,
    m.primary_bet ? `- Pick model ${m.primary_bet} · ${m.model_prob ?? "—"}% · Odds ${m.bookmaker_odds ?? "belum tersedia"}` : null,
    reasons.length ? `- Perlu cek ${reasons.join(", ")}.` : null,
    ...options.slice(0, 5).map(row => `- ${row.label} · Gabungan ${printPercent(row.blended)} · Odds ${row.odds ?? "—"} · ${row.reason || "Kandidat paper"}`),
  ].filter(Boolean).join("\n");
}

export function explainRadarEvidence({ match, status, evidence }) {
  const names = {
    not_scanned: "Belum dipindai", unavailable: "Analisa gagal", pre_xi: "Pra-XI",
    confirmed: "XI resmi", pass: "PASS", finished: "Selesai", live: "Sedang live", cancelled: "Ditunda / batal",
  };
  return [
    `**${match.home_name || "—"} vs ${match.away_name || "—"}**`,
    `- ${names[status]} · Kickoff ${printTime(Date.parse(match.kickoff_utc))}`,
    evidence ? `- Snapshot ${names[evidence.status] || "Radar"} · ${printTime(Date.parse(evidence.forecast_at))}` :
      "- Belum ada proyeksi tersimpan.",
    evidence?.reason ? `- ${evidence.reason}` : null,
    evidence?.factors.length ? `- ${evidence.factors.map(factor => `${factor.label} ${factor.available ? "tersedia" : "kurang"}`).join(" · ")}` : null,
    ...(evidence?.markets || []).map(market =>
      `- ${market.key.replace("over_", "Over ").replace("_", ".")} · Model ${printPercent(market.forecast)} · Pasar ${printPercent(market.market)}`),
  ].filter(Boolean).join("\n");
}

export function operationsReply(action, snapshot, standard, banker, radar) {
  const { daily, telegram, feeds, dawn, polymarket, paper, rn1 } = snapshot;
  if (action === "feeds") return [
    "**Status data Engine Bola**", ...feeds.map(f => `- ${f.label} · ${feedStatusLabels[f.phase]} · ${printTime(f.at)}${f.cached ? " · snapshot terakhir" : ""}`),
    `- Forecast pra-kickoff terverifikasi · Dawn ${dawn ?? "—"} · Polymarket ${polymarket ?? "—"}`,
  ].join("\n");

  if (action === "telegram") {
    const briefing = telegram.briefing, xi = telegram.xi;
    return [
      "**Briefing dan update XI**",
      daily ? `- Radar ${daily.attempted == null ? `${daily.scanned} dianalisis` : `${daily.scanned}/${daily.attempted} dianalisis`} · ${daily.fresh ? `${daily.upcomingPicks} laga dengan pick publik sebelum kickoff` : "feed radar perlu pembaruan"}` : "- Feed radar tidak tersedia.",
      daily?.review > 0 ? `- ${daily.review} laga fallback menunggu verifikasi.` : null,
      daily?.coverage ? `- Kekurangan pada laga ESPN · XI ${daily.coverage.missing_xi} · xG ${daily.coverage.missing_xg} · odds ${daily.coverage.missing_odds}. Satu laga bisa masuk beberapa hitungan.` : null,
      briefing ? `- Briefing · ${briefing.label} · ${printTime(briefing.at)}${briefing.previews != null ? ` · ${briefing.previews} prediksi sementara` : ""}${briefing.custom_emojis != null ? ` · ${briefing.custom_emojis} emoji kustom` : ""}${briefing.phase === "stale" ? " · log lama" : ""}` : "- Bukti kirim briefing belum tersedia.",
      xi ? `- Update XI · ${xi.label} · ${printTime(xi.at)} · ${xi.updates ?? 0} update dari ${xi.attempted ?? "—"} laga${xi.phase === "stale" ? " · log lama" : ""}` : null,
    ].filter(Boolean).join("\n");
  }

  if (action === "paper") return [
    "**Simulasi Polymarket**",
    `- Feed forecast · ${polymarket ?? "—"} laga pra-kickoff terverifikasi`,
    paper ? `- Paper Trading · saldo ${money(paper.last.cash)} · ${paper.open} posisi aktif · cek ${paper.last.checked} · ${printTime(Date.parse(paper.last.at))}${!paper.fresh ? " · data lama" : ""}` : "- Ledger Paper Trading belum tersedia.",
    rn1 ? `- RN1 · ${rn1.settled_matches} laga selesai · replay ${printPercent(rn1.source_roi == null ? null : rn1.source_roi / 100)} · copy ${printPercent(rn1.copy_roi == null ? null : rn1.copy_roi / 100)} dari ${rn1.copied_settled} fill copy selesai${!rn1.fresh ? " · data lama" : ""}` : "- Hasil RN1 belum tersedia.",
  ].join("\n");

  if (action === "value") {
    const lines = banker?.byLine || [];
    const group = item => item ? `${item.wins}/${item.settled} menang · ROI ${printPercent(item.roi)}` : "—";
    return [
      "**Value Banker dan Value Gol Tinggi · paper**",
      `- Banker single ${group(banker?.singles)} · Parlay dua laga ${group(banker?.tickets)} · Over 3.5/4.5 ${group(banker?.upside)}`,
      banker?.singles?.settled ? `- Banker single · batas bawah hit rate 95% ${printPercent(banker.singles.hit_rate_lower95)}` : null,
      ...lines.filter(row => row.rows > 0).map(row => `- ${row.key.replaceAll("_", " ")} · ${row.wins}/${row.rows} menang · ${row.paired} dengan harga pembanding`),
      lines.every(row => !row.rows) ? "- Menunggu snapshot XI resmi dengan hasil yang sudah selesai." : null,
    ].filter(Boolean).join("\n");
  }

  if (action === "radar") return [
    "**Evaluasi Prediksi Radar**",
    `- ${radar.tracked} laga · ${radar.settled} hasil terverifikasi · ${radar.pending} menunggu skor`,
    ...radar.stages.filter(row => row.recorded > 0).map(row =>
      `- ${row.stage === "confirmed" ? "XI resmi" : "Pra-XI"} · ${row.recorded} proyeksi · ${row.no_xg} tanpa xG${row.results ? ` · Rata-rata gol ${row.goals_predicted.toFixed(2)} prediksi vs ${row.goals_actual.toFixed(2)} aktual (n=${row.results})` : ""}`),
    ...radar.lines.filter(row => row.count > 0 && ["over_3_5", "over_4_5"].includes(row.key)).map(row =>
      `- ${row.stage === "confirmed" ? "XI resmi" : "Pra-XI"} · ${row.key === "over_3_5" ? "Over 3.5" : "Over 4.5"} · ${row.count} laga · proyeksi ${printPercent(row.forecast_rate)} · aktual ${printPercent(row.rate)} · Brier ${row.brier.toFixed(3)}${row.paired ? ` · Brier Radar vs pasar ${row.forecast_brier_paired.toFixed(3)} vs ${row.market_brier.toFixed(3)} (n=${row.paired})` : ""}`),
    ...radar.lines.filter(row => row.shadow_count > 0).map(row =>
      `- Kandidat uji vs Radar · ${row.stage === "confirmed" ? "XI resmi" : "Pra-XI"} · ${row.key.replaceAll("_", " ")} · Brier ${row.shadow_brier.toFixed(3)} vs ${row.forecast_brier_shadow.toFixed(3)} (n=${row.shadow_count})`),
    ...radar.lines.filter(row => row.goal_paper && row.count).map(row =>
      `- Uji value ${goalLineLabel(row.key)} · ${row.stage === "confirmed" ? "XI resmi" : "Pra-XI"} · ${row.goal_paper.priced}/${row.count} dengan odds · ${row.goal_paper.count ? `${row.goal_paper.wins}/${row.goal_paper.count} menang · EV ${printPercent(row.goal_paper.expected_roi)} · ROI simulasi ${printPercent(row.goal_paper.roi)} · batas bawah hit rate ${printPercent(row.goal_paper.hit_rate_lower95)}` : "0 lolos uji EV"}`),
    ...(radar.goal_odds_coverage || []).filter(row => row.observed).map(row =>
      `- Cakupan odds ${goalLineLabel(row.key)} · ${row.stage === "confirmed" ? "XI resmi" : "Pra-XI"} · ${row.first + row.later}/${row.observed} proyeksi · ${row.first} scan pertama · ${row.later} susulan · ${row.missing} tanpa pasangan · ${row.source_timed} dengan waktu sumber · ${row.rejected_first} ditolak di scan pertama`),
    radar.latest_goal_day ? `**Uji gol per tanggal kickoff · ${radar.latest_goal_day} UTC vs hari sebelumnya**` : null,
    ...radar.lines.filter(row => row.goal_paper?.latest?.observed).map(row => {
      const { earlier, latest } = row.goal_paper;
      const period = data => `${data.wins}/${data.count} menang · ${data.priced}/${data.observed} ada odds · ROI simulasi ${printPercent(data.roi)}`;
      return `- ${goalLineLabel(row.key)} · ${row.stage === "confirmed" ? "XI resmi" : "Pra-XI"} · terbaru ${period(latest)} · sebelumnya ${period(earlier)}`;
    }),
    radar.settled === 0 ? "- Perbandingan muncul setelah skor Radar terverifikasi." : null,
  ].filter(Boolean).join("\n");

  if (action === "results") return [
    "**Audit Standard · Memory pra-kickoff**",
    `- ${standard.overdue} laga masih pending lebih dari tiga jam sejak kickoff · Kalibrasi terakhir ${printTime(Date.parse(standard.trainedAt))}`,
    `- ${standard.settled} laga selesai · ${standard.won} menang penuh · ${standard.lost} kalah penuh · ${standard.push} push · ${standard.half} hasil setengah`,
    `- ROI simulasi pada ${standard.priced} laga dengan odds dan stake tercatat · ${printPercent(standard.roi)}`,
    standard.scored ? `- Brier ${standard.brier.toFixed(3)} pada ${standard.scored} hasil menang/kalah penuh · mendekati 0 lebih baik` : null,
    ...standard.recent.map(r => `- ${r.home_team} vs ${r.away_team} · ${r.actual_home_goals ?? "?"}–${r.actual_away_goals ?? "?"} · Pick ${r.market_label || "—"}${r.post_mortem?.root_cause ? ` · Catatan model ${r.post_mortem.root_cause.replaceAll("_", " ")}` : ""}`),
  ].filter(Boolean).join("\n");

  return "";
}
