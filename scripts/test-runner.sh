#!/usr/bin/env bash
#
# scripts/test-runner.sh — run a command exclusively, so overlapping agent
# builds queue instead of competing for memory.
#
# Usage:
#   scripts/test-runner.sh <command...>
#   scripts/test-runner.sh npm test -w heartland-webhooks-core
#
# See issue #53 and the "Why the queue exists" section of CLAUDE.md for the
# full story. Short version: build *concurrency*, not build speed, is what
# repeatedly took this 12-core / 7.8 GB machine down — the kernel once found
# eight node processes holding 6.5 GB of 7.8 GB and killed a browser, because
# the OOM killer picks the most killable process, not the one responsible.
# Serializing runs through one lock turns "overlap" into "wait" instead of
# "thrash," and only because runs are now exclusive is it safe for a run to
# use more workers than the unqueued default.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $(basename "$0") <command...>" >&2
  exit 2
fi

# Re-entrancy guard. The root queued build runs `npm ci && npm run build`,
# which fans out to every workspace's own `build`, and a workspace's `build`
# may call a queued script of its own (e.g. a future
# heartland-webhooks-integration-tests queued script submitting `test:unit`).
# Without this marker, that inner call would try to take a lock its own
# parent already holds and deadlock until the wait times out. Once the
# marker is set, run directly — we're already inside the lock our caller
# acquired, which is the correct semantics for a nested call.
if [ "${CLUTCH_TEST_LOCK_HELD:-}" = "1" ]; then
  exec "$@"
fi

# CI already has the runner to itself — ubuntu-latest is not shared with any
# other agent — so a lock inside a fresh container adds overhead for no
# protection it needs. Skipping it here, rather than not calling this script
# from CI at all, is what keeps the command identical locally and in CI.
if [ -n "${CI:-}" ]; then
  exec "$@"
fi

# flock (util-linux) only — this is deliberately Linux-only, which is fine:
# the dev machine and CI are both Linux. Falling back to running unlocked
# when flock is missing is the one unacceptable behaviour, because it fails
# open into exactly the thrashing this script exists to prevent. A missing
# flock must be loud, not silent.
if ! command -v flock >/dev/null 2>&1; then
  echo "clutch-test-runner: flock not found (util-linux). This script is Linux-only." >&2
  echo "clutch-test-runner: refusing to run unlocked — that would reintroduce the OOM this exists to prevent." >&2
  exit 1
fi

# Shared across every worktree of this repo, so all agents queue on one
# lock while a separate clone gets its own. `git rev-parse --git-common-dir`
# resolves to the main checkout's .git from inside any linked worktree.
GIT_COMMON_DIR="$(git rev-parse --git-common-dir)"
LOCK_FILE="$GIT_COMMON_DIR/clutch-test-runner.lock"
INFO_FILE="$LOCK_FILE.info"

# A full CI build can take minutes; default generously so a legitimate wait
# doesn't trip the timeout, but still finite — an agent blocked forever on a
# silent lock wastes a whole session rather than failing loudly.
TIMEOUT_SECONDS="${CLUTCH_TEST_RUNNER_TIMEOUT:-900}"

# Open (never truncate — truncating here would race the current holder's
# info write) a stable fd on the lock file. The lock lives on this fd: if
# this process dies for any reason, including an OOM kill, the kernel drops
# the lock the instant the fd closes. No PID file, no staleness, no cleanup
# logic required.
exec 9>>"$LOCK_FILE"

if ! flock -n 9; then
  DEADLINE=$(( $(date +%s) + TIMEOUT_SECONDS ))
  ANNOUNCED=0

  while true; do
    if flock -n 9; then
      break
    fi

    NOW=$(date +%s)
    if [ "$NOW" -ge "$DEADLINE" ]; then
      HOLDER="$(cat "$INFO_FILE" 2>/dev/null || true)"
      echo "clutch-test-runner: timed out after ${TIMEOUT_SECONDS}s waiting for the lock (last known holder: ${HOLDER:-unknown}). Giving up — $LOCK_FILE" >&2
      exit 1
    fi

    if [ "$ANNOUNCED" -eq 0 ]; then
      HOLDER_INFO="$(cat "$INFO_FILE" 2>/dev/null || true)"
      HOLDER_PID="$(awk '{print $1}' <<<"$HOLDER_INFO")"
      HOLDER_SINCE="$(awk '{print $2}' <<<"$HOLDER_INFO")"
      if [ -n "${HOLDER_PID:-}" ] && [ -n "${HOLDER_SINCE:-}" ]; then
        HELD_FOR=$(( NOW - HOLDER_SINCE ))
        echo "clutch-test-runner: waiting for the lock, held by pid ${HOLDER_PID} for ${HELD_FOR}s so far. Will wait up to ${TIMEOUT_SECONDS}s ($LOCK_FILE)" >&2
      else
        echo "clutch-test-runner: waiting for the lock ($LOCK_FILE). Will wait up to ${TIMEOUT_SECONDS}s" >&2
      fi
      ANNOUNCED=1
    else
      echo "clutch-test-runner: still waiting... ($(( NOW - (DEADLINE - TIMEOUT_SECONDS) ))s elapsed)" >&2
    fi

    sleep 5
  done
fi

# Best-effort, informational only — purely for the "who holds it, since
# when" message above. The actual exclusion is flock's, held on fd 9, not
# this file's content.
echo "$$ $(date +%s)" > "$INFO_FILE" 2>/dev/null || true

export CLUTCH_TEST_LOCK_HELD=1
# The runner holds the lock exclusively, so a run here can afford more
# workers than the unqueued default of 2 — see CLAUDE.md and
# design/adr/0010-serialized-test-runs.md for the measurements behind 4:
# it is a modest increase for most packages but heartland-webhooks-infra-
# structure and heartland-webhooks-integration-tests cost noticeably more
# per worker (aws-cdk-lib and the AWS SDK type packages, respectively), so
# this is not a number to raise without re-measuring every package again.
export CLUTCH_JEST_WORKERS="${CLUTCH_JEST_WORKERS:-4}"

# exec, not a plain call: a plain call runs "$@" as a forked child, and a
# fork inherits fd 9 as a *second* open file description pointing at the
# same lock. Kill this script's own process at that point (an OOM kill) and
# the lock stays held by the orphaned child until it exits on its own —
# exactly the staleness flock was chosen to avoid. exec replaces this
# process's image with the command's, so there is only ever one process
# holding fd 9; killing it, by any signal, closes the fd and the kernel
# drops the lock immediately. Verified with `kill -9` against both forms.
exec "$@"
