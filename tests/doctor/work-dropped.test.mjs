// tests/doctor/work-dropped.test.mjs
// The check `unpushed`: a branch below a merged one is reported when that one did not build on its work.
import test from 'node:test'
import assert from 'node:assert/strict'
import { beside } from './fixture.mjs'
import { ago, branch, cloned, gitAt, lacks, lines, losesNothing, names, none, one, pushMain, save } from './work-fixture.mjs'
import { REWRITE, mergeMain, stack, stackOnMoved } from './stack-fixture.mjs'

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
    save(r, 15, { 'try.js': 'second\n' }); pushMain(r)
    await none(t, r.away(), 'unpushed')
  })
})

test('a branch below a merged one is reported when that one took the version of main', async t => {
  const kinds = {
    'by a checkout': r => { r.git('checkout', 'main', '--', 'base.txt'); save(r, 26, { 'good.js': 'good\n' }) },
    'by a checkout, with an edit in the same commit': r => save(r, 26, { 'base.txt': lines(60, { 40: 'main went on', 50: 'an edit' }), 'good.js': 'good\n' }),
    'by the side it took in a merge': r => { save(r, 27, { 'good.js': 'good\n' }); mergeMain(r, 26, ['-X', 'theirs']); if (r.git('rev-parse', 'HEAD:base.txt') !== r.git('rev-parse', 'main:base.txt')) { r.git('checkout', 'main', '--', 'base.txt'); gitAt(r, 26, 'commit', '-q', '--amend', '--no-edit') } },
    'by a merge that keeps nothing of the branch': r => { r.git('checkout', '-q', '-B', 'clean', 'main'); save(r, 27, { 'good.js': 'good\n' }); gitAt(r, 26, 'merge', '-q', '--no-edit', '-s', 'ours', 'feature') },
    'and went on with it': r => { r.git('checkout', 'main', '--', 'base.txt'); r.commit('theirs', { date: ago(26) }); save(r, 25, { 'base.txt': lines(60, { 40: 'main went on', 50: 'an edit' }) }) },
  }
  for (const [what, build] of Object.entries(kinds)) {
    await t.test(what, async t => {
      const f = await one(t, stackOnMoved(t, build).away(), 'unpushed')
      names(f, 'feature', 'base.txt'); lacks(f, "'clean'")
    })
  }
  await t.test('a version that main got after the branch had gone on, with an edit in the same commit', async t => {
    const r = branch(cloned(t), 'feature', [[30, { 'base.txt': lines(60, { 5: 'try' }) }]])
    r.git('checkout', '-q', '-b', 'clean', 'feature'); save(r, 29, { 'base.txt': lines(60, { 5: 'try more' }) }); r.git('checkout', '-q', 'main')
    save(r, 28, { 'base.txt': lines(60, { 5: 'main' }) }); pushMain(r)
    r.git('checkout', '-q', 'clean'); save(r, 26, { 'base.txt': lines(60, { 5: 'main', 50: 'an edit' }), 'good.js': 'good\n' }); r.git('checkout', '-q', 'main')
    r.git('checkout', 'clean', '--', '.'); r.commit('clean (#1)', { date: ago(20) }); pushMain(r)
    names(await one(t, r.away(), 'unpushed'), 'feature', 'base.txt')
  })
  await t.test('by a checkout, with an edit of the very line that the branch had changed', async t => {
    const r = stackOnMoved(t, r => save(r, 26, { 'base.txt': lines(60, { 5: 'another idea', 40: 'main went on' }), 'good.js': 'good\n' }), { feature: { 'base.txt': lines(60, { 5: 'try' }) } })
    names(await one(t, r.away(), 'unpushed'), 'feature', 'base.txt')
  })
  await t.test('of a file that the branch had renamed, with an edit', async t => {
    const r = cloned(t); r.git('checkout', '-q', '-b', 'feature'); r.git('mv', 'base.txt', 'better.txt'); r.commit('rename', { date: ago(31) })
    save(r, 30, { 'better.txt': lines(60, { 5: 'try' }) }); r.git('checkout', '-q', 'main'); save(r, 28, { 'base.txt': lines(60, { 5: 'main' }) }); pushMain(r)
    r.git('checkout', '-q', '-b', 'clean', 'feature'); assert.throws(() => mergeMain(r, 26))
    save(r, 26, { 'better.txt': lines(60, { 5: 'main', 50: 'an edit' }) }); r.git('checkout', '-q', 'main')
    r.git('rm', '-q', 'base.txt'); r.git('checkout', 'clean', '--', '.'); r.commit('clean (#1)', { date: ago(20) }); pushMain(r)
    names(await one(t, r.away(), 'unpushed'), 'feature', 'better.txt')
  })
  await t.test('in a conflict on the same line, with an edit beside it', async t => {
    const r = stackOnMoved(t, r => {
      assert.throws(() => mergeMain(r, 26)); save(r, 26, { 'base.txt': lines(60, { 5: 'main', 50: 'an edit' }), 'good.js': 'good\n' })
    }, { feature: { 'base.txt': lines(60, { 5: 'try' }) }, main: { 'base.txt': lines(60, { 5: 'main' }) } })
    names(await one(t, r.away(), 'unpushed'), 'feature', 'base.txt')
  })
  await t.test('an earlier version of the branch itself', async t => {
    const r = branch(cloned(t), 'feature', [[31, { 'base.txt': REWRITE }], [30, { 'base.txt': REWRITE.replace('line 59', 'the last idea') }]])
    r.git('checkout', '-q', '-b', 'clean', 'feature'); save(r, 26, { 'base.txt': REWRITE, 'good.js': 'good\n' }); r.git('checkout', '-q', 'main')
    r.git('merge', '-q', '--squash', 'clean'); r.commit('clean (#1)', { date: ago(20) }); pushMain(r)
    names(await one(t, r.away(), 'unpushed'), 'feature', 'base.txt')
  })
  await t.test('an earlier version of the branch itself, which had come back to its first idea', async t => {
    const less = REWRITE, more = REWRITE.replace('line 59', 'the best idea'), r = branch(cloned(t), 'feature', [[32, { 'base.txt': more }], [31, { 'base.txt': less }], [30, { 'base.txt': more }]])
    r.git('checkout', '-q', '-b', 'clean', 'feature'); save(r, 26, { 'base.txt': less, 'good.js': 'good\n' }); r.git('checkout', '-q', 'main')
    r.git('merge', '-q', '--squash', 'clean'); r.commit('clean (#1)', { date: ago(20) }); pushMain(r)
    names(await one(t, r.away(), 'unpushed'), 'feature', 'base.txt')
  })
  await t.test('a new file with the old content', async t => {
    const r = stackOnMoved(t, r => { r.git('rm', '-q', 'base.txt'); save(r, 26, { 'better.txt': lines(60) }) }, { feature: { 'base.txt': lines(60, { 5: 'try' }) }, main: { 'x.txt': 'x\n' } })
    names(await one(t, r.away(), 'unpushed'), 'feature', 'base.txt')
  })
  await t.test('of a file that both had given the same new name', async t => {
    const r = cloned(t), to = (day, n, text) => { r.git('mv', 'base.txt', 'better.txt'); save(r, day, { 'better.txt': lines(60, { [n]: text }) }) }
    branch(r, 'feature', [[30, { 'base.txt': lines(60, { 5: 'try' }) }]]); to(28, 5, 'main'); pushMain(r)
    r.git('checkout', '-q', '-b', 'clean', 'feature'); r.git('rm', '-q', 'base.txt'); r.git('checkout', 'main', '--', 'better.txt'); save(r, 26, { 'good.js': 'good\n' }); r.git('checkout', '-q', 'main')
    save(r, 20, { 'good.js': 'good\n' }); pushMain(r)
    names(await one(t, r.away(), 'unpushed'), 'feature', 'base.txt')
  })
  await t.test('the side of another branch that is only here, in a conflict, with an edit', async t => {
    const r = branch(branch(cloned(t), 'feature', [[30, { 'base.txt': lines(60, { 5: 'try' }) }]]), 'other', [[29, { 'base.txt': lines(60, { 5: 'of the other' }) }]])
    r.git('checkout', '-q', '-b', 'clean', 'feature'); assert.throws(() => r.git('merge', 'other')); save(r, 26, { 'base.txt': lines(60, { 5: 'of the other', 50: 'an edit' }) }); r.git('checkout', '-q', 'main')
    r.git('merge', '-q', '--squash', 'clean'); r.commit('clean (#1)', { date: ago(20) }); pushMain(r)
    assert.match((await one(t, r.away(), 'unpushed')).text, /'feature' \(1 commit, only there: 'base\.txt'\)/)
  })
  await t.test('the version of another branch that is only here', async t => {
    const r = branch(cloned(t), 'other', [[31, { 'base.txt': REWRITE.replace('line 59', 'of the other') }]])
    branch(r, 'feature', [[30, { 'base.txt': REWRITE.replace('line 59', 'of the feature') }]])
    r.git('checkout', '-q', '-b', 'clean', 'feature'); r.git('checkout', 'other', '--', 'base.txt'); save(r, 26, { 'good.js': 'good\n' }); r.git('checkout', '-q', 'main')
    r.git('merge', '-q', '--squash', 'clean'); r.commit('clean (#1)', { date: ago(20) }); pushMain(r)
    names(await one(t, r.away(), 'unpushed'), 'feature', 'base.txt')
  })
  await t.test('a picture', async t => {
    // Nobody can read out of the bytes whether the second one was made from the first.
    const picture = n => `\0PNG${String(n).repeat(200)}`
    const r = stackOnMoved(t, r => save(r, 26, { 'logo.png': picture(3) }), { base: { 'base.txt': lines(60), 'logo.png': picture(0) }, feature: { 'logo.png': picture(1) }, main: { 'logo.png': picture(2) } })
    names(await one(t, r.away(), 'unpushed'), 'feature', 'logo.png')
  })
})

test('a rename that cannot be told from a new file names the file', async t => {
  const own = lines(30, { 3: 'mine' })
  const quiet = stack(t, { 'a.js': own }, { 'a.js': null, 'b.js': own.replace('line 9\n', 'nine\n') })
  await none(t, quiet.away(), 'unpushed')
  const other = stack(t, { 'a.js': own }, { 'a.js': null, 'b.js': 'something else\n' })
  const f = await one(t, other.away(), 'unpushed')
  names(f, 'feature', 'a.js'); assert.match(f.text, /only there: 'a\.js'/)
})
