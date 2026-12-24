# Codex as the second reviewer

Codex is another model family, so it finds other defects than a Claude
reviewer; the README has the comparison. It reads beside the first reviewer
and never replaces it.

## When

- The diff of every `high` task.
- The final diff before a PR opens, in `/tech-lead:quick` too. When that diff
  is one Codex has already read, once is enough.
- Not in `/tech-lead:loop`, which is frozen.
- Not when `command -v codex` finds nothing: go on without it and leave it out
  of the report.
- Not when the user, `CLAUDE.md` or a repository rule says that the code may
  not go to another provider. Codex sends OpenAI the diff and the files it
  reads.

## The call

Commit first. Start it at the same moment as the first reviewer, as a
background Bash command, from the main session:

```sh
codex exec -s read-only -C <repo> -o <report file outside the repo> \
  "$(cat <brief file>)" < /dev/null
```

- `-s read-only` keeps it from changing files. Never raise it for a review.
- `< /dev/null` matters: without it Codex can wait for input for ever.
- Pass no model. Model and effort come from `~/.codex/config.toml`.
- A review takes 1 to 6 minutes. Stop one that runs for 15 and count it as
  failed.

The brief file:

```
You are the code reviewer for <base sha>..<head sha> of this repository
(git diff <base sha>..<head sha>). This is read-only work: change no file.
Done when: <the plan's line>.
Report every defect that this diff adds, most serious first. For each one
give file:line, what is wrong, a concrete input or sequence that shows it, and
one mark: Important, Nit or Pre-existing. Report only defects you are
confident are real, and say at the end what you could not check.
```

If the repository has a `REVIEW.md`, add: "Follow the review rules in
`git show <base sha>:REVIEW.md`." Do not tell it what the first reviewer
found, or which verdict you expect.

## The report

- Check each finding against the code before you act on it. Codex reports many
  small ones; list those, and do not fix them in the same run unasked.
- Merge the two reports. A defect both name is one finding.
- Only an Important finding earns another round. Codex remembers nothing: a
  second round is a new call with the diff since the reviewed commit and its
  own earlier findings in the brief. The limit of three rounds counts both
  reviewers together.
- The review has failed when the command exits non-zero, the report file is
  missing or empty, or the time is up. Say so in the final report with the
  reason, and go on with the first reviewer alone. `model_not_found` means the
  CLI is too old for the configured model.
