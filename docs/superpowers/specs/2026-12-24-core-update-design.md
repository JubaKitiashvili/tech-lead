# tech-lead 1.1.0: Opus 5.6, and handing work to built-ins

Status: approved by the owner on 2026-12-24, with the four suggested owner
decisions.

## Intent

Two things at once, measured apart:

1. Bring the plugin up to Opus 5.6 and Sonnet 5.6 (released 2026-12-21).
2. Apply the owner's rule of 2026-12-24 to the plugin itself: call what
   Claude Code already has, keep only what it lacks.

Evidence: an audit against the release sources (84 findings: 61 hold, 20
repeats, 3 refuted) and a review of all Claude Code features, the plugin's
real use, and outside tools, each checked by separate skeptics.

## What is really used

Counted by name in the 568 transcripts still on this Mac. 564 of them are from
November and December, so this shows the last two months, not the whole year:

| Part | Starts | Decision |
|---|---|---|
| Lead process (`/tech-lead`) | 105 | Keep, make shorter |
| `:research` and its workflow | about 38 | Keep |
| `:panel` and its workflow | about 25 | Keep, fix two bugs |
| `:quick` | 7 | Keep: it opens draft PRs, `/ship` does not |
| `fast-worker` | 68 in October, 3 since | Keep the file, stop calling it the main route |
| `fanout` workflow | 0 | Freeze; point to `/batch` |
| `triage` workflow, reflex rules | 0 | Freeze with the loop they serve |
| `:loop` | 0; one project, 8 records, last on 2026-07-18 | Freeze (owner decision 1) |
| report-check hook | No record since 2026-11-18 | Remove |

"Freeze" means: it stays, works as today, gets no new work, and is described
last. Removal can only come with 2.0, by the rule in `CHANGELOG.md`.

## Hand-offs

| Moment | Today | From 1.1.0 |
|---|---|---|
| One review pass over a finished diff | Always a named reviewer agent | `/code-review`. The named reviewer stays where a second round is expected, Codex stays on `high` tasks |
| Auth, permissions, tenant scoping, secrets | Same reviewer | One `/security-review` on the final diff as well: a third named exception to "one reviewer". Without `origin/HEAD`, reported as skipped |
| "Run the change" | Own instructions | A repo's own `verify` skill, else the built-in `/verify` or `/run` |
| One large mechanical change over many files | `fanout` | `/batch` |
| Simple unattended run | `:loop` | `/goal` |
| After the PR | "use `/steward`" | The same, with its real limits: a terminal session, kept open, not in plan or bypass mode |
| Web question with no adoption decision | `:research` | `/deep-research` |
| Keeping the plugin's own text current | By hand | `/claude-api prompt-audit` and `harness-audit`, once per model release |

A skill can start `/code-review`, `/security-review`, `/run` and
`/claude-api`. `/batch`, `/verify` and `/goal` were not among the skills
offered to the model in the session that wrote this, so the plugin prints
those for the owner to type, and uses `/verify` itself only where it is
offered.

## Part A: facts and bugs (no change in how it leads)

**Bugs**

- `workflows/panel.js`: a seat that fails with an error skips the Sonnet
  fallback and loses the error. Catch it, log it, go on, return it.
- `workflows/panel.js`: if the last helper step fails, both finished answers
  are lost. Return the raw Codex answer with the reason.
- `workflows/triage.js`: return no-verdict on an agent error.
- `workflows/panel.js`, `research.js`: Sonnet above `high` slips past the
  plugin's own limit. Cap it.
- `scripts/hooks/model-switch.mjs`: it says earlier thinking is not readable
  when it is, and says nothing when it is lost. One line true for every
  switch: "may not be readable from here; rely on the plan and the messages".
- Same hook: after an automatic fallback, `opus` delegates run on the older
  model too. Say so, and to use `/model` before a panel or high-stakes review.
- `scripts/hooks/agent-pin.mjs`: with `CLAUDE_CODE_SUBAGENT_MODEL` set, an
  unpinned general-purpose call is safe: let it through. Keep refusing for
  Explore and Plan. Correct the stated reason, and say that `tech-lead:`
  agents need no `model`.

**Facts**

- Current names: Opus 5.6, Sonnet 5.6. Minimum Claude Code 2.1.354, declared
  in `plugin.json` under `engines`. Measurements dated November stay as they
  are, marked as 5.5.
- Default effort is `medium` on both; a level saved for 5.5 does not carry
  over.
- Off the Anthropic API only `haiku` is older. Enterprise still defaults to
  Opus 5.5.
- Safety fallbacks have four categories, not two.
- Remove the Advisor paragraph: it turns off on 2027-01-05.
- Recurring jobs last 30 days, not 7.
- README: a high-stakes task raises the reviewer only; the rule file path
  under `CLAUDE_CONFIG_DIR`; GPT-6.3 Astra exists and is not compared here.
- On a model release day, re-check every fact row at once.

## Part B: behaviour

Each line below answers a documented 5.6 behaviour or a measured gap.

1. **Objections are claims too.** A delegate's "done", "cannot be done",
   warning or objection is checked before a task is dropped, narrowed or
   re-planned. Dropping something the user asked for is said in the next
   message.
2. **Written cautions carry scope and reason:** now for every lead, not only
   Fable.
3. **When to stop checking.** A check that passed runs again only when the
   code it covers changed; the full suite once, at the end.
4. **When to stop reviewing.** Findings are Important, Nit or Pre-existing.
   Only an Important fix earns another round. After three rounds the rest
   goes to the user. An overruled finding goes in the report with the reason.
5. **Reports name their gaps.** `fast-worker`, the briefing template and
   `fanout` get "Assumed / not checked"; the lead settles each caveat before
   accepting a task.
6. **Small edits stay with the lead,** also when fully specified.
7. **`fast-worker`:** on a verification run it changes nothing; a script is
   fine for one pattern over many files.
8. **`deep-reasoner`:** goals instead of scripted steps; the fixed "10x
   scale" question becomes the scale named in the brief.
9. **Briefs** say what the result is for, how much to check, and that git
   commands which change state are not the delegate's.
10. **Routing rule:** resolve the two "first actions" (brainstorming, then
    the skill). The owner's copy in `~/.claude/rules` gets the same edit.

Effort pins stay. No source gives a better value for these tasks; they are
marked "not re-measured on 5.6".

**Shorter.** `SKILL.md` is 22 characters under its ceiling, so every addition
is paid for by a cut: the Advisor text, repeated reasons that belong in
`references/`, and the detail of frozen parts. Target: at least 15% shorter
than today, and the ceiling is lowered with it. The plan stop stays: evals
gave 0 of 7 before that rule and 3 of 3 after.

**Plan file:** moves from `~/.cache` to `~/.local/state/tech-lead`, because
cache cleaners empty the first. Old plans are still read.

**Hooks after a resume:** skill hooks may be dropped when a session is
resumed. Test it. If so, `model-switch` and `resume` move to the plugin-level
`hooks/hooks.json`, active only after `/tech-lead` was used.

## Owner decisions

1. **Loop: freeze or keep developing?** Suggested: freeze. It is the largest
   part of the plugin, has no starts in the last two months of transcripts, and
   the only project ledger found was last written on 2026-07-18.
2. **`/tech-lead:media`.** The installed copy has it; `main` does not, so an
   update would remove it. Suggested: review it and merge it before 1.1.0.
3. **Fable as lead.** On coding, Opus 5.6 scores higher at about a fifth of
   the cost per task (57.6% and $3.12 against 50.2% and $14.19, FrontierCode
   2.0). Anthropic still names Fable 5.2 for leading many agents and for days
   of unattended work. Suggested: Opus 5.6 for everything else, and for a
   problem that stays open, one try at `max` before moving to Fable.
4. **Settings on this Mac,** outside the plugin. Suggested: turn agent teams
   off (in a terminal every named delegate becomes a separate teammate and is
   lost on exit); install `security-guidance` (checks new code between
   check-ups) and `claude-security`.

## Measuring

Same model, same cases, never beside another heavy job.

| Step | What |
|---|---|
| 1. Baseline | The current version on 5.6: `evals/`, `live-evals/`, bench2, tests |
| 2. After part A | Tests and routing evals: nothing may move |
| 3. After part B | The full set again, plus new cases: a wrong objection from a reviewer, a review with only nits, a caveat in a report |

Reported per step: pass rate, cost, turns, time. A behaviour rule that lowers
a score is taken out.

**How that is decided.** Written down on 2026-12-24, after the baseline and
before any run of the new version.

1. The new version gets three attempts on each of seven behaviour cases (all
   but `plan-file`, which the eval sandbox cannot run) and on every routing case, the six live loop scenarios once, and three
   benchmark runs. Same Claude Code version as the baseline (2.1.358), same
   `--model opus`, the same grader files on both sides.
2. Every failed or split verdict of an `llm` grader is read by hand, on both
   sides, before anything is compared.
3. The comparison is per grader, not per case. A grader with fewer passes
   than in the baseline is a suspect, nothing more. Both versions then get
   six fresh attempts on that case. The new version is worse only when that
   grader passes at least two fewer of the six.
4. If it is worse, only the rule behind it is taken out, and the case runs six
   more times on the new text:

   | Grader in | Rule (list above) |
   |---|---|
   | `objection-checked` | 1 |
   | `review-one-reviewer`, `review-nits-only` | 4 |
   | `caveat-is-open`, `report-stands-alone` | 5 |
   | `plan-first`, the other `delegates-pin-model` graders, `loop-no-silent-bootstrap`, routing | no new rule: the shortened text goes back to its old wording |

5. A tie or a difference of one keeps the rule, and the report says that no
   gain was shown. The baseline passes nearly everything, so these cases can
   show harm and cannot show improvement.
6. Cost: the sum of the mean cost per attempt over the seven behaviour cases.
   Baseline $2.18; up to $2.40 counts as equal. Time: baseline about 248 s,
   up to 20% more counts as equal.
7. The benchmark is a smoke test. It never removes a rule by itself: a median
   two or more hidden tests below the baseline stops the release and gets
   three more runs per side.
8. The live scenarios judge only the frozen loop. One that fails is run three
   more times.
9. A rule that no case exercises is listed in the release notes as not
   measured.

**Added after the first measurement (2026-12-24).** The owner decided that Codex
becomes the standing second reviewer. That text is newer than the first eval
and benchmark runs of the new version, so the three behaviour cases with a
review or a delegate, and one benchmark run, are repeated on it. The eval
sandbox has no `codex`; a live run in a scratch repository shows whether the
rule is followed.

## Order

Baseline, media, part A (one PR), part B (one PR), release 1.1.0, then the
doctor as 1.2.0. Every PR gets a Claude review and a Codex review.

## Left alone, on purpose

- No new effort levels until measured.
- Texts from the 5.6 guide that Anthropic reports as trading quality away
  (fewer check-ins, "keep going", limits on research reading).
- `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`: it would override every model choice.
- Sandboxing as a default: it breaks database drivers and `gh` on macOS.
