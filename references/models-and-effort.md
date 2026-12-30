# Models and effort: sources, measurements and history

`SKILL.md` → *Models and effort* holds the rules. This file holds what is
behind them: Anthropic's wording, the measurements, and the history. Read it
when a rule needs its reason, or when a new model ships and the rules need a
re-check.

This section was checked against Anthropic's docs on 2026-12-24, for Claude
Code 2.1.358 on the Anthropic API. The dated sections further down are
records of what was read on that day; figures there for Opus 5.5 and
Sonnet 5.5 were not measured again on the 5.6 models.

**Use aliases, not model IDs.** Agent frontmatter and `agent()` calls name
`opus`, `sonnet` or `haiku`. From Claude Code v2.1.354 these resolve to Opus
5.6, Sonnet 5.6 and Haiku 5.5; earlier versions give the 5.5 models. Never
name `fable` in an agent or workflow (see "Fable leads at most" below). Avoid
`best` too: it is the same as `opus` since v2.1.321 and pointed at Fable
before that, so it has already changed meaning once. Aliases move with new
releases. A family alias on a delegate follows the lead's version when both
are the same family, so after a fallback to an older Opus the `opus`
delegates run on that older Opus too. Off the Anthropic API `haiku` is Haiku
4.5. `opus` and `sonnet` are the 5.6 models there too, except on Bedrock
Mantle, in Bedrock regions without a 5.6 profile, behind a Claude apps
gateway, or where the organization has not allowed them. Enterprise accounts
still default to Opus 5.5.

**Which tier for what:**

| Model | Fit |
|---|---|
| Opus 5.6 | Complex work that needs careful judgment, and long-horizon agentic work. The default. |
| Sonnet 5.6 | Well-scoped work with a clear spec and a way to check the result. |
| Haiku 5.5 | "High-volume, latency-sensitive tasks such as classification, extraction, and routing", and lookups. It takes all five effort levels and defaults to `medium`. |

**Fable leads at most; it is never a delegate.** Fable 5.1 was removed on
2026-09-25. Fable 5.2 (2026-11-09) was re-checked on 2026-12-24. It costs 2x
Opus 5.6 per token, and depending on the plan its use can bill to usage
credits.

On coding, Opus 5.6 is now ahead and cheaper. The system card's FrontierCode
2.0 figures at `xhigh`: Opus 5.6 57.6% for $3.12 per task, Fable 5.2 50.2%
for $14.19. The November case for a Fable lead (Fable 5.2 at `high` level
with Opus 5.5 at `max` for half the cost) compared it with Opus 5.5 and no
longer holds. What Anthropic still names Fable 5.2 for is leading many agents
and days of unattended work. No source measures a Fable lead over Opus and
Sonnet delegates against an Opus 5.6 lead, and neither does this plugin.

So the owner may run the main session on Fable 5.2, and no agent or workflow
names it; the checks enforce that. On a Fable session the plugin keeps
Fable's share of the limit for judgment. It does not lower the total cost of
a run. Re-check when the next Fable model ships.

**Who writes the code.** Anthropic's sources disagree here. The Opus 5.5
cost post (Sep 25, written before Sonnet 5.5) says to keep code edits, even
mechanical multi-file ones, on Opus 5.5 at `low`, and to move only lookups
down to Sonnet or Haiku. The Sonnet 5.5 material (Sep 28) places well-scoped
coding that has a check on Sonnet 5.5. This plugin's choice since 2026-12-29: the lead writes everything
unless the goal is large or the user asks for a delegate, because a brief and a
report cost more than the edit; there, spec-complete `normal` parts that have a
verify step go to `fast-worker` on Sonnet. On a Fable session, see `fable-lead.md`.
A `high` task does not go to Sonnet because of risk, not because of its coding
score: in 103 replays that Anthropic chose for past misbehaviour, Sonnet 5.6
took a destructive action in 32% and Opus 5.6 in 16%. These are not base rates.

**How much process.** On 2026-12-29 Opus 5.6 without this plugin did six
feature tasks on small Node codebases (650 to 814 words of requirements, 25
hidden tests each), once per task: 25 of 25 every time, for $1.66 to $2.41 and
in 6 to 11 minutes. Nothing was left there for a plan stop, a delegate or a
reviewer to improve. In three earlier runs of this plugin on another task, two
or three rounds of a Claude reviewer beside Codex took 24 to 32 minutes. So
process now starts at risk or size. This says nothing about large goals.

On 2026-12-30 the same six tasks ran once each with the old process, with this
one, and without the plugin but with one sentence that asks Claude to check its
work. All passed 150 of 150 hidden tests, for a mean of $4.59, $4.20 and $2.30
and 28, 21 and 10 minutes. New against old is not a shown difference: cheaper on
5 of 6 tasks (sign test p = 0.22), faster on 4 of 6. Both cost more and took
longer than no plugin on 6 of 6 (p = 0.03). Every run of the new process judged
its task risky and reviewed it, so the ordinary row was not measured here.
`/code-review` read the diff in all six and Codex in four. With one reviewer
(six more runs, the same day, not interleaved) all 150 passed again, for a mean
of $3.62 and 20 minutes: cheaper than the old process on 6 of 6 (p = 0.03), than
two reviewers on 4 of 6 (no shown difference), and still dearer and slower than no
plugin on 6 of 6. Codex reviewed three of them, a Claude reviewer the other three;
Codex's use is in no dollar figure here. So a `high`
task gets one reviewer, and both only when the user asks for both. That trades
a possible extra find for the cost: in the comparison of 2026-12-27 `/code-review`
caught 9 of 12 known bugs and Codex 8, none of which `/code-review` had missed.

**Effort before tier.** Anthropic: "Tuning effort is often a better lever
than switching models." Levels are calibrated per model, so do not carry a
setting over from an older one. Opus 5.6 and Sonnet 5.6 default to `medium`,
on the API and in Claude Code, and a level saved for a 5.5 model does not
carry over. Climb one step at a time:

1. `medium`: day-to-day work with a clear scope.
2. `high`: work where verification matters or edge cases are likely.
3. `xhigh`: long-running agentic work. "Reserve `xhigh` and `max` for work
   where you've measured a quality gain."
4. If Opus 5.6 at `xhigh` hits the same problem twice, change the approach
   (re-plan, split the problem, find the missing fact). Then get an
   independent look from the Codex peer or a fresh-context `deep-reasoner`.
   If the problem is still open, offer the owner one attempt at `max` for that
   problem, and only then a move to Fable 5.2 (`/model fable`). Both are the
   owner's call, because they change cost. The order was turned round for 5.6
   (owner's decision, 2026-12-24): on coding Fable 5.2 is no longer the
   stronger model, so it is offered as a different view.

On a Fable 5.2 main session `high` is the working level. If the same problem
comes back twice there, change the approach, get the independent look, and for
a coding problem offer the owner a move to Opus 5.6.

`max` lasts only for the current session in Claude Code, and the docs call it
"prone to overthinking". More effort catches missed edge cases; it does not
fix a wrong approach, so change the approach first.

**Cautions and objections.** Two rules in `SKILL.md` answer one documented
habit. The Opus 5.6 system card (6.1.2.1) says the model "delays, narrows, or
declines safe work that its user clearly wants it to do", does not always say
so, and that this comes from "rules that are out of proportion to the risks"
and grows with several agents. The 5.6 prompting guide adds that it "might
also treat another agent's warning as a rule and leave the work unfinished".
Hence: a written caution carries its scope, reason and exception, for every
lead and not only on Fable; and a delegate's objection is a claim to check.
Anthropic's own ready-made text against check-ins is not used: in its testing
it also made the model less likely to follow instructions.

**Skill effort.** The sub-skills set `effort` in their frontmatter: `high`
for `quick`, `loop` and `panel`, and `medium` for `research`, where the lead
only routes and reads verified output. The value holds for the turn that
invokes the skill, then the session level returns. It replaces the session
level in both directions, and `CLAUDE_CODE_EFFORT_LEVEL` overrides it.
`/tech-lead` itself sets none: its invoking turn is the planning turn, and
a session raised to `xhigh` for a hard goal must not plan at `high`. Run
`/tech-lead` at `high` or above.

**Pin effort on delegates.** With no `effort` in its frontmatter or its
call, a delegate takes the first of these: the level of the skill whose turn
started it; `CLAUDE_CODE_SUBAGENT_EFFORT`; the session's level, if it runs on
the session's own model; the level saved for its model, or that model's default.
`CLAUDE_CODE_EFFORT_LEVEL` overrides even a pin. `fast-worker` pins `high`
and `deep-reasoner` pins `xhigh`; the workflows pin Haiku at `high` for
triage and `low` for the seat-B mapping. A plugin cannot pin the built-in
Explore, but the Agent call can: pass `effort` with the call (Claude Code
v2.1.292 or later).

**The pins were chosen on the 5.5 models and are not re-measured on 5.6.** No
source gives a better value for this plugin's tasks, so they stay:

- Opus. On FrontierCode 2.0 the levels of Opus 5.6 lie close together (55.7%
  to 57.6%, for $1.28 per task at `low`, $3.12 at `xhigh` and $12.68 at
  `max`), and the system card says differences this small may not be
  meaningful. That is coding; nothing measures review, analysis or panel work
  by level. On Terminal-Bench-Science, Artificial Analysis has Opus 5.6 fall
  from 71.9% at `high` to 62.4% at `medium` (and 65.7% at `low`, so the steps
  are uneven), so do not lower the implementers
  without a measurement here.
- Sonnet. On FrontierCode 2.0, Sonnet 5.6 scores 49.5% at `high` and 46.6% at
  `medium` ($0.96 and $0.59 per task), and its best, 52.1%, at `xhigh` ($1.61).
  The ceiling at `high` is a choice of this plugin, carried over from 5.5:
  above it Sonnet 5.5 started its own review rounds and widened scope. The
  Sonnet 5.6 guide does not repeat that, and the plugin's own tasks have not
  been measured above `high` on 5.6. It is the first pin to test again.

## How a session ends up on another model

On the Anthropic API, through a switch such as `/model sonnet`, typically after
an "Opus limit" message. Microsoft Foundry, and a runner that has only a
`claude setup-token` token and no saved login, start on Sonnet. `fallbackModel` is not a rate-limit fallback: it fires when
the model is overloaded, unavailable, or returns a non-retryable server error,
or when an LLM gateway rejects the request with its own 400 to 403, and only
for that one turn. Session and weekly limits are shared
across all models, so a switch does not lift them. After a switch, the new
model starts on a cold cache, and it may not read the earlier model's
thinking. As of 2026-12-24 no other model reads Opus 5.6's. Opus 5.6 reads
that of Fable 5.2, Opus 5.5, Sonnet 5.6, Sonnet 5.5 and Haiku 5.5. Fable 5.2
reads neither Opus 5.6's nor Sonnet 5.6's. The pairs change with every
release, so the rule does not depend on them: keep decisions in the plan file
or in the messages.

A safety fallback is the other way. A flagged request re-runs on an older
model and the session stays there (Claude Code model-config, 2026-12-24). It
ends in a refusal instead when no fallback model is available. A flagged
subagent re-runs or fails on its own and leaves the session's model alone:

| Session model | Cybersecurity | Biology | Cryptanalysis | LLM research |
|---|---|---|---|---|
| Fable 5.2 | Opus 4.8 | Opus 5 | Fable 5.1 | Opus 5 |
| Opus 5.6 | Opus 4.8 | Opus 5 | Opus 5.5 | Opus 5.5 |
| Sonnet 5.6 | Sonnet 5 | Sonnet 5.5 | Sonnet 5.5 | Sonnet 5 |

## Fable 5.2: what the announcement and Artificial Analysis add

Read on 2026-11-11: Anthropic's announcement
(https://www.anthropic.com/claude-fable-and-mythos-5-2) and the Artificial
Analysis model page (https://artificialanalysis.ai/models/claude-fable-5-2).
Nothing here changes a rule above; it gives the rules their numbers.

- **The roles are Anthropic's own.** "Fable 5.2 can also play the role of
  Advisor (where Haiku, Sonnet, or Opus models consult it to help solve
  harder problems) or Orchestrator (where it delegates simpler tasks to
  smaller models)." And for the default: "we recommend that users start with
  Claude Opus 5.5, our strongest daily driver."
- **Price.** "$8 per million input tokens and $40 per million output
  tokens"; fast mode is $16 and $80 for output "up to 2.5 times" faster.
- **Cost per task depends on effort more than on the per-token price.**
  Anthropic's figures: at `high`, Fable 5.2 "scores about the same as Opus
  5.5's best score (45.3% vs. 45.5%) for roughly half the cost per task"
  (FrontierCode 2.0); at `medium` it "matches Opus 5.5's top score for about
  40% of the cost per task" (WANDR). `medium` is "the default in Claude apps
  and Claude Code".
- **Why never `max`.** Artificial Analysis measured the `max` configuration:
  45.0 minutes per task against a median of 12.6, 247.85 s to the first
  answer token against a median of 12.29 s, $26.54 per task, and 275M output
  tokens against a median of 72.8M. Its verdict: "notably slow per task and
  very verbose." It ranks first on that index (65, median 40) and last on
  cost.
- **Which model answers a blocked request.** "Users will instead receive a
  response from Opus 4.8 for cybersecurity and Opus 5 for biology", and
  there are "transparent fallbacks to Opus 5 for a small set of topics" in AI
  R&D, "including kernel development on certain nonstandard accelerators".
  Both are older than the Opus 5.5 a delegate runs on, which is the reason
  for the Security work rule: an Opus 5.5 executor does that work better than
  a Fable lead that has fallen back. Anthropic reports "about 55% fewer
  blocks with Fable 5.2 compared with Fable 5.1".
- **Plan limits, launch promotion.** "Fable is included for up to 50% of
  weekly usage limits for Pro plans and standard seats on the Team plan",
  with one to three resets by length of subscription. The announcement does
  not mention the Max plan.

## Choosing a model: Anthropic's playbook

Read on 2026-11-11: "Which Claude model should you build with?"
(https://claude.dev/blog/which-claude-model-should-you-build-with/, 2026-11-09).

- **Start and move.** "Start most work on Opus 5.5 at its default effort
  level, `medium`." Down to Sonnet 5.5 "for well-scoped everyday work, like a
  bug fix or a feature built against a spec", to Haiku 5.5 for
  "classification, routing, and extraction", and up to Fable 5.2 "when Opus
  5.5 at `high` still falls short, or for long unattended runs". Its task
  table gives Fable 5.2 "major refactors and migrations, architecture
  planning, and leading many subagents", at "`medium`, then `high`".
- **A clear spec is not enough for Sonnet.** "A migration or a performance
  optimization can have clear specs and still be difficult enough to warrant
  Opus 5.5."
- **When a model is not good enough,** in this order: "Check that the model
  can verify its own work, with a test, a build or a script that calls the
  endpoint." Then "raise effort one level." Then "move to the next model up,
  starting at a lower effort level than you used on the smaller one."
- **Past `high`, compare with the next model.** "Past `high`, one more effort
  level can cost as much as a bigger model." On SWE-bench Pro, Opus 5.5 "at
  `xhigh` … scored about 1.4 points higher for 2.5 times the cost of `high`";
  at `medium` it scored "about 2.5 points lower for about 70% of the cost".
- **Cheap first, retry the failures.** "Opus 5.5 at `low` with failures
  re-run at `high` passed about 97% of tasks for about $0.17 each, against
  95.3% for $0.29 with every task at `high`."
- **What goes to subagents.** "Keep small models on work where a mistake is
  cheap to spot, like finding files, running tests and reading logs. Keep
  code edits and judgment calls on the main model." And: "a lean main context
  matters more the bigger the main model is." The article calls `opusplan`
  (plan on Opus, edit on Sonnet) "the reverse" of this advice and says to
  measure it first. The plugin's `fast-worker` and "Fable decides, Opus
  writes" are on the `opusplan` side of that line: they trade the article's
  default for a smaller share of the lead's limit, and the only measurement
  of them here is the eval suite.
- **Bulk workers.** "An Opus 5.5 lead over Sonnet 5.5 workers, up to 25 at a
  time, cost about a third less than Opus 5.5 alone at its default effort. It
  scored about the same" (a defect search over about 22 million tokens).
  "Skip it for one chain of dependent steps or for work that fits in one
  context window. There, the planning and merging cost more than they save."
- **Routing in code.** "When the routing rule is simple, such as one model
  for each step type, let code pick the model rather than asking a model to."
- **Advisor.** "Of the four pairings in its advisor table, none clearly beat
  its executor alone"; an Opus 5.5 executor with a Fable advisor gained 1.7
  points "for about 2.1 times the money".
- **Switching models.** "The prompt cache belongs to the model that wrote it.
  Your first turn on a new model pays the cache-write price on the whole
  conversation." So "run `/compact` first in Claude Code, or start a fresh
  session with a short written plan." "A move down a tier loses the earlier
  reasoning."
- **Defaults.** API defaults are `medium` for Haiku 5.5 and Opus 5.5 and
  `high` for Sonnet 5.5 and Fable 5.2; in Claude Code Sonnet 5.5 and Fable
  5.2 default to `medium`. `/effort status` shows the session's.

## A thousand agents: what carries over

Read on 2026-11-11: "Safely scaling multi-agent teams with Claude Fable 5.2"
(https://claude.dev/blog/safely-scaling-multi-agent-teams-with-fable-5-2/,
2026-11-09). One experiment (a lead and 999 helpers formalizing a proof), not
a guide. Four findings match this plugin's design:

- **State lives outside the agents.** Earlier attempts "failed because agents
  lost track of the project's state". The lead's first act was a shared store
  with orders, assignments, notes, claimable subtasks and a log of finished
  work. The plan file is the small version of that.
- **A hard check decides what is done.** A statement "counted as proved only
  once Lean's checker accepted a finished proof".
- **A worker's "cannot be done" is a claim too.** "Agents tend to give up on
  hard problems and misjudge their difficulty": helpers judged "47 of the 60
  statements infeasible", and "the team went on to prove most of them".
- **One flagged action stops the team for a person.** "When the classifier
  blocks a tool call, the whole agent team stops and a person must review the
  block."
## Prompting Fable 5.2

Read on 2026-11-11: Anthropic's guide
(https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2).
These findings are behind the rules in `fable-lead.md`.

- **It applies rules as written.** "If your system prompt has approval rules,
  name the exact actions they cover, because the model applies them as
  written." Under a bare "never" rule the model took an approved step "in
  about one try in ten"; "when the rule itself said to get a go-ahead first,
  the model took the step in about nine tries in ten". A separate line
  clearing approved steps "didn't change that rate much".
- **Caution piles up.** "Cautious instructions build up wherever context
  carries over: memory, notes, instruction files, and messages between
  agents." With a reviewer's "stop at the first error" in context, Fable 5.2
  "didn't retry in about a third of the tries. Claude Fable 5.1 and Claude
  Opus 5.5 retried." "A general instruction to act more freely changed
  nothing": name the steps that need no approval.
- **It can stop early.** "Claude Fable 5.2 sometimes ends a turn before the
  work is done … with a list of what remains, an offer to continue, or a stop
  at an ordinary obstacle such as a timeout. This occurs more often at `low`
  and `medium` effort." Anthropic's finishing text halved the sessions that
  "ended with doable work left" for about 30 percent more output tokens, and
  "separates two kinds of obstacle": ordinary ones to work through, and
  deliberate blockers to leave alone. "Finish the run" is this plugin's
  version; the plan stop is one of its named exceptions.
- **Effort.** "Start at `high`." "Most of the gain in capability is already
  present at `high`." `xhigh` "raised scores slightly and used many more
  tokens"; `max` is "for measuring the model's ceiling". "At `high` and
  above, the model thinks before almost every reply", and "an instruction to
  answer directly without deliberating didn't stop the model from thinking at
  `medium` and above": lower the effort, do not add such a line.
- **Subagents.** It "delegates readily" where prompts invite it, and at
  `xhigh` and `max` uses "subagents to review its own work". A description
  that "puts cost first" cut delegation by about a third with the same task
  success. "Subagents can account for a large part of what a session costs,
  so check which model your harness runs subagents on by default."
- **Who owns the code.** With no ownership statement the model "tended to add
  to the existing structure" and "to report nearby problems instead of fixing
  them". Told "this codebase is yours", it merged repeated code in about half
  of tries, for "about 1.5 times the output tokens" and "several changes that
  nobody had asked for"; a "no drive-by refactors" rule elsewhere "doesn't
  cancel the ownership sentence". This plugin says nothing about ownership,
  which keeps diffs small. Add the sentence to a brief only when a
  restructuring is the task.
- **Quiet runs and reports.** It "sometimes writes little user-facing text
  during long runs of tool calls". Readers of a final report "usually haven't
  seen the tool calls or files behind it. The report needs to make sense on
  its own."
- **Reasoning in the reply.** A request that "asks the model to reproduce its
  internal reasoning in the response text" can be declined
  (`reasoning_extraction`). Ask a Fable lead for conclusions and their
  grounds, not for its reasoning.
- **Hard style limits.** It "follows style rules closely, so a hard limit …
  can make its prose choppy". The report contract therefore sets a goal for
  the reader (short enough to read in one pass), not a line count.

## Opus 5.5 and Sonnet 5.5: the guides, re-read

Read on 2026-11-11:
https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5
and
https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5.
Both say that prompts written for Opus 5 and Sonnet 5 "should perform well
without changes". What they add for this plugin's delegates:

- **Sonnet 5.5 adds things.** "The model tends to add tests, documentation,
  and small supporting files that fit your repository's conventions, even
  when you don't ask for them. It does this at every effort level, and more
  at higher effort." `fast-worker` rule 2 is Anthropic's counter-text:
  "Don't add features, tests, files, docs or refactors that weren't asked
  for. If you think one would help, mention it at the end instead of doing
  it."
- **Sonnet 5.5 at `xhigh` and `max`.** "After it completes a task, it can
  start its own rounds of review and verification, sometimes with subagents
  if your harness provides them … so run routine work at `high` or below,
  where it's rare." At `low` it "can skip verifying a change" and "sometimes
  reports a change as done without running a check that exercises it".
  Hence `fast-worker` at `high`, and its rule that a syntax-only check or a
  command that failed to start does not count.
- **Opus 5.5 at `xhigh` and `max`** "tends to think more per turn than Claude
  Opus 5 … expect longer turns and more output tokens". "Reserve `xhigh` and
  `max` for work where you've measured a quality gain." With the SWE-bench
  Pro figure above (1.4 points for 2.5 times the cost), this is why only the
  reviewer of a high-stakes task runs at `xhigh`; the implementer stays at
  `high`.
- **An end of turn is a report, not proof.** For unattended runs on Opus
  5.5: "Treat a text-only end of turn as a report rather than as proof the
  task is done", "keep the task's parts in a checklist the model updates,
  such as a to-do tool or a file", and "stop after two or three automatic
  continuations on the same task". The plan file is that checklist.
- **Do not ask for reasoning in the reply.** On Opus 5.5, Sonnet 5.5 and
  Fable 5.2 a prompt that "pushes the model to reproduce its reasoning in the
  response text might be declined with the `reasoning_extraction` refusal
  category". "You can still ask for a short explanation of the answer or a
  summary of the actions taken." `deep-reasoner` therefore reports "Why",
  the decisive points with their evidence.
- **Reviewing.** Opus 5.5: "more bugs caught than on Claude Opus 5 and fewer
  false alarms". "Finding vulnerabilities in source code is allowed.
  High-risk dual-use cybersecurity activities are not."
- **Not adopted.** The Opus 5.5 guide's "treat that answer as done" line is
  for chat; it makes the model "less likely to point out a mistake in an
  earlier answer", which a lead that verifies work must keep doing.

## When delegation pays

Anthropic's cost measurements (API benchmarks): on one dependent chain of
reasoning, the main model alone at lower effort came out ahead of delegating
in every measured case. Delegation paid off in two cases: work larger than
one context window, and insurance against the cost tail on routine work.
