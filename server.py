from __future__ import annotations

import csv
import gzip
import json
import os
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock, Thread


REMOTE_CITIES_URL = "https://raw.githubusercontent.com/emeeks/orbis_v2/master/sites.csv"
REMOTE_ROADS_URL = "https://raw.githubusercontent.com/emeeks/orbis_v2/master/new_routes.topojson"
REMOTE_EMPIRE_URL = (
    "https://raw.githubusercontent.com/sfsheath/roman-maps/master/roman_empire_ad_117_extent.geojson"
)

_CITIES_PAYLOAD_BYTES: bytes | None = None
_ROADS_PAYLOAD_BYTES: bytes | None = None
_EMPIRE_PAYLOAD_BYTES: bytes | None = None

_cities_lock = Lock()
_roads_lock = Lock()
_empire_lock = Lock()

_BASE_DIR = os.path.dirname(__file__)
_CACHE_DIR = os.path.join(_BASE_DIR, ".cache")
_ROADS_CACHE_PATH = os.path.join(_CACHE_DIR, "roads.topojson")
_EMPIRE_CACHE_PATH = os.path.join(_CACHE_DIR, "empire.geojson")


def _accepts_gzip(headers: dict[str, str]) -> bool:
    # Simple check; ok because this is a local dev server.
    ae = headers.get("Accept-Encoding") or ""
    return "gzip" in ae.lower()


def _maybe_gzip_response(data: bytes, headers: dict[str, str]) -> tuple[bytes, str | None]:
    # Only compress textual assets/JSON; keep it predictable.
    if not _accepts_gzip(headers):
        return data, None

    if len(data) < 1024:
        return data, None

    content_encoding = "gzip"
    try:
        return gzip.compress(data, compresslevel=6), content_encoding
    except Exception:
        return data, None


def _build_cities_payload_bytes() -> bytes:
    """
    Builds the /api/cities payload once from CSVs.
    The payload shape matches what the frontend expects (GeoJSON FeatureCollection).
    """
    base_dir = os.path.dirname(__file__)
    goods_path = os.path.join(base_dir, "cities_with_goods.csv")
    pop_path = os.path.join(base_dir, "cities_with_population.csv")

    # Population keyed by site id (merge with goods file).
    pop_by_id: dict[str, int | None] = {}
    if os.path.isfile(pop_path):
        with open(pop_path, "r", encoding="utf-8-sig", errors="replace") as pf:
            for prow in csv.DictReader(pf):
                pid = prow.get("id")
                if pid is None:
                    continue
                pid = str(pid).strip()
                raw = prow.get("population")
                pop_by_id[pid] = None
                if raw is not None and raw != "":
                    try:
                        pop_by_id[str(pid)] = int(float(raw))
                    except ValueError:
                        pop_by_id[str(pid)] = None

    if not os.path.isfile(goods_path):
        return json.dumps({"error": f"Missing {goods_path}"}).encode("utf-8")

    with open(goods_path, "r", encoding="utf-8-sig", errors="replace") as f:
        reader = csv.DictReader(f)

        features = []
        for row in reader:
            x = row.get("x")
            y = row.get("y")
            if x is None or y is None:
                continue

            lon = float(x)
            lat = float(y)
            cid = row.get("id")
            cid_str = str(cid).strip() if cid is not None else ""
            population = pop_by_id.get(cid_str)

            goods_raw = row.get("goods") or "[]"
            try:
                goods = json.loads(goods_raw)
                if not isinstance(goods, list):
                    goods = []
            except json.JSONDecodeError:
                goods = []

            # Gameplay rule:
            # If a city has no goods listed, default it to a single "Grain" good
            # so trading/search always has at least one option.
            if not goods:
                goods = [
                    {
                        "name": "Grain",
                        "quality": "Common",
                        "base_price": 9,
                    }
                ]

            features.append(
                {
                    "type": "Feature",
                    "geometry": {
                        "type": "Point",
                        "coordinates": [lon, lat],
                    },
                    "properties": {
                        "id": cid,
                        "label": row.get("label"),
                        "rank": row.get("rank"),
                        "population": population,
                        "goods": goods,
                    },
                }
            )

        payload = {"type": "FeatureCollection", "features": features}
        return json.dumps(payload).encode("utf-8")


def _fetch_remote_json_bytes(url: str, timeout_s: int = 30) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "roman-empire-game/1.0",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        return resp.read()


def _read_bytes_file(path: str) -> bytes | None:
    try:
        with open(path, "rb") as f:
            return f.read()
    except FileNotFoundError:
        return None
    except Exception:
        return None


def _write_bytes_file(path: str, data: bytes) -> None:
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)
    except Exception:
        # Cache persistence is optional; ignore write failures.
        pass


def _get_cities_payload_bytes() -> bytes:
    global _CITIES_PAYLOAD_BYTES
    if _CITIES_PAYLOAD_BYTES is not None:
        return _CITIES_PAYLOAD_BYTES
    with _cities_lock:
        if _CITIES_PAYLOAD_BYTES is None:
            _CITIES_PAYLOAD_BYTES = _build_cities_payload_bytes()
    return _CITIES_PAYLOAD_BYTES


def _get_roads_payload_bytes() -> bytes:
    global _ROADS_PAYLOAD_BYTES
    if _ROADS_PAYLOAD_BYTES is not None:
        return _ROADS_PAYLOAD_BYTES
    with _roads_lock:
        if _ROADS_PAYLOAD_BYTES is None:
            cached = _read_bytes_file(_ROADS_CACHE_PATH)
            if cached is not None:
                _ROADS_PAYLOAD_BYTES = cached
            else:
                _ROADS_PAYLOAD_BYTES = _fetch_remote_json_bytes(REMOTE_ROADS_URL)
                _write_bytes_file(_ROADS_CACHE_PATH, _ROADS_PAYLOAD_BYTES)
    return _ROADS_PAYLOAD_BYTES


def _get_empire_payload_bytes() -> bytes:
    global _EMPIRE_PAYLOAD_BYTES
    if _EMPIRE_PAYLOAD_BYTES is not None:
        return _EMPIRE_PAYLOAD_BYTES
    with _empire_lock:
        if _EMPIRE_PAYLOAD_BYTES is None:
            cached = _read_bytes_file(_EMPIRE_CACHE_PATH)
            if cached is not None:
                _EMPIRE_PAYLOAD_BYTES = cached
            else:
                _EMPIRE_PAYLOAD_BYTES = _fetch_remote_json_bytes(REMOTE_EMPIRE_URL)
                _write_bytes_file(_EMPIRE_CACHE_PATH, _EMPIRE_PAYLOAD_BYTES)
    return _EMPIRE_PAYLOAD_BYTES


def _warm_caches_background() -> None:
    # Do not block server startup; warm commonly requested payloads in background.
    try:
        with ThreadPoolExecutor(max_workers=3) as ex:
            ex.submit(_get_cities_payload_bytes)
            ex.submit(_get_roads_payload_bytes)
            ex.submit(_get_empire_payload_bytes)
    except Exception:
        pass


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path.startswith("/api/cities"):
            self._handle_cities()
        elif self.path.startswith("/api/roads"):
            self._handle_roads()
        elif self.path.startswith("/api/empire"):
            self._handle_empire()
        else:
            # Minimal static-file fallback: serve index.html for `/`.
            if self.path in ("/", ""):
                path = "index.html"
            else:
                path = self.path.lstrip("/")

            try:
                with open(path, "rb") as f:
                    data = f.read()
                self.send_response(200)
                if path.endswith(".css"):
                    self.send_header("Content-Type", "text/css; charset=utf-8")
                elif path.endswith(".js"):
                    self.send_header("Content-Type", "application/javascript; charset=utf-8")
                elif path.endswith(".html"):
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                elif path.endswith(".json"):
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                else:
                    self.send_header("Content-Type", "application/octet-stream")

                # Cache static assets aggressively so reloads/iteration are faster.
                if path.endswith((".css", ".js", ".json")):
                    self.send_header("Cache-Control", "public, max-age=3600")
                elif path.endswith(".html"):
                    self.send_header("Cache-Control", "public, max-age=60")
                else:
                    self.send_header("Cache-Control", "no-store")

                encoded, content_encoding = _maybe_gzip_response(data, dict(self.headers))
                if content_encoding:
                    self.send_header("Content-Encoding", content_encoding)
                    self.send_header("Vary", "Accept-Encoding")

                self.end_headers()
                self.wfile.write(encoded)
            except FileNotFoundError:
                self.send_response(404)
                self.end_headers()

    def _handle_roads(self) -> None:
        try:
            payload = _get_roads_payload_bytes()
        except Exception as e:
            payload = json.dumps({"error": str(e)}).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "public, max-age=300")
        self.send_header("Access-Control-Allow-Origin", "*")

        encoded, content_encoding = _maybe_gzip_response(payload, dict(self.headers))
        if content_encoding:
            self.send_header("Content-Encoding", content_encoding)
            self.send_header("Vary", "Accept-Encoding")

        self.end_headers()
        self.wfile.write(encoded)

    def _handle_cities(self) -> None:
        try:
            payload = _get_cities_payload_bytes()
        except Exception as e:
            payload = json.dumps({"error": str(e)}).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "public, max-age=300")
        self.send_header("Access-Control-Allow-Origin", "*")

        encoded, content_encoding = _maybe_gzip_response(payload, dict(self.headers))
        if content_encoding:
            self.send_header("Content-Encoding", content_encoding)
            self.send_header("Vary", "Accept-Encoding")

        self.end_headers()
        self.wfile.write(encoded)

    def _handle_empire(self) -> None:
        try:
            payload = _get_empire_payload_bytes()
        except Exception as e:
            payload = json.dumps({"error": str(e)}).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "public, max-age=300")
        self.send_header("Access-Control-Allow-Origin", "*")

        encoded, content_encoding = _maybe_gzip_response(payload, dict(self.headers))
        if content_encoding:
            self.send_header("Content-Encoding", content_encoding)
            self.send_header("Vary", "Accept-Encoding")

        self.end_headers()
        self.wfile.write(encoded)


def main() -> None:
    # Threaded server allows browser parallel fetches to complete concurrently.
    server = ThreadingHTTPServer(("127.0.0.1", 8000), Handler)
    print("Serving on http://127.0.0.1:8000")
    Thread(target=_warm_caches_background, daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()

