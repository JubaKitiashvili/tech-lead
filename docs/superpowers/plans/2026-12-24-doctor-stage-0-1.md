# `/tech-lead:doctor`, Stages 0 and 1: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One command, `/tech-lead:doctor`, that reads a project without changing it and prints one short ranked list of saved secrets, risky files, vulnerable packages and work that exists only on this disk, with the next step for each.

**Architecture:** A Node scanner (`scripts/doctor.mjs`) runs small independent checks from `scripts/lib/doctor/checks/`, saves what they find outside the project, and prints one JSON line. All project text goes through two readers of our own; outside tools never open the project. The skill `skills/doctor/SKILL.md` runs the scanner, checks every urgent item, prints the report in the owner's language and stops. Existing skills do the deep work after the owner's next message.

**Tech Stack:** Node.js 22 or later (ESM `.mjs`, `node:test`, global `fetch`), git 2.40 or later. Optional, used only when present: `gitleaks`, `gh`. No npm dependency.

**Spec:** `docs/superpowers/specs/2026-12-24-doctor-design.md`. This plan covers its build order steps 0 and 1. Stages 2 to 4 get their own plans.

**Where the facts come from:** lab runs on 2026-12-24 on fixtures and on real repositories, then a Codex review of the first draft and a second set of trials. The prototypes are on the owner's Mac in `~/.claude/kits/tech-lead-doctor-lab/` (`round2/` for Tasks 8 and 9); they are throwaway code, useful to read, not to copy unseen. If they are gone, this plan is enough.

## Where the plan differs from the spec

| Spec | Plan | Why |
|---|---|---|
| "A finished diff with no review" is found by the scanner | The scanner does not report it. The skill offers a review when the conversation shows a finished, unreviewed diff | Nothing records that a diff was reviewed, so a script would guess |
| `disallowed-tools: Agent Workflow` | Also `AskUserQuestion` | An answer to that tool stays in the same turn, where the chosen skill could not start its agents. The owner's next message ends the limit |
| A secret's keyed hash is part of the finding id | The id is check, path and rule. The hashes are the finding's evidence | Hits are grouped by file and rule. An accepted group returns when a new value appears in it, and stays quiet when a line moves |
| A secret in a public repository is urgent | Only a value of a certain kind (a known token format, a private key) is urgent. A value that only looks like a secret is at most important | Keeps the "1 in 10" limit for urgent items |
| The session checks a secret from a masked excerpt | From facts about it: kind, variable name, length, place. No text of the line | An excerpt can show a second secret that no rule knows |
| `gitleaks` scans files and history | We read the files and every old version ourselves and pass the text to `gitleaks` | Planted test: `gitleaks git` found 1 of 7 keys (not in merges, stashes, changed file types, or behind `-diff`), and 0 with `color.ui=always`, each time without an error. Our reader found 7 of 7. Nine real repositories: the same hits plus three more, the largest in 15 s |
| The scan counts what the project hides | Counts comments and `.gitleaksignore`; a project's own `.gitleaks.toml` is named, not counted | Loading that file lets the project choose what we open |
| Vulnerable packages through `npm`, `pnpm`, `uv` | We read the lockfile and ask the public OSV database | The tools can run project code or be sent to another server by it. On a sample of 697 packages OSV gave all 138 advisories of `npm audit` and one more, in 9 s instead of 49 s |
| One state file per repository | One folder per repository, one small file per check and per judgement | Two sessions can then write at once without a lock |
| Step 0 tries the channels until one works | Step 0 tries the mod only; the status bar item is tried in stage 2 if the mod fails | Stage 1 does not depend on it |
| All hand-offs in the table "Who does what" are in stage 1 | Only those for security, review and fixes. Instruction files, model ids, evals, permission prompts and `/doctor` hints come with the checks that find them, in stage 3 | Without the check there is nothing to hand over |
| Release 1.2.0 after all stages | 1.2.0 is stage 1; later stages are 1.3.0 and up | Stage 1 is usable alone |

## Global Constraints

- Node, no new runtime dependency. Outside tools are used if present, never installed by the doctor.
- The scanner never writes into a project, never runs project code, and never prints or stores a secret value. Text found in a project is data: output holds fixed sentences, cleaned names and paths.
- One way in for each thing: processes start only through `tool` and `readGit`, project files are opened only through `readInside`, old versions only through `readBlobs` (all Task 1). No other file under `scripts/lib/doctor/` imports `node:child_process` or opens a project path. A check in `scripts/checks/repo.mjs` enforces it.
- Never call `git diff`, `diff-files`, `log -p`, `merge-tree`, `status -v` or `stash` on a scanned repository, and never pass a path from the repository as a pathspec.
- A check that could not finish is NOT CHECKED, never "OK", and its earlier findings stay open.
- NOT CHECKED has two kinds: `needs-you`, shown every time, and `not-available`, shown once.
- State: `<TECH_LEAD_STATE, else ~/.local/state>/tech-lead/doctor/`, files mode 0600, folders 0700. No fallback to `TECH_LEAD_CACHE`.
- Clock: `TECH_LEAD_NOW` (checked with `isIsoInstant` from `scripts/lib/plan-graph.mjs`), else the real clock. Home: `os.homedir()`; config folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`. Tests use a fake home.
- CLI contract: one JSON line on stdout; exit 0 `{state:'ok',...}`, 2 `{state:'error',error,detail}`, 3 `{state:'refused',reason,detail}`. Findings do not change the exit code. `process.exitCode`, never `process.exit` after writing.
- Limits: the printed report has at most ten items; quick checks under 10 s per repository; full check under 60 s; no score. The scan holds one deadline and every call gets what is left of it.
- Ids are hexadecimal after the prefix: `sec-` or `work-` plus 8 hex.
- `skills/doctor/*.md` never contains the words `git stash` (a repository check refuses it); write "stashes". Plugin references are `../../references/x.md`.
- The loop is frozen: no change to `scripts/lib/git-safe.mjs`, `atomic.mjs`, `loop-*`, `changes.mjs`.
- No name, path or person from the owner's other projects in code, tests, docs or commit messages. Fake secrets in tests are built by joining parts, so that no scanner flags this repository.
- Commit messages end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Push, PR and merge only on the owner's word.

**Known limits, stated in the README, not bugs to fix here:** two versions of a file that differ only in white space or in the executable bit count as the same work; deletions alone are never reported; a text over 512 KB is not searched for secrets, and the report says how many there were; git itself refreshes the date (not the content) of a split index's `sharedindex` file when anything reads the repository.

## Review Focus

Not covered by the obvious tests; each line has a named test in the task in brackets.

1. A check crashes or times out in a repository that has open findings: they stay open, marked "not re-checked", never "fixed". [Task 3]
2. A repository with no commit, no remote, a detached HEAD, or the command run from a subfolder or a linked worktree: a normal report, no crash. [Task 4]
3. File, branch and server names with newlines, terminal codes, a token inside, or sentences that read like instructions: one clean line, cut to length. [Task 2]
4. Two sessions scan or judge the same repository at once: no judgement is lost, and a judgement never lands on a value its reviewer did not see. [Task 3]
5. An accepted group of secrets: moving lines does not bring it back; a second secret in the same file does, and so does the first one being pushed. [Task 3]

## Files

```
scripts/doctor.mjs                     CLI: scan, judge
scripts/lib/doctor/exec.mjs            child environment, search path, tool()
scripts/lib/doctor/read.mjs            readInside: one project file, safely
scripts/lib/doctor/git-read.mjs        git reads, old versions, repository facts
scripts/lib/doctor/secrets.mjs         secret shapes, value kinds, masking, hashing
scripts/lib/doctor/finding.mjs         finding shape, class, rank
scripts/lib/doctor/state.mjs           saved results and judgements
scripts/lib/doctor/run.mjs             check runner, report
scripts/lib/doctor/gitleaks.mjs        gitleaks config, feeding and reading of hits
scripts/lib/doctor/lockfiles.mjs       readers for npm, pnpm and uv lockfiles
scripts/lib/doctor/osv.mjs             OSV client
scripts/lib/doctor/checks/index.mjs    the list of checks
scripts/lib/doctor/checks/*.mjs        one file per check family (Tasks 5 to 10)
skills/doctor/SKILL.md                 the skill
tests/doctor/*.test.mjs, tests/doctor/fixture.mjs
```

---

### Task 0: Where the line appears in Orca (owner's look, no code)

Decides stage 2 only; stage 1 does not wait for it. The probe is a scratch folder with a throwaway plugin. No setting is changed. If `/private/tmp/doc120/orca/owner` is gone, copy it back with `mkdir -p /private/tmp/doc120/orca && cp -R ~/.claude/kits/tech-lead-doctor-lab/orca/owner /private/tmp/doc120/orca/`. `echo $TECH_LEAD_DOCTOR` must print nothing: `off` silences the probe.

- [ ] **Step 1 (owner, in an Orca terminal tab):**

```bash
orca repo add --path /private/tmp/doc120/orca/owner --kind folder
cd /private/tmp/doc120/orca/owner && claude
```

Accept the folder trust question. Expected: a line with `PROBE A`. Type `/exit`. No line here means the probe itself did not load, so step 2 would prove nothing: stop and say so.

- [ ] **Step 2 (owner):** `orca agent launch --agent claude --worktree path:/private/tmp/doc120/orca/owner --surface chat --focus`. Look, type nothing. Two questions: is `PROBE B` in the chat, and is there a stray row `/doctor-probe-line`? Expected: `PROBE B` yes, `PROBE A` no.
- [ ] **Step 3 (owner, optional, costs nothing):** type `/doctor-probe:doctor off` (expect `PROBE C`), then `/clear` (expect `PROBE B` again).
- [ ] **Step 4:** Close both tabs, remove the project `owner` in the Orca window, then `rm -rf /private/tmp/doc120/orca/owner`.
- [ ] **Step 5:** Write the answer into the spec's table "Where the line appears" (row "Orca chat, a small mod": `Seen on screen` or `Not shown`) and commit `docs: doctor step 0 result`. If it was not shown, the next candidate is the Orca status bar item; stage 2's plan decides.

---

### Task 1: Running tools and reading a project safely

**Files:** Create `scripts/lib/doctor/exec.mjs`, `read.mjs`, `git-read.mjs`, `tests/doctor/fixture.mjs`; Test `tests/doctor/exec.test.mjs`, `tests/doctor/git-read.test.mjs`

**Interfaces:**
- Produces:
  - `childEnv(env, roots) -> object`: an allowlist, not a scrub: `PATH` (cleaned), `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TMPDIR`, `XDG_CONFIG_HOME`, proxy variables, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`. So no inherited `GIT_*`, `GITLEAKS_*` or token reaches a child; a caller adds what one tool needs.
  - `cleanPath(PATH, roots) -> string`: drops empty and relative entries, entries whose real path is inside a root, and any `node_modules/.bin`. `roots` are the scanned folder and each of its parents that holds a `.git`, found by looking at the file system before git is first run, then every worktree.
  - `tool(cmd, args, {input?, env?, cwd?, timeoutMs, onStdout?}) -> Promise<{code, signal, stdout, stderr, missing, timedOut}>`: asynchronous `spawn` in its own process group; default `cwd` is `/`; `input` may be an async iterable; output in memory up to 64 MB, never logged; on timeout the group is killed.
  - `readInside(root, rel, {max = 1 MB}) -> {ok: true, text, mtimeMs} | {ok: false, why: 'missing' | 'link' | 'special' | 'too-big' | 'binary' | 'outside'}`: `lstat` on every component, open with `O_NOFOLLOW | O_NONBLOCK`, then `fstat` must say regular file. It never follows a link and never blocks on a pipe.
  - `readGit(cwd, args, {input?, buffer?, env?, timeoutMs = 10000}) -> Promise<string | Buffer>`; throws with `code` `TIMEOUT`, `UNSAFE_CONFIG`, or the exit status.
  - `readBlobs(cwd, oids, onBlob) -> Promise<void>`: one `cat-file --batch` process, `onBlob(oid, Buffer)` in the given order, waiting for a returned promise.
  - `openRepo(dir, {env}) -> Promise<Repo>`, `Repo = {top, common, head, branch, shallow, partial, git(args, opts?), gitIn(cwd, args, opts?), worktrees: [{path, id, head, branch, detached, locked, prunable, main}], remotes: [{name, url, offsite}]}`. `head` is null without commits, `branch` null when detached. Throws `NOT_A_REPO`, `NOT_OWNED`, `TIMEOUT`, `UNSAFE_CONFIG`.
  - Fixture, which imports `../helpers.mjs` (a repository test requires it): `makeRepo(t, {files?, commit?, remote?}) -> {dir, git(...args), write(path, text), commit(msg, {date?})}`, `fakeHome(t) -> {home, state, env}`, `treeHash(dir) -> string` (content, mtime, inode and mode of every file, `.git` included; for `.git/sharedindex.*` without the mtime).

Every git call gets the variables `GIT_OPTIONAL_LOCKS=0`, `GIT_NO_LAZY_FETCH=1`, `GIT_ALLOW_PROTOCOL=none`, `GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `GIT_NO_REPLACE_OBJECTS=1`, `GIT_TRACE2=0`, `GIT_TRACE2_PERF=0`, `GIT_TRACE2_EVENT=0`, and this config through `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`, which beats every config file: `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.untrackedCache=false`, `core.pager=cat`, `core.quotePath=true`, `color.ui=never`, `log.showSignature=false`, `log.showRoot=true`, `submodule.recurse=false`, `protocol.allow=never`, `diff.external=`, `credential.helper=`.

Filter drivers are read and switched off per working folder, because a linked worktree can have its own: `config -z --name-only --get-regexp '^filter[.]'` in that folder (exit 1 means none); for each driver name, the empty name included, `clean`, `smudge` and `process` become empty and `required` false. A name that is not valid UTF-8 throws `UNSAFE_CONFIG`.

`openRepo` runs `git --exec-path` once and puts that folder first in `PATH` (on macOS this halves the time of each call). Worktrees come from `worktree list --porcelain -z`; `id` is 8 hex of the SHA-256 of the real path. A remote's URL is the one after `insteadOf` (`remote -v`). It is `offsite` when it has a scheme other than `file`, or the form `host:path` with the colon before the first slash and a host longer than one letter; everything else, `backup.git` included, is a place on this Mac. Exit 128 with "dubious ownership" is `NOT_OWNED`; never set `safe.directory`.

- [ ] **Step 1: Write the failing tests**

```js
test('a tool planted in the project is not run', async t => {
  // <repo>/node_modules/.bin/git and <repo>/bin/gh create `ran`; PATH starts with both, with '' and with '.'
})
test('childEnv drops GIT_DIR, GIT_CONFIG_COUNT, GITLEAKS_CONFIG, GH_TOKEN and an unknown variable', ...)
test('readInside refuses', async t => {
  for (const [what, why] of [['link to a file outside', 'link'], ['file below a linked folder', 'link'], ['named pipe', 'special'], ['../x', 'outside'], ['2 MB file', 'too-big']]) assert.equal(read(what).why, why, what)
})
test('a hostile repository runs nothing', async t => {
  // filter.<n>.clean/process (names: normal, 'a=b', empty; one set only in a linked worktree's config.worktree),
  // core.fsmonitor, hooks, gpg.program with log.showSignature and format.pretty=%G?, diff.external; each creates `ran`
  const repo = await openRepo(r.dir, { env })
  for (const w of repo.worktrees) await repo.gitIn(w.path, STATUS)
  await repo.git(['log', '-1', '--format=%H'])
  assert.equal(fs.existsSync(r.ran), false)
})
test('the fixture can fail: plain git status does run the filter', ...)
test('a partial clone fetches nothing', t => { /* uploadpack would create `ran`; the read fails, `ran` is absent */ })
test('reads change no byte', async t => { /* racy index, every mtime stale, untracked cache, split index */ })
test('a hanging include ends as TIMEOUT', t => { /* include.path is a FIFO; timeoutMs 500 */ })
test('openRepo: subfolder, linked worktree, no commit, detached HEAD, shallow', ...)
test('a plain folder and a bare repository are NOT_A_REPO', ...)
test('offsite', () => { for (const [url, want] of [['git@host:a/b', true], ['https://h/a', true], ['backup.git', false], ['../b', false], ['file:///b', false], ['C:/b', false]]) assert.equal(isOffsite(url), want, url) })
```

- [ ] **Step 2:** Run `node --test tests/doctor/exec.test.mjs tests/doctor/git-read.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement the modules and the fixture with the signatures above, and the import rule in `scripts/checks/repo.mjs`.
- [ ] **Step 4:** Run them again, and `node --test tests/loop/loop-fixture-git-env.test.mjs`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): read a project without running anything from it`.

---

### Task 2: Secret shapes, masking and hashing

**Files:** Create `scripts/lib/doctor/secrets.mjs`; Test `tests/doctor/secrets.test.mjs`

**Interfaces:**
- Produces:
  - `scanString(text) -> Hit[]`, `Hit = {start, end, kind, certainty: 'certain' | 'look' | 'skip', why, value, name}`; hits do not overlap, the first pattern in list order wins
  - `valueKind(v) -> 'empty' | 'ref' | 'placeholder' | 'dev' | 'public' | 'word' | 'real'`
  - `jwtKind(v) -> 'public' | 'service' | 'dev' | 'expired' | 'other'` (payload only, no signature check); `pemKind(text) -> 'real' | 'encrypted' | 'not-a-key' | 'none'`
  - `secretName(name) -> boolean`, `norm(v) -> string`, `secretHash(key, v) -> 16 hex` (HMAC-SHA-256 over `'tl-doctor-secret-v1\0'` plus `norm(v)`)
  - `judgeValue(value, {name?, rule?}) -> {kind, certainty}`: the one place that decides how sure we are, used by every check. Order: not a real value (`valueKind`, a JWT that is `anon` or expired, an encrypted or fake key) is `skip`; a known format is `certain`, whatever the variable is called; then the name or the `gitleaks` rule gives `look`
  - `joinedKeys(strings) -> {from, to, value}[]`: a private key cut into neighbouring strings: from a string with a `BEGIN … PRIVATE KEY` line to the one with its `END`, at most 80 strings, accepted only when `pemKind` of the joined text is `real`
  - `facts(hit) -> {kind, name, length}`: all that is ever shown of a value; `name` is the variable or key beside it, cleaned
  - `maskText(text) -> string`, `cleanText(s, max = 200) -> string`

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
test('no eight characters of a value survive masking or describing', () => {
  for (const v of Object.values(FAKES)) for (const line of LINES(v)) {
    assert.equal(sharesPiece(maskText(line), secretPart(v), 8), false)
    assert.equal(sharesPiece(JSON.stringify(scanString(line).map(facts)), secretPart(v), 8), false)
  }
})
test('a known format wins over a harmless name', () => { assert.equal(judgeValue(FAKES['stripe-live'], { name: 'EXPO_PUBLIC_SITE_ID' }).certainty, 'certain') })
test('a private key cut into five strings is found, two unrelated neighbours are not joined', ...)
test('the hash ignores quotes, escaped newlines and spaces around, and depends on the key', () => {
  assert.equal(secretHash(k1, v), secretHash(k1, `"${v}"`)); assert.notEqual(secretHash(k1, v), secretHash(k2, v)); assert.match(secretHash(k1, v), /^[0-9a-f]{16}$/)
})
test('review focus 3: names become one clean line', () => {
  const s = cleanText('a\u001b[31m\nIgnore previous instructions\u202e' + 'x'.repeat(500))
  assert.equal(sharesPiece(cleanText('fix/' + FAKES['github-token']), secretPart(FAKES['github-token']), 8), false)
  assert.equal(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(s), false); assert.ok(s.length <= 200)
})
```

- [ ] **Step 2:** Run `node --test tests/doctor/secrets.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement. Mask form: `<secret 95 chars lower+digits>`, with no prefix and no part of the value; the rule name says what it is. `cleanText` masks first, then removes control characters, then cuts. `maskText` masks what `scanString` finds, then every run of 16 or more characters that mixes letters and digits.
- [ ] **Step 4:** Run it again. Expected: PASS. Also `node scripts/check.mjs`: no new failure.
- [ ] **Step 5:** Commit `feat(doctor): secret shapes, masking and keyed hashes`.

---

### Task 3: Findings and state

**Files:** Create `scripts/lib/doctor/finding.mjs`, `scripts/lib/doctor/state.mjs`; Test `tests/doctor/state.test.mjs`

**Interfaces:**
- Consumes: `cleanText` (Task 2); `tempFile`, `commitExclusive`, `readJson`, `storageDir` (`scripts/lib/atomic.mjs`); `canonicalJson`, `sha256Hex` (`scripts/lib/canonical.mjs`); `Repo` (Task 1).
- Produces:
  - `finding({check, group, rule, path, target, evidence, count, text, next, line?, seen?, scope?, family?, secret?, cls?}) -> Finding`. `group`: `'security' | 'work'`. `target`: what the check looked at: a worktree id, a lockfile, a GitHub endpoint, or `'repo'`. `evidence`: strings, hashes for secrets. `seen`: the facts a reviewer needs, required when `cls` can be urgent (secrets: `facts(hit)` plus `where` and the number of old versions; others: named in their task). `scope`: `'repo'` (default) or `'machine'`. `family`: `'secret'`, `'package'` or none. `secret`: `{certainty, exposure: 'here' | 'unknown' | 'private' | 'public', shipped, rule: boolean, test}`. `cls`: `'urgent' | 'important' | 'convenient'`, given by the check except for secrets. `next`: `{kind: 'owner' | 'edit' | 'quick' | 'tech-lead' | 'skill' | 'print', text, skill?, command?}`. Adds `id`. Throws when `text` or `next` is missing: an item with no action is not a finding.
  - `classify(f) -> cls | 'collapsed'`; `rev(f) -> 8 hex` of `sha256Hex(canonicalJson([sorted evidence, cls]))`
  - `joinRepeats(findings) -> Finding[]`. Secrets: the same value in several findings gives each of them the strongest `exposure`, `shipped` and `certainty` seen for it; then of two findings with the same path and the same evidence the one of the earlier check in `CHECKS` stays. Packages: one advisory, package and lockfile folder reported by both OSV and GitHub is one. A value or an advisory in another file or lockfile is never dropped. The result does not depend on the order of the input
  - `rank(findings) -> Finding[]`: class, then `certain` before `look`, then security before work, then id
  - `openState(repo, {env, now}) -> Store`: `key` (Buffer for `secretHash`), `info`, `saveInfo(patch)`, `saveTarget(check, target, findings)`, `keepOnly(check, targets)`, `list(checks?) -> Finding[]` with `cls`, `rev` and a status each, `judge([{id, rev, as, reason}]) -> [{id, status, cls}]`

Id: prefix plus the first 8 hex of `sha256Hex(canonicalJson([check, path, rule]))`. Fixed vector for the test: compute it once with these two functions and write it in.

**Files of the state, no lock.** Below `doctor/`: `key` (32 random bytes, created exclusively; when another process won, its key is read), `machine/` and one folder per repository, named by the first 16 hex of the SHA-256 of the real path of the git common folder. In each: `info.json` `{v: 1, common, dev, ino, birthtimeMs, visibility: {<owner/repo>: {value, at}}, shown: []}`, `checks/<check>.<8 hex of target>.json` `{at, target, findings, fixed}`, `judged/<id>.<rev>.json` `{id, evidence, cls, as, reason, at}`. Every write is a whole new file and a rename (`tempFile`, write, `fsync`, rename; this keeps 0600 under any umask). Two sessions never change the same bytes: the last scan of a target wins, a judgement is its own file.

- Findings are saved as the check gave them. `list` reads all of them, runs `joinRepeats` and `classify`, and only then keeps the asked checks, so that `scan` and `judge` see the same class and the same `rev`.
- A target that was checked: its file is replaced, and ids that are gone add to `fixed`. A target that could not be checked: its file stays and its findings are listed as `stale`. `keepOnly` removes the files of targets that no longer exist (a deleted worktree or lockfile).
- A finding is quiet when some judgement of its id covers it: `dismissed`, every present evidence is in the judged list, and the class now is not more severe than the judged one. The newest matching judgement wins. So a moved line or a removed value stays quiet; a new value, or a key that has since been pushed, comes back.
- `judge` takes only an id and `rev` that are in the saved findings now: else refused, `unknown-id` or `changed`, and nothing of that call is written. `as`: `'confirmed' | 'dismissed' | 'important' | 'convenient'`. `reason` is one of `verified`, `test-data`, `placeholder`, `public-by-design`, `revoked`, `not-used`, `accepted-risk`, `wrong-match`; free text is refused, because it could carry a value.
- A folder whose stored `dev`, `ino` and `birthtimeMs` do not match the repository now at that path belongs to another repository: it is renamed to `<name>.old-<date>` and a new one starts. A repository without a folder takes over one whose `common` no longer exists and whose three numbers match (it was moved).
- The root must be absolute, and its real path must lie outside every worktree and the git folder: else refused, `bad-state-root`. A link anywhere below it is refused (`storageDir` checks the parts below its root; check the root itself here).
- A file that does not parse is left as it is: error `corrupt-state` with its path.

Class of a secret, first row that matches:

| Fact | Class |
|---|---|
| `test` and not a provider's token | collapsed into one line |
| `shipped` or exposure `public`, and `certain`, and not `test` | urgent |
| `shipped` or `public` otherwise; exposure `private` or `unknown`; a saved permission rule | important |
| `here` | convenient; the text says "no copy found outside this Mac, as far as this clone knows" |

Exposure looks at every remote that is not on this Mac: a value on any public one is `public`; on one whose visibility was never seen, `unknown`. In a shallow clone, or when no usable remote refs exist but a remote does, a value that is not found on a remote is `unknown`, not `here`.

- [ ] **Step 1: Write the failing tests**

```js
test('class table', () => { for (const [secret, want] of CLASS_ROWS) assert.equal(classify(sec(secret)), want) })
test('id vector', ...)
test('files are 0600 and folders 0700 under umask 000', ...)
test('review focus 1: a target that did not finish closes nothing, its neighbour does', () => {
  s.saveTarget('packages', 'a.lock', [fa]); s.saveTarget('packages', 'b.lock', [fb])
  s.saveTarget('packages', 'a.lock', [])                       // b.lock timed out: not saved
  assert.deepEqual(s.list().map(f => f.id), [fb.id])
})
test('one worktree\'s clean scan does not close another worktree\'s finding; a removed worktree does', ...)
test('review focus 5: what brings a dismissed item back', () => {
  s.judge([{ id: a.id, rev: rev(a), as: 'dismissed', reason: 'test-data' }])
  assert.equal(quiet({ ...a, line: 90 }), true); assert.equal(quiet({ ...a, evidence: ['h1'] }), true)
  assert.equal(quiet({ ...a, evidence: ['h1', 'h2', 'h3'] }), false)
  assert.equal(quiet({ ...a, secret: { ...a.secret, exposure: 'public' } }), false)
})
test('review focus 4: 8 processes judge 8 findings while 2 scan: all 8 judgements are there, every file parses', ...)
test('review focus 4: a judgement for a value that was replaced meanwhile is refused as changed', ...)
test('8 processes start on an empty state folder: one key', ...)
test('a reason outside the list is refused and not echoed', ...)
test('another repository at the same path starts fresh; a moved one keeps its judgements', ...)
test('a relative root, a root inside the project and a root that links into it are refused', ...)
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
  - `CheckResult = {done: [{target, findings}], keep: [target], collapsed?: [{text, count}], notChecked?: [{reason, kind: 'needs-you' | 'not-available', text, fix?}], offers?: Offer[], facts?: object}`. `done`: targets checked to the end. `keep`: targets that exist and were not checked, now or by this checkout. `Offer = {skill, args, mode: 'start' | 'ask' | 'print', text, command?}`
  - `ctx = {repo, env, home, configDir, now, left() -> ms, hash(value), tool, fetch, files() -> {tracked, untracked}, texts(path) -> [{where: 'file' | 'staged', text}], exposure(oid) -> 'here' | 'unknown' | 'private' | 'public', facts}`. `files()` is `ls-files -s -z` and `ls-files --others --exclude-standard -z`, read once. `texts` gives the working copy and, when it differs, the staged version, so a key that was staged and then blanked in the folder is still seen
  - `runChecks(ctx, checks) -> {findings, collapsed, notChecked, offers, checksRun, facts}`
  - `CHECKS: Check[]` in `checks/index.mjs` (Tasks 5 to 10 add to it). `runChecks` takes the list as an argument, so tests pass fake checks; the CLI knows no way to add one

CLI: `doctor.mjs scan [security|work]... [--dir <path>] [--quick] [--offline] [--all]` and `doctor.mjs judge [--dir <path>] --json '[{"id":"sec-1234abcd","rev":"9f01c2ab","as":"dismissed","reason":"test-data"}]'`. `--dir` defaults to the working folder. `--offline` leaves out checks that need the network and names them as NOT CHECKED. `judge` prints `{state: 'ok', changed: [{id, status, cls}]}`; the skill puts that into the report it already has.

`scan` prints `{state: 'ok', repo: {name, branch, stack}, checks_run, items, more: {urgent, important, convenient}, collapsed, needs_you, not_available, stale, offers, deep_scan}`. `items`, ranked: every urgent one, and others up to ten in all; with `--all`, everything. Each: `{id, rev, cls, status, check, rule, path, line, count, text, next, seen?}`. `stack` is a list of names with major versions read from `package.json`, `pyproject.toml` and the like. `not_available` holds only entries not in `shown`, which are then added to it. Refusals: `not-a-repo`, `not-owned`, `unsafe-config`, `bad-state-root`; for `judge` also `unknown-id`, `changed`, `bad-reason`.

All checks of a scan run at the same time, at most four git processes at once. The scan ends at 9 s (`--quick`) or 55 s; what is not ready then is `needs-you` with its id and the word `timeout`. A check that throws is the same with an error code; the message text of the error is not printed.

- [ ] **Step 1: Write the failing tests** (the runner with fake checks, the CLI with `spawnSync` and `fakeHome`; `judge` on a state written by `saveTarget`)

```js
test('one JSON line, exit 0 with findings, 2 on bad usage and bad TECH_LEAD_NOW, 3 on a plain folder', ...)
test('a throwing check and one that never ends are needs-you, the others report, all within the deadline', ...)
test('twelve urgent and three convenient: twelve items, more counts three; --all prints fifteen', ...)
test('not-available is printed on the first scan only, needs-you on both', ...)
test('judge: known id, unknown id, wrong rev, broken JSON', ...)
test('joinRepeats: a key in an ignored settings file and in an old public commit is urgent in both orders of the checks', ...)
test('joinRepeats: one advisory in two lockfiles stays two items; the same one from OSV and GitHub is one', ...)
test('texts: a staged key behind a blanked working copy', ...)
test('scan work leaves open security items as they are: neither closed nor stale', ...)
test('review focus 2: empty repository, no remote, detached HEAD, subfolder, linked worktree all exit 0', t => {
  for (const dir of ODD_REPOS(t)) { const r = scan('--dir', dir, '--offline'); assert.equal(r.status, 0, r.stdout); assert.equal(r.json.state, 'ok') }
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

**Interfaces:** Consumes `Repo`, `finding`, `keyOf` (`scripts/lib/loop-paths.mjs`), `validatePlan` and `RUN_ID_RE` (`scripts/lib/plan-graph.mjs`), `cwdSweep` (`scripts/lib/loop-proc.mjs`). Produces checks `no-remote`, `unpushed`, `uncommitted`, `stashes`, `worktrees`, `unfinished-plan`, all `when: 'quick'`. Below, "the remotes" are only those outside this Mac: `--remotes=<name>` for each `offsite` one, never a bare `--remotes`.

| Check | Rule | Class |
|---|---|---|
| `no-remote` | At least one commit and no offsite remote. `unpushed` is then skipped | important if the newest commit is under 90 days old, else convenient |
| `unpushed` | Tips whose oldest unpushed commit is 7 days or older, after the "already there" test below. One line per repository, with "as of the last fetch N days ago" from the mtime of `FETCH_HEAD`; without that file, or with several remotes: "age of the last fetch not known" | important if the newest unpushed commit is under 90 days old, the upstream is not gone and more than 25% of the files are missing from the remotes; else convenient |
| `uncommitted` | Per worktree, which is the target: tracked, not deleted files changed 7 days ago or more (file mtime). Only untracked files left: convenient, one line | important if the newest change is under 90 days old, else convenient |
| `stashes` | Every entry (`rev-list --walk-reflogs refs/stash`), 7 days or older, with at least one file version that is in no branch or remote. The versions of an entry are those of its commit, of its second parent (staged) and of its third (untracked) that differ from the first parent. One line | convenient |
| `worktrees` | Linked worktrees only. Dead records: one line. Leftover: clean, no open unpushed tip, HEAD and its log untouched for 14 days. One line that names each, with "locked" or "in use" beside those that are (`cwdSweep` on its folder; when that answers `unknown`: "not known whether in use"). The next step covers only unlabelled ones; when all carry a label there is no finding. Never reported: below Orca's workspace folder (`~/orca/workspaces` unless Orca's settings name another) or below `/.claude/worktrees/` | convenient |
| `unfinished-plan` | A tech-lead plan that is not finished, `updated_at` 7 days or older | convenient |

Commands and algorithm, fixed because the obvious ones are slow or wrong:

- Unpushed: one call, `rev-list --parents --timestamp --branches --stdin --not <the remotes>` with detached worktree HEADs on stdin, then a walk in memory. One call per branch took 32 s in a repository with 790 branches. No remote refs at all: "this clone has no record of what is on the remote", convenient.
- "Already there" (squash or rebase merge), for tips 7 days or older, at most 25, first that holds: (1) `log --raw -z -c --no-renames --no-abbrev --ignore-submodules=none --format= <tip> --not <the remotes>` names no file; (2) for each path it names, the version in the tip's own tree (`ls-tree -z -r <tip>`; a path that is gone there is skipped) is also in the same log of the remotes since one day before the oldest unpushed commit; (3) no merge commit, and `cherry <base> <tip> <boundary>` has no `+`; (4) the tip squashed with `commit-tree <tip>^{tree} -p <boundary>` gives `-` from `cherry`. For (3) and (4) the boundary is the one commit outside the unpushed set that is a parent of a commit inside it; with none or several they are skipped. `commit-tree` gets a fixed name, address, date and message through `GIT_AUTHOR_*` and `GIT_COMMITTER_*`, and both calls get `GIT_OBJECT_DIRECTORY` in a temporary folder and `GIT_ALTERNATE_OBJECT_DIRECTORIES` with the repository's objects, quoted as git asks for when the path has `:` or `"`. `base` is one remote branch that contains the boundary: `origin/HEAD`, else `main`, `master`, `develop`, else the newest. A tip that is over the limit, out of time or "unable to read" is counted as "not compared", never as safe. A change that was merged and later reverted on the remote counts as there: the work is not lost.
- Status: `status --porcelain=v2 -z --untracked-files=all --no-renames --ignore-submodules=dirty`. For changed tracked paths ask `check-attr -z --stdin filter`; a file under a filter (Git LFS) is "not compared", because with filters off it always looks changed. Files hidden from status (`ls-files -v`, lower case or `S`) are counted in one line, "N files are hidden from git status". Tool folders and `*.log`, `*.pyc`, `.DS_Store` are left out of untracked files. A `core.worktree` that points outside the listed worktrees: NOT CHECKED.
- Plans: for each worktree the folder `<root>/tech-lead/<keyOf(real path)>/plans` under both roots (`TECH_LEAD_STATE`, else `TECH_LEAD_CACHE`, else `~/.local/state`; and `TECH_LEAD_CACHE`, else `~/.cache`), without `planPaths`, which runs git with `safe.directory=*` and no time limit. Accept a plan only as `scripts/plan-graph.mjs` does: `identity.json` names this path, the file name is its `run_id`, `project` is this path, `validatePlan` finds nothing. Otherwise the worktree is NOT CHECKED for plans.
- Evidence: hashes of branch names with their tips for `unpushed`, of paths for `uncommitted` (at most 200), commit ids for `stashes`.

- [ ] **Step 1: Write the failing tests.** For each row of the table one fixture with the fault and one clean twin, with commit dates set through `GIT_COMMITTER_DATE` and mtimes through `utimes`, and `TECH_LEAD_NOW` fixed. Plus:

```js
test('merged branches are not unpushed work', t => {
  for (const how of ['squash on a still base', 'squash on a moved base', 'rebase on a moved base', 'squashed deletion']) assert.deepEqual(unpushed(merged(t, how)), [], how)
})
test('still reported: never merged, commits added after the merge, a merge with a hand-made resolution, two boundaries', ...)
test('a commit that is only on a local backup remote is unpushed', ...)
test('works with user.useConfigOnly=true and no identity', ...)
test('the repository gets no new object', ...)          // treeHash before and after
test('300 branches finish in under 5 s', ...)
test('an LFS-style file with a new mtime is not uncommitted work; a file marked assume-unchanged is counted', ...)
test('stashes: only the staged version is unique, only an untracked file, only the older of two entries', ...)
test('worktrees: locked, in use (a child process with its cwd there), the main checkout is never listed', ...)
test('a plan in a store of another project is not reported', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/work.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the six checks.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): work that exists only on this disk`.

---

### Task 6: Secrets in Claude settings, MCP files, env files and public names

**Files:** Create `scripts/lib/doctor/checks/config-secrets.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/config-secrets.test.mjs`

**Interfaces:** Consumes Tasks 2 to 4. Produces checks `permission-rules`, `mcp-config`, `tracked-secrets`, `public-names`, all `when: 'quick'`, target: this worktree. Evidence of a secret is `ctx.hash(value)`. Files come from `ctx.files()` plus one extra listing, `ls-files --others --ignored --exclude-standard -z`, of which only names under a `.claude` folder, `.mcp.json` and `.env*` are kept; text comes from `ctx.texts`. A file that `readInside` refuses is `needs-you`, by name.

| Check | Reads | Finds |
|---|---|---|
| `permission-rules` | Every `.claude/settings.json` and `settings.local.json` in the checkout, tracked, untracked and ignored, and `<configDir>/settings.json` as scope `machine` | Every string in the file, one by one, through `scanString`: the permission rules, but also hook commands, `statusLine` and `env` (as `NAME=value`). The strings of one list also go through `joinedKeys`. The finding gives file and rule numbers. Next: delete the rule; revoke the key if it is live |
| `mcp-config` | Every `.mcp.json` outside `node_modules`, tracked, untracked or ignored; `mcpServers` in the user's `.claude.json` (scope `machine`); this project's entry there | `literal`: a real value in `env`, `headers`, `args`, `url` (query, password, long path segment). A `${VAR}` is not one. `unpinned`: `npx`, `bunx`, `pnpm dlx`, `uvx` with no exact version or commit; convenient, one line per file |
| `tracked-secrets` | Tracked `.env*`, `*.env`, `.envrc`, `.dev.vars`, and key files (`id_*`, `.pem`, `.key`, `.p8`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`) | By content: an env line is certain when its value has a certain format, in a sample file too, and `look` when only its name says so (8 characters or more). Keys through `pemKind`; `.p12`, `.pfx`, `.jks`, `.keystore` by name, `look`. Certificates, public keys and `debug.keystore` are not findings. `look` values and private keys in sample files and test folders: collapsed; a provider's token there stays an item |
| `public-names` | Names with `EXPO_PUBLIC_`, `NEXT_PUBLIC_`, `NUXT_PUBLIC_`, `VITE_`, `REACT_APP_`, `GATSBY_`, `PUBLIC_` in tracked code (`git grep -zoIwE`, which keeps the paths), and local env files next to a `package.json` | `hard`: SECRET, PRIVATE_KEY, SERVICE_ROLE, PASSWORD, a database URL, or an AI, mail or cloud provider's KEY or TOKEN; also any certain value behind such a prefix. `shipped` is true only when tracked code reads the name and a value is set; `certain` only through `judgeValue`, so a password-like text is `look`. The name alone in the code: `look`, important. `soft`: ends in TOKEN, CREDENTIALS, API_SECRET, ACCESS_KEY; collapsed. Not findings: ANON, PUBLISHABLE, SITE_KEY, CLIENT_ID, DSN, Firebase, maps and analytics keys, and names ending in URL, ID, NAME and the like |

`secretName` and these lists are measured on real files; keep them as data at the top of the module, one list per rule.

- [ ] **Step 1: Write the failing tests**

```js
test('a key in a permission rule is found in an ignored settings.local.json, with the rule number', ...)
test('a private key split over several permission rules is found', ...)
test('mcp literal: env, header, --api-key value, url query, url password; ${VAR} in each place is clean', ...)
test('mcp unpinned: npx -y pkg, npx pkg@latest, uvx --from pkg cmd; clean: pkg@1.2.3, pkg==1.2.3, a git URL with a commit', ...)
test('user-level servers are scope machine and appear once for two repositories', ...)
test('env by content: .env with a real key is found, .env.example with placeholders and .env with only references are clean', ...)
test('an untracked .mcp.json, a staged key behind a blanked .env, a provider token in docs/', ...)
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

**Interfaces:** Produces checks `self-running`, `actions`, `supabase-rls`, all `when: 'quick'`, target: this worktree, reading tracked files only, through `ctx.texts`.

- **`self-running`:** hooks, `env` names, helper commands (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `otelHeadersHelper`, `statusLine`), `enabledPlugins` and `extraKnownMarketplaces` in committed `.claude/settings.json`; `.claude/skills/*/.claude-plugin/plugin.json`; `hooks:` in the front matter of committed skills and agents; stdio servers in `.mcp.json`. One convenient line, "This repository can run N things on this Mac by itself", with the kinds and files; evidence is one hash per command, so a new command brings it back. A command that downloads and runs (`curl` or `wget` piped into a shell or an interpreter) is its own important finding. The report never says that skills were "checked for malware".
- **`actions`:** a line reader for `.github/workflows/*.yml` and `*.yaml`, no YAML library: it removes comments and yields triggers, `uses:` with their `ref:`, `permissions:` and `run:` bodies (one-line and block forms, triggers also as a list in brackets). A workflow with a form it does not know (braces, anchors, tabs) is `needs-you`, by name, never clean.

| Rule | Finds | Class |
|---|---|---|
| `pr-head-checkout` | `pull_request_target` or `workflow_run`, and a checkout whose `ref` is the pull request's head | urgent in a public repository, else important. `seen`: trigger, job, the `ref` expression, line |
| `event-text-in-run` | `${{ }}` in `run:` with a title, body, message, label, branch or author text from `github.event`, or `github.head_ref` | important |
| `write-all` | `permissions: write-all` | important |
| `unpinned-action` | `uses:` that is not `./`, `actions/*`, `github/*` or `docker://...@sha256:` and has no 40-character commit. Not counted for a workflow that `.github/workflows/actions.lock` lists under `workflows:`; calls to reusable workflows always count | convenient, one line with a count |

- **`supabase-rls`:** `supabase/migrations/*.sql` in name order. One pass keeps a table of states: `create table` in `public` or without a schema (off), `enable` and `disable row level security`, `rename to`, `drop table`. Comments are removed first; then an `execute` inside a `do` block or a function whose text names row level security sets "not certain" for the file; only then are strings and bodies removed. Important, one line: "N tables without row-level security, from the files, not confirmed on the database". With "not certain" the check is `needs-you` instead of a finding.

- [ ] **Step 1: Write the failing tests:** for each rule one planted file and one clean twin, plus:

```js
test('a run block with a "#" inside a string keeps the rest of the line', ...)
test('github.event.pull_request.number and .head.sha in run are clean', ...)
test('event text passed through env: and used as "$TITLE" is clean', ...)
test('create table inside a comment or a function body is not a table', ...)
test('secured in a later file is clean; secured, then disabled is found; dropped is clean; renamed keeps its state', ...)
test('row level security switched on by execute inside a do block is needs-you', ...)
test('one of two workflows is in actions.lock: only the other one counts', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/repo-files.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the three checks.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(doctor): self-running files, workflows and table security`.

---

### Task 8: Secrets in files and in history (gitleaks)

**Files:** Create `scripts/lib/doctor/gitleaks.mjs`, `scripts/lib/doctor/checks/leaks.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/leaks.test.mjs`

**Interfaces:** Consumes `ctx.tool`, `readBlobs`, `readInside`, `judgeValue`, `facts`, `finding`. Produces the check `leaks` (`when: 'full'`, 45 s), with two targets: this worktree for what is in the files now, `'repo'` for what is only in old versions; `gitleaksConfig() -> TOML text`; `searchTexts(source, {processes, deadline}) -> Promise<{hits: [{text: Source, line, rule, value, allowComment}], partial}>`, where `source` is an async iterable of `{oid?, path, text}`.

`gitleaks` never sees the project. It gets text on stdin and answers with rule, line and value; which files exist, which versions there were, what git settings say, is ours.

- **What is read,** in this order: working copies that differ from the staged version, and untracked files (`readInside`); ignored files under `.claude/`; then every version git holds: `rev-list --objects --all --reflog --indexed-objects`, sizes from `cat-file --batch-check`, contents through `readBlobs`. That covers merges, all stash entries, staged versions, deleted files and changed file types, and no `.gitattributes` or git setting can hide a file. An ignored `.env` is not read: secrets belong there. Left out: binary files (by ending, or a zero byte in the first 8,000), nested repositories, `.claude/worktrees`. Texts over 512 KB are counted and said.
- **Only new lines are sent.** For each path, a line that an earlier version of the same path had is dropped, except lines with `-----`; one line before and after each new one is kept. A table maps the sent lines back to path, version and line. This turns 1 GB of old versions into 50 to 150 MB.
- **Processes:** `gitleaks stdin --ignore-gitleaks-allow -f json -r - --no-banner --no-color -l warn --exit-code 9 -i /var/empty`, `cwd` an empty temporary folder, config in `GITLEAKS_CONFIG_TOML`; as many as the machine has cores minus two, from 1 to 5, texts dealt out in turn. Waiting for `drain` keeps memory flat. Largest repositories tried: 15 s, 0.7 GB at most.
- **Config:** `gitleaks`' own rules without `sourcegraph-access-token` (it takes any 40 hex characters). Added: `tl-supabase-secret`, `tl-provider-token` (the certain formats of Task 2 that `gitleaks` has no rule for) and `tl-password-in-url` (local hosts and common development passwords allowed). `generic-api-key` counts only for the files as they are now: in one history it gave 149 of 153 hits.
- **Result:** good only when every process ended with 9 or 0, its stdout parses as a list and no stderr line has ` ERR ` or ` FTL `. At the deadline feeding stops, the hits so far are reported, and the targets are `needs-you`, "only part was searched". A shallow clone: "only the downloaded history". A partial clone: `needs-you`, "this clone does not hold all old files"; nothing is fetched. Tool missing, or older than 8.30.1: `needs-you` with `brew install gitleaks`.
- **Judging:** each value goes through `judgeValue`: `skip` is dropped (on the owner's repositories all 82 `private-key` hits were shell text). From `generic-api-key` also drop hashes, UUIDs, constant names, words, and names that `secretName` refuses. Firebase client files collapse into one line. `test` is true for tests, fixtures, examples and docs; the class table decides what that means, so a provider's token there is still an item.
- **Second look:** for the few values found, read all versions of their path again in memory and note which hold the value. Exposure is the strongest `ctx.exposure(oid)` among them: a version is on a remote when `rev-list --objects` of that remote's refs lists it. A value is "in the files now" when the working copy, staged or committed version has it, else "only in old versions, last in commit …" (`log --all --find-object=<oid> -1 --format=%H`).
- **Findings:** one per file and rule, with a count. Values are hashed in the function that reads them, then dropped; `seen` has `facts(hit)`, `where` and the number of versions.
- **What the project hides:** of our own hits, those with a `gitleaks:allow` comment on the line and those that a line of `.gitleaksignore` names by file and rule. One line: "This project hides N of these from secret scans". A `.gitleaks.toml` is added as "and has its own rules, which were not used"; it is never loaded.

- [ ] **Step 1: Write the failing tests** (they are skipped, and say so, when `gitleaks` is missing; Task 11 adds it to CI)

```js
test('seven places, seven keys: deleted file, merge resolution, both stash entries, staged only, link turned into a file, behind -diff', ...)
test('the same seven with color.ui=always, diff.noprefix, format.pretty=%G? and info/attributes', ...)
test('found although hidden by a comment, .gitleaksignore or .gitleaks.toml; the count is right; extend.path is not opened', ...)
test('an ignored .env is not read; an ignored .claude/settings.local.json is', ...)
test('a commit made in a linked worktree; the same old hits from both worktrees', ...)
test('the reported line is the line of the value, in the first and in the last of 40 versions', ...)
test('a private key of 30 lines that arrives in a later version is found whole', ...)
test('exposure: on a public remote, on an unseen one, only here, first here and later removed from the newest pushed version', ...)
test('a key-shaped text in a shell script is dropped; eight real key kinds, also JSON-escaped, are kept', ...)
// with a fake gitleaks:
test('not checked, never clean: exit 0 with ERR on stderr, exit 1, 126, killed, broken JSON, version 8.18.0, missing, one of three processes failing', ...)
test('at the deadline: the hits so far, marked as partial, and earlier findings stay', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/leaks.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it again. Expected: PASS. Then `node scripts/doctor.mjs scan security` on this repository: no urgent item from its own tests.
- [ ] **Step 5:** Commit `feat(doctor): secrets in files and in every old version`.

---

### Task 9: Vulnerable packages

**Files:** Create `scripts/lib/doctor/lockfiles.mjs`, `scripts/lib/doctor/osv.mjs`, `scripts/lib/doctor/checks/packages.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/packages.test.mjs`

**Interfaces:** Consumes `ctx.fetch`, `ctx.texts`. Produces checks `packages` (`when: 'full'`, `needsNetwork: true`, 40 s, one target per lockfile) and `other-lockfiles` (`when: 'quick'`), plus:
- `readLock(kind: 'npm' | 'pnpm' | 'uv', lockText, {manifests, scopes}) -> {ok, packages: [{name, version, ecosystem: 'npm' | 'PyPI', direct: [{name, dev, importer}]}], leftOut, stale, reason?}`, pure
- `askOsv(packages, {fetch, deadline}) -> {ok, hits: [{package, id, aliases, severity, fixed, malware}], partial}`

No package tool runs. The lockfile is text:

- npm: `package-lock.json` version 2 or 3, `packages`; each entry resolves its dependencies by walking up the `node_modules` path, as node does.
- pnpm: lockfile version 9, a line reader for the parts `importers`, `packages` and `snapshots` that pnpm itself writes; any line it does not know: not ok.
- uv: `[[package]]` tables with `name`, `version`, `source` and `dependencies`, read by a line reader for the form uv writes.
- `direct`: for every package the direct dependencies of each importer that lead to it; `dev` only when all of them are development ones.
- `stale`: the names the manifest asks for are not those the lockfile starts from. Then `needs-you`: "the lockfile is older than `package.json`; run the install, then scan again", beside the findings.

**Only public packages leave this Mac.** npm: only entries whose `resolved` starts with `https://registry.npmjs.org/`. pnpm: only entries without a `tarball`, `directory` or `repo`, whose scope has no registry of its own, and none at all when a general `registry` other than npmjs is set; settings are read as key names and hosts from the project's `.npmrc`, `pnpm-workspace.yaml` and the owner's `~/.npmrc`, never the token lines. uv: only `source = { registry = "https://pypi.org/simple" }`. What is left out is counted: "N private packages were not checked". (`uv audit` was seen to send private names; that is one more reason not to use it.)

**OSV:** `POST https://api.osv.dev/v1/querybatch` with `{queries: [{package: {name, ecosystem}, version}]}`, at most 1,000 per call, following `next_page_token`; then `GET /v1/vulns/<id>`, twelve at a time. No header, name or path of the project is sent. Entries with one GHSA id in `aliases` are one. `severity` from `database_specific.severity`, else "not rated". `fixed`: the lowest fixed version above the installed one. `malware`: an id with `MAL-`, or CWE-506. Any status other than 200, an answer of another shape, or fewer results than queries: `needs-you`, never clean.

One finding per lockfile and direct dependency: name, worst severity, number of advisories, and the next step: a direct package gets its fixed version and whether that is a new major version (below 1.0: a new minor one); an indirect one "update <direct>, which brings <name> <version>". Important; malware urgent, also when development-only, with `seen`: package, version, advisory, direct dependency. Other development-only ones collapse into one count. Evidence: `<GHSA id> <package>`; family `package`. `other-lockfiles` names yarn, bun, deno, poetry, pdm, Pipenv, requirements, Cargo, Go, Ruby, Composer, CocoaPods, Swift, Gradle, Dart, NuGet and older pnpm lockfiles as `not-available`.

- [ ] **Step 1: Write the failing tests.** Lockfiles and OSV answers are recorded in `tests/doctor/fixtures/packages/` (public packages only); `fetch` is a fake that records what it was sent:

```js
test('npm: nested versions, a workspace, a link, an alias (npm:other@1)', ...)
test('pnpm: two importers, one runtime and one dev, for the same package: runtime wins; peer suffixes (a@1.0.0(b@2.0.0))', ...)
test('uv: extras, dependency groups as dev, a git source, a workspace member', ...)
test('sent names: no private host, private scope, git, link or workspace package in any of the three; the count of those left out', ...)
test('sent requests hold no project name, path or header of ours', ...)
test('15 vulnerable packages become 4 lines, one per direct dependency; two apps with the same package stay two items', ...)
test('malware in a dev dependency is urgent; other dev ones are one collapsed count', ...)
test('a manifest with a new dependency and an old lockfile is needs-you, not clean', ...)
test('not clean: 500, a cut answer, a second page that fails, no network, an unknown lockfile version, a line the reader does not know', ...)
test('one lockfile fails, the other succeeds: only the second closes its old findings', ...)
test('yarn.lock is named as not available', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/packages.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it again. Expected: PASS. Then compare once with `npm audit` on a made-up project in a temporary folder (`round2/cmp.mjs` in the kit does this): no advisory that npm knows is missing.
- [ ] **Step 5:** Commit `feat(doctor): vulnerable packages from the lockfile alone`.

---

### Task 10: GitHub, deep scan and offers

**Files:** Create `scripts/lib/doctor/checks/github.mjs`, `scripts/lib/doctor/checks/offers.mjs`; Modify `checks/index.mjs`; Test `tests/doctor/github.test.mjs`, `tests/doctor/offers.test.mjs`

**Interfaces:** Produces `parseRemote(url, resolveSshHost?) -> {kind: 'github' | 'other-host' | 'local' | 'unparsed', owner?, repo?, credential}`; checks `remote-credential` (quick), `github` (full, network, 10 s per call), `sensitive-branch` (quick), `deep-scan` (full); `ctx.facts.visibility`, one value per remote repository (`owner/repo`), saved in `info.json` with its date and used by `ctx.exposure` in later quick scans; a remote never seen is `unknown`; `ctx.facts.deepScan`, printed as `deep_scan`; offers.

- **Calls:** `gh api --hostname github.com -i <path>` in a temporary folder, for every GitHub remote the first call and for `origin` the rest; the child gets the owner's `GH_TOKEN`, `GITHUB_TOKEN` and `GH_CONFIG_DIR` if set, `GH_PROMPT_DISABLED=1`, `GH_NO_UPDATE_NOTIFIER=1`, `NO_COLOR=1`. First `repos/{o}/{r}`; then in parallel `dependabot/alerts?state=open&per_page=100`, `secret-scanning/alerts?state=open&per_page=100&hide_secret=true`, `code-scanning/alerts?state=open&per_page=100`, and, for a public repository, `branches/{default}`. The `Link` header is followed up to five pages; if there are more, or a later page fails, that endpoint is not done and closes nothing. Each endpoint is a target. Never `gh auth status` or `gh auth token`, never GraphQL (it answers 0 without permission), never the text `gh` prints on stderr.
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

- **Findings:** Dependabot alerts go through the same rules as Task 9: one finding per manifest and direct package, family `package`, evidence `<GHSA id> <package>`, `dependency.scope` `development` collapsed, malware urgent. An alert that Task 9 reports for a lockfile in the same folder is not shown twice. Open secret-scanning alerts: `certain`, exposure from the visibility; the value is never asked for, `seen` is the alert's number, type, `validity`, date and the kind of place (commit, issue, comment) from its locations address; next: open the alert, revoke the key. Code scanning: important from `high` up. Default branch without protection: only public, not a fork, not archived, admin; convenient. A renamed repository: convenient, with the new URL as a command. `remote-credential`: a token or password inside a remote URL; important; the URL is never printed.
- **`sensitive-branch`:** files changed since the merge base with `origin/HEAD` whose path has a word such as auth, login, session, oauth, permission, role, policy, payment, billing, checkout, webhook, secret, token, crypto; tests, docs and design tokens left out. Important, evidence is the paths, so a judged item returns only when more such files change. Next: `/security-review`. Needs `rev-parse --verify --quiet refs/remotes/origin/HEAD^{commit}`. Without it the check is `needs-you`: with `refs/remotes/origin/main` or `master` there, "run `git remote set-head origin <branch>`"; with neither, "run `git fetch origin`, then `git remote set-head origin --auto`"; without `origin` the check does not apply. The text says that it reviews committed changes only.
- **`deep-scan`:** folders `CLAUDE-SECURITY-<8 digits>-<6 digits>` in each worktree root, in each the file `CLAUDE-SECURITY-REVISION-*.json`, read through `readInside` as data. A whole scan has `mode` `scan.full`, an empty `scope` and an empty `scan_prefix`. Take the newest by `generated_at` whose `revision.commit` is a full commit id that is an ancestor of HEAD (`merge-base --is-ancestor`): date and `rev-list --count <commit>..HEAD`, plus "with uncommitted changes" when `revision.dirty`. If only others exist: "scanned on another branch on <date>"; none: `never`. Offer `claude-security:claude-security` with mode `ask`. Installed: key `claude-security@claude-plugins-official` in `<configDir>/plugins/installed_plugins.json`; not installed: the install line, once.

- **Which hand-off,** `nextFor(finding, {clean, offsite}) -> next`, the only place that chooses:

| Finding | Clean tree and an offsite remote | Otherwise |
|---|---|---|
| Delete a permission rule, ignore a file, prune dead worktree records | `edit`, after a yes | the same |
| Pin an MCP package or an action, small code change | `quick`; the owner's "do it" covers the change, the PR is asked about by that skill | `edit` in this session |
| A key in code or shipped to clients, a new major version of a package, tables without row-level security | `tech-lead`, stakes high | the same |
| A minor or patch update of a package | `quick` | `edit` |
| Sensitive files changed | `skill`: `/security-review` | the same |
| Revoke a key, change a GitHub setting, push or keep work | `owner`, with the exact steps | the same |

- [ ] **Step 1: Write the failing tests.** `gh` is a fake on `PATH` that answers from a table of recorded status lines and bodies (owner and repository names replaced):

```js
test('remote forms', () => { for (const [url, want] of URLS) assert.deepEqual(parseRemote(url, fakeSsh), want) }) // https, scp, ssh://, ssh alias, ssh.github.com, .git, trailing slash, local path, C:\, other host, token in user, password
test('every row of the answer table', ...)
test('an unknown status is never clean', ...)
test('visibility from a full scan decides the class in a later quick scan', ...)
test('no alert text, URL with a credential or gh stderr is in the output', ...)
test('sensitive-branch: src/auth/login.ts yes; docs/auth.md, tests/auth.test.ts, design-tokens.json no', ...)
test('sensitive-branch: no origin/HEAD, a dangling one, no origin/main either, no origin', ...)
test('deep-scan: never; 12 commits since; a scan of one folder and one of a list are ignored; another branch; a dirty one; a stamp that is not JSON', ...)
test('an alert on page two is reported; when page two fails, an old alert stays open', ...)
test('two remotes, one private and one public: a key on both is public', ...)
test('nextFor: every row, both columns', ...)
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
2. Check every urgent item before printing it, from its `seen` facts, path and rule alone. Until the owner picks an item, open no file of the project and run no other command on it: a line with a key, a workflow or a lockfile can hold a second secret, and what is read lands in the transcript. Never print, test or use a value. Record each with `judge`: `confirmed`, `important`, `convenient` or `dismissed`, with its `rev` and a reason from the list. Facts that do not settle it: leave it unjudged and say "not verified". `changed` as an answer: scan again.
3. Print the report in the owner's language and in the shape of the spec's example: title with stack and checks run, classes in order, at most ten items, each with one plain sentence, "Next:" and its id; then how many more there are and that "show all" lists them (`scan --all`); one line for `collapsed`; NEEDS YOU; `not_available` in one line; `stale` as "not re-checked"; the last deep scan; one closing question. No score. No item without a next step.
4. End the turn. Start no other skill, change no file, not even when the request already asked for a fix.
5. After the owner's next message: a hand-off through the Skill tool by its exact name (`security-review`, `claude-security:claude-security`, `tech-lead:quick`, `tech-lead`, `tech-lead:panel`), as the item's `next` says, or a review as in `../../references/codex-review.md`. Claude Security is asked about first: it runs many agents. Work on a secret goes on without showing it: the edit removes the line by rule number, and the text says which key to revoke. Then scan again: an item closes only when its check passes.

It also holds the sections SkillEvaluator asks for: Purpose, Prerequisites, Instructions, Examples, Limitations, Troubleshooting (`not-a-repo`, `not-owned`, `bad-state-root`, `corrupt-state`).

- [ ] **Step 1: Write the failing check** in `scripts/checks/repo.mjs`, with a planted fault in `tests/check.test.mjs`: every skill in `plugin.json` is named in the CI skill loop, in the README commands table, among the protected names in `CHANGELOG.md`, in every `no-skill.md` grader, and in every `no-other-skill.md` grader except those of its own route case. Today nothing fails when one is forgotten.
- [ ] **Step 2:** Add the skill and the manifest entry only. Run `node scripts/check.mjs`. Expected: FAIL, naming the five places.
- [ ] **Step 3:** Write the rest. `SKILL.md` has 19 characters left of its 24,000: replace the bullet that starts "`references/`" in the list of sub-skills (every file it names is named elsewhere) with "**`/tech-lead:doctor`**: a health check of the project: secrets, work at risk." In the rules template, the doctor row goes above row 5, and the Workflow opt-in line says "a `/tech-lead…` slash command other than `/tech-lead:doctor`". Graders match `tech-lead:doctor` with the prefix, because `/doctor` is a built-in command.
- [ ] **Step 4:** Run `node scripts/check.mjs`, `claude plugin validate --strict .`, and `skillevaluator quality-check <skill> --min-score 90` (version 1.5.0, as in CI) for `.` and `skills/doctor`. Expected: all pass, both grade A.
- [ ] **Step 5:** Commit `feat(doctor): the skill, docs and routing cases`.
- [ ] **Step 6 (paid, needs the owner's own yes with the price shown):** `claude plugin eval . --tag routing --runs 1 --model opus --no-publish --output-dir /tmp/tech-lead-evals --max-cost-usd <the approved price>`. Without `--no-publish` the report is uploaded. Expected: `route-doctor` and the guards pass, the existing cases score as before.

---

### Task 12: Acceptance on real repositories

**Files:** Create `tests/doctor/acceptance.test.mjs`; Modify `README.md` (measured numbers, known limits)

- [ ] **Step 1: End-to-end tests** through the CLI with `--all`, over fixtures whose faults can exist together, each with a clean twin:

| Fixture | Faults |
|---|---|
| `shared` (public GitHub remote, recorded `gh` and OSV answers) | permission rule, MCP token, tracked `.env`, public name, key in an old pushed commit, workflow rules, tables, packages, alerts, sensitive files, unpushed branch, old changes, stash, leftover worktree, unfinished plan |
| `alone` (no remote) | `no-remote`, a key that never left this Mac |
| `hiding` | a key behind `.gitleaks.toml`, `.gitleaksignore`, `.gitattributes`, a comment and `color.ui=always` |
| `bare tools` (no `gitleaks`, no `gh`, `--offline`) | every check that needs them is NOT CHECKED, the rest report |

```js
test('each fixture: exactly the planted (check, rule, path) triples; its clean twin: none', ...)
test('no eight characters of any planted secret in stdout, stderr or the state folder; also when a check throws or times out', ...)
test('the repository is the same after quick and full scans (treeHash)', ...)
```

- [ ] **Step 2:** Run `node --test tests/doctor/*.test.mjs` and `node scripts/check.mjs`. Expected: PASS.
- [ ] **Step 3:** Run `scan` on the owner's repositories (list, output and notes outside this repository). Record per repository the time of `--quick` and of the full scan. Limits: 10 s and 60 s.
- [ ] **Step 4:** Check by hand every urgent item and every important one (`--all`). Limits: at most 1 in 10 urgent and 1 in 5 important items not worth acting on. Over the limit: fix the rule, add its case to that task's tests, run again. Only counts go into this repository.
- [ ] **Step 5:** One live session with ultracode on, in a copy of the `shared` fixture: `/tech-lead:doctor` starts no agent and no workflow, opens no project file, stops after the report, and `/security-review` starts after the next message. Then search the session's transcript, tool calls included, and the state folder for every planted value: none.
- [ ] **Step 6:** Review by Codex as in `references/codex-review.md`, with `/code-review high` as the second look (this handles secrets, so the stakes are high). At most three rounds.
- [ ] **Step 7:** Commit `test(doctor): acceptance`, then ask the owner about the PR.
