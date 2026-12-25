// tests/doctor/work-merged.test.mjs
// The check `unpushed`: is the work of a branch on the remote all the same, because it was merged by squash
// or rebase?
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { beside, treeHash } from './fixture.mjs'
import { ago, branch, cloned, gitAt, lacks, lines, losesNothing, names, none, one, save, worktree } from './work-fixture.mjs'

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

test('main merged into the branch, then all of it squashed on a main that moved on', async t => {
  for (const how of ['clean', 'with a resolution made by hand']) {
    await t.test(how, async t => {
      const r = branch(cloned(t), 'work', [[30, { 'base.txt': lines(60, { 5: 'work' }) }]]), isClean = how === 'clean'
      save(r, 28, { 'base.txt': lines(60, isClean ? { 40: 'main' } : { 5: 'main' }) }); r.git('push', '-q', 'origin', 'main')
      r.git('checkout', '-q', 'work')
      if (isClean) gitAt(r, 27, 'merge', '-q', '-m', 'main into work', 'main')
      else { assert.throws(() => r.git('merge', 'main')); save(r, 27, { 'base.txt': lines(60, { 5: 'both, by hand' }) }) }
      r.git('checkout', '-q', 'main')
      save(r, 26, { 'base.txt': lines(60, isClean ? { 40: 'main', 50: 'main again' } : { 5: 'main', 50: 'main again' }) })
      r.git('merge', '-q', '--squash', 'work'); r.commit('squashed', { date: ago(20) }); r.git('push', '-q', 'origin', 'main')
      await none(t, r.away(), 'unpushed')
    })
  }
})

// ---------------------------------------------------------------- branches on branches

// `feature`, and `clean` on top of it, which was squash-merged.
function stack(t, feature, clean, { base } = {}) {
  const r = cloned(t, base)
  branch(r, 'feature', [[30, feature]]); r.git('checkout', '-q', '-b', 'clean', 'feature')
  for (const [file, text] of Object.entries(clean)) if (text === null) r.git('rm', '-q', file); else r.write(file, text)
  r.commit('clean', { date: ago(29) }); r.git('checkout', '-q', 'main')
  r.git('merge', '-q', '--squash', 'clean'); r.commit('clean (#1)', { date: ago(20) }); r.git('push', '-q', 'origin', 'main')
  return r
}

test('a branch below a merged one is reported when that one dropped a part of it', async t => {
  await t.test('a file that is gone', async t => {
    const r = stack(t, { 'experiment.js': 'only here\n', 'good.js': 'good\n' }, { 'experiment.js': null })
    const f = await one(t, r.away(), 'unpushed')
    names(f, 'feature'); lacks(f, 'clean'); assert.match(f.text, /^1 branch .* 30 days ago/)
    losesNothing(r, f, { onRemote: true })
    await none(t, r.away(), 'unpushed')
  })
  await t.test('a change that was taken back', async t => {
    const r = stack(t, { 'base.txt': lines(60, { 5: 'try' }), 'good.js': 'good\n' }, { 'base.txt': lines(60) })
    names(await one(t, r.away(), 'unpushed'), 'feature')
  })
  await t.test('a detached worktree there', async t => {
    const r = stack(t, { 'experiment.js': 'only here\n', 'good.js': 'good\n' }, { 'experiment.js': null })
    r.git('worktree', 'add', '-q', '--detach', beside(r, 'side'), 'feature'); r.git('branch', '-q', '-D', 'feature')
    assert.match((await one(t, r.away(), 'unpushed')).text, /^1 worktree without a branch holds/)
  })
  await t.test('below two merged ones, of which one still has it', async t => {
    const r = stack(t, { 'try.js': 'first\n', 'good.js': 'good\n' }, { 'try.js': null })
    r.git('checkout', '-q', 'feature'); r.git('checkout', '-q', '-b', 'later'); save(r, 28, { 'try.js': 'second\n' }); r.git('checkout', '-q', 'main')
    save(r, 15, { 'try.js': 'second\n' }); r.git('push', '-q', 'origin', 'main')
    await none(t, r.away(), 'unpushed')
  })
})

test('ordinary merged branches on branches are no unpushed work', async t => {
  const long = lines(60, { 7: 'a file of its own' })
  const kinds = {
    'one goes on with the work of the other': [{ 'a.js': 'one\n', 'base.txt': lines(60, { 5: 'one' }) }, { 'a.js': 'two\n', 'base.txt': lines(60, { 5: 'two' }) }],
    'a file got another name': [{ 'a.js': long }, { 'a.js': null, 'b.js': long }],
    'what it dropped is on the remote': [{ 'a.js': 'x\n', 'good.js': 'good\n' }, { 'a.js': null }],
  }
  for (const [what, [feature, clean]] of Object.entries(kinds)) {
    await t.test(what, async t => {
      const r = stack(t, feature, clean)
      if (what.startsWith('what it dropped')) { save(r, 10, { 'kept/else.js': 'x\n' }); r.git('push', '-q', 'origin', 'main') }
      await none(t, r.away(), 'unpushed')
    })
  }
  await t.test('the lower one was merged by itself, the upper one by rebase', async t => {
    const r = cloned(t)
    branch(r, 'feature', [[30, { 'base.txt': lines(60, { 5: 'try' }) }]]); r.git('checkout', '-q', '-b', 'clean', 'feature'); save(r, 29, { 'base.txt': lines(60), 'good.js': 'good\n' }); r.git('checkout', '-q', 'main')
    save(r, 25, { 'base.txt': lines(60, { 40: 'main' }) }); gitAt(r, 20, 'cherry-pick', 'clean~1', 'clean'); r.git('push', '-q', 'origin', 'main')
    await none(t, r.away(), 'unpushed')
  })
  await t.test('both were squashed one after the other on a main that moved', async t => {
    const r = cloned(t)
    branch(r, 'feature', [[30, { 'base.txt': lines(60, { 5: 'try' }) }]]); r.git('checkout', '-q', '-b', 'clean', 'feature'); save(r, 29, { 'base.txt': lines(60), 'good.js': 'good\n' }); r.git('checkout', '-q', 'main')
    save(r, 25, { 'base.txt': lines(60, { 40: 'main' }) }); save(r, 24, { 'base.txt': lines(60, { 5: 'try', 40: 'main' }) }); save(r, 20, { 'base.txt': lines(60, { 40: 'main' }), 'good.js': 'good\n' }); r.git('push', '-q', 'origin', 'main')
    await none(t, r.away(), 'unpushed')
  })
})

test('more merged branches than are compared one by one', async t => {
  // 40 that git can settle all at once, and an older one that needs a comparison of its own.
  const r = cloned(t)
  for (let i = 0; i < 40; i++) branch(r, `b${i}`, [[30 + i % 9, { [`f${i}.txt`]: `${i}\n` }]])
  branch(r, 'work', [[60, { 'base.txt': lines(60, { 5: 'work' }) }]]); branch(r, 'open', [[70, { 'open.txt': 'x\n' }]])
  save(r, 25, { ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}.txt`, `${i}\n`])), 'base.txt': lines(60, { 40: 'main' }) })
  r.git('merge', '-q', '--squash', 'work'); r.commit('work (#1)', { date: ago(20) }); r.git('push', '-q', 'origin', 'main')
  const f = await one(t, r.away(), 'unpushed')
  names(f, 'open'); assert.match(f.text, /^1 branch holds/)
})

test('a branch that took its own work back holds none', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'try.txt': 'x\n' }]])
  r.git('checkout', '-q', 'work'); r.git('rm', '-q', 'try.txt'); r.commit('no', { date: ago(29) }); r.git('checkout', '-q', 'main')
  await none(t, r.away(), 'unpushed')
})

test('still reported: never merged, commits after the merge, a resolution made by hand, half of a rebase', async t => {
  const open = async (t, r, name = 'work') => { r.git('checkout', '-q', 'main'); r.away(); names(await one(t, r, 'unpushed'), name) }
  await t.test('never merged', t => open(t, branch(cloned(t), 'work', [[30, { 'src/app/x.txt': 'x\n' }]])))
  await t.test('two branches, one on the other', t => open(t, branch(branch(cloned(t), 'below', [[30, { 'x.txt': 'x\n', 'y.txt': 'y\n' }]]), 'work', [[29, { 'x.txt': 'z\n' }]], 'below')))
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
  await t.test('main merged into the branch with a resolution by hand, which was not merged', async t => {
    // main has the change of the branch, without what the owner made of both.
    const r = branch(cloned(t), 'work', [[30, { 'base.txt': lines(60, { 5: 'work', 20: 'more work' }) }]])
    save(r, 28, { 'base.txt': lines(60, { 5: 'main' }) }); r.git('push', '-q', 'origin', 'main')
    r.git('checkout', '-q', 'work'); assert.throws(() => r.git('merge', 'main')); save(r, 27, { 'base.txt': lines(60, { 5: 'both, by hand', 20: 'more work' }) }); r.git('checkout', '-q', 'main')
    save(r, 26, { 'base.txt': lines(60, { 5: 'main', 20: 'more work' }) }); save(r, 25, { 'base.txt': lines(60, { 5: 'main', 20: 'more work', 50: 'main again' }) }); r.git('push', '-q', 'origin', 'main')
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
