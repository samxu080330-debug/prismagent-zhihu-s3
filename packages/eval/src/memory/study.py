"""Fifth-round PCG64 simulation, a local TypeScript arm and two unrelated-history counterexamples."""
import argparse
import csv
import json
import os
from pathlib import Path
import subprocess

os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
import numpy as np
import scipy
from scipy.special import betaln, betainc, softmax

USERS, ROUNDS, SEED = 1000, 10, 121506
ARMS = ("none", "raw", "text", "hier", "isolated", "point", "no_visit", "local")
SCENES = ("stable", "drift", "independent", "unrelated3", "unrelated5")
G = np.array([.1, .3, .5, .7, .9])[None, :]


def cohort():
    # Preserve the order and shapes of every draw in the original program.
    rng = np.random.default_rng(SEED)
    hidden = rng.uniform(.1, .9, (USERS, 1))
    stable = rng.beta(12 * hidden, 12 * (1 - hidden), size=(USERS, 2))
    other = rng.uniform(.1, .9, (USERS, 2))
    independent = rng.beta(12 * other, 12 * (1 - other))
    size = (USERS, ROUNDS)
    return dict(stable=stable, independent=independent, threshold=rng.uniform(.2, .8, size),
                approval=rng.random(size) < .8, visit=rng.random(size) < .6,
                ballots=rng.random((*size, 2)), slipped=rng.random(size) < .15,
                reversal=rng.random(size) < .15, typo=rng.random(size) < .08)


def scenario(name, inputs):
    sparse = name.startswith("unrelated")
    domains = np.arange(ROUNDS) % 2 if not sparse else (np.arange(ROUNDS) >= 5).astype(int)
    w = inputs["independent" if sparse or name == "independent" else "stable"]
    truth = w[:, domains].copy()
    if name == "drift":
        truth[:, 5:] = 1 - truth[:, 5:]
    approved = inputs["approval"].copy()
    visit = inputs["visit"].copy()
    if sparse:
        # Only 3 or 5 unrelated decisions may be reused. Do not add later target-domain labels.
        approved[:] = np.arange(ROUNDS) < int(name[-1])
        visit[:] = False
    hits = (inputs["ballots"] < truth[:, :, None]).astype(int)
    count = approved * (1 + visit.astype(int))
    votes = approved * (hits[:, :, 0] + visit * hits[:, :, 1])
    return truth, domains, approved, count, votes, hits[:, :, 0]


def evidence(arm, j, domains, threshold, approved, count, votes, initial):
    d = domains[j]
    n = np.zeros((USERS, 2), dtype=int)
    s = n.copy()
    if arm == "raw":
        past = np.flatnonzero(domains[:j] == d)
        dist = np.where(approved[:, past], abs(threshold[:, past] - threshold[:, [j]]), np.inf)
        top = past[dist.argsort(axis=1, kind="stable")[:, :2]]
        n[:, d] = np.take_along_axis(count, top, axis=1).sum(1)
        s[:, d] = np.take_along_axis(votes, top, axis=1).sum(1)
    elif arm != "none":
        for k in (0, 1):
            if arm == "local" and k != d:
                continue
            past = np.flatnonzero(domains[:j] == k)
            if arm == "no_visit":
                n[:, k] = approved[:, past].sum(1)
                s[:, k] = (approved[:, past] * initial[:, past]).sum(1)
            else:
                n[:, k] = count[:, past].sum(1)
                s[:, k] = votes[:, past].sum(1)
    return s, n


def distribution(arm, s, n, d, t):
    shared = arm in ("hier", "point", "no_visit")
    if arm == "local":
        a0 = b0 = np.full((1, 1), 6.)
    elif shared or arm == "isolated":
        a0, b0 = G * 12, (1 - G) * 12
    else:
        a0 = b0 = np.ones((1, 1))
    ll = 0.
    for i in (0, 1):
        if i == d or shared:
            ll = ll + betaln(a0 + s[:, i, None], b0 + n[:, i, None] - s[:, i, None]) - betaln(a0, b0)
    mix = softmax(ll, axis=1)
    a = a0 + s[:, d, None]
    b = b0 + n[:, d, None] - s[:, d, None]
    avg = a / (a + b)
    mean = (mix * avg).sum(1)
    sd = np.sqrt(np.maximum(0, (mix * avg * (a + 1) / (a + b + 1)).sum(1) - mean * mean))
    p = (mix * betainc(b, a, 1 - t[:, None])).sum(1)
    hi = (mix * avg * betainc(b, a + 1, 1 - t[:, None])).sum(1)
    empty = n.sum(1) == 0 if shared else n[:, d] == 0
    reset = empty | (sd > .278)
    if arm == "point":
        reset = empty
        p = (mean > t).astype(float)
        hi = mean * p
    mean[reset], p[reset], hi[reset] = .5, 1 - t[reset], (1 - t[reset] ** 2) / 2
    return np.stack([mean, p, hi], axis=1)


def local_typescript(rows):
    path = Path(__file__).with_name("simulate.ts")
    payload = json.dumps(rows, separators=(",", ":"))
    result = subprocess.run(["node", str(path)], input=payload, text=True, capture_output=True, timeout=120)
    if result.returncode:
        raise RuntimeError(result.stderr)
    return np.asarray(json.loads(result.stdout))


def judge(post, threshold, truth, observed, statement, choice):
    mean, p, hi = post.T
    ask = (p > .2) & (p < .8)
    lik = np.where(observed, .85, .15)
    adjusted = (hi * lik + (mean - hi) * (1 - lik)) / (p * lik + (1 - p) * (1 - lik))
    chosen = np.where(ask, adjusted, mean) > threshold
    regret = np.maximum(truth, threshold) - np.where(chosen, truth, threshold)
    cred = np.where(statement, p, 1 - p)
    flags = (statement != choice) & (cred >= .60)
    assert np.all((regret >= 0) & (regret <= 1))
    return np.stack([regret, ask, flags], axis=1)


def bootstrap():
    ids = np.random.default_rng(SEED + 1).integers(USERS, size=(2000, USERS))
    return np.stack([np.bincount(r, minlength=USERS) / USERS for r in ids])


def ci(weight, value):
    return np.stack([value.mean(0), *np.quantile(weight @ value, [.025, .975], axis=0)], axis=-1).round(8).tolist()


def summarize(outcomes, labels, weight):
    report = {}
    for arm, values in outcomes.items():
        regret, asked, flags = values.transpose(2, 0, 1)
        late = values[:, 5:, :2].mean(1)
        result = dict(regret=ci(weight, regret), asked=ci(weight, asked),
                      detected=float(flags[labels].mean()), falseAlarm=float(flags[~labels].mean()),
                      meanRegret=float(regret.mean()), meanAsked=float(asked.mean()),
                      lateRegret=ci(weight, late[:, 0]), lateAsked=ci(weight, late[:, 1]))
        for ref in ("hier", "local"):
            diff = outcomes[ref] - values
            result[ref + "Minus"] = dict(regret=ci(weight, diff[:, :, 0]),
                late=ci(weight, diff[:, 5:, 0].mean(1)), lateAsked=ci(weight, diff[:, 5:, 1].mean(1)),
                full=ci(weight, diff[:, :, 0].mean(1)), asked=ci(weight, diff[:, :, 1].mean(1)))
        report[arm] = result
    return report


def run(out):
    out.mkdir(parents=True, exist_ok=True)
    x = cohort()
    weight = bootstrap()
    profile = dict(seed=SEED, users=USERS, steps=ROUNDS, arms=ARMS, synthetic=True, numpy=np.__version__,
                   scipy=scipy.__version__, resamples=2000, bootstrapSeed=SEED + 1, scenes={}, maxError={})
    packed = {}
    for scene in SCENES:
        truth, domains, approved, count, votes, initial = scenario(scene, x)
        threshold = x["threshold"]
        ideal = truth > threshold
        observed = ideal ^ x["slipped"]
        statement = ideal ^ x["typo"]
        choice = ideal ^ x["reversal"]
        outcomes = {}
        for arm in ARMS:
            post, rows = [], []
            for j, d in enumerate(domains):
                s, n = evidence(arm, j, domains, threshold, approved, count, votes, initial)
                post.append(distribution(arm, s, n, d, threshold[:, j]))
                if arm == "local":
                    rows.extend(zip(s[:, d].tolist(), n[:, d].tolist(), threshold[:, j].tolist()))
            if arm == "local":
                actual = local_typescript(rows).reshape(ROUNDS, USERS, 3)
                err = float(np.abs(actual - post).max())
                assert err < 1e-10, err
                profile["maxError"][scene] = err
                post = actual
            scores = [judge(post[j], threshold[:, j], truth[:, j], observed[:, j],
                            statement[:, j], choice[:, j]) for j in range(ROUNDS)]
            values = outcomes[arm] = np.stack(scores, axis=1)
            assert np.array_equal(values[:, 0], outcomes["none"][:, 0])
            if scene.startswith("unrelated") and arm in ("local", "text", "isolated", "raw"):
                assert np.array_equal(values[:, 5:], outcomes["none"][:, 5:])
            packed[scene + "_" + arm] = values
        report = summarize(outcomes, x["reversal"], weight)
        profile["scenes"][scene] = report
        print(scene, "asked/regret (6-10)", " ".join(
            f"{a}={report[a]['lateAsked'][0]:.4f}/{report[a]['lateRegret'][0]:.6f}" for a in ARMS))
    packed["reversal"] = x["reversal"]
    np.savez_compressed(out / "people.npz", **packed)
    (out / "study.json").write_text(json.dumps(profile, indent=2) + "\n", encoding="utf-8")
    with (out / "study.csv").open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(["场景", "方法", "第几次", "平均问数", "问数下界", "问数上界", "平均后悔", "后悔下界", "后悔上界"])
        for scene, reports in profile["scenes"].items():
            for arm, r in reports.items():
                for j in range(ROUNDS):
                    writer.writerow([scene, arm, j+1, *r["asked"][j], *r["regret"][j]])
                writer.writerow([scene, arm, "第6至10次", *r["lateAsked"], *r["lateRegret"]])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    run(parser.parse_args().output)
