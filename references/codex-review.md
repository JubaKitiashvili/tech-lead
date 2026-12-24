# Codex as the second reviewer

Codex is another model family, so it finds other defects than a Claude
reviewer; the README has the comparison. It reads beside the first reviewer
and never replaces it. In `/tech-lead:quick` the first review is your own
reading of the diff: start no other reviewer there.

## When

- The diff of every `high` task.
- The final diff before a PR opens, in `/tech-lead:quick` too. When that diff
  is one Codex has already read, once is enough.
- Not in `/tech-lead:loop`, which is frozen.
- Not when `command -v codex` finds nothing: go on without it and leave it out
  of the report.
- Not when the user, `CLAUDE.md` or a repository rule says that the code may
  not go to another provider. Codex sends the diff and the files it reads to
  the provider it is configured for, OpenAI by default.

## The call

Commit first. Start it from the main session as a background Bash command, at
the same moment as the first reviewer; in quick, at its own step.

```sh
node "<plugin>/scripts/codex-review.mjs" --cwd "<checkout>" \
  --brief "<brief file>" --out "<new report file>"
```

- `<checkout>` is the checkout or worktree that has the head commit checked
  out, not another copy of the repository: Codex opens files there. While
  other work goes on in it, review from a temporary one instead:
  `git worktree add --detach "<temp dir>" <head sha>`, removed afterwards.
- `<plugin>` is the folder that holds the `references/` folder of this file.
- It runs `codex exec` in a read-only sandbox and prints the report. A review
  takes 1 to 6 minutes; the script ends one that hangs after 15.
- The brief and the report file live outside the repository. Every call takes a
  report path that does not exist yet, so not one from `mktemp`. Put no
  `--wait` in the brief: that is for `codex:codex-rescue` only.
- Model and effort come from the user's Codex configuration.

The brief file:

```
You are the code reviewer for <from sha>..<head sha> of this repository
(git diff <from sha>..<head sha>). This is read-only work: change no file.
Done when: <the plan's line; in quick, the acceptance check>.
Report every defect that this diff adds, most serious first. For each one
give file:line, what is wrong, a concrete input or sequence that shows it, and
one mark: Important, Nit or Pre-existing. Report only defects you are
confident are real, and say at the end what you could not check.
```

- For a task, `<from sha>` is the commit the task started from.
- For the final diff, fetch the branch the PR goes to, from the remote it goes
  to (`origin`, or `upstream` from a fork). `<from sha>` is the
  `git merge-base` of its tip and HEAD, not the tip itself, which brings in
  changes that are not yours.
- Before the first review of a run, note `<rules sha>`: the tip of the branch
  the PR goes to, or the commit the run started from when no PR is planned. If
  `git show <rules sha>:REVIEW.md` finds a file, add: "Follow the review rules
  in `git show <rules sha>:REVIEW.md`." Keep that SHA in every review of the
  run: a change must not be judged by rules it edited itself.
- Do not tell it what the first reviewer found, or which verdict you expect.

## The report

- Check each finding against the code before you act on it. Codex reports many
  small ones; list those for the user, and do not fix them in the same run
  unasked.
- Merge the two reports. A defect both name is one finding.
- Only an Important finding earns another round. Codex remembers nothing: a
  second round is a new call with the diff since the reviewed commit and its
  own earlier findings in the brief. One pass by both reviewers is one round
  of the three. Quick allows two rounds.
- Exit 2 is a wrong call or path: correct it and run it once more. If it comes
  again, or after any other non-zero exit, the review has failed, and the script has printed why: say so in the
  final report, and go on without it. `model_not_found` often means that the CLI is
  too old for the configured model; it can also be a wrong model name or an
  account without access to it.
