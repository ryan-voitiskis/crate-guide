# Session suggestion performance

This benchmark characterizes the existing pitch-driven suggestion path before
any optional optimization. The protocol and pass/fail budget below were checked
in before observing baseline results.

## Authorization and interpretation

- **Implementation authority:** the repository maintainer authorized the planned
  Plan 055 characterization work.
- **Budget provenance:** Codex proposed the numeric values and checked them in
  before observing the baseline. They are engineering regression defaults, not
  values independently selected or accepted by the maintainer and not a product
  latency promise.
- **Supported engine:** Playwright 1.59.1 bundled Chromium.
- **Baseline hardware:** Apple M5, 10-core CPU, 24 GB memory. No device serial,
  hardware UUID, or other unique identifier is recorded.
- **CPU protocol:** Chrome DevTools Protocol CPU throttle rate `4` for every
  warm-up and measured gesture.
- **Corpus:** a deterministic 10,000-track library generated from a fixed
  algorithm. The source deck, loaded tracks, played IDs, and pitch sequence are
  fixed by the benchmark.
- **Warm-up:** 10 complete synthetic fader gestures. Warm-up samples are
  discarded.
- **Measurement:** 40 complete synthetic fader gestures.
- **Isolation:** Vitest runs browser files serially so unrelated Worker,
  IndexedDB, and CPU-heavy fixtures cannot consume the calibrated sample.

## Budget

The existing path passes only when all three conditions hold across the 40
measured gestures:

- suggestion recomputation duration p95 is at most `16.7 ms`;
- gesture frame-interval p95 is at most `20 ms`; and
- there are zero long tasks over `50 ms` attributable to suggestion
  recomputation.

The long-task rule is controlled by `SESSION_SUGGESTIONS_REQUIRE_ZERO_LONG_TASKS`
(`0` or `1`). When it is unset, developer machines enforce the rule and CI
(`CI=true`, as GitHub Actions sets it) relaxes it (owner decision,
25 November 2026): shared runners failed the rule twice in a row with
1 and then 3 attributable long tasks out of 680 recomputations, while both p95
budgets passed with margin. With the rule relaxed, CI allows attributable long
tasks up to 1% of recomputations (6 of 680). Both p95 budgets and the
deterministic checksum are enforced everywhere, and every run logs the
long-task count, its budget and the longest attributable task.

If the baseline passes, Plan 055 retains the simpler suggestion algorithm and
lands the characterization gate. If it fails, the implementation must coalesce
pointer-driven recomputation to animation frames and use a stable bounded top-50
selection (or an equivalently proven approach), then rerun this same protocol.
Any optimization must preserve exact scores, filters, limit, descending order,
and original candidate order for ties.

## Results

The pre-optimization baseline was measured on 2026-07-22 with:

```bash
npx vitest run --project browser test/browser/sessionSuggestionsPerformance.browser.test.ts --reporter=verbose
```

| Metric                            | Raw samples | p95 / count | Budget     | Result |
| --------------------------------- | ----------: | ----------: | ---------- | ------ |
| Suggestion recomputation duration |         680 |      5.4 ms | <= 16.7 ms | Pass   |
| Gesture frame interval            |         640 |      9.9 ms | <= 20 ms   | Pass   |
| Attributable long tasks           |         680 |           0 | 0          | Pass   |

All 40 measured gestures produced the same deterministic result checksum
(`20953.676`). The checked-in browser test emits every raw recomputation and
frame-interval sample as JSON before applying the assertions, so a maintainer
can inspect the complete distribution on every run rather than relying only on
this snapshot.

The existing algorithm was therefore retained at first: the predeclared
engineering STOP condition applied because the observed baseline was within
budget.

## Bounded top-50 selection (November 2026)

Plan 080 added saved-set transition history to suggestion ranking and a heavy
history fixture to this benchmark (400 saved sets of 30 entries; the source
track is followed by more than 100 different candidates). Recomputation then
cost about 15% more, and on GitHub Actions runners the recomputation p95 ranged
from 13.1 to 17.4 ms, so the 16.7 ms budget failed by chance.

`getTrackSuggestions` now uses the stable bounded top-50 selection predeclared
above. It filters and ranks candidates in one pass, keeps only the best `limit`
in rank order (a candidate goes after every kept candidate of equal rank), and
builds full suggestion objects only for those. Scores, filters, the limit,
descending order and original order among ties are unchanged:

- a unit test compares the result with the previous filter, full stable sort and
  slice across 400 generated cases with many exact ties, history, unscored
  candidates and unusual limits; and
- the benchmark's deterministic checksum is identical before and after
  (`20953.108` with the history fixture).

| Run (Apple M5, CPU throttle 4) | Recomputation p95 |
| ------------------------------ | ----------------: |
| Before history (Plan 080)      |            3.8 ms |
| With history, full sort        |        4.2–4.6 ms |
| With history, bounded top-50   |        1.5–2.3 ms |

Animation-frame coalescing remains unimplemented: it would reduce how often
suggestions recompute, not how long each recomputation takes, and the bounded
selection alone restores the budget's headroom.
