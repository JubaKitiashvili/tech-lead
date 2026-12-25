// tests/doctor/work.test.mjs
// The checks `uncommitted`, `stashes` and `unfinished-plan`, and all six for work that exists only on this
// disk together.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { beside, fakeHome, tempDir, treeHash } from './fixture.mjs'
import { doctor } from './scan-fixture.mjs'
import { NOW, ago, branch, cloned, gitAt, lacks, look, names, next, none, one, save, touch, worktree } from './work-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { shared } from '../../scripts/lib/doctor/checks/work-common.mjs'
import { cleanText } from '../../scripts/lib/doctor/secrets.mjs'
import { keyOf } from '../../scripts/lib/loop-paths.mjs'
import { buildPlan } from '../../scripts/lib/plan-graph.mjs'

test('the six checks are quick, read only and in the registry', () => {
  const ids = ['no-remote', 'unpushed', 'uncommitted', 'stashes', 'worktrees', 'unfinished-plan']
  const mine = CHECKS.filter(c => c.group === 'work')
  assert.deepEqual(mine.map(c => c.id).filter(id => ids.includes(id)), ids)
  assert.ok(mine.every(c => c.when === 'quick' && !c.needsNetwork))
})

// ---------------------------------------------------------------- uncommitted

test('uncommitted: tracked files changed 7 days ago or more, and the clean twin', async t => {
  const r = cloned(t)
  await none(t, r, 'uncommitted')
  r.write('base.txt', 'changed\n'); touch(r, 'base.txt', 6)
  await none(t, r, 'uncommitted')
  touch(r, 'base.txt', 40)
  r.write('old.txt', 'also\n'); touch(r, 'old.txt', 12)
  r.write('new.txt', 'never added\n'); touch(r, 'new.txt', 50)
  const f = await one(t, r, 'uncommitted')
  assert.deepEqual([f.cls, f.path, f.target.wt], ['important', cleanText(r.dir), null])
  names(f, 'base.txt', 'old.txt')
  assert.match(f.text, /2 changed files/); assert.match(f.text, /40 days/); assert.match(f.text, /12 days/); assert.match(f.text, /1 file was never added/)
  touch(r, 'base.txt', 200); touch(r, 'old.txt', 91)
  assert.equal((await one(t, r, 'uncommitted')).cls, 'convenient')
})

test('uncommitted: only untracked files, tool folders left out', async t => {
  const r = cloned(t)
  for (const file of ['node_modules/a/index.js', '.claude/settings.local.json', '.claude/worktrees/x/a.js', 'app/.codex/sessions/a.txt', '.agents/cache/x', 'coverage/index.html', 'deep/__pycache__/a.pyc', 'run.log', '.DS_Store', 'deep/.DS_Store']) { r.write(file, 'x'); touch(r, file, 40) }
  await none(t, r, 'uncommitted')
  fs.symlinkSync('/nowhere', path.join(r.dir, 'deep/node_modules')); touch(r, 'deep/node_modules', 40)
  const { findings, collapsed } = await look(t, r, 'uncommitted')
  assert.deepEqual([findings, collapsed.map(c => c.count)], [[], [11]])
  assert.match(collapsed[0].text, /^11 files that git does not know were left out, because tools write such files: in '\.DS_Store', '\.agents', '\.claude' and \d more$/)
  r.write('notes/idea.md', 'x'); touch(r, 'notes/idea.md', 6)
  await none(t, r, 'uncommitted')
  touch(r, 'notes/idea.md', 30)
  const f = await one(t, r, 'uncommitted')
  assert.equal(f.cls, 'convenient')
  names(f, 'notes/idea.md'); assert.match(f.text, /^1 file\b/); assert.match(f.text, /30 days/)
  // Skills, agents, prompts and commands are the owner's own work, and so is a folder named coverage further down.
  fs.rmSync(path.join(r.dir, 'notes'), { recursive: true })
  for (const file of ['.claude/skills/mine/SKILL.md', '.codex/prompts/x.md', '.agents/skills/a/SKILL.md', '.claude/commands/go.md', 'src/coverage/report.js']) {
    r.write(file, 'x'); touch(r, file, 30)
    names(await one(t, r, 'uncommitted'), file)
    fs.rmSync(path.join(r.dir, file))
  }
})

test('uncommitted: a file that only got another name', async t => {
  const r = cloned(t); touch(r, 'old.txt', 100)
  r.git('mv', 'old.txt', 'new.txt'); touch(r, '.git/index', 3)
  await none(t, r, 'uncommitted')
  touch(r, '.git/index', 20)
  const f = await one(t, r, 'uncommitted')
  names(f, 'new.txt'); assert.match(f.text, /changed 20 days ago/); lacks(f, '100')
  // A new file is no other name of one: its own date counts.
  const other = cloned(t); other.write('new.txt', 'new\n'); other.git('add', 'new.txt'); touch(other, 'new.txt', 100); touch(other, '.git/index', 3)
  assert.match((await one(t, other, 'uncommitted')).text, /changed 100 days ago/)
})

test('uncommitted: an edit that a rebase or a merge put aside', async t => {
  for (const [what, args] of [['rebase', ['-c', 'rebase.autostash=true', 'rebase', 'main']], ['merge', ['merge', '--autostash', 'main']]]) {
    await t.test(what, async t => {
      const r = branch(cloned(t), 'work', [[30, { 'old.txt': 'work\n' }]]); save(r, 29, { 'old.txt': 'main\n' })
      r.git('checkout', '-q', 'work'); r.write('base.txt', 'an edit\n'); assert.throws(() => r.git(...args))
      const file = ['rebase-merge/autostash', 'MERGE_AUTOSTASH'].find(name => fs.existsSync(path.join(r.dir, '.git', name)))
      touch(r, `.git/${file}`, 6); touch(r, 'old.txt', 1)
      await none(t, r, 'uncommitted')
      touch(r, `.git/${file}`, 12)
      const f = await one(t, r, 'uncommitted')
      assert.equal(f.cls, 'convenient'); assert.match(f.text, new RegExp(`is in the middle of a ${what}, with an edit put aside 12 days ago$`)); assert.match(next(f).text, new RegExp(`git ${what} --abort`))
    })
  }
})

test('uncommitted: deletions are no work, but a staged version whose file was deleted is', async t => {
  const r = cloned(t)
  fs.rmSync(path.join(r.dir, 'base.txt')); r.git('rm', '-q', 'old.txt'); touch(r, '.git/index', 20)
  await none(t, r, 'uncommitted')
  r.write('staged.txt', 'only in the index\n'); r.git('add', 'staged.txt'); fs.rmSync(path.join(r.dir, 'staged.txt'))
  // Its date is that of the object, for as long as that is a file of its own.
  const oid = r.git('rev-parse', ':staged.txt'), object = `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`
  touch(r, object, 15); touch(r, '.git/index', 1)
  const f = await one(t, r, 'uncommitted')
  names(f, 'staged.txt'); assert.match(f.text, /changed 15 days ago/)
  r.git('commit', '-q', '-m', 'x'); r.git('repack', '-adq'); r.git('reset', '-q', '--soft', 'HEAD~')
  assert.equal(fs.existsSync(path.join(r.dir, object)), false); touch(r, '.git/index', 20)
  assert.match((await one(t, r, 'uncommitted')).text, /changed 20 days ago/)
})

test('an LFS-style file with a new mtime is not uncommitted work; a file marked assume-unchanged is counted', async t => {
  const r = cloned(t, { 'big.bin': 'big\n', 'local.cfg': 'cfg\n', 'other.cfg': 'cfg\n', 'plain.txt': 'x\n', '.gitattributes': '*.bin filter=big\n' })
  // What the filter gives to git differs from the file, as with a pointer of LFS.
  r.git('config', 'filter.big.clean', 'tr a-z A-Z'); r.git('config', 'filter.big.smudge', 'tr A-Z a-z')
  r.git('add', '--renormalize', '.'); gitAt(r, 90, 'commit', '-qm', 'filtered')
  fs.writeFileSync(path.join(r.dir, 'big.bin'), 'big\n'); touch(r, 'big.bin', 20)
  r.git('update-index', '--assume-unchanged', 'local.cfg'); r.write('local.cfg', 'mine\n')
  r.git('update-index', '--skip-worktree', 'other.cfg', 'plain.txt'); r.write('other.cfg', 'mine\n'); fs.rmSync(path.join(r.dir, 'plain.txt'))
  const { findings, notChecked, collapsed } = await look(t, r, 'uncommitted')
  assert.deepEqual(findings, [])
  assert.deepEqual(notChecked.map(n => [n.reason, n.kind]), [['not-compared', 'needs-you']])
  assert.match(notChecked[0].text, /'big\.bin'/)
  assert.deepEqual(collapsed.map(c => c.count), [2], 'a file that a sparse checkout left out is not hidden work')
  assert.match(collapsed[0].text, /2 files are hidden from git status/)
})

test('uncommitted: a file that comes under a filter does not close what was found', async t => {
  const r = cloned(t), { env } = fakeHome(t)
  r.write('base.txt', 'changed\n'); touch(r, 'base.txt', 30)
  await one(t, r, 'uncommitted', { env })
  r.write('.git/info/attributes', '*.txt filter=big\n')
  const { findings, notChecked } = await look(t, r, 'uncommitted', { env })
  assert.equal(findings.length, 1); assert.ok(findings[0].lastSeen); assert.deepEqual(notChecked.map(n => n.reason), ['not-compared'])
})

test('uncommitted: every worktree is looked at, each on its own', async t => {
  const r = cloned(t), wt = beside(r, 'side'), { env } = fakeHome(t)
  r.git('worktree', 'add', '-q', wt, '-b', 'side')
  fs.writeFileSync(path.join(wt, 'old.txt'), 'side\n'); touch(r, '../side/old.txt', 30)
  const f = await one(t, r, 'uncommitted', { env })
  assert.equal(f.path, cleanText(wt))
  // One that cannot be read does not cost the others, and its finding stays.
  r.write('base.txt', 'changed\n'); touch(r, 'base.txt', 30)
  fs.writeFileSync(path.join(r.dir, '.git/worktrees/side/index'), 'broken')
  const { findings, notChecked } = await look(t, r, 'uncommitted', { env })
  assert.deepEqual(findings.map(f => [f.path, Boolean(f.stale)]).sort(), [[cleanText(r.dir), false], [cleanText(wt), true]].sort())
  assert.equal(notChecked.length, 1); assert.match(notChecked[0].text, /side/)
  // A folder that is gone may be on a disk that is not connected: nothing to read, nothing to forget.
  fs.rmSync(wt, { recursive: true })
  const later = await look(t, r, 'uncommitted', { env })
  assert.deepEqual([later.findings.length, later.notChecked], [2, []])
})

test('uncommitted: a folder that is a repository of its own is named as not looked into, in every scan', async t => {
  const r = cloned(t), { env } = fakeHome(t)
  r.git('init', '-q', path.join(r.dir, 'inner')); r.git('-C', path.join(r.dir, 'inner'), 'commit', '-q', '--allow-empty', '-m', 'x')
  r.git('worktree', 'add', '-q', path.join(r.dir, 'linked'), '-b', 'linked')
  for (let i = 0; i < 2; i++) {
    const { findings, notChecked, collapsed } = await look(t, r, 'uncommitted', { env })
    assert.deepEqual([findings, notChecked, collapsed.map(c => c.count)], [[], [], [1]])
    assert.match(collapsed[0].text, /^'inner' is a repository of its own/); assert.doesNotMatch(collapsed[0].text, /linked/)
  }
})

test('a large untracked folder is counted in time', { timeout: 60000 }, async t => {
  const r = cloned(t)
  fs.mkdirSync(path.join(r.dir, 'data/deep/er'), { recursive: true })
  for (let i = 0; i < 30000; i++) fs.closeSync(fs.openSync(path.join(r.dir, 'data/deep/er', `f${i}`), 'w'))
  touch(r, 'data/deep/er/f1', 60)
  const begun = Date.now(), f = await one(t, r, 'uncommitted')
  assert.ok(Date.now() - begun < 5000, `${Date.now() - begun} ms`)
  assert.match(f.text, /^30,000 files .* 29,999 more$/)
  assert.ok(f.evidence.length <= 200)
})

test('uncommitted: more untracked files than are looked at', { timeout: 60000 }, async t => {
  const r = cloned(t), { env } = fakeHome(t)
  await none(t, r, 'uncommitted', { env })
  fs.mkdirSync(path.join(r.dir, 'data'))
  for (let i = 0; i < 40001; i++) fs.closeSync(fs.openSync(path.join(r.dir, 'data', `f${i}`), 'w'))
  const { findings, notChecked } = await look(t, r, 'uncommitted', { env, now: Date.now() })
  assert.deepEqual([findings, notChecked.map(n => [n.reason, n.kind])], [[], [['too-many', 'needs-you']]])
  assert.match(notChecked[0].text, /40,001 files/)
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
  assert.equal((await one(t, r, 'unfinished-plan', { env })).path, cleanText(dir))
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
