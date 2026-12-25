// tests/doctor/work-worktrees.test.mjs
// The check `worktrees`.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fakeHome, makeRepo, tempDir } from './fixture.mjs'
import { NOW, DAY, branch, cloned, clonedPlain, gitAt, lacks, look, names, next, none, one, save, worktree } from './work-fixture.mjs'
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
