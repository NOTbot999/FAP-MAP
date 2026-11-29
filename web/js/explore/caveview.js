// 3D pogled jam — terrain of an area of 1–20 × 1–20 D96/TM chunks (the same 1 × 1 km cells as
// "Mreža 1 × 1 km" / LIDAR blocks), built from Terrarium elevation tiles and draped with the
// current base map, with every cadastre cave in the area drawn under the surface. A cave opens
// in its own view: overview (orbit) or a first-person walk through its passages.
//
// The cave cadastre has only the entrance, length and depth of each cave — no survey data — so
// passages are a schematic shape generated from those three numbers (seeded by the cadastre
// number, so a cave always looks the same). The view says so.
//
// All tiles go through the local cache (/tiles/…), so an area seen once also works offline.
import { map } from "../map/map.js";
import { state, on } from "../runtime/state.js";
import { IS_WEB, tileHost, TILE_SUBDOMAINS, directTileUrl } from "../services/api.js";
import { loadCaves, getCaves } from "./poi.js";
import { icon } from "../shared/icons.js";
import { h, esc, toast, fmtNum, toD96, fromD96 } from "../shared/util.js";

const MAX_CHUNKS = 20;
const DEM = "terrarium";

let THREE = null, libLoading = null;
let wrap = null, renderer = null, scene = null, camera = null, frame = null, tick = null;
let view = null;           // { mode: "area" | "cave", ... }
const keys = {};
const S = { size: 3, e0: 0, n0: 0, drape: true, xray: true, exag: 1.5, walk: false, cave: null };

// ───────────────────────── library ─────────────────────────
function loadLib() {
  if (window.THREE) { THREE = window.THREE; return Promise.resolve(); }
  libLoading ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "vendor/three/three.min.js";
    s.onload = () => { THREE = window.THREE; resolve(); };
    s.onerror = () => { libLoading = null; reject(new Error("3D knjižnica se ni naložila")); };
    document.head.appendChild(s);
  });
  return libLoading;
}

// ───────────────────────── tiles & elevation ─────────────────────────
const tileSrc = (id, z, x, y) => IS_WEB ? directTileUrl(id, z, x, y)
  : `${tileHost(TILE_SUBDOMAINS[(x + y) % TILE_SUBDOMAINS.length])}/tiles/${id}/${z}/${x}/${y}`;

function loadImg(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const im = new Image();
    im.crossOrigin = "anonymous";
    im.onload = () => resolve(im);
    im.onerror = () => resolve(null);
    im.src = src;
  });
}
const lng2px = (lng, z) => (lng + 180) / 360 * 256 * 2 ** z;
const lat2px = (lat, z) => { const s = Math.sin(lat * Math.PI / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256 * 2 ** z; };

// Mosaic of tiles covering a lat/lng box at zoom z → { ctx, x0, y0, w, h } (pixel origin in world px)
async function mosaic(id, bbox, z) {
  const tx0 = Math.floor(lng2px(bbox.w, z) / 256), tx1 = Math.floor(lng2px(bbox.e, z) / 256);
  const ty0 = Math.floor(lat2px(bbox.n, z) / 256), ty1 = Math.floor(lat2px(bbox.s, z) / 256);
  const cv = document.createElement("canvas");
  cv.width = (tx1 - tx0 + 1) * 256; cv.height = (ty1 - ty0 + 1) * 256;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  let missing = 0;
  const jobs = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
    jobs.push(loadImg(tileSrc(id, z, tx, ty)).then((im) => { if (im) ctx.drawImage(im, (tx - tx0) * 256, (ty - ty0) * 256); else missing++; }));
  }
  await Promise.all(jobs);
  return { cv, ctx, x0: tx0 * 256, y0: ty0 * 256, z, missing, total: jobs.length };
}
// pick the highest zoom whose mosaic for this box stays within `maxPx` on its long side
function zoomFor(bbox, maxPx, maxZ) {
  for (let z = maxZ; z > 5; z--) {
    const w = lng2px(bbox.e, z) - lng2px(bbox.w, z), hh = lat2px(bbox.s, z) - lat2px(bbox.n, z);
    if (Math.max(w, hh) <= maxPx) return z;
  }
  return 6;
}
function d96Box(e0, n0, e1, n1) {
  const pts = [[e0, n0], [e1, n0], [e0, n1], [e1, n1]].map(([e, n]) => fromD96(e, n));
  return { s: Math.min(...pts.map((p) => p[0])), n: Math.max(...pts.map((p) => p[0])), w: Math.min(...pts.map((p) => p[1])), e: Math.max(...pts.map((p) => p[1])) };
}

// Terrain grid for the D96 box [e0, e0+size] × [n0, n0+size]: heights (m), base-map texture + UVs
async function terrainGrid(e0, n0, sizeM, seg, withDrape) {
  const bbox = d96Box(e0, n0, e0 + sizeM, n0 + sizeM);
  const demZ = zoomFor(bbox, 1600, 15);
  const tasks = [mosaic(DEM, bbox, demZ)];
  if (withDrape) tasks.push(mosaic(state.settings.base, bbox, zoomFor(bbox, 2048, Math.min(18, state.layerIndex[state.settings.base]?.maxNativeZoom || 18))));
  const [dem, tex] = await Promise.all(tasks);
  let img;
  try { img = dem.ctx.getImageData(0, 0, dem.cv.width, dem.cv.height).data; } catch { img = null; }
  const W = dem.cv.width, N1 = seg + 1;
  const hts = new Float32Array(N1 * N1), uv = new Float32Array(N1 * N1 * 2);
  let hmin = Infinity, hmax = -Infinity;
  for (let j = 0; j < N1; j++) for (let i = 0; i < N1; i++) {
    const e = e0 + i / seg * sizeM, n = n0 + sizeM - j / seg * sizeM;   // row 0 = north
    const [lat, lng] = fromD96(e, n);
    let v = 0;
    if (img) {
      const px = Math.max(0, Math.min(W - 1, Math.round(lng2px(lng, dem.z) - dem.x0)));
      const py = Math.max(0, Math.min(dem.cv.height - 1, Math.round(lat2px(lat, dem.z) - dem.y0)));
      const k = (py * W + px) * 4;
      v = img[k + 3] ? img[k] * 256 + img[k + 1] + img[k + 2] / 256 - 32768 : 0;
    }
    const k = j * N1 + i;
    hts[k] = v; hmin = Math.min(hmin, v); hmax = Math.max(hmax, v);
    if (tex) { uv[k * 2] = (lng2px(lng, tex.z) - tex.x0) / tex.cv.width; uv[k * 2 + 1] = 1 - (lat2px(lat, tex.z) - tex.y0) / tex.cv.height; }
  }
  let texCanvas = null;
  // most base tiles missing (offline, not cached) or tainted (web, no CORS) → height colours instead
  if (tex && tex.missing <= tex.total / 4) { try { tex.ctx.getImageData(0, 0, 1, 1); texCanvas = tex.cv; } catch { /* tainted */ } }
  return { hts, uv, seg, sizeM, hmin, hmax, texCanvas, demMissing: dem.missing, demTotal: dem.total, noDem: !img };
}
// bilinear height lookup in a grid at local metres (x east, y north from e0/n0)
function heightAt(g, x, y) {
  const fx = Math.max(0, Math.min(g.seg, x / g.sizeM * g.seg)), fy = Math.max(0, Math.min(g.seg, (g.sizeM - y) / g.sizeM * g.seg));
  const i = Math.min(g.seg - 1, Math.floor(fx)), j = Math.min(g.seg - 1, Math.floor(fy)), u = fx - i, v = fy - j, N1 = g.seg + 1;
  const a = g.hts[j * N1 + i], b = g.hts[j * N1 + i + 1], c = g.hts[(j + 1) * N1 + i], d = g.hts[(j + 1) * N1 + i + 1];
  return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
}

function terrainMesh(g, exag, { xray, base }) {
  const N1 = g.seg + 1, pos = new Float32Array(N1 * N1 * 3), col = new Float32Array(N1 * N1 * 3);
  for (let j = 0; j < N1; j++) for (let i = 0; i < N1; i++) {
    const k = j * N1 + i, hgt = g.hts[k];
    pos[k * 3] = i / g.seg * g.sizeM; pos[k * 3 + 1] = (hgt - base) * exag; pos[k * 3 + 2] = j / g.seg * g.sizeM;   // z grows south
    const t = (hgt - g.hmin) / Math.max(1, g.hmax - g.hmin);
    col[k * 3] = 0.42 + t * 0.45; col[k * 3 + 1] = 0.55 + t * 0.3; col[k * 3 + 2] = 0.36 + t * 0.4;
  }
  const idx = [];
  for (let j = 0; j < g.seg; j++) for (let i = 0; i < g.seg; i++) { const a = j * N1 + i, b = a + 1, c = a + N1, d = c + 1; idx.push(a, c, b, b, c, d); }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(g.uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const tex = g.texCanvas && S.drape ? new THREE.CanvasTexture(g.texCanvas) : null;
  if (tex) { tex.anisotropy = 4; tex.encoding = THREE.sRGBEncoding; }
  const mat = new THREE.MeshLambertMaterial({ map: tex, vertexColors: !tex, side: THREE.DoubleSide, transparent: xray, opacity: xray ? 0.5 : 1, depthWrite: !xray });
  const m = new THREE.Mesh(geo, mat);
  m.renderOrder = 2;
  return m;
}

// ───────────────────────── caves ─────────────────────────
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// Schematic passages from the cadastre's length + depth. Local metres: x east, y up (0 = entrance), z south.
function passages(c) {
  if (c._pass) return c._pass;
  const r = rng(c.ref * 7919 + 17);
  const depth = Math.max(0, c.depth || 0), len = Math.max(c.len || 0, depth, 8);
  const shaft = depth > 0 && depth / len > 0.45;
  const out = [];
  const big = Math.log10(len + 10);
  function branch(start, heading, length, drop, rad, level) {
    const n = Math.max(3, Math.min(90, Math.round(length / 12)));
    const step = length / n, pts = [start.slice()];
    let [x, y, z] = start, hd = heading, dropLeft = drop;
    for (let i = 0; i < n; i++) {
      // shafts lose most of their depth in the first part; horizontal caves descend gently
      const share = shaft && level === 0 ? (i < n * 0.4 ? 2.2 / n : 0.2 / n) : 1 / n;
      let dy = Math.min(dropLeft, drop * share * (0.6 + r() * 0.8), step * 0.97);
      if (i === n - 1) dy = Math.min(dropLeft, step * 0.97);
      dropLeft -= dy;
      hd += (r() - 0.5) * 0.9;
      const hz = Math.sqrt(Math.max(0, step * step - dy * dy));
      x += Math.cos(hd) * hz; z += Math.sin(hd) * hz; y -= dy;
      pts.push([x, y, z]);
      if (level < 2 && i > 1 && i < n - 1 && r() < 0.12 && out.length < 24) {
        const bl = length * (0.15 + r() * 0.25);
        branch([x, y, z], hd + (r() < 0.5 ? 1 : -1) * (0.9 + r()), bl, Math.max(0, (drop - (drop - dropLeft)) * r() * 0.5), rad * 0.6, level + 1);
      }
    }
    out.push({ pts, rad });
  }
  branch([0, 0, 0], r() * Math.PI * 2, len * 0.7, depth, shaft ? 1.8 + big * 0.8 : 1.4 + big, 0);
  // make total length match the cadastre: remaining length goes to the first branch(es)
  let have = 0;
  for (const p of out) for (let i = 1; i < p.pts.length; i++) have += Math.hypot(...p.pts[i].map((v, k) => v - p.pts[i - 1][k]));
  if (len - have > 15) {
    const main = out[out.length - 1].pts, at = main[Math.floor(main.length * (0.3 + r() * 0.4))];
    branch(at.slice(), r() * Math.PI * 2, len - have, 0, 1.2 + big * 0.6, 1);
  }
  c._pass = out;
  c._lowest = Math.min(...out.flatMap((p) => p.pts.map((q) => q[1])));
  return out;
}

const cavesIn = (e0, n0, sizeM) => getCaves().filter((c) => {
  c._d96 ||= toD96(c.lat, c.lng);
  return c._d96.e >= e0 && c._d96.e < e0 + sizeM && c._d96.n >= n0 && c._d96.n < n0 + sizeM;
});

// ───────────────────────── UI ─────────────────────────
export const isCaveViewOpen = () => !!wrap;

export async function openCaveView({ latlng, cave } = {}) {
  if (cave) latlng = [cave.lat, cave.lng];
  latlng ||= [map.getCenter().lat, map.getCenter().lng];
  try { await Promise.all([loadLib(), loadCaves()]); } catch (e) { toast(e.message, "err"); return; }
  if (!wrap) build();
  centerOn(latlng);
  if (cave) openCave(cave); else showArea();
}

export function closeCaveView() {
  if (!wrap) return;
  cancelAnimationFrame(frame); frame = null;
  if (document.pointerLockElement) document.exitPointerLock();
  disposeScene();
  renderer?.dispose(); renderer = null;
  wrap.remove(); wrap = null;
  window.removeEventListener("keydown", onKey, true);
  window.removeEventListener("keyup", onKeyUp, true);
  window.removeEventListener("resize", resize);
}

function centerOn([lat, lng]) {
  const { e, n } = toD96(lat, lng);
  const off = Math.floor((S.size - 1) / 2);
  S.e0 = (Math.floor(e / 1000) - off) * 1000;
  S.n0 = (Math.floor(n / 1000) - off) * 1000;
}

function build() {
  wrap = h(`<div id="caveview">
    <div class="cv-stage"></div>
    <div class="cv-bar">
      <b class="cv-title">3D jame</b>
      <div class="seg cv-tabs"><button data-cv="area" class="on">Teren</button><button data-cv="cave" disabled>Jama</button></div>
      <label class="cv-size" title="Velikost območja v chunkih 1 × 1 km (D96/TM)">Območje
        <input type="range" min="1" max="${MAX_CHUNKS}" step="1" value="${S.size}" data-cv="size"><span>${S.size} × ${S.size} km</span></label>
      <span class="cv-area-opts">
        <label class="check small"><input type="checkbox" data-cv="drape" ${S.drape ? "checked" : ""}> Podlaga</label>
        <label class="check small"><input type="checkbox" data-cv="xray" ${S.xray ? "checked" : ""}> Prosojen teren</label>
      </span>
      <span class="cv-cave-opts hidden seg"><button data-cv="orbit" class="on">Pregled</button><button data-cv="walk">Sprehod</button></span>
      <button class="btn sm danger" data-cv="close">${icon("x")} Zapri</button>
    </div>
    <div class="cv-side">
      <input type="text" class="cv-q" placeholder="Išči jamo po imenu ali št. katastra…" autocomplete="off" spellcheck="false">
      <div class="cv-count small muted"></div>
      <div class="cv-list"></div>
    </div>
    <div class="cv-hud"></div>
    <div class="cv-busy hidden"><span class="spinner"></span> Nalagam teren…</div>
  </div>`);
  document.getElementById("map-wrap").appendChild(wrap);
  L.DomEvent.disableClickPropagation(wrap);
  L.DomEvent.disableScrollPropagation(wrap);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
  renderer.outputEncoding = THREE.sRGBEncoding;
  wrap.querySelector(".cv-stage").appendChild(renderer.domElement);
  window.addEventListener("resize", resize);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKeyUp, true);

  const q = wrap.querySelector(".cv-q");
  q.addEventListener("input", renderList);
  wrap.addEventListener("input", (e) => {
    const t = e.target.dataset.cv;
    if (t === "size") {
      // keep the same centre chunk while resizing
      const cE = S.e0 + Math.floor((S.size - 1) / 2) * 1000 + 500, cN = S.n0 + Math.floor((S.size - 1) / 2) * 1000 + 500;
      S.size = +e.target.value;
      e.target.nextElementSibling.textContent = `${S.size} × ${S.size} km`;
      centerOn(fromD96(cE, cN));
      clearTimeout(S._t); S._t = setTimeout(showArea, 250);
    }
  });
  wrap.addEventListener("change", (e) => {
    const t = e.target.dataset.cv;
    if (t === "drape" || t === "xray") { S[t] = e.target.checked; showArea(); }
  });
  wrap.addEventListener("click", (e) => {
    const b = e.target.closest("[data-cv]"), li = e.target.closest("[data-ref]");
    if (li) { const c = getCaves().find((x) => x.ref === +li.dataset.ref); if (c) { if (!inArea(c)) centerOn([c.lat, c.lng]); openCave(c); } return; }
    if (!b || b.tagName === "INPUT") return;
    const v = b.dataset.cv;
    if (v === "close") closeCaveView();
    if (v === "area") showArea();
    if (v === "cave" && S.cave) openCave(S.cave);
    if (v === "orbit" || v === "walk") { S.walk = v === "walk"; openCave(S.cave); }
  });
  resize();
}

const inArea = (c) => { c._d96 ||= toD96(c.lat, c.lng); const m = S.size * 1000; return c._d96.e >= S.e0 && c._d96.e < S.e0 + m && c._d96.n >= S.n0 && c._d96.n < S.n0 + m; };
const caveInfo = (c) => [c.len ? `${fmtNum(c.len)} m` : "", c.depth ? `−${fmtNum(c.depth)} m` : ""].filter(Boolean).join(" · ") || "brez podatkov";

function renderList() {
  if (!wrap) return;
  const q = wrap.querySelector(".cv-q").value.trim().toLowerCase();
  let items, label;
  if (q) {
    items = getCaves().filter((c) => c.name.toLowerCase().includes(q) || String(c.ref) === q).slice(0, 200);
    label = `${fmtNum(items.length)}${items.length === 200 ? "+" : ""} zadetkov v celem katastru`;
  } else {
    items = cavesIn(S.e0, S.n0, S.size * 1000).sort((a, b) => b.len - a.len);
    label = `${fmtNum(items.length)} jam v območju ${S.size} × ${S.size} km`;
  }
  wrap.querySelector(".cv-count").textContent = label;
  wrap.querySelector(".cv-list").innerHTML = items.slice(0, 400).map((c) =>
    `<div class="dd-item${S.cave === c ? " on" : ""}" data-ref="${c.ref}"><span class="em">🕳️</span><div style="min-width:0"><div class="t ellipsis">${esc(c.name)}</div><div class="s">št. ${c.ref} · ${caveInfo(c)}</div></div></div>`).join("")
    || `<div class="small muted" style="padding:10px">${q ? "Ni zadetkov." : "V tem območju ni jam iz katastra. Povečaj območje ali poišči jamo po imenu."}</div>`;
}

function setTabs(mode) {
  wrap.querySelectorAll(".cv-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.cv === mode));
  const cb = wrap.querySelector('[data-cv="cave"]');
  cb.disabled = !S.cave; cb.textContent = S.cave ? (S.cave.name.length > 24 ? S.cave.name.slice(0, 23) + "…" : S.cave.name) : "Jama"; cb.title = S.cave?.name || "";
  wrap.querySelector(".cv-area-opts").classList.toggle("hidden", mode !== "area");
  wrap.querySelector(".cv-size").classList.toggle("hidden", mode !== "area");
  const co = wrap.querySelector(".cv-cave-opts");
  co.classList.toggle("hidden", mode !== "cave");
  co.querySelectorAll("button").forEach((b) => b.classList.toggle("on", (b.dataset.cv === "walk") === S.walk));
}

const busy = (on) => wrap?.querySelector(".cv-busy").classList.toggle("hidden", !on);
const hud = (html) => { if (wrap) wrap.querySelector(".cv-hud").innerHTML = html; };

function resize() {
  if (!wrap || !renderer) return;
  const r = wrap.querySelector(".cv-stage").getBoundingClientRect();
  renderer.setSize(r.width, r.height);
  if (camera) { camera.aspect = r.width / Math.max(1, r.height); camera.updateProjectionMatrix(); }
}

function disposeScene() {
  scene?.traverse((o) => { o.geometry?.dispose(); if (o.material) { o.material.map?.dispose(); o.material.dispose(); } });
  scene = null; tick = null;
}

function startLoop() {
  if (frame) return;
  const loop = () => { frame = requestAnimationFrame(loop); if (scene && camera) { tick?.(); renderer.render(scene, camera); } };
  loop();
}

// orbit camera: drag = rotate, right-drag / shift-drag = pan, wheel = zoom, two fingers = zoom
function orbit(target, dist, minD, maxD) {
  const o = { th: -0.6, ph: 0.95, dist, target };
  const el = renderer.domElement, ptrs = new Map();
  let pinch = 0;
  el.onpointerdown = (e) => { ptrs.set(e.pointerId, [e.clientX, e.clientY, e.button, e.clientX, e.clientY]); el.setPointerCapture(e.pointerId); };
  el.onpointermove = (e) => {
    const p = ptrs.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p[0], dy = e.clientY - p[1]; p[0] = e.clientX; p[1] = e.clientY;
    if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch) o.dist = Math.min(maxD, Math.max(minD, o.dist * pinch / d));
      pinch = d; return;
    }
    if (p[2] === 2 || e.shiftKey) {
      const f = o.dist * 0.0016, rx = Math.cos(o.th), rz = -Math.sin(o.th);
      o.target.x -= (rx * dx + Math.sin(o.th) * dy) * f; o.target.z -= (rz * dx + Math.cos(o.th) * dy) * f;
    } else { o.th -= dx * 0.006; o.ph = Math.min(1.5, Math.max(0.05, o.ph - dy * 0.006)); }
  };
  el.onpointerup = el.onpointercancel = (e) => { ptrs.delete(e.pointerId); pinch = 0; };
  el.oncontextmenu = (e) => e.preventDefault();
  el.onwheel = (e) => { e.preventDefault(); o.dist = Math.min(maxD, Math.max(minD, o.dist * Math.exp(e.deltaY * 0.001))); };
  o.apply = () => {
    camera.position.set(o.target.x + o.dist * Math.sin(o.ph) * Math.sin(o.th), o.target.y + o.dist * Math.cos(o.ph), o.target.z + o.dist * Math.sin(o.ph) * Math.cos(o.th));
    camera.lookAt(o.target);
  };
  return o;
}
const wasClick = (el, fn) => {
  let d = null;
  el.addEventListener("pointerdown", (e) => { d = [e.clientX, e.clientY]; });
  el.onclick = (e) => { if (d && Math.hypot(e.clientX - d[0], e.clientY - d[1]) < 5) fn(e); };
};

// ── area view ──
let areaToken = 0;
async function showArea() {
  if (!wrap) return;
  const token = ++areaToken, sizeM = S.size * 1000;
  setTabs("area"); renderList(); busy(true);
  if (document.pointerLockElement) document.exitPointerLock();
  const seg = Math.min(256, 64 + S.size * 12);
  const g = await terrainGrid(S.e0, S.n0, sizeM, seg, S.drape);
  if (token !== areaToken || !wrap) return;
  busy(false);
  disposeScene();
  scene = new THREE.Scene();
  scene.background = new THREE.Color(document.documentElement.dataset.theme === "dark" ? 0x0b1220 : 0xdfe6ee);
  camera = new THREE.PerspectiveCamera(50, 1, 5, sizeM * 10);
  const ex = S.exag, base = g.hmin;
  scene.add(terrainMesh(g, ex, { xray: S.xray, base }));
  scene.add(new THREE.AmbientLight(0xffffff, 0.6));
  const sun = new THREE.DirectionalLight(0xffffff, 0.7); sun.position.set(-1, 2, -1); scene.add(sun);

  // chunk grid (1 km), draped a little above the terrain
  const gl = [], step = Math.max(10, sizeM / 120);
  for (let k = 0; k <= S.size; k++) {
    const p = k * 1000;
    for (let t = 0; t < sizeM; t += step) {
      gl.push(p, (heightAt(g, p, sizeM - t) - base) * ex + 3, t, p, (heightAt(g, p, sizeM - t - step) - base) * ex + 3, t + step);
      gl.push(t, (heightAt(g, t, sizeM - p) - base) * ex + 3, p, t + step, (heightAt(g, t + step, sizeM - p) - base) * ex + 3, p);
    }
  }
  const gg = new THREE.BufferGeometry(); gg.setAttribute("position", new THREE.Float32BufferAttribute(gl, 3));
  scene.add(new THREE.LineSegments(gg, new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35 })));

  // caves: all passages merged into one line geometry, entrances as points
  const list = cavesIn(S.e0, S.n0, sizeM), lines = [], ents = [];
  for (const c of list) {
    const x0 = c._d96.e - S.e0, z0 = S.n0 + sizeM - c._d96.n, y0 = heightAt(g, x0, sizeM - z0);
    c._y0 = y0;
    for (const p of passages(c)) for (let i = 1; i < p.pts.length; i++) {
      const a = p.pts[i - 1], b = p.pts[i];
      lines.push(x0 + a[0], (y0 + a[1] - base) * ex, z0 + a[2], x0 + b[0], (y0 + b[1] - base) * ex, z0 + b[2]);
    }
    ents.push(x0, (y0 - base) * ex + 4, z0);
  }
  const accent = new THREE.Color(0xf59e0b);   // same amber as cave markers on the map
  if (lines.length) {
    const lg = new THREE.BufferGeometry(); lg.setAttribute("position", new THREE.Float32BufferAttribute(lines, 3));
    const lm = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: accent, depthTest: !S.xray }));
    lm.renderOrder = 1; scene.add(lm);
  }
  const pg = new THREE.BufferGeometry(); pg.setAttribute("position", new THREE.Float32BufferAttribute(ents, 3));
  const pts = new THREE.Points(pg, new THREE.PointsMaterial({ color: accent, size: 9, sizeAttenuation: false, depthTest: false }));
  pts.renderOrder = 3; scene.add(pts);

  const o = orbit(new THREE.Vector3(sizeM / 2, ((g.hmax + g.hmin) / 2 - base) * ex, sizeM / 2), sizeM * 1.15, 150, sizeM * 4);
  tick = o.apply;
  const ray = new THREE.Raycaster(), m = new THREE.Vector2();
  ray.params.Points.threshold = sizeM / 150;
  wasClick(renderer.domElement, (e) => {
    const r = renderer.domElement.getBoundingClientRect();
    m.set((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1);
    ray.setFromCamera(m, camera);
    const hit = ray.intersectObject(pts)[0];
    if (hit) openCave(list[hit.index]);
  });
  resize(); startLoop();

  const cellE = Math.round(S.e0 / 1000), cellN = Math.round(S.n0 / 1000);
  hud(`<b>Območje ${S.size} × ${S.size} km</b> · ${S.size * S.size} chunkov · ${fmtNum(list.length)} jam<br>
    D96/TM ${cellE}_${cellN} – ${cellE + S.size - 1}_${cellN + S.size - 1} · višine ${fmtNum(Math.round(g.hmin))}–${fmtNum(Math.round(g.hmax))} m (×${ex})<br>
    <span class="muted">Vleci: vrtenje · desni gumb / Shift: premik · kolešček: zoom · klik na jamo: odpri</span>
    ${g.noDem || g.demMissing ? `<br><span class="warn">⚠ Manjka ${g.noDem ? "višinski model" : `${g.demMissing} od ${g.demTotal} višinskih ploščic`} (brez povezave?)</span>` : ""}`);
}

// ── cave view ──
let caveToken = 0;
async function openCave(c) {
  if (!wrap || !c) return;
  const token = ++caveToken;
  S.cave = c; setTabs("cave"); renderList(); busy(true);
  if (document.pointerLockElement) document.exitPointerLock();
  const pass = passages(c);
  // local terrain around the entrance, big enough to cover the whole cave
  let ext = 60;
  for (const p of pass) for (const q of p.pts) ext = Math.max(ext, Math.abs(q[0]), Math.abs(q[2]));
  const half = Math.min(2500, Math.ceil(ext * 1.3 / 50) * 50);
  c._d96 ||= toD96(c.lat, c.lng);
  const g = await terrainGrid(c._d96.e - half, c._d96.n - half, half * 2, 96, true);
  if (token !== caveToken || !wrap) return;
  busy(false);
  const y0 = heightAt(g, half, half);
  disposeScene();
  scene = new THREE.Scene();
  const dark = 0x07090b;
  scene.background = new THREE.Color(dark);
  camera = new THREE.PerspectiveCamera(S.walk ? 75 : 55, 1, 0.1, half * 10);

  // passages as tubes with roughened walls (x east, y = elevation − entrance, z south; entrance at origin)
  const rock = new THREE.MeshStandardMaterial({ color: 0xa08c74, roughness: 0.95, side: THREE.DoubleSide, flatShading: true });
  const segs = [];
  for (const p of pass) {
    const v = p.pts.map((q) => new THREE.Vector3(q[0], q[1], q[2]));
    const curve = new THREE.CatmullRomCurve3(v);
    const geo = new THREE.TubeGeometry(curve, Math.max(8, v.length * 5), p.rad, 10, false);
    const pa = geo.attributes.position, r = rng(c.ref + v.length);
    for (let i = 0; i < pa.count; i++) { const n = (r() - 0.5) * p.rad * 0.35; pa.setXYZ(i, pa.getX(i) + n, pa.getY(i) + n, pa.getZ(i) + n); }
    geo.computeVertexNormals();
    scene.add(new THREE.Mesh(geo, rock));
    const sp = curve.getPoints(v.length * 5);
    for (let i = 1; i < sp.length; i++) segs.push([sp[i - 1], sp[i], p.rad]);
  }
  // surface: translucent terrain patch, entrance marker
  const surf = terrainMesh(g, 1, { xray: true, base: y0 });
  surf.position.set(-half, 0, -half);
  surf.material.opacity = S.walk ? 0.0 : 0.35;
  surf.visible = !S.walk;
  scene.add(surf);
  const mark = new THREE.Mesh(new THREE.ConeGeometry(2.5, 8, 12), new THREE.MeshBasicMaterial({ color: 0xf59e0b }));
  mark.rotation.x = Math.PI; mark.position.set(0, 8, 0); scene.add(mark);

  const lamp = new THREE.PointLight(0xffe0b0, 1.5, S.walk ? 50 : 0, 1.5);
  scene.add(lamp);
  scene.add(new THREE.HemisphereLight(0xc8d4e0, 0x2a2018, S.walk ? 0.12 : 0.5));
  const box = new THREE.Box3(); scene.children.filter((o) => o.isMesh && o !== surf).forEach((o) => box.expandByObject(o));
  const ctr = box.getCenter(new THREE.Vector3()), diag = Math.max(30, box.getSize(new THREE.Vector3()).length());

  if (!S.walk) {
    scene.fog = null;
    const dl = new THREE.DirectionalLight(0xffffff, 0.7); dl.position.set(1, 3, 2); scene.add(dl);
    const o = orbit(ctr, diag * 1.1, 5, diag * 5);
    tick = () => { o.apply(); lamp.position.copy(camera.position); };
    renderer.domElement.onclick = null;
  } else {
    scene.fog = new THREE.Fog(dark, 15, 70);
    const el = renderer.domElement, look = new THREE.Euler(0, 0, 0, "YXZ"), first = pass[pass.length - 1].pts;
    const pos = new THREE.Vector3(first[0][0], first[0][1] - 1, first[0][2]);
    const dir = new THREE.Vector3(...first[Math.min(2, first.length - 1)]).sub(pos);
    look.y = Math.atan2(-dir.x, -dir.z);
    let drag = null;
    el.onpointerdown = (e) => { drag = [e.clientX, e.clientY]; if (e.pointerType === "mouse") el.requestPointerLock?.(); };
    el.onpointermove = (e) => {
      let mx = e.movementX, my = e.movementY;
      if (document.pointerLockElement !== el) { if (!drag) return; mx = e.clientX - drag[0]; my = e.clientY - drag[1]; drag = [e.clientX, e.clientY]; }
      look.y -= mx * 0.003; look.x = Math.max(-1.45, Math.min(1.45, look.x - my * 0.003));
    };
    el.onpointerup = el.onpointercancel = () => { drag = null; };
    el.onwheel = null; el.onclick = null;
    let last = performance.now();
    const fwd = new THREE.Vector3(), right = new THREE.Vector3(), tmp = new THREE.Vector3(), ab = new THREE.Vector3();
    tick = () => {
      const now = performance.now(), dt = Math.min(0.05, (now - last) / 1000); last = now;
      const sp = (keys.ShiftLeft || keys.ShiftRight ? 14 : 4.5) * dt;
      camera.quaternion.setFromEuler(look);
      fwd.set(0, 0, -1).applyQuaternion(camera.quaternion); right.set(1, 0, 0).applyQuaternion(camera.quaternion);
      if (keys.KeyW || keys.ArrowUp) pos.addScaledVector(fwd, sp);
      if (keys.KeyS || keys.ArrowDown) pos.addScaledVector(fwd, -sp);
      if (keys.KeyD || keys.ArrowRight) pos.addScaledVector(right, sp);
      if (keys.KeyA || keys.ArrowLeft) pos.addScaledVector(right, -sp);
      if (keys.KeyE || keys.Space) pos.y += sp;
      if (keys.KeyQ || keys.KeyC) pos.y -= sp;
      // stay inside the nearest passage (walls are solid)
      let best = null, bd = Infinity;
      for (const [a, b, rad] of segs) {
        ab.subVectors(b, a);
        const t = Math.max(0, Math.min(1, tmp.subVectors(pos, a).dot(ab) / ab.lengthSq()));
        const q = a.clone().addScaledVector(ab, t), d = q.distanceTo(pos) - rad;
        if (d < bd) { bd = d; best = [q, rad]; }
      }
      if (best) { const lim = best[1] * 0.7; tmp.subVectors(pos, best[0]); if (tmp.length() > lim) pos.copy(best[0]).addScaledVector(tmp.normalize(), lim); }
      camera.position.copy(pos); lamp.position.copy(pos);
      const hudDepth = wrap?.querySelector(".cv-depth");
      if (hudDepth) hudDepth.textContent = `${fmtNum(Math.round(y0 + pos.y))} m n.m. · ${fmtNum(Math.max(0, Math.round(-pos.y)))} m pod vhodom`;
    };
  }
  resize(); startLoop();
  hud(`<b>🕳️ ${esc(c.name)}</b> · kataster št. ${c.ref}<br>
    Dolžina ${c.len ? fmtNum(c.len) + " m" : "—"} · globina ${c.depth ? fmtNum(c.depth) + " m" : "—"} · vhod ${fmtNum(Math.round(y0))} m n.m.<br>
    D96/TM e ${fmtNum(Math.round(c._d96.e))} n ${fmtNum(Math.round(c._d96.n))}<br>
    ${S.walk ? `<span class="cv-depth"></span><br><span class="muted">W/A/S/D hoja · E/Q gor/dol · Shift hitreje · miška: pogled (klik zaklene, Esc sprosti)</span>`
             : `<span class="muted">Vleci: vrtenje · desni gumb / Shift: premik · kolešček: zoom</span>`}<br>
    <span class="muted small">Shematski prikaz iz dolžine in globine — kataster nima meritev rovov.</span>`);
}

// ── keys: while the view is open they belong to it (map pan/rotate shortcuts use the same keys) ──
function onKey(e) {
  if (!wrap) return;
  const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName) && e.target.type !== "range" && e.target.type !== "checkbox";
  if (e.key === "Escape") {
    if (document.pointerLockElement) return;   // browser releases the lock
    e.stopImmediatePropagation(); e.preventDefault();
    if (typing) return e.target.blur();
    return closeCaveView();
  }
  if (typing || (e.ctrlKey && (e.key === "k" || e.key === "f"))) { e.stopImmediatePropagation(); return; }
  e.stopImmediatePropagation();
  keys[e.code] = true;
  if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.code)) e.preventDefault();
}
function onKeyUp(e) { keys[e.code] = false; }

on("cave-view", async (d = {}) => {
  if (d.ref != null) { await loadCaves(); d = { cave: getCaves().find((c) => c.ref === d.ref) }; }
  map.closePopup();
  openCaveView(d);
});
