# Changelog

## [0.8.1] - 2026-12-18 (local build — not published to npm)

- The prompt text no longer invites polling. Models that ran a command and
  then sat on `shell_status {wait}` defeated the async design: in an
  interactive session a finished job's result is delivered into the
  conversation automatically (waking the agent if idle), so every blocking
  wait burns a turn and delays the result. The bash guideline now says
  "do not poll or block on it with shell_status — carry on with other work
  or end the turn", and scopes `shell_status` (without `wait`) to needing
  the output now. `shell_status` gains a `<rules>` bullet with the same
  instruction, its description and `wait` parameter say blocking is for a
  headless run or a genuine in-turn need. The headless guideline is
  unchanged: under `pi -p` nothing is delivered after the turn, so
  in-turn collection with `wait` remains the correct pattern there.

## [0.8.0] - 2026-12-15

- Works again on Windows with Git Bash under pi 1.8+: pi now passes the command
  in the `PI_BASH_COMMAND` environment variable (its shells cut a long quoted
  argument and split an unquoted one at newlines), so the spawn reads the
  `env` command transport and puts the command in the child's environment
  rather than argv — every bash call was failing before (#7, #8, thanks
  @chigkim). Requires pi 1.8.0 or later.
- A foreground command stays referenced while pi waits for its exit and output
  drain; the child is `unref`'d only when it moves to the background. Fixes a
  headless `pi -p` run ending after a foreground command's `tool_execution_start`
  with no result (#5, thanks @evgenyigumnov).
- New `maxWaitSec` setting (1–300, default 300) caps a single `shell_status`
  `wait` so an interactive session can let user messages interleave with a
  long-running job (#6, thanks @bozaro).

## [0.7.0] - 2026-11-03

- a job killed after /reload reads as killed on Windows, not failed
- a ✕ closes the job browser, and a kill from it asks first
- a job settles only once its log is on disk, so a result never misses its tail
- a kill is reported once, and a kill from /shell-bg never wakes the model (#3)
- README describes /shell-bg tui, the bare command, and the fixed-size job view
- /shell-bg autocompletes, and a job browser shows every job's output
- a second /reload while an adopted job runs no longer crashes pi

## [0.6.1] - 2026-10-22

- a job collected with shell_status is never delivered twice (#2)

## [0.6.0] - 2026-10-22

- deliverResults setting to opt out of auto-delivering finished background jobs

## [0.5.1] - 2026-10-14

- a distinct document is never truncated by the shrink; JSON test reports become counts + failures

