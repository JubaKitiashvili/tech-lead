# Changelog

One entry per released version, newest first. A change merged without a
version bump is listed under the next version that followed it. Numbers such
as #39 are pull requests in this repository.

## What counts as a breaking change

Before 1.0.0 anything could change in any release. From 1.0.0 on, a release
that breaks one of these raises the major version:

- the command and skill names: `/tech-lead`, `/tech-lead:quick`,
  `/tech-lead:panel`, `/tech-lead:research`, `/tech-lead:media`,
  `/tech-lead:loop`, `/tech-lead:doctor`;
- the agent names (`tech-lead:fast-worker`, `tech-lead:deep-reasoner`,
  `tech-lead:triage`) and the registered workflow names with their
  documented `args`;
- the files a project keeps in `.tech-lead/`: the keys of `LOOP.md`, the
  item format of `STATE.md`, and the fields of `LEDGER.jsonl`. A new
  optional key or field is not a break. A removed or renamed one, or one
  whose meaning changes, is. A release that needs a one-time migration of
  these files is a break even when it ships the migration;
- the commands the README tells you to run yourself, such as
  `loop-lock.mjs status` and `loop-lock.mjs release --owner`.

Not part of that promise: the wording of the skill files, the other helper
scripts and their output (`doctor.mjs` included), the loop's work area under
`~/.cache/tech-lead/`, the files of the doctor under
`~/.local/state/tech-lead/doctor/`, the checks, the tests and the evals. A
higher minimum Claude Code version is a minor release, named in its entry.

## 1.2.0 — 2026-12-27

- **New: `/tech-lead:doctor`, a health check of the project you are in.** It
  reads the project without changing it and prints one short list, worst first,
  with the next step for each item: secrets saved in Claude settings, env
  files, code and old versions; files the repository can start by itself; risky
  GitHub Actions workflows; Supabase tables without row-level security;
  vulnerable packages; open GitHub alerts; and work that exists only on this
  computer. A key is one item wherever it stands, and so are all vulnerable
  packages that others bring in, for each lockfile and workspace project. Then it
  stops, and the item you pick goes to the skill that fits. It starts no agent by
  itself, never prints a secret, and says what it could not check.
- The doctor needs git 2.40 or later, 2.45 for a partial clone. It is tested on
  macOS and Ubuntu.
- `gitleaks` 8.30.1 or later is a new optional tool, and `gh` is used where it is
  logged in. Names and versions of packages are sent to npm and OSV; names whose
  origin the lockfile does not state only after your yes.
- The routing rule has a row for the health check. Copy it again if you
  installed it.
- The checks fail when a skill is missing from CI, the README, the list above or
  a routing eval.
- Evals: two routing cases added, `route-doctor` and `skip-security-review`.
  All 12 routing cases passed, one run each on Opus 5.6.

## 1.1.1 — 2026-12-24

- **Codex is the main reviewer where its CLI is installed.** It reads the diff
  of every `high` task, the final diff of a run whether or not a PR follows,
  the commit of `/tech-lead:quick`, and a diff you ask about. In 1.1.0 it was
  the second reviewer, and an ordinary diff without a PR went to
  `/code-review` alone, which found fewer defects in our comparison on three
  commits.
- **Without Codex, `/code-review` is the reviewer:** when the CLI is not
  installed, when its run fails, or when a project's code may not go to
  another provider. `/tech-lead:quick` then gets a reviewer too; before, it had
  only the lead's own reading.
- On a `high` task `/code-review` also reads the diff once, beside Codex. It
  replaces the plugin's own Claude reviewer, which found the least of the
  three. That reviewer remains for a Fable session, and for one where
  `/code-review` is not available.

## 1.1.0 — 2026-12-24

Needs Claude Code 2.1.354 or later. `plugin.json` now declares it, and Claude
Code from 2.1.323 on refuses a plugin that asks for a newer version.

- Text and facts brought up to Opus 5.6 and Sonnet 5.6: model names, default
  effort, aliases off the Anthropic API, which model reads whose thinking,
  the four safety-fallback categories, 30-day recurring jobs, and the
  coding figures behind a Fable lead. The fact table was re-read on
  2026-12-24 and has four new rows. Effort pins are unchanged and marked as
  not re-measured on 5.6. The Advisor advice is gone: Claude Code turns the
  feature off in January 2027.
- `tech-lead:panel-seats`: a seat that fails with an error now goes on to the
  Sonnet fallback, or becomes an empty seat with its reason; before, the
  other seat could be left without its error. A failure of the last helper
  step no longer loses both finished answers: seat B is then marked
  `unmapped` and the lead reads its raw text. Results carry `error` for
  seat A. A Codex answer that only quotes `SEAT-EMPTY:` is no longer thrown
  away.
- `tech-lead:triage`: an agent that cannot run is `no-verdict` with its
  `error`, not a failed run.
- **Sonnet above `high` is now refused** in `tech-lead:panel-seats` and
  `tech-lead:research-lanes` too, as it already was in the plan file. A call
  that passed `seatEffort` or `effort` as `xhigh` or `max` together with
  Sonnet has to drop it. The names and all other values work as before.
- The model-switch notice says on every switch that earlier thinking may not
  be readable, and after an automatic switch to an Opus that `opus` delegates
  run on that version too. A switch from Fable to Sonnet now also says that
  the lead is below its tier.
- An unpinned general-purpose Agent call passes when
  `CLAUDE_CODE_SUBAGENT_MODEL` names a model other than Fable; Explore and
  Plan are still refused. With `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` on, every
  call passes, with a note to the lead when the forced model can be Fable.
- The report-check hook is removed. It only recorded, and nothing was
  recorded since 2026-11-18. `report-checks.jsonl` files are left in place.
- **How the lead works.** A delegate's warning or objection is checked like its
  "done" before any work is dropped. A caveat in a report is an open finding.
  A check that passed runs again only when its code changed. A review ends when
  no Important finding is open, or after three rounds. Small edits stay with
  the lead. On an open problem you are offered one try at `/effort max` before
  `/model fable`.
- **Work handed to Claude Code's own skills:** `/code-review`,
  `/security-review`, `/verify`, `/run`, `/batch`, `/goal`, `/steward`,
  `/deep-research`, `/claude-api build-eval` and `/eval-builder`, each at a
  named moment. `build-eval` is for an app that calls Claude: a change to its
  prompt, model or tools is measured with the app's own eval, and one is
  offered when it has none. `/eval-builder` measures `/code-review` on the
  repository's past pull requests; it is offered after a missed bug, or when
  `REVIEW.md` is being written.
- Codex is the standing second reviewer where its CLI is installed: it reads the
  diff of every `high` task and the final diff before a PR opens,
  `/tech-lead:quick` included. Before, it was an option on `high` tasks. A
  review takes 1 to 6 minutes and sends the code it reads to the configured
  provider, OpenAI by default; a line in the project's `CLAUDE.md` turns it
  off. The loop does not use it. In the benchmark it about doubled the time of
  a large task (`evals/README.md`).
- The recommended Codex model is `gpt-6.3-astra` (was `gpt-6.2-sol`), after a
  comparison on three commits; README has the numbers. Codex takes its model
  from your own `~/.codex/config.toml`, so nothing changes by itself.
- CI checks the skills with SkillEvaluator 1.5.0 (was 1.0.1).
- A follow-up goes to the agent id the `Agent` call returned. The `name` the
  skill asked for before works only with agent teams on.
- `fast-worker` changes nothing on a verification run, may use a script for one
  pattern over many files, and reports what it assumed or did not check. The
  fan-out report has the same optional field, `assumed_unchecked`.
- `deep-reasoner` gets goals instead of a scripted order of steps.
- `SKILL.md` is a quarter shorter, and its size ceiling is lowered to match.
  What to do with fan-out results moved to `references/fanout.md`.
- `/tech-lead:loop` is frozen: it keeps working and gets fixes, but no new
  features.
- Plan files are written to `~/.local/state/tech-lead` (`TECH_LEAD_STATE` moves
  them), because cache cleaners empty `~/.cache`. Old plans are still found.
- Plan file: an answer recorded with `--decided` was erased when the task
  started; it now stays with the task as `decision`, and `next` and `status`
  print it. `--decided` no longer changes a done or skipped task. A session whose
  newest plan is finished is no longer moved on to an older or another
  session's plan without `--run`. Codex tasks
  take Codex's own effort levels, so `max` is refused.
- The model-switch and unfinished-plan notices are plugin hooks now and keep
  working after you resume a session; hooks in a skill do not. They speak only
  where `/tech-lead` was started. The plan notice also comes on a resume.
- The routing rule says that brainstorming comes before the skill where both
  apply. Copy it again if you installed it.
- Evals: two cases corrected, three added.
- README: a `high` task raises the reviewer only; the routing rule is
  installed where `CLAUDE_CONFIG_DIR` points.
- New skill `/tech-lead:media`: Gemini, through the Antigravity CLI (`agy`),
  watches a YouTube video or a local recording, listens to audio, compares
  screenshots or reads a PDF, and returns a typed report that Claude checks.
  Local files are uploaded to Google: the skill says so when you type the
  command and asks first otherwise. `agy` gets copies in the run's own folder;
  the README says what its settings do and do not guarantee. It needs `agy`,
  signed in, plus `yt-dlp` for YouTube and `ffmpeg` with `ffprobe` for YouTube
  and for larger or clipped recordings.

## 1.0.1 — 2026-11-24

- The loop skill loads less on every firing. `skills/loop/SKILL.md` went
  from 59,205 to 41,671 bytes: the recovery actions, the picking rules, the
  level 3 branches, the high-stakes panel steps and the failure path moved
  word for word into `skills/loop/references/`, and the skill reads each
  file only when a firing reaches that branch. No behaviour changed.
- A new check keeps every reference file named in the skill, and every
  named reference present.
- A new live scenario, `failing-l2`, runs a firing whose verification can
  never pass and checks the retry, the saved bundle, the reset and the
  Blocked item. All six live scenarios pass on Opus with the split skill.

## 1.0.0 — 2026-11-24

The first stable release. Nothing in the protected surface changed since
0.9.6; from this version on, the rule above holds.

- `/tech-lead:quick` ends its report with a pointer to `/steward`, for Claude
  Code v2.1.330 or later (#43).
- README: where the model-pin hook does not run (#43).

## 0.9.6 — 2026-11-24

- macOS: a process group whose last member was just reaped no longer reads as
  alive while another process's `ps` or `lsof` listing holds the kernel's
  record of it. An `exec` run could report `lingering: true` for a command
  that left nothing behind (#42).

## 0.9.5 — 2026-11-23

- A hook refuses an `Agent` call from the lead that has no `model` and would
  inherit the session model (#39).
- Live loop evals: one real firing in a scratch repository, graded from disk
  (#38).
- README: the firing lock's known limits (#40).

## 0.9.4 — 2026-11-23

- Linux: a process that exits while the lock probes it reads as gone, not
  unknown (#37).

## 0.9.3 — 2026-11-21

- README recommends `gpt-6.2-sol` for the Codex seat and ships a config
  template (#36).
- `check.mjs` fails on a tag in a skill description and on a `SKILL.md` past
  its ceiling (#34).
- README covers the skill grade step, the skill-file checks, CI and evals
  (#35).

## 0.9.2 — 2026-11-20

- Every skill reaches grade A on SkillEvaluator's quality check, gated in CI
  (#33).

## 0.9.1 — 2026-11-18

- Evals for the review and delegate rules; every `Agent` call carries a model
  (#32).

## 0.9.0 — 2026-11-18

- A hook checks delegate reports against the report contract, in observe
  mode (#31).

## 0.8.9 — 2026-11-18

- Prompt audit of the skill files for Fable 5.2 (#30).

## 0.8.8 — 2026-11-17

- The reviewer is started with `Agent` and a `name` (#29).

## 0.8.7 — 2026-11-17

- Verification and review rules (#28).

## 0.8.6 — 2026-11-14

- A finite wait ceiling for scheduled headless runs (#27).

## 0.8.5 — 2026-11-12

- Headless runs keep the background wait ceiling off (#26).

## 0.8.4 — 2026-11-12

- A model facts table and a facts check (#25).
- The test suite passes on Linux; CI requires both systems (#23).

## 0.8.3 — 2026-11-11

- The plan ends with a `Done when:` line; the loop cannot open a question
  dialog (#24).

## 0.8.2 — 2026-11-11

- The skill is written for a Fable 5.2 lead; `xhigh` only for the reviewer
  (#22).

## 0.8.1 — 2026-11-11

- A resume notice after compaction; plan files in multi-repo folders (#21).
- Models reference: the Fable 5.2 announcement and the model-choice playbook
  (#20).

## 0.8.0 — 2026-11-11

- `/tech-lead` records a larger plan in a plan file, with validation, waves
  and status (#18, #19).
- MIT license (#17).
- CI runs the checks and the test suite on every pull request (#15).

## 0.7.4 — 2026-11-11

- The lead is told when the session model changes (#16).
- The eval suite gains loop and guard cases (#14).

## 0.7.3 — 2026-11-11

- A behaviour eval suite; the lead stops after the plan (#13).

## 0.7.2 — 2026-11-11

- `SKILL.md` keeps the rules; sources and history move to a reference (#12).

## 0.7.1 — 2026-11-10

- Stakes per task, an effort recommendation, fewer lead turns (#11).

## 0.7.0 — 2026-11-10

- Fable 5.2 may lead a session; it is never a delegate (#10).

## 0.6.2 — 2026-11-10

- `fast-worker` and triage run at `high`; model facts for Claude Code 2.1.321
  (#9).

## 0.6.1 — 2026-11-10

- Sub-skill effort in frontmatter; research fact-checkers pinned to `opus`
  (#7, #8).

## 0.6.0 — 2026-10-07

- Loop: stable item ids, origins, unique open titles (#6).

## 0.5.0 — 2026-10-03

- Loop: an isolated clone, a patch helper, recovery (#5). See "Upgrading to
  0.5.0" in the README.

## 0.4.1 — 2026-10-02

- The fanout and research workflows keep every task and lane (#4).

## 0.4.0 — 2026-10-02

- Loop: the firing lock (#3) and safety fixes (#2).

## 0.3.4 — 2026-10-02

- The check harness (#1).
