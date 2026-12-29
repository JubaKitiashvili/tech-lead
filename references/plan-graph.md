# Plan file

`scripts/plan-graph.mjs` keeps a `/tech-lead` plan as a JSON file and does the
bookkeeping: it validates the plan, names the tasks that can run now, records
status, and restores the run after compaction or in a new session. It runs no
agent and decides nothing.

`<T>` is the plugin root and `<P>` the project folder: the top level of a git
working tree, or a folder inside no repository. In a workspace folder that
holds several repositories, `<P>` is that folder and `files` are paths below
it (`api/src/`, `web/app.js`). A folder below a repository's top level is
refused (`not-toplevel`). Every command prints one JSON line. Exit 0 is ok, 3 is a
refusal or an invalid plan (read `problems` or `reason`), 2 is an error.

## When to write one

In a large goal, or one whose delegates the user asked for: once the plan
is settled (approved, where it needs approval) and before the first dispatch, when the plan has five or more
tasks, or when any delegated task waits for another. A smaller plan stays in the message and the task list. If `create` is refused
or fails, tell the user the reason in one line and keep the plan in the
message.

## The draft

```bash
node <T>/scripts/plan-graph.mjs create <P> --json '{
  "goal": "CSV export of the orders list",
  "session_model": "claude-opus-5-5",
  "tasks": [
    { "id": "api", "title": "GET /orders/export returns CSV", "executor": "general-purpose",
      "model": "opus", "effort": "high", "stakes": "high",
      "files": ["api/src/"], "verify": "npm test -w api" },
    { "id": "web", "title": "Export button on the orders page", "executor": "fast-worker",
      "model": "sonnet", "effort": "high",
      "files": ["web/src/orders-page.js", "web/test/"], "depends_on": ["api"],
      "verify": "npm test -w web" },
    { "id": "review", "title": "Read the diff, run both suites", "executor": "main",
      "depends_on": ["api", "web"] }
  ]
}'
```

The example is short to show the fields; for a goal of this size the lead
normally writes the code itself.

The draft goes inline in `--json`, in single quotes, so the command needs no
file and no redirection. If the draft itself contains a single quote, write it
to a file and pass `--file <path>` instead.

Per task:

| Field | Rule |
|-------|------|
| `id` | Lower-case letters, digits and `-`; unique. |
| `executor` | `main`, `fast-worker`, `deep-reasoner`, `codex`, `explore`, `general-purpose`, `panel` or `research`. |
| `model` | Left out for `main`. Required on every delegate: `opus`, `sonnet`, `haiku` or `codex`. Never `fable`. `fast-worker` is `sonnet`, `deep-reasoner` is `opus`. |
| `effort` | Optional: `low` to `max`. Not `xhigh` or `max` on `sonnet`. For `codex`: `none` or `minimal` to `xhigh`, not `max`. |
| `stakes` | `normal` (default) or `high`. A `high` task cannot go to `fast-worker`, and on `general-purpose` it needs `opus`. |
| `files` | Repo-relative paths the task may change; a path ending in `/` is a directory. Required for `fast-worker`. Two tasks whose files overlap never run together. |
| `depends_on` | Ids that must be `done` first. No cycles. |
| `verify` | The command or check that proves the task. Required for `fast-worker`. |
| `needs_decision` | An open judgment call. The task cannot start until you settle it. |

`create` answers with the `run_id`, the file path, and `waves`: the schedule if
every task succeeds. An invalid draft lists every problem at once; fix them
all and run `create` again. `validate --json '…'` checks a draft without
writing anything.

## Running the plan

```bash
node <T>/scripts/plan-graph.mjs next <P>
node <T>/scripts/plan-graph.mjs mark <P> --task api --status running
node <T>/scripts/plan-graph.mjs mark <P> --task api --status done --result "endpoint added, 14 tests pass"
```

1. `next` prints `wave`: the tasks that can start now. Dispatch them together,
   each with the `model` and `effort` the plan gives it. `held` tasks wait for
   a task that owns the same files; `blocked` tasks wait for a dependency, for
   a failed dependency, or for your decision.
2. Mark a task `running` when you dispatch it.
3. When a task comes back, verify it (Process step 4), then mark it `done` or
   `failed` with a one-line `--result`. A report alone is not `done`.
4. Run `next` again. Repeat until the last `mark` prints `"finished": true`.

Other moves:

- **A decision:** `mark <P> --task <id> --decided --result "<what you decided>"`
  clears `needs_decision`. The answer stays with the task as `decision`, and
  `next` and `status` print it. A task that is done or skipped takes none.
- **A retry:** `mark … --status pending` on a `failed` task, then start it
  again. `attempts` counts the starts.
- **A task you drop:** `mark … --status skipped`. Tasks that depend on it stay
  blocked: skip each of them too, and `add` a replacement for what is still
  wanted.
- **A new task:** `add <P> --json '{…}'` with one task object.
- `done` is final. A refused `mark` names the reason; `--force` starts a task
  the script holds back, and is for the rare case where you know better.

## Resuming

After compaction, or in a new session on the same project:

```bash
node <T>/scripts/plan-graph.mjs status <P>
```

Once `/tech-lead` has run in a session, a hook prints a notice with this
command after a compaction and when that session is resumed, if the project
has an unfinished plan of that session (not one from before 1.1.0, which names
no session). Follow it, and pass the `--run <id>` it gives to every later
command of the run. In a new session nothing reminds you: run `status`
yourself.

It prints the goal, every task with its status and result, and the file path.
Continue from `next`. `list <P>` shows every run, finished ones included.
Without `--run <id>` the commands use this session's own unfinished plan, else
the newest one. When this session's newest plan is finished and an older one or
another session's is not, `next`, `mark` and `add` refuse and name it, so pass
`--run <id>` also for a retry or a replacement in a finished plan; `status`
still shows an older open plan of this session. When a plan file in the old
folder (`~/.cache`) cannot be read, `next`, `mark` and `add` need `--run <id>`. `mark` and `add` make the plan this session's, so before the
first `mark` or `add` on a plan you did not start, check that its session is
over, and pass the run id that `status` printed. Pass `--run <id>` when `other_open_runs` is printed.

## Limits

- One session owns a run. Two sessions writing the same plan at the same
  moment can lose an update.
- The file lives outside the project folder, under
  `~/.local/state/tech-lead/<project>/plans/` (`TECH_LEAD_STATE` moves it; without it, `TECH_LEAD_CACHE` does). A
  plan from before 1.1.0 is still read from `~/.cache/tech-lead`. It is on this
  machine only. `<P>` must be a repository's top level or a folder in no
  repository; a repository's subfolder is `not-toplevel`.
