const DATA_ROOT = location.hostname === "enginebola.web.id"
  ? "https://raw.githubusercontent.com/arnoldkarstark-art/obsidian-diamond-v18/main/data/" : "./data/";
const PROFILE_API = "https://data-api.polymarket.com/v2/";
const SPORTS_EVENTS = "https://gamma-api.polymarket.com/events/keyset";
const SOCCER_TAG = "100350";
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
    `${esc(`${row.side} ${row.label}`)}${row.fatigue_haircut ? "<br><small>Fatigue · ½ batas posisi</small>" : ""}`,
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

async function loadLiveTrading(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button");
  const address = byId("pm-live-address").value.trim();
  const status = byId("pm-live-status");
  if (button.disabled || !/^0x[0-9a-f]{40}$/i.test(address)) return;
  button.disabled = true;
  status.textContent = "Memuat profil dan mencocokkan kontrak sepak bola…";
  for (const id of ["pm-live-positions", "pm-live-trades"]) byId(id).replaceChildren();
  try {
    const [positions, trades] = await Promise.all(["positions", "trades"].map(async (endpoint) => {
      const query = new URLSearchParams({ user: address, limit: "50" });
      if (endpoint === "trades") query.set("taker_only", "false");
      const response = await requestJson(`${PROFILE_API}${endpoint}?${query}`);
      if (!Array.isArray(response.data)) throw new Error("Unexpected profile response");
      return response.data;
    }));
    const soccer = await soccerSlugs([...positions, ...trades]);
    const current = positions.filter((row) => soccer.has(row.event_slug));
    const history = trades.filter((row) => soccer.has(row.event_slug));
    byId("pm-live-positions").innerHTML = table(
      ["Market", "Sisi", "Share", "Harga rata-rata", "Nilai kini", "P&L"],
      current.map((row) => [fixtureLink(row.title || row.event_title, row.event_slug), esc(row.outcome),
        esc(shares(row.current_size)), esc(price(row.avg_price)), esc(money(row.current_value)), esc(money(row.total_pnl))]),
      "Belum ada posisi sepak bola yang terverifikasi dalam hasil ini.");
    byId("pm-live-trades").innerHTML = table(
      ["Market", "Transaksi", "Share", "Harga", "Waktu AMT"],
      history.map((row) => [fixtureLink(row.title, row.event_slug), esc(`${row.side} ${row.outcome}`),
        esc(shares(row.size)), esc(price(row.price)), esc(stamp(row.timestamp))]),
      "Belum ada transaksi sepak bola yang terverifikasi dalam hasil ini.");
    status.textContent = `Mode pemantauan · ${current.length} posisi · ${history.length} transaksi sepak bola dari 50 entri terbaru.`;
  } catch {
    status.textContent = "Data profil belum bisa dimuat. Periksa alamat profil dan coba lagi.";
  } finally {
    button.disabled = false;
  }
}

byId("pm-paper-refresh").addEventListener("click", loadPaperTrading);
byId("pm-paper-filter").addEventListener("change", renderPaperTrading);
byId("pm-live-form").addEventListener("submit", loadLiveTrading);
