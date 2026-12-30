# Running a large goal

Read this before the first dispatch of a large goal (`SKILL.md` "How much
process"), or when the user asked for delegates.

## The plan file

When the plan is settled (approved, where it needs approval) and has five or
more tasks, or a delegated task waits for another, record it before the first
dispatch:
`node "<plugin>/scripts/plan-graph.mjs" create <project>`. `<plugin>` is the
folder that holds the `references/` folder of this file, and `plan-graph.md`,
next to this file, has the format. From then on the file is
the task list. `next` names the tasks that can run now, `mark` records each
start and each verified result, and `status` restores the run after compaction
or in a new session. If `create` is refused or fails, tell the user so in one
line with the reason and keep the plan in the message.

## Dispatch

- Send independent tasks in one message as multiple Agent calls, or as one
  Workflow (`SKILL.md` "Workflow mode").
- With a plan file, dispatch the `wave` that `next` prints, with each task's
  `model` and `effort` from the plan, and mark each task `running`.
- Keep working other lanes while agents run. Act at once on a result that other
  work waits on; handle results that do not depend on each other in one pass,
  not one turn per agent.
- **`fast-worker` reports a judgment call:** decide it yourself, then
  `SendMessage` the decision to that worker. Never tell a subagent to "use its
  judgment" on design.
