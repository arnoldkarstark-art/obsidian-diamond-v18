import { fetchLiveQuotes } from "./polymarket-data.mjs";
import { isFreshForecast, SOCCER_OUTCOMES } from "./soccer-forecast.mjs";

const DATA_ROOT = location.hostname === "enginebola.web.id"
  ? "https://raw.githubusercontent.com/arnoldkarstark-art/obsidian-diamond-v18/main/data/" : "./data/";
const PROFILE_API = "https://data-api.polymarket.com/v2/";
const SPORTS_EVENTS = "https://gamma-api.polymarket.com/events/keyset";
const SOCCER_TAG = "100350";
const WALLET_KEY = "enginebola_pm_wallet_v1";
const validAddress = (value) => /^0x[0-9a-f]{40}$/i.test(value);
const byId = (id) => document.getElementById(id);
const dateFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Yerevan", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
});
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const parsed = (value) => value === null || value === undefined || value === "" ? NaN : Number(value);
const money = (value) => Number.isFinite(parsed(value)) ? dollars.format(parsed(value)) : "—";
const shares = (value) => Number.isFinite(parsed(value)) ? parsed(value).toFixed(2).replace(/\.00$/, "") : "—";
const price = (value) => Number.isFinite(parsed(value)) ? `${(100 * parsed(value)).toFixed(2)}¢` : "—";
let paperLedger;
let rn1Ledger;
let rn1Trial;
let liveRequest = 0;

async function requestJson(url) {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function stamp(value) {
  const date = new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
  return value && Number.isFinite(date.getTime()) ? dateFormat.format(date) : "—";
}

function table(headers, rows, empty) {
  if (!rows.length) return `<p class="pm-trading-empty">${esc(empty)}</p>`;
  return `<table><thead><tr>${headers.map((header) => `<th scope="col">${esc(header)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

function fixtureLink(title, slug) {
  return slug ? `<a href="https://polymarket.com/event/${encodeURIComponent(slug)}" target="_blank" rel="noopener noreferrer">${esc(title)}</a>` : esc(title);
}

const reasonNames = {
  "Fixture already recorded": "Laga sudah dicatat",
  "Tier A requirements unmet": "Syarat Tier A belum terpenuhi",
  "Open position limit": "Batas posisi aktif tercapai",
  "Settlement feed unavailable": "Data penyelesaian belum tersedia",
  "Market data unavailable": "Data pasar belum tersedia",
  "Contract unavailable": "Kontrak tidak tersedia",
  "Minimum order exceeds risk limit": "Minimum order melebihi batas risiko",
  "Minimum order exceeds fatigue-adjusted cap": "Minimum order melebihi batas setelah potongan fatigue 50%",
  "No side passes the probability and direction filters": "Tidak ada sisi yang lolos filter probabilitas dan arah",
  "After-fee edge too small": "Edge setelah biaya terlalu kecil",
  "Model-Market Divergence Caution": "Pasar dan sportsbook sepakat soal favorit",
  "Spread or liquidity": "Spread atau likuiditas",
  "Order book unavailable": "Order book tidak tersedia",
  "Insufficient depth": "Kedalaman order book kurang",
  "Stale order book": "Order book kedaluwarsa",
  "No available risk budget": "Batas risiko telah terpakai",
};

function renderPaperTrading() {
  if (!paperLedger) return;
  const { starting_cash, positions, runs } = paperLedger;
  const latest = runs[0];
  const filter = byId("pm-paper-filter").value;
  const active = positions.filter((row) => row.status === "open").length;
  const realized = positions.reduce((sum, row) => sum + (row.status === "settled" ? Number(row.pnl) : 0), 0);
  const kpis = [
    ["Saldo tersedia", money(latest?.cash ?? starting_cash)],
    ["Modal setelah hasil", money(latest?.equity ?? starting_cash)],
    ["Posisi aktif / batas", `${active} / ${latest?.max_positions ?? 1}`],
    ["P&L terealisasi", money(realized)],
  ];
  byId("pm-paper-kpis").innerHTML = kpis.map(([name, value]) =>
    `<div class="pm-trading-kpi"><span>${esc(name)}</span><strong>${esc(value)}</strong></div>`).join("");
  byId("pm-paper-status").textContent = latest
    ? `Scan terakhir ${stamp(latest.at)} AMT · ${latest.checked} laga dalam jendela entry · ${latest.qualified_fixtures} lolos filter awal`
    : "Saldo awal siap. Hasil akan muncul setelah scan otomatis pertama.";
  const positionsShown = positions.filter((row) => filter === "all" || row.status === filter).reverse();
  const rows = positionsShown.map((row) => [
    `${fixtureLink(`${row.home} vs ${row.away}`, row.slug)}<br><small>${esc(row.league)}</small>`,
    `${esc(`${row.side} ${row.label}`)}${row.fatigue_haircut ? "<br><small>Fatigue · ½ batas posisi</small>" : ""}
    ${row.cross_market_confirmed ? '<br><small class="pm-positive">Cross-market confirmed</small>' : ""}`,
    esc(shares(row.shares)), esc(money(row.cost)),
    esc(`${(100 * Number(row.probability)).toFixed(1)}%`),
    esc(`+${Number(row.edge_pp).toFixed(1)} pp`),
    esc(stamp(row.opened_at)), row.status === "open" ? "Terbuka" : `Selesai · ${esc(stamp(row.settled_at))}`,
    esc(money(row.pnl)),
  ]);
  byId("pm-paper-history").innerHTML = table(
    ["Laga", "Sisi", "Share", "Biaya total", "Prob.", "Edge", "Waktu AMT", "Status", "P&L"],
    rows, positions.length ? "Tidak ada posisi pada filter ini." : "Belum ada posisi simulasi yang memenuhi aturan.");
  const scans = runs.slice(0, 12).map((run) => [
    esc(stamp(run.at)), esc(String(run.checked)), esc(String(run.qualified_fixtures)),
    esc(Object.entries(run.reasons).map(([reason, count]) => `${reasonNames[reason] || reason} ×${count}`).join(" · ") || "—"),
  ]);
  byId("pm-paper-scans").innerHTML = table(["Waktu AMT", "Diperiksa", "Lolos awal", "Alasan dilewati"], scans, "Belum ada scan.");
}

export async function loadPaperTrading() {
  const button = byId("pm-paper-refresh");
  if (button.disabled) return;
  button.disabled = true;
  try {
    const payload = await requestJson(DATA_ROOT + "polymarket_paper.json");
    if (payload.schema_version !== 1 || !Array.isArray(payload.positions) || !Array.isArray(payload.runs)) {
      throw new Error("Unsupported paper history");
    }
    paperLedger = payload;
    renderPaperTrading();
  } catch {
    byId("pm-paper-status").textContent = paperLedger
      ? "Update belum tersedia. Menampilkan riwayat terakhir yang berhasil dimuat."
      : "Riwayat simulasi belum tersedia. Coba Refresh.";
  } finally {
    button.disabled = false;
  }
}

const percent = (value) => Number.isFinite(parsed(value)) ? `${Number(value).toFixed(1)}%` : "—";

function renderRn1Trial() {
  const { report, recent, first_timestamp: first, through, initial_sample_truncated: limited } = rn1Trial;
  const summary = report?.summary;
  const kpis = [
    ["Fill / laga", `${summary?.fills ?? 0} / ${summary?.matches ?? 0}`],
    ["Fill selesai", String(summary?.settled ?? 0)],
    ["P&L replay harga RN1", money(summary?.source_pnl ?? 0)],
    ["Copy tereksekusi / teramati", `${summary?.copied ?? 0} / ${summary?.live ?? 0}`],
    ["P&L copy setelah fee", money(summary?.copy_pnl ?? 0)],
  ];
  byId("pm-rn1-trial-kpis").innerHTML = kpis.map(([name, value]) =>
    `<div class="pm-trading-kpi"><span>${esc(name)}</span><strong>${esc(value)}</strong></div>`).join("");
  byId("pm-rn1-trial-status").textContent = report
    ? `Cakupan ${stamp(first)} – ${stamp(through)} AMT · US$10 uji per fill · ${summary.settled_matches} laga dengan hasil
      ${limited ? " · Sampel awal dibatasi oleh jumlah halaman API" : ""}`
    : "Menunggu sampel awal.";
  const dimension = byId("pm-rn1-trial-dimension").value;
  byId("pm-rn1-trial-groups").innerHTML = table(
    ["Kelompok", "Laga selesai", "Fill selesai", "Replay P&L / ROI", "Copy selesai", "ROI RN1 pada sampel copy", "ROI copy", "Selisih harga rata-rata"],
    (report?.breakdown?.[dimension] || []).map((row) => [
      esc(row.name), esc(String(row.settled_matches)), esc(String(row.settled)), esc(`${money(row.source_pnl)} / ${percent(row.source_roi)}`),
      esc(String(row.copied_settled)), esc(percent(row.matched_source_roi)), esc(percent(row.copy_roi)),
      esc(Number.isFinite(row.slippage) ? `${row.slippage >= 0 ? "+" : ""}${row.slippage.toFixed(2)}¢` : "—"),
    ]), "Belum ada data untuk kelompok ini.");
  byId("pm-rn1-trial-fills").innerHTML = table(
    ["Kontrak", "Waktu AMT", "Sisi", "Harga RN1", "Harga copy", "Keputusan copy", "P&L replay", "P&L copy"],
    recent.slice(-100).reverse().map((row) => {
      const payout = parsed(row.payout);
      const known = Number.isFinite(payout);
      return [fixtureLink(row.title, row.slug), esc(stamp(row.time)), esc(row.outcome), esc(price(row.source)), esc(price(row.copy?.price)),
        row.copy ? '<span class="pm-positive">Paper fill</span>' : esc(row.reason),
        esc(known ? money((10 / Number(row.source)) * payout - 10) : "—"),
        esc(known && row.copy ? money(Number(row.copy.shares) * payout - Number(row.copy.cost)) : "—")];
    }), "Belum ada fill beli sepak bola RN1 dalam periode ini.");
}

function renderRn1Paper() {
  const { starting_cash: starting, latest, observations, patterns, skips } = rn1Ledger;
  const paper = observations.filter((row) => row.paper);
  const pnl = paper.reduce((sum, row) => sum + (row.status === "settled" ? Number(row.pnl) : 0), 0);
  const kpis = [
    ["Saldo tersedia", money(latest?.cash ?? starting)],
    ["P&L paper", money(pnl)],
    ["Posisi aktif", `${latest?.open ?? 0} / 1`],
    ["Pola lolos", `${patterns.filter((row) => row.qualified).length} / ${patterns.length}`],
  ];
  byId("pm-rn1-kpis").innerHTML = kpis.map(([name, value]) =>
    `<div class="pm-trading-kpi"><span>${esc(name)}</span><strong>${esc(value)}</strong></div>`).join("");
  const notes = Object.entries(latest?.reasons || {}).map(([reason, count]) => `${reason} ×${count}`);
  byId("pm-rn1-status").textContent = latest
    ? `Scan ${stamp(latest.at)} AMT · ${latest.source_fills} fill RN1 terbaru · ${latest.eligible_fixtures} laga baru diperiksa${notes.length ? " · " + notes.join(" · ") : ""}`
    : "Menunggu scan pertama.";
  byId("pm-rn1-patterns").innerHTML = table(
    ["Jenis pasar · Harga RN1", "Laga latihan", "Laga uji", "Menang di uji", "ROI uji", "Batas bawah win rate", "Status"],
    patterns.map((row) => [esc(row.pattern), esc(String(row.train.count)), esc(String(row.test.count)),
      esc(row.test.count ? percent(100 * row.test.wins / row.test.count) : "—"), esc(percent(row.test.roi_pct)),
      esc(row.train.count && row.test.count ? percent(100 * Math.min(row.train.win_lower, row.test.win_lower)) : "—"),
      row.qualified ? '<span class="pm-positive">Lolos</span>' : "Belajar / evaluasi"]),
    "Pola muncul setelah hasil laga yang diamati resmi selesai.");
  const filter = byId("pm-rn1-filter").value;
  const history = [...observations, ...skips].filter((row) =>
    filter === "all" || (filter === "paper" ? row.paper : !row.paper))
    .sort((a, b) => b.observed_at.localeCompare(a.observed_at)).slice(0, 100);
  byId("pm-rn1-history").innerHTML = table(
    ["Kontrak", "Sisi", "RN1", "Harga simulasi", "Selisih", "Biaya min.", "Waktu AMT", "Keputusan", "P&L paper"],
    history.map((row) => [fixtureLink(row.title, row.slug), esc(row.outcome), esc(price(row.source_price)),
      esc(price(row.fill_price)), esc(Number.isFinite(row.slippage_pp) ?
        `${row.slippage_pp > 0 ? "+" : ""}${row.slippage_pp.toFixed(2)}¢` : "—"),
      esc(money(row.cost)), esc(stamp(row.observed_at)),
      row.paper ? `<span class="pm-positive">PAPER FILL · ${row.status === "settled" ? "Selesai" : "Terbuka"}</span>` :
        `<span class="pm-caution">SKIP · ${esc(row.decision)}</span>`,
      esc(row.paper ? money(row.pnl) : "—")]),
    filter === "all" ? "Belum ada fill sepak bola yang cocok dengan jendela pre-match." : "Belum ada riwayat untuk filter ini.");
}

export async function loadRn1Paper() {
  const button = byId("pm-rn1-refresh");
  if (button.disabled) return;
  button.disabled = true;
  try {
    await Promise.all([
      requestJson(DATA_ROOT + "polymarket_rn1_paper.json").then((payload) => {
        if (payload.schema_version !== 1 ||
            ![payload.observations, payload.patterns, payload.skips].every(Array.isArray)) throw new Error("Unexpected RN1 ledger");
        rn1Ledger = payload;
        renderRn1Paper();
      }).catch(() => {
        byId("pm-rn1-status").textContent = rn1Ledger
          ? "Update belum tersedia. Riwayat terakhir masih ditampilkan."
          : "Riwayat Copy RN1 belum tersedia. Coba Refresh.";
      }),
      requestJson(DATA_ROOT + "polymarket_rn1_trial.json").then((payload) => {
        if (payload.schema_version !== 1 || !Array.isArray(payload.recent)) throw new Error("Unexpected RN1 trial ledger");
        rn1Trial = payload;
        renderRn1Trial();
      }).catch(() => {
        byId("pm-rn1-trial-status").textContent = rn1Trial
          ? "Update belum tersedia. Hasil uji terakhir masih ditampilkan."
          : "Hasil uji RN1 belum tersedia. Coba Refresh.";
      }),
    ]);
  } finally {
    button.disabled = false;
  }
}

async function soccerSlugs(rows) {
  const slugs = [...new Set(rows.map((row) => row.event_slug).filter((slug) => /^[a-z0-9-]+$/.test(slug)))];
  const pages = [];
  for (let i = 0; i < slugs.length; i += 25) {
    const params = new URLSearchParams({ tag_id: SOCCER_TAG, closed: "any", limit: "100" });
    for (const slug of slugs.slice(i, i + 25)) params.append("slug", slug);
    pages.push(requestJson(`${SPORTS_EVENTS}?${params}`));
  }
  const events = (await Promise.all(pages)).flatMap((page) => {
    if (!Array.isArray(page.events)) throw new Error("Unexpected events response");
    return page.events;
  });
  return new Set(events.map((event) => event.slug));
}

async function positionForecasts(payload, positions) {
  if (payload?.schema_version !== 1 || !Array.isArray(payload.forecasts)) return new Map();
  const slugs = new Set(positions.map((row) => row.event_slug));
  const contracts = [];
  for (const row of payload.forecasts) {
    if (!isFreshForecast(row) || row.vetoed || !row.polymarket) continue;
    const { slug, quotes, market_ids: ids, extra_markets: extras } = row.polymarket;
    if (slugs.has(slug)) {
      for (const outcome of SOCCER_OUTCOMES) {
        const fair = row.probabilities[outcome];
        contracts.push({ market: { id: ids?.[outcome], ...quotes?.[outcome] }, slugs: [slug],
          xi: row.xi_confirmed, sides: [["yes", fair], ["no", 1 - fair]] });
      }
    }
    for (const market of Object.values(extras || {})) {
      if (!slugs.has(slug) && !slugs.has(market.event_slug)) continue;
      const names = market.primary_key?.startsWith("over_") ? ["over", "under"] : ["yes", "no"];
      contracts.push({ market, slugs: [slug, market.event_slug], xi: row.xi_confirmed,
        sides: names.map((name, index) => [name, row.totals?.[index ? market.secondary_key : market.primary_key]]) });
    }
  }
  const needIds = contracts.filter(({ market }) => !market.condition_id || !market.primary_token).map(({ market }) => market.id);
  const refreshed = needIds.length ? await fetchLiveQuotes(needIds).catch(() => new Map()) : new Map();
  const matches = new Map();
  for (const position of positions) {
    const condition = String(position.condition_id || "").toLowerCase();
    const token = String(position.token_id || "");
    const outcome = String(position.outcome || "").trim().toLowerCase();
    const candidates = [];
    for (const contract of contracts) {
      if (!contract.slugs.includes(position.event_slug)) continue;
      const market = refreshed.get(contract.market.id) ?? contract.market;
      const marketCondition = String(market.condition_id || "").toLowerCase();
      if (condition && marketCondition && condition !== marketCondition) continue;
      const side = contract.sides.findIndex(([name]) => name === outcome);
      if (side < 0) continue;
      const marketToken = String((side === 0 ? market.primary_token : market.secondary_token) || "");
      const verified = token && marketToken ? token === marketToken : condition && condition === marketCondition;
      if (!verified) continue;
      const fair = contract.sides[side][1];
      if (Number.isFinite(fair) && fair >= 0 && fair <= 1) candidates.push({ fair, xi: contract.xi });
    }
    if (candidates.length === 1) matches.set(position, candidates[0]);
  }
  return matches;
}

function positionSignal(row, forecast) {
  const market = parsed(row.current_price);
  if (!forecast) return ["—", "REVIEW · Forecast unavailable"];
  const fair = `${(forecast.fair * 100).toFixed(1)}%`;
  if (!forecast.xi) return [fair, "REVIEW · Pre-XI"];
  if (!(market > 0 && market < 1)) return [fair, "REVIEW · Price unavailable"];
  if (market > forecast.fair + 1e-8) return [fair, "TAKE PROFIT · Market > Model"];
  if (market < forecast.fair - 1e-8) return [fair, "HOLD · +EV"];
  return [fair, "REVIEW · Market ≈ Model"];
}

const liveButton = () => byId("pm-live-form").querySelector('[type="submit"]');

async function loadLiveTrading() {
  const button = liveButton();
  const address = byId("pm-live-address").value.trim();
  const status = byId("pm-live-status");
  if (button.disabled || !validAddress(address)) return;
  const request = ++liveRequest;
  button.disabled = true;
  status.textContent = "Memuat profil dan mencocokkan kontrak sepak bola…";
  for (const id of ["pm-live-positions", "pm-live-trades"]) byId(id).replaceChildren();
  try {
    const profile = ["positions", "trades"].map(async (endpoint) => {
      const query = new URLSearchParams({ user: address, limit: "50" });
      if (endpoint === "trades") query.set("taker_only", "false");
      const response = await requestJson(`${PROFILE_API}${endpoint}?${query}`);
      if (!Array.isArray(response.data)) throw new Error("Unexpected profile response");
      return response.data;
    });
    const [positions, trades, forecasts] = await Promise.all([
      ...profile, requestJson(DATA_ROOT + "polymarket_soccer.json").catch(() => null),
    ]);
    if (request !== liveRequest) return;
    try { localStorage.setItem(WALLET_KEY, address); } catch { /* Storage can be disabled. */ }
    const [soccer, fairPrices] = await Promise.all([
      soccerSlugs([...positions, ...trades]), positionForecasts(forecasts, positions),
    ]);
    if (request !== liveRequest) return;
    const current = positions.filter((row) => soccer.has(row.event_slug));
    const history = trades.filter((row) => soccer.has(row.event_slug));
    byId("pm-live-positions").innerHTML = table(
      ["Market", "Sisi", "Share", "Harga rata-rata", "Harga pasar", "Fair Engine Bola", "Sinyal model", "Nilai kini", "P&L"],
      current.map((row) => {
        const [fair, signal] = positionSignal(row, fairPrices.get(row));
        const tone = signal.startsWith("HOLD") ? "pm-positive" : "pm-caution";
        return [fixtureLink(row.title || row.event_title, row.event_slug), esc(row.outcome),
          esc(shares(row.current_size)), esc(price(row.avg_price)), esc(price(row.current_price)), esc(fair),
          `<span class="pm-position-signal ${tone}">${esc(signal)}</span>`,
          esc(money(row.current_value)), esc(money(row.total_pnl))];
      }),
      "Belum ada posisi sepak bola yang terverifikasi dalam hasil ini.");
    byId("pm-live-trades").innerHTML = table(
      ["Market", "Transaksi", "Share", "Harga", "Waktu AMT"],
      history.map((row) => [fixtureLink(row.title, row.event_slug), esc(`${row.side} ${row.outcome}`),
        esc(shares(row.size)), esc(price(row.price)), esc(stamp(row.timestamp))]),
      "Belum ada transaksi sepak bola yang terverifikasi dalam hasil ini.");
    status.textContent = `Mode pemantauan · ${current.length} posisi · ${history.length} transaksi sepak bola dari 50 entri terbaru.`;
  } catch {
    if (request === liveRequest) status.textContent = "Data profil belum bisa dimuat. Periksa alamat profil dan coba lagi.";
  } finally {
    if (request === liveRequest) button.disabled = false;
  }
}

export function loadSavedLiveTrading() {
  let saved;
  try { saved = localStorage.getItem(WALLET_KEY); } catch { return; }
  if (!saved || !validAddress(saved)) return;
  const input = byId("pm-live-address");
  if (!input.value.trim()) input.value = saved;
  if (input.value.trim().toLowerCase() === saved.toLowerCase()) return loadLiveTrading();
}

function clearLiveTrading() {
  liveRequest++;
  try { localStorage.removeItem(WALLET_KEY); } catch { /* Storage can be disabled. */ }
  byId("pm-live-address").value = "";
  byId("pm-live-status").textContent = "Mode pemantauan · Masukkan alamat profil publik Polymarket.";
  for (const id of ["pm-live-positions", "pm-live-trades"]) byId(id).replaceChildren();
  liveButton().disabled = false;
  byId("pm-live-address").focus();
}

byId("pm-paper-refresh").addEventListener("click", loadPaperTrading);
byId("pm-paper-filter").addEventListener("change", renderPaperTrading);
byId("pm-rn1-refresh").addEventListener("click", loadRn1Paper);
byId("pm-rn1-filter").addEventListener("change", () => { if (rn1Ledger) renderRn1Paper(); });
byId("pm-rn1-trial-dimension").addEventListener("change", () => { if (rn1Trial) renderRn1Trial(); });
byId("pm-live-form").addEventListener("submit", (event) => {
  event.preventDefault();
  loadLiveTrading();
});
byId("pm-live-clear").addEventListener("click", clearLiveTrading);
