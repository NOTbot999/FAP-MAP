// "Javne parcele" — land parcels owned by the state, municipalities and other public-law bodies,
// drawn in their own colours over the map (Sloji → Kataster & zemljišča).
//
// Source: GURS kataster nepremičnin, public OGC API – Features (CC BY 4.0), the same approach as the
// javne-parcele tool: per cadastral municipality (KO) the list of legal-person owners
// (LASTNISTVO_PRAVNIH_OSEB) is read and filtered AT ONCE to public-law owners; only then the parcel
// shapes are fetched (PARCELE, by EID). Raw owner lists are never cached (/api/fetch …&nostore=1);
// the app stores only the filtered result per KO (desktop/Android store "jp-ko-<id>", 30 days).
// GURS ignores plain query parameters — only filter-lang=cql-text filters work.
import { map } from "../map/map.js";
import { api, store, IS_WEB } from "../services/api.js";
import { esc, toast, fmtArea } from "../shared/util.js";
import { setLiveStatus, removeLiveStatus } from "../map/livestatus.js";

const API = "https://ipi.eprostor.gov.si/wfs-si-gurs-kn/ogc/features/collections/";
const C_KO = "SI.GURS.KN:KATASTRSKE_OBCINE", C_OWN = "SI.GURS.KN:LASTNISTVO_PRAVNIH_OSEB", C_PARC = "SI.GURS.KN:PARCELE";
const C_RABA = "SI.GURS.KN:PARCELE_X_DEJANSKE_RABE";
const DATA_VERSION = 2;   // 2: + land use (r); stored KOs of an older version are loaded again
const LOAD_ZOOM = 15, MAX_AGE = 30 * 86400e3, CELL = 0.05, BATCH = 80;
const ATTR = "Lastništvo: Geodetska uprava RS, kataster nepremičnin (CC BY 4.0)";

// Owner types and their colours (distinct from the green "Parcele (Kataster)" WMS lines)
export const JP_TIPI = {
  RS: { label: "Republika Slovenija", color: "#dc2626" },
  OBCINA: { label: "občina", color: "#2563eb" },
  SKLAD: { label: "sklad (SKZG, stanovanjski, eko …)", color: "#0d9488" },
  DRZAVNA_DRUZBA: { label: "državna družba (SiDG, DARS, SŽ, ELES …)", color: "#9333ea" },
  DRZAVNI_ORGAN: { label: "državni organ (DRSI, ministrstvo, vlada)", color: "#ea580c" },
};

// Public-law owners: registration number of the Republic, then name rules (on a normalised name:
// lower case, no diacritics). Conservative on purpose — parishes, d.o.o. etc. don't match.
const MS_RS = "5854814000";
const RULES = [
  ["RS", /^republika slovenija\b/],
  ["OBCINA", /^(mestna )?obcina\b/],
  ["SKLAD", /^sklad kmetijskih zemljisc in gozdov\b/],
  ["SKLAD", /\bstanovanjski sklad republike slovenije\b/],
  ["SKLAD", /^javni (stanovanjski |stanovanjsko[- ]?\w* )?sklad\b/],
  ["SKLAD", /^(eko|ekoloski) sklad\b/],
  ["DRZAVNA_DRUZBA", /^slovenski drzavni gozdovi\b/],
  ["DRZAVNA_DRUZBA", /^druzba za avtoceste v republiki sloveniji\b|^dars\b/],
  ["DRZAVNA_DRUZBA", /^slovenske zeleznice\b/],
  ["DRZAVNA_DRUZBA", /^slovenski drzavni holding\b/],
  ["DRZAVNA_DRUZBA", /^druzba za upravljanje terjatev bank\b/],
  ["DRZAVNA_DRUZBA", /^eles\b/],
  ["DRZAVNA_DRUZBA", /^2tdk\b/],
  ["DRZAVNA_DRUZBA", /^druzba za razvoj infrastrukture\b/],
  ["DRZAVNI_ORGAN", /^direkcija republike slovenije za infrastrukturo\b/],
  ["DRZAVNI_ORGAN", /^ministrstvo\b|^vlada republike slovenije\b/],
];
const SP_RE = /\bs\.\s?p\.?$|\bsamostojn\w* podjetni/i;   // sole traders are natural persons → never kept
const norm = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
  .replace(/["'“”„]/g, "").replace(/\s+/g, " ").trim();
export function ownerType(naziv, ms) {
  if (naziv && SP_RE.test(String(naziv).trim())) return null;
  if (ms && String(ms).trim() === MS_RS) return "RS";
  const n = norm(naziv);
  for (const [tip, rx] of RULES) if (rx.test(n)) return tip;
  return null;
}

// ── GURS requests (through the app backend: cached for public data, pass-through for owner lists) ──
const itemsUrl = (coll, cql, limit = 1000) =>
  `${API}${encodeURIComponent(coll)}/items?f=json&limit=${limit}&filter-lang=cql-text&filter=${encodeURIComponent(cql)}`;
const getJSON = (url, persist) =>
  api(`/api/fetch?url=${encodeURIComponent(url)}&ttl=${persist ? 30 * 86400 : 0}${persist ? "" : "&nostore=1"}`);
async function* pages(url, persist) {
  for (let n = 0; url && n < 50; n++) {
    const page = await getJSON(url, persist);
    const feats = page?.features || [];
    yield feats;
    url = feats.length ? page.links?.find((l) => l.rel === "next")?.href : null;
  }
}
const round = (g) => JSON.parse(JSON.stringify(g, (k, v) => (typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v)));

// KOs touching one 0.05° cell (KO shapes are public → cached by the backend), with their extent
const cellKos = new Map();   // "i,j" → Promise<[{id, naziv, bounds}]>
function kosInCell(i, j) {
  const k = `${i},${j}`;
  if (!cellKos.has(k)) {
    const w = i * CELL, s = j * CELL;
    const cql = `BBOX(GEOM,${w.toFixed(2)},${s.toFixed(2)},${(w + CELL).toFixed(2)},${(s + CELL).toFixed(2)})`;
    cellKos.set(k, getJSON(itemsUrl(C_KO, cql, 100), true)
      .then((d) => (d?.features || []).map((f) => ({ id: f.properties.KO_ID, naziv: f.properties.NAZIV, bounds: L.geoJSON(f.geometry).getBounds() })))
      .catch((e) => { cellKos.delete(k); throw e; }));
  }
  return cellKos.get(k);
}

// Land use of a parcel: the most specific type name GURS gives (e.g. "cesta" under infrastructure),
// otherwise the main group ("gozdna zemljišča"). No persons in this collection → cached normally.
const RABA_FIELDS = ["IN3", "IN2", "IN1", "IN", "KG", "PO", "ST", "VZ", "NN"].map((k) => `${k}_VRSTA_DEJANSKE_RABE_NAZIV`);
const rabaLabel = (p) => (RABA_FIELDS.map((k) => p[k]).find((v) => v && String(v).trim()) || p.DEJANSKE_RABE_NAZIV || "").trim();
async function landUse(eids) {
  const out = new Map();   // EID → [[label, share %], …] largest first
  for await (const feats of pages(itemsUrl(C_RABA, `EID_PARCELA IN (${eids.map((e) => `'${e}'`).join(",")})`), true)) {
    for (const f of feats) {
      const p = f.properties || {}, label = rabaLabel(p);
      if (!label) continue;
      const e = String(p.EID_PARCELA), list = out.get(e) || [];
      const same = list.find(([l]) => l === label);
      if (same) same[1] += Number(p.DELEZ) || 0; else list.push([label, Number(p.DELEZ) || 0]);
      out.set(e, list);
    }
  }
  for (const list of out.values()) list.sort((a, b) => b[1] - a[1]);
  return out;
}

// One KO: public owners → parcel shapes (+ land use).
// Result { v, ts, ko, naziv, parcels: [{e, st, a, o: [[naziv, tip]], r: [[raba, delež]], g}] }
async function loadKo(ko, naziv, onStep) {
  const owners = new Map();   // EID → { st, o: [[naziv, tip]] }
  for await (const feats of pages(itemsUrl(C_OWN, `KO_ID=${ko} AND EID_PARCELA IS NOT NULL`), false)) {
    for (const f of feats) {
      const p = f.properties || {};
      const tip = ownerType(p.NAZIV, p.MS_OSEBE);
      if (!tip) continue;   // not a public-law owner → dropped here, never stored
      const e = String(p.EID_PARCELA);
      const rec = owners.get(e) || { st: p.ST_PARCELE, o: [] };
      if (!rec.o.some(([n]) => n === p.NAZIV)) rec.o.push([p.NAZIV, tip]);
      owners.set(e, rec);
    }
  }
  const eids = [...owners.keys()], parcels = [];
  for (let i = 0; i < eids.length; i += BATCH) {
    onStep?.(i, eids.length);
    const b = eids.slice(i, i + BATCH);
    for await (const feats of pages(itemsUrl(C_PARC, `EID_PARCELA IN (${b.map((e) => `'${e}'`).join(",")})`), false)) {
      for (const f of feats) {
        const e = String(f.properties?.EID_PARCELA), rec = owners.get(e);
        if (rec && f.geometry) parcels.push({ e, st: rec.st, a: f.properties.POVRSINA, o: rec.o, g: round(f.geometry) });
      }
    }
    try {   // land use is a nice-to-have: without it the parcels still show
      const raba = await landUse(b);
      for (const p of parcels) if (!p.r && raba.has(p.e)) p.r = raba.get(p.e);
    } catch (e) { console.warn("Javne parcele: raba ni na voljo", e); }
  }
  return { v: DATA_VERSION, ts: Date.now(), ko, naziv, parcels };
}

// ── layer ──
export function createJavneParceleLayer(cfg, opacity) {
  const g = L.featureGroup();
  const loaded = new Map();   // ko → data (in memory for this session)
  const drawn = new Set();
  let op = opacity ?? 0.85, busy = false, queue = Promise.resolve();
  g.getAttribution = () => ATTR;

  const style = (tip) => ({ color: JP_TIPI[tip]?.color || "#334155", weight: 1.5, opacity: op, fillOpacity: 0.28 * op, pane: "vectors" });
  const draw = (data) => {
    if (drawn.has(data.ko)) return;
    drawn.add(data.ko);
    for (const p of data.parcels) {
      const tip = p.o[0]?.[1];
      L.geoJSON(p.g, { style: () => style(tip) })
        .bindPopup(() => popup(p, data), { maxWidth: 340 })
        .addTo(g);
    }
  };
  const status = (note = "", warn = []) => setLiveStatus("javne_parcele", {
    label: "🏛️ Javne parcele",
    time: Math.max(0, ...[...loaded.values()].map((d) => d.ts)) || null,
    note, warn, busy,
    onRefresh: () => refresh(true),
  });

  async function ensureKo({ id, naziv }, force) {
    if (loaded.has(id) && !force) return draw(loaded.get(id));
    const key = `jp-ko-${id}`;
    if (!IS_WEB && !force) {
      const saved = await store.get(key, null);
      if (saved?.v === DATA_VERSION && Date.now() - saved.ts < MAX_AGE) { loaded.set(id, saved); return draw(saved); }
    }
    status(`nalagam ${naziv} …`);
    const data = await loadKo(id, naziv, (i, n) => n > BATCH && status(`nalagam ${naziv} (${i}/${n} parcel) …`));
    loaded.set(id, data);
    if (!IS_WEB) store.set(key, data, 0);   // web: memory only (browser storage is small)
    if (force) { drawn.delete(id); g.clearLayers(); drawn.clear(); for (const d of loaded.values()) draw(d); }
    else draw(data);
  }

  function refresh(force = false) {
    queue = queue.then(async () => {
      if (!g._map) return;
      const z = map.getZoom();
      if (z < LOAD_ZOOM) { status(loaded.size ? `približaj (povečava ${LOAD_ZOOM}+) za nova območja` : `vidno od povečave ${LOAD_ZOOM}`); return; }
      const b = map.getBounds();
      const cells = [];
      for (let i = Math.floor(b.getWest() / CELL); i <= Math.floor(b.getEast() / CELL); i++)
        for (let j = Math.floor(b.getSouth() / CELL); j <= Math.floor(b.getNorth() / CELL); j++) cells.push([i, j]);
      busy = true; status();
      const warn = [];
      try {
        const kos = new Map();
        for (const [i, j] of cells.slice(0, 9)) for (const k of await kosInCell(i, j)) if (k.bounds.intersects(b)) kos.set(k.id, k);
        // the KO under the screen centre first
        const c = map.getCenter();
        const order = [...kos.values()].sort((x, y) => x.bounds.getCenter().distanceTo(c) - y.bounds.getCenter().distanceTo(c));
        for (const k of order) {
          try { await ensureKo(k, force); } catch (e) { warn.push(`${k.naziv}: ${e.message}`); }
        }
      } catch (e) { warn.push(e.message); }
      busy = false;
      const n = [...loaded.values()].reduce((s, d) => s + d.parcels.length, 0);
      status(`${n.toLocaleString("sl-SI")} javnih parcel v ${loaded.size} KO`, warn);
      if (force && warn.length) toast(`Javne parcele: ${warn[0]}`, "err", 4000);
    });
    return queue;
  }

  const onMove = () => refresh();
  g.on("add", () => { map.on("moveend", onMove); refresh(); });
  g.on("remove", () => { map.off("moveend", onMove); removeLiveStatus("javne_parcele"); });
  g.setOpacity = (v) => { op = v; g.eachLayer((l) => l.setStyle?.({ opacity: v, fillOpacity: 0.28 * v })); };
  return g;
}

function popup(p, data) {
  const owners = p.o.map(([n, t]) => `<div><i style="display:inline-block;width:10px;height:10px;border-radius:50%;vertical-align:middle;background:${JP_TIPI[t]?.color}"></i> <b>${esc(n)}</b> <span class="muted small">(${esc(JP_TIPI[t]?.label || t)})</span></div>`).join("");
  return `<div class="pop stack" style="min-width:230px">
    <h3>Parcela ${esc(p.st || "")}</h3>
    <div class="sub">KO ${esc(data.naziv || data.ko)}${p.a ? ` · ${esc(fmtArea(p.a))}` : ""}</div>
    ${p.r?.length ? `<div><span class="muted small">Raba:</span> ${esc(p.r.length === 1 ? p.r[0][0]
      : p.r.map(([l, d]) => `${l} ${Math.round(d)} %`).join(" · "))}</div>` : ""}
    <div class="small muted">Javnopravni lastniki</div>
    ${owners}
    <div class="small muted">Možni so še drugi (zasebni) solastniki — deleži niso prikazani. Za pravne posle preveri izpisek iz zemljiške knjige.</div>
    <div class="small muted">${ATTR}, stanje ${esc(new Date(data.ts).toLocaleDateString("sl-SI"))}</div>
  </div>`;
}
