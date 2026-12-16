"""Summarize the raw, unrounded audit JSONs. Input and destination are explicit."""
import argparse
import csv
import json
from pathlib import Path


def table(dest, name, records):
    def fmt(x):
        return round(x, 7) if isinstance(x, float) else x

    with (dest/name).open("w", encoding="utf8", newline="") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        headers = list(records[0])
        writer.writerow(headers)
        for r in records:
            if list(r) != headers:
                raise ValueError("inconsistent_columns")
            writer.writerow([fmt(x) for x in r.values()])


def export(folder, dest, memory_only=False):
    def read(name):
        return json.loads((folder/(name+".json")).read_bytes())

    dest.mkdir(parents=True, exist_ok=True)
    calibration = read("calibration")
    table(dest, "calibration.csv", [t for size in calibration["bySize"] for t in size["trials"]])
    times, stats = [], []
    for profile in ["normal", "single"]:
        for n in [4000, 10000, 30000, 100000]:
            d = read(f"{profile}-{n}")
            stats.append(dict(profile=profile, size=n, graphBuildMs=d["buildMs"], height=d["height"],
                              int8BuildMs=d["int8Ms"], binaryBuildMs=d["binaryMs"],
                              peakProcessBytes=d["peakRSS"], graphBytes=d["graphBytes"],
                              float32Bytes=d["bytes"]["float32"], int8Bytes=d["bytes"]["int8"],
                              binaryBytes=d["bytes"]["binary"], graphSHA256=d["fingerprint"]))
            for record in d["groups"]:
                r = record.copy()
                rows = r.pop("rows")
                r["routes"] = "+".join(r["routes"])
                r["returned"] = sum(len(row["ids"]) for row in rows)
                r["minRecall"] = min(len(set(row["ids"]) & set(row["truth"])) / len(row["truth"]) for row in rows)
                r["queriesBelow95Percent"] = sum(
                    len(set(row["ids"]) & set(row["truth"])) / len(row["truth"]) < 0.95 for row in rows)
                # Negative control belongs to the mask, not to each method.
                r["staleControl"] = r["staleControl"] if r["name"] == "exact" and r["revokedPhase"] else ""
                times.append(dict(profile=profile, **r))
    table(dest, "memory.csv", times)
    table(dest, "build.csv", stats)
    if memory_only:
        return
    db, guards = [], []
    for n in (4000, 10000, 100000):
        for step in ["mysql", "cached-exact", "cached-auto", "int8x4", "binaryx16",
                     "rev-exact", "rev-auto", "rev-int8x4", "rev-binaryx16"] + (["rev-rows"] if n == 10000 else []):
            d = read(f"mysql-{n}-{step}")
            for result in d["results"]:
                r = result.copy()
                rows = r.pop("rows")
                db.append(dict(**r, queries=len(rows), returned=sum(len(row["top"]) for row in rows),
                               maxMs=max(row["ms"] for row in rows),
                               cacheBuildMs=d["buildMs"] if step != "mysql" else 0,
                               cacheIndexBytes=d.get("cache", {}).get("bytes", 0),
                               trackedDeltaBytes=d.get("memory", {}).get("trackedDelta", ""),
                               rssDeltaBytes=d.get("memory", {}).get("rssDelta", ""),
                               nodePeakBytes=d["nodePeak"], pythonPeakBytes=d["python"]["peak"]))
        for prefix in ("", "rev-"):
            start = read(f"mysql-{n}-{prefix}setup")
            end = read(f"mysql-{n}-{prefix}revoke")
            for r in end["checks"]:
                guards.append(dict(n=n, method="rev-auto" if prefix else "cached-exact",
                                   fraction=r["fraction"], importMs=start["importMs"], revoked=end["revoked"],
                                   before=end["before"]["count"], after=end["after"]["count"],
                                   returned=r["total"], revokedHits=r["stale"], outside=r["outside"],
                                   individualIds="returnedIds" in r))
    table(dest, "mysql.csv", db)
    table(dest, "mysql-revocation.csv", guards)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("directory", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--memory-only", action="store_true")
    args = p.parse_args()
    export(args.directory, args.output, args.memory_only)
