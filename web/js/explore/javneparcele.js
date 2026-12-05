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
const LOAD_ZOOM = 15, SHOW_ZOOM = 14, MAX_AGE = 30 * 86400e3, CELL = 0.05, BATCH = 80;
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
  // Drawn per 256-px tile on canvas (like vector tiles), not as Leaflet polygons: with ~20 000
  // parcels in a Ljubljana view, Leaflet re-projected every polygon on each zoom step (≈200 ms
  // freezes). A tile draws only the parcels whose box touches it; clicks find the parcel by
  // point-in-polygon. Only KOs near the view are drawn ("render distance") and only the last
  // MEM_KOS stay in memory; others come back from the store in a moment.
  const MEM_KOS = 16;
  const loaded = new Map();   // ko → data, least recently used first
  const idx = new Map();      // ko → { bb: [w,s,e,n], items: [{ p, bb }] }  (not stored, rebuilt on load)
  const drawn = new Set();    // KOs currently drawn
  let op = opacity ?? 0.85, busy = false, queue = Promise.resolve(), pending = false;

  const g = new (L.GridLayer.extend({
    createTile(coords) {
      const t = document.createElement("canvas"), dpr = Math.min(2, window.devicePixelRatio || 1);
      t.width = t.height = 256 * dpr;
      drawTile(t.getContext("2d"), coords, dpr);
      return t;
    },
  }))({ pane: "vectors", minZoom: SHOW_ZOOM, maxZoom: 20, keepBuffer: 1, updateWhenZooming: false, attribution: ATTR });

  const remember = (id, data) => {   // LRU: forget the oldest KOs that are not drawn
    loaded.delete(id); loaded.set(id, data);
    if (!idx.has(id)) idx.set(id, indexKo(data));
    for (const old of [...loaded.keys()]) { if (loaded.size <= MEM_KOS) break; if (!drawn.has(old) && old !== id) { loaded.delete(old); idx.delete(old); } }
  };
  const draw = (data) => { if (!drawn.has(data.ko)) { drawn.add(data.ko); repaint(); } };
  const undraw = (id) => { if (drawn.delete(id)) repaint(); };
  let repaintTimer = 0;
  const repaint = () => { clearTimeout(repaintTimer); repaintTimer = setTimeout(() => g._map && g.redraw(), 30); };

  // web-mercator pixel at zoom z (same as map.project, without object churn)
  function drawTile(ctx, coords, dpr) {
    const n = 256 * 2 ** coords.z, ox = coords.x * 256, oy = coords.y * 256;
    const px = (lng) => (lng + 180) / 360 * n - ox;
    const py = (lat) => { const s = Math.sin(lat * Math.PI / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n - oy; };
    const lng0 = ox / n * 360 - 180, lng1 = (ox + 256) / n * 360 - 180;
    const lat = (y) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI;
    const lat0 = lat(oy + 256), lat1 = lat(oy);
    ctx.scale(dpr, dpr);
    ctx.lineWidth = 1.5; ctx.lineJoin = "round";
    for (const ko of drawn) {
      const ix = idx.get(ko);
      if (!ix || ix.bb[0] > lng1 || ix.bb[2] < lng0 || ix.bb[1] > lat1 || ix.bb[3] < lat0) continue;
      for (const { p, bb } of ix.items) {
        if (bb[0] > lng1 || bb[2] < lng0 || bb[1] > lat1 || bb[3] < lat0) continue;
        const col = JP_TIPI[p.o[0]?.[1]]?.color || "#334155";
        ctx.beginPath();
        for (const poly of polygons(p.g)) for (const ring of poly) {
          ring.forEach(([x, y], i) => (i ? ctx.lineTo(px(x), py(y)) : ctx.moveTo(px(x), py(y))));
          ctx.closePath();
        }
        ctx.globalAlpha = 0.28 * op; ctx.fillStyle = col; ctx.fill("evenodd");
        ctx.globalAlpha = op; ctx.strokeStyle = col; ctx.stroke();
      }
    }
  }

  // click → the parcel under the pointer (top-most drawn KO first)
  function onClick(e) {
    if (map.getZoom() < SHOW_ZOOM) return;
    const { lat, lng } = e.latlng;
    for (const ko of [...drawn].reverse()) {
      const ix = idx.get(ko);
      if (!ix || lng < ix.bb[0] || lng > ix.bb[2] || lat < ix.bb[1] || lat > ix.bb[3]) continue;
      for (const { p, bb } of ix.items) {
        if (lng < bb[0] || lng > bb[2] || lat < bb[1] || lat > bb[3]) continue;
        if (polygons(p.g).some((poly) => inRings(lng, lat, poly))) {
          L.popup({ maxWidth: 340, autoPanPadding: [40, 40] }).setLatLng(e.latlng).setContent(popup(p, loaded.get(ko))).openOn(map);
          return;
        }
      }
    }
  }
  const status = (note = "", warn = []) => setLiveStatus("javne_parcele", {
    label: "🏛️ Javne parcele",
    time: Math.max(0, ...[...loaded.values()].map((d) => d.ts)) || null,
    note, warn, busy,
    onRefresh: () => refresh(true),
  });

  async function ensureKo({ id, naziv }, force) {
    if (loaded.has(id) && !force) { remember(id, loaded.get(id)); return draw(loaded.get(id)); }
    const key = `jp-ko-${id}`;
    if (!IS_WEB && !force) {
      const saved = await store.get(key, null);
      if (saved?.v === DATA_VERSION && Date.now() - saved.ts < MAX_AGE) { remember(id, saved); return draw(saved); }
    }
    status(`nalagam ${naziv} …`);
    const data = await loadKo(id, naziv, (i, n) => n > BATCH && status(`nalagam ${naziv} (${i}/${n} parcel) …`));
    if (!IS_WEB) store.set(key, data, 0);   // web: memory only (browser storage is small)
    undraw(id);
    idx.delete(id);   // a reload brings new shapes → rebuild the index
    remember(id, data);
    draw(data);
  }

  function refresh(force = false) {
    if (pending && !force) return queue;   // one queued refresh is enough: it reads the view when it runs
    pending = true;
    queue = queue.then(async () => {
      pending = false;
      if (!g._map) return;
      const z = map.getZoom();
      // drop what is far from the view (it stays in memory / the store); below zoom 14 the parcels
      // are specks and Leaflet would re-project tens of thousands of polygons on every zoom step
      const nb = map.getBounds().pad(0.25);
      for (const id of [...drawn]) {
        const bb = idx.get(id)?.bb;
        if (z < SHOW_ZOOM || !bb || bb[0] > nb.getEast() || bb[2] < nb.getWest() || bb[1] > nb.getNorth() || bb[3] < nb.getSouth()) undraw(id);
      }
      if (z < LOAD_ZOOM) { status(drawn.size ? `približaj (povečava ${LOAD_ZOOM}+) za nova območja` : `vidno od povečave ${LOAD_ZOOM}`); return; }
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
          if (!g._map) break;
          if (!k.bounds.intersects(map.getBounds())) continue;   // the user moved on meanwhile → don't load it
          try { await ensureKo(k, force); } catch (e) { warn.push(`${k.naziv}: ${e.message}`); }
        }
      } catch (e) { warn.push(e.message); }
      busy = false;
      const n = [...drawn.keys()].reduce((s, id) => s + (loaded.get(id)?.parcels.length || 0), 0);
      status(`${n.toLocaleString("sl-SI")} javnih parcel v ${drawn.size} KO`, warn);
      if (force && warn.length) toast(`Javne parcele: ${warn[0]}`, "err", 4000);
    });
    return queue;
  }

  const onMove = () => refresh();
  g.on("add", () => { map.on("moveend", onMove); map.on("click", onClick); refresh(); });
  g.on("remove", () => { map.off("moveend", onMove); map.off("click", onClick); removeLiveStatus("javne_parcele"); drawn.clear(); loaded.clear(); idx.clear(); });
  g.setOpacity = (v) => { op = v; repaint(); return g; };   // the colours carry the opacity, the tile pane stays opaque
  return g;
}

const polygons = (geom) => (geom.type === "MultiPolygon" ? geom.coordinates : geom.type === "Polygon" ? [geom.coordinates] : []);
function indexKo(data) {
  const all = [Infinity, Infinity, -Infinity, -Infinity];
  const items = data.parcels.map((p) => {
    const bb = [Infinity, Infinity, -Infinity, -Infinity];
    for (const poly of polygons(p.g)) for (const [x, y] of poly[0] || []) {
      if (x < bb[0]) bb[0] = x; if (y < bb[1]) bb[1] = y; if (x > bb[2]) bb[2] = x; if (y > bb[3]) bb[3] = y;
    }
    all[0] = Math.min(all[0], bb[0]); all[1] = Math.min(all[1], bb[1]); all[2] = Math.max(all[2], bb[2]); all[3] = Math.max(all[3], bb[3]);
    return { p, bb };
  });
  return { bb: all, items };
}
// even-odd point in polygon (outer ring + holes)
function inRings(x, y, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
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
