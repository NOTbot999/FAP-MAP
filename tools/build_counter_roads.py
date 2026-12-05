"""Build web/data/stevci_ceste.json: the road stretch (from OpenStreetMap) around every NAP traffic counter.

The NAP road geometry (DARS road-gradient) covers motorways and expressways only, so counters on
regional and main roads would otherwise stay dots. Counter locations hardly ever change, so their
stretches are prepared once here and bundled with the app (offline, no load on Overpass).

For each counter location:
  * D48/GK (EPSG:3912) -> WGS84,
  * road number from stevci_cestaOpis ("R2-409" -> "409", "AC-A1" -> "A1"),
  * OSM ways with that ref within 1.1 km (one Overpass query per batch of locations),
  * every way segment goes to the nearest counter on the same road within 1 km,
    consecutive segments of one counter are merged into lines.

Usage:  python tools/build_counter_roads.py <counters.geojson>
        (counters = NAP b2b.counters.geojson.sl_SI, e.g. the app's store/nap_stevci.json)
"""
import json
import math
import sys
import time
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "web" / "data" / "stevci_ceste.json"
MIRRORS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter",
           "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]
UA = "FrancMap-build/1.0 (map viewer for Slovenia)"
REACH = 1000      # m of road each side that a counter colours at most
SNAP = 150        # m: a counter further than this from its road is skipped (wrong road / no OSM ref)
BATCH = 60


def from_d48(e, n):
    """D48/GK (EPSG:3912) -> (lat, lon). Same maths as fromD48() in web/js/shared/util.js."""
    a, f, k0 = 6377397.155, 1 / 299.1528128, 0.9999
    e2 = f * (2 - f); ep2 = e2 / (1 - e2)
    x, M = e - 500000, (n + 5000000) / k0
    mu = M / (a * (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 ** 3 / 256))
    e1 = (1 - math.sqrt(1 - e2)) / (1 + math.sqrt(1 - e2))
    phi1 = (mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * math.sin(2 * mu) + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * math.sin(4 * mu)
            + (151 * e1 ** 3 / 96) * math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * math.sin(8 * mu))
    s1, c1 = math.sin(phi1), math.cos(phi1)
    t1, C1 = math.tan(phi1) ** 2, ep2 * c1 * c1
    N1 = a / math.sqrt(1 - e2 * s1 * s1); R1 = a * (1 - e2) / (1 - e2 * s1 * s1) ** 1.5; D = x / (N1 * k0)
    phi = phi1 - (N1 * math.tan(phi1) / R1) * (D * D / 2 - (5 + 3 * t1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4 / 24
                                              + (61 + 90 * t1 + 298 * C1 + 45 * t1 * t1 - 252 * ep2 - 3 * C1 * C1) * D ** 6 / 720)
    lam = math.radians(15) + (D - (1 + 2 * t1 + C1) * D ** 3 / 6 + (5 - 2 * C1 + 28 * t1 - 3 * C1 * C1 + 8 * ep2 + 24 * t1 * t1) * D ** 5 / 120) / c1
    Nb = a / math.sqrt(1 - e2 * math.sin(phi) ** 2)
    X, Y, Z = Nb * math.cos(phi) * math.cos(lam), Nb * math.cos(phi) * math.sin(lam), Nb * (1 - e2) * math.sin(phi)
    sec = math.pi / 180 / 3600; rx, ry, rz = 3.085957 * sec, 5.469110 * sec, -11.020289 * sec; s = 1 + 17.919665e-6
    X2 = 409.545 + s * (X - rz * Y + ry * Z); Y2 = 72.164 + s * (rz * X + Y - rx * Z); Z2 = 486.872 + s * (-ry * X + rx * Y + Z)
    A, F = 6378137, 1 / 298.257223563
    E2 = F * (2 - F); B = A * (1 - F); EPw = (A * A - B * B) / (B * B)
    p = math.hypot(X2, Y2); th = math.atan2(Z2 * A, p * B)
    lat = math.atan2(Z2 + EPw * B * math.sin(th) ** 3, p - E2 * A * math.cos(th) ** 3)
    return math.degrees(lat), math.degrees(math.atan2(Y2, X2))


def dist(a, b):   # metres, equirectangular (fine at these distances)
    kx = 111320 * math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot((a[1] - b[1]) * kx, (a[0] - b[0]) * 110540)


def overpass(query):
    body = urllib.parse.urlencode({"data": query}).encode()
    for attempt in range(3):
        for url in MIRRORS:
            try:
                req = urllib.request.Request(url, data=body, headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=180) as r:
                    return json.load(r)
            except Exception as e:  # noqa: BLE001 — try the next mirror
                print(f"  {url.split('/')[2]}: {e.__class__.__name__}", file=sys.stderr)
        time.sleep(10 * (attempt + 1))
    raise SystemExit("Overpass ni dosegljiv")


def main():
    src = Path(sys.argv[1])
    j = json.loads(src.read_text(encoding="utf-8"))
    fc = j.get("data", j)                         # app store file {ts, data} or plain GeoJSON
    locs = {}
    for f in fc["features"]:
        p = f["properties"]
        lok = p.get("stevci_lokacija")
        if not lok or lok in locs or not f.get("geometry"):
            continue
        ref = (p.get("stevci_cestaOpis") or "").split("-", 1)[-1].strip()
        lat, lon = from_d48(*f["geometry"]["coordinates"][:2])
        locs[lok] = {"ref": ref, "pt": (lat, lon), "name": p.get("stevci_lokacijaOpis")}
    print(f"{len(locs)} lokacij števcev")

    by_ref = {}
    for lok, c in locs.items():
        if c["ref"]:
            by_ref.setdefault(c["ref"], []).append(lok)

    lines, done = {}, 0
    items = [(ref, lok) for ref, loks in by_ref.items() for lok in loks]
    ways = {}   # way id -> {ref set, geometry}
    for i in range(0, len(items), BATCH):
        part = items[i:i + BATCH]
        q = "[out:json][timeout:170];(" + "".join(
            f'way[highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified)(_link)?$"][ref~"(^|;) *{ref} *(;|$)"]'
            f'(around:{REACH + 100},{locs[lok]["pt"][0]:.6f},{locs[lok]["pt"][1]:.6f});'
            for ref, lok in part) + ");out tags geom;"
        d = overpass(q)
        for w in d.get("elements", []):
            if w.get("type") == "way" and w.get("geometry"):
                refs = {r.strip() for r in w.get("tags", {}).get("ref", "").split(";")}
                ways[w["id"]] = {"refs": refs, "geom": [(g["lat"], g["lon"]) for g in w["geometry"]]}
        done += len(part)
        print(f"  {done}/{len(items)} lokacij, {len(ways)} cest")
        time.sleep(2)

    # every segment to the nearest counter on the same road (within REACH)
    for w in ways.values():
        for ref in w["refs"]:
            cands = by_ref.get(ref)
            if not cands:
                continue
            run_lok, run = None, []
            for a, b in zip(w["geom"], w["geom"][1:]):
                mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
                best, bd = None, REACH
                for lok in cands:
                    dd = dist(mid, locs[lok]["pt"])
                    if dd < bd:
                        best, bd = lok, dd
                if best != run_lok:
                    if run_lok and len(run) > 1:
                        lines.setdefault(run_lok, []).append(run)
                    run_lok, run = best, [a]
                run.append(b)
            if run_lok and len(run) > 1:
                lines.setdefault(run_lok, []).append(run)

    # drop counters whose road was not found close by (wrong road or no ref in OSM)
    out, skipped = {}, 0
    for lok, runs in lines.items():
        near = min(dist(locs[lok]["pt"], p) for r in runs for p in r)
        if near > SNAP:
            skipped += 1
            continue
        out[lok] = [[[round(p[0], 5), round(p[1], 5)] for p in r] for r in runs]
    OUT.write_text(json.dumps({
        "_opis": "Odseki cest okoli števcev prometa NAP (tools/build_counter_roads.py). Ključ = stevci_lokacija.",
        "vir": "Geometrija cest: © OpenStreetMap contributors (ODbL)",
        "generated": date.today().isoformat(),
        "lines": out,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"{len(out)} števcev s cesto, {len(locs) - len(out)} brez ({skipped} predaleč od ceste), "
          f"{OUT.stat().st_size / 1024:.0f} KB -> {OUT}")


if __name__ == "__main__":
    main()
