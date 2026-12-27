// tests/doctor/state.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fakeHome, makeRepo, tempDir } from './fixture.mjs'
import { classify, finding, FIXES, joinRepeats, rank, rev } from '../../scripts/lib/doctor/finding.mjs'
import { fileNamed } from '../../scripts/lib/doctor/checks/work-common.mjs'
import { REAL } from './leaks-fixture.mjs'
import { openRepo } from '../../scripts/lib/doctor/git-read.mjs'
import { openState } from '../../scripts/lib/doctor/state.mjs'
import { sha256Hex } from '../../scripts/lib/canonical.mjs'

const LIB = new URL('../../scripts/lib/doctor/', import.meta.url).href
// The system's own temporary folder has a name that looks like a secret, so its path is not kept.
let plainDirs = 0
function plainDir(t) {
  const dir = path.join(fs.realpathSync('/tmp'), `tl-state-${process.pid}-${++plainDirs}`)
  fs.mkdirSync(dir, { mode: 0o700 })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const isRoot = process.getuid?.() === 0
const T = n => `2026-12-24T${String(n).padStart(2, '0')}:00:00.000Z`
const h = seed => sha256Hex(`h${seed}`).slice(0, 16)
const ORDER = ['permission-rules', 'tracked-secrets', 'leaks', 'packages', 'github']
const W1 = 'aaaa1111', W2 = 'bbbb2222'
const FILES = { wt: W1, name: 'files' }, HISTORY = { wt: null, name: 'history' }, MACHINE = { wt: null, name: 'user', scope: 'machine' }

const value = (seed, more) => ({ hash: h(seed), certainty: 'certain', on: [], unsure: false, shipped: false, ...more })
// A secret as a check gives it.
const secret = (more = {}) => finding({
  check: 'leaks', group: 'security', rule: 'github-token', path: 'src/config.js', target: FILES, count: 1, text: 'A key in src/config.js',
  fix: 'key-in-code', seen: { kind: 'github-token', name: '', length: 40 }, family: 'secret', values: [value(1)], ...more,
})
// Something else, with a class of its own.
const plain = (more = {}) => finding({
  check: 'packages', group: 'security', rule: 'web lodash', path: 'pnpm-lock.yaml', target: FILES, evidence: [h('e')], count: 1, text: 'A package',
  fix: 'package', cls: 'important', ...more,
})
// A secret as `list` sees it: the exposure is known.
const known = (values, more) => ({ ...secret(more), values: values.map((v, i) => ({ ...value(i + 1), exposure: 'here', ...v })) })

// A Repo with what the state looks at. Real ones are used where git matters.
function place(t, { remotes = [], ids = [W1, W2], dir = path.join(tempDir(t), 'repo') } = {}) {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  const worktrees = ids.map((id, i) => ({ id, path: i ? `${dir}-${id}` : dir }))
  return { top: dir, common: path.join(dir, '.git'), worktrees, remotes: remotes.map(([name, url]) => ({ name, url, pushUrls: [url], offsite: true })) }
}
// A state root and a function that opens it, as a scan at hour `at` in worktree `wt` does.
function setUp(t, options) {
  const { env, state, home } = fakeHome(t), repo = place(t, options)
  return { env, state, home, repo, open: (at = 10, more = {}) => openState(more.repo ?? repo, { env, now: T(at), wt: W1, order: ORDER, ...more }) }
}
const doctorOf = state => path.join(state, 'tech-lead', 'doctor')
const filesBelow = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map(entry => ({ file: path.join(entry.parentPath, entry.name), isFile: entry.isFile() }))
const refused = (code, more = {}) => e => { assert.equal(e.code, code, e.stack); for (const [name, re] of Object.entries(more)) assert.match(e[name], re); return true }
const idsOf = list => list.map(f => f.id).sort()
const one = list => { assert.equal(list.length, 1); return list[0] }

// ---------------------------------------------------------------- findings

test('list leaves out what is dismissed, unless it is asked for', t => {
  const { open } = setUp(t), s = open(10), [a, b] = [secret({ path: 'a' }), secret({ path: 'b', values: [value(2)] })]
  s.saveTarget('leaks', FILES, [a, b])
  const at = path => s.list({ dismissed: true }).find(f => f.path === path)
  s.judge([verdict(at('a'), 'dismissed')])
  for (const how of [undefined, {}, { checks: ['leaks'] }, { tried: ['leaks'], done: [FILES] }, { dismissed: false }]) assert.deepEqual(s.list(how).map(f => f.path), ['b'], JSON.stringify(how))
  assert.deepEqual(['a', 'b'].map(path => at(path).status), ['dismissed', 'open'])
})

test('no piece of a secret in a path is in the item, in its sentences or in what is saved', t => {
  const { state, open } = setUp(t), s = open(10), pw = ['hunter', '2x'].join(''), inPath = text => text.replace(/\/{2,}/g, '/')
  const pieces = v => Array.from({ length: Math.max(1, v.length - 7) }, (_, i) => v.slice(i, i + 8)), secrets = [[pw, `m/https:/me:${pw}@db.acme.dev`], [pw, `m/https:/me:${pw}@db.acme.dev/x.js`], [pw, `m/https:/me:pa/${pw}@db.acme.dev`]]
  for (const [kind, value] of Object.entries(REAL)) for (const front of ['', 'y']) for (const end of ['', '/x.js']) {
    const v = inPath(value)
    secrets.push([kind === 'slack-webhook' ? v.replace(/^.*services./, '') : v, `src/a${front || '/'}${v}${end}`])
  }
  const findings = secrets.map(([, file], i) => secret({ path: file, values: [value(i)], rule: `r${i} ${file}`, seen: { kind: 'github-token', files: [file] }, text: `${fileNamed(file)} holds a key`, fix: 'revoke', fixFacts: { steps: `take it out of ${fileNamed(file)}, in '${file}'`, command: `git -C '${file}' status` } }))
  s.saveTarget('leaks', FILES, findings)
  const saved = filesBelow(doctorOf(state)).filter(entry => entry.isFile).map(entry => fs.readFileSync(entry.file, 'utf8')).join('\n'), shown = JSON.stringify([findings, s.list()])
  assert.ok(saved.includes('holds a key'))
  for (const [v, file] of secrets) for (const text of [saved, shown]) assert.ok(!pieces(v).some(piece => text.includes(piece)), file.replaceAll(v, '…'))
})

test('a file name at the end of a long path stays; its secret folder is masked as a whole', () => {
  const long = `src/${'some-folder/'.repeat(9)}AcmeThing.Settings-Prod2x.json`
  assert.equal(fileNamed(long), "'…/AcmeThing.Settings-Prod2x.json'")
  assert.equal(fileNamed(`a/https:/me:${['hunter', '2x'].join('')}@h.acme.dev/notes.js`), "'…/notes.js'")
  assert.match(fileNamed(`a/${REAL['slack-webhook'].replace('//', '/')}`), /^'…\/<secret \d+ chars [a-z+]+>'$/)
})

test('class table', () => {
  const CLASS_ROWS = [
    // value, finding, class
    [{ certainty: 'look' }, { test: true }, 'collapsed'],
    [{ certainty: 'look', exposure: 'public', shipped: true }, { test: true }, 'collapsed'],
    [{ exposure: 'public' }, { test: true, seen: { kind: 'private-key' } }, 'collapsed'],
    [{ exposure: 'public' }, {}, 'urgent'],
    [{ shipped: true }, {}, 'urgent'],
    [{ exposure: 'public' }, { seen: { kind: 'private-key' } }, 'urgent'],
    [{ exposure: 'public', certainty: 'look' }, {}, 'important'],
    [{ shipped: true, certainty: 'look' }, {}, 'important'],
    [{ exposure: 'public' }, { test: true }, 'important'],
    [{ exposure: 'private' }, {}, 'important'],
    [{ exposure: 'unknown' }, {}, 'important'],
    [{ exposure: 'unknown', certainty: 'look' }, {}, 'important'],
    [{}, { saved: true }, 'important'],
    [{}, {}, 'convenient'],
    [{ certainty: 'look' }, {}, 'convenient'],
    [{}, { test: true }, 'convenient'],
  ]
  for (const [v, f, want] of CLASS_ROWS) assert.equal(classify(known([v], f)), want, JSON.stringify([v, f]))
  // Two kinds in one finding: each value has its own, and what they share is the default.
  const token = { exposure: 'public', seen: { kind: 'github-token' } }, key = { exposure: 'public', seen: { kind: 'private-key' } }
  for (const kind of ['private-key', 'github-token', undefined]) {
    const seen = { where: 'file', kind }
    assert.equal(classify(known([token, key], { test: true, seen, values: [value(1, { seen: { kind: 'x' } })] })), 'important', kind)
    assert.equal(classify(known([key], { test: true, seen, values: [value(1, { seen: { kind: 'x' } })] })), 'collapsed', kind)
  }
})

test('a certain key here and a doubtful one in public: important, not urgent', () => {
  assert.equal(classify(known([{}, { certainty: 'look', exposure: 'public' }])), 'important')
  assert.equal(classify(known([{}, { exposure: 'public' }])), 'urgent')
  assert.equal(classify(known([{ certainty: 'look' }, {}], { test: true })), 'convenient')
})

test('a class of its own changes only when the repository is known to be public', () => {
  const f = plain({ cls: 'important', clsPublic: 'urgent', seen: { alert: 3 } })
  assert.deepEqual(['public', 'private', 'unknown', undefined].map(v => classify(f, v)), ['urgent', 'important', 'important', 'important'])
  assert.equal(classify(plain(), 'public'), 'important')
})

test('id vector; two importers with the same direct package and advisory have two ids', () => {
  assert.equal(secret().id, 'sec-b90ae950')
  assert.match(plain({ group: 'work' }).id, /^work-[0-9a-f]{8}$/)
  assert.notEqual(plain({ rule: 'web lodash' }).id, plain({ rule: 'api lodash' }).id)
  assert.equal(secret({ line: 3, values: [value(9)], target: { wt: W2, name: 'files' } }).id, secret().id)
})

test('the id is made from the raw path and rule, only cleaned ones are kept', () => {
  const key = 'gh' + 'p_' + sha256Hex('x').slice(0, 20) + 'ABCdefGHIjklMNOpqr', bell = '\u0007'
  const a = secret({ path: `src/${key}.js`, rule: `r${bell}` }), b = secret({ path: `src/${bell}x.js`, rule: 'r' }), c = secret({ path: 'src/x.js', rule: 'r' })
  assert.ok(!JSON.stringify(a).includes(key))
  assert.ok(!JSON.stringify(a).includes(bell))
  assert.equal(b.path, c.path)
  assert.notEqual(b.id, c.id)
  assert.match(secret({ rule: 'half \ud800' }).id, /^sec-[0-9a-f]{8}$/)
  const f = plain({ text: `one\n${key}`, seen: { deep: [{ x: key }] }, fixFacts: { branch: key, n: 3 } })
  assert.ok(!JSON.stringify(f).includes(key))
  assert.deepEqual([f.fixFacts.n, f.text.includes('\n')], [3, false])
})

test('what is not a finding is refused where it is made', () => {
  assert.equal(FIXES.length, 12)
  for (const more of [
    { fix: 'think-about-it' }, { fix: undefined }, { group: 'other' }, { cls: undefined }, { cls: 'bad' }, { clsPublic: 'bad' }, { cls: 'collapsed' },
    { evidence: ['src/a.js'] }, { evidence: undefined }, { cls: 'urgent' }, { clsPublic: 'urgent' }, { count: 0 }, { line: 0 }, { evidences: [] },
    { target: undefined }, { target: { name: 'x' } }, { target: { wt: null, name: 'a\nb' } }, { check: 'A b' }, { check: '../x' }, { family: 'x' },
    { fixFacts: { a: ['x'] } }, { fixFacts: { 'src/a.js': 1 } }, { fixFacts: JSON.parse('{"__proto__": 1}') }, { scope: 'machine' }, { target: MACHINE, scope: 'repo' }, { target: { wt: W1, name: 'x', scope: 'machine' } },
    { values: [value(1)] }, { parts: [{ hash: h(1), severity: 'high' }] },
  ]) assert.throws(() => plain(more), TypeError, JSON.stringify(more))
  for (const more of [
    { values: [] }, { values: [{ hash: 'a value' }] }, { values: [value(1, { certainty: 'skip' })] }, { values: [value(1, { exposure: 'public' })] }, { values: [value(1, { on: 'a/b' })] },
    { cls: 'important' }, { family: undefined }, { seen: undefined }, { seen: { name: 'x' } },
    { seen: { name: 'x' }, values: [value(1, { seen: { kind: 'a' } }), value(2)] }, { values: [value(1, { on: ['a/b/c'] })] }, { values: [value(1, { on: ['some words'] })] },
    { values: [value(1, { on: ['https://x:y@example.com/a'] })] }, { seen: { kind: 'x', 'hunter2 hunter2': 1 } }, { seen: { kind: 'x', in: [{ a1b2c3: 1 }] } },
  ]) assert.throws(() => secret(more), TypeError, JSON.stringify(more))
  secret({ seen: { oldVersions: 2, old_versions: 2 }, values: [value(1, { on: ['Me/app.js', h('host')], seen: { kind: 'x' } })] })
  assert.equal(plain({ target: MACHINE }).scope, 'machine')
  assert.equal(plain().scope, 'repo')
})

test('rank: class, certain before look, security before work, id', () => {
  const list = [
    { cls: 'collapsed', id: 'sec-0' }, { cls: 'convenient', id: 'sec-1' }, { cls: 'important', group: 'work', id: 'work-1' }, { cls: 'important', group: 'security', id: 'sec-3' },
    { cls: 'important', group: 'security', id: 'sec-2' }, { cls: 'important', group: 'security', id: 'sec-0', values: [{ certainty: 'look' }] }, { cls: 'urgent', group: 'work', id: 'work-9' },
  ]
  const want = ['work-9', 'sec-2', 'sec-3', 'work-1', 'sec-0', 'sec-1', 'sec-0']
  assert.deepEqual(rank(list).map(f => f.id), want)
  assert.deepEqual(rank([...list].reverse()).map(f => f.id), want)
})

// ---------------------------------------------------------------- repeats

// The same whatever the order of the input is; returns [check, target name, path, value hashes].
function joined(findings) {
  const out = joinRepeats(findings, ORDER)
  for (let i = 1; i < findings.length; i++) assert.deepEqual(joinRepeats([...findings.slice(i), ...findings.slice(0, i)], ORDER), out)
  assert.deepEqual(joinRepeats([...findings].reverse(), ORDER), out)
  return out
}
const brief = list => list.map(f => `${f.check} ${f.target.name} ${f.path}`).sort()

test('one value in several findings has the strongest facts in each of them', () => {
  const before = [
    known([{ certainty: 'look' }], { path: 'a.env', check: 'tracked-secrets' }), known([{ exposure: 'private', shipped: true }], { path: 'b.js' }),
    known([{ exposure: 'unknown' }], { path: 'c.js' }), known([{ hash: h(7) }], { path: 'd.js' }),
  ]
  const copy = structuredClone(before), out = joined(before)
  assert.deepEqual(before, copy)
  for (const f of out) {
    const { certainty, exposure, shipped } = f.values[0]
    assert.deepEqual([certainty, exposure, shipped], f.path === 'd.js' ? ['certain', 'here', false] : ['certain', 'unknown', true], f.path)
  }
})

test('the same values at the same path stay once, from the earlier check; another file, value or raw path stays', () => {
  const both = [{ hash: h(1) }, { hash: h(2) }]
  assert.deepEqual(brief(joined([known(both, { path: '.env' }), known([...both].reverse(), { path: '.env', check: 'tracked-secrets' })])), ['tracked-secrets files .env'])
  assert.equal(joined([known(both, { path: '.env' }), known([{}], { path: '.env', check: 'tracked-secrets' })]).length, 2)
  assert.equal(joined([known([{}], { path: '.env' }), known([{}], { path: 'b/.env', check: 'tracked-secrets' })]).length, 2)
  assert.equal(joined([known([{}], { path: 'a\u0007' }), known([{}], { path: 'a', check: 'tracked-secrets' })]).length, 2)
  assert.equal(joined([known([{}], { rule: 'one' }), known([{}], { rule: 'two' })]).length, 2)
  // An old version is no reason to drop what is there now.
  assert.deepEqual(brief(joined([known([{}], { path: '.env', target: HISTORY, check: 'tracked-secrets' }), known([{}], { path: '.env' })])), ['leaks files .env'])
})

test('an old version loses what the current files show as an item, and goes when nothing is left', () => {
  const old = known([{}, { hash: h(2) }], { path: 'gone.js', target: HISTORY })
  const [left] = joined([old, known([{}])]).filter(f => f.target.name === 'history')
  assert.deepEqual([left.values.map(v => v.hash), left.evidence, left.count], [[h(2)], [h(2)], 1])
  assert.deepEqual(brief(joined([old, known([{}, { hash: h(2) }])])), ['leaks files src/config.js'])
  // Shown in one collapsed line is not shown as an item.
  assert.equal(joined([known([{ certainty: 'look' }], { target: HISTORY }), known([{ certainty: 'look' }], { path: 'tests/a.js', test: true })]).length, 2)
  // Collapsed in both is counted once.
  assert.deepEqual(brief(joined([known([{ certainty: 'look' }], { target: HISTORY, path: 'tests/b.js', test: true }), known([{ certainty: 'look' }], { path: 'tests/a.js', test: true })])), ['leaks files tests/a.js'])
  // Nor is one that the current file makes less of than the old version is: a live key in a test file.
  const live = { exposure: 'public' }, before = known([live, { hash: h(2) }], { path: 'src/old.js', target: HISTORY })
  const [stays, item] = [joined([before, known([live, { hash: h(2) }], { path: 'tests/a.js', test: true })]).find(f => f.path === 'src/old.js'), joined([before, known([live])])]
  assert.deepEqual([stays.values.map(v => v.hash), classify(stays)], [[h(1)], 'urgent'])
  assert.deepEqual(item.find(f => f.path === 'src/old.js').values.map(v => v.hash), [h(2)])
  // The strongest facts count, wherever they were seen.
  assert.equal(joined([known([{ certainty: 'look' }], { path: 'tests/a.js', test: true }), known([live], { path: 'src/old.js', target: HISTORY })]).length, 2)
  // The user's own settings are not the files of this worktree.
  assert.equal(joined([known([{}], { target: HISTORY }), known([{}], { path: 'settings.json', target: MACHINE })]).length, 2)
})

test('a package that GitHub and the lockfile of the same folder report stays once', () => {
  const alert = (parts, more) => plain({ check: 'github', rule: 'alerts', family: 'package', path: 'web/package.json', target: { wt: null, name: 'dependabot' }, evidence: undefined, parts, ...more })
  const parts = [['a', 'critical'], ['b', 'low'], ['c', 'medium']].map(([seed, severity]) => ({ hash: h(seed), severity }))
  const lock = (folder, seeds) => plain({ path: `${folder}pnpm-lock.yaml`, evidence: seeds.map(h), family: 'package' })
  const github = list => list.find(f => f.check === 'github')
  assert.deepEqual(github(joined([alert(parts), lock('web/', ['a'])])).parts, parts.slice(1))
  assert.deepEqual(github(joined([alert(parts), lock('web/', ['a'])])).evidence, [h('b'), h('c')].sort())
  assert.equal(github(joined([alert(parts), lock('web/', ['a'])])).count, 2)
  assert.equal(github(joined([alert(parts), lock('api/', ['a', 'b', 'c'])])).count, 3)
  assert.equal(github(joined([alert(parts), lock('web/', ['a', 'b']), { ...lock('web/', ['c']), id: 'sec-2' }])), undefined)
  assert.equal(joined([lock('web/', ['a']), lock('api/', ['a'])]).length, 2)
})

// ---------------------------------------------------------------- the store: results

test('review focus 1: a target that did not finish closes nothing, its neighbour does', t => {
  const { open } = setUp(t), A = { wt: W1, name: 'a' }, B = { wt: W1, name: 'b' }
  const fa = plain({ target: A, path: 'a' }), fb = plain({ target: B, path: 'b' })
  let s = open(10)
  s.saveTarget('packages', A, [fa]); s.saveTarget('packages', B, [fb])
  assert.deepEqual(s.list({ tried: ['packages'], done: [A, B] }).map(f => f.stale), [false, false])
  s = open(11)
  s.saveTarget('packages', A, []) // B timed out: not saved
  assert.deepEqual(s.list({ tried: ['packages'], done: [A] }).map(f => [f.id, f.stale]), [[fb.id, true]])
  assert.deepEqual(s.list({ tried: ['leaks'], done: [] }).map(f => f.stale), [false])
  assert.deepEqual(s.list().map(f => f.stale), [false])
})

test('findings of a path that was not read stay as they were, with the time when they were seen, and are stale', t => {
  const { open } = setUp(t), a = plain({ path: 'a' }), b = plain({ path: 'b' })
  open(10).saveTarget('packages', FILES, [a, b])
  for (const day of [11, 12]) {
    const s = open(day)
    s.saveTargets('packages', [{ target: FILES, findings: [], unread: [a.pathId] }])
    assert.deepEqual(s.list({ tried: ['packages'], done: [FILES] }).map(f => [f.id, f.text, f.stale, f.lastSeen]), [[a.id, a.text, true, T(10)]])
  }
  const s = open(13)
  s.saveTarget('packages', FILES, [a])
  assert.deepEqual(s.list({ tried: ['packages'], done: [FILES] }).map(f => [f.id, f.stale, f.lastSeen]), [[a.id, false, undefined]])
})

test('a target that one check finished says nothing about another check with the same target', t => {
  const { open } = setUp(t)
  open(10).saveTarget('packages', FILES, [plain()])
  const s = open(11)
  s.saveTarget('leaks', FILES, [secret()])
  assert.deepEqual(s.list({ tried: ['packages', 'leaks'], done: [FILES] }).map(f => [f.check, f.stale]).sort(), [['leaks', false], ['packages', true]])
})

test('ids that are gone are counted, and only the asked checks are listed', t => {
  const { open, state } = setUp(t)
  open(10).saveTarget('packages', FILES, [plain({ rule: 'a' }), plain({ rule: 'b' })])
  open(11).saveTarget('packages', FILES, [plain({ rule: 'b' })])
  const s = open(12)
  s.saveTarget('packages', FILES, [])
  const file = one(filesBelow(doctorOf(state)).filter(x => /checks\/packages\.[0-9a-f]{16}\.json$/.test(x.file))).file
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { results: [{ started: T(12), turn: 3, target: FILES, findings: [], fixed: 2 }], clean: [] })
  s.saveTarget('packages', FILES, [plain()]); s.saveTarget('leaks', FILES, [secret()])
  assert.deepEqual(s.list({ checks: ['leaks'] }).map(f => f.check), ['leaks'])
  assert.equal(s.list().length, 2)
})

test('one worktree\'s clean scan does not close another worktree\'s finding; a removed worktree does', t => {
  const { open, repo } = setUp(t), other = { wt: W2, name: 'files' }
  open(10).saveTarget('leaks', FILES, [secret()])
  const s2 = open(11, { wt: W2 })
  s2.saveTarget('leaks', other, []); s2.prune('leaks', [other])
  assert.equal(open(12).list().length, 1)
  assert.equal(s2.list().length, 0)
  const without = { ...repo, worktrees: repo.worktrees.slice(1) }
  open(13, { wt: W2, repo: without }).prune('leaks', [other])
  assert.equal(open(14).list().length, 0)
})

test('prune removes the targets that are gone, of this check only', t => {
  const { open } = setUp(t), A = { wt: W1, name: 'a' }, B = { wt: W1, name: 'b' }, W = { wt: null, name: W2 }
  const s = open()
  for (const target of [A, B, W]) s.saveTarget('packages', target, [plain({ target, path: target.name })])
  s.saveTarget('leaks', B, [secret({ target: B })])
  s.prune('packages', [A])
  assert.deepEqual(s.list().map(f => [f.check, f.target.name]).sort(), [['leaks', 'b'], ['packages', 'a']])
  assert.throws(() => s.prune('packages', null), TypeError)
})

test('a slow scan that started earlier neither replaces nor prunes a newer result', t => {
  const { open } = setUp(t), slow = open(10), quick = open(11)
  assert.equal(quick.saveTarget('leaks', FILES, [secret({ line: 2 })]), true)
  assert.equal(slow.saveTarget('leaks', FILES, []), false)
  slow.prune('leaks', [])
  assert.deepEqual(open(12).list().map(f => f.line), [2])
  // The slow scan's own result is not what is listed, so to its owner this was not checked.
  const scan = { tried: ['leaks'], done: [FILES] }
  assert.deepEqual([slow, quick].map(s => s.list(scan).map(f => f.stale)), [[true], [false]])
  slow.saveTarget('packages', FILES, [plain()])
  open(11).saveTarget('packages', FILES, [plain()])
  assert.deepEqual(slow.list({ tried: ['packages'], done: [FILES], checks: ['packages'] }).map(f => f.stale), [false])
  open(12).prune('leaks', [])
  assert.deepEqual(open(12).list({ checks: ['leaks'] }), [])
})

test('two scans on a clock that stands still: what only the first one saved was not looked at by the second', t => {
  const { open } = setUp(t)
  open(10).saveTarget('leaks', FILES, [secret()])
  const s = open(10)
  s.saveTarget('packages', FILES, [])
  assert.deepEqual(s.list({ tried: ['leaks', 'packages'], done: [FILES] }).map(f => f.stale), [true])
})

test('many targets are saved in one file; a clean one for which nothing is saved is only a mark in it', t => {
  const { open, state } = setUp(t), target = i => ({ wt: W1, name: `t${i}` }), of = i => plain({ target: target(i), path: `p${i}` })
  const files = () => filesBelow(doctorOf(state)).filter(x => x.isFile && x.file.includes('/checks/')).map(x => x.file)
  const all = Array.from({ length: 3000 }, (_, i) => ({ target: target(i), findings: i % 3 ? [] : [of(i)] })), begun = Date.now()
  assert.ok(open(10).saveTargets('packages', all).every(Boolean))
  assert.ok(Date.now() - begun < 2000, `${Date.now() - begun} ms`)
  assert.equal(files().length, 1)
  assert.equal((fs.readFileSync(files()[0], 'utf8').match(/"target":\{/g) ?? []).length, 2000, 'a target and its finding, for the thousand with one')
  const s = open(11)
  s.saveTargets('packages', all.slice(0, 1500).map(x => ({ ...x, findings: [] })))
  s.prune('packages', all.slice(0, 2400).map(x => x.target))
  assert.deepEqual([files().length, open(12).list().length], [1, 300])
  assert.throws(() => s.saveTargets('packages', [all[0], { target: target(1), findings: [of(0)] }]), TypeError)
  assert.throws(() => s.saveTargets('packages', [all[0], all[0]]), TypeError)
})

test('a scan that started earlier does not bring back what a newer one saw clean, also when nothing was saved for it', t => {
  const { open } = setUp(t), slow = open(10), A = { wt: W1, name: 'a' }, quick = open(11)
  assert.deepEqual(quick.saveTargets('leaks', [{ target: FILES, findings: [] }]), [true])
  open(12).saveTargets('leaks', [{ target: A, findings: [] }]) // and a third one, which did not come to it
  assert.deepEqual(slow.saveTargets('leaks', [{ target: FILES, findings: [secret()] }]), [false])
  assert.deepEqual(open(13).list(), [])
  assert.deepEqual(open(13).saveTargets('leaks', [{ target: FILES, findings: [secret()] }]), [true])
  assert.equal(open(13).list().length, 1)
})

test('what an earlier file still says does not count, when a scan was ended before it could remove it', t => {
  const { open, state } = setUp(t), checks = () => path.join(doctorOf(state), fs.readdirSync(doctorOf(state)).find(name => /^[0-9a-f]{16}$/.test(name)), 'checks')
  open(10).saveTarget('leaks', FILES, [secret()])
  const [name] = fs.readdirSync(checks()), old = fs.readFileSync(path.join(checks(), name))
  for (const at of [...Array(12).fill(10), 11]) { // also on a clock that stands still, whatever the names of the files are
    open(at).saveTarget('leaks', FILES, [])
    fs.writeFileSync(path.join(checks(), name), old)
    assert.deepEqual(open(12).list(), [])
  }
  open(12).saveTarget('leaks', FILES, [])
  assert.equal(fs.readdirSync(checks()).length, 1)
})

test('a result is saved only under its own check, target and worktree', t => {
  const s = setUp(t).open()
  assert.throws(() => s.saveTarget('packages', FILES, [secret()]), TypeError)
  assert.throws(() => s.saveTarget('leaks', HISTORY, [secret()]), TypeError)
  assert.throws(() => s.saveTarget('leaks', { wt: W2, name: 'files' }, []), TypeError)
  assert.throws(() => s.saveTarget('../x', FILES, []), TypeError)
  for (const target of [{ wt: W1, name: 'src/a b.js' }, { wt: null, name: 'x\ny' }, { ...FILES, path: 'x' }, { wt: 'a b', name: 'x' }, null]) {
    assert.throws(() => s.saveTarget('leaks', target, []), TypeError, JSON.stringify(target))
    assert.throws(() => s.prune('leaks', [target]), TypeError, JSON.stringify(target))
  }
  assert.deepEqual(s.list(), [])
})

// ---------------------------------------------------------------- the store: visibility

test('rev changes when only the visibility of the remote does', t => {
  const s = setUp(t).open()
  s.saveTarget('leaks', FILES, [secret({ values: [value(1, { on: ['Some/Repo'] })] })])
  const seen = []
  for (const v of [undefined, 'private', 'public']) {
    if (v) s.visibility('some/repo', v)
    assert.equal(s.visibility('SOME/repo'), v ?? 'unknown')
    const f = one(s.list())
    seen.push([f.cls, f.values[0].exposure, f.rev])
    assert.match(f.rev, /^[0-9a-f]{8}$/)
  }
  assert.deepEqual(seen.map(x => x.slice(0, 2)), [['important', 'unknown'], ['important', 'private'], ['urgent', 'public']])
  assert.equal(new Set(seen.map(x => x[2])).size, 3)
  assert.throws(() => s.visibility('some/repo', 'maybe'), TypeError)
})

test('a visibility is not replaced by that of a scan that started earlier', t => {
  const { open } = setUp(t), slow = open(10)
  open(11).visibility('a/b', 'public')
  assert.equal(slow.visibility('a/b', 'private'), 'public')
  assert.equal(open(12).visibility('a/b', 'private'), 'private')
})

test('exposure: no remote, one that could not be asked, two remotes', t => {
  const s = setUp(t).open()
  s.visibility('a/private', 'private'); s.visibility('a/public', 'public')
  for (const [more, want] of [
    [{}, 'here'], [{ unsure: true }, 'unknown'], [{ on: ['a/private'] }, 'private'], [{ on: ['a/private', 'a/public'] }, 'public'],
    [{ on: ['a/private', h('host')] }, 'unknown'], [{ on: ['a/public'], unsure: true }, 'public'],
  ]) {
    s.saveTarget('leaks', FILES, [secret({ values: [value(1, more)] })])
    const f = one(s.list())
    assert.equal(f.values[0].exposure, want, JSON.stringify(more))
    assert.equal(f.text, want === 'here' ? 'A key in src/config.js; no copy found outside this computer, as far as this clone knows' : 'A key in src/config.js')
  }
})

test('clsPublic follows origin, and without one any GitHub remote', t => {
  const at = name => `https://github.com/${name}.git`
  for (const [remotes, publicOnes, want] of [
    [[['origin', at('me/app')]], ['me/app'], 'urgent'],
    [[['origin', at('me/app')], ['upstream', at('them/app')]], ['them/app'], 'important'],
    [[['fork', at('me/app')], ['upstream', at('them/app')]], ['them/app'], 'urgent'],
    [[['origin', 'https://example.com/me/app.git'], ['upstream', at('them/app')]], ['them/app'], 'important'],
    [[['origin', 'work:me/app.git']], ['me/app'], 'urgent'],
    [[], ['me/app'], 'important'],
  ]) {
    const s = setUp(t, { remotes }).open(10, { resolveSshHost: host => (host === 'work' ? 'github.com' : host) })
    s.saveTarget('packages', FILES, [plain({ clsPublic: 'urgent', seen: { line: 1 } })])
    const before = one(s.list())
    for (const slug of publicOnes) s.visibility(slug, 'public')
    assert.deepEqual([before.cls, one(s.list()).cls], ['important', want], JSON.stringify(remotes))
    assert.equal(before.rev === one(s.list()).rev, want === 'important')
  }
})

test('list fills count and worst after the repeats are out', t => {
  const s = setUp(t).open(), target = { wt: null, name: 'dependabot' }
  const parts = [['a', 'critical'], ['b', 'low'], ['c', 'moderate'], ['d', 'strange\nword']].map(([seed, severity]) => ({ hash: h(seed), severity }))
  s.saveTarget('github', target, [plain({ check: 'github', rule: 'alerts', family: 'package', path: 'package.json', target, evidence: undefined, parts, text: 'GitHub reports {count} more, worst: {worst}' })])
  assert.equal(one(s.list()).text, 'GitHub reports 4 more, worst: critical')
  s.saveTarget('packages', FILES, [plain({ evidence: [h('a')], family: 'package' })])
  assert.equal(s.list({ checks: ['github'] })[0].text, 'GitHub reports 3 more, worst: moderate')
  s.saveTarget('packages', FILES, [plain({ evidence: ['a', 'b', 'c'].map(h), family: 'package' })])
  assert.equal(s.list({ checks: ['github'] })[0].text, 'GitHub reports 1 more, worst: not rated')
})

test('the facts about a value go with the value', t => {
  const s = setUp(t).open(), about = (seed, name) => value(seed, { seen: { name } })
  s.saveTarget('leaks', FILES, [secret()])
  s.saveTarget('leaks', HISTORY, [secret({ path: 'old.js', target: HISTORY, seen: { kind: 'github-token' }, values: [about(1, 'A'), about(2, 'B')], count: 2, text: '{count} keys' })])
  const old = s.list().find(f => f.path === 'old.js')
  assert.deepEqual([old.seen, old.text.split(';')[0]], [{ kind: 'github-token', values: [{ name: 'B' }] }, '1 keys'])
})

// ---------------------------------------------------------------- judgements

const verdict = (f, as, reason = 'test-data') => ({ id: f.id, rev: f.rev, as, reason })

test('review focus 5: what brings a dismissed item back', t => {
  const { open } = setUp(t), s = open()
  s.visibility('me/public', 'public'); s.visibility('me/private', 'private')
  const values = [value(1, { certainty: 'look', on: ['me/private'] }), value(2, { certainty: 'look' })]
  const quiet = more => { s.saveTarget('leaks', FILES, [secret({ values, ...more })]); return s.list().length === 0 }
  assert.equal(quiet(), false)
  s.judge([verdict(one(s.list()), 'dismissed')])
  const with2 = more => ({ values: [values[0], { ...values[1], ...more }] })
  assert.equal(quiet(), true)
  assert.equal(quiet({ line: 90, count: 7, text: 'other words' }), true)
  assert.equal(quiet({ values: [values[0]] }), true)
  assert.equal(quiet({ values: [...values, value(3, { certainty: 'look' })] }), false)
  for (const more of [{ on: ['me/public'] }, { on: ['me/private'] }, { on: ['other/host'] }, { unsure: true }, { shipped: true }, { certainty: 'certain' }]) assert.equal(quiet(with2(more)), false, JSON.stringify(more))
  assert.equal(quiet(with2({})), true)
  // Seen on a remote that nobody could ask, then known to be private: nothing got worse.
  quiet(with2({ on: ['me/later'] }))
  s.judge([verdict(one(s.list()), 'dismissed')])
  s.visibility('me/later', 'private')
  assert.equal(quiet(with2({ on: ['me/later'] })), true)
})

test('without values: new evidence or a more severe class brings it back', t => {
  const s = setUp(t).open(), evidence = [h(1), h(2)]
  const quiet = more => { s.saveTarget('packages', FILES, [plain({ evidence, cls: 'convenient', ...more })]); return s.list().length === 0 }
  quiet()
  s.judge([verdict(one(s.list()), 'dismissed', 'accepted-risk')])
  assert.deepEqual([quiet(), quiet({ evidence: [h(1)] }), quiet({ evidence: [...evidence, h(3)] }), quiet({ cls: 'important' })], [true, true, false, false])
})

test('dismissed, then confirmed: the newer one counts; important lowers an urgent item until its value is pushed', t => {
  const { open } = setUp(t)
  let s = open(10)
  s.saveTarget('leaks', FILES, [secret({ values: [value(1, { shipped: true })] })])
  const f = one(s.list())
  assert.deepEqual([f.cls, f.status], ['urgent', 'open'])
  assert.deepEqual(s.judge([verdict(f, 'dismissed')]), [{ id: f.id, status: 'dismissed', cls: 'urgent' }])
  assert.deepEqual(s.list(), [])
  // Also when the clock was set back since.
  s = open(9)
  assert.deepEqual(s.judge([verdict(f, 'confirmed', 'verified')]), [{ id: f.id, status: 'confirmed', cls: 'urgent' }])
  assert.deepEqual(s.list().map(x => [x.cls, x.status, x.rev]), [['urgent', 'confirmed', f.rev]])
  assert.deepEqual(s.judge([verdict(f, 'important', 'verified')]), [{ id: f.id, status: 'important', cls: 'important' }])
  assert.deepEqual(s.list().map(x => [x.cls, x.status, x.rev]), [['important', 'important', f.rev]])
  s = open(11)
  s.visibility('me/app', 'public')
  s.saveTarget('leaks', FILES, [secret({ values: [value(1, { shipped: true, on: ['me/app'] })] })])
  assert.deepEqual(s.list().map(x => [x.cls, x.status]), [['urgent', 'open']])
})

test('of two judgements with different evidence the newest that covers counts', t => {
  const s = setUp(t).open(), save = seeds => { s.saveTarget('packages', FILES, [plain({ evidence: seeds.map(h) })]); return one(s.list()) }
  s.judge([verdict(save([1]), 'dismissed')])
  s.judge([verdict(save([1, 2]), 'confirmed', 'verified')]) // the same instant on the clock
  assert.equal(save([1]).status, 'confirmed')
  s.judge([verdict(save([1]), 'dismissed')])
  s.saveTarget('packages', FILES, [plain({ evidence: [h(1)] })])
  assert.deepEqual(s.list(), [])
  assert.equal(save([1, 2]).status, 'confirmed')
})

test('review focus 4: a judgement for a value that was replaced meanwhile is refused as changed', t => {
  const { open, state } = setUp(t), s = open()
  s.saveTarget('leaks', FILES, [secret()]); s.saveTarget('packages', FILES, [plain()])
  const [key, pkg] = ['leaks', 'packages'].map(check => one(s.list({ checks: [check] })))
  open(11).saveTarget('leaks', FILES, [secret({ values: [value(2)] })])
  assert.throws(() => s.judge([verdict(pkg, 'dismissed'), verdict(key, 'dismissed')]), refused('CHANGED'))
  assert.throws(() => s.judge([verdict(pkg, 'dismissed'), { ...verdict(key, 'dismissed'), id: 'sec-00000000' }]), refused('UNKNOWN_ID'))
  assert.equal(filesBelow(doctorOf(state)).filter(x => x.file.includes('judged/')).length, 0)
  assert.equal(s.list().length, 2)
})

test('a reason outside the list is refused and not echoed', t => {
  const { open, state } = setUp(t), s = open(), words = 'because hunter2hunter2'
  s.saveTarget('packages', FILES, [plain()])
  const f = one(s.list())
  const silent = e => { assert.ok(!`${e.stack}${JSON.stringify(e)}`.includes('hunter2')); return true }
  assert.throws(() => s.judge([verdict(f, 'dismissed', words)]), e => refused('BAD_REASON')(e) && silent(e))
  assert.throws(() => s.judge([{ ...verdict(f, 'dismissed'), reason: undefined }]), refused('BAD_REASON'))
  for (const bad of [{ as: words }, { id: words }, { rev: words }, { id: '../../x' }]) assert.throws(() => s.judge([{ ...verdict(f, 'dismissed'), ...bad }]), e => refused('BAD_JUDGEMENT')(e) && silent(e))
  for (const bad of [null, {}, [null], ['x'], []]) assert.throws(() => s.judge(bad), refused('BAD_JUDGEMENT'))
  assert.equal(filesBelow(doctorOf(state)).filter(x => x.file.includes('judged/')).length, 0)
})

test('a dismissed key in one worktree is quiet in the other; another key in the same file there opens', t => {
  const { open } = setUp(t), s1 = open(10), s2 = open(11, { wt: W2 }), other = { wt: W2, name: 'files' }
  s1.saveTarget('leaks', FILES, [secret()])
  s1.judge([verdict(one(s1.list()), 'dismissed')])
  s2.saveTarget('leaks', other, [secret({ target: other })])
  assert.deepEqual(s2.list(), [])
  s2.saveTarget('leaks', other, [secret({ target: other, values: [value(1), value(2)] })])
  assert.equal(s2.list().length, 1)
  assert.deepEqual(s1.list(), [])
})

test('what belongs to the machine is shared by all repositories, with its judgements', t => {
  const { open, state } = setUp(t), elsewhere = place(t), f = secret({ check: 'permission-rules', target: MACHINE, saved: true })
  const a = open(10), b = open(11, { repo: elsewhere })
  a.saveTarget('permission-rules', MACHINE, [f])
  a.saveTarget('leaks', FILES, [secret({ path: 'only-in-a' })])
  assert.deepEqual(idsOf(b.list()), [f.id])
  b.judge([verdict(one(b.list()), 'dismissed')])
  assert.deepEqual(a.list().map(x => x.path), ['only-in-a'])
  assert.deepEqual(fs.readdirSync(path.join(doctorOf(state), 'machine')).sort(), ['checks', 'judged'])
  b.prune('permission-rules', [])
  open(12).saveTarget('permission-rules', MACHINE, [])
  assert.deepEqual(open(12).list().map(x => x.path), ['only-in-a'])
})

test('one id in two places: a judgement holds for an old version too, one for the machine does not hold for the project', t => {
  const s = setUp(t).open()
  s.saveTarget('leaks', FILES, [secret()])
  const now = one(s.list())
  s.judge([verdict(now, 'dismissed')])
  s.saveTarget('leaks', FILES, [])
  s.saveTarget('leaks', HISTORY, [secret({ target: HISTORY })])
  assert.deepEqual([one(s.assess([secret({ target: HISTORY })])).id, s.list()], [now.id, []])
  // Two findings of one id at once: the rev says which.
  s.saveTarget('leaks', FILES, [secret({ values: [value(2)] })])
  s.saveTarget('leaks', HISTORY, [secret({ target: HISTORY, values: [value(3)] })])
  const two = s.list()
  assert.deepEqual([two.length, new Set(two.map(f => f.id)).size, new Set(two.map(f => f.rev)).size], [2, 1, 2])
  s.judge([verdict(two[0], 'dismissed')])
  assert.deepEqual(s.list().map(f => f.rev), [two[1].rev])

  s.saveTarget('permission-rules', MACHINE, [secret({ check: 'permission-rules', target: MACHINE, values: [value(4)] })])
  const mine = () => s.list({ checks: ['permission-rules'] })
  s.judge([verdict(one(mine()), 'dismissed')])
  s.saveTarget('permission-rules', FILES, [secret({ check: 'permission-rules', values: [value(4)] })])
  assert.deepEqual(mine().map(f => f.scope), ['repo'])
  // The same id and rev in both, open: one answer is for both.
  s.saveTarget('permission-rules', MACHINE, [secret({ check: 'permission-rules', target: MACHINE, values: [value(5)] })])
  s.saveTarget('permission-rules', FILES, [secret({ check: 'permission-rules', values: [value(5)] })])
  assert.deepEqual([mine().length, s.judge([verdict(mine()[0], 'dismissed')]).length, mine().length], [2, 1, 0])
})

test('a dismissed key is not asked about again for its old version, unless that one is worse', t => {
  const s = setUp(t).open(), values = [value(1, { on: ['me/app'] })]
  s.visibility('me/app', 'public')
  s.saveTarget('leaks', HISTORY, [secret({ target: HISTORY, path: 'src/old.js', values })])
  for (const [more, before, after] of [[{ path: 'src/new.js' }, ['urgent'], []], [{ path: 'tests/a.js', test: true }, ['urgent', 'important'], ['urgent']]]) {
    s.saveTarget('leaks', FILES, [secret({ ...more, values })])
    assert.deepEqual(s.list().map(f => f.cls), before)
    s.judge([verdict(s.list().find(f => f.path === more.path), 'dismissed')])
    assert.deepEqual(s.list().map(f => f.cls), after)
  }
})

test('findings that are not saved are weighed the same way, with their judgements', t => {
  const s = setUp(t).open()
  s.saveTarget('leaks', FILES, [secret()])
  const saved = one(s.list())
  s.judge([verdict(saved, 'dismissed')])
  const [again, other] = s.assess([secret(), secret({ path: 'z.js', values: [value(2)] })]).sort((a, b) => (a.path < b.path ? -1 : 1))
  assert.deepEqual([again.status, again.rev, other.status, other.cls], ['dismissed', saved.rev, 'open', 'convenient'])
  assert.deepEqual(s.list(), [])
})

// ---------------------------------------------------------------- several processes

// Starts each [name, ...args] of RACE in a process of its own; all begin at the same moment.
const RACE = `
import { openState } from '${LIB}state.mjs'
import { finding } from '${LIB}finding.mjs'
const [job, start, options, arg] = JSON.parse(process.argv[1])
while (Date.now() < start);
const { repo, ...rest } = options
if (job === 'key') console.log(openState(repo, rest).key.toString('hex'))
if (job === 'judge') openState(repo, rest).judge([arg])
if (job === 'own') for (let i = 0; i < 25; i++) {
  const s = openState(repo, rest), target = { wt: 'aaaa1111', name: arg.name }
  s.saveTarget('packages', target, [finding({ check: 'packages', group: 'security', rule: 'x', path: arg.name, target, evidence: ['aaaaaaaa'], count: 1, text: 'x', fix: 'package', cls: 'important' })])
  if (!s.list().some(f => f.path === arg.name)) throw new Error('lost')
}
if (job === 'scan') for (let i = 0; i < 25; i++) {
  const s = openState(repo, rest)
  s.saveTarget('packages', arg.target, arg.args.map(finding))
  if (s.list().length > arg.args.length) throw new Error('too many')
}
`
async function race(t, jobs) {
  const start = Date.now() + 1200
  return Promise.all(jobs.map(([job, options, arg]) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', RACE, JSON.stringify([job, start, options, arg])], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, killSignal: 'SIGKILL' })
    t.after(() => child.kill('SIGKILL'))
    let out = '', err = ''
    child.stdout.on('data', piece => { out += piece })
    child.stderr.on('data', piece => { err += piece })
    child.on('error', reject)
    child.on('close', code => (code === 0 ? resolve(out.trim()) : reject(new Error(`${job}: ${code} ${err}`))))
  })))
}

test('review focus 4: 8 processes judge 8 findings while 2 scan: all 8 judgements are there, every file parses', { timeout: 60000 }, async t => {
  const { open, env, repo, state } = setUp(t)
  const args = Array.from({ length: 8 }, (_, i) => ({
    check: 'packages', group: 'security', rule: `web p${i}`, path: 'pnpm-lock.yaml', target: FILES, evidence: [h(i)], count: 1, text: 'x', fix: 'package', cls: 'important',
  }))
  const s = open(10)
  s.saveTarget('packages', FILES, args.map(finding))
  const options = { repo, env, now: T(11), wt: W1, order: ORDER }
  await race(t, [
    ...s.list().map(f => ['judge', options, verdict(f, 'dismissed')]),
    ...[1, 2].map(() => ['scan', options, { target: FILES, args }]),
  ])
  assert.deepEqual(open(12).list(), [])
  const files = filesBelow(doctorOf(state)).filter(x => x.isFile)
  assert.equal(files.filter(x => x.file.includes('judged/')).length, 8)
  for (const { file } of files) if (file.endsWith('.json')) JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(files.filter(x => x.file.includes('.tmp-')), [])
})

test('8 processes save results of one check at the same time: none is lost', { timeout: 60000 }, async t => {
  const { open, env, repo, state } = setUp(t)
  await race(t, Array.from({ length: 8 }, (_, i) => ['own', { repo, env, now: T(11), wt: W1, order: ORDER }, { name: `t${i}` }]))
  assert.deepEqual(open(12).list().map(f => f.path).sort(), Array.from({ length: 8 }, (_, i) => `t${i}`))
  assert.deepEqual(filesBelow(doctorOf(state)).filter(x => x.file.includes('.tmp-')), [])
})

test('8 processes start on an empty state folder: one key', { timeout: 60000 }, async t => {
  const { env, repo, state } = setUp(t)
  fs.rmdirSync(state)
  const keys = await race(t, Array.from({ length: 8 }, () => ['key', { repo, env, wt: W1 }]))
  assert.equal(new Set(keys).size, 1)
  assert.match(keys[0], /^[0-9a-f]{64}$/)
  assert.equal(fs.readFileSync(path.join(doctorOf(state), 'key')).toString('hex'), keys[0])
})

// ---------------------------------------------------------------- the folder

test('files are 0600 and folders 0700 under umask 000', t => {
  const { open, state } = setUp(t)
  fs.rmdirSync(state)
  const before = process.umask(0)
  try {
    const s = open()
    s.saveTarget('leaks', FILES, [secret()]); s.saveTarget('leaks', MACHINE, [secret({ target: MACHINE })])
    s.judge(s.list().map(f => verdict(f, 'confirmed', 'verified')))
    s.visibility('a/b', 'public'); s.firstTime('x'); s.allow('npm-names')
  } finally { process.umask(before) }
  const all = filesBelow(state)
  assert.ok(all.length > 12)
  for (const { file, isFile } of [{ file: state }, ...all]) assert.equal(fs.statSync(file).mode & 0o777, isFile ? 0o600 : 0o700, file)
})

test('firstTime is true once, allow is kept, both per repository', t => {
  const { open } = setUp(t), s = open()
  assert.deepEqual([s.firstTime('a'), s.firstTime('a'), s.firstTime('b'), open(11).firstTime('a')], [true, false, true, false])
  assert.equal(s.allowed('npm-names'), false)
  s.allow('npm-names'); s.allow('npm-names')
  const other = open(11, { repo: place(t) })
  assert.deepEqual([open(11).allowed('npm-names'), other.allowed('npm-names'), other.firstTime('a')], [true, false, true])
  assert.throws(() => s.allow('../x'), TypeError)
})

test('the state holds no raw path, name or value, and no common folder with a secret in its name', async t => {
  const { env, state } = fakeHome(t), key = 'gh' + 'p_' + sha256Hex('y').slice(0, 20) + 'ABCdefGHIjklMNOpqr'
  const dir = path.join(plainDir(t), 'repo')
  fs.renameSync(makeRepo(t, { files: { a: '1' } }).dir, dir)
  const repo = await openRepo(dir, { env })
  const s = openState(repo, { env, now: T(10), order: ORDER }), target = { wt: repo.worktrees[0].id, name: 'files' }
  s.saveTarget('leaks', target, [secret({ target, path: `${key}/x`, text: `in ${key}`, rule: key })])
  s.judge(s.list().map(f => verdict(f, 'confirmed', 'verified')))
  s.firstTime(key)
  const infoOf = () => filesBelow(doctorOf(state)).filter(x => x.file.endsWith('info.json')).map(x => JSON.parse(fs.readFileSync(x.file, 'utf8')))
  assert.deepEqual([infoOf()[0].v, infoOf()[0].common, infoOf()[0].ino], [1, repo.common, fs.statSync(repo.common).ino])
  openState(place(t, { dir: path.join(tempDir(t), key) }), { env, wt: W1 }).firstTime('x')
  assert.deepEqual(infoOf().map(i => i.common === null).sort(), [false, true])
  for (const { file, isFile } of filesBelow(state)) assert.ok(!file.includes(key) && !(isFile && fs.readFileSync(file, 'latin1').includes(key)), file)
})

for (const [what, folderOf] of [['', plainDir], [', also when its path is not kept', tempDir]]) test(`another repository at the same path starts fresh; a moved one keeps its judgements${what}`, t => {
  const { open, repo, state } = setUp(t, { dir: path.join(folderOf(t), 'repo') }), s = open()
  const save = store => store.saveTarget('leaks', FILES, [secret()])
  save(s)
  s.judge([verdict(one(s.list()), 'dismissed')])
  const moved = `${repo.top}-moved`
  fs.renameSync(repo.top, moved)
  const there = place(t, { dir: moved }), m = open(11, { repo: there })
  assert.deepEqual(m.list(), [])
  save(m)
  assert.deepEqual([m.list(), m.key], [[], s.key])
  // Another one at the old path, then one at the new path.
  const fresh = open(12, { repo: place(t, { dir: repo.top }) })
  save(fresh)
  assert.equal(fresh.list().length, 1)
  assert.deepEqual(open(12, { repo: there }).list(), [])
  for (const round of [1, 2]) {
    fs.renameSync(moved, path.join(folderOf(t), 'kept')) // kept, so that its inode is not used again
    const next = open(13, { repo: place(t, { dir: moved }) })
    assert.deepEqual(next.list(), [])
    save(next)
    assert.equal(next.list().length, 1)
    assert.equal(fs.readdirSync(doctorOf(state)).filter(name => /^[0-9a-f]{16}\.old-20261224/.test(name)).length, round)
  }
})

// A repository with a dismissed key, and how many findings a store of a later scan lists for it.
function dismissed(t) {
  const set = setUp(t, { dir: path.join(plainDir(t), 'repo') }), s = set.open(10)
  s.saveTarget('leaks', FILES, [secret()])
  s.judge([verdict(one(s.list()), 'dismissed')])
  const info = one(filesBelow(doctorOf(set.state)).filter(x => x.file.endsWith('info.json'))).file
  const asks = (repo = set.repo) => { const later = set.open(11, { repo }); later.saveTarget('leaks', FILES, [secret()]); return later.list().length }
  const edit = more => fs.writeFileSync(info, JSON.stringify({ ...JSON.parse(fs.readFileSync(info, 'utf8')), ...more }))
  const aside = () => fs.readdirSync(doctorOf(set.state)).filter(name => name.includes('.old-')).length
  return { ...set, info, asks, edit, aside }
}

test('another device number is the same repository, another inode or birth time is not', t => {
  const a = dismissed(t), real = JSON.parse(fs.readFileSync(a.info, 'utf8'))
  a.edit({ dev: real.dev + 1 })
  assert.deepEqual([a.asks(), a.aside(), JSON.parse(fs.readFileSync(a.info, 'utf8'))], [0, 0, real])
  for (const name of ['ino', 'birthtimeMs']) {
    const b = dismissed(t)
    b.edit({ [name]: real[name] + 1 })
    assert.deepEqual([b.asks(), b.aside()], [1, 1], name)
  }
})

test('without a birth time the device counts too', t => {
  const { statSync, lstatSync } = fs
  const unborn = look => (...args) => { const st = look(...args); if (st && typeof st.dev === 'number') st.birthtimeMs = 0; return st }
  t.mock.method(fs, 'statSync', unborn(statSync)); t.mock.method(fs, 'lstatSync', unborn(lstatSync))
  const a = dismissed(t)
  assert.deepEqual([a.asks(), a.aside()], [0, 0])
  a.edit({ dev: 1 })
  assert.deepEqual([a.asks(), a.aside()], [1, 1])
})

test('a moved repository is found on another device, behind a link at its old place, and when another one is there', t => {
  for (const what of ['device', 'link', 'cloned again']) {
    const a = dismissed(t), old = a.repo.top, moved = `${old}-moved`
    if (what === 'device') a.edit({ dev: 1 })
    fs.renameSync(old, moved)
    if (what === 'link') fs.symlinkSync(moved, old)
    const again = what === 'cloned again' && place(t, { dir: old })
    assert.deepEqual([a.asks(place(t, { dir: moved })), a.aside()], [0, 0], what)
    if (again) assert.deepEqual([a.asks(again), a.asks(place(t, { dir: moved }))], [1, 0])
  }
})

test('a folder that was put aside is not taken over', t => {
  const a = dismissed(t), moved = `${a.repo.top}-moved`
  fs.renameSync(a.repo.top, moved)
  assert.equal(a.asks(place(t, { dir: a.repo.top })), 1)
  assert.deepEqual([a.aside(), a.asks(place(t, { dir: moved }))], [1, 1])
})

test('a repository whose folder is still there is not taken over', t => {
  const a = dismissed(t), other = place(t), { dev, ino, birthtimeMs } = fs.statSync(other.common), { lstatSync } = fs
  a.edit({ dev, ino, birthtimeMs })
  // Two folders with the same numbers: a copy of a whole disk.
  const mock = t.mock.method(fs, 'lstatSync', (file, ...rest) => (file === a.repo.common ? lstatSync(other.common) : lstatSync(file, ...rest)))
  assert.equal(a.asks(other), 1)
  mock.mock.restore()
  // Nor does a broken folder of another repository stop this one.
  fs.writeFileSync(a.info, '{')
  assert.equal(a.asks(place(t)), 1)
  assert.throws(() => a.open(11), refused('CORRUPT_STATE'))
})

test('a folder that another process moves away meanwhile is made again, but not for ever', t => {
  const { open, state } = setUp(t), { linkSync } = fs
  open(10, { repo: place(t) })
  let calls = 0, times = 1
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to.endsWith('info.json') && ++calls <= times) fs.renameSync(path.dirname(to), path.join(tempDir(t), 'away'))
    return linkSync(from, to)
  })
  open().saveTarget('leaks', FILES, [])
  assert.equal(calls, 2)
  times = Infinity
  assert.throws(() => open(10, { repo: place(t) }), refused('STATE_UNREADABLE'))
  assert.ok(calls < 100)
  assert.ok(fs.existsSync(doctorOf(state)))
})

test('a relative root, a root inside the project and a root that links into it are refused; so are a key others can read and a folder others can write', t => {
  const { env, home, state, repo } = setUp(t), { dir } = { dir: tempDir(t) }
  const open = root => openState(repo, { env: { ...env, TECH_LEAD_STATE: root }, now: T(10), wt: W1 })
  const link = (to, name) => { fs.symlinkSync(to, path.join(dir, name)); return path.join(dir, name) }
  const linked = path.join(dir, 'linked')
  fs.mkdirSync(linked)
  repo.worktrees[1].path = linked
  const before = fs.readdirSync(repo.top)
  for (const [what, root] of [
    ['relative', 'state'], ['the project', repo.top], ['below it', path.join(repo.top, 'a/b')], ['its git folder', path.join(repo.common, 'x')], ['another worktree', path.join(linked, 'x')],
    ['a link to it', link(repo.top, 'l1')], ['below a link to it', path.join(link(repo.top, 'l2'), 'x/y')], ['a link to nothing', link(path.join(repo.top, 'none'), 'l3')], ['a file', path.join(repo.top, '../f')],
  ]) {
    if (what === 'a file') fs.writeFileSync(root, '')
    assert.throws(() => open(root), refused('BAD_STATE_ROOT', { detail: /./ }), what)
  }
  assert.deepEqual([fs.readdirSync(repo.top), fs.readdirSync(linked)], [before, []])
  // The root is fine, what we would write into is a worktree.
  repo.worktrees[1].path = path.join(state, 'tech-lead')
  fs.mkdirSync(repo.worktrees[1].path)
  assert.throws(() => open(state), refused('BAD_STATE_ROOT'))
  repo.worktrees[1].path = linked
  // A link to a folder elsewhere is the owner's own choice, and without a variable it is the home folder.
  open(link(state, 'l4'))
  openState(repo, { env: { ...env, TECH_LEAD_STATE: '' }, wt: W1 })
  assert.ok(fs.existsSync(path.join(doctorOf(path.join(home, '.local/state')), 'key')))

  const doctor = doctorOf(state), key = path.join(doctor, 'key')
  for (const [file, open_, right] of [[key, 0o640, 600], [key, 0o604, 600], [doctor, 0o770, 700], [doctor, 0o755, 700]]) {
    fs.chmodSync(file, open_)
    assert.throws(() => open(state), refused('BAD_STATE_ROOT', { detail: new RegExp(`chmod ${right} '`) }))
    fs.chmodSync(file, right === 600 ? 0o600 : 0o700)
    open(state)
  }
})

test('a folder or key of another user is refused', { skip: !process.getuid }, t => {
  const { open, state } = setUp(t)
  open()
  const { lstatSync, fstatSync } = fs, key = fs.statSync(path.join(doctorOf(state), 'key')).ino, doctor = fs.statSync(doctorOf(state)).ino
  for (const whose of [key, doctor]) {
    const foreign = st => (st?.ino === whose ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: st.uid + 1 }) : st)
    const mocks = [t.mock.method(fs, 'lstatSync', (...args) => foreign(lstatSync(...args))), t.mock.method(fs, 'fstatSync', (...args) => foreign(fstatSync(...args)))]
    assert.throws(() => open(), refused('BAD_STATE_ROOT', { detail: /another user/ }))
    for (const mock of mocks) mock.mock.restore()
  }
  open()
})

test('a link anywhere below the root is refused, and nothing is written through it', t => {
  const { env, state, repo } = setUp(t), open = () => openState(repo, { env, now: T(10), wt: W1 })
  const save = () => { const s = open(); s.saveTarget('leaks', FILES, [secret()]); s.judge(s.list().map(f => verdict(f, 'confirmed', 'verified'))); s.visibility('a/b', 'public'); s.firstTime('x'); s.allow('npm-names') }
  save()
  const mine = one(fs.readdirSync(doctorOf(state)).filter(name => /^[0-9a-f]{16}$/.test(name)))
  for (const rel of ['', 'doctor', 'doctor/key', `doctor/${mine}`, ...['checks', 'judged', 'visibility', 'shown', 'allowed'].map(name => `doctor/${mine}/${name}`)]) {
    const at = path.join(state, 'tech-lead', rel), aside = path.join(tempDir(t), 'aside')
    fs.renameSync(at, aside)
    fs.symlinkSync(aside, at)
    const before = JSON.stringify(filesBelow(path.dirname(aside)))
    assert.throws(save, refused('BAD_STATE_ROOT'), rel)
    assert.equal(JSON.stringify(filesBelow(path.dirname(aside))), before, rel)
    fs.unlinkSync(at)
    fs.renameSync(aside, at)
    save()
  }
})

test('a file that does not parse is left as it is and named', t => {
  const { open, state } = setUp(t), s = open()
  s.visibility('a/b', 'public')
  s.saveTarget('leaks', FILES, [secret({ values: [value(1, { on: ['a/b'] })] })])
  s.judge(s.list().map(f => verdict(f, 'confirmed', 'verified')))
  const files = filesBelow(doctorOf(state)).filter(x => x.file.endsWith('.json')).map(x => x.file)
  assert.equal(files.length, 4)
  for (const file of files) {
    const good = fs.readFileSync(file)
    for (const bad of ['', '{"started":', '[]', '{}', 'null']) {
      fs.writeFileSync(file, bad)
      const use = () => { const again = open(11); again.list(); again.saveTarget('leaks', FILES, []) }
      assert.throws(use, e => { assert.equal(e.code, 'CORRUPT_STATE'); assert.equal(e.detail, file); return true }, `${file} ${bad}`)
      assert.equal(fs.readFileSync(file, 'utf8'), bad)
    }
    fs.writeFileSync(file, good)
  }
  const key = path.join(doctorOf(state), 'key')
  fs.writeFileSync(key, 'short')
  assert.throws(() => open(), e => e.code === 'CORRUPT_STATE' && e.detail === key)
})

test('a file or folder that cannot be read is not called broken', { skip: isRoot }, t => {
  const { open, state } = setUp(t), s = open()
  s.visibility('a/b', 'public')
  s.saveTarget('leaks', FILES, [secret({ values: [value(1, { on: ['a/b'] })] })])
  s.judge(s.list().map(f => verdict(f, 'confirmed', 'verified')))
  const all = filesBelow(doctorOf(state)).filter(x => x.file.endsWith('.json') || /(?:checks|judged|key)$/.test(x.file) && !x.file.includes('machine'))
  assert.equal(all.length, 7)
  for (const { file, isFile } of all) {
    fs.chmodSync(file, isFile ? 0 : 0o300)
    assert.throws(() => open(11).list(), refused('STATE_UNREADABLE', { detail: new RegExp(`${path.basename(file)}$`) }), file)
    fs.chmodSync(file, isFile ? 0o600 : 0o700)
  }
  assert.equal(open(11).list().length, 1)
})

test('a write that fails leaves the old result and no temporary file', { skip: isRoot }, t => {
  const { open, state } = setUp(t), s = open()
  s.saveTarget('leaks', FILES, [secret()])
  const mock = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('disk'), { code: 'EIO' }) })
  assert.throws(() => s.saveTarget('leaks', FILES, []), { code: 'EIO' })
  mock.mock.restore()
  assert.equal(s.list().length, 1)
  assert.deepEqual(filesBelow(state).filter(x => x.file.includes('.tmp-')), [])
})

test('time grows with the size of the state, not faster', { timeout: 60000 }, t => {
  const run = n => {
    const s = setUp(t).open(), target = i => ({ wt: W1, name: `t${i}` })
    const values = Array.from({ length: n }, (_, i) => value(i, { certainty: 'look' }))
    // Many findings in one target, many values in one finding, one value in many findings.
    s.saveTarget('leaks', target(0), Array.from({ length: n }, (_, i) => secret({ target: target(0), path: `p${i}`, values: [value(i), value('same')] })))
    s.saveTarget('leaks', HISTORY, [secret({ target: HISTORY, path: 'big', values })])
    const from = performance.now()
    s.judge(s.list().slice(0, 50).map(f => verdict(f, 'confirmed', 'verified')))
    s.list({ tried: ['leaks'], done: [target(0)] })
    return performance.now() - from
  }
  run(200)
  const small = run(1000), big = run(8000)
  assert.ok(big < 24 * Math.max(small, 20), `${small} ms, then ${big} ms for eight times as much`)
})
