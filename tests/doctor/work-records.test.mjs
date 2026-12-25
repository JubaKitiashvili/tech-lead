// tests/doctor/work-records.test.mjs
// The check `worktrees`: records of worktrees whose folder is gone.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { branch, cloned, clonedPlain, commitIn, gitAt, lacks, losesNothing, next, none, one, worktree } from './work-fixture.mjs'

test('worktrees: dead records in one line, and what pruning would lose', async t => {
  const r = clonedPlain(t).away()
  for (const name of ['one', 'two']) fs.rmSync(worktree(r, name, 2), { recursive: true })
  const f = await one(t, r, 'worktrees')
  assert.match(f.text, /2 worktree records/); assert.match(f.text, /one'/)
  assert.equal(next(f).command, `git -C '${r.dir}' worktree prune`)
  assert.match(next(f).text, /^if you moved the folder, run git worktree repair <new path> instead; .* a record and what was staged there are lost$/)
  losesNothing(r, f)
  for (const name of ['three', 'four']) fs.rmSync(worktree(r, name, 2), { recursive: true })
  // A commit that only such a record holds would be lost with it.
  const loose = worktree(r, 'loose', 2, { args: ['--detach'] })
  fs.writeFileSync(path.join(loose, 'n.txt'), 'n\n'); r.git('-C', loose, 'add', '-A'); gitAt(r, 3, '-C', loose, 'commit', '-qm', 'loose'); fs.rmSync(loose, { recursive: true })
  const g = await one(t, r, 'worktrees')
  assert.equal(next(g).command, undefined); assert.match(next(g).text, /branch/); assert.match(next(g).text, /loose'/)
})

test('worktrees: a dead record with a submodule, with an edit put aside, with a commit that only its log names', async t => {
  const kinds = {
    submodule: (r, dir, record) => fs.mkdirSync(path.join(record, 'modules/kit'), { recursive: true }),
    'commits on no branch': (r, dir, record) => { fs.writeFileSync(path.join(dir, 'old.txt'), 'edit\n'); fs.writeFileSync(path.join(record, 'MERGE_AUTOSTASH'), `${r.git('-C', dir, 'stash', 'create')}\n`) },
    'commits in the log': (r, dir) => { commitIn(r, dir, { 'x.js': 'x\n' }); r.git('-C', dir, 'checkout', '-q', '--detach', 'main') },
  }
  for (const [what, make] of Object.entries(kinds)) {
    await t.test(what, async t => {
      const r = cloned(t).away(), dir = worktree(r, 'gone', 2, { args: ['--detach'] })
      make(r, dir, path.join(r.dir, '.git/worktrees/gone')); fs.rmSync(dir, { recursive: true })
      const f = await one(t, r, 'worktrees')
      assert.equal(next(f).command, undefined); assert.match(next(f).text, /repair <new path> instead; else first /)
      assert.match(f.text, what === 'submodule' ? /holds the git data of a submodule \('kit'\)/ : /holds commits that may be on no branch/)
      if (what === 'submodule') assert.match(next(f).text, /in 'worktrees\/gone\/modules\/kit' of the git folder, make a branch there and push it, with git --work-tree=\./)
    })
  }
})

test('worktrees: every kind of record at once, with long names, still fits', async t => {
  const long = name => `${name}-${'with-a-long-name-'.repeat(6)}`, r = cloned(t).away(), record = name => path.join(r.dir, '.git/worktrees', name)
  for (const what of ['plain', 'split', 'away', 'taken']) worktree(r, long(what), 2)
  commitIn(r, worktree(r, long('loose'), 2, { args: ['--detach'] }), { 'x.js': 'x\n' })
  fs.mkdirSync(path.join(record(long('split')), 'modules', long('kit')), { recursive: true })
  fs.writeFileSync(path.join(record(long('away')), 'gitdir'), `/Volumes/${long('disk')}/away/.git\n`)
  for (const what of ['plain', 'split', 'away', 'taken', 'loose']) fs.rmSync(path.join(path.dirname(r.dir), long(what)), { recursive: true })
  r.git('init', '-q', path.join(path.dirname(r.dir), long('taken')))
  const f = await one(t, r, 'worktrees')
  assert.equal(next(f).command, undefined); assert.match(next(f).text, /make a branch there and push it/); assert.match(next(f).text, /delete them by hand in worktrees of the git folder$/)
})

test('worktrees: a folder that was moved is found again with the step that comes first', async t => {
  const r = cloned(t).away(), dir = worktree(r, 'here', 2), moved = `${dir}-moved`
  fs.writeFileSync(path.join(dir, 'staged.txt'), 'x\n'); r.git('-C', dir, 'add', '-A'); fs.renameSync(dir, moved)
  assert.match(next(await one(t, r, 'worktrees')).text, /^if you moved the folder, run git worktree repair <new path> instead/)
  r.shell(`git worktree repair '${moved}'`)
  await none(t, r, 'worktrees')
  assert.equal(r.git('-C', moved, 'status', '--porcelain'), 'A  staged.txt')
})

test('worktrees: a dead record on a disk that is not connected', async t => {
  const r = cloned(t).away(), away = worktree(r, 'away', 2)
  fs.writeFileSync(path.join(r.dir, '.git/worktrees/away/gitdir'), '/Volumes/no such disk of ours/away/.git\n'); fs.rmSync(away, { recursive: true })
  await none(t, r, 'worktrees')
  fs.rmSync(worktree(r, 'gone', 2), { recursive: true })
  const f = await one(t, r, 'worktrees')
  lacks(f, 'no such disk'); assert.equal(next(f).command, undefined); assert.match(next(f).text, /connect the disk/)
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
  assert.match(next(f).text, /^git worktree prune leaves these records: delete them by hand/)
  // Together with one that prune does remove.
  fs.rmSync(worktree(r, 'gone', 2), { recursive: true })
  const both = await one(t, r, 'worktrees')
  assert.match(both.text, /gone'; 1 worktree record names .*taken'$/); assert.match(next(both).text, /with git worktree prune: .*; prune leaves the records of folders that another repository uses: delete them by hand/)
})
