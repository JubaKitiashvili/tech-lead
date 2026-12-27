// tests/doctor/work.test.mjs
// The checks `stashes` and `unfinished-plan`, and all six for work that exists only on this disk together.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { beside, fakeHome, tempDir, treeHash } from './fixture.mjs'
import { NOW, ago, branch, cloned, gitAt, lacks, look, next, none, one, touch, worktree } from './work-fixture.mjs'
import { doctor } from './scan-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { shared } from '../../scripts/lib/doctor/checks/work-common.mjs'
import { cleanPath } from '../../scripts/lib/doctor/secrets.mjs'
import { keyOf } from '../../scripts/lib/loop-paths.mjs'
import { buildPlan } from '../../scripts/lib/plan-graph.mjs'

test('the six checks are quick, read only and in the registry', () => {
  const ids = ['no-remote', 'unpushed', 'uncommitted', 'stashes', 'worktrees', 'unfinished-plan']
  const mine = CHECKS.filter(c => c.group === 'work')
  assert.deepEqual(mine.map(c => c.id).filter(id => ids.includes(id)), ids)
  assert.ok(mine.every(c => c.when === 'quick' && !c.needsNetwork))
})

// ---------------------------------------------------------------- stashes

test('stashes: 7 days or older, with something that is nowhere else', async t => {
  const r = cloned(t)
  const stash = (days, files, ...args) => { for (const [file, text] of Object.entries(files)) r.write(file, text); gitAt(r, days, 'stash', 'push', '-q', ...args) }
  stash(6, { 'base.txt': 'young\n' }); r.away()
  await none(t, r, 'stashes')
  r.git('stash', 'drop', '-q')
  stash(64, { 'base.txt': 'mine\n' })
  const f = await one(t, r, 'stashes')
  assert.deepEqual([f.cls, f.evidence], ['convenient', [r.git('rev-parse', 'refs/stash')]])
  assert.match(f.text, /64 days/)
  // The same version on a branch, also under another name: nothing is only here.
  branch(r, 'kept', [[20, { 'copy.txt': 'mine\n' }]])
  await none(t, r, 'stashes')
  // Nor when the branch is only on the remote.
  r.git('remote', 'set-url', 'origin', r.remote); r.git('push', '-q', 'origin', 'kept'); r.git('branch', '-q', '-D', 'kept'); r.away()
  await none(t, r, 'stashes')
})

test('stashes: a branch whose tip is damaged hides no entry', async t => {
  const r = branch(branch(cloned(t), 'broken', [[30, { 'x.txt': 'x\n' }]]), 'kept', [[30, { 'copy.txt': 'kept\n' }]]), tip = r.git('rev-parse', 'broken')
  for (const text of ['kept\n', 'mine\n']) { r.write('base.txt', text); gitAt(r, 30, 'stash', 'push', '-q') }
  r.away()
  const file = path.join(r.dir, '.git/objects', tip.slice(0, 2), tip.slice(2))
  fs.chmodSync(file, 0o644)
  const tree = r.git('rev-parse', 'broken^{tree}'), treeFile = path.join(r.dir, '.git/objects', tree.slice(0, 2), tree.slice(2)), good = fs.readFileSync(treeFile)
  fs.chmodSync(treeFile, 0o644)
  for (const damage of [() => fs.writeFileSync(treeFile, ''), () => { fs.writeFileSync(treeFile, good); fs.writeFileSync(file, '') }, () => fs.writeFileSync(file, 'other'), () => fs.rmSync(file)]) {
    damage()
    // The other branches are read: what one of them has is not only in the entry.
    assert.deepEqual((await one(t, r, 'stashes')).evidence, [r.git('rev-parse', 'refs/stash')])
  }
})

test('stashes: only the staged version is unique, only an untracked file, only the older of two entries', async t => {
  await t.test('staged', async t => {
    const r = cloned(t)
    r.write('base.txt', 'staged\n'); r.git('add', 'base.txt'); r.write('base.txt', 'kept\n'); gitAt(r, 30, 'stash', 'push', '-q')
    branch(r, 'kept', [[20, { 'base.txt': 'kept\n' }]]); r.away()
    await one(t, r, 'stashes')
    branch(r, 'both', [[20, { 'base.txt': 'staged\n' }]])
    await none(t, r, 'stashes')
  })
  await t.test('untracked', async t => {
    const r = cloned(t)
    r.write('new.txt', 'new\n'); gitAt(r, 30, 'stash', 'push', '-q', '-u'); r.away()
    await one(t, r, 'stashes')
    branch(r, 'kept', [[20, { 'new.txt': 'new\n' }]])
    await none(t, r, 'stashes')
  })
  await t.test('the older of two', async t => {
    const r = cloned(t)
    r.write('base.txt', 'older\n'); gitAt(r, 40, 'stash', 'push', '-q'); const older = r.git('rev-parse', 'refs/stash')
    r.write('base.txt', 'kept\n'); gitAt(r, 30, 'stash', 'push', '-q')
    branch(r, 'kept', [[20, { 'base.txt': 'kept\n' }]]); r.away()
    const f = await one(t, r, 'stashes')
    assert.deepEqual(f.evidence, [older]); assert.match(f.text, /stash@\{1\}/)
  })
  await t.test('without a reflog the newest is still seen', async t => {
    const r = cloned(t)
    r.write('base.txt', 'mine\n'); gitAt(r, 40, 'stash', 'push', '-q'); fs.rmSync(path.join(r.dir, '.git/logs/refs/stash')); r.away()
    await one(t, r, 'stashes')
  })
  await t.test('only a deletion', async t => {
    const r = cloned(t)
    fs.rmSync(path.join(r.dir, 'base.txt')); gitAt(r, 40, 'stash', 'push', '-q'); r.away()
    await none(t, r, 'stashes')
  })
})

// ---------------------------------------------------------------- unfinished-plan

const RUN = '20261101T100000Z-ab12'
const draft = { goal: 'a goal that is not shown', tasks: ['a', 'b'].map(id => ({ id, title: id, executor: 'fast-worker', model: 'sonnet', verify: 'look', files: [`${id}.txt`] })) }
function plan(r, root, { days = 30, done = 1, project = r.dir, identity = project, key = keyOf(r.dir), run = RUN, change = p => p } = {}) {
  const made = buildPlan(draft, { runId: run, project, now: '2026-11-01T10:00:00.000Z' })
  made.updated_at = ago(days)
  made.tasks.slice(0, done).forEach(task => Object.assign(task, { status: 'done', attempts: 1, started_at: ago(days), finished_at: ago(days) }))
  const dir = path.join(root, 'tech-lead', key)
  fs.mkdirSync(path.join(dir, 'plans'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify({ v: 1, R: identity }))
  fs.writeFileSync(path.join(dir, 'plans', `${run}.json`), JSON.stringify(change(made)))
}

test('unfinished-plan: not finished and not touched for 7 days', async t => {
  const r = cloned(t), { env, state, home } = fakeHome(t)
  plan(r, state, { days: 6 })
  await none(t, r, 'unfinished-plan', { env })
  plan(r, state)
  const f = await one(t, r, 'unfinished-plan', { env })
  assert.equal(f.cls, 'convenient')
  assert.match(f.text, /1 of 2 tasks/); assert.match(f.text, /30 days ago/); lacks(f, 'goal')
  assert.match(next(f).text, /plan of '?2026-11-01/)
  plan(r, state, { done: 2 })
  await none(t, r, 'unfinished-plan', { env })
  plan(r, path.join(home, '.cache')) // where plans were before 1.1.0
  await one(t, r, 'unfinished-plan', { env })
})

test('unfinished-plan: also that of another worktree', async t => {
  const r = cloned(t), { env, state } = fakeHome(t), dir = beside(r, 'side')
  r.git('worktree', 'add', '-q', dir, '-b', 'side')
  plan({ dir }, state)
  assert.equal((await one(t, r, 'unfinished-plan', { env })).path, cleanPath(dir))
})

test('a plan in a store of another project is not reported', async t => {
  const other = '/somewhere/else'
  const faults = {
    'the identity names another project': { identity: other }, 'the plan names another project': { project: other, identity: undefined },
    'the file is not named like its run': { change: p => ({ ...p, run_id: '20261101T100000Z-ffff' }) }, 'it is no valid plan': { change: p => ({ ...p, tasks: 'none' }) },
  }
  for (const [what, fault] of Object.entries(faults)) {
    await t.test(what, async t => {
      const r = cloned(t), { env, state } = fakeHome(t)
      await none(t, r, 'unfinished-plan', { env })
      plan(r, state)
      await one(t, r, 'unfinished-plan', { env })
      plan(r, state, { ...fault, ...('identity' in fault && !fault.identity && { identity: r.dir }) })
      const { findings, notChecked } = await look(t, r, 'unfinished-plan', { env })
      assert.deepEqual(findings.map(f => f.stale), [true], 'only the earlier finding, not looked at again')
      assert.deepEqual(notChecked.map(n => [n.reason, n.kind]), [['plans', 'needs-you']])
    })
  }
  const r = cloned(t), { env, state } = fakeHome(t)
  fs.mkdirSync(path.join(state, 'tech-lead', keyOf(r.dir)), { recursive: true })
  fs.symlinkSync(tempDir(t), path.join(state, 'tech-lead', keyOf(r.dir), 'plans'))
  assert.equal((await look(t, r, 'unfinished-plan', { env })).notChecked.length, 1, 'a link is not followed')
})

// ---------------------------------------------------------------- all of them

test('the whole command: every kind of work at once, nothing written, no full path of the owner in a text', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]), { env, state } = fakeHome(t)
  r.write('base.txt', 'stashed\n'); gitAt(r, 30, 'stash', 'push', '-q')
  r.write('base.txt', 'changed\n'); touch(r, 'base.txt', 30)
  worktree(r, 'left', 31); plan(r, state); r.away()
  const before = treeHash(r.dir)
  const { status, json, stderr } = doctor({ ...env, TECH_LEAD_NOW: new Date(NOW).toISOString() }, ['scan', 'work', '--quick', '--dir', r.dir])
  assert.deepEqual([status, stderr, json.needs_you], [0, '', []])
  assert.deepEqual(json.items.map(i => i.check).sort(), ['stashes', 'uncommitted', 'unfinished-plan', 'unpushed', 'worktrees'])
  assert.equal(treeHash(r.dir), before)
  assert.ok(json.items.every(i => i.text.length < 500 && i.next.text), 'each can be read and has a next step')
})

test('what one check began and took along when it ended is begun again', async () => {
  const facts = {}, late = Object.assign(new Error('late'), { code: 'TIMEOUT' }), ctx = left => ({ facts, left: () => left })
  await assert.rejects(shared(ctx(0), 'x', async () => { throw late }))
  assert.equal(await shared(ctx(100), 'x', async () => 'again'), 'again')
  assert.equal(await shared(ctx(100), 'x', async () => 'a third time'), 'again')
})
