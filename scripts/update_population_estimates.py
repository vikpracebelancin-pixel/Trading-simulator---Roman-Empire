"""
Regenerate cities_with_population.csv from cities_with_goods.csv.

- Keeps existing population when it is a positive integer.
- Replaces 0 / missing with plausible small-settlement estimates for low-rank nodes.
- Applies a small set of literature-informed overrides (order-of-magnitude, ~early imperial).

Run from project root:
  python scripts/update_population_estimates.py
"""

from __future__ import annotations

import csv
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GOODS = ROOT / "cities_with_goods.csv"
POP_IN = ROOT / "cities_with_population.csv"
POP_OUT = ROOT / "cities_with_population.csv"


def _hash_mix(s: str) -> int:
    h = 0
    for c in s:
        h = (h * 31 + ord(c)) & 0xFFFFFFFF
    return h


def synthetic_low_rank_pop(site_id: str, label: str) -> int:
    """Tiny settlement / route node — not a full city."""
    lid = (label or "").strip().lower()
    h = _hash_mix(str(site_id)) % 450
    if "mouth" in lid or re.search(r"\bpr\.?\b", lid) or "promont" in lid:
        return 280 + h % 380
    if lid == "x" or not lid:
        return 180 + h % 320
    return 320 + h % 420


# Normalized label key -> population (rounded scholarly / handbook ballparks, very approximate)
LABEL_OVERRIDES: dict[str, int] = {
    # Byzantium before late antiquity boom — AD ~117 context
    "constantinopolis": 45_000,
    # Roman London 2nd c. often cited higher than 30k
    "londinium": 55_000,
}


def norm_label(label: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (label or "").lower()).strip()


def main() -> None:
    old_by_id: dict[str, dict[str, str]] = {}
    with POP_IN.open(newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            old_by_id[str(row["id"]).strip()] = row

    rows_out: list[dict[str, str]] = []
    fixed_zero = 0
    overridden = 0

    with GOODS.open(newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        fieldnames = list(reader.fieldnames or [])
        if "goods" in fieldnames:
            fieldnames = [c for c in fieldnames if c != "goods"]
        # output matches population csv columns
        out_fields = ["id", "label", "rank", "x", "y", "cost", "target", "population"]

        for g in reader:
            sid = str(g["id"]).strip()
            old = old_by_id.get(sid, {})
            rank_s = (g.get("rank") or old.get("rank") or "60").strip()
            try:
                rank = int(float(rank_s))
            except ValueError:
                rank = 60

            label = g.get("label", old.get("label", ""))
            x = g.get("x", old.get("x", ""))
            y = g.get("y", old.get("y", ""))
            cost = g.get("cost", old.get("cost", "0.0"))
            target = g.get("target", old.get("target", "0"))

            pop_raw = (old.get("population") or "").strip()
            pop_val: int | None = None
            if pop_raw:
                try:
                    p = int(float(pop_raw))
                    if p > 0:
                        pop_val = p
                except ValueError:
                    pass

            if pop_val is None:
                if rank <= 10 or rank == 6:
                    pop_val = synthetic_low_rank_pop(sid, label)
                else:
                    # fallback: scale lightly by rank if data was missing
                    base = 800 + (rank * 45) + (_hash_mix(sid) % 200)
                    pop_val = max(400, min(base, 25_000))
                fixed_zero += 1

            # Optional label-based corrections (only when we want a specific figure)
            key = norm_label(label)
            if key in LABEL_OVERRIDES:
                pop_val = LABEL_OVERRIDES[key]
                overridden += 1

            rows_out.append(
                {
                    "id": sid,
                    "label": label,
                    "rank": rank_s,
                    "x": str(x),
                    "y": str(y),
                    "cost": str(cost),
                    "target": str(target),
                    "population": str(pop_val),
                }
            )

    with POP_OUT.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=out_fields, lineterminator="\n")
        w.writeheader()
        w.writerows(rows_out)

    print(f"Wrote {len(rows_out)} rows to {POP_OUT}")
    print(f"  Filled or replaced invalid/missing population: {fixed_zero}")
    print(f"  Label overrides applied: {overridden}")


if __name__ == "__main__":
    main()
