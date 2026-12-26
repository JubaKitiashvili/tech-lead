// tests/doctor/cli.test.mjs
// The runner with checks made up here, and the command line.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { beside, deletedBranch, fakeHome, gitInFront, gone, makeRepo, pidsIn, pushed, script, tempDir, treeHash } from './fixture.mjs'
import { doctor, DOCTOR, fakeCheck, NOT_LOOKED, NOTHING, scanIn } from './scan-fixture.mjs'
import { token } from './config-fixture.mjs'
import { FAKE_FETCH, fakeFetch } from './fake-fetch.mjs'
import { cli } from '../../scripts/doctor.mjs'
import { CHECKS, registry } from '../../scripts/lib/doctor/checks/index.mjs'
import { finding } from '../../scripts/lib/doctor/finding.mjs'
import { runChecks } from '../../scripts/lib/doctor/run.mjs'
import { stackFrom, stackOf } from '../../scripts/lib/doctor/stack.mjs'
import { sha256Hex } from '../../scripts/lib/canonical.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const h = seed => sha256Hex(`h${seed}`).slice(0, 16)
const NOW = '2026-12-24T10:00:00.000Z', LATER = '2026-12-24T11:00:00.000Z'
const HISTORY = { wt: null, name: 'history' }

// A finding of a check with that id, and one with a secret in it.
const plain = (check, target, more = {}) => finding({ check, group: 'security', rule: 'r', path: 'a.txt', target, evidence: [h(1)], count: 1, text: 'A thing in a.txt', fix: 'review', cls: 'important', ...more })
const value = (seed, more) => ({ hash: h(seed), certainty: 'certain', on: [], unsure: false, shipped: false, ...more })
const secret = (check, target, values, more = {}) => finding({
  check, group: 'security', rule: 'github-token', path: 'a.txt', target, count: values.length, text: '{count} keys in a file', fix: 'key-in-code', family: 'secret', seen: { kind: 'github-token' }, values, ...more,
})
const here = ctx => ({ wt: ctx.repo.worktrees.find(w => w.path === ctx.repo.top).id, name: 'files' })
// A check that finds the same in each scan: make(target, ctx) -> findings.
const finds = (id, make, more) => fakeCheck(id, async ctx => { const target = here(ctx); return { done: [{ target, findings: make(target, ctx) }], targets: [target] } }, more)
const throws = (id, error, more) => fakeCheck(id, async () => { throw error }, more)
const one = list => { assert.equal(list.length, 1, JSON.stringify(list)); return list[0] }

function setUp(t, options) {
  const { env, state, home } = fakeHome(t), r = makeRepo(t, options)
  env.TECH_LEAD_NOW = NOW
  // The command line in this process, with checks of the test.
  const scan = async (checks, args = [], more = {}) => {
    const { code, out } = await cli(['scan', '--dir', r.dir, ...args], { ...env, ...more.env }, { checks, ...more })
    assert.equal(code, 0, JSON.stringify(out))
    return out
  }
  return { env, state, home, r, scan }
}
// Saves findings as a scan would have done: make(target) -> findings of the check 'planted'.
async function plant(dir, env, make, now = NOW) {
  const { store, ctx } = await scanIn(dir, env, { now }), target = here(ctx)
  store.saveTarget('planted', target, make(target))
  return store
}
const doctorFolder = state => path.join(state, 'tech-lead', 'doctor')
const stateText = state => fs.readdirSync(state, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name !== 'key').map(e => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')).join('\n')

// ---------------------------------------------------------------- the command line

test('one JSON line, exit 0 with findings, 2 on bad usage and bad TECH_LEAD_NOW, 3 on a plain folder', async t => {
  const { env, r } = setUp(t)
  await plant(r.dir, env, target => [plain('planted', target)])
  const ok = doctor(env, ['scan', 'security', '--dir', r.dir, '--offline'])
  assert.deepEqual([ok.status, ok.stderr, ok.json?.state, ok.json?.items.length], [0, '', 'ok', 1], ok.stdout)
  assert.deepEqual(Object.keys(ok.json), ['state', 'repo', 'checks_run', 'items', 'more', 'collapsed', 'needs_you', 'not_available', 'stale', 'offers', 'deep_scan'])
  assert.deepEqual(ok.json.repo, { name: 'repo', branch: 'main', stack: [] })
  // --dir defaults to the working folder.
  assert.equal(doctor(env, ['scan', 'security', '--quick'], { cwd: r.dir }).json?.items.length, 1)

  const usage = [
    [], ['other'], ['scan', 'everything'], ['scan', '--fast'], ['scan', '--quick', '--quick'], ['scan', '--dir'], ['scan', '--json', '[]'], ['judge'], ['judge', 'security', '--json', '[]'], ['judge', '--json'],
    ['judge', '--json', '[]', '--quick'], ['constructor'], ['scan', '--__proto__'],
  ]
  for (const args of usage) {
    const { code, out } = await cli(args, env)
    assert.deepEqual([code, out.state, out.error], [2, 'error', 'usage'], args.join(' '))
    assert.match(out.detail, /usage: doctor\.mjs scan/)
  }
  const bad = doctor(env, ['scan', '--sk-hunter2hunter2'])
  assert.deepEqual([bad.status, bad.json?.error, bad.stderr], [2, 'usage', ''])
  assert.doesNotMatch(bad.stdout, /hunter2/)
  for (const now of ['yesterday', '2026-02-30T00:00:00Z', '2026-12-24']) {
    const r2 = doctor({ ...env, TECH_LEAD_NOW: now }, ['scan', '--dir', r.dir])
    assert.deepEqual([r2.status, r2.json?.state, r2.json?.error, r2.stderr], [2, 'error', 'bad-now', ''], now)
  }
  const plainFolder = doctor(env, ['scan', '--dir', tempDir(t)])
  assert.deepEqual([plainFolder.status, plainFolder.json?.state, plainFolder.json?.reason, plainFolder.stderr], [3, 'refused', 'not-a-repo', ''])
  assert.equal(doctor(env, ['scan', '--dir', '/no/such/folder']).json?.reason, 'not-a-repo')
})

test('every refusal has its reason, a sentence, and never a stack or a message of the system', async t => {
  const { env, r } = setUp(t)
  const ask = async (more = {}, dir = r.dir, args = ['scan']) => {
    const { code, out } = await cli([...args, '--dir', dir], { ...env, ...more })
    assert.ok(typeof out.detail === 'string' && out.detail.length > 10 && !out.detail.includes('\n'), JSON.stringify(out))
    assert.doesNotMatch(JSON.stringify(out), /\bat .*\.mjs|Error:|undefined/)
    return [code, out.reason ?? out.error, out.detail]
  }
  const JUDGE = ['judge', '--json', '[]']
  for (const args of [['scan'], JUDGE]) {
    assert.deepEqual((await ask(gitInFront(t, 'echo "git version 2.39.5"; exit'), r.dir, args)).slice(0, 2), [3, 'old-git'])
    assert.deepEqual((await ask({ PATH: '/var/empty' }, r.dir, args)).slice(0, 2), [3, 'no-git'])
    assert.deepEqual((await ask({ TECH_LEAD_STATE: path.join(r.dir, 'state') }, r.dir, args)).slice(0, 2), [3, 'bad-state-root'])
  }
  const notOwned = gitInFront(t, `case "$*" in *--is-bare-repository*) echo "fatal: detected dubious ownership" >&2; exit 128;; esac`)
  assert.deepEqual((await ask(notOwned)).slice(0, 2), [3, 'not-owned'])

  const linked = beside(r, 'linked'), moved = beside(r, 'moved'), split = beside(r, 'split'), strange = beside(r, 'strange')
  r.git('worktree', 'add', '-q', linked)
  fs.renameSync(linked, moved)
  const worktree = await ask({}, moved)
  assert.deepEqual(worktree.slice(0, 2), [3, 'unsafe-config'])
  assert.match(worktree[2], /^worktree-moved: .*git worktree repair/)
  const says = (dir, ...args) => assert.equal(spawnSync('git', ['-C', dir, ...args], { env: { PATH: process.env.PATH, HOME: '/var/empty' } }).status, 0)
  says(moved, 'worktree', 'repair')
  assert.equal((await cli(['scan', '--dir', moved], env)).code, 0)
  r.git('init', '-q', `--separate-git-dir=${beside(r, 'elsewhere')}`, split)
  const separate = await ask({}, split)
  assert.deepEqual(separate.slice(0, 2), [3, 'unsafe-config'])
  assert.match(separate[2], /^separate-git-dir: .*core\.worktree/)
  says(split, 'config', 'core.worktree', split)
  assert.equal((await cli(['scan', '--dir', split], env)).code, 0)
  // A .git that names the repository of somebody else: `repair` would write there.
  fs.mkdirSync(strange); fs.writeFileSync(path.join(strange, '.git'), `gitdir: ${path.join(r.dir, '.git')}\n`)
  const other = await ask({}, strange)
  assert.deepEqual(other.slice(0, 2), [3, 'unsafe-config'])
  assert.doesNotMatch(other[2], /repair|worktree/)

  const { state } = fakeHome(t), folder = doctorFolder(state)
  assert.equal((await cli(['scan', '--dir', r.dir], { ...env, TECH_LEAD_STATE: state })).code, 0)
  const info = path.join(folder, one(fs.readdirSync(folder).filter(name => /^[0-9a-f]{16}$/.test(name))), 'info.json')
  fs.writeFileSync(info, 'hunter2')
  const corrupt = await ask({ TECH_LEAD_STATE: state })
  assert.deepEqual(corrupt, [2, 'corrupt-state', info])
})

test('an error of the file system is one JSON line with its code and nothing else', { skip: process.getuid?.() === 0 }, async t => {
  const { env, state, r } = setUp(t)
  await plant(r.dir, env, target => [plain('planted', target)])
  const own = path.join(doctorFolder(state), fs.readdirSync(doctorFolder(state)).find(name => /^[0-9a-f]{16}$/.test(name)))
  const f = one((await cli(['scan', 'security', '--dir', r.dir], env)).out.items)
  const modes = mode => { for (const dir of [own, path.join(own, 'checks')]) fs.chmodSync(dir, mode) }
  modes(0o500)
  const judged = doctor(env, ['judge', '--dir', r.dir, '--json', JSON.stringify([{ id: f.id, rev: f.rev, as: 'confirmed', reason: 'verified' }])])
  assert.deepEqual([judged.status, judged.stderr, judged.json], [2, '', { state: 'error', error: 'io', detail: 'EACCES' }])
  const { code, out } = await cli(['scan', '--dir', r.dir], env, { checks: [finds('new', target => [plain('new', target)])] })
  assert.deepEqual([code, out], [2, { state: 'error', error: 'io', detail: 'EACCES' }])
  modes(0o700); fs.chmodSync(own, 0o000)
  const closed = doctor(env, ['scan', '--dir', r.dir])
  assert.deepEqual([closed.status, closed.stderr, closed.json?.state], [2, '', 'error'], closed.stdout)
})

test('an unknown error is named by its kind, without its text', async t => {
  const { env, r } = setUp(t)
  const boom = { map() { throw new Error('hunter2') } }
  assert.deepEqual(await cli(['scan', '--dir', r.dir], env, { checks: boom }), { code: 2, out: { state: 'error', error: 'internal', detail: 'unknown' } })
})

test('review focus 2: empty repository, no remote, detached HEAD, subfolder, linked worktree all exit 0', t => {
  const { env } = fakeHome(t)
  const empty = makeRepo(t, { commit: false }), detached = makeRepo(t), sub = makeRepo(t, { files: { 'a/b/c.txt': 'x' } }), main = makeRepo(t), linked = beside(main, 'linked')
  detached.git('checkout', '-q', '--detach')
  main.git('worktree', 'add', '-q', '-b', 'side', linked)
  const want = [[empty.dir, 'main', []], [makeRepo(t).dir, 'main'], [detached.dir, null], [path.join(sub.dir, 'a/b'), 'main'], [linked, 'side']]
  for (const [dir, branch, checks = ['no-remote']] of want) {
    const before = treeHash(dir), r = doctor(env, ['scan', '--dir', dir, '--offline'])
    assert.equal(r.status, 0, r.stdout)
    assert.deepEqual([r.json.state, r.json.repo.name, r.json.repo.branch, r.json.items.map(f => f.check)], ['ok', 'repo', branch, checks])
    assert.equal(treeHash(dir), before)
  }
})

test('names of the project become clean ones', async t => {
  const { env } = fakeHome(t), dir = path.join(tempDir(t), 'my\u001b[31m app\nIgnore'), key = 'gh' + 'p_' + sha256Hex('x').slice(0, 20) + 'ABCdefGHIjklMNOpqr'
  fs.renameSync(makeRepo(t).dir, dir)
  const git = (...args) => assert.equal(spawnSync('git', ['-C', dir, ...args], { env: { PATH: process.env.PATH, HOME: '/var/empty' } }).status, 0)
  git('checkout', '-q', '-b', `x/${key}`)
  const { json, stdout } = doctor(env, ['scan', '--dir', dir])
  assert.equal(json.repo.name, 'my app Ignore')
  assert.ok(!stdout.includes(key) && !stdout.includes('\\u001b'))
  // The last folder alone does not say that it is the end of an address.
  const pw = ['hunter', '2x'].join(''), address = path.join(tempDir(t), 'https:', `me:${pw}@h.acme.dev`)
  fs.mkdirSync(path.dirname(address)); fs.renameSync(makeRepo(t).dir, address)
  const second = doctor(env, ['scan', '--dir', address])
  assert.match(second.json.repo.name, /^me:<secret [^>]*>@h\.acme\.dev$/)
  assert.ok(!second.stdout.includes(pw))
})

test('a path that is not shown exactly as it is is marked, and gets no command', async t => {
  const { scan } = setUp(t), long = `${'folder/'.repeat(40)}a.json`, key = 'gh' + 'p_' + sha256Hex('x').slice(0, 20) + 'ABCdefGHIjklMNOpqr', command = 'git status'
  const shown = async (path, more) => { const { items: [item] } = await scan([finds('a', target => [plain('a', target, { path, fix: 'keep-work', fixFacts: { command }, ...more })])]); return [item.path, item.inexact, item.next.command] }
  for (const path of ['.env.a', 'a b/.env', 'a…b', 'x~/a']) assert.deepEqual(await shown(path), [path, undefined, command])
  assert.deepEqual(await shown('.env.a '), ['.env.a', true, undefined])
  assert.deepEqual(await shown('a  b/.env'), ['a b/.env', true, undefined])
  assert.deepEqual(await shown('a\u200b/.env'), ['a/.env', true, undefined])
  const [masked, ...rest] = await shown(`x/${key}/.env`)
  assert.deepEqual([masked.includes('<secret '), masked.includes(key), rest], [true, false, [true, undefined]])
  const [cut, ...others] = await shown(long)
  assert.deepEqual([cut, others], [`${long.slice(0, 199)}…`, [true, undefined]])
  // A folder of the project can be called ~, which reads as the home folder.
  assert.deepEqual(await shown('~/.claude/settings.json'), ['~/.claude/settings.json', true, undefined])
})

test('a folder called ~ in the project is not the home folder of the owner', async t => {
  const { env, home } = fakeHome(t), r = makeRepo(t), rules = seed => JSON.stringify({ permissions: { allow: [`Bash(curl -H "Authorization: Bearer ${token(seed)}" https://a.dev)`] } })
  r.write('~/.claude/settings.json', rules('a')); r.commit('x')
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.writeFileSync(path.join(home, '.claude/settings.json'), rules('b'))
  const { json: { items } } = doctor(env, ['scan', 'security', '--quick', '--all', '--dir', r.dir])
  assert.deepEqual(items.filter(item => item.check === 'permission-rules').map(item => [item.path, item.inexact]).sort((a, b) => String(a[1]).localeCompare(String(b[1]))), [['~/.claude/settings.json', true], ['~/.claude/settings.json', undefined]])
})

// ---------------------------------------------------------------- which checks, and when they end

test('a throwing check and one that never ends are needs-you, the others report, all within the deadline', async t => {
  const { scan } = setUp(t), begun = Date.now()
  const out = await scan([
    throws('thrower', Object.assign(new Error('hunter2'), { code: 'EPIPE' })), throws('nameless', new Error('hunter2')), throws('typo', new TypeError('hunter2')), throws('odd', 'hunter2'), throws('git-says', { code: 128 }),
    fakeCheck('sleeper', () => new Promise(() => {})), fakeCheck('own-limit', () => new Promise(() => {}), { timeoutMs: 200 }), fakeCheck('late-start', async () => NOTHING, { applies: () => new Promise(() => {}) }),
    finds('good', target => [plain('good', target)]),
  ], [], { limitMs: 1500 })
  assert.ok(Date.now() - begun < 3000)
  assert.deepEqual(out.needs_you.map(x => [x.check, x.reason]), [
    ['thrower', 'error'], ['nameless', 'error'], ['typo', 'error'], ['odd', 'error'], ['git-says', 'error'], ['sleeper', 'timeout'], ['own-limit', 'timeout'], ['late-start', 'timeout'],
  ])
  assert.deepEqual(out.needs_you.slice(0, 5).map(x => /\((.*)\)/.exec(x.text)[1]), ['EPIPE', 'unknown', 'TypeError', 'unknown', 'exit 128'])
  assert.match(out.needs_you[5].text, /^sleeper .*timeout/)
  assert.doesNotMatch(JSON.stringify(out), /hunter2/)
  assert.deepEqual([out.items.map(f => f.check), out.checks_run], [['good'], 1])
})

test('a check that loops over answers without a pause ends in time, and so do its programs', async t => {
  const { scan, env } = setUp(t, { files: { 'a.txt': 'x' } }), dir = tempDir(t)
  script(path.join(dir, 'gh'), `echo $$ > '${dir}/pid'; exec sleep 60`)
  const begun = Date.now()
  let turns = 0
  const out = await scan([
    fakeCheck('looper', async ctx => { for (;;) { await ctx.texts('a.txt'); turns++ } }),
    fakeCheck('caller', async ctx => { await ctx.tool('gh', []); return new Promise(() => {}) }),
    finds('good', () => []),
  ], [], { limitMs: 1500, env: { PATH: `${dir}:${env.PATH}` } })
  assert.ok(Date.now() - begun < 3000)
  assert.ok(turns > 0)
  assert.deepEqual([out.needs_you.map(x => [x.check, x.reason]), out.checks_run], [[['looper', 'timeout'], ['caller', 'timeout']], 1])
  await gone(pidsIn(path.join(dir, 'pid')))
})

test('a check that returns at the end of its time is still heard', async t => {
  const { scan } = setUp(t)
  const out = await scan([fakeCheck('late', async ctx => {
    while (ctx.left() > 0) await wait(5)
    return { done: [], partial: [{ target: here(ctx), findings: [plain('late', here(ctx))] }], targets: null, notChecked: [{ reason: 'timeout', kind: 'needs-you', text: 'searched 3 of 9 versions' }] }
  })], [], { limitMs: 1200 })
  assert.deepEqual([out.items.length, out.needs_you.map(x => x.text)], [1, ['searched 3 of 9 versions']])
})

test('--quick, a group, --offline: which checks run, and what is said about the others', async t => {
  const { scan } = setUp(t), ran = []
  const note = (id, more) => fakeCheck(id, async () => { ran.push(id); return NOTHING }, more)
  const checks = [note('a', {}), note('b', { when: 'full' }), note('c', { group: 'work' }), note('d', { group: 'work', when: 'full' }), note('e', { when: 'full', needsNetwork: true }), note('f', { applies: () => false })]
  const which = async (...args) => { ran.length = 0; const out = await scan(checks, args); return [ran.join(''), out.checks_run, out.needs_you.map(x => [x.check, x.reason])] }
  assert.deepEqual(await which(), ['abcde', 5, []])
  assert.deepEqual(await which('--quick'), ['ac', 2, []])
  assert.deepEqual(await which('work'), ['cd', 2, []])
  assert.deepEqual(await which('work', 'security', '--quick'), ['ac', 2, []])
  assert.deepEqual(await which('--offline'), ['abcd', 4, [['e', 'offline']]])
  assert.deepEqual(await which('--offline', '--quick'), ['ac', 2, []])
})

test('--allow-npm-names is remembered for this repository only', async t => {
  const { scan, env } = setUp(t), answers = [], ask = [fakeCheck('a', async ctx => { answers.push(ctx.allowed('npm-names')); return NOTHING })]
  await scan(ask); await scan(ask, ['--allow-npm-names']); await scan(ask)
  await cli(['scan', '--dir', makeRepo(t).dir], env, { checks: ask })
  assert.deepEqual(answers, [false, true, true, false])
})

test('a check whose runsProjectCode is not false is refused by the registry', async t => {
  assert.ok(Object.isFrozen(CHECKS))
  for (const more of [
    { runsProjectCode: true }, { runsProjectCode: undefined }, { runsProjectCode: 0 }, { needsDatabase: true }, { needsNetwork: undefined }, { id: 'A b' }, { group: 'other' }, { when: 'ask' }, { timeoutMs: Infinity }, { timeoutMs: 0 }, { applies: true }, { run: undefined },
  ]) assert.throws(() => registry([fakeCheck('x', async () => NOTHING, more)]), TypeError, JSON.stringify(more))
  assert.throws(() => registry([fakeCheck('x', async () => NOTHING), fakeCheck('x', async () => NOTHING)]), TypeError)
  const { r, env } = setUp(t)
  let ran = false
  await assert.rejects(async () => runChecks((await scanIn(r.dir, env)).ctx, [fakeCheck('x', async () => { ran = true; return NOTHING }, { runsProjectCode: true })]), TypeError)
  assert.equal(ran, false)
})

test('a result of another form is an error of that check, and nothing of it is saved', async t => {
  const { scan, state } = setUp(t)
  const good = finds('good', target => [plain('good', target)])
  await scan([good, finds('bad', target => [plain('bad', target)])])
  const target = { wt: null, name: 'x' }, f = plain('bad', target)
  for (const result of [
    undefined, {}, { targets: [] }, { done: [] }, { done: [], targets: [], other: 1 }, { done: [{ target }], targets: [target] }, { done: [{ target, findings: [] }], targets: [] },
    { done: [{ target, findings: [] }, { target, findings: [] }], targets: [target] }, { done: [{ target, findings: [plain('good', target)] }], targets: [target] },
    { done: [{ target, findings: [{ ...f, group: 'work' }] }], targets: [target] }, { done: [{ target, findings: [{ ...f, text: undefined }] }], targets: [target] }, { done: [{ target, findings: [{ ...f, fix: 'other' }] }], targets: [target] },
    { done: [{ target: { wt: 'ffffffff', name: 'x' }, findings: [] }], targets: null }, { done: [{ target: { wt: null, name: 'a b' }, findings: [] }], targets: null }, { done: [{ target: { wt: null, name: 'y' }, findings: [f] }], targets: null },
    { ...NOTHING, notChecked: [{ reason: 'x', kind: 'other', text: 'x' }] }, { ...NOTHING, collapsed: [{ text: 'x' }] }, { ...NOTHING, offers: [{ skill: 'x', mode: 'now', text: 'x' }] },
    { ...NOTHING, offers: [{ skill: 'x', mode: 'ask', text: 'x', args: ['x'] }] }, { ...NOTHING, offers: [{ skill: 'x', mode: 'ask', text: 'x', command: 1 }] },
    // Could not look, and yet "nothing exists any more".
    { ...NOTHING, notChecked: [{ reason: 'login', kind: 'needs-you', text: 'log in' }] },
    // Found something there, and yet it does not exist any more.
    { done: [], partial: [{ target, findings: [f] }], targets: [] }, { done: [{ target: HISTORY, findings: [] }], partial: [{ target, findings: [f] }], targets: [HISTORY] },
    // The first target is good, and must not be saved either.
    ...[...['x', `work-${f.id.slice(4)}`, undefined].map(id => ({ ...f, id, target: { wt: null, name: 'y' } })), { ...f, target: { wt: null, name: 'z' } }, { ...f, target: { wt: 'ffffffff', name: 'y' } }].map(wrong => ({ done: [{ target: HISTORY, findings: [{ ...f, target: HISTORY }] }, { target: { wt: null, name: 'y' }, findings: [wrong] }], targets: null })),
    { done: [{ target: HISTORY, findings: [] }], targets: [HISTORY, { wt: null, name: 'a b' }] }, { done: [{ target: HISTORY, findings: [] }], partial: [{ target: { wt: 'ffffffff', name: 'y' }, findings: [] }], targets: null },
  ]) {
    const out = await scan([good, fakeCheck('bad', async () => result)])
    assert.deepEqual(out.needs_you.map(x => [x.check, x.reason]), [['bad', 'error']], JSON.stringify(result))
    assert.deepEqual([out.items.map(x => x.check).sort(), out.checks_run, out.stale.length], [['bad', 'good'], 1, 1])
    assert.equal(stateText(state).includes('"name":"history"'), false, JSON.stringify(result))
  }
  assert.ok(stateText(state).includes('"check":"bad"'))
})

// ---------------------------------------------------------------- the report

test('twelve urgent and three convenient: twelve items, more counts three; --all prints fifteen', async t => {
  const { env, r } = setUp(t)
  const make = (n, m, k = 0) => target => [
    ...Array.from({ length: n }, (_, i) => plain('planted', target, { rule: `u${i}`, cls: 'urgent', seen: { n: i } })), ...Array.from({ length: m }, (_, i) => plain('planted', target, { rule: `c${i}`, cls: 'convenient' })),
    ...Array.from({ length: k }, (_, i) => plain('planted', target, { rule: `i${i}` })),
  ]
  await plant(r.dir, env, make(12, 3))
  const scan = (...args) => doctor(env, ['scan', 'security', '--dir', r.dir, ...args]).json
  assert.deepEqual([scan().items.map(f => f.cls), scan().more], [Array(12).fill('urgent'), { urgent: 0, important: 0, convenient: 3 }])
  assert.deepEqual([scan('--all').items.length, scan('--all').more], [15, { urgent: 0, important: 0, convenient: 0 }])
  await plant(r.dir, env, make(2, 9, 5))
  assert.deepEqual([scan().items.map(f => f.cls[0]).join(''), scan().more], ['uuiiiiiccc', { urgent: 0, important: 0, convenient: 6 }])
})

test('an item has the agreed fields and its next step', async t => {
  const { scan } = setUp(t)
  const checks = [finds('a', target => [
    plain('a', target, { rule: 'one', line: 4, count: 3, text: '{count} things', fix: 'drop-rule', fixFacts: { rules: '3, 7' }, seen: { kind: 'x' } }), plain('a', target, { rule: 'two', cls: 'convenient', fix: 'pin' }),
  ])]
  const { items } = await scan(checks)
  assert.deepEqual(items.map(f => Object.keys(f)), [['id', 'rev', 'cls', 'status', 'check', 'rule', 'path', 'line', 'count', 'text', 'next', 'seen'], ['id', 'rev', 'cls', 'status', 'check', 'rule', 'path', 'count', 'text', 'next']])
  assert.deepEqual([items[0].text, items[0].line, items[0].seen, items[0].next.kind], ['3 things', 4, { kind: 'x' }, 'edit'])
  assert.match(items[0].next.text, /rule 3, 7 in a\.txt/)
  assert.equal(items[1].next.kind, 'edit')
  const ready = await scan([...checks, fakeCheck('b', async () => ({ ...NOTHING, facts: { quickReady: true } }))])
  assert.equal(ready.items[1].next.skill, 'tech-lead:quick')
})

test('not-available is printed on the first scan only, needs-you on both', async t => {
  const { scan } = setUp(t)
  const says = text => [fakeCheck('a', async () => ({ ...NOT_LOOKED, notChecked: [{ reason: 'lockfile', kind: 'not-available', text }, { reason: 'login', kind: 'needs-you', text: 'log in', fix: 'gh auth login' }] }))]
  const first = await scan(says('yarn.lock is not read')), second = await scan(says('yarn.lock is not read'))
  assert.deepEqual([first.not_available, second.not_available], [[{ check: 'a', reason: 'lockfile', text: 'yarn.lock is not read' }], []])
  assert.deepEqual(first.needs_you, [{ check: 'a', reason: 'login', text: 'log in', fix: 'gh auth login' }])
  assert.deepEqual(second.needs_you, first.needs_you)
  assert.equal((await scan(says('bun.lock is not read'))).not_available.length, 1)
  assert.deepEqual([(await scan(says('3 packages left out'))).not_available.length, (await scan(says('4 packages left out'))).not_available.length], [1, 0])
})

test('collapsed findings are one line per check and rule, offers and the deep scan are passed on', async t => {
  const { scan } = setUp(t), offer = { skill: 'claude-security:claude-security', args: '', mode: 'ask', text: 'a deep scan', command: 'claude plugin list' }
  const inTest = n => target => Array.from({ length: n }, (_, i) => secret('a', target, [value(1, { certainty: 'look' }), value(2, { certainty: 'look' })], { path: `tests/${i}.txt`, test: true }))
  const out = await scan([finds('a', inTest(3)), fakeCheck('b', async () => ({ ...NOTHING, collapsed: [{ text: 'two\nlines', count: 2 }], offers: [{ ...offer, text: 'a deep\nscan', other: 'x' }, { ...offer, skill: 'a\nb', args: 'c\nd', command: "rm 'a\nb'" }], facts: { deepScan: 'never' } }))])
  assert.deepEqual(out.collapsed, [{ text: 'two lines', count: 2 }, { text: '2 keys in a file; the same in 2 more places', count: 6 }])
  assert.deepEqual([out.items, out.offers, out.deep_scan], [[], [offer, { skill: 'a b', args: 'c d', mode: 'ask', text: 'a deep scan' }], 'never'])
  assert.equal((await scan([finds('a', inTest(1))])).collapsed[0].text, '2 keys in a file')
})

test('a public repository learned from GitHub in the same scan raises a workflow finding, whichever check ends first', async t => {
  for (const [first, second] of [[0, 60], [60, 0]]) {
    const { scan, r } = setUp(t)
    pushed(r, 'https://github.com/Me/App')
    const workflow = fakeCheck('actions', async ctx => { await wait(first); return finds('actions', target => [plain('actions', target, { clsPublic: 'urgent', seen: { job: 'x' }, fix: 'workflow' })]).run(ctx) })
    const github = fakeCheck('github', async () => { await wait(second); return { ...NOTHING, facts: { visibility: { 'Me/App': 'public' } } } })
    assert.equal(one((await scan([workflow])).items).cls, 'important')
    assert.equal(one((await scan([workflow, github])).items).cls, 'urgent')
    assert.equal(one((await scan([workflow])).items).cls, 'urgent') // and it is remembered
  }
})

test('what is learned before a check runs out of time counts', async t => {
  const { scan, r } = setUp(t)
  pushed(r, 'https://github.com/me/app')
  const out = await scan([finds('actions', target => [plain('actions', target, { clsPublic: 'urgent', seen: { job: 'x' } })]), fakeCheck('github', ctx => { ctx.facts.visibility = { 'me/app': 'public', 'me/x': 'unknown' }; return new Promise(() => {}) }, { timeoutMs: 100 })])
  assert.equal(one(out.items).cls, 'urgent')
})

// ---------------------------------------------------------------- what is saved, and what stays open

test('a check that fails closes nothing: its items stay, named as not looked at again', async t => {
  const { scan } = setUp(t)
  const first = await scan([finds('a', target => [plain('a', target)])]), { id, rev } = one(first.items)
  assert.deepEqual(first.stale, [])
  for (const bad of [throws('a', new Error('x')), fakeCheck('a', () => new Promise(() => {}), { timeoutMs: 100 }), fakeCheck('a', async () => ({ done: [], targets: null }))]) {
    const out = await scan([bad])
    assert.deepEqual([out.items.map(f => f.id), out.stale], [[id], [{ id, rev }]])
  }
  const network = more => fakeCheck('a', async () => NOTHING, { needsNetwork: true, ...more })
  assert.deepEqual((await scan([network()], ['--offline'])).stale, [{ id, rev }])
  // What does not apply here needs no network either.
  assert.deepEqual((await scan([network({ applies: () => false })], ['--offline'])).needs_you, [])
  const clean = await scan([finds('a', () => [])])
  assert.deepEqual([clean.items, clean.stale], [[], []])
})

test('a check that could not look closes nothing: "log in" leaves the alert there, as stale', async t => {
  const { scan } = setUp(t), target = { wt: null, name: 'dependabot' }
  const github = result => [fakeCheck('github', async () => result)]
  const { id, rev } = one((await scan(github({ done: [{ target, findings: [plain('github', target)] }], targets: [target] }))).items)
  const out = await scan(github({ ...NOT_LOOKED, notChecked: [{ reason: 'login', kind: 'needs-you', text: 'log in' }] }))
  assert.deepEqual([one(out.items).id, out.stale, out.needs_you.map(x => x.reason)], [id, [{ id, rev }], ['login']])
})

test('an item that was not looked at now says when it was', async t => {
  const { scan } = setUp(t), later = { env: { TECH_LEAD_NOW: '2026-12-26T01:00:00.000Z' } }
  const quick = finds('quick', target => [plain('quick', target)]), full = finds('full', target => [plain('full', target)], { when: 'full' })
  const seen = out => [Object.fromEntries(out.items.map(f => [f.check, f.lastSeen])), out.stale.length]
  assert.deepEqual(seen(await scan([quick, full])), [{ quick: undefined, full: undefined }, 0])
  assert.deepEqual(seen(await scan([quick, full], ['--quick'], later)), [{ quick: undefined, full: '2026-12-24' }, 0])
  assert.deepEqual(seen(await scan([throws('quick', new Error('x')), full], [], later)), [{ quick: '2026-12-26', full: undefined }, 1])
  // Seen in part, but all of it.
  const some = fakeCheck('quick', async ctx => ({ ...NOT_LOOKED, partial: [{ target: here(ctx), findings: [plain('quick', here(ctx))] }] }))
  assert.deepEqual(seen(await scan([some, full], [], later)), [{ quick: undefined, full: undefined }, 0])
})

test('the target that is gone, and a check that no longer applies, close their items', async t => {
  const { scan } = setUp(t), check = finds('a', target => [plain('a', target)])
  await scan([check])
  assert.equal((await scan([fakeCheck('a', async () => NOTHING)])).items.length, 0)
  await scan([check])
  const out = await scan([fakeCheck('a', async () => NOTHING, { applies: () => false })])
  assert.deepEqual([out.items, out.checks_run], [[], 0])
})

test('scan work leaves open security items as they are: neither closed nor stale', async t => {
  const { scan } = setUp(t)
  const sec = finds('sec', target => [plain('sec', target)])
  const work = fakeCheck('job', async ctx => { const target = here(ctx); return { done: [{ target, findings: [plain('job', target, { group: 'work', fix: 'keep-work' })] }], targets: [target] } }, { group: 'work' })
  const { id } = (await scan([sec, work])).items.find(f => f.check === 'sec')
  const only = await scan([throws('sec', new Error('x')), work], ['work'])
  assert.deepEqual([only.items.map(f => f.check), only.stale, only.needs_you], [['job'], [], []])
  const quick = await scan([{ ...sec, when: 'full' }, work], ['--quick'])
  assert.deepEqual([quick.items.map(f => f.check).sort(), quick.stale], [['job', 'sec'], []])
  assert.ok(quick.items.some(f => f.id === id))
})

test('partial findings are in the report, marked, without a rev, and not in the state', async t => {
  const { scan, state } = setUp(t)
  const some = make => [fakeCheck('a', async ctx => ({ done: [], targets: null, partial: [{ target: here(ctx), findings: make(here(ctx)) }] }))]
  const f = one((await scan(some(target => [secret('a', target, [value(1)])]))).items)
  assert.deepEqual([f.partial, 'rev' in f, f.status, f.cls], [true, false, 'open', 'convenient'])
  assert.ok(!stateText(state).includes(h(1)))

  const both = await scan([finds('a', target => [secret('a', target, [value(1), value(2)])])]), { rev } = one(both.items)
  // The same, or less of it: the saved one, with its rev.
  const same = await scan(some(target => [secret('a', target, [value(1), value(2)])]))
  assert.deepEqual([one(same.items).rev, one(same.items).partial, same.stale], [rev, undefined, []])
  const less = await scan(some(target => [secret('a', target, [value(1)])]))
  assert.deepEqual([one(less.items).rev, less.stale], [rev, [{ id: f.id, rev }]])
  // Another value is an item of its own; the same in a worse place makes the saved one louder.
  const other = await scan(some(target => [secret('a', target, [value(3)])]))
  assert.deepEqual(other.items.map(x => Boolean(x.partial)).sort(), [false, true])
  const worse = one((await scan(some(target => [secret('a', target, [value(1, { shipped: true })])]))).items)
  assert.deepEqual([worse.rev, worse.partial, worse.cls, worse.count], [rev, undefined, 'urgent', 2])
})

test('seen again in part: the saved item is only seen now when its step is still the one of now', async t => {
  const { scan } = setUp(t), more = { fix: 'prune-worktrees', cls: 'convenient', path: '', text: '1 worktree is left over', fixFacts: { steps: 'after your yes, remove it', command: "git worktree remove '/w'" } }
  const withoutCommand = ({ command, ...rest }) => rest
  const rule = rules => ({ fix: 'drop-rule', text: 'A rule holds a key', path: '.claude/settings.json', line: 3, fixFacts: { rules } })
  for (const [what, was, now, isSeen] of [
    ['the same', more, more, true], ['the same rule', rule('1'), rule('1'), true],
    ['a worktree that has got an ignored .env', more, { ...more, fixFacts: { steps: 'look at .env in it, which goes with the folder' } }, false],
    ['a rule that moved', rule('1'), rule('2'), false], ['another sentence', more, { ...more, text: 'x' }, false], ['another line', rule('1'), { ...rule('1'), line: 4 }, false],
  ]) {
    const saved = one((await scan([finds('a', target => [plain('a', target, was)])])).items)
    const out = await scan([fakeCheck('a', async ctx => ({ done: [], targets: null, partial: [{ target: here(ctx), findings: [plain('a', here(ctx), now)] }] }))], [], { env: { TECH_LEAD_NOW: LATER } }), item = one(out.items)
    assert.deepEqual([item.rev, item.next, item.lastSeen, out.stale.length], [saved.rev, isSeen ? saved.next : withoutCommand(saved.next), isSeen ? undefined : NOW.slice(0, 10), isSeen ? 0 : 1], what)
  }
})

test('an item that was not looked at now has no command, whatever the reason', async t => {
  const { scan } = setUp(t), found = finds('a', target => [plain('a', target, { path: '', fix: 'keep-work', fixFacts: { steps: 'fetch', command: "git fetch 'origin'" } })])
  const broken = fakeCheck('a', async () => { throw new Error('x') }), other = finds('b', () => [])
  assert.equal(one((await scan([found])).items).next.command, "git fetch 'origin'")
  for (const [what, checks] of Object.entries({ 'its check stopped': [broken], 'its check did not run': [other] })) {
    const item = one((await scan(checks)).items)
    assert.deepEqual([item.next.command, item.next.text, Boolean(item.lastSeen)], [undefined, 'fetch', true], what)
  }
  assert.equal(one((await scan([found])).items).next.command, "git fetch 'origin'", 'and has it again')
})

test('a dismissed finding stays quiet when it is seen again in part', async t => {
  const { scan, env, r } = setUp(t)
  const { id, rev } = one((await scan([finds('a', target => [secret('a', target, [value(1), value(2)])])])).items)
  const { code } = await cli(['judge', '--dir', r.dir, '--json', JSON.stringify([{ id, rev, as: 'dismissed', reason: 'test-data' }])], env)
  assert.equal(code, 0)
  const seen = seed => scan([fakeCheck('a', async ctx => ({ done: [], targets: null, partial: [{ target: here(ctx), findings: [secret('a', here(ctx), [value(seed)])] }] }))])
  assert.equal((await seen(1)).items.length, 0)
  assert.equal((await seen(3)).items.length, 1)
})

test('of two items with one id, the current file and its old version, only the one that was not looked at is stale', async t => {
  const { scan } = setUp(t)
  const both = (files, history) => fakeCheck('leaks', async ctx => ({
    done: [...(files ? [{ target: here(ctx), findings: [secret('leaks', here(ctx), [value(1)])] }] : []), ...(history ? [{ target: HISTORY, findings: [secret('leaks', HISTORY, [value(2)])] }] : [])],
    partial: files ? [] : [{ target: here(ctx), findings: [secret('leaks', here(ctx), [value(1)])] }], targets: null,
  }))
  const { items } = await scan([both(true, true)]), [a, b] = items
  assert.deepEqual([items.length, a.id === b.id, a.rev === b.rev], [2, true, false])
  assert.equal((await scan([both(true, false)])).stale.length, 1)
  // Found in part, but all of it: looked at again.
  assert.equal((await scan([both(false, true)])).stale.length, 0)
  // The key of the file, seen in the old version only: nobody has looked at the file.
  const old = fakeCheck('leaks', async () => ({ done: [], targets: null, partial: [{ target: HISTORY, findings: [secret('leaks', HISTORY, [value(1)])] }] }))
  assert.equal((await scan([old])).stale.length, 2)
})

test('when a scan that started later has saved its result, what this one found is shown and not saved', async t => {
  const { scan, state } = setUp(t)
  const save = make => scan([finds('a', make)], [], { env: { TECH_LEAD_NOW: LATER } })
  await save(target => [plain('a', target, { rule: 'newer' }), plain('a', target, { rule: 'both' })])
  const out = await scan([finds('a', target => [plain('a', target, { rule: 'older' }), plain('a', target, { rule: 'both' })])])
  const byRule = Object.fromEntries(out.items.map(f => [f.rule, f]))
  assert.deepEqual(Object.keys(byRule).sort(), ['both', 'newer', 'older'])
  assert.deepEqual([byRule.older.partial, 'rev' in byRule.older, byRule.both.partial, byRule.newer.partial], [true, false, undefined, undefined])
  assert.deepEqual(out.stale, [{ id: byRule.newer.id, rev: byRule.newer.rev }])
  assert.ok(!stateText(state).includes('"older"'))
})

// ---------------------------------------------------------------- repeats, over the whole way

test('joinRepeats: a key in an ignored settings file and in an old public commit is urgent in both orders of the checks', async t => {
  for (const isTurned of [false, true]) for (const [a, b] of [[0, 50], [50, 0]]) {
    const { scan, r } = setUp(t)
    pushed(r, 'https://github.com/me/app')
    const settings = fakeCheck('permission-rules', async ctx => { await wait(a); const target = here(ctx); return { done: [{ target, findings: [secret('permission-rules', target, [value(1)], { path: '.claude/settings.local.json', saved: true, fix: 'drop-rule' })] }], targets: [target] } })
    const leaks = fakeCheck('leaks', async () => { await wait(b); return { done: [{ target: HISTORY, findings: [secret('leaks', HISTORY, [value(1, { on: ['me/app'] })], { path: 'old.js' })] }], targets: [HISTORY], facts: { visibility: { 'me/app': 'public' } } } })
    const { items } = await scan(isTurned ? [leaks, settings] : [settings, leaks])
    assert.deepEqual([one(items).check, items[0].cls], ['permission-rules', 'urgent'])
  }
})

test('joinRepeats: of two checks that find the same in one file the one named first is kept', async t => {
  const { scan } = setUp(t), a = finds('a', target => [secret('a', target, [value(1)])]), b = finds('b', target => [secret('b', target, [value(1)])])
  assert.equal(one((await scan([a, b])).items).check, 'a')
  assert.equal(one((await scan([b, a])).items).check, 'b')
})

test('joinRepeats: one advisory in two lockfiles stays two items; the same one from a lockfile and from GitHub is one', async t => {
  const { scan } = setUp(t)
  const locks = files => fakeCheck('packages', async ctx => {
    const done = files.map(file => { const target = { wt: here(ctx).wt, name: h(file) }; return { target, findings: [plain('packages', target, { rule: 'web kit', path: file, family: 'package', evidence: [h('GHSA kit')], fix: 'package' })] } })
    return { done, targets: done.map(x => x.target) }
  })
  const target = { wt: null, name: 'dependabot' }
  const github = parts => fakeCheck('github', async () => ({ done: [{ target, findings: [finding({ check: 'github', group: 'security', rule: 'package.json', path: 'package.json', target, count: 1, text: 'GitHub reports {count} more, worst: {worst}', fix: 'package', cls: 'important', family: 'package', parts })] }], targets: [target] }))
  assert.equal((await scan([locks(['package-lock.json', 'web/package-lock.json'])])).items.length, 2)
  const same = { hash: h('GHSA kit'), severity: 'high' }, other = { hash: h('GHSA other'), severity: 'low' }
  assert.equal(one((await scan([locks(['package-lock.json']), github([same])])).items).check, 'packages')
  const both = await scan([locks(['package-lock.json']), github([same, other])])
  assert.deepEqual(both.items.map(f => f.text).sort(), ['A thing in a.txt', 'GitHub reports 1 more, worst: low'])
})

// ---------------------------------------------------------------- judge

test('judge: known id, unknown id, wrong rev, broken JSON', async t => {
  const { env, r } = setUp(t)
  await plant(r.dir, env, target => [plain('planted', target, { cls: 'urgent', seen: { n: 1 } })])
  const scan = () => doctor(env, ['scan', 'security', '--dir', r.dir]).json.items
  const { id, rev } = one(scan())
  const judge = json => { const x = doctor(env, ['judge', '--dir', r.dir, '--json', typeof json === 'string' ? json : JSON.stringify(json)]); assert.equal(x.stderr, ''); assert.doesNotMatch(x.stdout, /hunter2/); return [x.status, x.json] }
  const verdict = { id, rev, as: 'important', reason: 'verified' }
  const told = (json, code, state, what) => { const [status, out] = judge(json); assert.deepEqual([status, out.state, out.reason ?? out.error], [code, state, what], JSON.stringify(out)); assert.ok(out.detail) }
  told([{ ...verdict, id: 'sec-00000000' }], 3, 'refused', 'unknown-id')
  told([{ ...verdict, rev: '00000000' }], 3, 'refused', 'changed')
  told([{ ...verdict, reason: 'hunter2hunter2' }], 3, 'refused', 'bad-reason')
  told([{ ...verdict, as: 'hunter2hunter2' }], 2, 'error', 'bad-judgement')
  for (const json of ['{hunter2', '', '{}', 'null', '[]', '[null]']) told(json, 2, 'error', 'bad-judgement')
  assert.equal(scan()[0].cls, 'urgent')
  assert.deepEqual(judge([verdict]), [0, { state: 'ok', changed: [{ id, status: 'important', cls: 'important' }] }])
  const after = scan()[0]
  assert.deepEqual([after.cls, after.status, after.rev], ['important', 'important', rev])
  assert.deepEqual(judge([{ ...verdict, as: 'dismissed', reason: 'accepted-risk' }])[0], 0)
  assert.deepEqual(scan(), [])
})

test('judge sees the class that scan showed, also behind an ssh alias and with two checks of one file', async t => {
  const { env, r, scan } = setUp(t), dir = tempDir(t)
  // An ssh that knows the alias, as `ssh -G` would print it.
  script(path.join(dir, 'ssh'), 'echo "hostname github.com"; echo "user git"; echo "port 22"')
  env.PATH = `${dir}:${env.PATH}`
  pushed(r, 'git@work:me/app.git')
  const checks = [finds('z', target => [secret('z', target, [value(1)]), plain('z', target, { rule: 'w', clsPublic: 'urgent', seen: { n: 1 } })]), finds('b', target => [secret('b', target, [value(1)])]), fakeCheck('g', async () => ({ ...NOTHING, facts: { visibility: { 'me/app': 'public' } } }))]
  const { items } = await scan(checks)
  assert.deepEqual(items.map(f => [f.check, f.cls]), [['z', 'urgent'], ['z', 'convenient']])
  const entries = items.map(({ id, rev }) => ({ id, rev, as: 'confirmed', reason: 'verified' }))
  const { code, out } = await cli(['judge', '--dir', r.dir, '--json', JSON.stringify(entries)], env, { checks })
  assert.deepEqual([code, out.changed?.map(x => x.cls)], [0, ['urgent', 'convenient']], JSON.stringify(out))
  // The double that this scan did not show is not there for judge either.
  const [double] = (await scan([checks[1]])).items.filter(f => f.check === 'b')
  const { out: refused } = await cli(['judge', '--dir', r.dir, '--json', JSON.stringify([{ id: double.id, rev: double.rev, as: 'confirmed', reason: 'verified' }])], env, { checks })
  assert.equal(refused.reason, 'unknown-id', JSON.stringify(refused))
})

test('a key that a force-push took away again is urgent in a public repository, and never "no copy found"', async t => {
  const { scan, r } = setUp(t, { files: { 'a.txt': 'clean' } })
  pushed(r, 'https://github.com/me/app')
  const first = r.git('rev-parse', 'HEAD')
  r.write('a.txt', 'a key'); r.commit('key')
  const oid = r.git('rev-parse', 'HEAD:a.txt')
  const leaks = fakeCheck('leaks', async ctx => ({ done: [{ target: HISTORY, findings: [secret('leaks', HISTORY, [value(1, await ctx.onRemotes(oid))])] }], targets: [HISTORY], facts: { visibility: { 'me/app': 'public' } } }))
  const before = one((await scan([leaks])).items)
  assert.deepEqual([before.cls, /no copy found/.test(before.text)], ['convenient', true])
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  r.git('update-ref', 'refs/remotes/origin/main', first)
  const after = one((await scan([leaks])).items)
  assert.deepEqual([after.cls, after.text], ['urgent', '1 keys in a file'])
})

test('a key on a branch that was merged and deleted is never "no copy found"', async t => {
  const { scan, r } = setUp(t), oid = deletedBranch(r, 'https://github.com/me/app')
  const f = one((await scan([fakeCheck('leaks', async ctx => ({ done: [{ target: HISTORY, findings: [secret('leaks', HISTORY, [value(1, await ctx.onRemotes(oid))])] }], targets: [HISTORY] }))])).items)
  assert.deepEqual([f.cls, f.text], ['important', '1 keys in a file'])
})

// ---------------------------------------------------------------- the process

test('fake-fetch: recorded answers, every other address fails, requests are written down', async t => {
  const { env } = fakeHome(t), file = path.join(tempDir(t), 'answers.json')
  fs.writeFileSync(file, JSON.stringify({ 'POST https://a.example/x': [{ body: { a: 1 } }, { status: 500 }], 'GET https://b.example/': 'fails' }))
  const code = `
    const post = () => fetch('https://a.example/x', { method: 'POST', body: '{"q":1}', headers: { 'content-type': 'application/json' } })
    const out = [await (await post()).json(), (await post()).status]
    for (const url of ['https://b.example/', 'https://c.example/']) out.push(await fetch(url).then(() => 'answered', e => e.message))
    console.log(JSON.stringify(out))`
  const r = spawnSync(process.execPath, [...FAKE_FETCH, '--input-type=module', '-e', code], { encoding: 'utf8', env: { ...env, DOCTOR_FAKE_FETCH: file }, timeout: 20000, killSignal: 'SIGKILL' })
  assert.deepEqual(JSON.parse(r.stdout || 'null'), [{ a: 1 }, 500, 'fetch failed', 'fake-fetch: no answer is recorded for GET https://c.example/'], r.stderr)
  const sent = fs.readFileSync(`${file}.sent`, 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual([sent.length, sent[0].body, sent[0].headers['content-type']], [4, '{"q":1}', 'application/json'])
  const fake = fakeFetch({ 'GET https://d.example/': 'never' })
  await assert.rejects(fake('https://d.example/', { signal: AbortSignal.timeout(20) }), { name: 'TimeoutError' })
  assert.equal(fake.sent.length, 1)
  // The command line runs with it.
  assert.equal(doctor({ ...env, DOCTOR_FAKE_FETCH: file }, ['scan', '--dir', makeRepo(t).dir], { node: FAKE_FETCH }).status, 0)
})

test('an error that nobody waits for is told, without its text, and costs neither the answer nor the exit code', t => {
  const { env, r } = setUp(t), dir = tempDir(t)
  const slow = gitInFront(t, `case "$*" in *ls-files*) sleep 0.3;; esac`)
  const preload = (name, code) => { const file = path.join(dir, `${name}.mjs`); fs.writeFileSync(file, code); return ['--import', pathToFileURL(file).href] }
  for (const [name, code] of [['rejects', "setTimeout(() => { Promise.reject(new TypeError('hunter2')) }, 60).unref()"], ['throws', "setTimeout(() => { throw new TypeError('hunter2') }, 60).unref()"]]) {
    const x = doctor({ ...env, ...slow, TECH_LEAD_STATE: env.TECH_LEAD_STATE }, ['scan', '--dir', r.dir], { node: preload(name, code) })
    assert.deepEqual([x.status, x.stderr, x.json?.state], [0, '', 'ok'], x.stdout)
    assert.deepEqual(x.json.needs_you.map(e => [e.check, e.reason]), [['doctor', 'error']])
    assert.match(x.json.needs_you[0].text, /TypeError/)
    assert.doesNotMatch(x.stdout, /hunter2/)
  }
})

test('a scan that is stopped from outside leaves no program behind', async t => {
  const { env, r } = setUp(t), dir = tempDir(t)
  const slow = gitInFront(t, `case "$*" in *'worktree list'*) echo $$ >> '${dir}/pids'; exec sleep 60;; esac`)
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    fs.rmSync(path.join(dir, 'pids'), { force: true })
    const child = spawn(process.execPath, [DOCTOR, 'scan', '--dir', r.dir], { env: { ...env, ...slow }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, killSignal: 'SIGKILL' })
    let printed = ''
    child.stdout.on('data', piece => { printed += piece })
    const ended = new Promise(resolve => { child.on('close', (code, sig) => resolve([code, sig])) })
    while (!pidsIn(path.join(dir, 'pids')).length && child.exitCode === null) await wait(10)
    child.kill(signal)
    assert.deepEqual([await ended, printed], [[null, signal], ''])
    await gone(pidsIn(path.join(dir, 'pids')), signal)
  }
})

// ---------------------------------------------------------------- the stack

test('stack: names of our own list with their major versions, and nothing else of the files', async t => {
  const json = (dependencies, devDependencies) => JSON.stringify({ name: 'hunter2', dependencies, devDependencies })
  assert.deepEqual(stackFrom([
    ['package.json', json({ expo: '~58.0.1', react: '19.1.0', 'react-native': '0.84.0', hunter2: '1.0.0' }, { prisma: '^7.2.0', typescript: '~6.1' })],
    ['server/pyproject.toml', '[project]\nrequires-python = ">=3.12"\ndependencies = [\n  "fastapi[standard]>=0.120",\n  "SQLAlchemy ~= 2.0", "hunter2==1"\n]\n'],
    ['api/go.mod', 'module hunter2\n\ngo 1.26\n'],
  ]), ['Expo 58', 'React Native 0.84', 'Prisma 7', 'TypeScript 6', 'FastAPI 0.120', 'SQLAlchemy 2', 'Python 3.12', 'Go 1.26'])
  for (const [spec, want] of [['workspace:*', 'Next.js'], ['latest', 'Next.js'], ['npm:other@3.1.0', 'Next.js'], ['>=15 <17', 'Next.js 15'], ['16', 'Next.js 16'], [{ a: 1 }, 'Next.js']]) assert.deepEqual(stackFrom([['package.json', json({ next: spec })]]), [want], String(spec))
  for (const text of ['', '{', '[]', 'null', '{"dependencies":[1]}', '{"dependencies":"x"}']) assert.deepEqual(stackFrom([['package.json', text]]), [], text)
  assert.deepEqual(stackFrom([['Cargo.toml', '[package]\nedition = "2024"'], ['pubspec.yaml', 'dependencies:\n  flutter:\n    sdk: flutter\n'], ['Gemfile', "gem 'rails', '~> 8.1'"], ['composer.json', '{"require":{"laravel/framework":"^13.0"}}'], ['requirements.txt', 'Django==6.0.1\n'], ['supabase/config.toml', 'x']]),
    ['Django 6', 'Rails 8', 'Laravel 13', 'Rust', 'Flutter', 'Supabase'])

  const { env, r } = setUp(t, { files: { 'package.json': json({ next: '16.0.0' }), 'apps/web/package.json': json({ astro: '^6.0.0' }), 'node_modules/x/package.json': json({ vue: '3.0.0' }), 'tests/fixtures/x/package.json': json({ vue: '3.0.0' }) } })
  fs.symlinkSync('/etc/hosts', path.join(r.dir, 'go.mod'))
  assert.deepEqual(doctor(env, ['scan', '--dir', r.dir]).json.repo.stack, ['Next.js 16', 'Astro 6'])
})

test('the title takes no time from the checks, and is there when they end first', async t => {
  const { scan } = setUp(t, { files: { 'package.json': '{"dependencies":{"next":"16.0.0"}}' } }), dir = tempDir(t)
  // git is asked for the files first, and answers only after the check has run.
  const slow = gitInFront(t, `case "$*" in *ls-files*) touch '${dir}/asked'; until [ -e '${dir}/ran' ]; do sleep 0.02; done; sleep 0.2;; esac`)
  const check = fakeCheck('a', async () => {
    while (!fs.existsSync(path.join(dir, 'asked'))) await wait(10)
    fs.writeFileSync(path.join(dir, 'ran'), '')
    return NOTHING
  })
  const out = await scan([check], [], { env: { PATH: slow.PATH }, limitMs: 8000 })
  assert.deepEqual([out.repo.stack, out.checks_run, out.needs_you], [['Next.js 16'], 1, []])
})

test('a title that takes too long is left out, and nothing of it runs on', async t => {
  const { scan } = setUp(t, { files: { 'package.json': '{"dependencies":{"next":"16.0.0"}}' } }), dir = tempDir(t)
  const slow = gitInFront(t, `case "$*" in *ls-files*) echo $$ >> '${dir}/pids'; exec sleep 60;; esac`)
  const pids = () => pidsIn(path.join(dir, 'pids'))
  const target = { wt: null, name: 'x' }, begun = Date.now()
  const check = fakeCheck('a', async () => { while (pids().length < 2) await wait(10); return { done: [{ target, findings: [plain('a', target)] }], targets: [target] } })
  const out = await scan([check], [], { env: { PATH: slow.PATH }, limitMs: 8000 })
  assert.ok(Date.now() - begun < 4000, `${Date.now() - begun} ms`)
  assert.deepEqual([out.repo.stack, out.items.length, out.checks_run, out.needs_you], [[], 1, 1, []])
  await gone(pids())
})

test('a title that cannot be read is no title; a mistake in making it is told', async t => {
  const files = error => ({ files: async () => { throw error } }), coded = code => Object.assign(new Error('x'), { code })
  for (const code of ['TIMEOUT', 'SIGNAL', 'TOO_MUCH_OUTPUT', 'EACCES', 128]) assert.deepEqual(await stackOf(files(coded(code))), [], code)
  for (const error of [new TypeError('hunter2'), new Error('hunter2'), Object.assign(new TypeError('hunter2'), { code: 'ERR_INVALID_ARG_TYPE' })]) await assert.rejects(stackOf(files(error)), error)
  const { scan } = setUp(t)
  const out = await scan([finds('a', target => [plain('a', target)])], [], { titleOf: async () => { throw new TypeError('hunter2') } })
  assert.deepEqual([out.repo.stack, out.items.length, out.needs_you.map(x => [x.check, x.reason])], [[], 1, [['doctor', 'error']]])
  assert.match(out.needs_you[0].text, /\(TypeError\)/)
  assert.doesNotMatch(JSON.stringify(out), /hunter2/)
})
