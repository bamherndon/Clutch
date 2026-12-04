# ADR-0010 — Serialize test and build runs through one lock, then raise parallelism inside a run

**Status:** Accepted · **Date:** 2026-12-04

## Context

Several agents working this repo at once, each running a build, produced a
system-wide out-of-memory event on the development machine: 12 cores, 7.8 GB
RAM. The kernel's task table showed eight node processes holding 6.5 GB of
7.8 GB, and the OOM killer's victim was a browser tab, not any of the builds —
the killer picks the most killable process by its own heuristic, not the
process responsible for the pressure.

Two earlier changes treated the symptom rather than the cause. `maxWorkers:
'50%'` was the first jest configuration; it scaled with core count, which does
not predict available memory, and a 12-core machine gave every suite six
workers. #52 shrank that to a fixed `maxWorkers: 2`. Both changes made a
single, solitary run safer, but neither changes what happens when more than
one run is in flight — which is the normal state of this repo, because more
than one agent works it at a time. Shrinking every run to survive the
overlapping case makes the common, non-overlapping case slower for no benefit,
and it did not actually prevent a second OOM: nothing stopped two agents from
each starting a `maxWorkers: 2` build at the same moment.

"One agent at a time" was the practice that was supposed to prevent overlap.
Nothing enforced it.

## Decision

**Serialize runs through a single exclusive lock, and only because runs are
then exclusive, raise the parallelism allowed inside one.**

`scripts/test-runner.sh <command...>` takes an exclusive `flock` on
`$(git rev-parse --git-common-dir)/clutch-test-runner.lock` before running its
argument and releases it after. That path resolves to the main checkout's
`.git` from inside any linked worktree, so every agent working this repo
queues on the same lock regardless of which worktree it is in, while a
separate clone of the repo gets its own lock and does not serialize against
this one.

`flock`, not a PID lockfile. The lock is held on an open file descriptor and
the kernel releases it the instant that descriptor closes — including when
the holder is killed by signal 9, which is how processes on this machine
actually die. A PID lockfile would go stale exactly when it is needed most
(the holder died before it could clean up), and the first thing anyone would
then write is stale-lock-detection logic that is subtly wrong. Verified by
`kill -9`-ing the runner mid-run: the lock was available to a second waiter
within milliseconds, no cleanup step involved.

One footgun required a specific fix to the script, not just a warning. The
root's queued build runs `npm ci && npm run build`, which fans out to every
workspace's `build`; if a workspace's `build` ever calls a *queued* script of
its own, the inner call would try to take a lock its own parent already holds
and block until the wait times out — a deadlock. The runner exports
`CLUTCH_TEST_LOCK_HELD=1` once it has the lock, and checks for that marker
before trying to acquire anything: if set, it runs the command directly. This
was tested directly (an inner invocation nested inside an outer one returns
immediately rather than blocking) as well as indirectly (the marker set by
hand).

**Because exclusion is now structural, a queued run is allowed to use more
jest workers than an unqueued one.** Rather than raising `maxWorkers` in the
configs — which would also raise it for a bare, unqueued `npm test`, the one
path that still has no protection against overlap — four of the five
packages' configs read it from an env var with the conservative value kept as
the default:

```js
maxWorkers: Number(process.env.CLUTCH_JEST_WORKERS) || 2,
```

`scripts/test-runner.sh` sets `CLUTCH_JEST_WORKERS=4` only while it holds the
lock. Measured on this machine, per package, peak memory inside the cgroup
and max process count, before (`maxWorkers: 2`, the unqueued default) and
after (`CLUTCH_JEST_WORKERS=4`, the queued path):

| Package | Before (2 workers) | After (4 workers) |
| --- | --- | --- |
| `heartland-webhooks-core` | 2195 MiB / 12 procs | 2315 MiB / 14 procs |
| `heartland-webhooks-dispatcher` | 2015 MiB / 12 procs | 1933 MiB / 14 procs |
| `heartland-webhooks-logging-handler` | 2011 MiB / 12 procs | 2151 MiB / 14 procs |
| `heartland-webhooks-integration-tests` (`test:unit`) | 3445 MiB / 12 procs | 4996 MiB / 15 procs |

(Figures include this shell session's own idle baseline inside the same
cgroup, roughly 1.2 GB / 4 procs at the time of measurement — the deltas
between rows are the meaningful number, not the absolute figures.)

`heartland-webhooks-infrastructure` deliberately does **not** read
`CLUTCH_JEST_WORKERS` and stays hardcoded at `maxWorkers: 1`. Measured there:
1 worker peaked at 3198 MiB / 14 procs; 2 workers (a CLI override, not
committed) peaked at 3647 MiB / 15 procs — about 450 MiB for one additional
worker, versus roughly 60-140 MiB per worker in the other three packages,
because every suite in that package loads `aws-cdk-lib` and each worker pays
that cost again. `heartland-webhooks-integration-tests` is the other package
that costs noticeably more per worker, for the same shape of reason: its
suites type-check against several `@aws-sdk/client-*` packages. `4` is not a
number to raise globally without re-measuring every package again,
particularly those two.

## Consequences

- **A waiting run is a run that is not running.** Wall-clock time goes up when
  two or more agents want to build or test at the same moment — the second
  (and third, …) now waits instead of racing the first for memory. That is the
  trade being made on purpose: slower-but-serial over fast-but-occasionally-fatal.
- **`flock` gives exclusion, not fairness.** The kernel wakes an arbitrary
  waiter when the lock frees, not the one that has waited longest. This is a
  lock with a crowd, not a FIFO queue — fine here, since no agent's build
  deserves priority over another's, but worth stating plainly so nobody later
  assumes ordering that was never promised.
- **Re-entrancy is load-bearing, not an edge case handled defensively.**
  Without the `CLUTCH_TEST_LOCK_HELD` marker, any future wiring of a queued
  script into a `build` step self-deadlocks the first time it runs nested.
  Nothing currently wires one in, but the guard has to exist before that
  happens, not after.
- **Linux-only, and that is stated rather than silently assumed.** `flock` is
  util-linux; it ships on the dev machine and on `ubuntu-latest`, not on
  macOS by default. If `flock` is missing, the script fails loudly rather
  than falling back to running unlocked — a silent fallback would reintroduce
  precisely the thrashing this ADR exists to prevent, so "fail closed" is the
  one behavior that is not up for revision without first solving the
  underlying portability problem.
- **The lock is per-repo, not per-machine.** `git rev-parse --git-common-dir`
  scopes it to one checkout's worktrees. A second, independent clone of this
  repo on the same machine would not serialize against the first. Correct for
  what this ADR set out to fix (agents sharing one checkout via worktrees),
  but it is not a general memory governor for the machine.
- **CI and local runs are not byte-identical in behavior**, even though they
  run the same command. `scripts/test-runner.sh` no-ops entirely when `CI` is
  set, because a fresh `ubuntu-latest` runner already has the machine to
  itself and a lock there adds overhead for no protection it needs. This is a
  deliberate asymmetry, not an oversight.
- **One more env var to know about.** `CLUTCH_JEST_WORKERS` is invisible
  unless you go looking for it, which is why it is documented in CLAUDE.md and
  here rather than left to be rediscovered from the jest configs alone.

## Alternatives considered

**Shrink every run further instead.** What #50 and #52 already did, and the
obvious next move is to shrink again. Rejected: it taxes the overwhelmingly
common case (one agent, one run, no overlap) to survive a case that is itself
preventable, and the prior OOM happened *after* the first shrink — it did not
fix the actual cause, which is concurrency, not per-run size.

**A queue daemon** — a long-running process that agents submit jobs to.
Rejected as a process to supervise and a new category of stale state: what
happens to a queued or in-flight job when the daemon itself is the thing that
gets OOM-killed is a question this design does not want to have to answer.
`flock`'s lock is held by the kernel against an open file descriptor and needs
no supervisor to stay correct.

**A PID lockfile.** The naive single-file alternative to `flock`. Rejected
because it goes stale exactly when it matters — the holder dying is the
normal failure mode here, not the exception — and the fix for a stale PID file
is detection logic (is that PID still alive? still the same process? started
before or after a reboot?) that is subtle to get right and easy to get wrong.

**Rely on convention: one agent at a time.** The status quo before this ADR.
Rejected because it is exactly what failed: nothing enforced it, and the
incident that motivated this ADR happened because it wasn't being followed —
not because anyone disagreed with it.
