// tests/doctor/work-submodules.test.mjs
// Submodules in the checks for work that exists only on this disk: a pointer is compared by what it names, and what a
// submodule holds has a remote of its own.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { beside } from './fixture.mjs'
import { ago, cloned, gitAt, lines, names, next, none, one, pushMain, save, worktree } from './work-fixture.mjs'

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

test('worktrees: the step for a submodule of a dead record saves its commit', async t => {
  const r = cloned(t), kit = beside(r, 'kit'), away = beside(r, 'kit-remote.git'), file = ['-c', 'protocol.file.allow=always']
  r.git('init', '-q', '-b', 'main', kit); r.git('-C', kit, 'commit', '-q', '--allow-empty', '-m', 'kit'); r.git('init', '-q', '--bare', away)
  r.git(...file, 'submodule', '--quiet', 'add', kit, 'kit'); r.commit('kit', { date: ago(60) }); r.git('push', '-q', 'origin', 'main'); r.away()
  const dir = worktree(r, 'gone', 2); r.git('-C', dir, ...file, 'submodule', '--quiet', 'update', '--init')
  r.git('-C', path.join(dir, 'kit'), 'commit', '-q', '--allow-empty', '-m', 'only here'); const oid = r.git('-C', path.join(dir, 'kit'), 'rev-parse', 'HEAD')
  fs.rmSync(dir, { recursive: true })
  const folder = next(await one(t, r, 'worktrees')).text.match(/in '([^']+)' of the git folder/)[1], there = path.join(r.dir, '.git', folder)
  assert.throws(() => r.git('-C', there, 'branch', 'kept', 'HEAD'), 'without the option git looks for the folder that is gone')
  r.shell(`cd '${there}' && git --work-tree=. branch kept HEAD && git --work-tree=. push -q '${away}' kept`)
  assert.equal(r.git('-C', away, 'rev-parse', 'kept'), oid)
})
