// tests/doctor/work-worktrees.test.mjs
// The check `worktrees`.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fakeHome, makeRepo, tempDir } from './fixture.mjs'
import { NOW, DAY, branch, cloned, clonedPlain, gitAt, lacks, look, losesNothing, names, next, none, one, save, worktree } from './work-fixture.mjs'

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
})

// Commits in the worktree, whose log is then as old as before.
function commitIn(r, dir, ...all) {
  for (const files of all) {
    for (const [file, text] of Object.entries(files)) if (text === null) fs.rmSync(path.join(dir, file)); else fs.writeFileSync(path.join(dir, file), text)
    r.git('-C', dir, 'add', '-A'); gitAt(r, 40, '-C', dir, 'commit', '-q', '--allow-empty', '-m', Object.keys(files).join() || 'nothing')
  }
  rest(r, dir)
}
function rest(r, dir) {
  const record = r.git('-C', dir, 'rev-parse', '--absolute-git-dir')
  for (const file of ['HEAD', 'logs/HEAD']) fs.utimesSync(path.join(record, file), new Date(NOW - 31 * DAY), new Date(NOW - 31 * DAY))
}

test('worktrees: commits that would go with one', async t => {
  const asks = async (t, r) => {
    const f = await one(t, r, 'worktrees')
    assert.match(f.text, /left' \(31 days, commits on no branch\)/); lacks(f, 'nothing unpushed', 'stay on')
    assert.equal(next(f).command, undefined); assert.match(next(f).text, /^first make a branch /)
  }
  await t.test('a detached HEAD whose work was taken back there', async t => {
    const r = clonedPlain(t).away(), dir = worktree(r, 'left', 31, { args: ['--detach'] })
    commitIn(r, dir, { 'parser.js': 'a parser\n' }, { 'parser.js': null })
    await asks(t, r)
    r.git('branch', 'kept', r.git('-C', dir, 'rev-parse', 'HEAD'))
    losesNothing(r, await one(t, r, 'worktrees'))
  })
  await t.test('a commit on a detached HEAD that went back to main', async t => {
    const r = clonedPlain(t).away(), dir = worktree(r, 'left', 31, { args: ['--detach'] })
    commitIn(r, dir, { 'parser.js': 'a parser\n' }); r.git('-C', dir, 'checkout', '-q', '--detach', 'main'); rest(r, dir)
    await asks(t, r)
  })
  await t.test('without a remote', async t => {
    const r = makeRepo(t, { commit: false }); save(r, 50, { a: '1' })
    commitIn(r, worktree(r, 'left', 31, { args: ['--detach'] }), {})
    await asks(t, r)
  })
  await t.test('a detached HEAD without a log', async t => {
    const r = clonedPlain(t).away(), dir = worktree(r, 'left', 31, { args: ['--detach'] })
    commitIn(r, dir, {}); fs.rmSync(path.join(r.dir, '.git/worktrees/left/logs'), { recursive: true })
    await asks(t, r)
  })
  await t.test('a detached HEAD on a commit of the remote', async t => {
    const r = branch(clonedPlain(t), 'theirs', [[50, { 'x.txt': 'x\n' }]])
    r.git('push', '-q', 'origin', 'theirs'); worktree(r, 'left', 31, { args: ['--detach'] }); r.git('-C', path.join(path.dirname(r.dir), 'left'), 'checkout', '-q', '--detach', 'theirs')
    r.git('branch', '-q', '-D', 'theirs'); rest(r, path.join(path.dirname(r.dir), 'left'))
    losesNothing(r, await one(t, r.away(), 'worktrees'))
  })
  await t.test('what the log of its branch names stays with the branch', async t => {
    const r = clonedPlain(t).away(), dir = worktree(r, 'left', 31)
    commitIn(r, dir, { 'parser.js': 'a parser\n' }); r.git('-C', dir, 'reset', '-q', '--hard', 'main'); rest(r, dir)
    losesNothing(r, await one(t, r, 'worktrees'))
  })
  await t.test('commits that git threw away long ago', async t => {
    const r = clonedPlain(t).away(), dir = worktree(r, 'left', 31), log = path.join(r.dir, '.git/worktrees/left/logs/HEAD')
    fs.appendFileSync(log, `${'1'.repeat(40)} ${'2'.repeat(40)} t <t@example.com> 1700000000 +0000\tcommit: like ${r.git('commit-tree', 'main^{tree}', '-m', 'of another log')} there\n`); rest(r, dir)
    assert.ok(next(await one(t, r, 'worktrees')).command)
  })
})

test('worktrees: files that only git ignores there, and a submodule', async t => {
  const r = clonedPlain(t); save(r, 90, { '.gitignore': '.env\nnode_modules/\ndist/\n*.log\n' }); r.git('push', '-q', 'origin', 'main'); r.away()
  const dir = worktree(r, 'free', 31)
  for (const file of ['node_modules/a.js', 'dist/a.js', 'run.log']) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), 'x') }
  assert.ok(next(await one(t, r, 'worktrees')).command, 'what tools make again is no reason')
  fs.writeFileSync(path.join(dir, '.env'), 'x')
  const f = await one(t, r, 'worktrees')
  assert.match(f.text, /free' \(31 days, ignored: '\.env'\)/); assert.equal(next(f).command, undefined); assert.match(next(f).text, /copy the ignored files/)
  fs.rmSync(path.join(dir, '.env')); fs.mkdirSync(path.join(r.dir, '.git/worktrees/free/modules/sub'), { recursive: true })
  const g = await one(t, r, 'worktrees')
  assert.match(g.text, /submodule 'sub'/); assert.equal(next(g).command, undefined)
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
  const unusable = clonedPlain(t); unusable.git('remote', 'set-url', '--push', 'origin', 'no_push'); worktree(unusable, 'left', 31)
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
    })
  }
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
