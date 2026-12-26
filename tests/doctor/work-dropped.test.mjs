// tests/doctor/work-dropped.test.mjs
// The check `unpushed`: a branch below a merged one is reported when that one dropped a part of its work.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { beside } from './fixture.mjs'
import { REWRITE, stack } from './stack-fixture.mjs'
import { cloned, gitAt, lacks, lines, look, losesNothing, names, none, one, pushMain, rest, save, worktree } from './work-fixture.mjs'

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
  const LONG = lines(200, { 3: 'an experiment' })
  for (const [what, left] of Object.entries({ 'a file of its own that was emptied': '', 'a file of its own of which one line is left': 'line 1\n' })) {
    await t.test(what, async t => {
      const r = stack(t, { 'experiment.js': LONG, 'good.js': 'good\n' }, { 'experiment.js': left })
      worktree(r, 'left', 31, { args: ['--detach'] }); r.git('-C', beside(r, 'left'), 'checkout', '-q', 'feature'); rest(r, beside(r, 'left'))
      const { findings } = await look(t, r.away(), ['unpushed', 'worktrees'])
      assert.deepEqual(findings.map(f => f.check), ['unpushed']); names(findings[0], 'feature', 'experiment.js')
    })
  }
  // The lines of before are gone too, as the lower branch wanted; that does not make up for the rest of the file.
  const CHANGED = { 'one line of it': lines(60, { 5: 'try' }), 'half of it': REWRITE }
  for (const [what, mine] of Object.entries(CHANGED)) {
    for (const [how, left] of Object.entries({ emptied: '', 'cut down to one line': 'line 1\n' })) {
      await t.test(`a file of before, changed (${what}) and then ${how}`, async t => {
        names(await one(t, stack(t, { 'base.txt': mine, 'good.js': 'good\n' }, { 'base.txt': left }).away(), 'unpushed'), 'feature', 'base.txt')
      })
    }
  }
  await t.test('but not when only lines that others had were cut', async t => {
    await none(t, stack(t, { 'base.txt': lines(60, { 5: 'try' }) }, { 'base.txt': 'line 1\ntry\n' }).away(), 'unpushed')
  })
  await t.test('a long change of which one line is left', async t => {
    const r = stack(t, { 'base.txt': lines(60, Object.fromEntries(Array.from({ length: 50 }, (_, i) => [i, `rewritten ${i}`]))) }, { 'base.txt': lines(60, { 7: 'rewritten 7' }) })
    names(await one(t, r.away(), 'unpushed'), 'feature', 'base.txt')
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

test('a branch below a merged one is not compared when a version cannot be read, and never called there', async t => {
  const big = n => `line ${n}\n`.repeat(600000), picture = n => `\0PNG${String(n).repeat(200)}`
  const kinds = {
    'a picture, emptied': [picture(1), ''], 'a picture, drawn again': [picture(1), picture(2)], 'too big': [big(1), big(2)],
    'an empty file that was filled': ['', 'x\n'], 'a version that is not here': ['mine\n', 'mine, and more\n'],
  }
  for (const [what, [mine, after]] of Object.entries(kinds)) {
    await t.test(what, async t => {
      const r = stack(t, { 'a.dat': mine, 'good.js': 'good\n' }, { 'a.dat': after })
      if (what.endsWith('not here')) { const oid = r.git('rev-parse', 'feature:a.dat'); fs.rmSync(path.join(r.dir, '.git/objects', oid.slice(0, 2), oid.slice(2)), { force: true }) }
      const { findings, notChecked } = await look(t, r.away(), 'unpushed')
      assert.deepEqual([findings, notChecked.map(n => n.reason)], [[], ['not-compared']]); assert.match(notChecked[0].text, /'feature'$/)
    })
  }
})

test('a rename that cannot be told from a new file names the file', async t => {
  const own = lines(30, { 3: 'mine' })
  const quiet = stack(t, { 'a.js': own }, { 'a.js': null, 'b.js': own.replace('line 9\n', 'nine\n') })
  await none(t, quiet.away(), 'unpushed')
  const other = stack(t, { 'a.js': own }, { 'a.js': null, 'b.js': 'something else\n' })
  const f = await one(t, other.away(), 'unpushed')
  names(f, 'feature', 'a.js'); assert.match(f.text, /only there: 'a\.js'/)
  // What two files share at their top is no work.
  const marks = { slashes: n => `// licence ${n}`, hashes: n => `# licence ${n}`, block: n => (n % 10 === 0 ? '/*' : n % 10 === 9 ? ' */' : ` * licence ${n}`), html: n => (n === 0 ? '<!-- licence' : n === 19 ? '-->' : `licence ${n}`) }
  // Behind what has to stand first in such a file.
  const FIRST = { php: ['<?php', 'slashes'], strict: ["'use strict'", 'slashes'], doctype: ['<!DOCTYPE html>', 'html'], docstring: ['"""What it does,\nand how.\n"""', 'hashes'], oneline: ["'''What it does.'''", 'hashes'] }
  for (const [kind, [first, mark]] of Object.entries(FIRST)) marks[kind] = n => (n === 0 ? `${first}\n` : '') + marks[mark](n)
  const top = mark => `${Array.from({ length: 20 }, (_, n) => mark(n)).join('\n')}\n\n`, body = name => Array.from({ length: 15 }, (_, n) => `${name}(${n})\n`).join('')
  const files = (name, own) => Object.fromEntries(Object.entries(marks).map(([kind, mark]) => [`${kind}/${name}`, own === null ? null : top(mark) + own(kind)]))
  const shared = stack(t, files('a.js', kind => body(`mine_${kind}`)), { ...files('a.js', null), ...files('b.js', kind => body(`other_${kind}`)) })
  assert.match((await one(t, shared.away(), 'unpushed')).text, /only there: '[a-z]+\/a\.js' and 8 more/)
  const same = stack(t, files('a.js', kind => body(`mine_${kind}`)), { ...files('a.js', null), ...files('b.js', kind => body(`mine_${kind}`).replace('(3)', '(three)')) })
  await none(t, same.away(), 'unpushed')
  // It is no work that is left either, unless a file has nothing else.
  const emptied = stack(t, { 'a.js': top(marks.slashes) + body('mine') }, { 'a.js': top(marks.slashes) })
  names(await one(t, emptied.away(), 'unpushed'), 'feature', 'a.js')
  const notes = top(marks.hashes)
  await none(t, stack(t, { 'a.sh': notes }, { 'a.sh': null, 'b.sh': notes.replace('licence 3\n', 'licence three\n') }).away(), 'unpushed')
})

test('the pointer of a submodule in a branch below a merged one', async t => {
  const link = (r, day, n) => { r.git('update-index', '--add', '--cacheinfo', `160000,${String(n).repeat(40)},sub`); gitAt(r, day, 'commit', '-qm', `sub ${n}`) }
  const build = (last, isMoved) => {
    const r = cloned(t); link(r, 30.5, 1); pushMain(r)
    r.git('checkout', '-q', '-b', 'feature'); link(r, 30, 2); r.git('checkout', '-q', 'main')
    if (isMoved) { link(r, 28, 3); pushMain(r) }
    r.git('checkout', '-q', '-b', 'clean', 'feature'); link(r, 26, last); r.write('good.js', 'good\n'); r.git('add', 'good.js'); gitAt(r, 25, 'commit', '-qm', 'good'); r.git('checkout', '-q', 'main')
    r.git('read-tree', 'clean'); gitAt(r, 20, 'commit', '-qm', 'clean (#1)'); pushMain(r)
    return r.away()
  }
  await none(t, build(4, false), 'unpushed')
  names(await one(t, build(1, false), 'unpushed'), 'feature', 'sub')
  names(await one(t, build(3, true), 'unpushed'), 'feature', 'sub')
})

test('a submodule that moved on is not hidden by the rest of its commit', async t => {
  const r = cloned(t), gitlink = oid => ['update-index', '--add', '--cacheinfo', `160000,${oid},sub`]
  r.git(...gitlink('1'.repeat(40))); r.write('.gitmodules', '[submodule "sub"]\n\tpath = sub\n\turl = ../sub\n\tignore = all\n')
  r.git('add', '.gitmodules'); gitAt(r, 90, 'commit', '-qm', 'sub'); pushMain(r)
  r.git('checkout', '-q', '-b', 'work'); r.git(...gitlink('2'.repeat(40))); r.write('base.txt', lines(60, { 5: 'work' }))
  r.git('add', 'base.txt'); gitAt(r, 30, 'commit', '-qm', 'both'); r.git('checkout', '-q', 'main')
  save(r, 25, { 'base.txt': lines(60, { 40: 'main' }) })
  r.git(...gitlink('1'.repeat(40))); r.write('base.txt', lines(60, { 5: 'work', 40: 'main' })); r.git('add', 'base.txt'); gitAt(r, 20, 'commit', '-qm', 'only the file')
  pushMain(r); r.away()
  names(await one(t, r, 'unpushed'), 'work')
})

test('a licence that two files share is no work, whatever stands above it in one of them or in both', async t => {
  const licence = Array.from({ length: 16 }, (_, n) => `// licence ${n}\n`).join(''), code = name => Array.from({ length: 10 }, (_, n) => `${name}(${n})\n`).join('')
  const ABOVE = { import: "import x from 'x'\n", package: 'package a.b;\n', 'a BOM': '\ufeff', xml: '<?xml version="1.0"?>\n', declare: '<?php\ndeclare(strict_types=1);\n' }
  for (const [what, above] of Object.entries(ABOVE)) {
    for (const [where, a, b] of [['the new one', '', above], ['the old one', above, ''], ['both', above, above]]) {
      await t.test(`${what} in ${where}`, async t => {
        const r = stack(t, { 'a.x': a + licence + code('mine') }, { 'a.x': null, 'b.x': b + licence + code('other') })
        names(await one(t, r.away(), 'unpushed'), 'feature', 'a.x')
      })
    }
    await t.test(`${what} was put above it in a rename`, async t => none(t, stack(t, { 'a.x': licence + code('mine') }, { 'a.x': null, 'b.x': above + licence + code('mine') }).away(), 'unpushed'))
  }
})

test('a comment at the top that only the lower branch has is work like any other', async t => {
  const text = Array.from({ length: 30 }, (_, n) => `// how it works, part ${n}\n`).join(''), code = Array.from({ length: 10 }, (_, n) => `step(${n})\n`).join('')
  for (const [what, clean] of Object.entries({ 'lost in a rename': { 'a.js': null, 'b.js': code }, 'taken out of the file': { 'a.js': code } })) {
    await t.test(what, async t => names(await one(t, stack(t, { 'a.js': text + code, 'good.js': 'good\n' }, clean).away(), 'unpushed'), 'feature', 'a.js'))
  }
  await t.test('and still there in a rename', async t => none(t, stack(t, { 'a.js': text + code }, { 'a.js': null, 'b.js': text.replace('part 3\n', 'part three\n') + code }).away(), 'unpushed'))
})
