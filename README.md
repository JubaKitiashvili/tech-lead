# tech-lead

Model-tiered orchestration for [Claude Code](https://code.claude.com). Your
main session acts as the tech lead: it does ordinary work itself, and adds a
plan stop, delegates or a reviewer where size or risk pays for them. It keeps the
reasoning, makes the decisions, and checks the results. Delegates take the
work that would waste its context or usage:

- cheaper Claude models do exploration and mechanical edits;
- a fresh-context Opus seat and OpenAI Codex give independent second opinions;
- Workflow scripts turn panels, fan-outs, research, and loop triage into
  typed contracts that code enforces.

**Version 1.2.0.** Checked against Claude Code 2.1.358 on the Anthropic API.

## Contents

- [Why](#why)
- [Commands](#commands)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Commands in detail](#commands-in-detail)
- [Loop mode](#loop-mode)
- [Troubleshooting](#troubleshooting)
- [Releasing a new version](#releasing-a-new-version)
- [Repository layout](#repository-layout)
- [Credits](#credits)

## Why

- **Reasoning stays with the orchestrator.** Reasoning costs little context,
  and it is exactly where the strongest model earns its keep. Architecture
  calls, debugging loops, tradeoffs, synthesis, and final review stay in the
  main session.
- **Process only where it pays.** An ordinary goal is done by one Claude that
  checks its own work. A risky one adds a plan you approve and a review; a
  large one adds delegates.
- **Delegate only two things.** Context-heavy exploration (many file reads,
  broad searches), and, in a large goal, mechanical work that is fully
  specified with no judgment calls left.
- **Independence, not agreement.** A decision that is expensive to reverse
  goes to two seats that read the same brief and never see each other's
  answer: a fresh-context Opus seat and Codex, from another model family.
- **Contracts over prose.** A delegate's "done" is only a claim. `git
  status`, `git diff`, and your own verify commands decide completion.
  Workflow scripts validate every report against a JSON schema and compute
  verdicts in code.

### What it costs, measured

On 2026-12-30 we ran six feature tasks on small Node codebases, once per task
and version, all on Opus 5.6. Hidden tests, 25 per task, checked the result.

| Version | Hidden tests passed | Mean cost | Mean time |
|---|---|---|---|
| Claude Code without this plugin, told to check its own work before it ends | 150 of 150 | $2.30 | 10 min |
| **`/tech-lead` now:** process only at risk or size, one reviewer | 150 of 150 | $3.62 | 20 min |
| `/tech-lead` with process only at risk or size, up to two reviewers | 150 of 150 | $4.20 | 21 min |
| `/tech-lead` 1.2.0 with fixes, before both changes | 150 of 150 | $4.59 | 28 min |

- **On tasks like these the plugin showed no gain in quality,** and it cost
  more and took longer than Claude without it on all six.
- **It costs less than it did:** in dollars less than the old version on all
  six tasks. That it is faster is not shown (five of six), nor that either of
  the two changes alone saves anything.
- **The extra cost comes once the review starts:** reading the diff, fixing
  what was found and checking again. The plugin treated all six tasks as risky,
  because they touch money, access or stored data, and had each reviewed.
- **The dollars leave out Codex,** which ran on a ChatGPT plan. In the current
  version Codex was the reviewer on three tasks and a Claude reviewer on the
  other three, where Claude would not send the code to another provider unasked.
- **What this does not show:** the cost on ordinary goals, which get no
  review; anything about large goals; and problems that the hidden tests do not
  look for. The runs of the current version came some hours after the others.

For work like these six tasks, plain Claude Code with a request to check its
own work was the cheaper choice.

## Commands

| Command | What it does | Use it for |
|---|---|---|
| `/tech-lead <goal>` | Does the work and checks it; a risky goal adds a plan you approve and a review, a large one also delegates | A feature, refactor, migration, or audit that touches 3+ files or 2+ subsystems |
| `/tech-lead:quick <task>` | The main session implements and verifies the change itself, then opens a draft PR on a `feature/<slug>` branch | A small, bounded, low-risk change you want shipped as a PR |
| `/tech-lead:panel <decision>` | Runs one decision through the two-seat panel | One choice that is expensive to reverse: datastore, data model, public API, migration, security design, or a major dependency |
| `/tech-lead:research <subject>` | Runs multi-lane research, then fact-checks every lane against primary sources | Vetting a library, tool, model, repo, or dataset before you adopt it |
| `/tech-lead:media <url-or-path>` | Read-only multimodal observation via Gemini (`agy` subscription): watches video + audio, compares screenshots, or reads heavy PDFs into a typed JSON report | YouTube tech talks/demos, UI bug screen recordings, audio meetings, before/after or Figma-vs-build visual diffs |
| `/tech-lead:doctor [security\|work\|all]` | Scans the current project without changing it and prints one short ranked list with the next step for each item | A health check: secrets saved where they should not be, risky files, vulnerable packages, and work that exists only on this computer |
| `/tech-lead:loop [project-path]` | Runs one iteration of a backlog executor, driven by a `.tech-lead/` spine | Working through a project backlog unattended, with brakes and human gates. It keeps working and gets fixes, but no new features; for a simple unattended run use Claude Code's `/goal` |

The skill descriptions trigger on the task type too, so a request such as "add
X across the API and the mobile client" can start `/tech-lead` without the
slash command. For stricter always-on routing, see
[the routing rule](#optional-always-on-routing-rule).

## Requirements

- **Claude Code 2.1.354 or later** (`claude --version`), the first version
  whose `opus` and `sonnet` aliases mean the 5.6 models. `plugin.json`
  declares it, and a Claude Code from 2.1.323 on refuses to load the plugin
  when it is too old. Versions before that ignore the field, except 2.0.15 to
  2.1.75, which reject the plugin outright. The model
  names in this README assume the Anthropic API. Elsewhere `haiku` is usually
  Haiku 4.5. Bedrock Mantle and some Bedrock regions keep older Opus and
  Sonnet versions, and a Claude apps gateway sets its own.
- **Dynamic workflows.** Workflows are available on paid plans and the API;
  on Pro, turn them on in `/config`. `"disableWorkflows": true` or
  `CLAUDE_CODE_DISABLE_WORKFLOWS=1` switches them off. Without Workflow the
  commands fall back to plain Agent calls. The one exception is loop triage,
  which records `no-verdict`.
- **Node.js** on the `PATH`, for the hooks and the helper scripts. Without it
  the two session notices stay silent.
- **`git`**, plus **`gh`** logged in. `/tech-lead:quick` needs a GitHub remote,
  and the research lanes use `gh` for GitHub lookups. Loop mode's clone needs
  git 2.40 or newer: on an older git the loop pauses (`git-too-old`).
- **Optional:**
  - the [Codex CLI](#optional-codex-as-the-main-reviewer-and-panel-seat) as
    the main reviewer, and its Claude Code plugin for panel seat B and the
    loop's L3 implementation delegate;
  - argent, for quick's on-device check of React Native UI;
  - `agy` (Google Antigravity CLI, signed in on a Google AI subscription),
    plus `yt-dlp` and `ffmpeg` with `ffprobe`, for `/tech-lead:media`;
  - `gitleaks` 8.30.1 or later (`brew install gitleaks`, or from its
    [releases](https://github.com/gitleaks/gitleaks/releases)), for the secrets that
    `/tech-lead:doctor` looks for in files and old versions. The doctor itself
    needs git 2.40 or newer, and uses `gh` for what GitHub knows. Without
    `gitleaks` or `gh` its report says what was not checked;
  - the superpowers plugin, which the routing rule template refers to.

## Installation

Pick **one** of the two install methods. If you use both, the marketplace
install wins, and the skills-directory copy shows as not loaded.

### Option A: clone into your skills directory

This is best for personal use and for developing the plugin.

```sh
git clone https://github.com/JubaKitiashvili/tech-lead.git ~/.claude/skills/tech-lead
```

Claude Code loads any folder under `~/.claude/skills/` that contains
`.claude-plugin/plugin.json` as a plugin, with no install step:

- the plugin appears as `tech-lead@skills-dir` in `claude plugin list`;
- the root skill runs as `/tech-lead`;
- it loads when you start a new session.

To update:

```sh
git -C ~/.claude/skills/tech-lead pull
```

Then restart the session, so that the workflows register again.

### Option B: install from GitHub as a marketplace

The repository is its own marketplace (`.claude-plugin/marketplace.json`), so
the plugin id is `tech-lead@tech-lead`.

In a session (Claude Code 2.1.275 or later):

```
/plugin install tech-lead --marketplace JubaKitiashvili/tech-lead
```

From the shell:

```sh
claude plugin marketplace add JubaKitiashvili/tech-lead
claude plugin install tech-lead@tech-lead
```

A shell install loads in the next session, or after `/reload-plugins`. With a
marketplace install the root skill is `/tech-lead:tech-lead`. Bare
`/tech-lead` also works unless another command already uses that name.

**If the clone fails.** The repository is public, so no login is needed.
Claude Code clones with plain `git`, with prompts disabled, so a git setup
that asks for a credential or a passphrase fails here. This must succeed
with no prompt:

```sh
git ls-remote https://github.com/JubaKitiashvili/tech-lead.git
```

- **SSH:** if your git rewrites GitHub URLs to SSH, the key must load
  without a passphrase prompt (for example, from ssh-agent).
- **Force HTTPS:** `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` skips the SSH probe.

**Updates.**

- Auto-update is off by default for third-party marketplaces. Turn it on in
  `/plugin` → Marketplaces.
- To update manually, run `claude plugin update tech-lead@tech-lead`, or use
  `/plugin` → Installed → Update now.
- `plugin.json` pins the version, so users get a release only when the
  version changes.

**Uninstall.**

```sh
claude plugin uninstall tech-lead@tech-lead                   # Option B, user scope
claude plugin uninstall tech-lead@tech-lead --scope project   # a Teams install (edits the shared settings)
rm -rf ~/.claude/skills/tech-lead                             # Option A
```

`uninstall` defaults to user scope and fails for a project-scope install. To
opt out of a Teams install on your own machine, run
`claude plugin disable tech-lead@tech-lead --scope local`. If you installed
the [routing rule](#optional-always-on-routing-rule), delete it too, from
`rules/tech-lead.md` in `$CLAUDE_CONFIG_DIR`, or in `~/.claude` when that is
not set. Otherwise it keeps sending tasks to skills that no longer exist.

**Teams.**

1. Declare the marketplace in the project's `.claude/settings.json`:

   ```sh
   claude plugin marketplace add JubaKitiashvili/tech-lead --scope project
   ```

2. Commit and push `.claude/settings.json`, so teammates get the
   declaration. Only teammates who trust the folder pick it up.
3. Each teammate pulls, then installs the plugin:

   ```sh
   claude plugin install tech-lead@tech-lead --scope project
   ```

   If the marketplace is reported as unknown, open `claude` in the repository
   once and accept the trust dialog. Or run
   `claude plugin marketplace add JubaKitiashvili/tech-lead` yourself.

Cloud sessions (claude.ai/code) load neither plugins installed on your
machine nor ones that the repository's `.claude/settings.json` turns on.

### Optional: Codex as the main reviewer and panel seat

```
/plugin marketplace add openai/codex-plugin-cc
/plugin install codex@openai-codex
/codex:setup
```

The Codex plugin's README lists its account and Node.js requirements.

With the Codex CLI installed, Codex is the main reviewer. It reads the diff of
every high-stakes task, in `/tech-lead:quick` too, the final diff of a large
goal, and any diff you ask it to review. Ordinary work gets no separate review:
Claude checks it itself. One reviewer reads a diff, a high-stakes one too; ask for
both and Claude Code's `/code-review` reads it once as well. The one addition is
`/security-review`, in `/tech-lead` but not in quick, for a final diff that touches
auth, permissions, tenant scoping or secrets. One Codex review
takes 1 to 11 minutes.
Claude checks each finding against the code, and one that it confirms as
Important brings another review. The change under review cannot instruct its own
reviewer: the script starts Codex in an empty folder, so it does not load the
checkout's `AGENTS.md`, `.codex/` settings or skills, and Claude points Codex to
the project's rules as they were before the change. Codex sends the diff and the files it reads to the provider in
your Codex configuration, OpenAI by default. To keep a
project's code away from it, say so in that project's `CLAUDE.md`:
`/code-review` then does the review.

Without Codex, or when its run fails:

- `/code-review` is the reviewer of the same diffs;
- panels run with seat A alone, and the result says why the second seat was
  empty;
- the loop parks L3 implementation items as `waiting-infra`.

Tested with Codex plugin 1.0.6 and Codex CLI 0.167.0. The Codex rescue wrapper
can write files by default, so tech-lead always sends panel briefs read-only,
with `--wait`.

#### Recommended Codex model

tech-lead names no GPT model: Codex takes its model and effort from
`~/.codex/config.toml`, so the reviewer is whatever that file says. Nothing
moves it to a newer model for you. The recommended setting, as of 2026-12-24:

```toml
model = "gpt-6.3-astra"
model_reasoning_effort = "xhigh"
```

`templates/codex-config.toml` holds the same two lines, ready to copy to the
top of your file.

Why this model: we ran the same review brief on both models, on three commits
of this plugin. Every finding on the third commit was then checked against the
code by a judge that did not know who reported it.

| Case | `gpt-6.2-sol` | `gpt-6.3-astra` |
|------|---------------|-----------------|
| A 1,191-line commit with five defects that a later commit fixed | 5, 5 and 3 of 5 | 5 of 5, twice |
| A 105-line module with three seeded defects | 3 of 3, three times | 3 of 3, twice |
| A commit that changes code, rules and evals: real findings | 9 and 6 | 9 and 11 |
| ... of them important, out of 6 that all reviewers found together | 1 and 0 | 2 and 3 |
| Time per run | 1 to 5 minutes | 1 to 6 minutes |

This is a small sample. The first two `gpt-6.2-sol` runs on each of the
first two commits are from 2026-11-21; the rest are from 2026-12-24.
One more `gpt-6.2-sol` run hung and was stopped.

What to expect and check:

- Claude and Codex find different things. On the third commit Claude Code's
  `/code-review` found two important problems in the instructions that neither
  GPT model reported, and none of the three that Astra found in the
  code and the hand-offs. For a change where a missed bug is expensive, ask for
  both.
- Neither reviewer is clearly better at finding bugs. On 2026-12-27 both read 20
  earlier pull requests of this plugin, three times each: ten had known bugs, ten
  had none that we know of. Astra caught 8 of the 12 known bugs and `/code-review`
  9; Astra caught none that `/code-review` missed.
- Astra marks many small things Important. On the ten pull requests without a known
  bug, 4 of 59 such marks were really important when a judge checked them against
  the code (`/code-review`: 7 of 34); nearly all the others were true but small. A
  brief that defines the word changed little (2026-12-28), so Claude sets the
  mark itself.
- An old Codex CLI rejects a newer model on a ChatGPT account. Codex CLI
  0.180.0 works with `gpt-6.3-astra`; 0.159.1 answered `model_not_found` for
  `gpt-6.2-sol`. If you have more than one `codex`
  on your machine (`which -a codex`), check each one:

  ```sh
  codex exec --skip-git-repo-check -s read-only "Reply with exactly: OK" < /dev/null
  ```

  The header it prints names the model in use.
- When OpenAI ships a newer model, repeat the comparison before you switch.
  `node <plugin>/scripts/facts-check.mjs stale` lists the row on OpenAI's own advice
  once more than 45 days have passed since it was last read; the comparison above keeps its own date.

### Optional: always-on routing rule

`templates/rules-tech-lead.md` is a user rule that routes by task type. It
adds a do-not-route list (questions, single-file edits, debugging, and
repeated mechanical changes stay out of tech-lead). It also adds recursion
safety: only the top-level session routes, never a subagent, workflow agent,
or teammate.

From a clone:

```sh
rules="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/rules"
mkdir -p "$rules"
cp ~/.claude/skills/tech-lead/templates/rules-tech-lead.md "$rules/tech-lead.md"
```

From GitHub, which is what you want for a marketplace install, because the
plugin cache path changes with every version:

```sh
rules="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/rules"
mkdir -p "$rules"
gh api repos/JubaKitiashvili/tech-lead/contents/templates/rules-tech-lead.md \
  -H "Accept: application/vnd.github.raw" > "$rules/tech-lead.md"
```

With `CLAUDE_CONFIG_DIR` set, Claude Code reads rules from that directory
only, so run the commands with the same value your sessions use.

The rule sends debugging to `superpowers:systematic-debugging` and new
designs to `superpowers:brainstorming`, so it assumes the superpowers plugin
is installed.

## Quick start

```
/tech-lead Add rate limiting to the public API and show 429s in the mobile client
/tech-lead:quick Fix the typo in the checkout empty-state message and open a draft PR
/tech-lead:panel Should session state live in Postgres or Redis?
/tech-lead:research Evaluate drizzle-orm before we adopt it for the billing service
/tech-lead:media https://www.youtube.com/watch?v=... --clip 02:00-05:00 Extract the settings JSON and claims
/tech-lead:doctor
/tech-lead:loop ~/code/my-app
```

## How it works

### The bench

| Delegate | Model | Effort | Tools | Role |
|---|---|---|---|---|
| `Explore` (built-in) | Inherits the main model (on a Fable session it runs on Opus with a subscription or a Console account, and stays on Fable on cloud providers). The skill always passes `model: "sonnet"`, or `"haiku"` for pure lookups | Set per call with the Agent tool's `effort`; otherwise it depends on the running skill and your settings | Built-in, read-only | Search fan-out that returns conclusions, not file dumps |
| `tech-lead:fast-worker` | `sonnet`: Sonnet 5.6 | `high` | Read, Grep, Glob, Write, Edit, Bash | Complete specs that have a check: repetitive multi-file edits, boilerplate, test and build runs. Stops on judgment calls |
| `tech-lead:deep-reasoner` | `opus`: Opus 5.6, fresh context | `xhigh` | Read, Grep, Glob | Independent deep analysis of a well-scoped problem; panel seat A |
| `tech-lead:triage` | `haiku`: Haiku 5.5 | `high`, set by the workflow | Read | The loop's escalate-only second check; runs only through its workflow |
| Codex (`codex:codex-rescue`) | GPT, from `~/.codex/config.toml` | Set per call (panel: `xhigh`) | Codex CLI | A peer from another model family: the main reviewer (`scripts/codex-review.mjs`), panel seat B, and the loop's L3 implementer |

**Always kept in the main session:**

- iterative or context-dependent work;
- every final decision;
- human gates;
- all git branch, commit, and push operations;
- scheduling.

A panel seat, or any delegate valued for its independence, is never a `fork`,
because a fork inherits your context and your leanings.

### What it hands to Claude Code

The plugin does not rebuild what Claude Code already has. The lead starts the
built-in skills it can start and names the others for you to type:

| Moment | Built-in |
|---|---|
| A review of risky or large work without Codex, or beside it when you ask for both | `/code-review` |
| The final diff touches auth, permissions, tenant scoping or secrets | `/security-review` |
| Seeing a change work | the repo's own `verify` skill, else `/verify` or `/run` |
| A prompt, model or tool changes in an app that calls Claude | the app's own eval, or an offer of `/claude-api build-eval` |
| `/code-review` missed a real bug, or `REVIEW.md` is being written | an offer of `/eval-builder`, which measures `/code-review` on the repo's past pull requests |
| One large mechanical change over many files | `/batch` |
| A simple unattended run to one end state | `/goal` |
| Watching a PR after it is open | `/steward` |
| A web question with no adoption decision | `/deep-research` |

Where a diff gets a review, Codex does it if it can, and `/code-review` if it
cannot; both only when you ask for both. An Opus reviewer takes the place of
`/code-review` on a Fable session, where that skill is not available, and for a
diff that is not committed. A review ends when no confirmed Important finding is open, or
after two rounds, with what is left brought to you.

### Models and effort

`SKILL.md` → *Models and effort* has the rules, and
`references/models-and-effort.md` has the sources, measurements and history
behind them, checked against Anthropic's documentation on 2026-12-24. In
short:

- **The orchestrator is Opus 5.6 by default, or Fable 5.2 when you pick
  it** with `/model fable`. On a Fable session, Fable leads and never
  executes: every delegate keeps its own model, and two checks stop an agent
  from inheriting Fable. Fable fits a run that leads many agents or goes on
  for days; for everything else Opus 5.6 is the default, and on coding it
  scores higher for less. This keeps Fable's share of your limit for
  judgment; it does not lower the total cost of a run.
- **On the Anthropic API a session usually ends up on Sonnet through a
  switch** such as `/model sonnet`, typically after an "Opus limit" message.
  (Microsoft Foundry, and a runner with only a `claude setup-token` token,
  start on Sonnet.)
  `fallbackModel` is not a rate-limit fallback: it fires on overload,
  unavailability, a server error or an LLM gateway's own rejection, and only
  for one turn. On a Sonnet main session, lean on
  Codex for the heavy reasoning.
- **Effort comes before tier.** Opus 5.6 and Sonnet 5.6 default to
  `medium`, and a level you saved for 5.5 does not carry over: set it again
  with `/effort`. Go to `high` when verification matters, and to
  `xhigh` for long agentic work. Anthropic says to reserve `xhigh` and `max`
  for measured gains, and the Claude Code docs call `max` "prone to
  overthinking". If Opus 5.6 at `xhigh` hits the same problem twice, change
  the approach, then bring in the Codex peer or a fresh-context
  deep-reasoner. After that you are offered two steps, in this order: one try
  at `/effort max` for that problem, then `/model fable` for a different view.
- **Sub-skills set their own effort.** `quick`, `loop`, `panel` and `doctor` run
  the invoking turn at `high`, and `research` at `medium`. After that turn the
  session level returns. `CLAUDE_CODE_EFFORT_LEVEL` overrides it.
  `/tech-lead` sets none, so it plans at your session level: use `high` or
  above.
- **Aliases, not model IDs.** Agents and scripts name `opus`, `sonnet`, and
  `haiku`, so they follow the aliases when new models ship. The plugin never
  names `fable` or `best` in an agent or workflow: Fable 5.2 may lead a
  session, and it is never a delegate (see "Fable leads at most" in
  SKILL.md).

**Keeping the facts current.** The rules above rest on outside facts: prices,
aliases, effort defaults, what each model does at high effort.
`references/model-facts.md` lists each one with its source page and the day
it was last read. `node <plugin>/scripts/facts-check.mjs stale` names the rows older
than 45 days, and `references/facts-check-prompt.md` is a read-only brief
for one agent that re-reads the pages and reports what changed. Run it after
a model or Claude Code release, or on a schedule. It only reports; changes
go through a pull request. Once per model release, also run Claude Code's own
`/claude-api prompt-audit` and `/claude-api harness-audit` on this repository:
they look for wording and limits written for older models.

**Model-switch notice.** The plugin has two hooks of its own
(`hooks/hooks.json`) beside the reminder of the doctor
([below](#the-reminder)). They speak only in a session where `/tech-lead` was
started, and they keep working after you resume it. The first is
`PostModelSwitch`. When the session model changes, an automatic
fallback included, the lead gets a short notice with its next request: which
model it is on now, which rules apply, and to tell you when nobody chose the
switch. The script is `scripts/hooks/model-switch.mjs`.

**Model pin on agents.** A hook in the frontmatter of `/tech-lead`
(`PreToolUse` on `Agent`, from the moment the skill runs until you leave the
session) refuses an `Agent` call from the lead that has no `model`, when
its type is `general-purpose`, `Explore`, `Plan` or `claude` (or none):
those take a model from the session, so on a Fable session a helper that only
runs a few commands could cost what the lead costs. The lead gets the reason
and sends the call again with a model. When `CLAUDE_CODE_SUBAGENT_MODEL` names
a model other than Fable, `general-purpose` and `claude` pass; with
`CLAUDE_CODE_SUBAGENT_MODEL_FORCE` on, every call passes, because the lead
cannot choose a model then; if the forced model is Fable or the session's own,
the lead gets a note to tell you. Agent types that may pin their own model
(the plugin's, another plugin's, your own) and calls made inside a subagent
pass. The script is `scripts/hooks/agent-pin.mjs`.

The hook saves cost; it is not a safety control. Like any hook it lets the
call through if its script fails or times out, and it does not run where
plugin hooks are turned off (the managed setting `allowManagedHooksOnly`) or
in a `claude plugin eval` run or after you resume the session. There the
written rule in the skill is all
that asks for a model.

**Resume notice.** The second plugin hook (`SessionStart`, matcher
`compact|resume`) runs after a compaction and on a resume. If the project has
an unfinished plan file of this session, the lead is told where it
is, how far the run got, and the command that restores it. A plan of another
session is not announced. The script is `scripts/hooks/resume.mjs`.

### Workflow mode

tech-lead uses its Workflow scripts when any of these holds:

- ultracode is on;
- you ask, in your own words, for a workflow or multi-agent orchestration;
- you type `/tech-lead`, `/tech-lead:panel`, `/tech-lead:research`, or
  `/tech-lead:loop`, including a `/loop` or cron prompt that runs one;
- you say yes when a skill offers a workflow run.

Trigger phrases on their own ("orchestrate", "delegate this") pick the skill
but do not opt in. `/tech-lead:quick` and `/tech-lead:doctor` never use Workflow.

The plugin registers four workflows at session start:

| Workflow | Args | Returns | Enforced in code |
|---|---|---|---|
| `tech-lead:panel-seats` | **Required:** `briefPath` (absolute) and `options` (2+ `{id, label}` with unique ids). **Optional:** `seatModel` (default `opus`), `seatEffort` (one of `low`…`max`, default `xhigh`; for a Sonnet seat `high`, which is also its limit), `codexEffort` (default `xhigh`) | `agreement`, plus `seatA` and `seatB`, each with its model, verdict, and the option order it saw | Typed verdicts; agreement computed from the two option ids; seat B sees the options in reverse order; empty-seat detection; one retry on Sonnet, at `high` at most, if the Opus seat fails or returns nothing; a failed seat or mapping step never loses the other answer |
| `tech-lead:fanout` | `repo` (absolute) and `tasks` (`{id, brief, files: [absolute paths]}`, with unique ids and disjoint file sets) | `summary` (count per status) and `results` (one entry per task: `id`, `status`, `report`, `out_of_scope`, `error`) | Paths are normalized, kept inside the repo, and never shared or nested between two tasks; directory entries are refused; every task gets a status, also when its worker could not run |
| `tech-lead:research-lanes` | **Required:** `question` and `scratch` (absolute). **Optional:** `context`, `lanes` (a non-empty list of default lane keys and `{key, prompt}` entries, with unique keys; replaces the default set), `model` (lanes only; default `sonnet`), `effort` (lanes only; default `high`, which is also the limit for Sonnet lanes) | `lanes` (one entry per lane, with `corrected_summary`, `confirmed_facts`, `verified_ideas`, `verified_risks`, `refuted`, `unverifiable`) and `unverified_lanes` | An independent fact-checker on Opus at `high` verifies every lane, and only the verifier's output is returned; a lane whose agent fails is still listed in `unverified_lanes` |
| `tech-lead:triage` | `item` (`{title, notes}`) and `orchestratorClass` | `agreement`, `checker`, `derived`, `signals`; on `no-verdict` also `error` | A Haiku verdict under a schema; the class is derived from the signals in code; it can only escalate |

**What stays outside the scripts.** Scripts cannot touch files, git, clocks,
or you. Git operations, human gates, spine writes, and the final verify all
happen in the main session.

**"Not found".** If the Workflow tool answers "not found", the workflows were
not registered in this session, for example because the plugin was updated
after the session started. The skills then fall back to Agent calls. The
exception is loop triage, which records `no-verdict` and does not run.
Restart the session to fix it.

**Fan-out results.** `references/fanout.md` tells the orchestrator what to do
with each status. Each task gets the first status that applies:

| Order | `status` | Condition | What the orchestrator does |
|---|---|---|---|
| 1 | `out-of-scope` | The worker touched a file outside its list | Inspects the diff, then fixes or re-dispatches |
| 2 | `needs-decision` | The worker reported a judgment call | Decides it, then re-dispatches with the decision |
| 3 | `verify-failed` | A verification command failed | Inspects the diff, then fixes or re-dispatches |
| 4 | `incomplete` | Part of the spec was skipped | Finishes the task or re-dispatches it |
| 5 | `ok` | None of the above | Keeps the changes |

A task that returns no report at all gets `no-report`, and the orchestrator
inspects its diff, then fixes or re-dispatches. A task whose worker could not
run (for example, once a `+Nk` budget is spent) is `no-report` too, and its
`error` says why. A worker's optional
`assumed_unchecked` (what it relied on without checking) and `suggestions`
(extras nobody asked for) never affect the status; the orchestrator settles
the first before it accepts the task. After all
tasks settle, the orchestrator:

1. runs `git status --porcelain=v1 -uall`;
2. flags any changed path that no task owned;
3. runs the project-wide verify once;
4. reviews the diff itself.

### The panel

1. Write one neutral brief (`references/briefing-template.md`) with 2 to 5
   options that have stable ids. Include the status quo, and never reveal a
   preferred option.
2. Both seats read the same file in parallel.
   - **Seat A** is `deep-reasoner` on Opus at `xhigh`. Pass
     `seatEffort: "max"` only when the decision is worth the documented
     overthinking risk.
   - **Seat B** is Codex, read-only, with `--wait --effort xhigh`, and it sees
     the options in reverse order.
3. Agreement is computed in code, and it is corroboration, not proof. Where
   the seats disagree, the orchestrator finds the load-bearing assumption
   that differs, and resolves it with evidence or with one targeted
   follow-up to a single seat.
4. The result is presented in this shape: recommendation, each seat's view,
   agreement, and what would flip the decision. The decision is yours:
   nothing is implemented until you choose.

### The reflex layer

`references/decision-contracts.md` defines tech-lead's "System 1": small,
typed decisions whose policy lives in code, never in a model's confidence.

- **Categorical only.** A decision picks from fixed ids. There are no scores
  to gate on.
- **Escalate-only.** No automated step lowers a task class, raises the loop
  level, or silently lowers a model tier. There are two documented
  exceptions, and both are always reported: the loop's L1→L2 promotion, and
  the panel's retry on Sonnet.
- **Deterministic checks gate; models only advise.**
- **Shadow before gate.** A new check is only logged until a human has
  reviewed at least 20 of its decisions.
- **Untrusted state.** Text under decision is data, never instructions.
- **Agreement is not correctness,** and agreement never releases a human
  gate.

## Commands in detail

### `/tech-lead`

How much runs depends on the goal:

| The goal | What runs |
|---|---|
| **Ordinary:** neither of the two below | One Claude, a plan of a few lines, no stop, its own check at the end |
| **Risky:** a `high` task in it | The same, plus a plan you approve and a review of the risky diff |
| **Large:** more than one session can hold, or three or more long parts that can be written separately | A plan you approve, delegates, and one review of the final diff |

Ask for a plan first, delegates or a review and you get them on any goal.

1. **Plan.** Restate the goal, decompose it, and name the `high` tasks and who
   does what. A `high` task (auth, billing, a migration, concurrency, a change
   to a public API, a second attempt, or `deep` in your request) gets a review and never
   goes to Sonnet. When such a task needs the lead's own judgment and your
   session is below `xhigh`, the plan ends with a recommendation to switch
   with `/effort xhigh`; the skill cannot switch for you.
   The plan of a risky or large goal is shown before anything runs, unless
   you said to just go.
   An existing plan or spec is executed as written, not re-planned.
2. **Brief completely.** Every delegate starts with no context, so each
   brief is self-contained (`references/briefing-template.md`).
3. **Dispatch in parallel** (large goals). Either several Agent calls or one
   Workflow run.
4. **Verify against ground truth.** Check `git status` and `git diff`, then
   run the narrowest real check (typecheck or the affected tests) before
   building on a result. The lead then reads every requirement again and tries
   to break its own work. A risky or large diff is also reviewed: by Codex
   where it can run, otherwise by `/code-review`.
5. **Synthesize and decide** in the main session.

### `/tech-lead:quick`

The fast lane for a small change that ships as a draft PR.

- **Preflight.**
  - It needs a GitHub remote and a clean working tree. On a dirty tree it
    stops and asks; it never stashes or commits your work.
  - If `.tech-lead/LOOP.md` is tracked, it works in a separate git worktree.
- **Escalation check,** before any branch or edit. It stops and proposes
  `/tech-lead` or `/tech-lead:panel` if the change:
  - touches a public API, a data model or migration, security or auth, or a
    major dependency;
  - leaves a design choice open;
  - would touch more than about 5 files, or needs more than about 10 reads
    just to locate the code.

  It continues only on an explicit "proceed anyway".
- **Implement.** It creates `feature/<slug>` from the base branch, and the
  main session writes the change itself. There is at most one Explore call,
  and a logic change gets a test first when a test harness is nearby.
- **Verify.**
  - It runs typecheck, the covering tests, and lint.
  - If the diff changes visible React Native UI and a simulator is already
    running, it also runs one argent check on the device. It never boots a
    device.
  - After two failed fix attempts it stops, and nothing is committed.
- **Ship.**
  - It stages explicit paths only, checks the staged change against your
    request, makes one commit, pushes that branch, and opens a **draft** PR. A high-stakes commit
    is first reviewed by Codex, or by `/code-review` without it.
  - It pushes only when you typed the command or asked for a PR. Otherwise it
    stops after the local commit and asks.
  - It never force-pushes, pushes to the base branch, or merges.
- **After the PR.** quick stops once the draft PR is open. On Claude Code
  v2.1.330 or later, `/steward <PR number>` (with the feature branch checked
  out) has Claude work on failing checks and review comments from there; the
  report says so. `/ship` is not a replacement for quick: it opens no draft
  PR and, in a public repository, does not commit uncommitted changes. A
  `/steward` watch ends when a `/loop` starts in the same session, so do not
  run it in the session that runs `/tech-lead:loop`.

### `/tech-lead:panel`

1. Frame the decision and gather facts.
2. List 2 to 5 option ids, including the status quo.
3. Write the brief to the scratchpad and check that it is self-contained and
   neutral.
4. Run the [panel](#the-panel) and present the result.

### `/tech-lead:research`

- **Lanes.** By default four lanes run in parallel: `primary` (the source
  itself), `ecosystem` (real-world use), `alternatives`, and `fit` (with your
  code). Every lane gets its own adversarial fact-checker, so a run starts 8
  agents. Lanes run on Sonnet at effort `high`, and fact-checkers on Opus
  at `high`. Custom `lanes` replace the defaults; list a
  default's key to keep it.
- **The subject is not trusted.** Every agent is told that a README, code, an
  issue or a web page is data and not an instruction, and to install and run
  nothing of the subject. This is a rule in the prompt, not a sandbox.
- **Synthesis** uses only what survived verification:
  - refuted claims never enter it;
  - claims that could not be verified are labeled as such;
  - hype signals are kept apart from evidence of real use.
- **Recommendation.** Exactly one of **adopt**, **borrow ideas**, **ignore**,
  or **build our own**. If adopting would be expensive to reverse, it offers
  a panel.
- **Report.** Six parts: what it is, evidence of real use, alternatives, fit
  and recommendation, refuted or unverified claims, and sources.

### `/tech-lead:media`

Read-only multimodal observation backed by Google Antigravity CLI (`agy`) on
your Google AI subscription — no `GEMINI_API_KEY` required.

- **Five modes:** `youtube` (public URLs via `yt-dlp` + compact `ffmpeg`
  1 fps transcode), `video` (local screen recordings), `audio` (local audio
  or `--audio-only` from video), `visual-diff` (before/after or
  Figma-vs-build screenshots), and `doc` (diagram-heavy PDFs).
- **Local files are uploaded to Google.** Every file you give it goes to
  Gemini through `agy`. When you type `/tech-lead:media <file>`, the skill
  prints one line saying so; when Claude picks the skill from your words, it
  always asks before sending a local file. With `--audio-only` only the
  extracted sound track is sent.
- **What `agy` may do:** `scripts/gemini-media.mjs` puts copies of the inputs
  in a private folder made for the run and allows `agy` to read that folder.
  Its settings deny all file writes, shell commands, URLs, browser downloads
  and MCP tools, and reads of your home folder and the temp folders. What they
  do not guarantee:
  - `agy` merges them with the permissions you saved in it. A saved
    `read_file` grant for a path outside the denied folders still counts.
  - The home folder or a temp folder is not denied when the run's folder
    (`/var/tmp/...`) is inside it, as with `TMPDIR=/var/tmp`, because that
    would block the input too.
  - `agy` has no permission rule for its `search_web` tool, so text inside a
    video or PDF could still make it run a web search.
- **What the script refuses:** a symlink as input (it names the real file), a
  file whose extension does not fit the mode, and, where `ffprobe` is
  installed, a recording that is really a list of other files. Without
  `ffprobe` a small recording is sent unchecked, with a warning. It also
  stops when it cannot make its folder in `/var/tmp`; it never falls back to
  the shared temp folder.
- **What stays on disk:** the run's folder is deleted when the script ends,
  also on a timeout, Ctrl+C or a normal kill. It can stay behind
  (`/var/tmp/tech-lead-media-*`) after a `SIGKILL` or when the deletion fails;
  in the second case the result has a warning with the path. A tool that is
  running when the script gets a `SIGKILL` can go on until it is done or
  reaches its own time limit. Otherwise the script stops the helpers of the
  tools it runs, except one that starts its own process group. `agy` keeps its own record of every run, with a copy of the media, in
  `~/.gemini/antigravity-cli/brain/<conversation id>/` and
  `~/.gemini/antigravity-cli/conversations/`. The script prints the id and
  never deletes these; `agy conversations clean` is `agy`'s command for it.
- **Typed report:** the output follows a JSON schema (`--json-schema`), and
  the script shifts `--clip` timestamps back to the time in the original
  recording.
- **Models:** `gemini-4-hydrogen-medium` by default, `gemini-4-neon-medium`
  with `--deep`, or `TECH_LEAD_GEMINI_MODEL` to override.
- **Verification stays in Claude:** the report separates `artifacts_shown`
  (seen on screen) from `verbal_only_claims` (spoken only) and
  `cannot_see_or_verify`. Claude checks local code for bug recordings and
  offers `/tech-lead:research` for external claims.

### `/tech-lead:doctor`

A health check of the project you are in: `/tech-lead:doctor`, or with
`security` or `work` for one group. A program scans the project, Claude checks
the urgent items, and you get one short list, worst first, with the next step
for each. Then it stops, and you pick.

- **Security:**
  - secrets saved in Claude permission rules, MCP settings, env files that git
    tracks, remote addresses, and variables that ship to the browser or the app;
  - secrets in the files of the project and in every old version that git holds
    (needs `gitleaks`);
  - what the repository can start on your computer by itself, and GitHub Actions
    workflows that text from outside can steer;
  - Supabase tables that the migrations create without row-level security;
  - packages with a known vulnerability, from the lockfiles of npm, pnpm and uv;
  - what GitHub knows: open alerts, and a default branch without protection
    (needs `gh`);
  - sensitive files changed on this branch, and how long ago the last deep
    security scan was.
- **Work at risk:** no remote, commits and tags that were never pushed, old
  uncommitted changes, stashes, left-over worktrees, and an unfinished
  `/tech-lead` plan.
- **How urgent a secret is depends on where it is.** A key with a known form is
  urgent in a public repository, important in a private one, and can wait when
  it never left this computer. In a public repository two kinds are only
  important: a password that just its name gives away, and a key in a folder for
  tests or docs. Claude checks only urgent items by itself, so look at these two
  yourself. Whether a repository is public is asked through `gh`; without an
  answer, such a key counts as important.
- **One key is one item,** however many files and old versions hold it. Your
  verdict counts for all of these places. The item comes back when a new file
  holds the key, when another key joins it, or when the key gets into a public
  repository.
- **Vulnerable packages:** one that your project names itself is an item. All
  that other packages bring in are one item for each lockfile and workspace
  project, with the three worst by name; ask for the rest. It comes back when a
  new advisory joins it. Malware is always an item of its own. The next step
  names the command for the update. For Python the second one is `uv sync`, which
  can also remove extras and groups that you installed by hand.
- **It only reads.** The scan writes nothing into the project, runs none of its
  code, starts no agent, and prints no secret: the report names its kind, the
  variable and the line.
- **What was not checked is said,** with what you can do about it. It is never
  shown as fine.
- **What leaves your computer:** names and versions of packages go to the npm
  registry and, for Python, to [OSV](https://osv.dev). A name whose origin the
  lockfile does not state is sent only after your yes. `gh` asks GitHub about
  the GitHub repositories your remotes point to. No file content is sent by the
  scan; the report itself is part of your Claude session. When you ask for a
  check without the network, all of this is left out.
- **What it remembers** is in `~/.local/state/tech-lead/doctor/`
  (`TECH_LEAD_STATE` moves it): what was found, where, and your verdicts, never
  a secret.
- **After you pick,** small edits happen in the session, and the rest goes to
  the skill that fits: `/tech-lead:quick`, `/tech-lead`, `/security-review`, or
  the Claude Security plugin, which it asks about first because it runs many
  agents. An item closes when a new scan no longer finds it, or when you say
  why it does not count.

It does not look for vulnerabilities in your code, and it does not check your
Claude Code setup: `/security-review`, Claude Security and the built-in
`/doctor` do that.

| Command | What it does |
|---|---|
| `/tech-lead:doctor all` | One row for each project you use Claude Code in, worst first |
| `/tech-lead:doctor snooze <id> <days>` | Hides an item for 1 to 365 days, an urgent one for at most 14 |
| `/tech-lead:doctor accept <id>` | Closes an item: you know and accept it |
| `/tech-lead:doctor off`, `on` | The reminder, for this project. With `all` for every project |

A snoozed or accepted item comes back when something new joins it, such as another
key or another place.

#### The reminder

When you start or resume a session, or clear it, the doctor can show you one line. It
costs no tokens: the line goes to you and not to Claude.

| It says | When | At most |
|---|---|---|
| Urgent items are open in this project | Claude confirmed one, or the daily look found something to look at | Every 8 hours |
| This project never had a full check, or had the last one over 30 days ago | You worked in it in the last 30 days | Every 7 days |
| Something urgent in other projects, up to two by name | As in the first row | Every 24 hours |

- **The daily look.** When the last one is a day old, the start of a session begins
  the next one in the background. It goes through every git repository in the project
  lists of your Claude profiles (Orca's too), and reads their files and git with the
  quick checks: no network, no model, nothing written into a project, none of their
  code run. It has five minutes for all of them and starts with the one that waited
  longest.
- **Where it shows:** in a terminal by a `SessionStart` hook
  (`scripts/hooks/doctor-line.mjs`). An Orca chat hides what a hook says, so there a
  small module (`hooks/register.js`) shows it. A session that a program started, such
  as `claude -p`, gets no line and starts no look.
- **To switch it off:** the commands above, or `TECH_LEAD_DOCTOR=off` in the
  environment for all of it. In an eval it is off; `EVAL_TECH_LEAD_DOCTOR=off` does the
  same for a runner that passes only `EVAL_` variables on.

#### Known limits

A clean report means that none of the checks found anything, not that nothing
is there. Where the doctor knows that it could not look, it says so: in a "not
checked" line each time, or once per project when you can do nothing about it.
**The limits marked "silent" show nothing at all.**

**Secrets**

- Texts over 512 KB and in UTF-16 are not searched. One line gives their
  number. Other binary files are skipped (silent).
- Not searched, silent: commit messages, files that git ignores (except Claude
  settings, `.mcp.json`, and variables with a public prefix in env files), and
  versions that no branch, tag, stash or reflog holds any more.
- Keys with a known form are found in old versions too. A password without one is
  found there in env files, and else only in a few places, such as an address or a
  `name` with its `value` behind it. A `password: ...` in a deleted settings file
  is not (silent).
- git names one path for each old text. When a deleted file had an exact copy
  elsewhere, or was moved there first, you see only one of the two places, and
  the key is rated by that one. If it is a folder for tests or docs, a key that
  would be urgent is only important, or just counted in one line. If it is an
  installed package, the key is only counted. If a deleted env file had a copy
  under another name, its passwords may not be found (silent).
- After you dismissed a key, the item stays away when another file held the key
  for a while and was deleted before the next scan, as long as the first file
  still has it (silent).
- Secrets in installed packages that git tracks, such as `node_modules`, are
  counted in one line, a real key too.
- A private key wrapped in base64 or written with `\u` escapes is not found, nor
  is a value that stands before its name in a list of names and values (silent).
- An app password of Google (four groups of four letters) is recognised only
  next to a name that says password. About 3 in 100 are missed (silent), and a
  few groups of ordinary words are taken for one.
- A password that reads as plain words is not named: it cannot be told from a
  sample text (silent). A password of letters alone, without a digit or a sign
  such as `#` or `$`, is taken for words: below 20 characters it is not
  reported, not even in a tracked `.env`, and a longer one only when it looks
  random.
- A password behind a short option of a command in a permission rule, such as
  `mysql -p...`, `docker login -p ...` or `redis-cli -a ...`, is not named (silent).
- A private key that is locked with a passphrase is not named (silent).
- In a folder for tests, fixtures, examples or docs, a private key and a password
  that just its name gives away are counted in one line and are not items.
- Only the first 1,000 places in one text, and about 20,000 in one search, are
  judged. When there were more, a "not checked" line says so.
- Whether a key was pushed is known only from this clone. git forgets its own
  notes after 30 to 90 days, and a branch that was pushed without `-u` and then
  deleted on the remote leaves no trace. Such a key is still an item, but it is
  rated as if it had never left your computer. After `git remote set-url`, the
  old records count for the new address.

**Work at risk**

- Nothing is fetched. "On no remote" means as of the last fetch, and the item
  says how old that is, or that it is not known.
- Silent: changes, branches, stashes and plans younger than 7 days, files that
  git ignores, deletions, a file that was added and removed again on the same
  unpushed branch, and commits that only a reflog holds.
- Two versions that differ only in white space or in the executable bit count as
  the same work (silent).
- In stacked branches, a lower branch counts as carried on when the merged one
  above it keeps about half of its lines, or rewrote them itself. What was
  dropped is then not named (silent). A wrong clock on another computer, or two
  files that begin with the same licence and imports, can mislead this rule.
- At most 25 branches get the slow comparison with a remote that has moved on.
  The others are named in a "not checked" line.
- An ssh name that leads back to this computer counts as another place (silent).
- The comparison with a remote (`git cherry`) does not look at line numbers. The
  same change at another place of a file counts as pushed (silent).
- A version of a file that only a tag in the middle of a branch keeps is not
  named by itself (silent).
- Submodules of other worktrees are not looked into (silent).

**What the repository runs by itself, and what a branch changes**

- A hook that downloads a program and runs it is raised as important in its
  usual forms, such as `curl ... | sh`. A disguised one is not: a loop or a
  group in braces piped into a shell, a shell behind `ssh` or `doas`, wildcards
  in the command's name, or a file that is saved first and started afterwards.
  You still see that hook, counted in the line "This repository can run ... by
  itself", but nothing says that it downloads. Read hooks you did not write.
- Only files that git tracks are looked at here (silent).
- GitHub workflows are read one file at a time. Silent: what a composite action
  or a called workflow does, a checkout of a stranger's code under the trigger
  `issue_comment`, and text from outside that goes through a step's output or a
  matrix. A command that takes a stranger's code is found in its usual forms
  (`gh pr checkout`, `gh repo clone`, and git with the commit, the branch or the
  repository of the pull request, also through `env:` or a variable of the same
  script). Silent are the others: `git checkout $GITHUB_HEAD_REF`; a commit that
  comes from another step (its output, `$GITHUB_ENV`), a matrix, `read`, or the
  answer of a command such as `gh pr view` or `jq`; variables of PowerShell and
  cmd; `git remote add` and `git submodule add` with the address of the
  stranger's repository, or an address put together from a login; a download with
  `curl` or `gh api`; a patch from `gh pr diff`; an artifact of another run; and a
  script in the repository that does any of this.
- Supabase tables are read from the migration files, never from the database,
  and the item says so. Silent: tables in other schemas than `public`, and
  tables that a function creates.
- Sensitive files are recognised by their names, and only when a commit of this
  branch changed them. The item is about what is committed, and says when some of
  these files have uncommitted changes. A review that you confirmed holds until a
  commit changes one of these files or another such file, and a renamed branch is
  asked about once more.
- An item about a remote, a branch review or a GitHub setting follows its name. So
  it is not noticed when a remote was renamed, or when only the mode of a file was
  changed (silent).

**Packages and GitHub**

- Only the lockfiles of npm, pnpm and uv are read. Others, and dependencies
  without a lockfile, are named once as not checked.
- npm says little about prereleases, and the report says so once. Packages that
  only development uses are counted in one line, except malware.
- When a package in the item of those that others bring in can no longer be asked
  about, because it now comes from another registry, the whole item stays open
  with its old text, also when the rest is fixed. A "not checked" line says so.
- A private registry that is set only in npm's built-in `npmrc`, inside npm's
  own folder, is not seen (silent). If you have one, do not say yes when the
  doctor asks to send names of unknown origin. The names of packages whose
  address in the lockfile is at npmjs are sent without a question, also when npm
  takes them from that registry.
- Alerts are read for one repository on GitHub: `origin`, or the only one there
  is. Other hosts are not asked, which is said once.
- Some kinds of leaked secret GitHub lists only when asked by name. The doctor
  has a fixed list of them, so a kind that GitHub adds later is missed (silent).
- When GitHub names the `package.json` of a workspace and the doctor the
  lockfile above it, one vulnerability can appear twice.

**Systems and large repositories**

- After you pick an item, the skill uses ordinary git in the project. A filter, a
  hook or an `fsmonitor` that the project's own git configuration sets runs then,
  as with any git command.
- The scan trusts the programs that `PATH` names outside the project. `node`
  itself is started by `PATH`, so a project folder in front of it could start
  another `node`.
- Tested on macOS, and on Ubuntu 24.04 with git 2.43. A repository is refused
  with a message, and nothing in it is scanned, when git is older than 2.40, or
  older than 2.45 and the repository is a partial clone.
- A quick scan ends after 10 seconds and a full one after 60. What was not
  finished is a "not checked" line, for example how many old versions were
  searched, and earlier items stay open.
- A very long history can need several hundred megabytes of memory for a short
  time.
- In a shallow clone only the downloaded history is searched, which is said once.
- A git folder with more than 50,000 folders, or one that takes over 3 seconds to
  look through, is refused in the same way, and so is one with links to other
  places.
- In a repository with a split index, git itself renews the date of its
  `sharedindex` file when anything reads it. The content stays the same.

Measured on 117 real repositories: a quick scan usually took 0.8 s, nine of ten
took less than 4 s, and the longest 8 s. A full scan usually took 3 s, nine of
ten less than 24 s, and the longest 36 s. No repository was changed.

## Loop mode

`/tech-lead:loop [project-path]` runs **one** iteration of a backlog
executor. All of its memory is on disk, in `<project>/.tech-lead/`, so the
same iteration works when you run it by hand, from `/loop`, or from a
scheduler. Its work happens in an isolated clone of your project, outside
it (see [The work area](#the-work-area)), so your working tree and your
branches are never touched.

### Running it

- **By hand.** `/tech-lead:loop ~/code/my-app`. Without a path, it uses the
  current directory.
- **In a session.** `/loop /tech-lead:loop ~/code/my-app`. The loop paces
  itself. The runner stops when:
  - the backlog is dry (this includes every item waiting on you);
  - the daily budget is spent;
  - the loop is paused;
  - an infrastructure incident happened;
  - the [firing lock](#the-firing-lock) refuses for a reason that needs
    you: an unreadable lock record, an open dispatch of an interrupted
    firing, a child of an earlier firing or another process still running
    in the loop's clone, a process check that could not run, or a lock error
    (see [Troubleshooting](#troubleshooting)).

  A firing that finds the lock busy (another firing holds it or took it
  first, or a holder's liveness could not be read just now) ends without
  writing anything, and the runner tries again at its next wakeup.
- **Scheduled in Claude Code.** Ask Claude to schedule the prompt
  `Run /tech-lead:loop <abs-path>` with `CronCreate`, in a dedicated session
  opened in the project that stays open. The job runs inside that session,
  with its working directory and settings. Jobs are session-only, and
  recurring jobs expire after 30 days, so re-arm them.
- **Scheduled by the OS.** Run
  `cd <abs-path> && CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=3600000 claude -p 'Run /tech-lead:loop <abs-path>'`
  from cron or launchd.
  - **Raise the wait ceiling.** `claude -p` stops background agents and
    exits after 10 minutes of waiting on them, even when an agent is still
    working. A review of a large diff takes longer than that, and the run
    then ends with the work uncommitted. `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=3600000`
    gives them an hour. Do not set it to `0` on a schedule: `0` waits
    without a limit, so one hung agent keeps an unattended session open
    for good. `0` is fine for a run you are watching. The same applies to
    any headless `/tech-lead` run.
  - **Use absolute paths.** cron and launchd run with a minimal PATH, so give
    the absolute path to `claude` (find it with `command -v claude` in a
    login shell), or set `PATH` in the crontab or the plist. launchd has no
    shell, so wrap the command as `/bin/sh -c 'cd <abs-path> && …'`.
  - **Run the first iteration interactively,** with `claude` opened in the
    project folder, and accept the trust dialog. A headless run refuses to
    create the spine. Also, `claude -p` applies the allow rules in the
    project's `.claude/settings.json` only once the folder is trusted.
    Rules in an untracked `.claude/settings.local.json` apply either way.
  - **Allow what one firing runs.** Headless runs can't answer permission
    prompts. The loop needs:
    - git, which the panel's snapshot runs in your project (the loop runs
      git in its clone only through its helper scripts);
    - your verify commands. The delegate runs them in the loop's clone,
      `~/.cache/tech-lead/<key>/clone`; the loop's own verify runs go
      through `node <plugin>/scripts/loop-lock.mjs exec`;
    - your dependency install (for example `npm ci`), through the same
      `exec` wrapper. It runs in the clone on the first write-capable
      firing, and a denial pauses the loop;
    - `shasum` and `xargs`, for the panel's snapshot of the project;
    - `node`, at every level, for the loop's helper scripts in the plugin's
      `scripts/`, and for the Codex companion at L3;
    - file edits in `.tech-lead/` and in the clone. The clone is outside
      the project folder, so add its path (printed by
      `node <plugin>/scripts/loop-review.mjs paths <project>`) to
      `permissions.additionalDirectories` in the project's
      `.claude/settings.json` or `.claude/settings.local.json`;
    - the `Workflow` tool.
- **Not supported:** cloud routines, which cannot see your local tree.

Scheduled firings never ask questions. Anything that needs you goes into
`STATE.md`.

### One iteration

1. **Rehydrate.** Take the project's [firing lock](#the-firing-lock); a
   firing that finds it held exits and writes nothing. Then read
   `LOOP.md`, `STATE.md`, and the recent ledger, and plan the recovery of
   an interrupted firing: its item goes back to the backlog (or to
   `## Done`, when its commit landed, or stays where an interrupted move
   already put it), and work no ledger entry names is recorded.
2. **Gates.** Stop if the loop is paused, if the circuit breaker has tripped
   (too many consecutive failures), or if the daily budget is spent.
3. **Pick.** Give every item that lacks one an id and an origin, then take
   an item you just decided, or the first eligible backlog item. A helper
   plans both as edits; the firing applies them and checks the result
   before it goes on (see [Items in `STATE.md`](#items-in-statemd)).
4. **Classify.** Label the item `mechanical`, `hard`, or `high-stakes`,
   picking the more cautious class when unsure. The triage workflow then
   runs as a second check.
5. **Execute** according to the level and class (see the table below).
   Write-capable work happens in the loop's clone. Preparing it first saves
   anything an interrupted firing left there to a recovery bundle, then
   resets it.
6. **Verify and commit.**
   - Every touched path must be inside `scope:`, which is the scope rail.
   - Every `verify:` command must pass.
   - Only then does the loop commit, in the clone, and write the day's
     delivery bundle for you to fetch.
   - The item moves to `## Done`, which keeps its 20 most recent items:
     an older one goes, as a whole block, only once the ledger records it
     done with the origin the block holds, and never while it holds an
     origin line other than one well-formed `origin:` field (the ledger
     keeps only that one). A
     helper plans this trim as edits; the firing applies them and checks
     the result.
7. **Failure path.** Retry once with the failure excerpt. After a second
   failure, save the task's changes to a recovery bundle, reset the clone,
   and move the item to `## Blocked`.
8. **Report.** Update `## Last run`, append exactly one ledger entry (it
   also records every `## Done` item no earlier entry records, so its id
   and origin outlive `## Done`), close the firing's run records, and
   release the lock.

| Level | `mechanical` | `hard` | `high-stakes` |
|---|---|---|---|
| **L1** (default) | Would-do plan only (`report-only`) | Would-do plan only (`report-only`) | Panel, then waits for your decision |
| **L2** | `fast-worker` executes | Parked as `waiting-level` | Panel, then waits for your decision |
| **L3** | `fast-worker` executes | `deep-reasoner` for analysis; Codex for implementation | Panel, then waits for your decision |

### The spine: `.tech-lead/`

| Path | What it is |
|---|---|
| `LOOP.md` | Configuration (see below) |
| `STATE.md` | Six sections: `## Now`, `## Backlog`, `## Needs decision`, `## Blocked`, `## Done`, `## Last run`. You can edit it directly to reorder, add, or veto items (see [Items in `STATE.md`](#items-in-statemd)) |
| `LEDGER.jsonl` | One JSON line per firing that took the lock and kept it: task, its item id and origin, class, outcome, verify, commits, triage, and panel |
| `briefs/` | Panel and Codex briefs, and commit subjects (gitignored) |

Up to 0.4.x the spine also held `worktree/`, the loop's git worktree, and
`worktree-deps.ok`. 0.5.0 leaves both in place and unused (see
[Upgrading to 0.5.0](#upgrading-to-050)).

The `LOOP.md` defaults:

```yaml
---
pattern: backlog-executor
level: 1                 # 1 report-only | 2 mechanical-only | 3 full execution
paused: false            # any runner must exit immediately when true
max_iterations_per_day: 8
max_consecutive_failures: 2
branch_prefix: tech-lead-loop   # commits land on <prefix>/<YYYY-MM-DD>
base: <default branch>   # each day's branch starts here, or from the newest loop branch not merged into it
triage: shadow           # off | shadow (log the Haiku second check) | gate (apply it, escalate-only)
codex_timeout_min: 45    # an L3 Codex job still running after this many minutes is stopped
verify:
  - <detected verify command, e.g. npm test>
  - <detected verify command, e.g. npm run typecheck>
scope:
  - ./
push: never              # literal; v1 has no other value
---
```

### Items in `STATE.md`

Each item in `STATE.md` is a header line with field lines under it
(`skills/loop/references/loop-templates.md` has every format). To add one,
write it in `## Backlog` where you want it picked, items above it first:

```markdown
- [ ] Add rate limiting to the upload endpoint · class: unclassified
  - origin: human
  - blocked-by: —
  - status: —
  - notes: 10 requests a minute per user; answer 429 with Retry-After
```

- **No id.** The next firing gives each item without an `id:` line a stable
  id (`tl-` and 8 characters), written first under its header, and writes
  `origin: unknown` on an item without an `origin:` line, so
  `origin: human` is optional. Never write an `id:` line yourself: the
  loop mints ids, a value of another shape is refused (`invalid-id`), and
  one id on two items parks both.
- **One title per open item.** Titles are unique among the items in
  `## Now`, `## Backlog` and `## Blocked`, case and spacing aside; the loop
  never renames your items. A title may not start with `P<digits> · ` or
  contain ` · class: ` or ` · attempts: `. `## Done` may hold any title.
- **`blocked-by:` takes an id,** copied from the other item's `id:` line,
  or `—`. The item waits until that item is in `## Done` (or the ledger
  records it done) and no follow-up the loop made from it
  (`origin: loop from <id>`) is still open. The loop never reads a title
  there as an item: it skips the item, and `## Last run` names the
  candidate id to write instead.
- **Field lines** are `- <label>: <value>`, indented two to four spaces.
  Only `notes:` and `decision:` continue on more lines, each indented two
  more spaces than the field's dash. Anything else under an item (a tab, a
  `*` bullet, a capitalized `Notes:`, a bold `**id:**`, a field line
  written at column 0 right below the header) keeps the item from being
  picked until you fix it.
- **Moving or reopening an item:** move its whole block, every field line
  with it, never a copy. To reopen a done item, move its block from
  `## Done` to `## Backlog` and rewrite its header in the Backlog form,
  `- [ ] <title> · class: <class>` (the `- [x]`, the sha and the date
  go), keeping every field line under it. A `- [x]` header left in
  `## Backlog` does not read as an item: the loop keeps every item that
  waits for it waiting, and skips the line (`unparsed-line`) until you
  rewrite it. The loop moves items the same way: it inserts the block at
  its new place first, deletes the old one, then checks the result.
- **Decisions.** When you fill in `**Decision:**` in a `## Needs decision`
  entry, the next firing copies it into the item's `decision:` field, after
  any earlier decision (`<old>; then: <new>`), and deletes the entry.
  Entries are headed `### <id> · <title>`, and the id is what finds the
  item. An older entry headed by its title alone is never released, and
  the open item with that title waits (`legacy-entry`) until you add the
  id to the heading.
- **Line endings.** Keep the file in LF line endings: the loop refuses a
  `STATE.md` that holds a carriage return (`crlf`).

### The firing lock

Every firing that finds a spine takes the project's firing lock before it
reads the spine, and releases it as its last command. Only one firing works
on a project at a time, whichever runner started it.

- **Where it lives.** Outside the project, in
  `~/.cache/tech-lead/<key>/lock`. `<key>` is the project folder's name
  plus a hash of its real path, so every path to the project, symlinks
  included, finds the same lock. A moved project gets a fresh one.
- **A held lock.** A firing that finds the lock held ends at the lock: it
  exits at once and writes nothing, not even a ledger entry. When another
  firing simply holds the lock, the runner tries again later; when the
  lock needs you, the runner stops (see
  [Troubleshooting](#troubleshooting)).
- **A lost lock.** A firing that loses the lock while it runs (your owner
  release, or another firing, took its generation over) stops at once and
  appends no ledger entry either. Ending at the lock and losing the lock
  are the only two ways a firing leaves no ledger entry.
- **Generations.** Each firing gets the next generation number, which is
  also its ledger `iteration`. Numbers only grow, and gaps are normal.
- **Children.** Verify commands and the dependency install run through
  the lock's `exec` wrapper, each in a process group of its own, and every
  Codex job is registered with the lock before it starts. When a firing
  dies, the next one stops its children (it kills their process groups and
  quiesces Codex) and only then takes the lock over. Every acquire stops
  any child still on record first, of the last generation or an earlier
  one. Age alone never frees a lock, and no watchdog process runs.
- **Processes it did not start.** Before it takes over from a firing that
  died or was interrupted, acquire also checks that no process has its
  working directory in the lock's cache folder (`~/.cache/tech-lead/<key>`,
  which holds the loop's clone) or in an old `.tech-lead/worktree`: a
  delegate's leftover command, a dev server, or a shell you opened there.
  Any it finds block the lock until they are gone; it never kills them. In
  the same way, a verify run or a dependency install that leaves a process
  behind (its process group survives, or a process still runs in the
  clone) ends `lingering`, and the loop pauses instead of counting it as a
  pass.
- **Status.** `node <plugin>/scripts/loop-lock.mjs status <project>`
  prints the last generation, its holder and whether it is alive, and every
  child record. It changes nothing.
- **Owner release.** When the lock stays held and you know its firing is
  not running (for example, a firing interrupted in a session that stays
  open while a background agent ran: `"reason": "dispatch-open"`), run
  `node <plugin>/scripts/loop-lock.mjs release <project> --generation <N> --owner`
  in your own terminal. It prints the status, asks you to type `<N>`, and
  releases without stopping anything. Child records that no acquire can
  read (or of a kind it does not know) are listed before the prompt and
  discarded once you confirm; nothing is signalled. Without a terminal it
  refuses and writes nothing. The next firing then stops every child the
  released generation left running (its process groups and Codex jobs)
  before it starts, and waits while any of them cannot be stopped.
- **Limits.** The lock names a process by its pid and start time, as this
  machine sees them.
  - Run every firing of one project from the same machine and the same
    process namespace. A container and its host (or two containers, or two
    machines on a shared home folder) number their processes separately, so
    one cannot tell whether the other's holder is alive and may take the
    lock from a firing that still runs. In practice the two also see the
    project under different paths, and then they use different locks and
    do not exclude each other at all.
  - Between the moment a process is found gone and the next check of its
    process group, the system could give that number to a new process.
    If that process then led a group of its own, a stop meant for the old
    group would signal it. This needs the process numbers to wrap around
    within milliseconds; it is not guarded against.
  - On Linux a process whose main thread has exited while other threads
    still run reads as gone. The processes the lock tracks (Claude Code,
    its own `exec` wrapper, the Codex starter) do not do that.

### The work area

The loop works outside your project, in `~/.cache/tech-lead/<key>/`, where
`<key>` is the project folder's name plus a hash of its real path (the
lock's folder). Delegates and verify commands write inside `clone/`; every
other file there is created and removed by the loop's helper scripts, apart
from the set-aside folders that Troubleshooting has you make.
`node <plugin>/scripts/loop-review.mjs paths <project>` prints the folder,
the clone and the bundle folder.

| Path | What it is |
|---|---|
| `identity.json` | The project this folder belongs to |
| `lock/` | The [firing lock](#the-firing-lock) |
| `clone/` | The loop's clone: a full clone of your project (`git clone --no-local`) where delegates and verify commands work, and the only place the loop branch lives. Its `.git/tech-lead-deps.ok` marks installed dependencies |
| `out/<prefix>/<date>.bundle` | The delivery bundle of a day's loop branch, rewritten after each commit, with `<date>.bundle.json` (its tip and hash). A bundle that is replaced by unrelated history is kept as `<date>.bundle.prev-<stamp>` |
| `run/<N>.json` | The run record of firing `<N>`: what it prepared, committed and saved, so the next firing can recover an interrupted one. Deleted once it is settled and in the ledger |
| `run/refs.json` | The clone's refs as the last firing that deleted run records saw them, with the ignore rules the newest of those records recorded, so the next firing notices a ref changed in between, and lists files left in the clone under those rules, even when no run record is left. Rewritten by each such firing |
| `patches/<sha>.patch` | A recovery bundle: an attempt's work that the loop saved before it reset the clone, with `rules-<sha>.json` (the ignore rules the save used). Nothing prunes them |
| `clone.broken-<stamp>/`, `run.broken-<stamp>/`, `out.broken-<stamp>/` | A clone, run records or delivery bundles you set aside (see [Troubleshooting](#troubleshooting)); delete them once you have kept what you need |

A recovery bundle is a binary `git diff` against the base commit that its
first line names. `git apply` skips that header line, so you can replay a
bundle onto a checkout of its base: `git apply --binary <file>`.

### Reviewing loop work

The loop commits only inside its clone, and never touches your branches.
After each commit it writes the day's branch to a delivery bundle. Review it
from your own terminal: the review commands refuse to run without one, so no
firing can vouch for its own work.

```sh
node <plugin>/scripts/loop-review.mjs fetch <project>                    # all bundles, or --branch <prefix>/<date>
git -C <project> log <base>..tech-lead/<prefix>/<date>                   # what the loop did
git -C <project> diff <base>...tech-lead/<prefix>/<date>
git -C <project> merge tech-lead/<prefix>/<date>                         # keep it (or cherry-pick)
node <plugin>/scripts/loop-review.mjs retire <project> <prefix>/<date>   # reject it
```

- **`fetch`** checks each bundle first: exactly one branch, a tip that the
  ledger records or that your repository already has, every prerequisite a
  commit you already have, `git bundle verify`, and every object
  fsck-checked (the whole bundle is read even when your repository already
  holds its tip). Then it fetches the branch into
  `refs/remotes/tech-lead/<prefix>/<date>`, never forced. Each bundle's
  result is `fetched`, `current` (the ref already names its tip), `retired`
  (its tip is one you retired, so nothing is fetched), or `refused` with
  its reason, which makes the command exit 3. `--trust-unrecorded` accepts
  a tip that the ledger does not name, once you have checked it yourself.
- **`retire`** shows the branch's tip, asks you to type the branch name,
  and records it as `refs/tech-lead/retired/<prefix>/<date>` in your
  repository. The loop never builds on a retired tip again: the next firing
  starts that day's branch afresh. The rejected work stays in the retired
  ref and in its bundle file (a rewritten bundle keeps the old one as
  `.prev-<stamp>`).
  - After a retire, the next `fetch` replaces
    `tech-lead/<prefix>/<date>` with the restarted branch (its result names
    the old tip in `replaced`). Until then that ref still names the
    rejected work: do not merge it.
  - Retiring the same branch again, at its new tip, keeps the earlier
    rejection as `refs/tech-lead/retired/<prefix>/<date>@<sha12>` (the
    result's `kept`): a rejection is never dropped.
  - A retirement stops counting once your base contains its tip (you merged
    the work after all): later work on that branch is fetched again.
- **Never run git inside the clone yourself**, and never pull from it
  directly: the bundle is the way out.
- **The work area lives under `~/.cache`.** Clearing that folder deletes
  the clone, its run records, the recovery bundles, and every delivery
  bundle you have not fetched yet.

### Safety

- **Maturity ladder.** L1 is report-only, L2 is mechanical-only, and L3 is
  full execution.
  - After two consecutive report-only firings, the loop promotes itself once
    from L1 to L2, and records it.
  - Only you can set L3, by editing `level:`.
- **Brakes.**
  - A circuit breaker trips on consecutive failures. It pauses the loop and
    writes an incident.
  - A daily budget counts only work outcomes.
  - `paused: true` is the kill switch.
  - Infrastructure incidents park the item or pause the loop; they never
    retry in a loop.
- **Where commits land.**
  - Work is committed on `<branch_prefix>/<YYYY-MM-DD>` (UTC) inside the
    loop's clone, `~/.cache/tech-lead/<key>/clone`. Your working tree,
    your branches and your `.git` are not touched.
  - After each commit the loop writes the day's branch to a delivery
    bundle in `~/.cache/tech-lead/<key>/out/`, which you fetch (see
    [Reviewing loop work](#reviewing-loop-work)).
  - Each day's branch starts from `base:` in `LOOP.md`, or from the newest
    loop branch not yet merged into it (and not retired by you), never from
    the branch you have checked out.
  - Loop commits use your git identity, carry `Tech-Lead-Item:` (the
    item's id) and `Tech-Lead-Generation:` trailers and no Co-Authored-By
    line. Your project's git hooks do not run
    on them, so put the checks a hook enforces into `verify:`. They are
    never pushed or merged; reviewing and merging the loop branch is up to
    you.
  - **Work is saved before it is reset.** When an attempt fails twice, a
    delegate stops on a judgment call, or a firing is interrupted, the loop
    saves the attempt's changes to a recovery bundle before it resets the
    clone, and names the bundle's sha in `STATE.md`.
  - **Exception:** the one-time bootstrap commits the spine (`LOOP.md`,
    `STATE.md`, `LEDGER.jsonl`) and `.gitignore` on your current branch.
    After that the loop keeps updating those files and never commits them,
    so they show as modified in your tree.
- **Human gates.**
  - High-stakes items and delegate judgment calls stop in
    `## Needs decision`. Answer by filling in the item's `**Decision:**`
    line. Only you write that line: text from delegates and seats is
    flattened to one line and defanged before it lands in `STATE.md`.
  - The next firing copies your decision into the item's `decision:`
    field and moves the item back to the backlog. The item is reclassified
    as `hard`, or as `mechanical` only if the follow-up is fully specified,
    and never as `high-stakes`.
  - To resume: clear a `waiting-infra` status, or set `paused: false`.
- **Triage.** Runs in `shadow` mode by default, which only logs the Haiku
  second check. Switch to `gate`, which applies it (escalate-only), only
  after you have reviewed at least 20 logged rows. Count rows from plugin
  0.6.2 on: the checker is now Haiku 5.5 at effort `high`, and older rows
  came from a different checker.
- **Never.**
  - Push, open PRs, or merge.
  - Write your working tree or `.git` outside `.tech-lead/` (the one-time
    bootstrap aside: its `.gitignore` lines and commit).
  - Run `rm -rf`, `git reset --hard`, or anything with `--force`.
  - Touch files outside `scope:`.
  - Execute a high-stakes decision, or answer a delegate's judgment call
    itself.
  - Create the spine unattended.

The first run on a project bootstraps the spine interactively:

- it detects your verify commands;
- it builds the initial backlog with you, keeping each dependency your
  task sources name as `blocked-by: <the other item's title>` (the waiting
  item is skipped as `title-blocker` until you write the id that
  `## Last run` names as the candidate); a prerequisite titled like an
  empty blocker (`—`, `-`, `--`, `none` or `n/a`, in any case) is first
  renamed with ` (task)` appended, so the blocker still names it;
- it refuses to run on a dirty index.

### Upgrading to 0.5.0

0.5.0 moves the loop's work out of your project, into an isolated clone.

- **Loop commits leave your repository.** Up to 0.4.x the loop committed in
  `.tech-lead/worktree`, which shares your repository's branches. From
  0.5.0 it commits in the clone, and you fetch its work (see
  [Reviewing loop work](#reviewing-loop-work)).
- **The first write-capable firing creates the clone,** and adopts the
  dated loop branches your repository already has (and any you fetched into
  `tech-lead/…`), so a day's branch keeps chaining.
- **The old `.tech-lead/worktree` is left alone.** 0.5.0 never writes,
  resets or removes it; a later release retires it. Uncommitted edits that
  an interrupted 0.4.x firing left there are not carried over: check
  `git -C <project>/.tech-lead/worktree status --ignore-submodules=dirty`
  (which never runs git inside a nested repository), and keep what you need.
- **Dependencies are installed once more,** in the clone. The old
  `.tech-lead/worktree-deps.ok` is no longer read.
- **Headless runs need one more permission:** file edits in the clone (see
  [Running it](#running-it)).
- **Your project's git hooks no longer run on loop commits.** Put their
  checks into `verify:`.
- **Git 2.40 or newer.** The clone reads git attributes only from the base
  (`GIT_ATTR_SOURCE`), so a delegate's `.gitattributes` cannot hide a change
  from a save. An older git pauses the loop with "clone infra"
  (`git-too-old`) instead of saving without that protection.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Workflow ... not found` | Workflows register at session start | Restart the session. Until then, the skills fall back to Agent calls, and loop triage records `no-verdict` |
| `Failed to add marketplace: Marketplace file not found` | The ref you added has no `.claude-plugin/marketplace.json` (commits before the file existed) | Add the latest `main` with `JubaKitiashvili/tech-lead`, without pinning an older ref |
| The marketplace add or clone fails with an auth error | git asks for a credential or a passphrase, and prompts are disabled | Check that `git ls-remote https://github.com/JubaKitiashvili/tech-lead.git` works with no prompt. The repository is public; `gh auth setup-git` fixes a broken credential helper |
| `tech-lead is already at the latest version` | `version` in `plugin.json` was not bumped | See [Releasing a new version](#releasing-a-new-version) |
| `/tech-lead` is unknown after a marketplace install | Another command already uses the bare name | Use `/tech-lead:tech-lead` |
| The panel reports "seat B empty" | Codex is missing, failed, or returned a background job id | Install Codex and run `/codex:setup`. Meanwhile the panel runs with seat A alone |
| A headless loop stalls, exits, or pauses itself | A denied permission, an untrusted folder, `claude` not on cron's PATH, or no spine yet | See [Running it](#running-it): absolute paths, a trusted first run, and the full allow list |
| A headless run ends with "waiting for the reviewer" and nothing committed | `claude -p` stopped a background agent 10 minutes after the last turn (stderr: `Background tasks still running 10m after the last turn`) | Start it with `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=3600000` (an hour), not `0` on a schedule |
| The loop says "backlog dry" while items remain | The items wait on a decision, a level, or infrastructure, or their `blocked-by:` names an item that is not finished (still open, or a follow-up the loop made from it is open), or they are skipped for a problem in their lines. `## Last run` names each skipped item with its reason | Fill in `**Decision:**`, raise `level:`, clear `waiting-infra`, or fix what the reason names (see [Why the loop skips an item](#why-the-loop-skips-an-item)) |
| The loop paused with "item edits": `STATE.md` does not match the planned item edits (`mismatch`) | An edit the firing applied to `STATE.md` did not land as planned, or something else wrote the file at the same time (you, an editor, another tool). `## Last run` names what differs. The firing changed nothing else, and left `## Now` as it was | Check that no firing holds the lock (`node <plugin>/scripts/loop-lock.mjs status <project>`). Each item should appear once: when one sits in two sections, keep the copy in the section it was moving to and delete the other (when one copy is in `## Now` and the two copies are identical, apart from the header form and the line a move writes, such as a `status:` or `recovery:` line, the next firing does that itself; when they differ, it pauses with `now-conflict`). Run `node <plugin>/scripts/loop-items.mjs check <project>` (read-only), fix what its `problems` name, then set `paused: false` |
| The loop paused with "item edits" and `crlf` | `STATE.md` holds a carriage return (Windows line endings, often from an editor or git's `core.autocrlf`), which every item command refuses | Convert the file to LF line endings (for example `perl -pi -e 's/\r//g' <project>/.tech-lead/STATE.md`), then set `paused: false` |
| The loop paused with "item edits" and `bad-sections`, `now-occupied`, `bad-parent`, `bad-input` or `no-item` | `STATE.md` lacks a section or repeats one (`bad-sections`), or the firing found the file other than it left it: `## Now` not empty when it picked, the item it worked on gone or doubled. The detail names it | Restore the six sections (`skills/loop/references/loop-templates.md`), make sure each item appears once, then set `paused: false` |
| The loop paused with "item edits" and `now-conflict` | An interrupted firing left the item in `## Now` and its id on another item too, but the two are not one item caught halfway through a move: their title, notes or decision differ (you edited one), or their `blocked-by:`, `decided:` or `no-change-ok:` lines or origin lines do (a prerequisite you added to one copy included), or any other line under the header does (a field line you added or changed), `## Now` holds a second item, or more than two items (or an id line that does not read as an item) carry the id. The loop deletes neither copy. `## Last run` names the id, the reasons and every copy's section and line | Check that no firing holds the lock (`node <plugin>/scripts/loop-lock.mjs status <project>`). Keep the copy that holds what you want done and delete every other block that carries the id (every line of it). A copy you keep in `## Now` goes back to the top of `## Backlog` at the next firing. Run `node <plugin>/scripts/loop-items.mjs check <project>` (read-only), then set `paused: false` |
| The loop paused with "item edits" and an error (`"state": "error"`) | The item helper could not read what it needs: `LOOP.md`'s `level:` is not 1, 2 or 3 (`bad-level`), `LOOP.md` is missing (`no-loop-md`), `STATE.md` or `LOOP.md` is not UTF-8 (`bad-encoding`), `LEDGER.jsonl` cannot be read (`ledger: ...`), or a planned edit found no anchor in `STATE.md` (`edit-anchor`, for example a file whose last line has no newline). The detail names it | Fix what the detail names (a `level:` of 1, 2 or 3, the file saved as UTF-8, a readable ledger, a newline at the end of `STATE.md`), then set `paused: false` |
| A firing ends at once and writes nothing, not even a ledger entry, and the loop goes on | The project's [firing lock](#the-firing-lock) is busy: another firing holds it (`holder-live`) or took it first (`race`), or a holder's liveness could not be read just now (`holder-unknown`) | Nothing: a live holder finishes on its own, and a later firing takes the lock. If it keeps happening, run `node <plugin>/scripts/loop-lock.mjs status <project>`: a holder that stays alive without running a firing (an interrupted turn in a session that stays open) needs the owner release |
| A firing ends at once, writes nothing, and the runner stops | The lock needs you: an unreadable lock record (`corrupt`), a dispatch of an interrupted firing in this session still on record (`dispatch-open`), or a lock error (the printed `detail`, for example no holder process) | Run `node <plugin>/scripts/loop-lock.mjs status <project>`. If the firing that holds the lock is not running, use the owner release |
| The runner stops with `child-live` | A child of an earlier firing could not be stopped (`alive`), or a process has its working directory inside the lock's cache folder (which holds the loop's clone) or an old `.tech-lead/worktree` (`procs`): a delegate's leftover command, a dev server, or a shell you opened there. The lock waits until they are gone, and never kills a process it cannot prove is its own | End the listed processes yourself, or move your shells out of the clone, then run the loop again |
| The runner stops with `sweep-unknown` | The check for processes in the loop's clone and the lock's cache folder could not run: `ps` or `lsof` (macOS) or `/proc` (Linux) failed or was denied | Make sure the runner can run `ps` and `lsof` (or read `/proc`), then run the loop again |
| The lock fails with `not-toplevel` | `.tech-lead/` sits in a subdirectory of a git repository, and the loop runs only at a repository's top level | Move the spine (`.tech-lead/`) to the repository's top level, and run the loop with that path |
| The loop paused with "exec lingering", or "clone deps" with a lingering incident | A verify run or the dependency install left a process running: its process group survived, or a process still has its working directory in the loop's clone (named in `## Last run`) | End those processes, then set `paused: false` |
| The loop paused with "codex not quiet" | A Codex process may still be writing into the loop's clone (after a timeout, a failure, or an interrupted firing) | Run `node <plugin>/scripts/loop-codex.mjs quiesce --cwd <clone>`, with the clone path from the incident (or from `node <plugin>/scripts/loop-review.mjs paths <project>`) and the plugin folder this skill runs from; once it prints `"quiet": true`, set `paused: false`. `/codex:status` cannot see the clone's jobs |
| The loop paused with "clone busy" | A process has its working directory in the loop's clone (named in `## Last run`). The loop never kills it | End it, or move your shell out of the clone, then set `paused: false` |
| The loop paused with "clone invalid" or "clone tampered", or the recovery planner reports `clone-invalid` or `unknown-tip` | The clone is damaged, or something outside the loop changed it (a config key, a ref, a detached HEAD, a git storage path such as `.git/objects` replaced by a symbolic link, or HEAD moved off the base of an attempt the loop saved; named in `## Last run`). The same pause (or "save failed", or a reset incident, when the save or the reset meets it) comes when the clone itself or a folder of the work area (`patches/`, `run/`, `out/` or one below it) is a symbolic link. The detail then reads `clone-invalid: <path> is a symlink, not a directory in <work area>` (from `prepare`, `deps`, `check`, `bundle`, the save and the reset; `<path>` is the folder); for the clone itself, `check` and the save say `the clone root is not a real directory (a symlink)`, and the recovery planner `clone-invalid: <work area>/clone is not a directory (a symlink)`. A linked `patches/` behind which a run record names a recovery bundle reaches the recovery planner first, as `tampered` (the "recovery planner" row) | For a symbolic-link folder of the work area other than `clone`, check that no firing holds the lock (`node <plugin>/scripts/loop-lock.mjs status <project>`), then replace the link with a real folder holding a copy of everything behind it (recovery bundles, `rules-*.json` sidecars, run records and `run/refs.json`, delivery bundles and their `.json` sidecars), with `<path>` the folder the detail names: `mkdir <path>.copy && cp -pR <path>/. <path>.copy/ && mv <path> <path>.link-<stamp> && mv <path>.copy <path>`. What the link pointed to stays as it was. Never only move the link away: a run record would then name a recovery bundle that is gone, which the recovery planner reports as `tampered` before any firing can make the folder again, and without `run/refs.json` a same-day run can reset a loop commit nobody vetted. If the link points nowhere any more, its files are lost: move it away with `mv <path> <path>.link-<stamp>`, and follow the row for what the next firing reports (a lost recovery bundle: the "recovery planner" row). When that folder was `run/`, also set the clone aside (below), since nothing reports the lost `run/refs.json`. Then set `paused: false`. Otherwise (a symbolic-link `clone` included), set the clone aside. Check that no firing holds the lock (`node <plugin>/scripts/loop-lock.mjs status <project>`), fetch what the loop delivered (`node <plugin>/scripts/loop-review.mjs fetch <project>`), move the clone away with `mv <work area>/clone <work area>/clone.broken-<stamp>`, and set `paused: false`. The next firing makes a fresh clone; the old one keeps any uncommitted work |
| The loop paused with "clone save-failed", "save failed" or "clone unsavable" | Work in the clone could not be saved to a recovery bundle, so nothing was reset: a special or unreadable file, a nested repository, a submodule (gitlink) changed or removed, a bundle over 512 MiB (`too-large`; the biggest file is in `largest`), or HEAD no longer at the attempt's base (`head-moved`). The paths are in `## Last run` | When the detail names the clone or a folder of the work area as a symlink, follow the "clone invalid" row instead. Otherwise check that no firing holds the lock (`node <plugin>/scripts/loop-lock.mjs status <project>`), and move the named paths out of the clone with plain `mv` (keep them if you need them). For a path whose reason is `gitlink` (a submodule), move out whatever stands there, then put back an empty folder with `mkdir <work area>/clone/<path>`. For `too-large`, move out the `largest` path, or set the clone aside (the "clone invalid" row). For `head-moved`, move nothing: the next firing rewinds a commit made on top of the base, and the recovery planner reports `unknown-tip` for any other HEAD (then set the clone aside). Then set `paused: false` |
| The loop paused with "clone index-only" | The clone's index holds staged content found nowhere else (not in its files, the base, or any loop commit). The loop never discards it | Look at it with `node <plugin>/scripts/loop-clone.mjs git <project> -- diff --cached` (read-only) and keep what you need (`… -- show :<path>`). Then set the clone aside (the "clone invalid" row): moving files does not empty the index |
| The loop paused with "recovery planner" or "run record corrupt" (`tampered`, `corrupt`, `record-from-the-future` or `bundle-check`) | A run record in the work area does not read, names a generation newer than the firing, or points at a recovery bundle that is missing or changed; or a delivery bundle or its sidecar could not be read (`bundle-check: <branch>: …`, for example a permission or disk error). Named in the incident; the item the firing held is back at the top of `## Backlog` | Check that no firing holds the lock (`node <plugin>/scripts/loop-lock.mjs status <project>`) and fetch what the loop delivered (`node <plugin>/scripts/loop-review.mjs fetch <project>`). For `corrupt` or `record-from-the-future`, move the named run record into `<work area>/run.broken-<stamp>/`. For `tampered` whose detail ends with `(<work area>/patches is a symlink, not a directory)`, the bundle is not damaged: move no run record, and replace the link with a real folder as the "clone invalid" row says. For any other `tampered`, the incident names the recovery bundle: find the run record that names its sha with `grep -l <sha> <work area>/run/*.json` and move that record the same way. If it was the newest record, the next firing may pause with "clone tampered", which the "clone invalid" row's set-aside fixes (you may also set the clone aside right away). Never move `run/refs.json`: it is the check that notices a ref changed in the clone. For `bundle-check`, make the named file under `<work area>/out/` readable again, or move the bundle and its `.json` sidecar into `<work area>/out.broken-<stamp>/` (the next firing writes the bundle again). Then set `paused: false`. In `STATE.md`, replace any `recovery:` sha that names a bundle you moved or lost with `none` |
| The loop paused with "clone deps-dirty" | The dependency install changed files git does not ignore, for example a rewritten lockfile (named in `## Last run`) | Make the install leave tracked files alone (`npm ci`, not `npm install`), or ignore what it writes, then set `paused: false`. The next firing saves those files to a recovery bundle and resets them |
| The loop paused with "work changed" | The clone's files changed between the loop's last check and its commit. The loop saved the work to a recovery bundle (its sha is on the item) and reset the clone | Find what wrote into the clone, then set `paused: false` |
| The loop paused with "clone infra" and the incident names `git-too-old` | The loop needs a git that honours `GIT_ATTR_SOURCE` (git 2.40 or newer) to read attributes only from the base, so a delegate's `.gitattributes` cannot hide a change; this git does not | Upgrade git (check `git --version` on the runner's `PATH`), then set `paused: false` |
| The loop paused with "clone infra" naming files the switch to the day's branch would overwrite | The new day's branch tracks a path where the clone holds a file its ignore rules ignore (for example output the base now commits). The loop never overwrites it | Check that no firing holds the lock (`node <plugin>/scripts/loop-lock.mjs status <project>`), move the named files out of the clone with plain `mv` (keep them if you need them), then set `paused: false` |
| The loop paused with "clone unsafe-config", or "clone infra" or "save failed" naming `unsafe-config` | A filter or merge driver in your git config has a name the loop cannot switch off on its command line (it holds `=`, a line break, or bytes that are not UTF-8), so a git run in the clone could start that driver's program | Rename that `filter.<name>` or `merge.<name>` section of your git config, then set `paused: false` |
| The loop paused with "clone excludes-file" (`excludes-file-in-work-area`) | Your `core.excludesFile` lies inside the project or the loop's work area, where a delegate could edit the rules that keep a file out of a save | Move the file elsewhere (for example `~/.config/git/ignore`), point `core.excludesFile` at it, then set `paused: false` |
| Each firing's `## Last run` notes a clean-clone bundle of the same tool cache (for example `.pytest_cache`), and `close` keeps a record as `hidden` | A verify command creates a folder that ignores itself (its own `*` `.gitignore`), and your base `.gitignore` does not list it. The loop cannot tell that from a delegate hiding a file, so it saves and removes the folder each time | Add the folder to the `.gitignore` of your base branch |
| The loop paused with "clone infra", "clone error" or "no base" | A git failure, a shallow repository, no git identity in your repository, a first clone that took longer than 540 s, or a base the loop cannot find (named in `## Last run`) | Fix the named cause (for example `git config user.name` and `user.email`, `git fetch --unshallow`, or `base:` in `LOOP.md`), then set `paused: false` |

### Why the loop skips an item

Each firing writes the items it skipped to `## Last run`, as
"skipped <id> <title>: <reason> (<detail>)", and the problems it found in
`STATE.md` the same way. A skipped item stays where it is until you fix it.
See [Items in `STATE.md`](#items-in-statemd) for the format.

| Reason | What it means | Fix |
|---|---|---|
| `no-id` | The item has no `id:` line yet. The firing gives it one before it picks, so this means that step reported a problem | Look for the problem `## Last run` names first |
| `invalid-id` | The `id:` value is not a loop id (`tl-` and 8 characters; an empty value or `—` included), or the item has two `id:` lines. The loop never writes over it | Never delete a valid id: other items' `blocked-by:` and `origin: loop from` lines and `## Needs decision` headings name it, and a fresh id would cut those links. When the two `id:` lines carry the same id, delete only one of them. When they carry two ids, or the value is a damaged id, keep or restore the id that other lines name (in `STATE.md` or `LEDGER.jsonl`). Delete the `id:` line, so the next firing gives the item a fresh id, only when no other line names its id |
| `duplicate-id` | Two items carry the same id, in any sections (`## Done` included), or an `id:` line elsewhere names it too (in a block the loop cannot read, or under a `##` section that is not one of the six), so a blocker or a decision could mean either. Every carrier is skipped | Keep the id on the item it belongs to and delete the `id:` line of the copy (the next firing gives it its own id). To reopen a done item, move its block back, never copy it, and rewrite its header as `- [ ] <title> · class: <class>` |
| `duplicate-title` | Two open items have the same title, case and spacing aside. Both are skipped, and the detail names their ids | Rename one of them |
| `ambiguous-title` | The title is empty, starts with `P<digits> · `, or contains ` · class: ` or ` · attempts: `, so it would not survive a move to another section | Reword the title |
| `malformed-field` | A line under the item is not a field line: a tab indent, a `*` or `+` bullet, a capitalized label, markup around the label (`- **id:**`), a label without its colon (`- id tl-…`), a line under a one-line field, a line before the first field, or a field line at column 0 right below the item (an outdented `- blocked-by:`). The detail names the line | Rewrite it as `- <label>: <value>`, indented two to four spaces, or move the text into `notes:` |
| `duplicate-field` | A field appears twice (two `status:` or two `notes:` lines, for example) | Merge them into one line |
| `invalid-origin` | `origin:` is not `bootstrap`, `human`, `unknown` or `loop from <id>`. Any id in the value still counts as the item's parent | Fix the value, keeping the parent id of a `loop from` line |
| `origin-cycle` | The `loop from` links of some items lead in a circle | Fix the `origin:` lines of the items the detail names |
| `title-blocker` | `blocked-by:` holds a title, or anything else that is not one id. The detail names the candidate id (the one open item with that title, or else the one `## Done` item), and says "an analysis item; its follow-up may still be open" when that is a done analysis | Write the id instead (or `—`). For an analysis item, check whether the item waits for its follow-up, and use the follow-up's id if so |
| `unknown-blocker` | `blocked-by:` holds an id that no item and no ledger entry carries | Fix the id, or write `—` |
| `self-blocker` | `blocked-by:` holds the item's own id | Write the id of the item it waits for, or `—` |
| `blocked` | The item it waits for is not finished: it is still open, or an item the loop made from it (`origin: loop from <id>`, or further down that chain) is open, other than the waiting item itself and the items made from it. An `id:` or `origin:` line under a `##` section that is not one of the six, or under a `- [ ]` line in `## Done`, counts as open | Nothing: the item is picked once those are done. Write `—` to stop the wait. Move a stray `id:` line out of a section of your own, and reopen an unticked `## Done` item by moving its block to `## Backlog` |
| `status` | `status:` is `waiting-decision` or `waiting-infra`, or `waiting-level` while `level:` does not allow the item's class yet | Fill in its `**Decision:**`, clear `waiting-infra`, or raise `level:` |
| `unparsed-line` | A line at column 0 in `## Now`, `## Backlog`, `## Blocked` or `## Done` that is no item header in that section's form (`- [x]` outside `## Done`, a `*` bullet, plain text) | Rewrite it as an item, or delete it |
| `legacy-entry` | A `## Needs decision` heading is not `### <id> · <title>` (an entry written before items had ids). Its decision is not released; the detail names the candidate id. The open item whose title the heading names is skipped too, so it never runs without that decision; its detail names the heading's line | Rewrite the heading as `### <id> · <title>`, with the item's id |
| `orphan-entry` | A decided entry names an id that no item carries. The loop keeps the entry and does not recreate the item | Rewrite the heading with the id of the item the decision is for (the next firing releases it), or delete the entry |
| `entry-item-done` | A decided entry names an item that is in `## Done` | Reopen the item (move its whole block back to `## Backlog`, its header rewritten as `- [ ] <title> · class: <class>`), or delete the entry |
| `ambiguous-decision` | The entry has two `**Decision:**` lines | Keep one |
| `ambiguous-carrier` | A decided entry names an id that more than one block carries, or that a line which does not read as that item carries (an `id:` line of a block the loop cannot read, a capitalized `ID:`), so the decision could be meant for either. The loop keeps the entry and writes the decision into no copy | Keep the id on the item the decision is for: delete the other copy, or fix its id line (the next firing releases the decision) |

## Releasing a new version

1. Bump `version` in `.claude-plugin/plugin.json`. Leave it out of
   `marketplace.json`, because `plugin.json` wins.
   Add the version's entry at the top of `CHANGELOG.md`; the checks fail
   without it. That file also says what counts as a breaking change.
2. Run the repository checks and the unit tests; both must pass:

   ```sh
   node scripts/check.mjs
   node --test "tests/**/*.test.mjs"
   ```

   Quote the glob: `node --test tests/` does not run the suite on Node 22.

   Among the repository checks, two guard the skill files themselves:
   - a skill `description` may not hold an XML-like tag such as
     `<project-path>`; write a placeholder as `[project-path]`;
   - a `SKILL.md` may not grow past its ceiling: 20,000 characters by
     default, and a fixed number for `SKILL.md` and `skills/loop/SKILL.md`,
     which are already larger. The ceilings are in
     `scripts/checks/repo.mjs`. Lower one when its file shrinks; raising one
     is a reviewed edit.
3. Grade every skill with
   [SkillEvaluator](https://github.com/NVIDIA/SkillEvaluator) 1.5.0. Each
   one must reach grade A (90 or more):

   ```sh
   pip install skillevaluator==1.5.0
   for skill in . skills/quick skills/loop skills/panel skills/research skills/media skills/doctor; do
     skillevaluator quality-check "$skill" --min-score 90 -r cli -o /tmp/skill-reports
   done
   ```

   This is a static check: it needs no model and no API key. It grades how
   a skill file is written (frontmatter, sections, size), not how Claude
   behaves with it. Behaviour is measured by the cases in `evals/`. The
   score takes the skill's name from its folder, so the root skill scores
   lower in a checkout whose folder has a very short name.
4. Validate the marketplace file and the manifest:

   ```sh
   claude plugin validate --strict .
   claude plugin validate --strict .claude-plugin/plugin.json
   ```

5. Commit and push. CI (`.github/workflows/ci.yml`) runs the repository
   checks, the skill grades and the unit tests on Ubuntu and macOS for
   every pull request and every push to `main`. Optionally, tag the release
   with `claude plugin tag --push`, which creates `tech-lead--v<version>`
   and refuses to run on a dirty tree.
6. Users update:
   - marketplace install: `claude plugin update tech-lead@tech-lead`;
   - clone: `git pull`.

   Either way, they then restart the session.

## Repository layout

```
.claude-plugin/
  plugin.json          manifest: name, version, skill paths
  marketplace.json     makes the repo installable as tech-lead@tech-lead
CHANGELOG.md           one entry per version, and what counts as a breaking change
SKILL.md               /tech-lead: orchestration, bench, models and effort, Workflow mode
agents/
  fast-worker.md       Sonnet, effort high; mechanical execution
  deep-reasoner.md     Opus, effort xhigh, read-only; independent analysis
  triage.md            Haiku, Read-only; loop triage via its workflow
skills/
  quick/               /tech-lead:quick, the draft-PR lane
  panel/               /tech-lead:panel
  research/            /tech-lead:research
  media/               /tech-lead:media
  doctor/              /tech-lead:doctor, the health check of a project
  loop/                /tech-lead:loop, plus references/ (bootstrap, spine templates, clone contract,
                       recovery actions, pick rules, level 3, high-stakes, failure path)
workflows/
  panel.js     tech-lead:panel-seats     (named apart from the /tech-lead:panel skill)
  fanout.js    tech-lead:fanout
  research.js  tech-lead:research-lanes  (named apart from the /tech-lead:research skill)
  triage.js    tech-lead:triage
references/
  briefing-template.md   the brief every delegate gets
  panel-protocol.md      seats, independence, empty seats, follow-ups
  codex-review.md        Codex as the main reviewer: when, the call, the report
  large-goal.md          the plan file and the dispatch rules, read when work is delegated
  fable-lead.md          what changes when Fable 5.2 leads
  plan-graph.md          the plan file: format, commands, resuming a run
  fanout.md              what to do with each fan-out result
  decision-contracts.md  the reflex rules and JSON contracts
  models-and-effort.md   sources, measurements and history behind the model rules
  model-facts.md         each outside fact with its source and the day it was read
templates/
  rules-tech-lead.md     the optional always-on routing rule
  codex-config.toml      the recommended Codex model and effort
hooks/hooks.json         the model-switch and resume notices, and the doctor's reminder
hooks/register.js        shows that reminder in an Orca chat
scripts/
  check.mjs              repository checks (node scripts/check.mjs)
  lib/, checks/          loader, stub Workflow runtime, the loop's shared helpers, and the check modules
  loop-*.mjs             helpers the loop runs (text neutralizer, start point, Codex job, firing lock, recovery planner, clone)
  reflex-bundle.mjs      recovery bundles: save the clone's work, then reset it
  codex-review.mjs       one read-only Codex review with a time limit
  doctor.mjs             the scan behind /tech-lead:doctor; its checks are in lib/doctor/
  gemini-media.mjs       runs agy, yt-dlp and ffmpeg for /tech-lead:media
  loop-review.mjs        your review of loop work: fetch and retire (your terminal only; no skill runs it)
tests/                   unit tests (node --test "tests/**/*.test.mjs"; claude plugin test . for hooks/register.js)
evals/                   behaviour cases for `claude plugin eval` (real model calls; see evals/README.md)
live-evals/              one real loop firing in a scratch repository, graded from disk (paid; see live-evals/README.md)
.github/workflows/
  ci.yml                 repository checks, skill grades, unit tests
docs/superpowers/        design specs and implementation plans
```

## Credits

- The reflex layer borrows the typed-decision pattern of TypeSafe's
  [Jev](https://docs.typesafe.ai) and the open-source
  [Laya](https://github.com/NandhaKishorM/laya), along with their
  ecosystem's asymmetric routing and shadow mode. It has no dependency on
  either: a JSON-schema `agent()` call is the typed decision primitive.
- The loop methodology draws on
  [loop-engineering](https://github.com/cobusgreyling/loop-engineering).

## License

MIT. See [LICENSE](LICENSE).
