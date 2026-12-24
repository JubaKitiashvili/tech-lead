# Handling fanout.js results

Read this after a `tech-lead:fanout` run. The script checks each worker's
report in code and gives every task a `status`; what follows is the main
session's part. For one large mechanical change over many files that should end
as several pull requests, use `/batch` instead.

Act on each task by its `status`:

| `status` | What you do |
|---|---|
| `ok` | Keep the task's changes. Read its `assumed_unchecked` and look for a check it skipped; the diff waits for the final verify. |
| `incomplete` | The worker skipped part of the spec. Inspect the diff, then finish the task or re-dispatch it. |
| `needs-decision` | Decide the judgment call yourself. Decide all such calls of the run in one pass, then re-dispatch each task with an Agent call that includes your decision. |
| `out-of-scope` | Inspect the diff, then fix or re-dispatch. |
| `verify-failed` | Inspect the diff, then fix or re-dispatch. |
| `no-report` | Inspect the diff, then fix or re-dispatch. |

Every task is in `results`, also one whose worker could not run (for example,
once a `+Nk` budget is spent) or whose report could not be checked. Such a
task is `no-report`, and its `error` says why. `error` is `null` on every
other result, including a worker that returned nothing.

`assumed_unchecked` holds what a worker relied on without checking. It never
changes the status, and neither does a skipped check. Settle each one, or run
the check, before you accept the task.

Workers share one working tree, and a worker's self-reported file list is only
a claim. So, once every task is settled:

1. Run `git -C <repo> status --porcelain=v1 -uall`.
2. Flag any changed path that is not in the union of the tasks' `files`.
3. Run the final project-wide verify once, and review `git diff` yourself.
