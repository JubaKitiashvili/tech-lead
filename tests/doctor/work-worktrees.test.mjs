// tests/doctor/work-worktrees.test.mjs
// The check `worktrees`: those that look left over.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fakeHome, tempDir } from './fixture.mjs'
import { branch, cloned, clonedPlain, commitIn, lacks, look, losesNothing, names, next, none, one, pushMain, save, worktree } from './work-fixture.mjs'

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
  assert.match(f.text, /, with nothing unpushed and /)
  // Never the one that is scanned, and never the main one.
  await none(t, r, 'worktrees', { dir })
  losesNothing(r, f)
  assert.equal(fs.existsSync(dir), false)
})

test('worktrees: a folder with quotes in its name does not become two words of a command', async t => {
  const r = clonedPlain(t).away()
  worktree(r, "fr' 'ee", 31, { args: ['-b', 'free'] })
  assert.equal(next(await one(t, r, 'worktrees')).command, undefined)
})

test('worktrees: long names cost neither the labels nor the sentence about the branch', async t => {
  const long = name => `${name}-${'with-a-long-name-'.repeat(5)}`, r = cloned(t); r.git('remote', 'remove', 'origin')
  for (const name of ['one', 'two', 'three', 'four', 'five']) worktree(r, long(name), 31, { args: ['-b', long(name)] })
  r.git('worktree', 'lock', worktree(r, 'shut', 90))
  const several = await one(t, r, 'worktrees')
  assert.match(several.text, /; 1 more is locked: leave that one; .* not known to be on a remote$/)
  const single = cloned(t); single.git('remote', 'remove', 'origin'); worktree(single, long('one'), 31, { args: ['-b', long('one')] }); single.git('worktree', 'lock', worktree(single, 'shut', 90))
  assert.match((await one(t, single, 'worktrees')).text, /; 1 more is locked: leave that one; its commits stay on the branch .* not known to be on a remote$/)
})

test('worktrees: one that cannot be read keeps its earlier line', async t => {
  const r = cloned(t).away(), { env } = fakeHome(t), dir = worktree(r, 'left', 31), index = path.join(r.dir, '.git/worktrees/left/index')
  await one(t, r, 'worktrees', { env })
  fs.writeFileSync(index, 'no index')
  const { findings } = await look(t, r, 'worktrees', { env })
  assert.equal(findings.length, 1); assert.ok(findings[0].lastSeen); assert.ok(fs.existsSync(dir))
})

test('worktrees: more than can be named', async t => {
  const r = cloned(t).away()
  for (let i = 0; i < 7; i++) worktree(r, `free${i}`, 40 - i)
  r.git('worktree', 'lock', worktree(r, 'shut', 90))
  const busy = worktree(r, 'busy', 80), child = spawn('sleep', ['60'], { cwd: busy, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await new Promise(resolve => child.once('spawn', resolve))
  const f = await one(t, r, 'worktrees'), named = f.text.match(/free\d/g)
  assert.match(f.text, /^7 linked worktrees look left over/); assert.match(f.text, /; 1 more is in use and 1 is locked: leave those$/); lacks(f, 'shut', 'busy')
  assert.ok(named.length >= 2 && named.length <= 5); assert.ok(f.text.includes(`and ${7 - named.length} more; 1 more`))
  assert.match(next(f).text, /remove the ones named here/); assert.equal(f.evidence.length, named.length)
})

test('worktrees: nothing is said about the remote when nobody knows', async t => {
  const alone = clonedPlain(t); alone.git('remote', 'remove', 'origin'); worktree(alone, 'left', 31)
  const unusable = clonedPlain(t); unusable.git('config', '--add', 'remote.origin.fetch', '+refs/pull/*/head:refs/remotes/origin/pr/*'); worktree(unusable, 'left', 31)
  const fresh = clonedPlain(t).away(); fresh.git('update-ref', '-d', 'refs/remotes/origin/main'); worktree(fresh, 'left', 31)
  for (const r of [alone, unusable, fresh]) {
    const f = await one(t, r, 'worktrees')
    lacks(f, 'nothing unpushed'); assert.match(f.text, /its commits stay on the branch 'left', which is not known to be on a remote/)
    losesNothing(r, f)
  }
})

test('worktrees: one whose branch was not compared stays as it was found', async t => {
  const r = cloned(t), { env } = fakeHome(t)
  worktree(r, 'left', 31); r.away()
  await one(t, r, 'worktrees', { env })
  // Its branch gets the oldest of 26 commits that need a comparison of their own.
  const dir = path.join(path.dirname(r.dir), 'left')
  commitIn(r, dir, { 'left.txt': 'x\n' })
  for (let i = 0; i < 25; i++) branch(r, `b${i}`, [[20, { [`f${i}.txt`]: `${i}\n` }]])
  const { findings } = await look(t, r, 'worktrees', { env })
  assert.equal(findings.length, 1); assert.ok(findings[0].lastSeen)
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
  assert.match(f.text, /free' \(20 days\); 1 more is in use and 1 is locked: leave those$/); lacks(f, 'busy')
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
  assert.equal(next(f).command, undefined); assert.match(next(f).text, /^first look whether a program/)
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

test('worktrees: a left-over one with everything in it, and a long name, still fits', async t => {
  const long = name => `${name}-${'with-a-long-name-'.repeat(6)}`, r = cloned(t); save(r, 90, { '.gitignore': '*.own\n' }); pushMain(r); r.away()
  const dir = worktree(r, long('left'), 31, { args: ['--detach'] }), bin = tempDir(t), { env } = fakeHome(t)
  commitIn(r, dir, { 'x.js': 'x\n' }, { 'x.js': null })
  for (const name of ['a', 'b', 'c', 'd']) fs.writeFileSync(path.join(dir, `${long(name)}.own`), 'x')
  fs.mkdirSync(path.join(r.git('-C', dir, 'rev-parse', '--absolute-git-dir'), 'modules', long('kit')), { recursive: true })
  fs.writeFileSync(path.join(bin, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o755 }); r.git('worktree', 'lock', worktree(r, 'shut', 90))
  const f = await one(t, r, 'worktrees', { env: { ...env, PATH: `${bin}:${env.PATH}` } })
  assert.match(f.text, / and 1 more\); 1 more is locked: leave that one$/); assert.match(next(f).text, /remove it with git worktree remove --force \(git asks for it when there is a submodule\)$/)
})
