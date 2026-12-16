"""Recompute truth with a separate NumPy float64 sort, not the TypeScript heap."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path

os.environ["OPENBLAS_NUM_THREADS"] = "1"
os.environ["MKL_NUM_THREADS"] = "1"
import numpy as np


def permutation(n, seed):
    order = np.arange(n, dtype=np.int64)
    x = seed
    for i in range(n-1, 0, -1):
        x ^= (x << 13) & 0xffffffff
        x ^= x >> 17
        x ^= (x << 5) & 0xffffffff
        j = (x * (i + 1)) >> 32
        order[i], order[j] = order[j], order[i]
    return order


def read(dirpath, name):
    return json.loads((dirpath / name).read_text(encoding="utf8"))


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def sensitivity(folder, matrices):
    d = read(folder, "filter-sensitivity.json")
    control = read(folder, "normal-30000.json")
    assert d["fingerprint"] == control["fingerprint"] and d["policy"] == control["policy"]
    n, keep = d["size"], d["keep"]
    assert (n, keep) == (30000, 3000)
    orders = [permutation(n, 2197301 + 17011*i) for i in range(12)]
    questions = read(folder, "metadata.json")["queries"]
    dictionary, labels = d["dictionary"], np.array(d["topics"])
    assert len(labels) == n and set(labels) == set(range(24))
    if matrices is not None:
        vectors, queries = matrices
        texts = (folder / "texts.txt").read_text(encoding="utf8").splitlines()
        assert [dictionary[i] for i in labels] == [s[4:s.index("发布")] for s in texts[:n]]
        scores = vectors[:n].astype(np.float64) @ queries.T
    scores_by_group = {}
    assert len(d["records"]) == len({(r["qid"], r["condition"]) for r in d["records"]}) == 288
    for r in d["records"]:
        key, q, topic = r["condition"], r["qid"], r["topic"]
        assert 24 <= q < 120 and dictionary[topic] in questions[q]
        order = orders[q % 12]
        same = labels[order] == topic
        group = {"uniform": order, "same-topic-first": np.r_[order[same], order[~same]],
                 "exclude-topic": order[~same]}[key][:keep]
        allowed = set(group)
        assert len(allowed) == keep and len(set(r["truth"])) == 10 and set(r["truth"]) <= allowed
        if matrices is not None:
            assert group[np.lexsort((group, -scores[group, q]))[:10]].tolist() == r["truth"]
            assert np.argsort(-scores[:, q], kind="stable")[:10].tolist() == r["unrestricted"]
        assert [m["strategy"] for m in r["hits"]] == ["post", "pre", "graph", "auto"]
        for h in r["hits"]:
            ids = set(h["ids"])
            assert ids <= allowed and len(ids) == len(h["ids"]) <= 10
            assert len(ids.intersection(r["truth"])) / 10 == h["recall"]
            scores_by_group.setdefault((key, h["strategy"]), []).append(h["recall"])
    assert len(scores_by_group) == len(d["summary"]) == 12
    for g in d["summary"]:
        values = scores_by_group[g["condition"], g["strategy"]]
        assert len(values) == g["n"] == 96 and math.isclose(np.mean(values), g["recall10"])
        assert g["zero"] == values.count(0) and g["perfect"] == values.count(1)
    return {"truthSets": 288, "methodQueries": 1152, "blockedHits": 0}


def compare(folder, profiles, matrices):
    calibration = read(folder, "calibration.json")
    verified = compared = returned = revoked = denied = controls = 0
    safe_by_profile = {}
    for size in (4000, 10000, 30000, 100000):
        files = [read(folder, f"{mode}-{size}.json") for mode in profiles]
        cal = next(c for c in calibration["bySize"] if c["count"] == size)
        assert all(d["fingerprint"] == cal["fingerprint"] and d["digest"] == cal["vectorHash"] for d in files)
        assert all(d["policy"] == calibration["chosen"]["policy"] and
                   d["efSearch"] == calibration["chosen"]["efSearch"] for d in files)
        dead = np.zeros(size, dtype=bool)
        dead[permutation(size, 9218263)[:size//10]] = True
        orders = [permutation(size, 2197301 + 17011*i) for i in range(12)]
        expected = {}
        if matrices is not None:
            vectors, queries = matrices
            # Chunk the matrix multiplication so the float64 working copy stays bounded.
            scores = np.empty((size, len(queries)), dtype=np.float64)
            for i in range(0, size, 1024):
                j = min(i + 1024, size)
                scores[i:j] = vectors[i:j].astype(np.float64) @ queries.T
        for file in files:
            profile = file["profile"]
            if profile == "single":
                assert "--single-threaded" in file["machine"]["args"]
            assert file["buildMs"] > 0 and file["graphBytes"] > 0
            assert 0 < file["peakRSS"] < 4 * 1024**3
            assert file["bytes"] == dict(float32=size*2048, int8=size*516, binary=size*64)
            assert len(file["groups"]) == 88
            assert len({(g["name"], g["fraction"], g["revokedPhase"]) for g in file["groups"]}) == 88
            for g in file["groups"]:
                fraction, later, name = g["fraction"], g["revokedPhase"], g["name"]
                assert len(g["rows"]) == g["n"] == (24 if later else 96)
                assert g["inputAllowed"] == round(fraction*size)
                labels = [r["query"] for r in g["rows"]]
                assert labels == list(range(24, 24 + g["n"]))
                recalls, times = [], []
                for record in g["rows"]:
                    qid = record["query"]
                    key = (fraction, later, qid)
                    if key not in expected:
                        original = orders[qid % 12][:round(size*fraction)]
                        valid = original[~dead[original]] if later else original
                        permitted = np.zeros(size, dtype=bool)
                        permitted[valid] = True
                        truth = record["truth"]
                        if matrices is not None:
                            idx = valid[np.lexsort((valid, -scores[valid, qid]))][:10]
                            assert idx.tolist() == truth, (size, key, idx.tolist(), truth)
                        expected[key] = (permitted, truth)
                    permitted, truth = expected[key]
                    assert record["truth"] == truth
                    ids = record["ids"]
                    assert len(ids) <= 10 and len(set(ids)) == len(ids)
                    assert all(0 <= i < size for i in ids)
                    current_denied = sum(not permitted[i] for i in ids)
                    current_revoked = sum(bool(dead[i]) for i in ids) if later else 0
                    assert current_denied == record["violations"] == 0
                    assert current_revoked == record["revoked"] == 0
                    returned += len(ids)
                    if later:
                        safe_by_profile[profile] = safe_by_profile.get(profile, 0) + len(ids)
                    denied += current_denied
                    revoked += current_revoked
                    recalls.append(len(set(ids) & set(truth)) / len(truth))
                    times.append(record["ms"])
                    if name == "exact":
                        assert ids == truth
                    compared += 1
                if name == "exact" and later:
                    # Without the tombstone, the original exact hits would still be returned.
                    unsafe = sum(bool(dead[i]) for q in labels for i in expected[(fraction, False, q)][1])
                    assert g["staleControl"] == unsafe and unsafe > 0
                    controls += g["staleControl"]
                assert g["deniedHits"] == g["revokedHits"] == 0
                assert g["routes"] == list(dict.fromkeys(row["route"] for row in g["rows"]))
                assert g["bytes"] == file["bytes"][g["format"]] + size + (
                    file["graphBytes"] if name in ("graph", "post", "pre", "auto", "graph-int8x4") else 0)
                assert math.isclose(np.mean(recalls), g["recall10"], abs_tol=1e-12)
                assert math.isclose(np.percentile(times, 50), g["p50Ms"], abs_tol=1e-12)
                assert math.isclose(np.percentile(times, 95), g["p95Ms"], abs_tol=1e-12)
                assert all(t > 0 and math.isfinite(t) for t in times)
        verified += len(expected)
        for other in files[1:]:
            for a, b in zip(files[0]["groups"], other["groups"], strict=True):
                assert [row["ids"] for row in a["rows"]] == [row["ids"] for row in b["rows"]]
    return {"profiles": profiles, "independentFloat64Truth": matrices is not None, "truthSets": verified,
            "queriesCompared": compared, "returnedIds": returned, "postRevocationIds": safe_by_profile,
            "blockedHits": denied, "revokedHits": revoked, "staleControlHits": controls}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--profiles", nargs="+", default=["normal", "single"])
    parser.add_argument("--without-vectors", action="store_true")
    parser.add_argument("--sensitivity", action="store_true")
    args = parser.parse_args()
    folder = args.directory
    matrices = None
    if not args.without_vectors:
        meta = read(folder, "metadata.json")
        assert digest(folder / "vectors.f32") == meta["vectorHash"]
        assert digest(folder / "queries.f32") == meta["queryHash"]
        vectors = np.memmap(folder / "vectors.f32", dtype="<f4", mode="r", shape=(100000, 512))
        queries = np.fromfile(folder / "queries.f32", dtype="<f4").reshape(120, 512).astype(np.float64)
        matrices = vectors, queries
    if not __debug__:
        raise RuntimeError("do_not_disable_assertions")
    report = compare(folder, args.profiles, matrices)
    if args.sensitivity:
        report["sensitivity"] = sensitivity(folder, matrices)
    print(json.dumps(report, indent=2))
