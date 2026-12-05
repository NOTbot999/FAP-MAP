// "Promet v živo" — live traffic from NAP Slovenija (nap.si), through the app's own backend proxy
// (/api/nap/data?sloj=<key>; desktop app.py + nap_proxy.py, Android NapProxy.java). The app never
// sees NAP credentials. Dataset configuration: web/data/nap_datasets.json (codes editable in the panel).
//   • every GeoJSON dataset = its own layer (Sloji → Promet v živo), refreshed by its own interval,
//     only while the layer is on and the window is visible
//   • last good response stored locally → shown offline with "Podatki z dne …, brez povezave"
//   • "Prometno poročilo" (JSON text) is shown in the Promet panel and offered to the AI assistant
import { map, toggleOverlay } from "../map/map.js";
import { api, store, IS_WEB } from "../services/api.js";
import { esc, toast, fromD48, fromD96 } from "../shared/util.js";
import { icon } from "../shared/icons.js";
import { setLiveStatus, removeLiveStatus, fmtTime } from "../map/livestatus.js";

const ATTR = "Promet: NAP Slovenija (CC BY-SA 4.0)";
const WEB_NOTE = "Promet v živo deluje v aplikaciji za Windows in Android — prijava v NAP potrebuje strežnik (backend proxy), ki ga spletna stran nima.";
let napStatus = null;            // from /api/nap/status
const sampleLogged = new Set();
const lastOk = {};               // key → { ts, data, offline, error }
let report = null;               // { ts, data, offline, error }

export async function loadNapStatus(force = false) {
  if (napStatus && !force) return napStatus;
  if (IS_WEB) { napStatus = { web: true, configured: false, datasets: {} }; return napStatus; }
  try { napStatus = await api("/api/nap/status"); } catch (e) { napStatus = { error: e.message, datasets: {} }; }
  return napStatus;
}

// one fetch through the proxy; falls back to the stored copy
async function getDataset(key) {
  const cacheKey = `nap_${key}`;
  try {
    if (IS_WEB) throw Object.assign(new Error(WEB_NOTE), { status: 0 });
    const data = await api(`/api/nap/data?sloj=${encodeURIComponent(key)}`);
    const rec = { ts: Date.now(), data };
    store.set(cacheKey, rec, 0);
    if (!sampleLogged.has(key)) {           // field names aren't known yet → show one example
      sampleLogged.add(key);
      const f = data?.features?.[0];
      console.info(`NAP »${key}«: ${data?.features?.length ?? "?"} featurejev; primer:`, f ? JSON.parse(JSON.stringify(f)) : data);
    }
    return { ...rec, offline: false, error: null };
  } catch (e) {
    const saved = await store.get(cacheKey, null);
    return { ts: saved?.ts || null, data: saved?.data || null, offline: !!saved, error: e.message };
  }
}

// ── styling per dataset (field names as NAP sends them, checked 5. 12. 2026) ──
// dogodki / dela: { cesta, vzrok, kategorija, opis, dodatnoPojasnilo, updated, IsConfirmed }
export const VZROK_BARVE = {
  "Nesreča": "#dc2626", "Zastoj": "#f97316", "Delo": "#eab308", "Vreme": "#2563eb",
  "Ovire": "#9333ea", "Tovornjaki": "#475569",
};
// stevci: stevci_stat 1 normalen, 2 povečan, 3 zgoščen, 6 ni prometa, 0 ni podatka
export const STEVCI_BARVE = { 1: ["#16a34a", "normalen promet"], 2: ["#eab308", "povečan promet"], 3: ["#dc2626", "zgoščen promet"], 6: ["#94a3b8", "ni prometa"], 0: ["#cbd5e1", "ni podatka"] };
// veter: burja_sunki (km/h)
export const SUNKI = [[40, "#16a34a"], [60, "#eab308"], [80, "#f97316"], [Infinity, "#dc2626"]];
// naklon: |Gradient| je delež (0,05 = 5 %)
export const NAKLON = [[2, "#16a34a"], [4, "#eab308"], [6, "#f97316"], [Infinity, "#dc2626"]];
const step = (steps, v) => steps.find(([max]) => v < max)?.[1] || steps[steps.length - 1][1];

export function stilSloja(feature, key) {
  const p = feature?.properties || {};
  if (key === "stevci") return { fillColor: (STEVCI_BARVE[p.stevci_stat] || STEVCI_BARVE[0])[0], radius: 4.5 };
  if (key === "veter") return { fillColor: step(SUNKI, parseFloat(p.burja_sunki) || 0), radius: 8 };
  if (key === "naklon") return { color: step(NAKLON, Math.abs(+p.Gradient || 0) * 100), weight: 4 };
  if (key === "dogodki" || key === "dela") return { fillColor: VZROK_BARVE[p.vzrok] || "#64748b", radius: key === "dela" ? 6 : 7 };
  return { color: "#475569", fillColor: "#64748b", weight: 4, radius: 7 };
}

const fmtNapTime = (s) => { const d = new Date(s); return isNaN(d) ? String(s || "") : d.toLocaleString("sl-SI", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }); };
const row = (k, v) => (v == null || v === "" ? "" : `<tr><th>${esc(k)}</th><td>${esc(String(v))}</td></tr>`);
// readable cards for the known datasets; anything else falls back to the raw table
function knownPopup(key, p) {
  if (key === "dogodki" || key === "dela") {
    return `<b><i class="nap-dot" style="background:${VZROK_BARVE[p.vzrok] || "#64748b"}"></i> ${esc(p.vzrok || "Dogodek")} — ${esc(p.cesta || "")}</b>
      <div>${esc(p.opis || "")}</div>${p.dodatnoPojasnilo ? `<div class="small">${esc(p.dodatnoPojasnilo)}</div>` : ""}
      <div class="small muted">Posodobljeno ${esc(fmtNapTime(p.updated))}${p.IsConfirmed === "False" ? " · nepotrjeno" : ""}</div>`;
  }
  if (key === "stevci") {
    const [col, txt] = STEVCI_BARVE[p.stevci_stat] || STEVCI_BARVE[0];
    return `<b><i class="nap-dot" style="background:${col}"></i> ${esc(p.stevci_cestaOpis || "")} ${esc(p.stevci_lokacijaOpis || "")}</b>
      <div>${esc(txt)} · ${/^smer\b/i.test(p.stevci_smerOpis || "") ? "" : "smer "}${esc(p.stevci_smerOpis || "")} ${esc(p.stevci_pasOpis || "")}</div>
      <table>${row("Število vozil", p.stevci_stev)}${row("Hitrost", p.stevci_hit && `${p.stevci_hit} km/h`)}${row("Omejitev", p.stevci_vmax && `${p.stevci_vmax} km/h`)}${row("Razmik", p.stevci_gap && `${p.stevci_gap} s`)}${row("Zasedenost", p.stevci_occ && `${p.stevci_occ} %`)}${row("Regija", p.stevci_regija)}</table>
      <div class="small muted">Meritev ${esc(p.stevci_datum || "")} ${esc(p.stevci_ura || "")}</div>`;
  }
  if (key === "veter") {
    return `<b>🌬️ ${esc(p.title || "")}</b>
      <table>${row("Veter", p.burja_veter && `${p.burja_veter} km/h`)}${row("Sunki", p.burja_sunki && `${p.burja_sunki} km/h`)}</table>
      <div class="small muted">Posodobljeno ${esc(fmtNapTime(p.updated))}</div>`;
  }
  if (key === "naklon") {
    const g = (+p.Gradient || 0) * 100;
    return `<b>Naklon ${g >= 0 ? "+" : ""}${g.toFixed(1)} %</b>
      <table>${row("Cesta (odsek)", p.Road)}${row("Stacionaža", p.StationFrom != null && `${Math.round(p.StationFrom)}–${Math.round(p.StationTo)} m`)}</table>`;
  }
  return null;
}

const IMG_RE = /^https?:\/\/\S+\.(jpe?g|png|gif|webp)(\?\S*)?$/i;
function popupHtml(name, props, key) {
  const known = knownPopup(key, props || {});
  if (known) return `<div class="pop stack st-pop" style="min-width:240px;max-width:340px">${known}<div class="small muted">${ATTR}</div></div>`;
  const rows = [], imgs = [];
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === "" || (Array.isArray(v) && !v.length)) continue;
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    if (typeof v === "string" && IMG_RE.test(v)) imgs.push(v);
    rows.push(`<tr><th>${esc(k)}</th><td>${esc(s.length > 600 ? s.slice(0, 600) + " …" : s)}</td></tr>`);
  }
  return `<div class="pop stack st-pop" style="min-width:240px;max-width:340px">
    <b>🚦 ${esc(name)}</b>
    ${imgs.map((u) => `<img class="nap-img" src="${esc(u)}" alt="Slika kamere" loading="lazy">`).join("")}
    <div class="st-all"><table>${rows.join("") || '<tr><td class="muted">Ni podatkov.</td></tr>'}</table></div>
    <div class="small muted">${ATTR}</div></div>`;
}

function statusRow(lid, ime, rec, configured) {
  setLiveStatus(lid, {
    label: `🚦 ${ime}`,
    time: rec?.ts || null,
    note: !configured ? "ni nastavljeno — vpiši kodo nabora (panel Promet)" : rec?.offline ? `Podatki z dne ${fmtTime(rec.ts)}, brez povezave` : "",
    warn: rec?.error && !rec?.offline ? [rec.error] : rec?.offline && rec?.error ? [rec.error] : [],
    onRefresh: configured ? () => layers.get(lid)?._refresh(true) : null,
  });
}

// NAP datasets come in different systems: counters in D48/GK (EPSG:3912), the rest in WGS84.
// Leaflet assumes WGS84, so projected coordinates would land far outside the map.
function coordsFor(data) {
  const crs = String(data?.crs?.properties?.name || "");
  return /3912/.test(crs) ? (c) => L.latLng(...fromD48(c[0], c[1]))
    : /3794/.test(crs) ? (c) => L.latLng(...fromD96(c[0], c[1]))
    : (c) => (Math.abs(c[0]) > 180 ? L.latLng(...fromD48(c[0], c[1])) : L.latLng(c[1], c[0]));
}

// ── "Promet na cestah": counters drawn as coloured road stretches ──
// DARS road geometry (b2b.dars.road-gradient: LineStrings with Road = odsek, StationFrom/To in m,
// one odsek per carriageway direction, e.g. 0047 / 0647) is matched with the counters
// (stevci_odsek, stevci_stacionaza): every road piece takes the state of the nearest counter on
// the same odsek within MAX_GAP metres. Counters on roads without NAP geometry stay dots.
const SEVERITY = { 3: 4, 2: 3, 1: 2, 6: 1, 0: 0 };
const MAX_GAP = 4000;
let roadsP = null;   // DARS road pieces (static, loaded once per session)
function loadRoads() {
  roadsP ||= (async () => {
    const saved = await store.get("nap_naklon", null);
    if (saved?.data?.features?.length) return saved.data;
    const rec = await getDataset("naklon");
    return rec.data;
  })().catch(() => { roadsP = null; return null; });
  return roadsP;
}
async function drawRoadTraffic(g, counters, op, name) {
  const roads = await loadRoads();
  const byOdsek = new Map();   // odsek → [{ st, p }] (worst lane per location)
  const loose = [];            // counters without a road piece
  for (const f of counters?.features || []) {
    const p = f.properties || {};
    const list = byOdsek.get(p.stevci_odsek) || [];
    const st = parseFloat(p.stevci_stacionaza);
    const same = list.find((c) => c.lok === p.stevci_lokacija);
    if (same) { if ((SEVERITY[p.stevci_stat] ?? 0) > (SEVERITY[same.p.stevci_stat] ?? 0)) same.p = p; }
    else list.push({ lok: p.stevci_lokacija, st, p, f, used: false });
    byOdsek.set(p.stevci_odsek, list);
  }
  const pieces = [];
  for (const f of roads?.features || []) {
    const r = f.properties || {}, list = byOdsek.get(r.Road);
    if (!list || r.StationFrom == null) continue;
    const mid = (r.StationFrom + r.StationTo) / 2;
    let best = null, gap = Infinity;
    for (const c of list) { const d = Math.abs(c.st - mid); if (d < gap) { gap = d; best = c; } }
    if (!best || gap > MAX_GAP) continue;
    best.used = true;
    pieces.push({ type: "Feature", geometry: f.geometry, properties: { ...best.p, _road: r.Road, _from: r.StationFrom, _to: r.StationTo } });
  }
  for (const list of byOdsek.values()) for (const c of list) if (!c.used) loose.push(c);
  // other roads: bundled OSM stretches around each counter (tools/build_counter_roads.py);
  // a location without one stays a dot
  const osm = (await loadCounterRoads())?.lines || {};
  const looseByLok = new Map();
  for (const c of loose) {
    const prev = looseByLok.get(c.lok);
    if (!prev || (SEVERITY[c.p.stevci_stat] ?? 0) > (SEVERITY[prev.p.stevci_stat] ?? 0)) looseByLok.set(c.lok, c);
  }
  const osmLines = [], dots = [];
  for (const c of looseByLok.values()) {
    const runs = osm[c.lok];
    if (runs?.length) osmLines.push({ type: "Feature", geometry: { type: "MultiLineString", coordinates: runs.map((r) => r.map(([la, lo]) => [lo, la])) }, properties: { ...c.p, _osm: true } });
    else dots.push(c.f);
  }
  g.clearLayers();
  g.addLayer(L.geoJSON({ type: "FeatureCollection", features: osmLines }, {
    pane: "vectors",
    style: (f) => ({ color: (STEVCI_BARVE[f.properties.stevci_stat] || STEVCI_BARVE[0])[0], weight: 4, opacity: op, lineCap: "round" }),
    onEachFeature: (f, l) => l.bindPopup(() => `<div class="pop stack st-pop" style="min-width:240px;max-width:340px">${knownPopup("stevci", f.properties)}
      <div class="small muted">Odsek ceste do 1 km okoli števca (geometrija © OpenStreetMap)</div>
      <div class="small muted">${ATTR}</div></div>`, { maxWidth: 360 }),
  }));
  g.addLayer(L.geoJSON({ type: "FeatureCollection", features: pieces }, {
    pane: "vectors",
    style: (f) => ({ color: (STEVCI_BARVE[f.properties.stevci_stat] || STEVCI_BARVE[0])[0], weight: 5, opacity: op, lineCap: "round" }),
    onEachFeature: (f, l) => l.bindPopup(() => `<div class="pop stack st-pop" style="min-width:240px;max-width:340px">${knownPopup("stevci", f.properties)}
      <div class="small muted">Odsek ${esc(f.properties._road)}, ${Math.round(f.properties._from)}–${Math.round(f.properties._to)} m · barva najbližjega števca</div>
      <div class="small muted">${ATTR}</div></div>`, { maxWidth: 360 }),
  }));
  g.addLayer(L.geoJSON({ type: "FeatureCollection", features: dots, crs: counters.crs }, {
    pane: "vectors",
    coordsToLatLng: coordsFor(counters),
    pointToLayer: (f, ll) => L.circleMarker(ll, { ...stilSloja(f, "stevci"), color: "#fff", weight: 1, fillOpacity: op, pane: "top" }),
    onEachFeature: (f, l) => l.bindPopup(() => popupHtml(name, f.properties, "stevci"), { maxWidth: 360 }),
  }));
  return { pieces: pieces.length, osm: osmLines.length, dots: dots.length, roads: !!roads };
}
let counterRoadsP = null;
const loadCounterRoads = () => (counterRoadsP ||= fetch("data/stevci_ceste.json").then((r) => r.json()).catch(() => { counterRoadsP = null; return null; }));

const layers = new Map();   // layer id → active layer
function napLayer(cfg, opacity) {
  const key = cfg.dataset, lid = cfg.id;
  const g = L.featureGroup();
  let timer = null, op = opacity;
  g.getAttribution = () => ATTR;
  const draw = (data) => {
    if (cfg.render === "ceste") {
      if (data) drawRoadTraffic(g, data, op, cfg.name).then((r) => { g._info = r; });
      return;
    }
    g.clearLayers();
    if (!data) return;
    const toLL = coordsFor(data);
    const gj = L.geoJSON(data, {
      pane: "vectors",
      coordsToLatLng: toLL,
      style: (f) => ({ ...stilSloja(f, key), opacity: op }),
      pointToLayer: (f, ll) => L.circleMarker(ll, { ...stilSloja(f, key), color: "#fff", weight: key === "stevci" ? 1 : 2, fillOpacity: op, pane: "top" }),
      onEachFeature: (f, l) => l.bindPopup(() => popupHtml(cfg.name, f.properties, key), { maxWidth: 360 }),
    });
    g.addLayer(gj);
  };
  g._refresh = async (manual = false) => {
    const st = await loadNapStatus();
    const ds = st.datasets?.[key];
    const configured = !IS_WEB && !!ds?.configured;
    if (!configured) {
      const saved = await store.get(`nap_${key}`, null);
      if (saved) draw(saved.data);
      statusRow(lid, cfg.name, IS_WEB ? { error: WEB_NOTE } : null, IS_WEB ? true : false);
      return;
    }
    setLiveStatus(lid, { busy: true });
    const rec = await getDataset(key);
    lastOk[key] = rec;
    if (rec.data) draw(rec.data);
    statusRow(lid, cfg.name, rec, true);
    setLiveStatus(lid, { busy: false });
    if (manual && rec.error && !rec.offline) toast(`${cfg.name}: ${rec.error}`, "err", 4000);
  };
  g.on("add", async () => {
    layers.set(lid, g);
    const saved = await store.get(`nap_${key}`, null);   // show the stored copy at once
    if (saved?.data) draw(saved.data);
    await g._refresh();
    const sec = (await loadNapStatus()).datasets?.[key]?.osvezi || 300;
    timer = setInterval(() => { if (document.visibilityState === "visible") g._refresh(); }, Math.max(30, sec) * 1000);
  });
  g.on("remove", () => { clearInterval(timer); layers.delete(lid); removeLiveStatus(lid); });
  g.setOpacity = (v) => { op = v; g.eachLayer((l) => l.setStyle?.({ opacity: v, fillOpacity: v })); };
  return g;
}
export const createNapLayer = (cfg, opacity) => napLayer(cfg, opacity);

// ── Prometno poročilo (text, not a layer) ──
export async function loadTrafficReport() {
  const st = await loadNapStatus();
  if (IS_WEB || !st.datasets?.porocilo?.configured) return report;
  report = await getDataset("porocilo");
  return report;
}
/** For the AI assistant: latest report as plain text (or null). */
export function trafficReportText() {
  const d = report?.data;
  if (!d) return null;
  // NAP sends { features: [{ properties: { datum, opis_a, opis_b, opis_c } }] } with HTML paragraphs
  const props = d.features?.[0]?.properties;
  const pick = (o) => (typeof o === "string" ? o : Array.isArray(o) ? o.map(pick).filter(Boolean).join("\n") : o && typeof o === "object" ? Object.values(o).map(pick).filter(Boolean).join("\n") : "");
  const html = props ? [props.opis_a, props.opis_b, props.opis_c].filter(Boolean).join("\n") : pick(d);
  return html.replace(/<\/(p|li|h\d)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, 8000) || null;
}

// ── Prometni koledar (RSS/Atom text: one entry per day, density forecast) ──
let forecast = null;   // { ts, data (xml text), offline, error }
export async function loadTrafficForecast() {
  const st = await loadNapStatus();
  if (IS_WEB || !st.datasets?.napoved?.configured) return forecast;
  forecast = await getDataset("napoved");
  return forecast;
}
/** Next days of the forecast as [{ date, title, text }] (today first). */
export function trafficForecastDays(n = 7) {
  if (typeof forecast?.data !== "string") return [];
  const doc = new DOMParser().parseFromString(forecast.data, "application/xml");
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return [...doc.getElementsByTagName("entry")].map((e) => ({
    date: new Date(e.getElementsByTagName("updated")[0]?.textContent || ""),
    title: e.getElementsByTagName("title")[0]?.textContent?.trim() || "",
    text: (e.getElementsByTagName("summary")[0]?.textContent || "").replace(/\s*\n\s*/g, " · ").trim(),
  })).filter((d) => !isNaN(d.date) && d.date >= today).sort((a, b) => a.date - b.date).slice(0, n);
}

// ── Panel "Promet v živo" ──
let panelEl = null;
export const trafficPanel = {
  id: "traffic",
  title: "Promet v živo",
  onOpen() { loadNapStatus(true).then(() => { Promise.all([loadTrafficReport(), loadTrafficForecast()]).then(() => panelEl && trafficPanel.render(panelEl)); panelEl && trafficPanel.render(panelEl); }); },
  render(el) {
    panelEl = el;
    const st = napStatus;
    if (!st) { el.innerHTML = `<div class="card"><span class="spinner"></span> Nalagam …</div>`; return; }
    if (st.web) { el.innerHTML = `<div class="help">${esc(WEB_NOTE)}</div>`; return; }
    const rows = Object.entries(st.datasets || {}).map(([k, d]) => `
      <div class="nap-ds">
        <div class="row"><b class="grow">${esc(d.ime)}</b><span class="pill ${d.configured ? "ok" : ""}">${d.configured ? "nastavljeno" : "ni nastavljeno"}</span></div>
        <input class="field" data-code="${esc(k)}" value="${esc(d.code || "")}" placeholder="koda nabora (nap.si → nabor → Več)${d.opomba ? " — " + esc(d.opomba) : ""}">
        <div class="small muted">${d.tip === "json" || d.tip === "rss" ? "besedilo (panel spodaj)" : "sloj na karti"} · osvežitev ${d.osvezi >= 3600 ? Math.round(d.osvezi / 3600) + " h" : d.osvezi >= 60 ? Math.round(d.osvezi / 60) + " min" : d.osvezi + " s"}${lastOk[k]?.ts ? " · zadnja " + fmtTime(lastOk[k].ts) : ""}</div>
      </div>`).join("");
    const rep = trafficReportText();
    el.innerHTML = `
      <div class="help">Podatki: NAP Slovenija — nacionalna točka dostopa (nap.si), licenca CC BY-SA 4.0. Sloje vklopiš v Sloji → <b>Promet v živo</b>.</div>
      <div class="section">
        <div class="section-title">Prijava v NAP</div>
        <div class="card stack">
          <div class="small">${st.configured ? `✅ Prijava nastavljena (${esc(st.user || "")}${st.source === "env" ? ", iz NAP_USER / NAP_PASS" : ""}).` : "❌ Prijava ni nastavljena."}</div>
          ${st.source === "env" ? "" : `<input class="field" id="nap-user" placeholder="NAP uporabniško ime" autocomplete="off">
          <input class="field" id="nap-pass" type="password" placeholder="NAP geslo" autocomplete="new-password">
          <div class="row"><button class="btn sm primary" id="nap-cred">Shrani prijavo</button>${st.configured ? `<button class="btn sm danger" id="nap-cred-del">Odstrani</button>` : ""}</div>
          <div class="small muted">Shrani se samo na tem računalniku/telefonu (izven mape aplikacije), nikoli v spletno stran ali git.</div>`}
        </div>
      </div>
      <div class="section">
        <div class="section-title"><span>Nabori</span><button class="btn sm" id="nap-codes">Shrani kode</button></div>
        <div class="stack">${rows}</div>
      </div>
      <div class="section">
        <div class="section-title"><span>Prometno poročilo</span><button class="btn sm" id="nap-rep">${icon("refresh")} Osveži</button></div>
        <div class="card nap-report">${rep ? esc(rep).replace(/\n/g, "<br>") : `<span class="muted">${st.datasets?.porocilo?.configured ? (report?.error ? esc(report.error) : "Ni podatkov.") : "Nabor »Prometno poročilo« ni nastavljen."}</span>`}
          ${report?.ts ? `<div class="small muted" style="margin-top:6px">${report.offline ? "Podatki z dne " + fmtTime(report.ts) + ", brez povezave" : "Posodobljeno " + fmtTime(report.ts)}</div>` : ""}</div>
      </div>
      <div class="section">
        <div class="section-title"><span>Prometni koledar (napoved)</span><button class="btn sm" id="nap-fc">${icon("refresh")} Osveži</button></div>
        <div class="card nap-report">${(() => {
          const days = trafficForecastDays(7);
          if (!st.datasets?.napoved?.configured) return `<span class="muted">Nabor »Prometni koledar« ni nastavljen.</span>`;
          if (!days.length) return `<span class="muted">${forecast?.error ? esc(forecast.error) : "Ni podatkov."}</span>`;
          return days.map((d) => `<div><b>${esc(d.title.replace(/^Napoved za dan\s*/i, ""))}</b><div class="small">${esc(d.text)}</div></div>`).join("");
        })()}</div>
      </div>`;
    el.onclick = async (e) => {
      const t = e.target.closest("button");
      if (!t) return;
      if (t.id === "nap-cred" || t.id === "nap-cred-del") {
        const user = t.id === "nap-cred" ? el.querySelector("#nap-user").value.trim() : "";
        const pass = t.id === "nap-cred" ? el.querySelector("#nap-pass").value : "";
        if (t.id === "nap-cred" && (!user || !pass)) return toast("Vpiši uporabniško ime in geslo.", "err");
        napStatus = await api("/api/nap/credentials", { method: "POST", body: { user, pass } });
        toast(t.id === "nap-cred" ? "Prijava shranjena." : "Prijava odstranjena.", "ok");
        // first login: switch on the datasets marked "vklop: true" (e.g. Prometni dogodki, Dela na cesti)
        if (napStatus.configured) for (const [k, d] of Object.entries(napStatus.datasets || {})) if (d.vklop && d.configured && (d.tip || "geojson") === "geojson") toggleOverlay(`nap_${k}`, true);
        layers.forEach((l) => l._refresh(true));
        return trafficPanel.render(el);
      }
      if (t.id === "nap-codes") {
        const codes = {};
        el.querySelectorAll("[data-code]").forEach((i) => { codes[i.dataset.code] = i.value.trim(); });
        napStatus = await api("/api/nap/codes", { method: "POST", body: { codes } });
        toast("Kode shranjene.", "ok");
        layers.forEach((l) => l._refresh(true));
        return trafficPanel.render(el);
      }
      if (t.id === "nap-rep") { await loadTrafficReport(); return trafficPanel.render(el); }
      if (t.id === "nap-fc") { await loadTrafficForecast(); return trafficPanel.render(el); }
    };
  },
};
