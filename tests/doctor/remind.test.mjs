// tests/doctor/remind.test.mjs
// The reminder at the start of a session, snooze and accept, the switch, and the look at all projects.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT } from '../helpers.mjs'
import { beside, fakeHome, makeRepo, tempDir, treeHash } from './fixture.mjs'
import { doctor, fakeCheck } from './scan-fixture.mjs'
import { cli } from '../../scripts/doctor.mjs'
import { finding } from '../../scripts/lib/doctor/finding.mjs'
import { knownProjects } from '../../scripts/lib/doctor/projects.mjs'
import { reminder, summariesOf } from '../../scripts/lib/doctor/remind.mjs'
import { nearby, openRepo } from '../../scripts/lib/doctor/git-read.mjs'
import { openMachine } from '../../scripts/lib/doctor/state.mjs'
import { sha256Hex } from '../../scripts/lib/canonical.mjs'

const LINE = path.join(ROOT, 'scripts/hooks/doctor-line.mjs')
const START = Date.parse('2026-12-24T10:00:00.000Z'), HOUR = 3600000, DAY = 24 * HOUR
// The usual temporary folder of a Mac has a name that looks like a secret, and the state does not keep such a path: these
// tests see it on a Mac, and on Linux those with a path.
const h = seed => sha256Hex(`h${seed}`).slice(0, 16)

// A project where a check finds what `found` holds: [{path, cls, evidence?}].
function setUp(t, { date = '2026-12-23T10:00:00Z' } = {}) {
  const { env, home, state } = fakeHome(t), r = makeRepo(t, { files: { 'a.txt': 'a' }, commit: false })
  r.commit('first', { date })
  const it = { env, home, state, r, now: START, found: [], cwd: r.dir }
  const check = fakeCheck('planted', async ctx => {
    if (it.isBroken) throw new Error('broken')
    const target = it.isMachine ? { wt: null, name: 'user', scope: 'machine' } : it.isRepoWide ? { wt: null, name: 'all' } : { wt: ctx.repo.worktrees.find(w => w.path === ctx.repo.top).id, name: 'files' }
    const findings = it.found.map(({ path: file, cls, evidence = [h(file)] }) => finding({ check: 'planted', group: 'security', rule: 'r', path: file, target, evidence, count: 1, text: `A thing in ${file}`, fix: 'review', seen: {}, cls }))
    return { done: [{ target, findings }], targets: [target] }
  })
  it.run = async (...args) => (await cli(args, { ...it.env, TECH_LEAD_NOW: new Date(it.now).toISOString() }, { checks: [check], look: it.look })).out
  it.scan = (...args) => it.run('scan', '--dir', it.cwd, ...args)
  it.line = (dir = it.cwd) => reminder(dir, { env, now: it.now }).line
  it.pass = ms => { it.now += ms }
  return it
}
const rowOf = async it => { const { items } = await it.scan('--all'); return items[0] }

test('the place of a folder is the one that openRepo finds: main folder, below it, linked worktree', async t => {
  const { r, env } = setUp(t), linked = beside(r, 'linked')
  r.git('worktree', 'add', '-q', '-b', 'side', linked)
  fs.mkdirSync(path.join(r.dir, 'x/y'), { recursive: true })
  for (const dir of [r.dir, path.join(r.dir, 'x/y'), linked]) {
    const repo = await openRepo(dir, { env, deadline: Date.now() + 20000 }), place = nearby(dir)
    assert.deepEqual([place.top, place.common, place.wt], [repo.top, repo.common, repo.worktrees.find(w => w.path === repo.top).id])
  }
  assert.equal(nearby(tempDir(t)), null)
  assert.equal(nearby('/nowhere/at/all'), null)
})

test('a project without a full check is named once a week, and only while somebody works in it', async t => {
  const it = setUp(t)
  assert.equal(it.line(), 'No full health check of this project is on record: /tech-lead:doctor')
  it.pass(6 * DAY)
  assert.equal(it.line(), null)
  it.pass(DAY)
  assert.match(it.line(), /on record/)
  await it.scan('--quick') // not a full one
  it.pass(8 * DAY)
  assert.match(it.line(), /on record/)
  await it.scan()
  it.pass(8 * DAY)
  assert.equal(it.line(), null)
  it.pass(23 * DAY)
  assert.equal(it.line(), null, 'nobody worked here for a month')
  // git writes the time of the commit into its log, which is what tells the work.
  it.r.write('a.txt', 'b')
  it.r.commit('second', { date: new Date(it.now - DAY).toISOString() })
  assert.equal(it.line(), 'The last full health check of this project was 31 days ago: /tech-lead:doctor')
})

test('an urgent item is named every eight hours, as something to look at until it is confirmed', async t => {
  const it = setUp(t)
  it.found = [{ path: 'a.txt', cls: 'urgent' }, { path: 'b.txt', cls: 'important' }]
  await it.scan('--quick')
  assert.equal(it.line(), '1 possibly urgent item to look at: /tech-lead:doctor')
  it.pass(7 * HOUR)
  assert.equal(it.line(), null)
  it.pass(HOUR)
  const { id, rev } = await rowOf(it)
  await it.run('judge', '--dir', it.cwd, '--json', JSON.stringify([{ id, rev, as: 'confirmed', reason: 'verified' }]))
  assert.equal(it.line(), '1 urgent item open: /tech-lead:doctor')
  it.pass(8 * HOUR)
  it.found.push({ path: 'c.txt', cls: 'urgent' })
  await it.scan('--quick')
  assert.equal(it.line(), '1 urgent item open, 1 more to look at: /tech-lead:doctor')
  it.pass(8 * HOUR)
  it.found = []
  await it.scan('--quick')
  assert.equal(it.line(), null)
})

test('snooze: hidden until its day, counted in the report, back afterwards with the verdict from before', async t => {
  const it = setUp(t)
  it.found = [{ path: 'a.txt', cls: 'urgent' }]
  const { id, rev } = await rowOf(it)
  await it.run('judge', '--dir', it.cwd, '--json', JSON.stringify([{ id, rev, as: 'confirmed', reason: 'verified' }]))
  const { changed: [done] } = await it.run('snooze', id, '3', '--dir', it.cwd)
  assert.deepEqual(done, { id, status: 'snoozed', cls: 'urgent', until: new Date(START + 3 * DAY).toISOString(), text: 'A thing in a.txt' })
  assert.equal(it.line(), null)
  const hidden = await it.scan('--all')
  assert.deepEqual([hidden.items, hidden.more.urgent, hidden.snoozed], [[], 0, 1])
  it.pass(3 * DAY)
  assert.equal(it.line(), '1 urgent item open: /tech-lead:doctor', 'also without a new scan')
  const back = await it.scan('--all')
  assert.deepEqual([back.items[0].status, back.snoozed], ['confirmed', 0])
})

test('snooze: a new value brings the item back at once; a verdict after the snooze counts', async t => {
  const it = setUp(t)
  it.found = [{ path: 'a.txt', cls: 'important' }]
  const { id } = await rowOf(it)
  await it.run('snooze', id, '300', '--dir', it.cwd)
  it.found[0].evidence = [h('a.txt'), h('new')]
  assert.equal((await rowOf(it)).status, 'open')
  // The owner has seen it in the report above.
  await it.run('snooze', id, '300', '--dir', it.cwd)
  assert.equal(await rowOf(it), undefined)
  assert.equal((await it.run('accept', id, 'not-used', '--dir', it.cwd)).changed[0].status, 'dismissed')
  assert.equal((await it.scan()).snoozed, 0)
})

test('snooze and accept refuse what does not fit, and then save nothing', async t => {
  const it = setUp(t)
  it.found = [{ path: 'a.txt', cls: 'urgent' }]
  const { id } = await rowOf(it), at = ['--dir', it.cwd]
  for (const days of ['15', '0', '-1', '1.5', 'x', '366']) assert.equal((await it.run('snooze', id, days, ...at)).reason, 'bad-days', days)
  assert.equal((await it.run('snooze', 'sec-00000000', '2', ...at)).reason, 'unknown-id')
  assert.equal((await it.run('accept', id, 'verified', ...at)).reason, 'bad-reason')
  assert.equal((await it.run('accept', id, 'because', ...at)).reason, 'bad-reason')
  for (const args of [['snooze', id], ['accept'], ['off', 'here'], ['all', 'x'], ['refresh', 'x']]) assert.equal((await it.run(...args)).error, 'usage', args.join(' '))
  assert.equal((await rowOf(it)).status, 'open')
  assert.deepEqual((await it.run('accept', id, ...at)).changed, [{ id, status: 'dismissed', cls: 'urgent', text: 'A thing in a.txt' }])
  assert.equal(it.line(), null)
})

test('off and on: this project, or all; from a folder below it too', async t => {
  const it = setUp(t), below = path.join(it.cwd, 'x')
  fs.mkdirSync(below)
  assert.deepEqual(await it.run('off', '--dir', below), { state: 'ok', reminder: 'off', where: 'project' })
  assert.equal(it.line(), null)
  assert.equal(reminder(it.cwd, { env: it.env, now: it.now }).isStale, true, 'the look at the others goes on')
  await it.run('on', '--dir', it.cwd)
  await it.run('off', 'all')
  assert.deepEqual(reminder(it.cwd, { env: it.env, now: it.now }), { line: null, isStale: false })
  await it.run('on', 'all')
  assert.match(it.line(), /on record/)
  assert.equal((await it.run('off', '--dir', tempDir(t))).reason, 'not-a-repo')
})

test('a worktree of its own: the look of the main folder counts there, and a removed one is forgotten', async t => {
  const it = setUp(t), linked = beside(it.r, 'linked')
  it.r.git('worktree', 'add', '-q', '-b', 'side', linked)
  it.found = [{ path: 'a.txt', cls: 'urgent' }]
  await it.scan()
  assert.match(it.line(linked), /1 possibly urgent/)
  await it.run('scan', '--dir', linked, '--quick')
  it.r.git('worktree', 'remove', '--force', linked)
  it.found = []
  await it.scan()
  it.pass(DAY)
  assert.equal(it.line(), null)
})

test('another project with something urgent: named once a day, by name only', async t => {
  const it = setUp(t), other = makeRepo(t, { files: { 'b.txt': 'b' } })
  it.found = [{ path: 'b.txt', cls: 'urgent' }]
  await it.run('scan', '--dir', other.dir, '--quick')
  it.line() // says that this one never had a check, and the other one
  it.pass(DAY - 1)
  assert.equal(it.line(), null)
  it.pass(1)
  assert.equal(it.line(), 'Something urgent to look at in repo: /tech-lead:doctor all')
  it.pass(DAY)
  await it.run('off', '--dir', other.dir)
  assert.equal(it.line(), null)
  await it.run('on', '--dir', other.dir)
  await it.run('off', '--dir', it.cwd)
  assert.equal(it.line(), null, 'off here means no line here')
  await it.run('on', '--dir', it.cwd)
  await it.run('on', '--dir', other.dir)
  fs.rmSync(other.dir, { recursive: true })
  it.pass(3 * DAY)
  assert.equal(it.line(), null, 'it is gone')
})

test('known projects: the lists of every profile and what was scanned, one for each repository', async t => {
  const it = setUp(t), seen = makeRepo(t), listed = makeRepo(t), linked = beside(listed, 'linked')
  listed.git('worktree', 'add', '-q', '-b', 'side', linked)
  await it.run('scan', '--dir', seen.dir, '--quick')
  const list = (dir, paths) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(paths.map(p => [p, {}])) })) }
  list(it.home, [linked, '/nowhere/x', tempDir(t), 'relative'])
  list(path.join(it.home, 'Library/Application Support/orca/claude-profiles/p1/home'), [it.cwd, seen.dir])
  fs.mkdirSync(path.join(it.home, 'Library/Application Support/orca/claude-profiles/p2/home'), { recursive: true })
  fs.writeFileSync(path.join(it.home, 'Library/Application Support/orca/claude-profiles/p2/home/.claude.json'), 'not json')
  assert.deepEqual(knownProjects({ env: it.env, now: it.now }).map(p => p.dir).sort(), [it.cwd, seen.dir, listed.dir].sort())
})

test('refresh: one process at a time, the oldest first, one that fails stops no other', async t => {
  const it = setUp(t), old = makeRepo(t), bad = makeRepo(t), seen = []
  fs.writeFileSync(path.join(it.home, '.claude.json'), JSON.stringify({ projects: { [it.cwd]: {}, [old.dir]: {}, [bad.dir]: {} } }))
  await it.run('scan', '--dir', old.dir, '--quick')
  it.pass(HOUR)
  await it.scan('--quick')
  it.look = async dir => {
    seen.push(dir)
    if (seen.length === 1) assert.deepEqual(await it.run('refresh'), { state: 'ok', busy: true })
    return dir !== bad.dir
  }
  assert.deepEqual(await it.run('refresh'), { state: 'ok', looked: 2, failed: 1, left: 0 })
  assert.deepEqual(seen, [bad.dir, old.dir, it.cwd])
  assert.equal(reminder(it.cwd, { env: it.env, now: it.now }).isStale, false)
  assert.equal((await it.run('refresh')).busy, undefined, 'the claim is given back')
  // One that was killed holds it for a while only.
  const machine = openMachine({ env: it.env, now: it.now })
  assert.ok(machine.claim(60000))
  assert.equal(machine.claim(60000), null)
  fs.utimesSync(path.join(it.state, 'tech-lead/doctor/machine/refreshing'), new Date(Date.now() - 120000), new Date(Date.now() - 120000))
  assert.ok(machine.claim(60000))
})

test('all: every project, worst first; a look at each through the real command line', async t => {
  const { env, home } = fakeHome(t), fine = makeRepo(t), bad = makeRepo(t, { files: { '.claude/settings.json': JSON.stringify({ permissions: { allow: [`Bash(curl -H "Authorization: Bearer ghp_${'aB3dE5fG7h'.repeat(4).slice(0, 36)}")`] } }) } }), none = tempDir(t)
  fs.mkdirSync(path.join(none, '.git'))
  fs.writeFileSync(path.join(none, '.git/HEAD'), 'ref: refs/heads/main\n') // looks like one, and git refuses it
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [fine.dir]: {}, [bad.dir]: {}, [none]: {} } }))
  const before = treeHash(bad.dir), { json, stdout } = doctor(env, ['all'])
  assert.deepEqual([json?.state, json?.not_looked, json?.projects.map(p => p.important + p.convenient)], ['ok', 1, [2, 1]], stdout)
  assert.equal(json.projects[0].last_full, null)
  assert.doesNotMatch(stdout, /ghp_/)
  assert.equal(treeHash(bad.dir), before)
})

test('a scan in the background does not use up what is told only once', async t => {
  const it = setUp(t), says = fakeCheck('says', async () => ({ done: [], targets: [], notChecked: [{ reason: 'none', kind: 'not-available', text: 'no such thing here' }] }))
  const scan = async (...args) => (await cli(['scan', '--dir', it.cwd, ...args], it.env, { checks: [says] })).out
  assert.deepEqual(await scan('--background'), { state: 'ok' })
  assert.equal((await scan()).not_available.length, 1)
  assert.equal((await scan()).not_available.length, 0)
})

test('accept and snooze refuse an item that has grown since the owner saw it', async t => {
  const it = setUp(t)
  it.found = [{ path: 'a.txt', cls: 'urgent' }]
  await it.scan('--background')
  const [{ id }] = [...(await it.scan()).items]
  it.found[0].evidence = [h('a.txt'), h('second')]
  await it.scan('--quick', '--background')
  for (const args of [['accept', id], ['snooze', id, '3']]) assert.equal((await it.run(...args, '--dir', it.cwd)).reason, 'changed')
  assert.equal((await rowOf(it)).status, 'open')
  assert.equal((await it.run('accept', id, '--dir', it.cwd)).state, 'ok')
})

// The same key in two places, found by two real checks: the report and the state put the places in another order.
const KEY = `ghp_${'aB3dE5fG7h'.repeat(4).slice(0, 36)}`
test('a key in two files: accept and snooze take the id that the report shows', async t => {
  const { env } = fakeHome(t), r = makeRepo(t, { files: { '.mcp.json': JSON.stringify({ mcpServers: { x: { command: 'x', env: { GITHUB_TOKEN: KEY } } } }), '.env': `GITHUB_TOKEN=${KEY}\n` } })
  const { json } = doctor(env, ['scan', '--quick', '--all', '--dir', r.dir]), item = json.items.find(i => i.seen?.places?.length)
  assert.ok(item, JSON.stringify(json.items.map(i => [i.id, i.path])))
  assert.equal(doctor(env, ['snooze', item.id, '3', '--dir', r.dir]).json.state, 'ok')
  assert.equal(doctor(env, ['accept', item.id, '--dir', r.dir]).json.state, 'ok')
})

test('a key in the project and in the settings of the user counts in both places', () => {
  const base = { check: 'c', group: 'security', rule: 'r', target: { wt: null, name: 'n' }, evidence: [h('k')], values: [{ hash: h('k') }], count: 1, text: 'x', rev: '00000000', seen: {} }
  const { project, machine } = summariesOf([
    { ...base, id: 'sec-00000001', path: '~/.claude.json', pathId: h('m'), scope: 'machine', cls: 'convenient', status: 'open' },
    { ...base, id: 'sec-00000002', path: 'a.txt', pathId: h('p'), scope: 'repo', cls: 'urgent', status: 'open' },
  ], { repo: { top: '/x', worktrees: [{ path: '/x', main: true }] }, now: START })
  assert.deepEqual([project.look, project.convenient, machine.look, machine.convenient], [1, 0, 0, 1])
})

test('a report in one worktree does not forget what another one showed', async t => {
  const it = setUp(t), linked = beside(it.r, 'linked')
  it.r.git('worktree', 'add', '-q', '-b', 'side', linked)
  it.found = [{ path: 'a.txt', cls: 'urgent' }]
  const { id } = await rowOf(it)
  it.found = [{ path: 'b.txt', cls: 'urgent' }]
  await it.run('scan', '--dir', linked)
  assert.equal((await it.run('accept', id, '--dir', it.cwd)).state, 'ok')
})

test('an accepted item that is snoozed too does not come back when the snooze ends', async t => {
  const it = setUp(t)
  it.found = [{ path: 'a.txt', cls: 'urgent' }]
  const { id } = await rowOf(it)
  await it.run('accept', id, '--dir', it.cwd)
  await it.run('snooze', id, '1', '--dir', it.cwd)
  it.pass(2 * DAY)
  assert.doesNotMatch(it.line() ?? '', /urgent/)
})

test('a verdict counts for the reminder in every worktree', async t => {
  const it = setUp(t), linked = beside(it.r, 'linked')
  it.r.git('worktree', 'add', '-q', '-b', 'side', linked)
  it.isRepoWide = true
  it.found = [{ path: 'a.txt', cls: 'urgent' }]
  await it.run('scan', '--dir', linked, '--quick')
  const { id } = await rowOf(it)
  assert.match(it.line(linked), /1 possibly urgent/)
  await it.run('accept', id, '--dir', it.cwd)
  it.pass(DAY)
  assert.doesNotMatch(it.line(linked) ?? '', /urgent/)
})

test('what belongs to the whole computer is counted once, and a verdict on it counts everywhere', async t => {
  const it = setUp(t), other = makeRepo(t)
  it.isMachine = true
  it.found = [{ path: '~/.claude.json', cls: 'urgent' }]
  it.look = async () => true
  await it.run('scan', '--dir', other.dir, '--quick')
  const { id } = await rowOf(it), all = await it.run('all')
  assert.deepEqual([all.this_computer.to_look, all.projects.map(p => p.to_look)], [1, [0, 0]])
  assert.equal(it.line(), '1 possibly urgent item to look at: /tech-lead:doctor')
  await it.run('accept', id, '--dir', it.cwd)
  assert.equal((await it.run('all')).this_computer.to_look, 0)
  it.pass(DAY)
  assert.doesNotMatch(it.line(other.dir) ?? '', /urgent/)
})

test('a scan in which nothing came to an end is no look; `all` says when its numbers are old', async t => {
  const it = setUp(t)
  it.look = async () => false
  await it.scan()
  it.pass(2 * DAY)
  it.isBroken = true
  await it.scan()
  const { projects: [row] } = await it.run('all')
  assert.deepEqual([row.last_look, row.last_full, row.old], ['2026-12-24', '2026-12-24', true])
})

test('the look at other projects uses no program of a known project, wherever PATH leads', async t => {
  const it = setUp(t), other = makeRepo(t), dirs = [it.cwd, tempDir(t), tempDir(t)], bins = dirs.map(dir => path.join(dir, 'tools')), own = path.join(it.home, 'bin')
  for (const bin of [...bins, own]) fs.mkdirSync(bin)
  fs.writeFileSync(path.join(it.home, '.claude.json'), JSON.stringify({ projects: { [it.cwd]: {}, [other.dir]: {}, [dirs[1]]: {}, [it.home]: {}, '/': {} } }))
  it.env.PATH = [...bins, own, it.env.PATH].join(':')
  it.env.NODE_OPTIONS = '--require ./x.js'
  const envs = []
  it.look = async (_, env) => { envs.push(env); return true }
  // A repository, a listed folder without git, and the folder of the session, which no list names.
  await it.run('refresh', '--dir', dirs[2])
  assert.equal(envs.length, 2)
  for (const env of envs) assert.deepEqual([bins.filter(bin => env.PATH.split(':').includes(bin)), env.PATH.split(':')[0], env.NODE_OPTIONS], [[], own, undefined])
})

// ---------------------------------------------------------------- the hook

const hook = (env, input, args = []) => {
  const r = spawnSync(process.execPath, [LINE, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env, cwd: '/', timeout: 20000 })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}
const refreshed = async state => {
  const file = path.join(state, 'tech-lead/doctor/machine/notes/refresh.json')
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise(resolve => setTimeout(resolve, 100))
  return fs.existsSync(file)
}

test('the hook: one line for the owner, then it starts the look and does not wait', async t => {
  const { env, state, r } = setUp(t, { date: new Date().toISOString() }), before = treeHash(r.dir)
  const { status, stdout, stderr } = hook(env, { cwd: r.dir, source: 'startup' })
  assert.deepEqual([status, stderr, JSON.parse(stdout)], [0, '', { systemMessage: 'No full health check of this project is on record: /tech-lead:doctor' }])
  assert.equal(hook(env, { cwd: r.dir }).stdout, '')
  assert.ok(await refreshed(state))
  assert.equal(treeHash(r.dir), before)
})

test('in an Orca chat the hook says nothing and leaves the line to the mod', async t => {
  const { env, state, r } = setUp(t, { date: new Date().toISOString() }), chat = { ...env, ORCA_STRUCTURED_SESSION: '1' }
  assert.equal(hook(chat, { cwd: r.dir }).stdout, '')
  assert.ok(await refreshed(state))
  assert.equal(hook(chat, '', ['--chat', r.dir]).stdout, 'No full health check of this project is on record: /tech-lead:doctor\n')
})

test('a Node.js that cannot load the rest, and a reader that is gone, are no error', t => {
  const { env, r } = setUp(t, { date: new Date().toISOString() }), dir = tempDir(t)
  fs.mkdirSync(path.join(dir, 'hooks'))
  fs.copyFileSync(LINE, path.join(dir, 'hooks/doctor-line.mjs')) // without its modules
  const alone = spawnSync(process.execPath, [path.join(dir, 'hooks/doctor-line.mjs')], { input: JSON.stringify({ cwd: r.dir }), encoding: 'utf8', env })
  assert.deepEqual([alone.status, alone.stdout, alone.stderr], [0, '', ''])
  const closed = spawnSync('/bin/sh', ['-c', `{ "$0" "$1" --chat "$2"; echo "$?" >&2; } | true`, process.execPath, LINE, r.dir], { encoding: 'utf8', env })
  assert.equal(closed.stderr, '0\n')
})

test('silent and exit 0: switched off, in an eval or an unattended run, with a bad input or a bad state', t => {
  const { env, state, r } = setUp(t, { date: new Date().toISOString() })
  for (const more of [{ TECH_LEAD_DOCTOR: 'off' }, { EVAL_TECH_LEAD_DOCTOR: 'off' }, { CLAUDE_CODE_EVAL_CONFINED: '1' }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }]) {
    assert.deepEqual(hook({ ...env, ...more }, { cwd: r.dir }), { status: 0, stdout: '', stderr: '' })
    assert.deepEqual(hook({ ...env, ...more }, '', ['--chat', r.dir]), { status: 0, stdout: '', stderr: '' })
  }
  assert.deepEqual(fs.readdirSync(state), [])
  for (const input of ['', 'not json', 'null', '{}', '{"cwd":"x"}', '{"cwd":5}']) assert.deepEqual(hook(env, input), { status: 0, stdout: '', stderr: '' }, input)
  assert.deepEqual(hook({ ...env, TECH_LEAD_STATE: path.join(r.dir, 'in-it') }, { cwd: r.dir }), { status: 0, stdout: '', stderr: '' })
  assert.ok(!fs.existsSync(path.join(r.dir, 'in-it')))
})

test('hooks.json registers the reminder after the notice of /tech-lead, with a short limit, and the mod', () => {
  const { modules, hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks/hooks.json'), 'utf8')), [, entry] = hooks.SessionStart
  assert.deepEqual([modules, entry.matcher, entry.hooks.length, entry.hooks[0].timeout], [['./register.js'], 'startup|resume|clear', 1, 5])
  assert.match(entry.hooks[0].command, /^command -v node >\/dev\/null 2>&1 \|\| exit 0; node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/hooks\/doctor-line\.mjs"$/)
  assert.ok(fs.existsSync(LINE) && fs.existsSync(path.join(ROOT, 'hooks/register.js')))
})
