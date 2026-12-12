# Local snapshots for Full

Decision (2026-12-12): keep bundled snapshots for Store (Slim). Prioritize
first-use latency there. In Full, evaluate local generation for less-used
languages individually. Keep bundled snapshots for common languages and
expensive warmups until first-use measurements justify a change. This is a
research direction, not an enabled release feature.

## Download budget

The 0.2.0 Full ZIP after block sharing was 903.6 MiB. Snapshots accounted
for about 334.5 MiB. Removing **all** snapshots would leave about 569 MiB
(37% smaller, not half). Keeping the roughly 49 MiB of Store snapshots
would leave about 618 MiB (32% smaller) before any extra cache code.
These are estimates, not measured builds. Local generation trades download
bytes for first-use work and persistent disk space on the user's machine.

## Python feasibility probe

After `npm run build`, install Python Playwright and Chromium and run
`xvfb-run -a python3 research/local_snapshot.py`. The probe opens the
extension's offscreen HTML as a page in four separate Chromium processes
sharing a temporary profile. It does not exercise the production router.
Timing starts inside the page, not at browser launch or the Debug button.

| Mode | Daemon ready | Result or completed write |
| --- | ---: | ---: |
| Cold | 3554 ms | 3569 ms |
| Bundled | 605 ms | 626 ms |
| Generate clean snapshot | 3202 ms | 5312 ms |
| Restore from OPFS after restart | 516 ms | 536 ms |

One run, not a speed comparison. All three execution paths returned 42.
The generation process stopped the VM before sending any solution, encoded
and compressed its snapshot, then wrote 8,668,542 bytes to OPFS. It did
not execute a solution. The write time is not first-debug latency: this
approach would also need a restore before running the first solution.
Python was the test vehicle, not a proposal to change Slim.

## Before enabling a language

- Measure first breakpoint including generation, subsequent restore, peak
  memory and stored bytes. Compare with bundled and cold-only runs.
- Capture only clean daemon state after successful built-in warmups, before
  user input. Test whether capture can resume safely during background writes.
- Key by kernel, SDK, image, daemon, warmup and snapshot format. Invalidate
  stale entries, serialize writers, bound storage and recover from eviction,
  quota errors or corruption by cold booting without requiring a cache.
