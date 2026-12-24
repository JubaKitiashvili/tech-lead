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
perl -e 'alarm 900; exec @ARGV' codex exec -s read-only --skip-git-repo-check -C "<checkout>" \
  -o "<report file>" - < "<brief file>"
```

- `<checkout>` is the checkout or worktree that has the head commit checked
  out, not another copy of the repository: Codex opens files there. While
  other work goes on in it, review from a temporary one instead:
  `git worktree add --detach "<temp dir>" <head sha>`, removed afterwards.
- A review takes 1 to 6 minutes. `alarm 900` ends one that hangs after 15; a
  background command does not always have a time limit of its own.
- The brief goes in through `-` and `<`. Do not put `--wait` in it: that is
  for `codex:codex-rescue` only. The brief and the report file live outside
  the repository.
- `-s read-only` keeps the commands it runs from changing files. Never raise
  it for a review.
- Pass no model. Model and effort come from the user's Codex configuration.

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

- For a task, `<from sha>` is the commit the task started from. For the final
  diff, fetch the branch the PR goes to, from the remote it goes to (`origin`,
  or `upstream` from a fork), and note its tip as `<target sha>`. `<from sha>`
  is then `git merge-base <target sha> HEAD`, not the tip itself, which brings
  in changes that are not yours.
- If `git show <target sha>:REVIEW.md` finds a file, add: "Follow the review
  rules in `git show <target sha>:REVIEW.md`." Keep that SHA in every round.
  A change must not be judged by rules it edited itself.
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
- The review has failed when the command exits non-zero, the report file is
  missing or empty, or the time is up. Say so in the final report with the
  reason, and go on without it. `model_not_found` often means that the CLI is
  too old for the configured model; it can also be a wrong model name or an
  account without access to it.
