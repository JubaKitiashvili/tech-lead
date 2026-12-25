// tests/doctor/work-stacked.test.mjs
// The check `unpushed`: ordinary branches on branches, of which the upper one was merged, are no unpushed work.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { ago, branch, cloned, gitAt, lines, none, pushMain, save } from './work-fixture.mjs'
import { REWRITE, mergeMain, stack, stackOnMoved } from './stack-fixture.mjs'

test('merged branches on branches stay quiet when main moved on in the same file', async t => {
  const kinds = {
    'edited again': r => save(r, 26, { 'base.txt': REWRITE.replace('rewritten 3\n', 'rewritten again 3\n') }),
    'main merged in, then edited again': r => { mergeMain(r, 27); assert.match(fs.readFileSync(`${r.dir}/base.txt`, 'utf8'), /main went on/); save(r, 26, { 'base.txt': fs.readFileSync(`${r.dir}/base.txt`, 'utf8').replace('rewritten 3\n', 'rewritten again 3\n') }) },
    'main merged in after the edit': r => { save(r, 27, { 'base.txt': REWRITE.replace('rewritten 3\n', 'rewritten again 3\n') }); mergeMain(r, 26) },
    'taken back, and then not after all': r => { r.git('checkout', 'main', '--', 'base.txt'); r.commit('no', { date: ago(27) }); r.git('checkout', 'feature', '--', 'base.txt'); save(r, 26, { 'good.js': 'good\n' }) },
    'renamed and edited': r => { r.git('mv', 'base.txt', 'better.txt'); save(r, 26, { 'better.txt': REWRITE.replace('rewritten 3\n', 'rewritten again 3\n') }) },
  }
  for (const [what, build] of Object.entries(kinds)) await t.test(what, async t => none(t, stackOnMoved(t, build).away(), 'unpushed'))
  await t.test('the same line edited again', async t => {
    const r = stackOnMoved(t, r => { mergeMain(r, 27); save(r, 26, { 'base.txt': lines(60, { 5: 'second', 40: 'main went on' }) }) }, { feature: { 'base.txt': lines(60, { 5: 'first' }) } })
    await none(t, r.away(), 'unpushed')
  })
  await t.test('a line of its own edited, where nothing else was changed', async t => {
    const more = text => `${lines(60)}${text}\n`
    await none(t, stackOnMoved(t, r => save(r, 26, { 'base.txt': more('an extra idea, better') }), { feature: { 'base.txt': more('an extra idea') } }).away(), 'unpushed')
  })
  await t.test('main merged in after the same line was edited again', async t => {
    await none(t, stackOnMoved(t, r => { save(r, 27, { 'base.txt': lines(60, { 5: 'second' }) }); mergeMain(r, 26) }, { feature: { 'base.txt': lines(60, { 5: 'first' }) } }).away(), 'unpushed')
  })
  await t.test('lines that the lower one only deleted', async t => {
    const fewer = lines(60).split('\n').slice(20).join('\n')
    await none(t, stackOnMoved(t, r => save(r, 26, { 'base.txt': lines(60, { 50: 'an edit' }) }), { feature: { 'base.txt': fewer }, main: { 'x.txt': 'x\n' } }).away(), 'unpushed')
  })
  await t.test('lines that the lower one only deleted, back after a conflict', async t => {
    const fewer = lines(60).split('\n').slice(20).join('\n')
    await none(t, stackOnMoved(t, r => { assert.throws(() => mergeMain(r, 26)); save(r, 26, { 'base.txt': lines(60, { 5: 'main', 50: 'an edit' }) }) }, { feature: { 'base.txt': fewer }, main: { 'base.txt': lines(60, { 5: 'main' }) } }).away(), 'unpushed')
  })
  await t.test('copied, edited there, and the first one deleted', async t => {
    await none(t, stackOnMoved(t, r => {
      save(r, 27, { 'better.txt': REWRITE }); r.git('rm', '-q', 'base.txt'); save(r, 26, { 'better.txt': REWRITE.replace('rewritten 3\n', 'rewritten again 3\n') })
    }, { main: { 'x.txt': 'x\n' } }).away(), 'unpushed')
  })
  await t.test('the whole stack a second time, as after a rebase', async t => {
    const first = { 'base.txt': REWRITE }, second = { 'base.txt': REWRITE.replace('rewritten 3\n', 'rewritten again 3\n') }, r = branch(cloned(t), 'feature', [[30, first]])
    branch(r, 'clean', [[29, second]], 'feature'); branch(r, 'feature2', [[27, { ...first, 'x.txt': 'x\n' }]]); branch(r, 'clean2', [[26, { ...second, 'x.txt': 'y\n' }]], 'feature2')
    save(r, 20, { ...second, 'x.txt': 'y\n' }); pushMain(r)
    await none(t, r.away(), 'unpushed')
  })
  await t.test('a file that the lower one had put back itself', async t => {
    const r = branch(cloned(t), 'feature', [[31, { 'base.txt': REWRITE, 'a.js': 'a\n' }], [30, { 'base.txt': lines(60) }]])
    r.git('checkout', '-q', '-b', 'clean', 'feature'); save(r, 26, { 'base.txt': lines(60, { 9: 'new' }) }); r.git('checkout', '-q', 'main')
    r.git('merge', '-q', '--squash', 'clean'); r.commit('clean (#1)', { date: ago(20) }); save(r, 19, { 'base.txt': lines(60, { 9: 'newer' }) }); pushMain(r)
    r.git('checkout', '-q', 'clean'); r.git('rm', '-q', 'base.txt'); save(r, 18, { 'a.js': 'a\n' }); r.git('checkout', '-q', 'main')
    await none(t, r.away(), 'unpushed')
  })
  await t.test('merged, edited again and merged again', async t => {
    const r = stackOnMoved(t, r => save(r, 26, { 'base.txt': lines(60, { 5: 'second' }) }), { feature: { 'base.txt': lines(60, { 5: 'first' }) }, main: { 'x.txt': 'x\n' } })
    r.git('checkout', '-q', 'clean'); save(r, 15, { 'base.txt': lines(60, { 5: 'third' }) }); r.git('checkout', '-q', 'main'); save(r, 10, { 'base.txt': lines(60, { 5: 'third' }) }); pushMain(r)
    await none(t, r.away(), 'unpushed')
  })
})

test('ordinary merged branches on branches are no unpushed work', async t => {
  const long = lines(60, { 7: 'a file of its own' })
  const kinds = {
    'one goes on with the work of the other': [{ 'a.js': 'one\n', 'base.txt': lines(60, { 5: 'one' }) }, { 'a.js': 'two\n', 'base.txt': lines(60, { 5: 'two' }) }],
    'a file got another name': [{ 'a.js': long }, { 'a.js': null, 'b.js': long }],
    'a picture of its own, drawn again': [{ 'a.png': `\0PNG${'1'.repeat(200)}` }, { 'a.png': '\0PNG2' }],
    'what it dropped is on the remote': [{ 'a.js': 'x\n', 'good.js': 'good\n' }, { 'a.js': null }],
  }
  for (const [what, [feature, clean]] of Object.entries(kinds)) {
    await t.test(what, async t => {
      const r = stack(t, feature, clean)
      if (what.startsWith('what it dropped')) { save(r, 10, { 'kept/else.js': 'x\n' }); pushMain(r) }
      await none(t, r.away(), 'unpushed')
    })
  }
  await t.test('the lower one was merged by itself, the upper one by rebase', async t => {
    const r = cloned(t)
    branch(r, 'feature', [[30, { 'base.txt': lines(60, { 5: 'try' }) }]]); r.git('checkout', '-q', '-b', 'clean', 'feature'); save(r, 29, { 'base.txt': lines(60), 'good.js': 'good\n' }); r.git('checkout', '-q', 'main')
    save(r, 25, { 'base.txt': lines(60, { 40: 'main' }) }); gitAt(r, 20, 'cherry-pick', 'clean~1', 'clean'); pushMain(r)
    await none(t, r.away(), 'unpushed')
  })
  await t.test('both were squashed one after the other on a main that moved', async t => {
    const r = cloned(t)
    branch(r, 'feature', [[30, { 'base.txt': lines(60, { 5: 'try' }) }]]); r.git('checkout', '-q', '-b', 'clean', 'feature'); save(r, 29, { 'base.txt': lines(60), 'good.js': 'good\n' }); r.git('checkout', '-q', 'main')
    save(r, 25, { 'base.txt': lines(60, { 40: 'main' }) }); save(r, 24, { 'base.txt': lines(60, { 5: 'try', 40: 'main' }) }); save(r, 20, { 'base.txt': lines(60, { 40: 'main' }), 'good.js': 'good\n' }); pushMain(r)
    await none(t, r.away(), 'unpushed')
  })
})
