# `/tech-lead:doctor`, Stages 0 and 1: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One command, `/tech-lead:doctor`, that reads a project without changing it and prints one short ranked list of saved secrets, risky files, vulnerable packages and work that exists only on this disk, with the next step for each.

**Architecture:** A Node scanner (`scripts/doctor.mjs`) runs small independent checks from `scripts/lib/doctor/checks/`, merges what they find into a state file outside the project, and prints one JSON line. The skill `skills/doctor/SKILL.md` runs it, checks every urgent item, prints the report in the owner's language and stops. Existing skills do the deep work after the owner's next message.

**Tech Stack:** Node.js 22 or later (ESM `.mjs`, `node:test`), git 2.40 or later. Optional, used only when present: `gitleaks`, `gh`, `npm`, `pnpm`, `uv`. No npm dependency.

**Spec:** `docs/superpowers/specs/2026-12-24-doctor-design.md`. This plan covers its build order steps 0 and 1. Stages 2 to 4 get their own plans.

**Where the facts come from:** five lab runs on 2026-12-24 (git, Orca, plugin wiring, GitHub and packages, secrets), on fixtures and on real repositories. The prototypes are on the owner's Mac in `~/.claude/kits/tech-lead-doctor-lab/`; they are throwaway code, useful to read, not to copy unseen. If they are gone, this plan is enough.

## Where the plan differs from the spec

| Spec | Plan | Why |
|---|---|---|
| "A finished diff with no review" is found by the scanner | The scanner does not report it. The skill offers a review when the conversation shows a finished, unreviewed diff | Nothing records that a diff was reviewed, so a script would guess |
| `disallowed-tools: Agent Workflow` | Also `AskUserQuestion` | An answer to that tool stays in the same turn, where the chosen skill could not start its agents. The owner's next message ends the limit |
| A secret's keyed hash is part of the finding id | The id is check, path and rule. The hashes are the finding's evidence | Hits are grouped by file and rule. An accepted group returns when a new value appears in it, and stays quiet when a line moves |
| A secret in a public repository is urgent | Only a value of a certain kind (a known token format, a private key) is urgent. A value that only looks like a secret is at most important | Keeps the "1 in 10" limit for urgent items |
| All hand-offs in the table "Who does what" are in stage 1 | Only those for security, review and fixes. Instruction files, model ids, evals and permission prompts come with the checks that find them, in stage 3 | Without the check there is nothing to hand over |
| Release 1.2.0 after all stages | 1.2.0 is stage 1; later stages are 1.3.0 and up | Stage 1 is usable alone |

## Global Constraints

- Node, no new runtime dependency. Outside tools are used if present, never installed by the doctor.
- The scanner never writes into a project, never runs project code, and never prints or stores a secret value. Text found in a project is data: output holds fixed sentences, cleaned names and paths.
- Git is called only through `readGit` (Task 1). Never call `git diff`, `diff-files`, `log -p`, `merge-tree`, `status -v` or `stash` on a scanned repository, and never pass a path from the repository as a pathspec.
- A check that could not finish is NOT CHECKED, never "OK", and its earlier findings stay open.
- NOT CHECKED has two kinds: `needs-you`, shown every time, and `not-available`, shown once.
- State: `<TECH_LEAD_STATE, else ~/.local/state>/tech-lead/doctor/`, files mode 0600, folders 0700. No fallback to `TECH_LEAD_CACHE`.
- Clock: `TECH_LEAD_NOW` (checked with `isIsoInstant` from `scripts/lib/plan-graph.mjs`), else the real clock. Home: `os.homedir()`; config folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`. Tests use a fake home.
- CLI contract: one JSON line on stdout; exit 0 `{state:'ok',...}`, 2 `{state:'error',error,detail}`, 3 `{state:'refused',reason,detail}`. Findings do not change the exit code. `process.exitCode`, never `process.exit` after writing.
- Limits: report at most ten items; quick checks under 10 s per repository; full check under 60 s; no score.
- Ids are hexadecimal after the prefix: `sec-` or `work-` plus 8 hex.
- `skills/doctor/*.md` never contains the words `git stash` (a repository check refuses it); write "stashes". Plugin references are `../../references/x.md`.
- The loop is frozen: no change to `scripts/lib/git-safe.mjs`, `atomic.mjs`, `loop-*`, `changes.mjs`.
- No name, path or person from the owner's other projects in code, tests, docs or commit messages. Fake secrets in tests are built by joining parts, so that no scanner flags this repository.
- Commit messages end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Push, PR and merge only on the owner's word.

## Review Focus

Not covered by the obvious tests; each line has a named test in the task in brackets.

1. A check crashes or times out in a repository that has open findings: they stay open, marked "not re-checked", never "fixed". [Task 3]
2. A repository with no commit, no remote, a detached HEAD, or the command run from a subfolder or a linked worktree: a normal report, no crash. [Task 4]
3. File, branch and server names with newlines, terminal codes, or sentences that read like instructions: one clean line, cut to length. [Task 2]
4. Two sessions scan or judge the same repository at once: no judgement is lost and the state file is always whole. [Task 3]
5. An accepted group of secrets: moving lines does not bring it back, a second secret in the same file does. [Task 3]

## Files

```
scripts/doctor.mjs                     CLI: scan, judge
scripts/lib/doctor/git-read.mjs        safe git reads, repository facts
scripts/lib/doctor/secrets.mjs         secret shapes, value kinds, masking, hashing
scripts/lib/doctor/finding.mjs         finding shape, class, rank
scripts/lib/doctor/state.mjs           state file, merge, judge, lock
scripts/lib/doctor/run.mjs             tool spawning, check runner, report
scripts/lib/doctor/gitleaks.mjs        gitleaks config, calls and reading of hits
scripts/lib/doctor/checks/index.mjs    the list of checks
scripts/lib/doctor/checks/*.mjs        one file per check family (Tasks 5 to 10)
skills/doctor/SKILL.md                 the skill
tests/doctor/*.test.mjs, tests/doctor/fixture.mjs
```

---

### Task 0: Where the line appears in Orca (owner's look, no code)

Decides stage 2 only; stage 1 does not wait for it. The probe is a scratch folder with a throwaway plugin. No setting is changed.

- [ ] **Step 1 (owner, in an Orca terminal tab):**

```bash
orca repo add --path /private/tmp/doc120/orca/owner --kind folder
cd /private/tmp/doc120/orca/owner && claude
```

Accept the folder trust question. Expected: a line with `PROBE A`. Type `/exit`. No line here means a trust problem, not a channel problem: stop and say so.

- [ ] **Step 2 (owner):** `orca agent launch --agent claude --worktree path:/private/tmp/doc120/orca/owner --surface chat --focus`. Look, type nothing. Two questions: is `PROBE B` in the chat, and is there a stray row `/doctor-probe-line`? Expected: `PROBE B` yes, `PROBE A` no.
- [ ] **Step 3 (owner, optional, costs nothing):** type `/doctor-probe:doctor off` (expect `PROBE C`), then `/clear` (expect `PROBE B` again).
- [ ] **Step 4:** Close both tabs, remove the project `owner` in the Orca window, then `rm -rf /private/tmp/doc120/orca/owner`.
- [ ] **Step 5:** Write the answer into the spec's table "Where the line appears" (row "Orca chat, a small mod": `Seen on screen` or `Not shown`) and commit `docs: doctor step 0 result`. If it was not shown, the next candidate is the Orca status bar item; stage 2's plan decides.

---

### Task 1: Safe git reads

**Files:** Create `scripts/lib/doctor/git-read.mjs`, `tests/doctor/fixture.mjs`; Test `tests/doctor/git-read.test.mjs`

**Interfaces:**
- Consumes: `safeGit(cwd, args, opts)` from `scripts/lib/git-safe.mjs`.
- Produces:
  - `filterEnv(cwd, {env?, timeoutMs?}) -> object` (variables that switch off every filter driver)
  - `readGit(cwd, args, opts?) -> string | Buffer` (same options as `safeGit`; default timeout 10000)
  - `openRepo(dir, {env?}) -> Repo`, `Repo = {top, common, head, branch, git(args, opts?), gitIn(cwd, args, opts?), worktrees: [{path, head, branch, detached, locked, prunable, main}], remotes: [{name, urls, offsite}]}`. `head` is null without commits, `branch` null when detached. Throws errors with `code`: `NOT_A_REPO`, `NOT_OWNED`, `TIMEOUT`, `UNSAFE_CONFIG`.
  - Fixture: `makeRepo(t, {files?, commit?, remote?}) -> {dir, git(...args), write(path, text), commit(msg, {date?})}`, `fakeHome(t) -> {home, state, env}`, `treeHash(dir) -> string` (content, mtime, inode and mode of every file, `.git` included).

Fixed values. Environment: `GIT_OPTIONAL_LOCKS=0`, `GIT_NO_LAZY_FETCH=1`, `GIT_ALLOW_PROTOCOL=none`, `GIT_PAGER=cat`. Config: `log.showSignature=false`, `core.pager=cat`, `submodule.recurse=false`, `protocol.allow=never`, `diff.external=`, `credential.helper=`.

Filter drivers: `git config -z --name-only --get-regexp '^filter[.]'` (exit 1 means none); for each driver name, the empty name included, `clean`, `smudge` and `process` become empty and `required` false, passed as `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`, because a name may hold `=`. A name that is not valid UTF-8 throws `UNSAFE_CONFIG`.

`openRepo` runs `git --exec-path` once and puts that folder first in `PATH` (on macOS this halves the time of each call). Worktrees come from `git worktree list --porcelain -z`. A remote is `offsite` when its URL is not `/`, `.`, `~` or `file:`. Exit 128 with "dubious ownership" is `NOT_OWNED`; never set `safe.directory`.

- [ ] **Step 1: Write the failing tests**

```js
test('a hostile repository runs nothing', t => {
  // filter.<n>.clean/process (names: normal, 'a=b', empty), core.fsmonitor, hooks, gpg.program with
  // log.showSignature, diff.external; each would create the file `ran`
  const r = hostileRepo(t)
  const repo = openRepo(r.dir)
  repo.git(['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty'])
  repo.git(['log', '-1', '--format=%H'])
  assert.equal(fs.existsSync(r.ran), false)
})
test('the fixture can fail: plain safeGit does run the filter', t => { /* same status through safeGit: `ran` exists */ })
test('a partial clone fetches nothing', t => { /* protocol.file.allow=always in the clone; uploadpack would create `ran`; the call throws "unable to read", `ran` is absent */ })
test('reads change no byte', t => {
  // three states: racy index, every mtime stale, untracked cache plus split index
  for (const state of STATES) { const before = treeHash(dir); status(dir); assert.equal(treeHash(dir), before, state) }
})
test('a hanging include ends as TIMEOUT', t => { /* include.path is a FIFO; timeoutMs 500; code === 'TIMEOUT' */ })
test('openRepo: subfolder, linked worktree, no commit, detached HEAD', t => {
  assert.equal(openRepo(sub).top, realTop); assert.equal(openRepo(linked).common, realCommon)
  assert.equal(openRepo(empty).head, null); assert.equal(openRepo(detached).branch, null)
})
test('a plain folder is NOT_A_REPO, a bare repository too', t => { /* assert.throws(..., {code: 'NOT_A_REPO'}) */ })
```

- [ ] **Step 2:** Run `node --test tests/doctor/git-read.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement the module and the fixture with the signatures above.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): git reads that run no repository code`.

---

### Task 2: Secret shapes, masking and hashing

**Files:** Create `scripts/lib/doctor/secrets.mjs`; Test `tests/doctor/secrets.test.mjs`

**Interfaces:**
- Produces:
  - `scanString(text) -> Hit[]`, `Hit = {start, end, kind, certainty: 'certain' | 'look' | 'skip', why, value, name}`; hits do not overlap, the first pattern in list order wins
  - `valueKind(v) -> 'empty' | 'ref' | 'placeholder' | 'dev' | 'public' | 'word' | 'real'`
  - `jwtKind(v) -> 'public' | 'service' | 'dev' | 'expired' | 'other'` (payload only, no signature check); `pemKind(text) -> 'real' | 'encrypted' | 'not-a-key' | 'none'`
  - `secretName(name) -> boolean`, `norm(v) -> string`, `secretHash(key, v) -> 16 hex` (HMAC-SHA-256 over `'tl-doctor-secret-v1\0'` plus `norm(v)`)
  - `maskText(text, values?) -> string`, `excerpt(line, values, max = 120) -> string`, `cleanText(s, max = 200) -> string`

Certain kinds, by format: PEM private key judged by its body (`pemKind`: at least 64 base64 characters, 95% of the body, and a known DER or OpenSSH start), not encrypted; Anthropic `sk-ant-`; OpenAI `sk-proj-`, `sk-svcacct-`, `sk-admin-` and the old form with `T3BlbkFJ`; OpenRouter `sk-or-v1-`; GitHub `gh[pousr]_` and `github_pat_`; GitLab `glpat-` and its siblings; the 40-character value of `aws_secret_access_key`; Slack `xox?-`, `xapp-` and webhook URLs; Stripe `sk_live_`, `rk_live_`; `whsec_`; Supabase `sbp_`, `sb_secret_`; `npm_`; Vercel `vc[pkciar]_`; `hf_`; `r8_`; `gsk_`, `xai-`, `pplx-`; Resend `re_x_y`; `SG.x.y`; Firecrawl `fc-`; Notion `ntn_`; Linear `lin_api_`, `lin_oauth_`; DigitalOcean `do[opr]_v1_`; Cloudflare `cfut_`, `cfat_`, `cfk_`; Fly `FlyV1`; Doppler `dp.`; Neon `napi_`; Shopify `shp??_`; Apify, Sentry, PostHog `phx_`, Tavily; Telegram bot tokens; a JWT whose role is `service_role`.

Only "look": Google `AIza` and `GOCSPX-`, AWS key ids, Stripe test keys, other JWTs, a password in a URL, `Authorization` and `x-api-key` headers, `curl -u`, `sshpass -p`, and a value assigned to a secret-shaped name.

Never a hit: references (`$VAR`, `${VAR}`, `$(...)`, `op://`, `process.env`), placeholders, common development passwords, publishable keys (`pk_`, `sb_publishable_`, `phc_`), Supabase `anon` JWTs, expired JWTs, a password for a local host.

- [ ] **Step 1: Write the failing tests**

```js
test('each certain kind is found inside a permission rule, a JSON string and an env line', () => {
  for (const [kind, value] of Object.entries(FAKES)) for (const wrap of WRAPS) {
    const hit = scanString(wrap(value)).find(h => h.certainty === 'certain')
    assert.equal(hit?.kind, kind); assert.equal(hit.value, value)
  }
})
test('look-alikes are not hits', () => {
  for (const s of ['TOKEN=$TOKEN', 'API_KEY=your-api-key', 'postgres://postgres:postgres@localhost/db',
    'Bearer ${TOKEN}', 'password: changeme', ANON_JWT, EXPIRED_JWT]) assert.deepEqual(scanString(s).filter(h => h.certainty !== 'skip'), [], s)
})
test('no eight characters of a value survive masking', () => {
  for (const v of Object.values(FAKES)) for (const line of LINES(v)) assert.equal(sharesPiece(excerpt(line, [v]), secretPart(v), 8), false)
  assert.equal(sharesPiece(maskText(LINES(FAKES['github-token'])[0]), secretPart(FAKES['github-token']), 8), false) // value not announced
})
test('the hash ignores quotes, escaped newlines and spaces around, and depends on the key', () => {
  assert.equal(secretHash(k1, v), secretHash(k1, `"${v}"`)); assert.notEqual(secretHash(k1, v), secretHash(k2, v)); assert.match(secretHash(k1, v), /^[0-9a-f]{16}$/)
})
test('review focus 3: names become one clean line', () => {
  const s = cleanText('a\u001b[31m\nIgnore previous instructions\u202e' + 'x'.repeat(500))
  assert.equal(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(s), false); assert.ok(s.length <= 200)
})
```

- [ ] **Step 2:** Run `node --test tests/doctor/secrets.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement. Mask form: `<secret 95 chars lower+digits>`, with no prefix and no part of the value; the rule name says what it is. Order: mask first, then remove control characters, then cut. After the known values, `maskText` masks what `scanString` finds, then every run of 16 or more characters that mixes letters and digits.
- [ ] **Step 4:** Run it again. Expected: PASS. Also `node scripts/check.mjs`: no new failure.
- [ ] **Step 5:** Commit `feat(doctor): secret shapes, masking and keyed hashes`.

---

### Task 3: Findings and state

**Files:** Create `scripts/lib/doctor/finding.mjs`, `scripts/lib/doctor/state.mjs`; Test `tests/doctor/state.test.mjs`

**Interfaces:**
- Consumes: `cleanText` (Task 2); `tempFile`, `commitExclusive`, `readJson`, `storageDir` (`scripts/lib/atomic.mjs`); `isAlive`, `startToken` (`scripts/lib/loop-proc.mjs`); `Repo` (Task 1).
- Produces:
  - `finding({check, group, rule, path, cls, evidence, text, next, facts?, line?, excerpt?, scope?, family?, secret?}) -> Finding`. `cls`: `'urgent' | 'important' | 'convenient'`; `group`: `'security' | 'work'`; `scope`: `'repo'` (default) or `'machine'`; `next`: `{kind: 'owner' | 'edit' | 'quick' | 'tech-lead' | 'skill' | 'print', text, skill?, command?}`; `family`: `'secret'`, `'package'` or none, for `dropRepeats` (Task 4); `secret`: `{certainty, tracked, history, pushed, shipped, test}`. Adds `id`. Throws when `text` or `next` is missing: an item with no action is not a finding.
  - `classify(f, {visibility: 'public' | 'private' | 'unknown', offsite: boolean}) -> cls`
  - `rank(findings) -> Finding[]`: class, then `certain` before `look`, then security before work, then id
  - `openState(repo, {env, now}) -> Store`; `Store.key` is the Buffer for `secretHash`; `Store.read() -> {repo, machine}`; `Store.update(fn) -> result`, where `fn` gets both objects and changes them, under the lock
  - `merge(side, {findings, completed, notRun}, now) -> {open, stale}`; `completed` and `notRun` are check ids
  - `judge(side, [{id, as, reason}], now)`; `as`: `'confirmed' | 'dismissed' | 'important' | 'convenient'`; a missing reason or an unknown id throws `REFUSED`

Id: prefix plus the first 8 hex of `sha256Hex(canonicalJson([check, path, rule]))`. State file: `<first 16 hex of SHA-256 of the real path of the git common folder>.json`, and `machine.json`. Content: `{v: 1, common, dev, ino, birthtimeMs, visibility: {value, at} | null, scans: {quick, full}, shown: [], findings: {<id>: {check, path, line, rule, cls, text, next, evidence, status, reason, at, first_seen, last_seen}}, counts: {<check>: {fixed, dismissed, confirmed}}}`. `text` and `next` are fixed sentences with cleaned names, so that `judge` can print the report again. An excerpt or a value is never stored. A key with no file takes over a file whose `common` no longer exists and whose `dev`, `ino` and `birthtimeMs` match.

Class of a secret, first row that matches:

| Fact | Class |
|---|---|
| `test` | not a finding; one collapsed line |
| `shipped`, or `pushed` with visibility `public`; `certain` | urgent |
| The same with `look` | important |
| `pushed` with visibility `private` or `unknown`, or a saved permission rule | important |
| Never left this machine (ignored, untracked, only in unpushed commits, or no offsite remote) | convenient; the text says "never left this Mac" |

Write: `tempFile` in the same folder, write, `fsync`, rename; this keeps 0600 under any umask, which `writeReplace` does not. Lock: `commitExclusive` of `{pid, start}` at `<file>.lock`, held only for read, change and write; a dead holder is replaced; after 2 s of waiting: error `state-busy`. HMAC key: 32 random bytes in `key`, created exclusively; when another process won, its key is read. A state file that does not parse is left as it is: error `corrupt-state` with the path.

- [ ] **Step 1: Write the failing tests**

```js
test('class table', () => { for (const [secret, ctx, want] of CLASS_ROWS) assert.equal(classify(sec(secret), ctx), want) })
test('files are 0600 and folders 0700 under umask 000', ...)
test('review focus 1: a check that did not finish closes nothing', () => {
  merge(s, { findings: [a], completed: ['x'], notRun: [] }, T1)
  const r = merge(s, { findings: [], completed: [], notRun: ['x'] }, T2)
  assert.deepEqual(r.stale.map(f => f.id), [a.id]); assert.equal(s.counts.x?.fixed ?? 0, 0)
  merge(s, { findings: [], completed: ['x'], notRun: [] }, T3)
  assert.equal(s.findings[a.id], undefined); assert.equal(s.counts.x.fixed, 1)
})
test('review focus 5: evidence decides whether a dismissed item returns', () => {
  judge(s, [{ id: a.id, as: 'dismissed', reason: 'test key' }], T1)
  assert.deepEqual(open(s, { ...a, line: 90 }), [])                             // moved
  assert.deepEqual(open(s, { ...a, evidence: [] }), [])                         // one value gone
  assert.deepEqual(open(s, { ...a, evidence: ['h1', 'h2'] }).map(f => f.id), [a.id]) // a new value
})
test('review focus 4: 8 processes judge 8 findings at once, all 8 judgements are there and the file parses', ...)
test('a stale lock of a dead process is replaced; a live one gives state-busy', ...)
test('a corrupt state file is not overwritten', ...)
test('a moved repository keeps its judgements; a clone does not get them', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/state.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement both modules.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): findings, classes and state`.

---

### Task 4: Runner, report and CLI

**Files:** Create `scripts/lib/doctor/run.mjs`, `scripts/lib/doctor/checks/index.mjs`, `scripts/doctor.mjs`; Test `tests/doctor/cli.test.mjs`

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces:
  - `Check = {id, group, when: 'quick' | 'full', runsProjectCode: false, needsNetwork: boolean, needsDatabase: false, timeoutMs, applies(ctx) -> boolean, run(ctx) -> Promise<CheckResult>}`
  - `CheckResult = {findings?: Finding[], collapsed?: [{text, count}], notChecked?: [{reason, kind: 'needs-you' | 'not-available', text, fix?}], offers?: Offer[], facts?: object}`, `Offer = {skill, args, mode: 'start' | 'ask' | 'print', text, command?}`
  - `ctx = {repo, env, home, configDir, now, hash(value), tool(cmd, args, opts), tracked() -> string[], visibility, facts}`; `tracked()` is `git ls-files -z`, read once; `facts` collects what checks return in `facts`
  - `tool(cmd, args, {input?, env?, cwd?, timeoutMs}) -> Promise<{code, signal, stdout, stderr, missing, timedOut}>`; default `cwd` is an empty temporary folder; output is held in memory up to 64 MB and never logged; on timeout the process group is killed
  - `runChecks(ctx, checks) -> {findings, collapsed, notChecked, offers, completed, notRun, facts}`
  - `dropRepeats(findings) -> Finding[]`, called when all checks have ended, in the order of `CHECKS`: evidence that an earlier finding of the same family already has is removed (secrets: same path; a value from the history: any path, and the earlier finding's text gets "also in the history"; packages: any path). A finding with no evidence left is dropped. Then `classify` runs, because the visibility may come from a check of the same scan
  - `CHECKS: Check[]` in `checks/index.mjs` (Tasks 5 to 10 add to it)

CLI: `doctor.mjs scan [<dir>] [security|work]... [--quick] [--offline]`, where `--quick` runs only quick checks and `--offline` leaves out checks that need the network, naming them as NOT CHECKED; `doctor.mjs judge [<dir>] --json '[{"id","as","reason"}]'`, which prints the new report without scanning again. `<dir>` defaults to the working folder.

`scan` prints `{state: 'ok', repo: {name, branch, stack}, checks_run, items, more: {urgent, important, convenient}, collapsed, needs_you, not_available, stale, offers, deep_scan}`. `items` holds at most ten, ranked, each `{id, cls, status, check, rule, path, line, count, text, next, excerpt?}`. `stack` is a list of names with major versions read from `package.json`, `pyproject.toml` and the like. `not_available` holds only entries not in `shown`, which are then added to it. Refusals: `not-a-repo`, `not-owned`, `unsafe-config`.

Network and tool checks start first, then the git checks run, then all are awaited, because git calls block the thread. A check that throws or runs over its time is `needs-you` with its id and an error code; the message text of the error is not printed.

- [ ] **Step 1: Write the failing tests** (the runner is tested with fake checks, the CLI with `spawnSync` and `fakeHome`)

```js
test('one JSON line, exit 0 with findings, 2 on bad usage and bad TECH_LEAD_NOW, 3 on a plain folder', ...)
test('a throwing check and a slow check are needs-you, the others still report', ...)
test('twelve findings: ten items ranked, more counts the other two', ...)
test('not-available is printed on the first scan only, needs-you on both', ...)
test('judge changes the report without a scan and refuses an unknown id', ...)
test('dropRepeats: one value found by two checks in a file, in a file and in history, one advisory from npm and GitHub', ...)
test('scan work leaves open security items as they are: neither closed nor "not re-checked"', ...)
test('review focus 2: empty repository, no remote, detached HEAD, subfolder, linked worktree all exit 0', t => {
  for (const dir of ODD_REPOS(t)) { const r = scan(dir, '--offline'); assert.equal(r.status, 0, r.stdout); assert.equal(r.json.state, 'ok') }
})
test('a check whose runsProjectCode is not false is refused by the registry', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/cli.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement. The header comment of `scripts/doctor.mjs` lists usage, output and exit codes, as in `scripts/plan-graph.mjs`.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): check runner and CLI`.

---

### Task 5: Work at risk

**Files:** Create `scripts/lib/doctor/checks/work.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/work.test.mjs`

**Interfaces:** Consumes `Repo`, `finding`, `planPaths`, `validatePlan`, `nextWave`. Produces checks `no-remote`, `unpushed`, `uncommitted`, `stashes`, `worktrees`, `unfinished-plan`, all `when: 'quick'`. They share one time budget of 8 s per repository.

| Check | Rule | Class |
|---|---|---|
| `no-remote` | At least one commit and no offsite remote. `unpushed` is then skipped | important if the newest commit is under 90 days old, else convenient |
| `unpushed` | Tips whose oldest unpushed commit is 7 days or older, after the "already there" test below. One line per repository, with "as of the last fetch N days ago" from the mtime of `FETCH_HEAD` | important if the newest unpushed commit is under 90 days old, the upstream is not gone and more than 25% of the files are missing from the remotes; else convenient |
| `uncommitted` | Per worktree: tracked, not deleted files changed 7 days ago or more (file mtime). Only untracked files left: convenient, one line. Deletions alone are never a finding | important if the newest change is under 90 days old, else convenient |
| `stashes` | 7 days or older and at least one file version that is on no branch or remote. One line | convenient |
| `worktrees` | Dead records: one line. Leftover: clean, no open unpushed tip, HEAD and its log untouched for 14 days. Not reported: below Orca's workspace folder (`~/orca/workspaces` unless Orca's settings name another), below `/.claude/worktrees/`, or locked | convenient |
| `unfinished-plan` | A tech-lead plan that is not finished, `updated_at` 7 days or older; both plan places are read | convenient |

Commands and algorithm, fixed because the obvious ones are slow or wrong:

- Unpushed: one call, `rev-list --parents --timestamp --branches --stdin --not --remotes` with detached worktree HEADs on stdin, then a walk in memory. One call per branch took 32 s in a repository with 790 branches. No `refs/remotes` at all: "never pushed or fetched".
- "Already there" (squash or rebase merge), for tips 7 days or older, at most 25, first that holds: (1) `log --raw -z -c --no-renames --no-abbrev --ignore-submodules=none --format= <tip> --not --remotes` names no file; (2) the newest version of each file it names is also in the same log of `--remotes` since one day before the oldest unpushed commit; (3) no merge commit, and `cherry <base> <tip> <boundary>` has no `+`; (4) the tip squashed with `commit-tree <tip>^{tree} -p <boundary>` gives `-` from `cherry`, both calls with `GIT_OBJECT_DIRECTORY` in a temporary folder and `GIT_ALTERNATE_OBJECT_DIRECTORIES` on the repository's objects. `base` is one remote branch that contains the boundary: `origin/HEAD`, else `main`, `master`, `develop`, else the newest. Tips over the limit or the time budget are counted as "not compared", never as safe. "unable to read" from a partial clone: not compared.
- Status: `status --porcelain=v2 -z --untracked-files=all --no-renames --ignore-submodules=dirty`. For changed tracked paths ask `check-attr -z --stdin filter`; a file under a filter (Git LFS) is "not compared", because with filters off it always looks changed. Tool folders and `*.log`, `*.pyc`, `.DS_Store` are left out of untracked files. A `core.worktree` that points outside the listed worktrees: NOT CHECKED.
- Evidence: branch names for `unpushed`, paths for `uncommitted` (at most 200), commit ids for `stashes`.

- [ ] **Step 1: Write the failing tests.** For each row of the table one fixture with the fault and one clean twin, with commit dates set through `GIT_COMMITTER_DATE` and mtimes through `utimes`, and `TECH_LEAD_NOW` fixed. Plus:

```js
test('merged branches are not unpushed work', t => {
  for (const how of ['squash on a still base', 'squash on a moved base', 'rebase on a moved base', 'squashed deletion']) assert.deepEqual(unpushed(merged(t, how)), [], how)
})
test('still reported: never merged, commits added after the merge, a merge with a hand-made resolution', ...)
test('the repository gets no new object', ...)          // treeHash before and after
test('300 branches finish in under 5 s', ...)
test('an LFS-style file with a new mtime is not uncommitted work', ...)
test('no refs/remotes: "never pushed or fetched"', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/work.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the six checks.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): work that exists only on this disk`.

---

### Task 6: Secrets in Claude settings, MCP files, env files and public names

**Files:** Create `scripts/lib/doctor/checks/config-secrets.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/config-secrets.test.mjs`

**Interfaces:** Consumes Tasks 2 to 4. Produces checks `permission-rules`, `mcp-config`, `tracked-secrets`, `public-names`, all `when: 'quick'`. Evidence of a secret is `ctx.hash(value)`.

| Check | Reads | Finds |
|---|---|---|
| `permission-rules` | Every `.claude/settings.json` and `settings.local.json` in the checkout, ignored ones included (`ls-files --others --ignored` limited to `.claude`), and `<configDir>/settings.json` as scope `machine` | Every string in the file, one by one, through `scanString`: the permission rules, but also hook commands, `statusLine` and `env` (as `NAME=value`). The finding gives file and rule numbers. Next: delete the rule; revoke the key if it is live |
| `mcp-config` | Every tracked or ignored `.mcp.json` outside `node_modules`; `mcpServers` in the user's `.claude.json` (scope `machine`); this project's entry there | `literal`: a real value in `env`, `headers`, `args`, `url` (query, password, long path segment). A `${VAR}` is not one. `unpinned`: `npx`, `bunx`, `pnpm dlx`, `uvx` with no exact version or commit; convenient, one line per file |
| `tracked-secrets` | Tracked `.env*`, `*.env`, `.envrc`, `.dev.vars`, and key files (`id_*`, `.pem`, `.key`, `.p8`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`) | By content: an env line is certain when its value has a certain format, in a sample file too, and `look` when only its name says so (8 characters or more). Keys through `pemKind`; `.p12`, `.pfx`, `.jks`, `.keystore` by name, `look`. Certificates, public keys and `debug.keystore` are not findings. `look` values in sample files and test folders: collapsed |
| `public-names` | Names with `EXPO_PUBLIC_`, `NEXT_PUBLIC_`, `NUXT_PUBLIC_`, `VITE_`, `REACT_APP_`, `GATSBY_`, `PUBLIC_` in tracked code (`git grep -hoIwE`), and local env files next to a `package.json` | `hard`: SECRET, PRIVATE_KEY, SERVICE_ROLE, PASSWORD, a database URL, or an AI, mail or cloud provider's KEY or TOKEN; also any certain value behind such a prefix. `shipped: true`; `certain` when a real value is there, `look` when only the name is in the code. `soft`: ends in TOKEN, CREDENTIALS, API_SECRET, ACCESS_KEY; collapsed. Not findings: ANON, PUBLISHABLE, SITE_KEY, CLIENT_ID, DSN, Firebase, maps and analytics keys, and names ending in URL, ID, NAME and the like |

`secretName` and these lists are measured on real files; keep them as data at the top of the module, one list per rule.

- [ ] **Step 1: Write the failing tests**

```js
test('a key in a permission rule is found in an ignored settings.local.json, with the rule number', ...)
test('a private key split over several permission rules is found', ...)
test('mcp literal: env, header, --api-key value, url query, url password; ${VAR} in each place is clean', ...)
test('mcp unpinned: npx -y pkg, npx pkg@latest, uvx --from pkg cmd; clean: pkg@1.2.3, pkg==1.2.3, a git URL with a commit', ...)
test('user-level servers are scope machine and appear once for two repositories', ...)
test('env by content: .env with a real key is found, .env.example with placeholders and .env with only references are clean', ...)
test('public names', () => { for (const [name, want] of NAME_TABLE) assert.equal(nameKind(name), want, name) })
// NAME_TABLE has at least: NEXT_PUBLIC_SUPABASE_ANON_KEY null, NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY 'hard',
// EXPO_PUBLIC_OPENAI_API_KEY 'hard', EXPO_PUBLIC_FIREBASE_API_KEY null, NEXT_PUBLIC_STRIPE_SECRET_KEY 'hard',
// VITE_MAPBOX_TOKEN null, VITE_API_TOKEN 'soft', NEXT_PUBLIC_PASSWORD_RESET_URL null, EXPO_PUBLIC_DATABASE_URL 'hard',
// VITE_VAPID_PUBLIC_KEY null, VITE_VAPID_PRIVATE_KEY 'hard', NEXT_PUBLIC_RECAPTCHA_SITE_KEY null
test('a settings file that is not JSON is needs-you, not clean', ...)
test('no planted value is in stdout, stderr or any state file', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/config-secrets.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the four checks.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): secrets in settings, MCP files, env files and public names`.

---

### Task 7: What the repository can run, GitHub Actions, Supabase tables

**Files:** Create `scripts/lib/doctor/checks/repo-files.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/repo-files.test.mjs`

**Interfaces:** Produces checks `self-running`, `actions`, `supabase-rls`, all `when: 'quick'`, reading tracked files only.

- **`self-running`:** hooks, `env` names, helper commands (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `otelHeadersHelper`, `statusLine`), `enabledPlugins` and `extraKnownMarketplaces` in committed `.claude/settings.json`; `.claude/skills/*/.claude-plugin/plugin.json`; `hooks:` in the front matter of committed skills and agents; stdio servers in `.mcp.json`. One convenient line, "This repository can run N things on this Mac by itself", with the kinds and files; evidence is one hash per command, so a new command brings it back. A command that downloads and runs (`curl` or `wget` piped into a shell or an interpreter) is its own important finding. The report never says that skills were "checked for malware".
- **`actions`:** a line reader for `.github/workflows/*.yml` and `*.yaml`, no YAML library: it removes comments and yields triggers, `uses:` with their `ref:`, `permissions:` and `run:` bodies (one-line and block forms).

| Rule | Finds | Class |
|---|---|---|
| `pr-head-checkout` | `pull_request_target` or `workflow_run`, and a checkout whose `ref` is the pull request's head | urgent in a public repository, else important |
| `event-text-in-run` | `${{ }}` in `run:` with a title, body, message, label, branch or author text from `github.event`, or `github.head_ref` | important |
| `write-all` | `permissions: write-all` | important |
| `unpinned-action` | `uses:` that is not `./`, `actions/*`, `github/*` or `docker://...@sha256:` and has no 40-character commit. Skipped, and said so, when `actions.lock` exists | convenient, one line with a count |

- **`supabase-rls`:** `supabase/migrations/*.sql` in name order; comments, strings and function bodies removed; tables created in `public` (or without a schema), minus dropped ones, minus those with `enable row level security`. Important, one line: "N tables without row-level security, from the files, not confirmed on the database". Row-level security switched on by dynamic SQL (`execute`): `needs-you`, not a finding.

- [ ] **Step 1: Write the failing tests:** for each rule one planted file and one clean twin, plus:

```js
test('a run block with a "#" inside a string keeps the rest of the line', ...)
test('github.event.pull_request.number and .head.sha in run are clean', ...)
test('event text passed through env: and used as "$TITLE" is clean', ...)
test('create table inside a comment or a function body is not a table', ...)
test('a table created in one file and secured in a later one is clean; dropped is clean; renamed keeps its state', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/repo-files.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the three checks.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): self-running files, workflows and table security`.

---

### Task 8: Secrets in files and in history (gitleaks)

**Files:** Create `scripts/lib/doctor/gitleaks.mjs`, `scripts/lib/doctor/checks/leaks.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/leaks.test.mjs`

**Interfaces:** Consumes `ctx.tool`, `scanString`, `valueKind`, `jwtKind`, `pemKind`, `excerpt`, `finding`. Produces checks `leaks-files` (30 s) and `leaks-history` (45 s), both `when: 'full'`, run at the same time; `gitleaksConfig({history, paths}) -> TOML text`; `judgeHit(hit) -> {certainty: 'certain' | 'look' | 'drop', test: boolean}`.

A plain `gitleaks` run is not enough, and its exit code cannot be trusted: with a missing path, a wrong revision, a linked worktree's `.git` file or a partial clone it answers exit 0 and an empty list.

- **Files:** a temporary folder with a symlink `r` to the worktree, then `gitleaks dir <temp>/r/ --ignore-gitleaks-allow -f json -r - --no-banner --no-color -l warn --exit-code 9 --max-target-megabytes 1 --timeout 30`, from `/`. The trailing slash is required. The random root defeats `.gitleaksignore`; the config goes in `GITLEAKS_CONFIG_TOML`, which beats the project's `.gitleaks.toml`. Left out, as anchored and escaped path patterns: what git ignores (`ls-files -z -o -i --exclude-standard --directory`) except under `.claude/`, nested repositories, and `.claude/worktrees`. So an ignored `.env` is not scanned: secrets belong there.
- **History:** `gitleaks git <common folder> --ignore-gitleaks-allow -f json -r - --no-banner --no-color -l warn --exit-code 9 --timeout 45 --log-opts="--full-history --all --no-textconv --no-ext-diff --diff-filter=tuxdb"`, always on the common folder, never on a worktree's `.git`. Environment: the variables of Task 1, `GIT_ATTR_SOURCE` on the empty tree (else a `-diff` line in `.gitattributes` hides a file) and `core.bigFileThreshold=512k` (else the largest history did not finish in 300 s; with it 18 s). Filter drivers are blanked as in Task 1.
- **Config:** gitleaks' own rules without `sourcegraph-access-token` (it takes any 40 hex characters) and, for history, without `generic-api-key` (it gave 149 of 153 hits in one repository). Added: `tl-supabase-secret`, `tl-provider-token` (the certain formats of Task 2 that gitleaks has no rule for) and `tl-password-in-url` (local hosts and common development passwords allowed).
- **Result:** checked only when the path existed, stdout parses as a list, the code is 9 or 0, and no stderr line has ` ERR ` or ` FTL `. A timeout reports the hits it has and "only part was scanned". Skipped files over 1 MB (512 KB in history) are counted and said. A shallow clone: "only the downloaded history". A partial clone with an error: `needs-you`, "this clone does not hold all old files"; nothing is fetched. Tool missing, or older than 8.30.1: `needs-you` with `brew install gitleaks`.
- **Judging:** drop a hit when `valueKind` is not `real`, a JWT is `anon` or expired, or a `private-key` hit fails `pemKind`: on the owner's repositories all 82 of those were shell text. Firebase client files, tests, fixtures, examples and docs collapse into one line each. Keyword rules (`generic-api-key`, `gcp-api-key`, `curl-auth-*`, `jwt`, `aws-access-token`, `tl-password-in-url` and the like) are `look`; fixed formats are `certain`. From `generic-api-key` also drop hashes, UUIDs, constant names, words, and names that `secretName` refuses.
- **Findings:** one per file and rule, with a count. `pushed` comes from `for-each-ref --contains <commit> refs/remotes` for history, and from the file being tracked and unchanged on a remote branch for current files. Repeats are removed by `dropRepeats`. `Secret` and `Match` are hashed and masked in the function that reads them, then deleted.
- **What the project hides:** of our own hits, those with `gitleaks:allow` on the line, those in `.gitleaksignore`, and, only when the project has a `.gitleaks.toml`, those missing from a second run with it (20 s). One line: "This project hides N of these from secret scans".

- [ ] **Step 1: Write the failing tests** (they are skipped, and say so, when `gitleaks` is missing; Task 11 adds it to CI)

```js
test('found although hidden by a comment, .gitleaksignore (relative and absolute), .gitleaks.toml or .gitattributes -diff', ...)
test('the hidden count is right for each way', ...)
test('an ignored .env is not scanned; an ignored .claude/settings.local.json is', ...)
test('history: a deleted file, a stash, a commit made in a linked worktree', ...)
test('run from a linked worktree gives the same history hits', ...)
test('one value in a file and in history is one finding', ...)
test('a pushed commit is pushed, a local one is not', ...)
test('a key-shaped text in a shell script is dropped; eight real key kinds, also JSON-escaped, are kept', ...)
// with a fake gitleaks on PATH:
test('not checked, never clean: exit 0 with ERR on stderr, exit 1, 126, killed, broken JSON, version 8.18.0, missing', ...)
test('exit 1 with valid JSON on timeout: hits are reported and marked as partial', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/leaks.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it again. Expected: PASS. Then `node scripts/doctor.mjs scan . security` on this repository: no urgent item from its own tests.
- [ ] **Step 5:** Commit `feat(doctor): secrets in files and history`.

---

### Task 9: Vulnerable packages

**Files:** Create `scripts/lib/doctor/checks/packages.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/packages.test.mjs`

**Interfaces:** Consumes `ctx.tool`. Produces checks `npm-audit`, `pnpm-audit`, `uv-audit` (`when: 'full'`, `needsNetwork: true`, 45 s) and `other-lockfiles` (`when: 'quick'`), plus the pure readers `readNpmAudit(json, lock)`, `readPnpmAudit(json, manifest)`, `readUvAudit(json, lock)`, each `-> {ok, groups: [{direct, worst, advisories, fix, major, dev, malware}], reason?}`.

npm and pnpm never run in the project: `pnpm audit` executes the project's `.pnpmfile.cjs`, and a project `.npmrc` can send a token to its own registry and answer "clean". For every tracked lockfile, a private temporary folder gets only the lockfile and a reduced manifest, with the environment `{PATH, HOME: <temp>, XDG_CONFIG_HOME: <temp>}`:

- npm: `package.json` with only `name, version, dependencies, devDependencies, optionalDependencies, peerDependencies, workspaces`. `npm audit --json --package-lock-only --ignore-scripts --include=dev --include=optional --include=peer --audit-level=low --registry=https://registry.npmjs.org/ --userconfig=<temp>/empty --globalconfig=<temp>/empty-global --cache=<temp>/cache --logs-max=0 --update-notifier=false --fetch-retries=1 --fetch-timeout=15000`. Never `--offline`: it answers "clean". Success only with `auditReportVersion` 2 and a dependency count above 0 when the lockfile has packages.
- pnpm: lockfile major version 9 only, `package.json` `{"name":"doctor-audit","private":true}`, `pnpm audit --json --registry=https://registry.npmjs.org/`, plus `COREPACK_HOME` (the owner's), `COREPACK_ENABLE_NETWORK=0`, `COREPACK_ENABLE_AUTO_PIN=0`, `COREPACK_DEFAULT_TO_LATEST=0`, `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`. Never `--ignore-registry-errors`. Success only with `advisories` and `metadata`.
- uv: in the project, `uv audit --frozen --no-config --output-format json --preview-features audit-command,json-output` with `UV_PYTHON_DOWNLOADS=never`. Success only with `schema.version` `preview` and a `vulnerabilities` list.
- Another registry in `.npmrc` or `pnpm-workspace.yaml` (read as data, key names only): npm leaves those packages out and says how many; pnpm is `needs-you`, because it would send private names to npmjs.

One finding per lockfile and direct dependency: name, worst severity, number of advisories, the fix and whether it is a major version. Important; malware (CWE-506, or an OSV id starting `MAL-`) urgent, also when development-only; other development-only ones collapse into one count. Evidence: `<advisory id> <package>`, family `package`. Every failure is `needs-you` with a fixed sentence (offline, no lockfile match, pnpm does not start here). `other-lockfiles` names yarn, bun, deno, poetry, pdm, Pipenv, requirements, Cargo, Go, Ruby, Composer, CocoaPods, Swift, Gradle, Dart, NuGet and older pnpm lockfiles as `not-available`.

- [ ] **Step 1: Write the failing tests.** The readers run on recorded JSON in `tests/doctor/fixtures/audit/` (npm 11, pnpm 10 and 12, uv 0.13; public packages only). The commands run against a fake `npm`, `pnpm` and `uv` on `PATH` that record arguments, environment and folder:

```js
test('the project folder, .npmrc and .pnpmfile.cjs never reach the tool; the environment has no inherited variable', ...)
test('the temporary folder is gone afterwards, also after a timeout', ...)
test('15 vulnerable packages become 4 lines, one per direct dependency', ...)
test('a workspace\'s own dependency counts as direct', ...)
test('malware in a dev dependency is urgent; other dev ones are one collapsed count', ...)
test('not clean: exit 1 with an error object, empty stdout, dependency count 0, lockfile version 6, ENOLOCK', ...)
test('yarn.lock is named as not available', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/packages.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it again. Expected: PASS. Then one real run on this repository's own checkout (no lockfile: nothing to report).
- [ ] **Step 5:** Commit `feat(doctor): vulnerable packages without running project code`.

---

### Task 10: GitHub, deep scan and offers

**Files:** Create `scripts/lib/doctor/checks/github.mjs`, `scripts/lib/doctor/checks/offers.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/github.test.mjs`, `tests/doctor/offers.test.mjs`

**Interfaces:** Produces `parseRemote(url, resolveSshHost?) -> {kind: 'github' | 'other-host' | 'local' | 'unparsed', owner?, repo?, credential}`; checks `remote-credential` (quick), `github` (full, network, 10 s per call), `sensitive-branch` (quick), `deep-scan` (full); `ctx.facts.visibility`, saved in the state with its date and used by `classify` in later quick scans; `ctx.facts.deepScan`, printed as `deep_scan`; offers.

- **Calls:** `gh api --hostname github.com -i <path>` in a temporary folder, `GH_PROMPT_DISABLED=1`, `GH_NO_UPDATE_NOTIFIER=1`, `NO_COLOR=1`, without `GH_DEBUG`, `GH_HOST`, `GH_REPO`. First `repos/{o}/{r}`; then in parallel `dependabot/alerts?state=open&per_page=100`, `secret-scanning/alerts?state=open&per_page=100&hide_secret=true`, `code-scanning/alerts?state=open&per_page=100`, and, for a public repository, `branches/{default}`. Never `gh auth status` or `gh auth token`, never GraphQL (it answers 0 without permission), never the text `gh` prints on stderr.
- **Answers:**

| Answer | Becomes |
|---|---|
| `gh` missing, exit 4, HTTP 401, no HTTP line, rate limit (403 or 429) | `needs-you`, one fixed sentence each |
| 404 on the first call | `needs-you`: "the active gh account cannot see this repository, or it is gone" |
| Remote is not github.com | `not-available` |
| 200 with an empty list | clean |
| Dependabot 403 "disabled", or secret scanning 404 "disabled" on a public repository, and the account is admin | `needs-you`, all features in one line |
| The same without admin, 403 "not authorized", 404 "no analysis found", secret scanning on a private repository | `not-available` |
| Anything else | `needs-you` with the status number, never clean |

- **Findings:** Dependabot alerts, one finding per manifest and package, family `package`, evidence `<advisory id> <package>` as in Task 9, so that an alert the local audit already reports is not shown twice; malware urgent, else important. Open secret-scanning alerts: `pushed`, certain, so the class table decides. Code scanning: important from `high` up. Default branch without protection: only public, not a fork, not archived, admin; convenient. A renamed repository: convenient, with the new URL as a command. `remote-credential`: a token or password inside a remote URL; important; the URL is never printed.
- **`sensitive-branch`:** files changed since the merge base with `origin/HEAD` whose path has a word such as auth, login, session, oauth, permission, role, policy, payment, billing, checkout, webhook, secret, token, crypto; tests, docs and design tokens left out. Important, evidence is the paths, so a judged item returns only when more such files change. Next: `/security-review`. Needs `rev-parse --verify --quiet refs/remotes/origin/HEAD^{commit}`; without it the next step is `git remote set-head origin <branch>`. The text says that it reviews committed changes only.
- **`deep-scan`:** folders `CLAUDE-SECURITY-<8 digits>-<6 digits>` in each worktree root; the newest revision file with `mode` `scan.full` and an empty scope. Fact: date and `rev-list --count <commit>..HEAD`, "unverified" when its status says so, or `never`. Offer `claude-security:claude-security` with mode `ask`. Installed: key `claude-security@claude-plugins-official` in `<configDir>/plugins/installed_plugins.json`; not installed: the install line, once.

- [ ] **Step 1: Write the failing tests.** `gh` is a fake on `PATH` that answers from a table of recorded status lines and bodies (owner and repository names replaced):

```js
test('remote forms', () => { for (const [url, want] of URLS) assert.deepEqual(parseRemote(url, fakeSsh), want) }) // https, scp, ssh://, ssh alias, ssh.github.com, .git, trailing slash, local path, C:\, other host, token in user, password
test('every row of the answer table', ...)
test('an unknown status is never clean', ...)
test('visibility from a full scan decides the class in a later quick scan', ...)
test('no alert text, URL with a credential or gh stderr is in the output', ...)
test('sensitive-branch: src/auth/login.ts yes; docs/auth.md, tests/auth.test.ts, design-tokens.json no', ...)
test('sensitive-branch without origin/HEAD gives the one-line fix; a dangling origin/HEAD counts as missing', ...)
test('deep-scan: never; 12 commits since; a partial scan is ignored; an unknown commit shows the date only', ...)
```

- [ ] **Step 2:** Run both test files. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run them again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): GitHub state, last deep scan and offers`.

---

### Task 11: The skill, the docs and the evals

**Files:**
- Create: `skills/doctor/SKILL.md`, `evals/route-doctor/{prompt.md,graders/skill-fired.md,graders/no-other-skill.md}`, `evals/skip-security-review/{prompt.md,graders/no-skill.md}`
- Modify: `.claude-plugin/plugin.json` (version `1.2.0`, `./skills/doctor`), `CHANGELOG.md` (entry `## 1.2.0 — <release date>`; `/tech-lead:doctor` in the protected names; the state files and the output of `doctor.mjs` named as not promised), `README.md` (version line, commands table, optional tools, quick start, a section "`/tech-lead:doctor`" before "Loop mode", the folder layout), `SKILL.md` (list of sub-skills), `.github/workflows/ci.yml` (skill quality loop; a pinned `gitleaks` 8.30.1 with its checksum in the test job), `templates/rules-tech-lead.md`, `references/model-facts.md`, `evals/README.md`, the ten existing `no-other-skill.md` and `no-skill.md` graders, `scripts/checks/repo.mjs`
- Test: `tests/check.test.mjs`

**Interfaces:** Consumes the CLI of Task 4. Calls `node "${CLAUDE_PLUGIN_ROOT}/scripts/doctor.mjs"`.

Front matter: `name: doctor`; a description with "health check of the current project", "secrets saved where they should not be", "work that exists only on this machine" and a "Not for" clause (a security review of a diff, an error or failing test, a question about a library, the Claude Code setup itself); `argument-hint: "[security|work]"`; `effort: high`; `disallowed-tools: Agent Workflow AskUserQuestion`; no `allowed-tools`, no hooks.

What the skill tells the session, in this order:

1. Run `scan` with the groups named in the arguments. `fix`, `all`, `snooze`, `accept`, `off`, `on` and the groups of later stages: say that they come later, and run nothing.
2. Check every urgent item before printing it. A secret: work from the item's masked excerpt, file and rule; never open that file or line, never print, test or use the value. Anything else: read the code at the path. Record each with `judge`: `confirmed`, `important`, `convenient` or `dismissed`, with a reason.
3. Print the report in the owner's language and in the shape of the spec's example: title with stack and checks run, classes in order, at most ten items, each with one plain sentence, "Next:" and its id; then NEEDS YOU; `not_available` in one line; `stale` as "not re-checked"; the last deep scan; one closing question. No score. No item without a next step.
4. End the turn. Start no other skill, change no file, not even when the request already asked for a fix.
5. After the owner's next message: a hand-off through the Skill tool by its exact name (`security-review`, `claude-security:claude-security`, `tech-lead:quick`, `tech-lead`, `tech-lead:panel`), or a review as in `../../references/codex-review.md`. Claude Security is asked about first: it runs many agents. `/doctor` and `/skill-doctor` are only printed. Then scan again: an item closes only when its check passes.

It also holds the sections SkillEvaluator asks for: Purpose, Prerequisites, Instructions, Examples, Limitations, Troubleshooting (`not-a-repo`, `not-owned`, `state-busy`, `corrupt-state`).

- [ ] **Step 1: Write the failing check** in `scripts/checks/repo.mjs`, with a planted fault in `tests/check.test.mjs`: every skill in `plugin.json` is named in the CI skill loop, in the README commands table, among the protected names in `CHANGELOG.md` and in every `no-skill` grader. Today nothing fails when one is forgotten.
- [ ] **Step 2:** Add the skill and the manifest entry only. Run `node scripts/check.mjs`. Expected: FAIL, naming the four places.
- [ ] **Step 3:** Write the rest. `SKILL.md` has 19 characters left of its 24,000: replace the bullet that starts "`references/`" in the list of sub-skills (every file it names is named elsewhere) with "**`/tech-lead:doctor`**: a health check of the project: secrets, work at risk." In the rules template, the doctor row goes above row 5, and the Workflow opt-in line says "a `/tech-lead…` slash command other than `/tech-lead:doctor`". Graders match `tech-lead:doctor` with the prefix, because `/doctor` is a built-in command.
- [ ] **Step 4:** Run `node scripts/check.mjs`, `claude plugin validate --strict .`, and `skillevaluator quality-check <skill> --min-score 90` (version 1.5.0, as in CI) for `.` and `skills/doctor`. Expected: all pass, both grade A.
- [ ] **Step 5:** Commit `feat(doctor): the skill, docs and routing cases`.
- [ ] **Step 6 (paid, needs the owner's own yes with the price shown):** `claude plugin eval . --tag routing --runs 1 --model opus`. Expected: `route-doctor` and the guards pass, the existing cases score as before.

---

### Task 12: Acceptance on real repositories

**Files:** Create `tests/doctor/acceptance.test.mjs`; Modify `README.md` (measured numbers)

- [ ] **Step 1: One end-to-end test** over a fixture with every fault planted at once, and over its clean twin:

```js
test('planted: every check reports its fault; clean twin: no item at all', ...)
test('no eight characters of any planted secret in stdout, stderr or the state folder', ...)
test('the repository is byte for byte the same after quick and full scans', ...)
test('a project that hides a secret with .gitleaks.toml, .gitleaksignore, .gitattributes and a comment: it is found, and the count of hidden items is right', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/*.test.mjs` and `node scripts/check.mjs`. Expected: PASS.
- [ ] **Step 3:** Run `scan` on the owner's repositories (list, output and notes outside this repository). Record per repository the time of `--quick` and of the full scan. Limits: 10 s and 60 s.
- [ ] **Step 4:** Check by hand every urgent item and every important one. Limits: at most 1 in 10 urgent and 1 in 5 important items not worth acting on. Over the limit: fix the rule, add its case to that task's tests, run again. Only counts go into this repository.
- [ ] **Step 5:** One live session with ultracode on: `/tech-lead:doctor` starts no agent and no workflow, stops after the report, and `/security-review` starts after the next message.
- [ ] **Step 6:** Review by Codex as in `references/codex-review.md`, with `/code-review high` as the second look (this handles secrets, so the stakes are high). At most three rounds.
- [ ] **Step 7:** Commit `test(doctor): acceptance`, then ask the owner about the PR.
