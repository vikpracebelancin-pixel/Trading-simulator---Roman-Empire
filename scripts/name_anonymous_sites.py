"""
Replace empty or 'x' city labels using the nearest *named* site in the same CSV
(Orbis-style graph nodes that have no official label in emeeks/orbis_v2).

Output labels like: "Road · N of Placentia" so they stay unique and map-readable.

Updates cities_with_goods.csv and cities_with_population.csv in lockstep.

  python scripts/name_anonymous_sites.py
"""

from __future__ import annotations

import csv
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GOODS = ROOT / "cities_with_goods.csv"
POP = ROOT / "cities_with_population.csv"


def is_anon(label: str) -> bool:
    s = (label or "").strip()
    return not s or s.lower() == "x"


def direction_phrase(
    slon: float, slat: float, rlon: float, rlat: float, ref_name: str
) -> str:
    dlon = slon - rlon
    dlat = slat - rlat
    if abs(dlat) < 0.025 and abs(dlon) < 0.025:
        return f"near {ref_name}"
    parts: list[str] = []
    if dlat > 0.02:
        parts.append("N")
    elif dlat < -0.02:
        parts.append("S")
    if dlon > 0.02:
        parts.append("E")
    elif dlon < -0.02:
        parts.append("W")
    if not parts:
        return f"near {ref_name}"
    return f"{''.join(parts)} of {ref_name}"


def main() -> None:
    with GOODS.open(newline="", encoding="utf-8") as f:
        goods_rows = list(csv.DictReader(f))
    goods_fields = list(goods_rows[0].keys()) if goods_rows else []

    named = [
        r
        for r in goods_rows
        if not is_anon(r.get("label", ""))
    ]

    def dist_deg(a: dict, b: dict) -> float:
        ax, ay = float(a["x"]), float(a["y"])
        bx, by = float(b["x"]), float(b["y"])
        return math.hypot(ax - bx, ay - by)

    renames = 0
    new_by_id: dict[str, str] = {}
    staged: list[tuple[str, str]] = []  # (id, base_label)

    for r in goods_rows:
        if not is_anon(r.get("label", "")):
            continue
        slon, slat = float(r["x"]), float(r["y"])
        nearest = min(named, key=lambda n: dist_deg(r, n))
        rlon, rlat = float(nearest["x"]), float(nearest["y"])
        phrase = direction_phrase(slon, slat, rlon, rlat, nearest["label"].strip())
        base = f"Road · {phrase}"
        sid = str(r["id"]).strip()
        staged.append((sid, base))
        renames += 1

    from collections import Counter

    counts = Counter(b for _, b in staged)
    for sid, base in staged:
        if counts[base] > 1:
            new_label = f"{base} (site {sid})"
        else:
            new_label = base
        new_by_id[sid] = new_label

    for r in goods_rows:
        sid = str(r["id"]).strip()
        if sid in new_by_id:
            r["label"] = new_by_id[sid]

    with GOODS.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=goods_fields, lineterminator="\n")
        w.writeheader()
        w.writerows(goods_rows)

    pop_fields: list[str] = []
    pop_rows: list[dict] = []
    with POP.open(newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        pop_fields = list(reader.fieldnames or [])
        for row in reader:
            sid = str(row["id"]).strip()
            if sid in new_by_id:
                row["label"] = new_by_id[sid]
            pop_rows.append(row)

    with POP.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=pop_fields, lineterminator="\n")
        w.writeheader()
        w.writerows(pop_rows)

    print(f"Renamed {renames} anonymous sites in {GOODS.name} and {POP.name}")


if __name__ == "__main__":
    main()
