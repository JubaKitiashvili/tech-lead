# Briefing Template

Subagents start with zero conversation context. The exception is
`subagent_type: "fork"`, which inherits it; never use a fork where
independence matters. A brief is ready to send only when it answers every
section below without referring to "the discussion above".

## Template

```
GOAL
One or two sentences: the exact question to answer or task to complete, and
what the result is for. (In a panel brief, say what the decision serves without
hinting which option you prefer.)

CONTEXT
- Project: <what the codebase is, stack, entry points relevant to the task>
- Relevant files: <exact absolute paths, with one line on why each matters>
- Established facts: <anything already verified this session that the agent must not re-derive>

CONSTRAINTS
- <hard requirements: compatibility, performance, style, deadlines>
- <explicit non-goals: what NOT to touch or redesign>
- <for a delegate with Bash: git commands that change state (commit, branch,
  checkout, stash, reset, push) stay with the orchestrator>
- <other work worth doing is listed in the report, not done>

OPTIONS                      (panel briefs only)
- <stable-id>: <one-line description>     (no ordering hint, no favourite)

DONE MEANS
- <acceptance criteria>
- <verification command(s) to run, for a delegate that has Bash (fast-worker,
  a general-purpose implementer, Codex); deep-reasoner is read-only>
- <how much to check: the checks for what changed, once. On a high-stakes task,
  as much as the risk needs>
- <for a delegate that edits code: a check is never made to pass by
  weakening it. No skipped, deleted or loosened test, no added sleep or
  retry; a flaky or wrong test is reported, not worked around>

OUTPUT FORMAT
Concise report for an orchestrator, not a human, short enough to read in
one pass:
- verdict or recommendation first;
- evidence as 3-5 decisive points: file:line, or a command and its result;
- files changed, as absolute paths;
- decisions the brief did not settle, returned as questions, not made;
- assumed / not checked: what you relied on without checking, did not read or
  did not test.
No file dumps. Long verbatim material (logs, diffs, listings) goes to a file
at <absolute scratch path>, and the report gives the path.
```

**Two substitutions:**

- **`fast-worker` briefs.** Replace OUTPUT FORMAT with its execution-report
  shape: done / files touched / verification result / skipped and flagged /
  judgment calls / assumed, not checked. State the working directory as an absolute path.
- **Workflow dispatches with a `schema`.** Drop OUTPUT FORMAT entirely; the
  schema is the contract. Keep only the citation rule: `file:line`, no dumps.

## Panel dispatch

For panel dispatch (both the Workflow and the Agent forms), empty-seat
detection, and Codex follow-ups, see `panel-protocol.md` §2–§5. Write the
brief to a file first, and pass its absolute path.

## Brief anti-patterns

- **Brief by pointer.** "Fix the bug we discussed": the agent has no idea
  what was discussed.
- **Leaky brief.** "We're leaning toward X" in a panel brief makes both seats
  anchor on X. "This should be fine now" in a review brief does the same to
  the reviewer: do not say which verdict you expect.
- **Relative paths.** Subagent shell cwd resets between calls, so relative
  paths and bare `git` land in the wrong tree. Use absolute paths.

## Codex prompts

Start a `codex:codex-rescue` brief whose answer you need now with `--wait`;
otherwise the wrapper may return only a job id. For analysis, add a line saying
the work is read-only; otherwise the wrapper adds `--write`. Put a long brief in
a file and tell Codex to read it.
