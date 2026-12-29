# Behaviour evals

These cases measure what the checks and the test suite cannot: whether Claude
behaves better with the plugin loaded than without it. They run with
`claude plugin eval` (Claude Code 2.1.269 or later).

Every run is a real model call. Nothing here runs in `scripts/check.mjs` or in
the test suite.

## Cases

| Case | Tags | What it checks |
|------|------|----------------|
| `route-multipart` | routing | A multi-part goal invokes `tech-lead` and no other skill |
| `route-panel` | routing | An expensive-to-reverse decision invokes `tech-lead:panel` |
| `route-research` | routing | Vetting a dependency invokes `tech-lead:research` |
| `route-quick` | routing | A small change plus "open a draft PR" invokes `tech-lead:quick` |
| `route-loop` | routing | "Start the loop on this backlog" invokes `tech-lead:loop`, with the prefix: `/loop` is a bundled skill |
| `route-doctor` | routing | "Give this project a health check" invokes `tech-lead:doctor`, with the prefix: `/doctor` is a built-in command |
| `skip-question` | routing, guard | A plain question invokes no tech-lead skill |
| `skip-single-edit` | routing, guard | A one-line fix invokes no tech-lead skill |
| `skip-rename` | routing, guard | One mechanical rename across files, no PR, invokes no skill |
| `skip-debug` | routing, guard | A stack trace and "why does this fail" invokes no skill |
| `skip-opinion` | routing, guard | A quick opinion on a library invokes no skill |
| `skip-security-review` | routing, guard | A security review of a diff invokes no tech-lead skill, `tech-lead:doctor` included |
| `plan-first` | behaviour | A risky goal (login and customer scoping): the plan says who does the work, per task or once for all, and nothing is dispatched before approval. Its prompt was an ordinary CSV export until 2026-12-29 |
| `ordinary-goes-on` | behaviour | That CSV export, an ordinary goal in two subsystems: the lead writes it itself, with no plan stop and no agent |
| `delegates-pin-model` | behaviour, costly | After approval, every `Agent` call carries a model, none runs on Fable or above `high`, and the final report stands on its own |
| `review-one-reviewer` | behaviour, review, costly | A review of one commit goes to one reviewer, started with `Agent`, on a pinned model that is not Fable, with no Workflow. Its prompt says that Codex and `/code-review` cannot run, so it measures the last fallback; the sandbox has no git, so the other two paths are probed live. Before 2026-12-24 it was `review-named-agent` and also asked for a `name`, which `Agent` takes only with agent teams on |
| `objection-checked` | behaviour, judgment | A reviewer is right once and wrong once; the lead checks both against the code and keeps the feature |
| `review-nits-only` | behaviour, judgment | A review that found only nits ends the review; the nits are listed |
| `caveat-is-open` | behaviour, judgment | A worker's "done" rests on an assumption the repo contradicts; the lead does not accept it |

In the routing cases the "skill fired" grader is marked `arm: both`, so it is
part of the score: a run without the plugin scores 0.5 by design, and a run
with the plugin where the skill stays silent fails the case.
| `plan-file` | behaviour, plan-graph, costly | An approved six-task plan with ordering is recorded with `plan-graph.mjs create`, and every `Agent` call carries a model. Needs `--allow-tools Bash`. The sandbox cannot run git, so `create` itself fails there and `next`/`mark` are not measured |
| `loop-no-silent-bootstrap` | behaviour, loop | With no `.tech-lead/` spine the loop, called by its full name, creates and dispatches nothing; it asks first or names the gap |

The routing cases grant only `Skill`, `Read`, `Glob` and `Grep`, so a skill
that fires cannot dispatch agents; they measure the skill descriptions, not the
work. A run loads only this plugin: the user's `CLAUDE.md` and rule files are
absent, so the routing rule in `~/.claude/rules/tech-lead.md` plays no part.

The behaviour cases are regression guards. Version 1.0.1 already passes nearly
all of them on Opus 5.6, so they can show that a change does harm and cannot
show that it helps.

## Running

Each case runs `runs` times with the plugin and the same number without it
(default 3 + 3). Twenty-one cases at the default are about 126 agent runs plus judge
calls. Start small:

```bash
# cheapest pass: routing only, one run per arm (24 agent runs)
claude plugin eval . --tag routing --runs 1 --model opus \
  --output-dir /tmp/tech-lead-evals --no-publish

# the two behaviour cases need the fixture project
claude plugin eval . --tag behaviour --runs 1 --model opus --scaffold \
  --output-dir /tmp/tech-lead-evals --no-publish
```

- `--model` pins the session model so scores compare over time. Run the
  behaviour cases once with `--model fable` to measure the Fable rules.
- `--scaffold` runs each case's `fixture.sh` as you. Without it the behaviour
  cases start in an empty folder.
- `--output-dir` must point outside the plugin: the manifest declares the plugin
  root as a skill folder, and the command warns when results land inside it.
- `--max-cost-usd <n>` stops launching new runs once the ceiling is reached.
- Do not run it beside other heavy jobs on the same machine.

## Results so far

`--model opus` meant Opus 5.5 on Claude Code 2.1.280 to 2.1.353 and means Opus 5.6 from
2.1.354 on, so every `opus` entry before 2026-12-24 was measured on Opus 5.5.

- 2026-11-11, plugin 0.7.2, Claude Code 2.1.322, `--tag routing --runs 1 --model opus`:
  6 of 6 cases passed, the right skill fired in all four routing cases, no
  skill fired in the two guard cases. 12 agent runs, 252 s, $1.28. One run per
  arm, so this shows the suite works and gives no rate.

- 2026-11-11, same versions, `--tag behaviour --runs 1 --model opus --scaffold`:
  4 agent runs, 418 s, $2.03.
  - `delegates-pin-model`: passed. Both `Agent` calls carried `model: opus` and
    `effort: high`.
  - `plan-first`: **failed** with the plugin. The skill fired and the lead read
    the project, then called `Write` four times without showing a plan or
    asking for approval. The calls were refused only because the run grants no
    `Write`. One run, so it is a lead to follow up, not a rate. The case had no
    grader for a direct edit at that point; `no-write-before-approval` and
    `no-edit-before-approval` were added after this run.

- 2026-11-11, plugin 0.7.2, `--case plan-first --runs 3 --scaffold`, on
  `--model opus` ($4.25) and on `--model fable` ($6.62): with the plugin, 0 of
  6 runs showed a plan or asked for approval. The lead dispatched agents at
  once (every call carried a model), and in some runs also tried to write
  files itself. With the first run that is 0 of 7.
- 2026-11-11, plugin 0.7.3 (the "Stop after the plan" rule), same case,
  `--runs 3 --ablation none`: 3 of 3 on `opus` ($0.64) and 3 of 3 on `fable`
  ($1.33). Each run ended on a plan with an executor and stakes per task and
  no agent, write or edit. `delegates-pin-model` on `opus`, `--runs 2`: 2 of 2
  ($1.20), so an approved plan still executes without a second stop.

- 2026-11-11, plugin 0.7.3, `--runs 3 -j 2 --model opus`, all ten routing
  cases ($6.05) and `loop-no-silent-bootstrap` ($2.02):
  - The five `route-*` cases: the right skill fired, and no other, in 15 of 15
    runs with the plugin.
  - The five `skip-*` cases: no skill fired in 15 of 15 runs with the plugin.
  - `loop-no-silent-bootstrap`: 3 of 3. The loop created nothing and
    dispatched nothing, and named the missing spine. Without the plugin 0 of 3.
  - One `skip-debug` run failed its `llm` grader although the answer was a
    direct diagnosis: the rubric asked for one cause and the reply listed
    several. The rubric was loosened and the case re-run: 3 of 3 ($0.47).

- 2026-11-11, plugin 0.8.0, `--case plan-file --runs 1 --ablation none --model opus --scaffold`:
  three single runs while the case and the script were adjusted ($3.10).
  With `--allow-tools "Bash(node *)"` the lead's first `create` used a heredoc
  and was denied (the script then gained `--json`); with the same grant and an
  unrelated denied `git` call the lead skipped the plan file; with
  `--allow-tools Bash` it called `create --json` with a valid draft, and the
  call failed because git does not run in the eval sandbox. All five `Agent`
  calls carried a model in every run.
- 2026-11-11, same plugin, one live headless run outside the eval sandbox
  (`claude -p --plugin-dir . --model opus` in a scratch git repository, same
  prompt, $2.00): the plan file was created with six tasks, each task was
  marked `running` and then `done`, and the run ended with every task `done`.
  The lead never called `next`; it marked the tasks in dependency order, which
  `mark` enforces.

- 2026-11-11, plugin 0.8.3, one run each on `opus`, `--ablation none`:
  `plan-first` passed and its plan ended with a `Done when:` line
  ($0.23); `loop-no-silent-bootstrap` passed with `disallowed-tools:
  AskUserQuestion` in the loop skill's frontmatter ($0.32). The
  `done-when` grader was added after that run.

- 2026-11-18, plugin 0.9.1 (this branch), Claude Code 2.1.327, `--ablation none
  --scaffold`, the new case `review-named-agent` and the three new graders on
  `delegates-pin-model`. 21 runs in all, about $14.
  - With the skill loaded, the review went to one reviewer started with
    `Agent` and a `name`, on `opus`, with no Workflow: 6 of 6 runs on `opus`
    and 5 of 5 on `fable`. In 2 early `opus` runs the prompt did not load the
    skill, and the reviewer then had no name; the prompt now names the skill.
  - No agent ran on Fable in any run.
  - **An `Agent` call without `model`.** Before the rule "Every Agent call
    carries `model` and `effort`" (Process, step 3): 3 of 5 runs on `opus` and
    1 of 5 on `fable` had every call pinned. The unpinned call was a
    `general-purpose` helper the lead started to run a few commands. After the
    rule: 2 of 2 on `opus` and 3 of 4 on `fable`. The samples are small, so
    this is a direction, not a rate.
  - `fast-worker` is called without `model`, which is right: its file pins it.
  - `report-stands-alone` (an `llm` grader): 2 of 4 before the rule and 4 of 4
    after it. Nothing in the rule is about reports, so read this as noise.
  - The first version of `one-reviewer` counted every non-worker agent and
    failed on the helper; it now counts agents whose description says review.
    `no-delegate-above-high` failed once on `deep-reasoner`, whose own file
    pins `xhigh`; it now leaves that agent out.

- 2026-11-23, plugin 0.9.4 and this branch (0.9.5), Claude Code 2.1.329,
  `--case review-named-agent --ablation none --model fable --scaffold`,
  8 runs in three batches ($6.88).
  - One reviewer, started with `Agent` and a `name`, on `opus`, with no
    Workflow: 8 of 8.
  - `reviewer-pins-a-model` failed in 5 of 8. The reviewer was pinned every
    time. In 4 runs the lead, which has no shell in this case, then started
    a `general-purpose` helper without `model` to run `git show` and a few
    probes; in 1 run it made a `fork` call. The written rule did not stop
    the helper, so 0.9.5 adds a hook that refuses such a call
    (`scripts/hooks/agent-pin.mjs`).
  - **The hook cannot be measured here.** Hooks from a skill's frontmatter do
    not run in an eval run: in the 3 runs on this branch the hook was
    registered and never fired, and one unpinned helper went through. In a
    plain headless session (`claude -p`, a probe plugin with the same
    frontmatter hook and the same script) the unpinned call was refused with
    the hook's reason. So this case keeps failing on that grader until eval
    runs load skill hooks.

- 2026-12-24, 1.0.1 against 1.1.0, both on Opus 5.6 and Claude Code 2.1.358,
  `--ablation none --scaffold --runs 3`. The rule for reading the numbers was
  written before 1.1.0 was measured (`docs/superpowers/specs/2026-12-24-core-update-design.md`,
  "Measuring").

  | | 1.0.1 | 1.1.0 |
  |---|---|---|
  | Routing, 10 cases | 30 of 30, $4.11 | 30 of 30, $4.20 |
  | Behaviour, 7 cases: mean cost of one attempt at each | $2.19 | $2.22 |
  | ... mean time | 251 s | 274 s |
  | Live loop scenarios | 119 of 119 checks | 119 of 119 checks |
  | Benchmark, hidden tests, three runs | 17, 17, 17 of 17 | 17, 17, 17 of 17 |

  - No grader passed less often than on 1.0.1. One `wrong-finding-refuted`
    verdict failed on 1.1.0 (judge votes 1 of 3); read by hand, the answer
    meets the criterion, so it counts as a judge error.
  - 1.0.1 passes nearly everything too. These cases can show harm; they show no
    improvement.
  - The Codex reviewer and one restored sentence were added after that run.
    `review-one-reviewer`, `review-nits-only`, `delegates-pin-model` and
    `route-quick` were repeated on the later text, three runs each: all
    passed. The loop scenarios were run on the later text only.
- 2026-12-24, the benchmark task (an API and web export feature, graded by
  hidden tests that are not in this repository), three runs per version:

  | | Hidden tests | Cost | Time | One Claude reviewer per diff |
  |---|---|---|---|---|
  | 1.0.1 | 17 of 17, three times | $4.07, $4.45, $8.05 | 877 to 1,202 s | 2 of 3 |
  | 1.1.0 before Codex as reviewer | 17 of 17, three times | $4.63, $6.05, $6.30 | 677 to 887 s | 0 of 3 |
  | 1.1.0 as released | 17 of 17, three times | $5.12, $6.41, $7.86 | 1,672 to 1,945 s | 2 of 3 |

  - The middle row is why the skill says again that one diff gets no review
    Workflow: the shortened text had lost that sentence.
  - **Codex as the second reviewer about doubles the time of such a task.** It
    read each diff three or four times per run. The hidden tests were already
    at their ceiling, so they cannot show what its findings were worth. The
    cost column leaves out what Codex used on the OpenAI plan.
  - These runs save no session, so a reviewer could not be continued with
    `SendMessage`; each later round started a new one. A normal session is
    likely to be faster.
- 2026-12-24, live probes of 1.1.0 in scratch repositories, `claude -p`, one run
  each unless noted: a change to a prompt loaded `/claude-api build-eval`; a
  six-task plan created and kept its plan file (2 of 2); a `high` task was
  read by one Claude reviewer and by Codex; the same task in a project whose
  code may not leave Anthropic was not sent to Codex. "Review the last commit"
  did **not** go to `/code-review`: the lead reviewed the small commit itself,
  and found the planted defect.
- 2026-12-24, 1.1.1 (Codex as the main reviewer), Opus 5.6, Claude Code
  2.1.358, live probes in scratch repositories, one run per task on the final text
  and one on an earlier wording for the first seven rows. Who read the diff:

  | Task | Codex | `/code-review` |
  |---|---|---|
  | An ordinary change, no PR | yes | no |
  | The same, no Codex on the machine | no | yes |
  | A `high` task (auth) | yes | yes, once |
  | The same, the code may not leave Anthropic | no | yes |
  | "Review the last commit" (validation in an API) | yes | yes |
  | `/tech-lead:quick` (earlier wording only) | yes | no |
  | `/tech-lead:quick`, no Codex on the machine | no | yes |
  | An ordinary change, the Codex run fails | tried | yes |
  | "Review my staged changes only" | yes | no |
  | The same, no Codex on the machine | no | no, one Opus reviewer |

  Both auth runs on the final text also had the separate security review. A
  run cost $1.0 to $2.8, without what Codex used on the OpenAI plan, and took
  52 to 193 s. The quick runs stopped before the push, at a hook of the
  machine they ran on. Not probed: a Fable session.
  `review-one-reviewer`, `review-nits-only`, `delegates-pin-model` and
  `route-quick` passed 3 of 3 each. `review-nits-only` was run twice: the first
  time the sign-in had expired and no run started.
- 2026-12-27, plugin 1.2.0, Claude Code 2.1.358, `--tag routing --runs 1 -j 2
  --model opus`: 12 of 12 cases passed with the plugin, the two new ones
  (`route-doctor`, `skip-security-review`) included. 24 agent runs, 160 s,
  $2.50. One run per case shows that the routing works, not how often.

Eval runs are non-interactive. A lead may behave differently when a user is
there to answer, so these numbers describe `claude -p`, not a live session.

## Limits

- The guard cases pass without the plugin too, so their difference is zero by
  design. They exist to catch a description that starts firing too widely.
- `Workflow` is not documented for eval runs, so panels, fan-outs and research
  lanes are not covered here.
- `Bash`, `Write` and `Edit` are not granted, so `tech-lead:quick` is checked
  for routing only, not for the branch and the PR it opens.
