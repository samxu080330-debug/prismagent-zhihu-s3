"""§6 fixed PCG64 draws and paired cluster bootstrap. The planner only gets public inputs."""
import json
import subprocess
from pathlib import Path

import numpy as np

F, N, K = 100, 500, 4
SEED = 121505
WORLDS = ('base', 'prior', 'corr', 'pair', 'noise')
ARMS = ('fixed', 'random', 'impact', 'greedy', 'dp', 'flat', 'perfect', 'free')
NAMES = ('regret', 'asked', 'netLoss', 'firstHit', 'zeroAsk', 'refusals', 'useless',
         'afterRefusal', 'readyAt', 'ready', 'zeroLocalEffect')


def draw(rng):
    weights = rng.uniform(.5, 2, K)
    weights /= weights.sum()
    alternative = rng.uniform(.25, .75)
    truth = rng.random((N, K))
    actual = np.exp(rng.normal(0, .25, (N, K))) * weights
    actual /= actual.sum(axis=1, keepdims=True)
    common = rng.random((N, 1)) < .5
    copy = rng.random((N, K)) < .8
    reply = rng.random((N, K))
    refused = rng.random((N, K)) < .2
    shuffle = rng.random((N, K)).argsort(axis=1)
    worlds = {}
    for name in WORLDS:
        bits = truth < (.8 if name == 'prior' else .5)
        if name == 'corr':
            bits = np.where(copy, common, bits)
        worlds[name] = dict(truth=bits.astype(int).tolist(), real=actual.tolist(), pair=name == 'pair',
                            correct=(reply < (.55 if name == 'noise' else .8)).tolist(),
                            refused=refused.tolist(), shuffle=shuffle.tolist())
    return dict(family=dict(weights=weights.tolist(), alternative=alternative), worlds=worlds)


def simulate():
    rng = np.random.default_rng(SEED)
    stats = np.empty((len(WORLDS), len(ARMS), F, len(NAMES)))
    path = Path(__file__).resolve().parent / 'src' / 'study.ts'
    with subprocess.Popen(['node', str(path)], text=True, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, encoding='utf-8') as proc:
        for i in range(F):
            proc.stdin.write(json.dumps(draw(rng), separators=(',', ':')) + '\n')
            proc.stdin.flush()
            result = json.loads(proc.stdout.readline())
            for w, name in enumerate(WORLDS):
                stats[w, :, i] = result[name]
        proc.stdin.close()
        if proc.wait():
            raise RuntimeError('offline replay failed')
    return stats


def intervals(stats):
    panels = np.random.default_rng(SEED + 1).integers(F, size=(2000, F))
    report = dict(families=F, itemsPerFamily=N, seed=SEED, resamples=2000, bootstrapSeed=SEED + 1,
                  generator='PCG64', numpy=np.__version__, worlds={}, arms=ARMS, stats=NAMES)
    for w, name in enumerate(WORLDS):
        cell = report['worlds'][name] = dict(means={}, ci95={}, dpMinus={}, worst={})
        # 同一面板同时用于所有策略、真值机制和指标。
        means = stats[w].mean(axis=1)
        boots = np.stack([a[panels].mean(axis=1) for a in stats[w]])
        for i, arm in enumerate(ARMS):
            cell['means'][arm] = dict(zip(NAMES, means[i].tolist()))
            cell['means'][arm]['uselessPerQuestion'] = float(means[i, 6] / means[i, 1]) if means[i, 1] else None
            cell['means'][arm]['afterRefusalCount'] = int(round(means[i, 7] * N * F))
            cell['ci95'][arm] = dict(zip(NAMES, np.quantile(boots[i], [.025, .975], axis=0).T.tolist()))
            worst = int(np.argmax(stats[w, i, :, 0]))
            cell['worst'][arm] = dict(family=worst + 1, regret=float(stats[w, i, worst, 0]))
            if arm == 'dp':
                continue
            delta = means[4] - means[i]
            limits = np.quantile(boots[4] - boots[i], [.025, .975], axis=0)
            cell['dpMinus'][arm] = dict(zip(NAMES, np.vstack([delta, limits]).T.tolist()))
            cell['dpMinus'][arm]['regretLowPrecision'] = bool(limits[1, 0] - limits[0, 0] > .012)
    return report


if __name__ == '__main__':
    stats = simulate()
    report = intervals(stats)
    report['familyMeans'] = stats.tolist()
    print(json.dumps(report, ensure_ascii=False, separators=(',', ':'), allow_nan=False))
