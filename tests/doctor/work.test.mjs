// tests/doctor/work.test.mjs
// The checks for work that exists only on this disk. Every age is counted from NOW; the remotes are
// real bare repositories, and get an address outside this Mac when all pushes are done.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { beside, fakeHome, gitInFront, makeRepo, tempDir, treeHash } from './fixture.mjs'
import { doctor, scanIn } from './scan-fixture.mjs'
import { shared } from '../../scripts/lib/doctor/checks/work-common.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { runChecks } from '../../scripts/lib/doctor/run.mjs'
import { cleanText } from '../../scripts/lib/doctor/secrets.mjs'
import { nextFor } from '../../scripts/lib/doctor/next.mjs'
import { keyOf } from '../../scripts/lib/loop-paths.mjs'
import { buildPlan } from '../../scripts/lib/plan-graph.mjs'

process.env.TMPDIR = '/tmp' // a short path, which cleaning leaves alone more often
const NOW = Date.parse('2026-12-24T10:00:00Z'), DAY = 86400000
const URL = 'https://github.com/example-org/demo.git'
const ago = days => new Date(NOW - days * DAY).toISOString()
const lines = (n, changed = {}) => `${Array.from({ length: n }, (_, i) => changed[i] ?? `line ${i}`).join('\n')}\n`

// git with the dates of `days` ago, for the commands that make commits on their own.
function gitAt(r, days, ...args) {
  const set = { GIT_COMMITTER_DATE: ago(days), GIT_AUTHOR_DATE: ago(days) }
  Object.assign(process.env, set)
  try { return r.git(...args) } finally { for (const name of Object.keys(set)) delete process.env[name] }
}
const save = (r, days, files, msg = 'work') => {
  for (const [file, text] of Object.entries(files)) r.write(file, text)
  return r.commit(msg, { date: ago(days) })
}
const touch = (r, file, days) => fs.lutimesSync(path.join(r.dir, file), new Date(NOW - days * DAY), new Date(NOW - days * DAY))

// A repository whose main was pushed 100 days ago. away(): from now on its remote is outside this Mac.
function cloned(t, files = { 'base.txt': lines(60), 'old.txt': 'old\n' }) {
  const r = makeRepo(t, { commit: false }), remote = beside(r, 'remote.git')
  save(r, 100, files, 'base')
  r.git('init', '-q', '--bare', '-b', 'main', remote)
  r.git('remote', 'add', 'origin', remote)
  r.git('push', '-q', '-u', 'origin', 'main')
  return Object.assign(r, { remote, away: (url = URL) => { r.git('remote', 'set-url', 'origin', url); return r } })
}
// One whose path cleaning leaves as it is, so that a command with it is shown.
function clonedPlain(t) {
  for (;;) {
    const r = cloned(t), command = `git -C '${r.dir}' worktree remove '${beside(r, 'free')}'`
    if (cleanText(command, 500) === command) return r
  }
}
function branch(r, name, commits, from = 'main') {
  r.git('checkout', '-q', '-b', name, from)
  for (const [days, files] of commits) save(r, days, files)
  r.git('checkout', '-q', 'main')
  return r
}

// What the named checks say: {findings, notChecked, collapsed}. env: from fakeHome.
async function look(t, r, ids, { env = fakeHome(t).env, dir = r.dir, ...options } = {}) {
  const { ctx, store } = await scanIn(dir, env, { now: NOW, order: CHECKS.map(c => c.id), ...options })
  return { ...await runChecks(ctx, CHECKS.filter(c => [ids].flat().includes(c.id))), store }
}
async function one(t, r, id, options) {
  const { findings, notChecked } = await look(t, r, id, options)
  assert.deepEqual(notChecked.filter(n => n.kind === 'needs-you'), [], 'nothing is left open')
  assert.equal(findings.length, 1, `one finding of ${id}`)
  assert.equal(findings[0].check, id)
  return findings[0]
}
async function none(t, r, id, options) {
  const { findings, notChecked } = await look(t, r, id, options)
  assert.deepEqual([findings.map(f => f.text), notChecked.filter(n => n.kind === 'needs-you')], [[], []])
}
const next = f => nextFor(f.fix, { ...f.fixFacts, path: f.path })
const names = (f, ...all) => { for (const name of all) assert.ok(f.text.includes(`'${name}'`), `${name} in: ${f.text}`) }
const lacks = (f, ...all) => { for (const name of all) assert.ok(!f.text.includes(name), `no ${name} in: ${f.text}`) }

test('the six checks are quick, read only and in the registry', () => {
  const ids = ['no-remote', 'unpushed', 'uncommitted', 'stashes', 'worktrees', 'unfinished-plan']
  const mine = CHECKS.filter(c => c.group === 'work')
  assert.deepEqual(mine.map(c => c.id).filter(id => ids.includes(id)), ids)
  assert.ok(mine.every(c => c.when === 'quick' && !c.needsNetwork))
})

// ---------------------------------------------------------------- no-remote

test('no-remote: commits without a remote outside this Mac', async t => {
  const r = makeRepo(t, { commit: false })
  await none(t, r, 'no-remote') // no commit yet
  save(r, 200, { a: '1' }); save(r, 89, { a: '2' })
  const f = await one(t, r, 'no-remote')
  assert.equal(f.cls, 'important')
  assert.match(f.text, /2 commits/); assert.match(f.text, /89 days ago/)
  assert.match(next(f).text, /remote/)
  // A folder on this Mac is no other place.
  r.git('init', '-q', '--bare', beside(r, 'backup.git')); r.git('remote', 'add', 'backup', beside(r, 'backup.git')); r.git('push', '-q', 'backup', 'main')
  assert.equal((await one(t, r, 'no-remote')).cls, 'important')
  await none(t, r, 'unpushed')
  r.git('remote', 'add', 'origin', URL)
  await none(t, r, 'no-remote')
})

test('no-remote: convenient once the newest commit is 90 days old; a detached HEAD without a branch counts', async t => {
  const r = makeRepo(t, { commit: false })
  save(r, 200, { a: '1' }); save(r, 91, { a: '2' })
  assert.equal((await one(t, r, 'no-remote')).cls, 'convenient')
  r.git('checkout', '-q', '--detach'); r.git('branch', '-D', 'main')
  assert.match((await one(t, r, 'no-remote')).text, /2 commits/)
})

// ---------------------------------------------------------------- unpushed

test('unpushed: a branch with a commit of 7 days or more, and its clean twin', async t => {
  const r = branch(cloned(t), 'feature', [[30, { 'new.txt': 'one\n' }], [2, { 'new.txt': 'two\n' }]])
  branch(r, 'young', [[6, { 'young.txt': 'x\n' }]])
  r.away()
  const f = await one(t, r, 'unpushed')
  assert.equal(f.cls, 'important')
  names(f, 'feature'); lacks(f, 'young')
  assert.match(f.text, /2 commits/); assert.match(f.text, /30 days/)
  assert.deepEqual([f.path, f.evidence.length], ['', 1])
  assert.equal(next(f).command, "git push -u 'origin' 'feature'")
  assert.equal(next(f).kind, 'owner')

  r.git('remote', 'set-url', 'origin', r.remote); r.git('push', '-q', 'origin', 'feature'); r.away()
  await none(t, r, 'unpushed')
})

test('unpushed: when it is convenient', async t => {
  const old = branch(cloned(t), 'old', [[95, { 'new.txt': 'one\n' }]]).away()
  assert.equal((await one(t, old, 'unpushed')).cls, 'convenient')

  // The branch was pushed once, and is gone on the remote.
  const gone = branch(cloned(t), 'gone', [[30, { 'new.txt': 'one\n' }]])
  gone.git('push', '-q', '-u', 'origin', 'gone'); gone.git('-C', gone.remote, 'update-ref', '-d', 'refs/heads/gone')
  gone.git('fetch', '-q', '--prune'); gone.away()
  const f = await one(t, gone, 'unpushed')
  assert.equal(f.cls, 'convenient')

  // One of four files is missing: 25% is not more than 25%. Two of four are.
  for (const [missing, cls] of [[1, 'convenient'], [2, 'important']]) {
    const part = cloned(t), all = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n', 'd.txt': 'd\n' }
    branch(part, 'part', [[30, all]])
    save(part, 20, Object.fromEntries(Object.entries(all).slice(missing)))
    part.git('push', '-q', 'origin', 'main'); part.away()
    assert.equal((await one(t, part, 'unpushed')).cls, cls)
  }
})

// The branch `work` of a repository, with commits of 30 and 29 days ago that reached main 20 days ago.
function merged(t, how, { after = true } = {}) {
  const r = cloned(t)
  if (how === 'squashed deletion') {
    r.git('checkout', '-q', '-b', 'work'); r.git('rm', '-q', 'old.txt'); r.commit('delete', { date: ago(30) }); r.git('checkout', '-q', 'main')
  } else branch(r, 'work', [[30, { 'base.txt': lines(60, { 5: 'work one' }) }], [29, { 'base.txt': lines(60, { 5: 'work two' }), 'more.txt': 'more\n' }]])
  if (how.endsWith('moved base')) save(r, 25, { 'base.txt': lines(60, { 40: 'main went on' }) })
  if (how.startsWith('squash')) { r.git('merge', '-q', '--squash', 'work'); r.commit('work (#1)', { date: ago(20) }) }
  else gitAt(r, 20, 'cherry-pick', 'work~1', 'work')
  r.git('push', '-q', 'origin', 'main')
  return after ? r.away() : r
}

test('merged branches are not unpushed work', async t => {
  for (const how of ['squash on a still base', 'squash on a moved base', 'rebase on a moved base', 'squashed deletion']) {
    await t.test(how, t => none(t, merged(t, how), 'unpushed'))
  }
})

test('a branch with a merge of its own, squashed on a base that moved', async t => {
  const r = cloned(t)
  branch(r, 'work', [[30, { 'base.txt': lines(60, { 5: 'work' }) }]]); branch(r, 'other', [[29, { 'two.txt': 'b\n' }]])
  r.git('checkout', '-q', 'work'); gitAt(r, 28, 'merge', '-q', '--no-ff', '-m', 'both', 'other'); r.git('checkout', '-q', 'main'); r.git('branch', '-q', '-D', 'other')
  save(r, 27, { 'base.txt': lines(60, { 40: 'main' }) }); r.git('merge', '-q', '--squash', 'work'); r.commit('work (#1)', { date: ago(20) }); r.git('push', '-q', 'origin', 'main')
  await none(t, r.away(), 'unpushed')
})

test('a file named like a revision does not stop git', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]])
  r.write('base.txt', 'stashed\n'); gitAt(r, 30, 'stash', 'push', '-q')
  r.write('refs/stash', 'x'); r.write(r.git('rev-parse', 'work'), 'x'); r.away()
  await one(t, r, 'unpushed'); await one(t, r, 'stashes')
})

test('a merged change that the remote took back later is there', async t => {
  const r = merged(t, 'squash on a still base', { after: false })
  gitAt(r, 10, 'revert', '--no-edit', 'HEAD'); r.git('push', '-q', 'origin', 'main'); r.away()
  await none(t, r, 'unpushed')
})

test('a clean merge of two pushed branches and an empty commit hold no work', async t => {
  const r = cloned(t)
  branch(r, 'one', [[40, { 'one.txt': '1\n' }]]); branch(r, 'two', [[40, { 'two.txt': '2\n' }]])
  r.git('push', '-q', 'origin', 'one', 'two')
  r.git('checkout', '-q', '-b', 'both', 'one'); gitAt(r, 30, 'merge', '-q', '--no-ff', '-m', 'both', 'two'); r.commit('nothing', { date: ago(29) })
  r.git('checkout', '-q', 'main'); r.away()
  await none(t, r, 'unpushed')
})

test('main merged into the branch, then all of it squashed: each file is on the remote as the branch has it', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'base.txt': lines(60, { 5: 'work' }) }]])
  save(r, 28, { 'base.txt': lines(60, { 40: 'main' }) }); r.git('push', '-q', 'origin', 'main')
  r.git('checkout', '-q', 'work'); gitAt(r, 27, 'merge', '-q', '-m', 'main into work', 'main'); r.git('checkout', '-q', 'main')
  r.git('merge', '-q', '--squash', 'work'); r.commit('work (#1)', { date: ago(20) })
  save(r, 10, { 'base.txt': lines(60, { 5: 'changed again' }) }); r.git('push', '-q', 'origin', 'main')
  await none(t, r.away(), 'unpushed')
})

test('a branch that took its own work back holds none', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'try.txt': 'x\n' }]])
  r.git('checkout', '-q', 'work'); r.git('rm', '-q', 'try.txt'); r.commit('no', { date: ago(29) }); r.git('checkout', '-q', 'main')
  await none(t, r.away(), 'unpushed')
})

test('still reported: never merged, commits after the merge, a resolution made by hand, two boundaries, half of a rebase', async t => {
  const open = async (t, r, name = 'work') => { r.git('checkout', '-q', 'main'); r.away(); names(await one(t, r, 'unpushed'), name) }
  await t.test('never merged', t => open(t, branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]])))
  for (const how of ['squash on a still base', 'squash on a moved base', 'rebase on a moved base']) {
    await t.test(`commits after a ${how}`, async t => {
      const r = merged(t, how, { after: false })
      r.git('checkout', '-q', 'work'); save(r, 15, { 'after.txt': 'later\n' })
      await open(t, r)
    })
  }
  await t.test('a resolution made by hand', async t => {
    const r = cloned(t)
    branch(r, 'one', [[40, { 'base.txt': lines(60, { 5: 'one' }) }]]); branch(r, 'two', [[40, { 'base.txt': lines(60, { 5: 'two' }) }]])
    r.git('push', '-q', 'origin', 'one', 'two')
    r.git('checkout', '-q', '-b', 'work', 'one')
    assert.throws(() => r.git('merge', 'two'))
    save(r, 30, { 'base.txt': lines(60, { 5: 'both, by hand' }) })
    await open(t, r)
  })
  await t.test('two boundaries', async t => {
    // main is merged into the branch, then the branch is squashed on a main that moved on: only a
    // comparison with one boundary could tell, so it is reported.
    const r = cloned(t)
    branch(r, 'work', [[30, { 'base.txt': lines(60, { 5: 'work' }) }]])
    save(r, 28, { 'base.txt': lines(60, { 40: 'main' }) }); r.git('push', '-q', 'origin', 'main')
    r.git('checkout', '-q', 'work'); gitAt(r, 27, 'merge', '-q', '-m', 'main into work', 'main'); r.git('checkout', '-q', 'main')
    save(r, 26, { 'base.txt': lines(60, { 40: 'main', 50: 'main again' }) })
    r.git('merge', '-q', '--squash', 'work'); r.commit('squashed', { date: ago(20) }); r.git('push', '-q', 'origin', 'main')
    await open(t, r)
  })
  await t.test('a resolution by hand between two commits that were rebased', async t => {
    const r = cloned(t)
    branch(r, 'work', [[30, { 'one.txt': 'a\n' }]]); branch(r, 'other', [[29, { 'two.txt': 'b\n' }]])
    r.git('checkout', '-q', 'work'); gitAt(r, 28, 'merge', '-q', '--no-ff', '--no-commit', 'other'); save(r, 28, { 'base.txt': lines(60, { 5: 'only in the merge' }) }); r.git('checkout', '-q', 'main')
    save(r, 27, { 'base.txt': lines(60, { 40: 'main' }) }); gitAt(r, 20, 'cherry-pick', 'work~1', 'other'); r.git('push', '-q', 'origin', 'main')
    await open(t, r)
  })
  await t.test('one of two commits was rebased', async t => {
    const r = branch(cloned(t), 'work', [[30, { 'base.txt': lines(60, { 5: 'one' }) }], [29, { 'other.txt': 'other\n' }]])
    save(r, 25, { 'base.txt': lines(60, { 40: 'main' }) }); gitAt(r, 20, 'cherry-pick', 'work~1'); r.git('push', '-q', 'origin', 'main')
    await open(t, r)
  })
})

test('a submodule that moved on is not hidden by the rest of its commit', async t => {
  const r = cloned(t), gitlink = oid => ['update-index', '--add', '--cacheinfo', `160000,${oid},sub`]
  r.git(...gitlink('1'.repeat(40))); r.write('.gitmodules', '[submodule "sub"]\n\tpath = sub\n\turl = ../sub\n\tignore = all\n')
  r.git('add', '.gitmodules'); gitAt(r, 90, 'commit', '-qm', 'sub'); r.git('push', '-q', 'origin', 'main')
  r.git('checkout', '-q', '-b', 'work'); r.git(...gitlink('2'.repeat(40))); r.write('base.txt', lines(60, { 5: 'work' }))
  r.git('add', 'base.txt'); gitAt(r, 30, 'commit', '-qm', 'both'); r.git('checkout', '-q', 'main')
  save(r, 25, { 'base.txt': lines(60, { 40: 'main' }) })
  r.git(...gitlink('1'.repeat(40))); r.write('base.txt', lines(60, { 5: 'work', 40: 'main' })); r.git('add', 'base.txt'); gitAt(r, 20, 'commit', '-qm', 'only the file')
  r.git('push', '-q', 'origin', 'main'); r.away()
  names(await one(t, r, 'unpushed'), 'work')
})

test('a commit that is only on a local backup remote is unpushed', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]])
  r.git('init', '-q', '--bare', beside(r, 'backup.git')); r.git('remote', 'add', 'backup', beside(r, 'backup.git')); r.git('push', '-q', 'backup', 'work')
  r.write('.git/FETCH_HEAD', 'x')
  const f = await one(t, r.away(), 'unpushed')
  names(f, 'work')
  assert.match(f.text, /age of the last fetch not known/, 'two remotes: whose fetch it was is not known')
})

test('a detached HEAD of another worktree is unpushed work, also when its folder is gone', async t => {
  const r = cloned(t), wt = beside(r, 'side')
  r.git('worktree', 'add', '-q', '--detach', wt)
  fs.writeFileSync(path.join(wt, 'x.txt'), 'x\n')
  r.git('-C', wt, 'add', '-A'); gitAt(r, 30, '-C', wt, 'commit', '-qm', 'loose'); r.away()
  const f = await one(t, r, 'unpushed')
  assert.match(f.text, /^1 worktree without a branch holds commits/); assert.match(f.text, /side' \(1 commit\)/)
  assert.equal(next(f).command, undefined, 'there is no name to push')
  fs.rmSync(wt, { recursive: true })
  assert.match((await one(t, r, 'unpushed')).text, /without a branch/)
})

test('the age of the last fetch', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away()
  const fetched = (dir, days, text = 'x') => { const file = path.join(dir, 'FETCH_HEAD'); fs.writeFileSync(file, text); fs.utimesSync(file, new Date(NOW - days * DAY), new Date(NOW - days * DAY)) }
  assert.match((await one(t, r, 'unpushed')).text, /age of the last fetch not known/)
  fetched(path.join(r.dir, '.git'), 12)
  assert.match((await one(t, r, 'unpushed')).text, /as of the last fetch 12 days ago/)
  // Each worktree has a file of its own; a fetch that failed leaves an empty one.
  r.git('worktree', 'add', '-q', beside(r, 'side'), '-b', 'side')
  fetched(path.join(r.dir, '.git/worktrees/side'), 3)
  assert.match((await one(t, r, 'unpushed')).text, /as of the last fetch 3 days ago/)
  fetched(path.join(r.dir, '.git/worktrees/side'), 1, '')
  assert.match((await one(t, r, 'unpushed')).text, /as of the last fetch 12 days ago/)
})

test('a remote whose refs prove nothing: cannot tell, unless all of it is on another one', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]), { env } = fakeHome(t)
  r.git('remote', 'add', 'upstream', 'https://github.com/other-org/demo.git'); r.git('remote', 'set-url', '--push', 'upstream', 'no_push')
  r.away()
  for (const id of ['unpushed', 'stashes']) {
    if (id === 'stashes') { r.write('base.txt', 'stashed\n'); gitAt(r, 30, 'stash', 'push', '-q') }
    const { findings, notChecked } = await look(t, r, id, { env })
    assert.deepEqual(findings, [])
    assert.deepEqual(notChecked.map(n => [n.check, n.kind, n.text.includes("cannot tell what is on 'upstream'")]), [[id, 'needs-you', true]])
  }
  // Everything is on origin: whatever upstream holds, nothing is only here.
  r.git('remote', 'set-url', 'origin', r.remote); r.git('push', '-q', 'origin', 'work'); r.git('stash', 'drop', '-q'); r.away()
  await none(t, r, ['unpushed', 'stashes'], { env })
})

test('nothing to tell about a repository without a commit', async t => {
  const r = makeRepo(t, { commit: false, remote: URL })
  r.git('remote', 'set-url', '--push', 'origin', 'no_push')
  await none(t, r, CHECKS.filter(c => c.group === 'work').map(c => c.id))
})

test('cannot tell keeps what was found before', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), { env } = fakeHome(t)
  await one(t, r, 'unpushed', { env })
  r.git('remote', 'set-url', '--push', 'origin', 'no_push')
  const { findings, notChecked } = await look(t, r, 'unpushed', { env })
  assert.deepEqual([findings.map(f => f.stale), notChecked.length], [[true], 1])
})

test('a remote of which this clone has no record', async t => {
  const r = makeRepo(t, { commit: false, remote: URL })
  await none(t, r, 'unpushed')
  save(r, 1, { a: '1' })
  const f = await one(t, r, 'unpushed')
  assert.equal(f.cls, 'convenient')
  assert.match(f.text, /this clone has no record of what is on the remote/i)
  assert.equal(next(f).command, "git fetch 'origin'")
})

test('works with user.useConfigOnly=true and no identity, and the repository gets no new object', async t => {
  const r = merged(t, 'squash on a moved base')
  r.git('config', 'user.useConfigOnly', 'true')
  const before = treeHash(r.dir)
  await none(t, r, 'unpushed')
  assert.equal(treeHash(r.dir), before)
})

test('the squash comparison works in a folder with a colon and quotes in its name', async t => {
  const r = merged(t, 'squash on a moved base'), odd = beside(r, 'a:b "c" \\d')
  fs.renameSync(r.dir, odd)
  await none(t, r, 'unpushed', { dir: odd })
})

test('over the limit, or unreadable: not compared, and never called safe', async t => {
  const r = cloned(t)
  for (let i = 0; i < 27; i++) branch(r, `b${i}`, [[30 + i, { [`f${i}.txt`]: `${i}\n` }]])
  r.away()
  const { env } = fakeHome(t), many = await look(t, r, 'unpushed', { env })
  assert.match(many.findings[0].text, /25 branches/)
  assert.deepEqual(many.notChecked.map(n => [n.reason, n.kind]), [['not-compared', 'needs-you']])
  assert.match(many.notChecked[0].text, /^2 branches/)
  assert.ok(many.notChecked[0].text.includes("'b26'"), 'the newest are compared first')
  assert.ok(many.findings[0].rev, 'what was compared can be judged')

  const broken = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), state = fakeHome(t).env
  await one(t, broken, 'unpushed', { env: state })
  const tree = broken.git('rev-parse', 'work^{tree}')
  fs.rmSync(path.join(broken.dir, '.git/objects', tree.slice(0, 2), tree.slice(2)), { force: true })
  const { findings, notChecked } = await look(t, broken, 'unpushed', { env: state })
  assert.deepEqual([findings.map(f => f.stale), notChecked.map(n => n.reason)], [[true], ['not-compared']], 'the earlier finding stays')
})

test('out of time: not compared, and what was found before stays', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), { env } = fakeHome(t)
  await one(t, r, 'unpushed', { env })
  const slow = gitInFront(t, 'case "$*" in *ls-tree*) sleep 60;; esac')
  const { findings, notChecked } = await look(t, r, 'unpushed', { env: { ...env, PATH: slow.PATH }, limitMs: 4000 })
  assert.deepEqual([findings.map(f => f.stale), notChecked.map(n => [n.reason, n.kind])], [[true], [['not-compared', 'needs-you']]])
})

test('out of time: a check that waits for the comparison still comes to its end', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), { env } = fakeHome(t)
  worktree(r, 'left', 31)
  const slow = gitInFront(t, 'case "$*" in *ls-tree*) sleep 60;; esac')
  const { findings, notChecked } = await look(t, r, ['unpushed', 'worktrees'], { env: { ...env, PATH: slow.PATH }, limitMs: 4000 })
  assert.deepEqual([findings.map(f => f.check), notChecked.map(n => [n.check, n.reason])], [['worktrees'], [['unpushed', 'not-compared']]])
})

test('300 branches finish in under 5 s', { timeout: 60000 }, async t => {
  const r = cloned(t), base = r.git('rev-parse', 'main')
  const input = Array.from({ length: 300 }, (_, i) => `commit refs/heads/b${i}\ncommitter t <t@example.com> ${Math.floor((NOW - (20 + i) * DAY) / 1000)} +0000\ndata 1\nx\nfrom ${base}\nM 100644 inline f${i}.txt\ndata 2\n${i % 10}\n\n`).join('')
  const made = spawnSync('git', ['-C', r.dir, 'fast-import', '--quiet'], { input })
  assert.equal(made.status, 0, String(made.stderr))
  r.away()
  const begun = Date.now(), { findings } = await look(t, r, CHECKS.filter(c => c.group === 'work').map(c => c.id))
  assert.ok(Date.now() - begun < 5000, `${Date.now() - begun} ms`)
  assert.equal(findings.length, 1)
})

test('names of branches are shown clean, and a command holds only names that git cannot take for more', async t => {
  const odd = { "it's": undefined, '+main': undefined, '-f': undefined, 'ფუნქცია/ა': "git push -u 'origin' 'ფუნქცია/ა'", 'a$(id)': "git push -u 'origin' 'a$(id)'", 'x\u202ey': undefined }
  for (const [name, command] of Object.entries(odd)) {
    const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]])
    r.git('update-ref', `refs/heads/${name}`, 'work'); r.git('branch', '-D', 'work'); r.away()
    const f = await one(t, r, 'unpushed')
    names(f, name.replace('\u202e', ''))
    assert.equal(next(f).command, command, name)
  }
})

test('many branches: a few are named, the rest is a number', async t => {
  const r = cloned(t)
  for (let i = 0; i < 9; i++) branch(r, `b${i}-${'long'.repeat(30)}`, [[30 + i, { [`f${i}.txt`]: `${i}\n` }]])
  const f = await one(t, r.away(), 'unpushed')
  assert.match(f.text, /9 branches/); assert.match(f.text, /6 more/)
  assert.match(f.text, /last fetch/, 'the end of the sentence is still there')
  assert.equal(f.evidence.length, 9)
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
  for (const file of ['node_modules/a/index.js', '.claude/x.json', 'deep/__pycache__/a.pyc', 'run.log', '.DS_Store', 'deep/.DS_Store']) { r.write(file, 'x'); touch(r, file, 40) }
  await none(t, r, 'uncommitted')
  r.write('notes/idea.md', 'x'); touch(r, 'notes/idea.md', 6)
  await none(t, r, 'uncommitted')
  touch(r, 'notes/idea.md', 30)
  const f = await one(t, r, 'uncommitted')
  assert.equal(f.cls, 'convenient')
  names(f, 'notes/idea.md'); assert.match(f.text, /^1 file\b/); assert.match(f.text, /30 days/)
})

test('uncommitted: deletions are no work, but a staged version whose file was deleted is', async t => {
  const r = cloned(t)
  fs.rmSync(path.join(r.dir, 'base.txt')); r.git('rm', '-q', 'old.txt'); touch(r, '.git/index', 20)
  await none(t, r, 'uncommitted')
  r.write('staged.txt', 'only in the index\n'); r.git('add', 'staged.txt'); fs.rmSync(path.join(r.dir, 'staged.txt'))
  touch(r, '.git/index', 20)
  names(await one(t, r, 'uncommitted'), 'staged.txt')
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

test('uncommitted: a folder that is a repository of its own is named as not looked into, once', async t => {
  const r = cloned(t), { env } = fakeHome(t)
  r.git('init', '-q', path.join(r.dir, 'inner')); r.git('-C', path.join(r.dir, 'inner'), 'commit', '-q', '--allow-empty', '-m', 'x')
  r.git('worktree', 'add', '-q', path.join(r.dir, 'linked'), '-b', 'linked')
  const { findings, notChecked } = await look(t, r, 'uncommitted', { env })
  assert.deepEqual([findings, notChecked.map(n => n.kind)], [[], ['not-available']])
  assert.match(notChecked[0].text, /'inner'/); assert.doesNotMatch(notChecked[0].text, /linked/)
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

// ---------------------------------------------------------------- worktrees

// A linked worktree whose HEAD and log were last written `days` ago.
function worktree(r, name, days, { dir = beside(r, name), args = ['-b', name] } = {}) {
  r.git('worktree', 'add', '-q', ...args, dir)
  const record = r.git('-C', dir, 'rev-parse', '--absolute-git-dir')
  for (const file of ['HEAD', 'logs/HEAD']) fs.utimesSync(path.join(record, file), new Date(NOW - days * DAY), new Date(NOW - days * DAY))
  return dir
}

test('worktrees: left over for 14 days, clean and with nothing unpushed', async t => {
  const r = clonedPlain(t).away()
  worktree(r, 'young', 13)
  await none(t, r, 'worktrees')
  const dir = worktree(r, 'free', 31)
  const f = await one(t, r, 'worktrees')
  assert.equal(f.cls, 'convenient')
  assert.match(f.text, /free'/); assert.match(f.text, /31 days/); lacks(f, 'young', path.basename(r.dir) + "'")
  assert.equal(next(f).kind, 'edit')
  assert.equal(next(f).command, `git -C '${r.dir}' worktree remove '${dir}'`)
  // Never the one that is scanned, and never the main one.
  await none(t, r, 'worktrees', { dir })
})

test('worktrees: a folder with quotes in its name does not become two words of a command', async t => {
  const r = clonedPlain(t).away()
  worktree(r, "fr' 'ee", 31, { args: ['-b', 'free'] })
  assert.equal(next(await one(t, r, 'worktrees')).command, undefined)
})

test('worktrees: what is in one keeps it off the list', async t => {
  const faults = {
    'a changed file': (r, dir) => fs.writeFileSync(path.join(dir, 'old.txt'), 'x\n'),
    'an untracked file': (r, dir) => fs.writeFileSync(path.join(dir, 'run.log'), 'x\n'),
    'a hidden change': (r, dir) => { r.git('-C', dir, 'update-index', '--assume-unchanged', 'old.txt'); fs.writeFileSync(path.join(dir, 'old.txt'), 'x\n') },
    'a rebase that is not finished': r => fs.mkdirSync(path.join(r.dir, '.git/worktrees/left/rebase-merge')),
    'an unpushed commit': (r, dir) => { gitAt(r, 20, '-C', dir, 'commit', '-q', '--allow-empty', '-m', 'x'); fs.writeFileSync(path.join(dir, 'n.txt'), 'n\n'); r.git('-C', dir, 'add', '-A'); gitAt(r, 20, '-C', dir, 'commit', '-qm', 'y') },
  }
  for (const [what, fault] of Object.entries(faults)) {
    await t.test(what, async t => {
      const r = cloned(t).away(), dir = worktree(r, 'left', 31)
      await one(t, r, 'worktrees')
      fault(r, dir)
      for (const file of ['HEAD', 'logs/HEAD']) fs.utimesSync(path.join(r.dir, '.git/worktrees/left', file), new Date(NOW - 31 * DAY), new Date(NOW - 31 * DAY))
      await none(t, r, 'worktrees')
    })
  }
  await t.test('a loose commit, without a remote', async t => {
    const r = makeRepo(t, { commit: false }); save(r, 50, { a: '1' })
    const dir = worktree(r, 'left', 31, { args: ['--detach'] })
    await one(t, r, 'worktrees')
    gitAt(r, 20, '-C', dir, 'commit', '-q', '--allow-empty', '-m', 'x')
    for (const file of ['HEAD', 'logs/HEAD']) fs.utimesSync(path.join(r.dir, '.git/worktrees/left', file), new Date(NOW - 31 * DAY), new Date(NOW - 31 * DAY))
    await none(t, r, 'worktrees')
  })
})

test('worktrees: locked, in use (a child process with its cwd there), the main checkout is never listed', async t => {
  const r = clonedPlain(t).away(), locked = worktree(r, 'locked', 31)
  r.git('worktree', 'lock', locked)
  await none(t, r, 'worktrees') // all carry a label
  const free = worktree(r, 'free', 20), busy = worktree(r, 'busy ქ', 25, { args: ['-b', 'busy'] })
  fs.mkdirSync(path.join(busy, 'sub'))
  const child = spawn('sleep', ['60'], { cwd: path.join(busy, 'sub'), stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await new Promise(resolve => child.once('spawn', resolve))
  const { env } = fakeHome(t), f = await one(t, r, 'worktrees', { env })
  assert.match(f.text, /locked' \(31 days, locked\)/); assert.match(f.text, /busy ქ' \(25 days, in use\)/); assert.match(f.text, /free' \(20 days\)/)
  assert.equal(next(f).command, `git -C '${r.dir}' worktree remove '${free}'`)
  assert.equal(f.evidence.length, 1, 'only what the next step covers')
  await none(t, r, 'worktrees', { dir: free, env })
})

test('worktrees: when nobody can say what is in use', async t => {
  const r = cloned(t).away(), { env } = fakeHome(t), bin = tempDir(t)
  worktree(r, 'left', 31)
  fs.writeFileSync(path.join(bin, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const f = await one(t, r, 'worktrees', { env: { ...env, PATH: `${bin}:${env.PATH}` } })
  assert.match(f.text, /not known whether in use/)
  assert.equal(next(f).command, undefined); assert.match(next(f).text, /^look first/)
})

test('worktrees: those of Orca and of Claude Code are not ours to judge', async t => {
  const { env, home } = fakeHome(t), r = cloned(t).away(), elsewhere = path.join(home, 'my spaces')
  worktree(r, 'orca', 31, { dir: path.join(home, 'orca/workspaces/demo/orca') })
  worktree(r, 'claude', 31, { dir: path.join(r.dir, '.claude/worktrees/claude') })
  await none(t, r, 'worktrees', { env })
  worktree(r, 'named', 31, { dir: path.join(elsewhere, 'named') })
  names(await one(t, r, 'worktrees', { env }), '~/my spaces/named')
  for (const place of ['Library/Application Support/orca', '.config/orca']) {
    const file = path.join(home, place, 'profiles/one/orca-data.json')
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ settings: { workspaceDir: elsewhere } }))
    await none(t, r, 'worktrees', { env })
    fs.rmSync(path.join(home, place), { recursive: true })
  }
})

test('worktrees: dead records in one line, and what pruning would lose', async t => {
  const r = clonedPlain(t).away()
  for (const name of ['one', 'two']) fs.rmSync(worktree(r, name, 2), { recursive: true })
  const f = await one(t, r, 'worktrees')
  assert.match(f.text, /2 worktree records/); assert.match(f.text, /one'/)
  assert.equal(next(f).command, `git -C '${r.dir}' worktree prune`)
  // A commit that only such a record holds would be lost with it.
  const loose = worktree(r, 'loose', 2, { args: ['--detach'] })
  fs.writeFileSync(path.join(loose, 'n.txt'), 'n\n'); r.git('-C', loose, 'add', '-A'); gitAt(r, 3, '-C', loose, 'commit', '-qm', 'loose'); fs.rmSync(loose, { recursive: true })
  const g = await one(t, r, 'worktrees')
  assert.equal(next(g).command, undefined); assert.match(next(g).text, /branch/); assert.match(next(g).text, /loose'/)
})

test('worktrees: a dead record on a disk that is not connected', async t => {
  const r = cloned(t).away(), away = worktree(r, 'away', 2)
  fs.writeFileSync(path.join(r.dir, '.git/worktrees/away/gitdir'), '/Volumes/no such disk of ours/away/.git\n'); fs.rmSync(away, { recursive: true })
  await none(t, r, 'worktrees')
  fs.rmSync(worktree(r, 'gone', 2), { recursive: true })
  const f = await one(t, r, 'worktrees')
  lacks(f, 'no such disk'); assert.equal(next(f).command, undefined); assert.match(next(f).text, /connect the disk/)
})

test('what one check began and took along when it ended is begun again', async () => {
  const facts = {}, late = Object.assign(new Error('late'), { code: 'TIMEOUT' }), ctx = left => ({ facts, left: () => left })
  await assert.rejects(shared(ctx(0), 'x', async () => { throw late }))
  assert.equal(await shared(ctx(100), 'x', async () => 'again'), 'again')
  assert.equal(await shared(ctx(100), 'x', async () => 'a third time'), 'again')
})

test('worktrees: a dead record that is locked is left alone; a folder that another repository took over is not pruned', async t => {
  const r = cloned(t).away(), locked = worktree(r, 'locked', 2)
  r.git('worktree', 'lock', locked); fs.rmSync(locked, { recursive: true })
  await none(t, r, 'worktrees')
  const taken = worktree(r, 'taken', 2)
  fs.rmSync(taken, { recursive: true }); r.git('init', '-q', taken)
  const f = await one(t, r, 'worktrees')
  assert.match(f.text, /another repository/)
  assert.equal(next(f).command, undefined, 'git worktree prune would not remove it')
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
