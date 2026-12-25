// tests/doctor/work-merged.test.mjs
// The check `unpushed`: is the work of a branch on the remote all the same, because it was merged by squash
// or rebase?
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { beside, treeHash } from './fixture.mjs'
import { ago, branch, cloned, gitAt, lines, names, none, one, save } from './work-fixture.mjs'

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
