// tests/doctor/work-remove.test.mjs
// The check `worktrees`: what would go with one, so that no command to remove it is offered.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { makeRepo } from './fixture.mjs'
import { DAY, NOW, ago, branch, cloned, clonedPlain, commitIn, gitAt, lacks, lines, losesNothing, names, next, none, one, rest, pushMain, save, worktree } from './work-fixture.mjs'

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

test('worktrees: work of a branch below a merged one that took the side of main', async t => {
  const r = branch(clonedPlain(t), 'feature', [[50, { 'base.txt': 'a rewrite\n'.repeat(30) }]])
  save(r, 48, { 'base.txt': lines(60, { 40: 'main went on' }) }); r.git('checkout', '-q', '-b', 'clean', 'feature')
  assert.throws(() => r.git('merge', 'main')); r.git('checkout', '--theirs', '--', 'base.txt'); save(r, 46, { 'good.js': 'good\n' })
  r.git('checkout', '-q', 'main'); r.git('merge', '-q', '--squash', 'clean'); r.commit('clean (#1)', { date: ago(45) }); pushMain(r); r.away()
  const dir = worktree(r, 'left', 31, { args: ['--detach'] }); r.git('-C', dir, 'checkout', '-q', 'feature'); rest(r, dir)
  await none(t, r, 'worktrees')
  names(await one(t, r, 'unpushed'), 'feature', 'base.txt')
})

// Everything below a folder that git ignores.
const ignoredOf = dir => spawnSync('git', ['-C', dir, 'ls-files', '--others', '--ignored', '--exclude-standard'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)

test('worktrees: a command to remove one is offered only when all that is ignored there can be made again', async t => {
  const again = ['node_modules/a.js', 'web/node_modules/a.js', 'dist/a.js', '__pycache__/a.pyc', '.venv/bin/python', '.next/a', '.pytest_cache/a', '.eslintcache', 'coverage/a']
  const own = ['.superpowers/sdd/rulings.md', '.vscode/launch.json', '.idea/run.xml', '.claude/settings.local.json', '.env', 'run.log', '.orca/note', '.vercel/project.json', '.claude/logs/a']
  const make = t => {
    const r = clonedPlain(t); save(r, 90, { '.gitignore': ['node_modules/', '/dist/', '__pycache__/', '.venv/', '/.next/', '.pytest_cache/', '.eslintcache', '/coverage/', ...own.map(file => `/${file}`)].join('\n') }); pushMain(r)
    return { r: r.away(), dir: worktree(r, 'free', 31) }
  }
  const put = (dir, ...files) => { for (const file of files) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), 'x') } }
  const { r, dir } = make(t)
  put(dir, ...own)
  const all = await one(t, r, 'worktrees')
  assert.equal(next(all).command, undefined); assert.match(all.text, /go with it: '[^']+', '[^']+', '[^']+' and 6 more/, 'each of the nine counts'); assert.match(next(all).text, /copy the ignored files/)
  for (const file of own) fs.rmSync(path.join(dir, file))
  put(dir, ...again)
  const f = await one(t, r, 'worktrees'), gone = ignoredOf(dir)
  assert.equal(gone.length, again.length)
  losesNothing(r, f); assert.equal(fs.existsSync(dir), false)
  assert.deepEqual(gone.filter(file => !again.includes(file)), [])
})

test('worktrees: a folder of a build goes only when git ignores the folder itself', async t => {
  const FOLDERS = ['build', 'dist', 'out', 'target', 'coverage', '.output', '.next', 'venv', '.cache', '.my_cache', '.turbo', '.gradle', '.expo']
  const make = (t, ignore, tracked = {}) => {
    const r = clonedPlain(t); save(r, 90, { '.gitignore': ignore, ...tracked }); pushMain(r)
    return { r: r.away(), dir: worktree(r, 'free', 31) }
  }
  const put = (dir, ...files) => { for (const file of files) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), 'x') } }
  await t.test('a tracked folder with an ignored file in it', async t => {
    const { r, dir } = make(t, '.env\n', Object.fromEntries(FOLDERS.map(name => [`${name}/run.sh`, 'x\n'])))
    put(dir, ...FOLDERS.map(name => `${name}/.env`))
    const f = await one(t, r, 'worktrees')
    assert.equal(next(f).command, undefined); names(f, '.cache/.env'); assert.match(f.text, new RegExp(`'[^']+', '[^']+', '[^']+' and ${FOLDERS.length - 3} more`), 'each of them counts')
  })
  await t.test('a folder that holds nothing but an ignored file', async t => {
    const { r, dir } = make(t, '.env\n'); put(dir, 'build/.env', 'app/out/.env')
    const f = await one(t, r, 'worktrees')
    assert.equal(next(f).command, undefined); names(f, 'build/.env', 'app/out/.env')
  })
  await t.test('all of it', async t => {
    const { r, dir } = make(t, 'build/\n.cache/\n'); put(dir, 'build/a.js', 'build/sub/.env', 'app/build/b.js', '.cache/a')
    const f = await one(t, r, 'worktrees')
    assert.deepEqual(ignoredOf(dir).sort(), ['.cache/a', 'app/build/b.js', 'build/a.js', 'build/sub/.env'])
    losesNothing(r, f); assert.equal(fs.existsSync(dir), false)
  })
})

test('worktrees: files that only git ignores there, and a submodule', async t => {
  const r = clonedPlain(t); save(r, 90, { '.gitignore': '.env\nnode_modules/\ndist/\n*.log\n' }); pushMain(r); r.away()
  const dir = worktree(r, 'free', 31)
  for (const file of ['node_modules/a.js', 'dist/a.js']) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), 'x') }
  assert.ok(next(await one(t, r, 'worktrees')).command, 'what tools make again is no reason')
  fs.writeFileSync(path.join(dir, '.env'), 'x')
  const f = await one(t, r, 'worktrees')
  assert.match(f.text, /free' \(31 days, ignored files that go with it: '\.env'\)/); assert.equal(next(f).command, undefined); assert.match(next(f).text, /copy the ignored files/)
  fs.rmSync(path.join(dir, '.env')); fs.mkdirSync(path.join(r.dir, '.git/worktrees/free/modules/sub'), { recursive: true })
  const g = await one(t, r, 'worktrees')
  assert.match(g.text, /submodule 'sub'/); assert.equal(next(g).command, undefined)
  assert.match(next(g).text, /^first look at what is in 'worktrees\/free\/modules' of the git folder; look at changes in the submodule; then, /)
})
