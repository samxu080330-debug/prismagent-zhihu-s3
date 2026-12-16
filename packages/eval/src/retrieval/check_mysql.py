"""Independently check the optional end-to-end vector benchmarks and the stale-reader controls."""
import argparse
import json
import math
from pathlib import Path

from check_stress import digest, np, permutation, read


def verify(folder, matrices, core_only, recovery=False, join_order=False):
    variants = ["mysql", "cached-exact", "cached-auto", "int8x4", "binaryx16"]
    revision = ["rev-exact", "rev-auto", "rev-int8x4", "rev-binaryx16"]
    totals = []
    for n in (4000, 10000, 100000):
        def data(step):
            report = read(folder, f"mysql-{n}-{step}.json")
            assert report["n"] == n and report["step"] == step
            assert report["info"]["version"].startswith("8.4.") and report["info"]["ngram"] == 2
            return report

        phases = [""] if core_only else ["", "rev-"]
        for prefix in phases:
            assert data(prefix+"setup")["importMs"] > 0
        order = permutation(n, 2197301)
        dead = set(permutation(n, 9218263)[:n//10])
        fractions = [1, 0.5, 0.1, 0.01] if n == 4000 else [0.5, 0.1, 0.01, 0.001]
        if matrices:
            vectors, queries = matrices
            scores = np.empty((n, 24), dtype=np.float64)
            for i in range(0, n, 1024):
                j = min(i + 1024, n)
                scores[i:j] = vectors[i:j].astype(np.float64) @ queries[24:48].T
        truth, seen = {}, {}
        returned = comparisons = checked_id_count = checked_totals = checks = 0
        modes = variants if core_only else variants + revision + (["rev-rows"] if n == 10000 else [])
        for mode in modes:
            result = data(mode)
            assert [r["fraction"] for r in result["results"]] == fractions
            assert result["nodePeak"] > 0 and result["python"]["peak"] > 0
            if mode != "mysql":
                assert result["cache"]["count"] == n and result["buildMs"] > 0
            if mode.startswith("rev-"):
                m = result["memory"]
                for state in (m["baseline"], m["loaded"]):
                    assert state["tracked"] == state["arrayBuffers"] + state["heapUsed"]
                assert m["trackedDelta"] == m["loaded"]["tracked"] - m["baseline"]["tracked"]
            for r in result["results"]:
                f = r["fraction"]
                assert r["n"] == n and r["step"] == mode
                assert [row["query"] for row in r["rows"]] == list(range(24, 48))
                allowed = order[:round(f*n)]
                permitted = set(allowed)
                recalls, latencies = [], []
                for row in r["rows"]:
                    qid, top = row["query"], row["top"]
                    assert 0 < len(top) <= 10 and len(set(top)) == len(top)
                    assert set(top) <= permitted and row["leaks"] == 0
                    if (qid, f) not in truth:
                        if matrices:
                            indices = np.lexsort((allowed, -scores[allowed, qid-24]))[:10]
                            assert allowed[indices].tolist() == row["truth"], (n, mode, f, qid)
                        truth[qid, f] = row["truth"]
                    gold = truth[qid, f]
                    assert row["truth"] == gold and len(gold) == 10 and set(gold) <= permitted
                    if mode in ("mysql", "cached-exact", "rev-rows", "rev-exact"):
                        assert top == gold
                    key = (mode.removeprefix("cached-").removeprefix("rev-"), qid, f)
                    if key in seen:
                        assert top == seen[key], (n, mode, f, qid, top, seen[key])
                    seen[key] = top
                    comparisons += 1
                    returned += len(top)
                    recalls.append(len(set(top) & set(gold)) / len(gold))
                    assert recalls[-1] == row["recall"]
                    assert 0 < row["ms"] < math.inf
                    latencies.append(row["ms"])
                assert r["forbidden"] == 0
                assert math.isclose(r["recall10"], np.mean(recalls))
                assert math.isclose(r["p50Ms"], np.percentile(latencies, 50))
                assert math.isclose(r["p95Ms"], np.percentile(latencies, 95))
        for prefix in phases:
            report = data(prefix+"revoke")
            assert report["revoked"] == len(dead) == n//10
            assert report["before"]["count"] == n and report["after"]["count"] == n-len(dead)
            if prefix:
                assert report["before"]["fingerprint"] == data("rev-auto")["cache"]["fingerprint"]
                assert report["after"]["fingerprint"] != report["before"]["fingerprint"]
            assert [r["fraction"] for r in report["checks"]] == fractions
            for r in report["checks"]:
                active = set(order[:round(r["fraction"]*n)]) - dead
                assert r["outside"] == r["stale"] == 0
                assert r["total"] == 12 * min(10, len(active))
                checked_totals += r["total"]
                checks += 12
                if "returnedIds" in r:
                    assert len(r["returnedIds"]) == 12
                    for top in r["returnedIds"]:
                        assert len(top) == len(set(top)) == min(10, len(active))
                        assert set(top) <= active
                        checked_id_count += len(top)
                else:
                    assert not prefix and n in (4000, 10000)
        restarted = {}
        if recovery:
            rebuilt = read(folder, f"mysql-{n}-recovery.json")
            assert rebuilt["recovered"] == data("rev-revoke")["after"]
            assert len(rebuilt["during"]) == 1 and rebuilt["during"][0]["recall10"] == 1
            assert len(rebuilt["after"]) == 48
            assert [(r["fraction"], r["query"]) for r in rebuilt["after"]] == [
                (f, q) for f in fractions for q in range(24, 36)]
            checked = 0
            for row in rebuilt["during"] + rebuilt["after"]:
                q, f = row["query"], row["fraction"]
                allowed = order[:round(n*f)]
                active = np.array([i for i in allowed if i not in dead])
                expected = min(10, len(active))
                ids, gold = row["ids"], row["truth"]
                assert len(set(ids)) == len(ids) == len(set(gold)) == len(gold) == expected
                assert set(ids + gold) <= set(active)
                if matrices:
                    exact = active[np.lexsort((active, -scores[active, q-24]))[:10]]
                    assert exact.tolist() == gold
                assert len(set(ids) & set(gold)) / expected == row["recall10"]
                checked += len(ids)
            restarted = dict(restartQueries=49, restartIds=checked, restartForbidden=0)
        if join_order:
            trial = read(folder, f"mysql-{n}-order.json")
            assert trial["n"] == n and trial["revoked"] == len(dead) and len(trial["results"]) == 16
            for f in fractions:
                samples = [r for r in trial["results"] if r["fraction"] == f]
                eligible = set(order[:round(f*n)]) - dead
                assert [r["sourceFirst"] for r in samples] == [False, True, True, False]
                assert len({r["ids"] for r in samples}) == 1
                assert all(r["returned"] == len(eligible) and math.isfinite(r["ms"]) and
                           r["ms"] > 0 and len(r["ids"]) == 64 for r in samples)
            restarted.update(orderProbes=16, consistentIdDigests=True)
            fallback = read(folder, f"mysql-{n}-fallback.json")
            assert fallback["n"] == n and fallback["cache"]["count"] == n - len(dead)
            assert [r["fraction"] for r in fallback["records"]] == fractions
            for j, row in enumerate(fallback["records"]):
                allowed = order[:round(n*row["fraction"])]
                active = np.array([i for i in allowed if i not in dead])
                assert row["top"] == row["truth"] and row["qid"] == 24 + j
                assert math.isfinite(row["ms"]) and row["ms"] > 0
                assert len(set(row["top"])) == len(row["top"]) == min(10, len(active))
                assert set(row["top"]) <= set(active)
                if matrices:
                    exact = active[np.lexsort((active, -scores[active, j]))[:10]]
                    assert exact.tolist() == row["truth"]
            restarted.update(fallbackQueries=4, fallbackMatches=4)
        totals.append({"n": n, "methods": len(modes), "truthSets": len(truth),
                       "measuredQueries": comparisons, "checkedIds": returned, "forbidden": 0,
                       "revocationQueries": checks, "returnedAfterRevocation": checked_totals,
                       "individuallyRecheckedAfterRevocation": checked_id_count, "revokedHits": 0, **restarted})
    return {"withIndependentFloat64Truth": bool(matrices), "sizes": totals}


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("do_not_disable_assertions")
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--without-vectors", action="store_true")
    parser.add_argument("--core-only", action="store_true", help="Only verify runs using the row-by-row authority check")
    parser.add_argument("--recovery", action="store_true", help="Also verify reads during and after restart")
    parser.add_argument("--order", action="store_true", help="Also verify the SQL plan comparisons")
    args = parser.parse_args()
    matrices = None
    if not args.without_vectors:
        meta = read(args.directory, "metadata.json")
        assert digest(args.directory / "vectors.f32") == meta["vectorHash"]
        assert digest(args.directory / "queries.f32") == meta["queryHash"]
        corpus = np.memmap(args.directory / "vectors.f32", dtype="<f4", mode="r", shape=(100000, 512))
        questions = np.fromfile(args.directory / "queries.f32", dtype="<f4").reshape(120, 512)
        matrices = corpus, questions.astype(np.float64)
    print(json.dumps(verify(args.directory, matrices, args.core_only, args.recovery, args.order), indent=2))
