---
name: quick
description: This skill should be used when the user invokes "/tech-lead:quick", or wants a small, bounded, low-risk change made and shipped as a pull request in a git repository, such as a rename, a fix whose cause is already known, or a config or copy change followed by "open a PR", "open a draft PR", "ship it as a PR", "implement it and open a PR", "fast lane this into a PR", or "make this small change and open a draft PR". Applies even when the change touches a single file. Not for shipping changes that already exist in the working tree, multi-part goals, high-stakes decisions, or open-ended debugging.
argument-hint: [task to implement]
effort: high
metadata:
  author: Juba Kitiashvili
  tags: [pull-request, small-change, git, verification]
---

# tech-lead Quick — the Direct lane

## Purpose

You implement a small task yourself, verify it, and ship it as a draft PR.
The speed comes from skipping delegation and the plan-approval round trip. It
never comes from skipping verification.

**Authorization.** Publishing is authorized only in two cases:

- the user typed `/tech-lead:quick`;
- the user explicitly asked for a PR in this request.

In either case, this run may create a feature branch, make one commit, push
that branch, and open a draft PR. It must never force-push, push to the base
branch, or merge.

If this skill was picked any other way, do everything up to the local commit.
Then stop and ask before pushing.

## 0 · Preflight

- **Repo check.** The repo must have a GitHub remote, so that `gh repo view`
  succeeds. If it does not, stop and say so.
- **Clean tree.** Run
  `git status --porcelain -- . ':(exclude).tech-lead'`. The live tech-lead
  loop spine does not count.
  - If the output is non-empty, stop and ask the user how to handle their
    uncommitted changes.
  - Never mix their work into this PR. Never stash or commit it yourself.
- **Starting branch.** Record which branch the user is on.
- **Loop spine present.** Check whether `.tech-lead/` is tracked:
  `git -C <repo> ls-files --error-unmatch .tech-lead/LOOP.md`. If it is, do
  not switch branches in the user's checkout. Switching would abort on the
  modified spine, or delete it from disk. Instead, work in a separate
  worktree:
  - Create it with
    `git -C <repo> worktree add -b feature/<slug> <tmpdir>/quick-<slug> origin/<base>`,
    in step 2.
  - Install dependencies there if the checks need them.
  - Run every later command inside that worktree.
  - After the PR is open, run `git -C <repo> worktree remove <path>`.

## 1 · Restate and escalation check (before any branch or edit)

Restate the task in one line, followed by its acceptance check.

**Stop and propose the full `/tech-lead` instead** (or `/tech-lead:panel`
for the decision) if any of these hold:

- The change touches a public API, a data model or migration, security or
  auth, or a major dependency version.
- A real design choice is unresolved.
- The change will touch more than about 5 files, or needs more than about 10
  file reads just to locate the code.

Ask as a plain question and end your turn. Continue only on an explicit
"proceed anyway", and record the escalation reason in the PR body.

## 2 · Branch

1. Pick the base. The user may name one. Otherwise, use the repo's default
   branch:
   `gh repo view --json defaultBranchRef -q .defaultBranchRef.name`.
2. `git fetch origin <base>`.
3. `git switch -c feature/<slug> origin/<base>`.
   - `<slug>` is kebab-case, derived from the task, 40 characters or fewer.
   - If the name is taken, append `-2`.

**If you stop before making any edits,** switch back to the starting branch
and delete the empty feature branch. Or remove the separate worktree.

**If you stop after making edits,** stay on the feature branch. Uncommitted
edits are never carried back to the starting branch. Report both branch
names.

## 3 · Implement it yourself

- Read only what you need. If locating the code needs 10+ file reads, make
  one Explore call with `model: "sonnet"`. Dispatch no other subagents.
- Keep the diff minimal. Follow the repo's conventions. Make no drive-by
  refactors.
- **Logic change with a test harness nearby:** write or adjust a failing test
  first, then make it pass.

## 4 · Verify

- **Checks.** Find the repo's checks in package.json scripts or the Makefile.
  Run:
  - typecheck;
  - the tests covering the touched code (the whole suite if it is fast);
  - lint on the touched files.
- **UI check.** This applies only when both of the following hold:
  - the diff changes visible React Native UI (screens, components, styles,
    copy, navigation);
  - a simulator or emulator is already running (argent `list-devices`).

  Then do one on-device check, following the `argent-device-interact` skill:
  open the affected screen, take a screenshot, and confirm the change.
  - Never boot a device for this.
  - If no device is running, write "UI not checked on a device" in the PR
    body.
- **On failure.** Fix and re-run. After two failed fix attempts, stop and
  report the failing output. Leave the changes uncommitted on the feature
  branch. Commit nothing and push nothing red.

## 5 · Ship

1. Stage the intended paths explicitly with `git add <paths>`, including new
   files. Then review `git diff --cached` and `git status` yourself. This is
   ground truth: only the intended files should have changed. Read the request
   again, try to break the change on each point, and fix what you find. After a
   fix, run the checks of section 4 again, stage it, and read
   `git diff --cached` and `git status` once more before the commit. An
   ordinary change needs no other review.
2. Commit:
   - message: `feat|fix|chore|refactor(<scope>): …`, with a body saying what
     changed and why;
   - end the message with the commit attribution from the system reminder,
     if there is one.
3. **Authorization check.** If publishing is not authorized (see
   Authorization above), stop here and ask.
4. **Have the commit reviewed** when it is a `high` task or the user asked for a
   review, as `${CLAUDE_PLUGIN_ROOT}/references/codex-review.md` says: by Codex
   when `command -v codex` finds it and the code may go there, otherwise by
   `/code-review`. A commit is a `high` task when it touches auth, permissions,
   tenant scoping, secrets, billing, payments, a schema or data migration,
   possible data loss, or concurrency (locks, queues, caches, shared state),
   when it changes a public API or a contract that other code already depends
   on, when it is a second attempt, or when the user wrote `deep`. If no reviewer gives a usable report,
   stop and report that without pushing. Fix an Important finding that you
   confirm in the code, run the checks again, amend the commit, and have the
   change read once more. If one is still open after
   that, stop and report it without pushing.
5. `git push -u origin feature/<slug>`.
6. `gh pr create --draft --base <base> --title "<commit subject>" --body …`.
   The body contains:
   - a summary;
   - the changes;
   - verification: the exact commands and their results, plus the UI check
     result or "UI not checked on a device";
   - the review: who did it, what was fixed, and each finding about this diff
     left open, or "checked by its author only". A security problem that was there before goes
     only into your report to the user, not into the PR;
   - risks and notes;
   - the PR attribution line from the system reminder, if there is one.

## 6 · Report

Report the following:

- the PR URL (or "not pushed: awaiting approval");
- the feature branch, and the branch the user started on;
- a one-line summary of the change;
- the verification results;
- the review: who did it, what it found, and why Codex failed if it did, or
  that the commit was ordinary and only you checked it;
- anything that was not verified.

Then add one line: on Claude Code v2.1.330 or later, the user can run
`/steward <PR number>` with the feature branch checked out to have Claude
work on failing checks and review comments. Never run `/ship` or `/steward`
yourself, and leave the line out when the PR was not pushed.

## Common Issues

| Mistake | Fix |
|---------|-----|
| Starting on a dirty tree ("it's just one file") | Stop in preflight. The user's work in progress never rides along. |
| "It's small, so no escalation check" | Size is only one signal. An API, schema, or auth change is high-stakes at any size. |
| Branching before the escalation check | Check first. A stop must leave the user on their original branch. |
| Pushing because the skill "looked like" a PR request | Push only on `/tech-lead:quick` or an explicit request for a PR. |
| Pushing with a failing check "to show progress" | Nothing red is committed or pushed. Stop after two fix attempts. |
| Booting a simulator to verify UI | Only use a device that is already running. Otherwise, say so in the PR. |
| `git add -A` | Stage only the intended paths, then read `git diff --cached`. |
