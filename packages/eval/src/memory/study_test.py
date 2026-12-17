"""Offline controls. Run with python -B packages/eval/src/memory/study_test.py."""
import unittest
import numpy as np
import study


class SimulationChecks(unittest.TestCase):
    def test_judge_uses_noisy_direction_and_regret_not_error_rate(self):
        posterior = np.array([[.5, .5, .375], [.95, .99, .95], [.7, .95, .695], [.5, .5, .375]])
        labels = np.array([True, False, True, False])
        data = study.judge(posterior, np.full(4, .5), np.array([.8, .2, .8, .3]),
                           labels, np.array([True, True, True, False]), np.array([False, True, True, True]))
        np.testing.assert_allclose(data[:, 0], [0, .3, 0, 0])
        self.assertAlmostEqual(data[:, 1].mean(), .5)
        self.assertAlmostEqual(data[:, 2].mean(), 0)
        self.assertAlmostEqual(data[:, 0].mean(), .075)

    def test_detection_false_alarm_and_person_bootstrap_can_be_partial(self):
        count = 4
        a = np.zeros((count, 10, 3))
        a[:, :, 2] = np.array([0, 1, 1, 0])[:, None]
        a[:, 5:, 0] = np.array([0, .1, .2, .3])[:, None]
        a[:, 5:, 1] = np.array([0, 1, 0, 1])[:, None]
        target = np.broadcast_to((np.arange(4) < 2)[:, None], (4, 10))
        report = study.summarize({"local": a, "hier": np.zeros_like(a)}, target, np.eye(count))
        self.assertEqual(report["local"]["detected"], .5)
        self.assertEqual(report["local"]["falseAlarm"], .5)
        self.assertEqual(report["local"]["lateRegret"], [.15, .0075, .2925])
        self.assertEqual(report["hier"]["localMinus"]["lateAsked"], [.5, 0., 1.])

    def test_frozen_outcomes_do_not_leak_future_or_another_domain(self):
        x = study.cohort()
        _, domains, approved, count, votes, first = study.scenario("stable", x)
        j = 6
        before = study.evidence("local", j, domains, x["threshold"], approved, count, votes, first)
        for data in (count, votes, first):
            data[:, j:] = 20
            data[:, 1::2] = 20
        after = study.evidence("local", j, domains, x["threshold"], approved, count, votes, first)
        np.testing.assert_array_equal(before, after)
        self.assertTrue((after[0][:, 1] == 0).all())

    def test_typescript_posterior_against_scipy(self):
        pairs = [(s, n, t) for n in range(0, 19) for s in range(n + 1) for t in (.2, .37, .5, .61, .8)]
        s, n, t = np.array(pairs).T
        actual = study.local_typescript(pairs)
        expected = study.distribution("local", s[:, None], n[:, None], 0, t)
        np.testing.assert_allclose(actual, expected, atol=1e-12, rtol=0)
        self.assertTrue(np.all(actual[:, 2] <= actual[:, 1] + 1e-12))


if __name__ == "__main__":
    unittest.main()
