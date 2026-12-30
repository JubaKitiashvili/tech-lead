# `/tech-lead:doctor`: design

Status: approved by the owner on 2026-12-24. Nothing is built yet.
Target release: 1.2.0, after the core update
(`2026-12-24-core-update-design.md`, 1.1.0).

Draft 2 follows a review of all Claude Code features, the plugin and outside
tools (2026-12-24), and one owner decision: **call what exists, build only
what does not.**

## Intent

The owner works on many projects at once and forgets to run health checks.
Claude Code has good checks, but each must be remembered, and none looks at
the project's migrations, dependencies, saved secrets or unpushed work.

The doctor is a conductor. It finds out cheaply what a project needs, reminds
the owner by itself, and calls the right existing skill at the right moment.

## Goals

1. The owner learns about an important problem without remembering to ask.
2. One command gives one short, ranked list for a project, with the next step
   for each item.
3. One command shows all projects on one screen.
4. Existing Claude Code skills do the deep work.
5. Few false alarms. Measured, see Acceptance.

## Non-goals

- A security review of the code, a code quality score, a Claude Code setup
  check, production monitoring. The first three exist and are called.
- Replacing Claude Code's own warnings (failed or repeated MCP servers,
  project settings that skip permissions).

## Anti-goals (a failure even if it works)

- It becomes noise and the owner stops reading it.
- It slows down the start of a session.
- It changes a database, a secret, a permission or git history by itself.
- It prints or stores a secret value.
- It says "OK" for something it could not check.
- It starts a long or costly scan without a yes.

## Approaches

**A. Command only.** It will be forgotten, like `/doctor`.

**B. Command, plus a free background check and a short reminder.** The part
that runs by itself is a script: no model, no network, no project code.

**C. Scheduled model runs.** Costs tokens every time. The kinds that run
without the Mac (cloud tasks, GitHub Actions) cannot see uncommitted work,
local MCP servers or saved local settings, which is what matters most here.

**Pick: B.** Checked and set aside with C: Desktop tasks, `/loop`, channels,
phone notifications. If wanted later, the same script can run weekly from
`launchd` with a macOS notification, still without tokens.

## Who does what

| Situation found | Doctor calls | How |
|---|---|---|
| The branch changes auth, payment, permission or secret code | `/security-review` | Can start it. Needs `origin/HEAD`; if missing, gives the one-line fix |
| No deep security scan yet, or many commits since the last | Claude Security plugin, whole repository | Asks first: it runs many agents. Not installed: shows the install command once |
| A finished diff with no review | Codex where its CLI is installed, otherwise `/code-review` (`references/codex-review.md`) | Can start it |
| Instruction files are stale, contradictory or too long | `/claude-api prompt-audit` | Can start it, after a yes |
| Retired Claude model ids in code | `/claude-api migrate` | Can start it |
| `REVIEW.md` exists and was never measured, in a repository with enough past fixes | `/eval-builder` | Asks first: every run costs money and needs its own yes. Never more than "when convenient" |
| Code calls Claude and the repository has no eval | `/claude-api build-eval` | Asks first: it needs the owner's yes on the inputs and on the grading. Never more than "when convenient" |
| No `CLAUDE.md` | `/init` | Can start it |
| Many permission prompts | `/fewer-permission-prompts` | Can start it |
| Claude setup: unused skills, slow hooks, settings errors | `/doctor`, `/skill-doctor` | Only the owner can type these: prints the command, at most every 30 days |
| A small fix | `/tech-lead:quick` | Needs a clean tree and a remote |
| A migration, security fix or big upgrade | `/tech-lead` or `:panel` | High stakes |

**Built here, because nothing covers it:** the reminder; the all-projects
view; saved secrets in places other tools skip; migration state; work that
exists on one disk; framework support status; the same service connected
twice by different routes; choosing which skill to call; one report.

## How it works

### 1. Reminder and quick check: automatic

A plugin-level `hooks/hooks.json` registers one synchronous `SessionStart`
hook, matcher `startup|resume|clear` (most terminal sessions are resumed).
It exits 0 in every case, has a 5-second `timeout`, and:

- **Reminds:** reads the saved state and gives at most one line. Target under
  100 ms.
- **Refreshes:** if the machine's last quick scan is older than 24 hours,
  starts it detached, with output closed (`stdio: 'ignore'`, `unref`); left
  open, it holds the session start for up to 10 seconds. The scan goes
  through all known repositories one after another, under a lock and a total
  time budget.

The quick scan reads files and git only. Git calls run with
`GIT_OPTIONAL_LOCKS=0`, a timeout, and hooks, fsmonitor and
clean/smudge/process filters switched off, so a repository cannot run code
through them. That makes it safe in folders Claude Code has not marked as
trusted. Orca never asks for trust, so a trust rule would have silenced many
checkouts.

A line is due when:

- an **urgent** finding is open that a full check confirmed;
- the quick scan found a new possible urgent item, worded "1 to look at",
  until the next full check;
- the project had a commit in the last 30 days and its last full check is
  over 30 days old, or it never had one;
- another project has an urgent item: one short addition, its own limit.

The urgent line at most once every 8 hours, the full check that is due once every
7 days, other projects once every 24 hours (changed in stage 2: every 8 hours
would have repeated the same advice all day). `TECH_LEAD_DOCTOR=off` turns the hook off
for evals, loop firings and nested runs; plugin hooks do load in evals.

#### Where the line appears

Most of the owner's sessions start from Orca, so this decides whether
approach B works.

| Surface | Channel | State |
|---|---|---|
| Terminal, Orca's terminal tabs | `systemMessage` | Tested: shown |
| Orca chat | `systemMessage` | Orca hides it |
| Orca chat | A small mod that answers its own command: text in the chat, no model turn, not sent to Claude | Tested in the data stream; not yet seen on screen |
| Orca | Status bar item from a small Orca plugin | Documented, not tested |
| Orca chat | `additionalContext`, stated as a fact Claude may mention | Last resort: costs tokens, can influence the session |

Step 0 tests these in this order and takes the first that works. Orca chat is
recognised by `ORCA_STRUCTURED_SESSION`; child processes inherit it, which is
why the off switch is required.

### 2. Full check: `/tech-lead:doctor`

1. The scanner runs every check that fits the stack and returns JSON that
   holds all the evidence needed. Checks run in parallel, with timeouts.
2. The session checks every urgent finding and dismisses or downgrades what
   does not hold, with a reason that is saved. For a secret it works from a
   masked excerpt and never opens the line, which would put the value in the
   transcript.
3. It prints the report, with the skill it proposes to call, and stops.
4. The owner picks. It then calls the skill or makes the fix.

`skills/doctor/SKILL.md` sets `disallowed-tools: Agent Workflow`: a health
check never fans out by itself, also with ultracode on. The limit ends with
the turn, so the chosen fix can still go to `/tech-lead`.

| Command | Does |
|---|---|
| `/tech-lead:doctor` | Full check of the current project |
| `/tech-lead:doctor <group>` | `security`, `connections`, `instructions`, `database`, `versions` or `work` |
| `/tech-lead:doctor all` | One line per known repository, worst first |
| `/tech-lead:doctor fix` | Proposes fixes from the last report |
| `/tech-lead:doctor snooze <id> <days>` / `accept <id> <reason>` | Hides a finding |
| `/tech-lead:doctor off` / `on` | Reminder off or on: this project, or `all` |

Known repositories: the project lists of every Claude profile plus the
doctor's own state, resolved to repositories that still exist.

### 3. State

`~/.local/state/tech-lead/doctor/`, mode 0600: one file per repository, named
by a hash of the git common directory, and one file for the machine (user MCP
servers, plugins, skills, hints shown), so a machine-wide item is reported
and accepted once. Not under `~/.cache`, which cleaners empty. Nothing is
written into a project.

It holds times, finding ids, paths, rule names, last seen visibility, and
each finding's status (open, confirmed, dismissed, snoozed, accepted) with
reason and date. Never a secret value.

A finding id is check plus path plus rule. A secret also gets a hexadecimal
keyed hash of its value, made with a random key kept in this folder. A
scanner's own fingerprint contains the line number, so an unrelated edit
would bring back every accepted item. A dismissed or accepted finding returns
when its evidence changes. An urgent one can be snoozed for at most 14 days.

## What it checks

**Quick** runs by itself. **Full** runs with the command. **Ask** needs a yes
each time. The builder marks every check with three facts: runs project code,
needs network, needs a database. A check that runs project code uses only the
copy already in `node_modules`, never a download, and needs **Ask** or a
folder Claude Code trusts.

### Security

| Check | When |
|---|---|
| Secrets saved in Claude permission rules (`settings.local.json`) | Quick |
| Env files and private keys tracked by git, judged by content | Quick |
| A secret-shaped name behind `EXPO_PUBLIC_`, `NEXT_PUBLIC_`, `VITE_` | Quick |
| Literal tokens in MCP config; `npx`/`uvx` servers without an exact version | Quick |
| What the repository can run on this Mac by itself: committed hooks, `env`, helper commands, plugins in `.claude/skills` | Quick |
| GitHub Actions: PR-head checkout under `pull_request_target`, event text inside `run:`, write-all, third-party actions without a commit pin (skipped when `actions.lock` exists) | Quick |
| Supabase tables created without row-level security, "from the files, not confirmed on the database" | Quick |
| Secrets in current files, ignored `.claude/` files included, and in history | Full |
| Vulnerable packages (`npm`, `pnpm`; `uv` if usable) | Full |
| GitHub: visibility, branch protection, open alerts | Full |
| Days and commits since the last Claude Security scan | Full |

Notes from the trials:

- An ordinary `gitleaks` run is not reliable on permission rules, so that
  check has its own patterns and reads the rules one by one.
- `gitleaks` output is read through a pipe, hashed in memory, and masked
  before anything is printed, logged or saved.
- A project can hide its own secrets with `.gitleaks.toml`,
  `.gitleaksignore` or a comment. The scan uses our config, ignores those,
  and reports how many items the project hides.
- One generic rule can give nearly all the hits in a repository: hits are
  grouped by file and rule.

Where a secret is decides its class:

| Place | Class |
|---|---|
| Public repository, or shipped to clients | Urgent |
| Private repository, visibility unknown, or a saved permission rule | Important |
| Never left this machine | When convenient, and said so |
| Test data, known public client files (Firebase) | One collapsed line |

A vulnerable package that the project names itself is one item; all that
other packages bring in are ONE item per lockfile and importer, and malware is
always an item of its own. The worst severity decides: low or moderate is
**convenient**; high, critical or unknown is **important**. It is **urgent** only
when it is known malware or the session confirms the code is reachable at
runtime. Development-only ones are
collapsed.

### Connections

Full, for the current project, through `claude mcp list --json` (undocumented:
falls back to text, else NOT CHECKED). This starts the approved local servers,
so it is never part of the quick scan; `all` reads config files only.

It relays failed and logged-out servers, and adds: the same service connected
by two routes, a server whose command is not installed, a plugin that fails
to load, and one missing server the stack clearly suggests. It proposes
disabling a duplicate, never `claude mcp remove`, which also deletes its
settings and login.

### Instructions

Cheap facts only: no `CLAUDE.md`; a named path that does not exist; the same
skill installed twice (links resolved); an outdated tech-lead rule file; the
installed tech-lead is not on `main`. Judgement goes to `prompt-audit`.

### Database migrations

Prisma up to 7, Drizzle 0.x, Supabase. The version is detected; Prisma 8 and
Drizzle v1 changed the layout and are reported as NOT CHECKED by name, like
Alembic, until a stage adds them.

| Check | When |
|---|---|
| Schema changed after the newest migration; migration not committed; two with one number; a committed one edited later; destructive SQL not yet on the main branch | Quick |
| Pending migrations and drift against a database | Ask, naming the target first |

It never applies, resets or repairs a migration.

### Versions

Out of support, by dated rows with a source, only where a vendor or
endoflife.date gives a date. Expo and Prisma give none: "two or more majors
behind", worded "old". Two lockfiles. Retired AI model ids. For Expo,
`expo-doctor` runs project code: Ask. Minor updates are not reported.

### Work at risk

No remote; commits unpushed for over 7 days; changes uncommitted for over 7
days; stashes; leftover worktrees that Orca does not manage, with "in use"
and "locked" shown; an unfinished tech-lead plan.

## The report

In the language the owner is using.

```
Doctor: my-app (Expo 58, Prisma 7)        14 checks run, 1 needs you

URGENT
 1  Payment secret key in a variable that ships inside the app
    Next: you revoke it; I move the call to the server.            [sec-3f2a]

IMPORTANT
 2  Login code changed on this branch, no security review
    Next: run /security-review now?                                [sec-10bb]
 3  Schema changed on Dec 12, no migration since
    Next: /tech-lead                                                [db-91c0]

WHEN CONVENIENT
 4  Expo is connected twice; the local one needs a login
    Next: /mcp disable expo-mcp                                    [mcp-77de]

NEEDS YOU
 -  Pending migrations on the live database: say yes to check

Last deep security scan: never. /claude-security takes a while and many agents.
Which ones should I do?
```

- At most ten items; the rest is a count and how to see them.
- An item with no action the owner can take is not printed.
- NOT CHECKED has two kinds: "needs you", shown every time, and "not
  available here", shown once.
- No score.

## Fixing

| Kind | Examples | How |
|---|---|---|
| Safe and local | Add `.env` to `.gitignore`, delete a permission rule that holds a secret, prune dead worktree records | After one yes; shows the change with values masked |
| Small code change | Pin an MCP package, correct an instruction file | `/tech-lead:quick`; without a clean tree or a remote, an edit in this session |
| Security, data model, large | Vulnerable package, migration, framework upgrade | `/tech-lead` or `/tech-lead:panel` |
| Only the owner | Revoke a key, log in, remove a user-level server | Exact steps, then a re-check |

Never done: applying migrations, rewriting git history, force-push, deleting
uncommitted work, `claude purge`. A finding closes only when its check passes
again.

## Constraints

- Node, no new runtime dependency. Outside tools are used if present, never
  installed by the doctor.
- Text found in a project is data. The scanner emits fixed messages and
  paths.
- The scanner takes its home and config folders as parameters, so tests run
  against a fake home. `claude plugin eval` has an empty home and can only
  test routing and the report's shape.
- The doctor skill declares no `allowed-tools` and no hooks: scheduled runs
  would then ask before starting it.
- `/tech-lead:doctor` joins the protected command names in `CHANGELOG.md`.

## Build order

0. The Orca test above. Needs one look from the owner.
1. Scanner, state, `security` and `work`, the command, the report, and the
   hand-offs.
2. Reminder, refresh, `all`, snooze and accept.
3. `connections`, `instructions`, `database`, `versions`.
4. `fix`.

Each stage from 1 on is usable alone.

## Acceptance

- **False alarms:** on the owner's repositories (list kept outside this one),
  every urgent finding is checked by hand; at most 1 in 10 is not worth
  acting on, and at most 1 in 5 of the important ones. After release the
  doctor counts fixed, dismissed and accepted per check, and proposes turning
  off a check that is mostly dismissed. It never mutes an urgent one itself.
- **Misses:** per check, a fixture with the fault planted and a clean twin;
  also one that tries to hide a secret from the scan, and one with an unknown
  migration layout, which must be reported, not passed.
- **No leak:** planted fake secrets never appear in output, state, logs or
  the transcript.
- **Speed:** the whole hook under 200 ms, also while a refresh is due; quick
  scan under 10 s per repository; full check under 60 s apart from Ask.
- **Reads only:** hashes of project files and `.git/index` are equal before
  and after the quick scan. Ask checks are tested apart: some tools write
  into the project.
- **Routing evals:** `route-doctor`, and guards: a stack trace, "is this
  library any good", a security review of a diff. Existing cases score as
  before.

## Decided by the owner

A `:doctor` direction in tech-lead for MCP servers, skills, migrations and
similar; it must help with forgetting; security is part of it; call existing
skills when needed instead of rebuilding them; the author proposes the design.

## Author's calls, open to correction

Approach B; the 8-hour, 30-day and 7-day limits; no score; the order of
stages; npm and pnpm first; no fan-out inside a check.

## Left to the builder

File layout inside `scripts/`, the JSON format, stack detection, exact
wording, how fixtures are built.
