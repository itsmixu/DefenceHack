#!/usr/bin/env python3
"""Capture API snapshots of the preset demo areas for the static (backend-less) build.

Writes to frontend/public/demo/:
  manifest.json                       area list read by the frontend
  sources.json, timeline-capabilities.json
  areas/<id>/layers/<layer>.json      one per map layer (+ mcoo)
  areas/<id>/analyze/<name>.json      briefing analyses
  tiles/<mml layer>/<z>/<y>/<x>.png   MML basemap tiles around each area

Usage:
  BACKEND=https://l1nx.mikohur.me ./scripts/capture-demo-snapshot.py
  ./scripts/capture-demo-snapshot.py --skip-tiles --areas joensuu
  uv run --with shapely ./scripts/capture-demo-snapshot.py --compact-only

Layer files are compacted (coordinates rounded to ~1 m; geometry clipped to the
request bbox when shapely is installed) to stay under Cloudflare's 25 MiB
per-asset limit.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

BACKEND = os.environ.get("BACKEND", "http://localhost:8000").rstrip("/")
OUT = Path(__file__).resolve().parents[1] / "frontend" / "public" / "demo"

# Tight bboxes keep OpenCelliD / Overpass / Digiroad under their caps.
AREAS = [
    {
        "id": "joensuu",
        "label": "Joensuu — North Karelia",
        "bbox": [29.69, 62.57, 29.82, 62.63],
        "zoom": 13,
    },
    {
        "id": "nauvo",
        "label": "Nauvo — Archipelago Sea",
        "bbox": [21.85, 60.17, 21.98, 60.23],
        "zoom": 13,
    },
    {
        "id": "kilpisjarvi",
        "label": "Kilpisjärvi — Käsivarsi, Lapland",
        "bbox": [20.70, 69.02, 20.90, 69.07],
        "zoom": 12,
    },
]

LAYERS = [
    "osm", "digiroad", "mml", "mml_contours", "statfin", "fmi", "fmi_forecast",
    "syke", "opencellid", "starlink", "astronomy", "exposure",
]
ANALYSES = ["terrain-effects", "drone-conditions", "astronomical"]
# Only layers whose features are area-bound; e.g. Starlink footprints must stay whole.
CLIP_LAYERS = {"mml", "mml_contours", "mcoo", "syke", "statfin", "digiroad", "exposure"}
# The backend rejects OpenCelliD bboxes over 9 × 1.9 km tiles; fetch in chunks and merge.
OPENCELLID_CHUNK_KM = 5.0
MML_TILE_LAYERS = ["maastokartta", "taustakartta"]
TILE_ZOOMS = range(5, 14)
TILE_MARGIN_DEG = 0.12
# Must match the frontend's prefetch expansion so cached layers cover the view.
LAYER_EXPAND = 0.4


def expand(b: list[float], factor: float) -> list[float]:
    dx = (b[2] - b[0]) * factor * 0.5
    dy = (b[3] - b[1]) * factor * 0.5
    return [round(b[0] - dx, 5), round(b[1] - dy, 5), round(b[2] + dx, 5), round(b[3] + dy, 5)]


def get(url: str, timeout: float = 180) -> bytes:
    req = urllib.request.Request(BACKEND + url, headers={"User-Agent": "demo-snapshot"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def fetch_json(url: str, out: Path, attempts: int = 3) -> str:
    out.parent.mkdir(parents=True, exist_ok=True)
    last = ""
    for i in range(attempts):
        try:
            body = get(url)
            data = json.loads(body)
            status = (data.get("meta") or {}).get("status") if isinstance(data, dict) else None
            out.write_bytes(body)
            if status == "unavailable" and i < attempts - 1:
                last = (data.get("meta") or {}).get("reason", "unavailable")
                time.sleep(5 * (i + 1))
                continue
            return f"{status or 'ok'}"
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            last = str(e)
            time.sleep(5 * (i + 1))
    if not out.exists():
        out.write_text(json.dumps({
            "type": "FeatureCollection", "features": [],
            "meta": {"status": "unavailable", "reason": f"demo snapshot capture failed: {last}"},
        }))
    return f"FAILED ({last})"


def _round(c: object) -> object:
    if isinstance(c, list):
        return [_round(x) for x in c]
    return round(c, 5) if isinstance(c, float) else c


def compact(path: Path) -> None:
    data = json.loads(path.read_text())
    if not isinstance(data, dict) or data.get("type") != "FeatureCollection":
        return
    bbox = (data.get("meta") or {}).get("bbox")
    try:
        from shapely.geometry import box, mapping, shape
    except ImportError:
        shape = None  # clipping skipped; rounding still applies
    clip = box(*bbox) if shape and bbox and path.stem in CLIP_LAYERS else None
    features = []
    for f in data["features"]:
        g = f.get("geometry")
        if clip is not None and g and g.get("type") in ("Polygon", "MultiPolygon", "LineString", "MultiLineString"):
            geom = shape(g)
            if not geom.intersects(clip):
                continue
            if not clip.contains(geom):
                geom = geom.intersection(clip)
                if geom.is_empty:
                    continue
                g = mapping(geom)
                if g["type"] == "GeometryCollection":
                    continue
                g = json.loads(json.dumps(g))  # tuples → lists
        if g:
            f = {**f, "geometry": {**g, "coordinates": _round(g["coordinates"])} if "coordinates" in g else g}
        features.append(f)
    data["features"] = features
    path.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False))


def fetch_opencellid(bbox: list[float], t: str, out: Path) -> str:
    dlat = OPENCELLID_CHUNK_KM / 111.0
    dlon = dlat / math.cos(math.radians((bbox[1] + bbox[3]) / 2))
    features: dict[str, dict] = {}
    statuses = []
    lat = bbox[1]
    while lat < bbox[3]:
        lon = bbox[0]
        while lon < bbox[2]:
            chunk = [round(lon, 5), round(lat, 5), round(min(lon + dlon, bbox[2]), 5), round(min(lat + dlat, bbox[3]), 5)]
            part = out.with_suffix(".part.json")
            statuses.append(fetch_json(f"/api/layers/opencellid?bbox={','.join(map(str, chunk))}&t={t}", part))
            for f in json.loads(part.read_text()).get("features", []):
                features[json.dumps(f, sort_keys=True)] = f
            part.unlink()
            lon += dlon
        lat += dlat
    status = "ok" if all(x == "ok" for x in statuses) else "partial"
    cells = sum(1 for f in features.values() if f["geometry"]["type"] == "Point")
    out.write_text(json.dumps({
        "type": "FeatureCollection",
        "features": list(features.values()),
        "meta": {"source": "opencellid", "status": status, "reason": f"{cells} cells ({len(statuses)} chunks)", "bbox": bbox, "t": t},
    }))
    return f"{status}, {cells} cells"


def tile_range(b: list[float], z: int) -> tuple[range, range]:
    def tx(lon: float) -> int:
        return int((lon + 180) / 360 * 2**z)

    def ty(lat: float) -> int:
        r = math.radians(lat)
        return int((1 - math.asinh(math.tan(r)) / math.pi) / 2 * 2**z)

    return range(tx(b[0]), tx(b[2]) + 1), range(ty(b[3]), ty(b[1]) + 1)


def fetch_tile(layer: str, z: int, y: int, x: int) -> bool:
    out = OUT / "tiles" / layer / str(z) / str(y) / f"{x}.png"
    if out.exists():
        return True
    out.parent.mkdir(parents=True, exist_ok=True)
    for i in range(3):
        try:
            out.write_bytes(get(f"/api/tiles/mml/{layer}/{z}/{y}/{x}.png", timeout=30))
            return True
        except (urllib.error.URLError, TimeoutError):
            time.sleep(2 * (i + 1))
    return False


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--areas", nargs="*", help="area ids (default: all)")
    ap.add_argument("--skip-tiles", action="store_true")
    ap.add_argument("--layers", nargs="*", help="only these layers/analyses (default: all)")
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--compact-only", action="store_true", help="re-compact existing layer files and exit")
    args = ap.parse_args()

    if args.compact_only:
        for p in sorted(OUT.glob("areas/*/layers/*.json")):
            before = p.stat().st_size
            compact(p)
            print(f"  {p.relative_to(OUT)}: {before >> 10} KiB → {p.stat().st_size >> 10} KiB")
        return

    areas = [a for a in AREAS if not args.areas or a["id"] in args.areas]
    t_now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"Capturing from {BACKEND} → {OUT}  (t={t_now})")

    want = lambda name: not args.layers or name in args.layers  # noqa: E731
    jobs: list[tuple[str, Path]] = []
    if not args.layers:
        jobs += [
            ("/api/sources", OUT / "sources.json"),
            ("/api/timeline/capabilities", OUT / "timeline-capabilities.json"),
        ]
    cell_jobs = []
    for a in areas:
        root = OUT / "areas" / a["id"]
        exp = expand(a["bbox"], LAYER_EXPAND)
        lb = ",".join(map(str, exp))
        ab = ",".join(map(str, a["bbox"]))
        for layer in LAYERS:
            if layer == "opencellid":
                if want(layer):
                    cell_jobs.append((exp, root / "layers" / "opencellid.json"))
            elif want(layer):
                jobs.append((f"/api/layers/{layer}?bbox={lb}&t={t_now}", root / "layers" / f"{layer}.json"))
        if want("mcoo"):
            jobs.append((f"/api/analyze/mcoo?bbox={lb}&t={t_now}", root / "layers" / "mcoo.json"))
        for name in ANALYSES:
            if want(name):
                jobs.append((f"/api/analyze/{name}?bbox={ab}&t={t_now}", root / "analyze" / f"{name}.json"))

    with ThreadPoolExecutor(args.workers) as ex:
        futs = {ex.submit(fetch_json, url, out): out for url, out in jobs}
        futs |= {ex.submit(fetch_opencellid, b, t_now, out): out for b, out in cell_jobs}
        for f in as_completed(futs):
            print(f"  {futs[f].relative_to(OUT)}: {f.result()}", flush=True)
    for _, out in jobs:
        if out.parent.name == "layers":
            compact(out)

    if not args.skip_tiles:
        tiles = []
        for a in areas:
            b = a["bbox"]
            tb = [b[0] - TILE_MARGIN_DEG, b[1] - TILE_MARGIN_DEG / 2, b[2] + TILE_MARGIN_DEG, b[3] + TILE_MARGIN_DEG / 2]
            for z in TILE_ZOOMS:
                xs, ys = tile_range(tb, z)
                tiles += [(layer, z, y, x) for layer in MML_TILE_LAYERS for y in ys for x in xs]
        print(f"Fetching {len(tiles)} MML tiles…", flush=True)
        with ThreadPoolExecutor(args.workers) as ex:
            ok = sum(ex.map(lambda t: fetch_tile(*t), tiles))
        print(f"  tiles: {ok}/{len(tiles)} ok")

    manifest = {
        "captured_at": t_now,
        "tile_layers": MML_TILE_LAYERS,
        "tile_max_zoom": max(TILE_ZOOMS),
        "areas": [
            {
                "id": a["id"],
                "label": a["label"],
                "bbox": a["bbox"],
                "center": [round((a["bbox"][1] + a["bbox"][3]) / 2, 4), round((a["bbox"][0] + a["bbox"][2]) / 2, 4)],
                "zoom": a["zoom"],
            }
            for a in AREAS
        ],
    }
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    print("Done.")


if __name__ == "__main__":
    sys.exit(main())
