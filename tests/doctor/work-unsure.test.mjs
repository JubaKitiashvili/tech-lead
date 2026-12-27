// tests/doctor/work-unsure.test.mjs
// The checks `worktrees` and `uncommitted`: what the scan cannot know for sure keeps a removal away.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHome, script, tempDir } from './fixture.mjs'
import { branch, cloned, clonedPlain, commitIn, look, next, one, rest, touch, worktree } from './work-fixture.mjs'

const isRoot = process.getuid() === 0 // for whom every folder opens
// An environment whose lsof is this script. $PPID there is the scan.
function withLsof(t, body) {
  const { env } = fakeHome(t), bin = tempDir(t)
  script(path.join(bin, 'lsof'), body)
  return { ...env, PATH: `${bin}:${env.PATH}` }
}

test('worktrees: a list of processes that is not surely whole offers no removal', async t => {
  const r = clonedPlain(t).away(), list = `printf 'p%s\\nfcwd\\nn/\\n' "$PPID"`
  worktree(r, 'left', 31)
  for (const good of [list, `${list}; exit 1`, `${list}; echo note >&2`]) assert.match(next(await one(t, r, 'worktrees', { env: withLsof(t, good) })).command, /worktree remove/, good)
  const faults = { 'an error with a text': `${list}; echo 'cannot read all' >&2; exit 1`, 'a signal': `${list}; kill -9 $$`, 'cut in a name': `${list}; printf 'p1\\nfcwd\\nn/some'`, 'without the scan itself': "printf 'p1\\nn/\\n'" }
  for (const [what, body] of Object.entries(faults)) {
    const f = await one(t, r, 'worktrees', { env: withLsof(t, body) })
    assert.equal(next(f).command, undefined, what); assert.match(f.text, /not known whether in use/); assert.match(next(f).text, /^first look whether a program/)
  }
})

test('worktrees: a removal that was offered once does not come back for another state', async t => {
  const r = clonedPlain(t), { env } = fakeHome(t); r.git('remote', 'remove', 'origin')
  const left = worktree(r, 'left', 31, { args: ['--detach'] })
  const f = await one(t, r, 'worktrees', { env })
  assert.match(next(f).command, /worktree remove/)
  assert.equal((await one(t, r, 'worktrees', { env })).rev, f.rev, 'the same state, the same item')
  // Another worktree cannot be read.
  commitIn(r, left, { 'x.js': 'x\n' }); worktree(r, 'other', 31); fs.writeFileSync(path.join(r.dir, '.git/worktrees/other/index'), 'no index')
  const { findings } = await look(t, r, 'worktrees', { env })
  assert.equal(findings.length, 1); assert.notEqual(findings[0].rev, f.rev); assert.equal(next(findings[0]).command, undefined); assert.match(next(findings[0]).text, /make a branch/)
  // Nor when this one is in use again and is on no list.
  rest(r, left); r.git('branch', 'kept', r.git('-C', left, 'rev-parse', 'HEAD')); fs.rmSync(path.join(r.dir, '.git/worktrees/other/index'))
  touch(r, '.git/worktrees/other/HEAD', 1); assert.match(next(await one(t, r, 'worktrees', { env })).command, /worktree remove/)
  touch(r, '.git/worktrees/other/HEAD', 31); fs.writeFileSync(path.join(r.dir, '.git/worktrees/other/index'), 'no index'); touch(r, '.git/worktrees/left/HEAD', 1)
  assert.deepEqual((await look(t, r, 'worktrees', { env })).findings, [])
})

test('worktrees: a removal that was offered once is gone when the worktree cannot be read any more', async t => {
  const r = clonedPlain(t), { env } = fakeHome(t); r.git('remote', 'remove', 'origin')
  const left = worktree(r, 'left', 31, { args: ['--detach'] })
  assert.match(next(await one(t, r, 'worktrees', { env })).command, /worktree remove/)
  commitIn(r, left, { 'x.js': 'x\n' }); fs.writeFileSync(path.join(r.dir, '.git/worktrees/left/index'), 'no index')
  const { findings, notChecked } = await look(t, r, ['worktrees', 'uncommitted'], { env })
  assert.deepEqual(findings, []); assert.deepEqual(notChecked.map(n => n.check), ['uncommitted'])
})

test('worktrees: a commit that only ORIG_HEAD of the worktree has', async t => {
  const r = clonedPlain(t).away(), dir = worktree(r, 'left', 31, { args: ['--detach'] })
  commitIn(r, dir, { 'x.js': 'x\n' }); r.git('-C', dir, 'reset', '-q', '--hard', 'main'); r.git('-C', dir, 'reflog', 'expire', '--expire=all', '--all'); rest(r, dir)
  const f = await one(t, r, 'worktrees')
  assert.equal(next(f).command, undefined); assert.match(f.text, /commits on no branch/); assert.match(next(f).text, /git rev-parse ORIG_HEAD/)
})

test('worktrees: an ORIG_HEAD that is there and cannot be read offers no removal', { skip: isRoot }, async t => {
  const r = clonedPlain(t).away(), dir = worktree(r, 'left', 31), file = path.join(r.dir, '.git/worktrees/left/ORIG_HEAD')
  fs.writeFileSync(file, `${r.git('rev-parse', 'main')}\n`); rest(r, dir); assert.match(next(await one(t, r, 'worktrees')).command, /worktree remove/)
  fs.chmodSync(file, 0)
  const f = await one(t, r, 'worktrees')
  assert.equal(next(f).command, undefined); assert.match(f.text, /commits on no branch/)
})

test('worktrees: a commit that only a ref of the worktree has', async t => {
  const r = clonedPlain(t).away(), dir = worktree(r, 'left', 31, { args: ['--detach'] })
  commitIn(r, dir, { 'x.js': 'x\n' }); r.git('-C', dir, 'update-ref', 'refs/worktree/rescue', 'HEAD'); r.git('-C', dir, 'checkout', '-q', '--detach', 'main')
  r.git('-C', dir, 'reflog', 'expire', '--expire=all', '--all'); rest(r, dir)
  const f = await one(t, r, 'worktrees')
  assert.equal(next(f).command, undefined); assert.match(f.text, /commits on no branch/); assert.match(next(f).text, /git for-each-ref/)
})

test('a folder that git status cannot open: told, and no removal', { skip: isRoot }, async t => {
  const r = cloned(t).away(), dir = worktree(r, 'left', 31), closed = path.join(dir, 'closed'), { env } = fakeHome(t)
  await one(t, r, 'worktrees', { env })
  fs.mkdirSync(closed); fs.writeFileSync(path.join(closed, 'mine.txt'), 'x\n'); fs.chmodSync(closed, 0)
  const { findings, notChecked } = await look(t, r, ['worktrees', 'uncommitted'], { env })
  assert.deepEqual([findings, notChecked.map(n => [n.check, n.reason, n.kind])], [[], [['uncommitted', 'not-read', 'needs-you']]]); assert.match(notChecked[0].text, /could not read all of '[^']*left'/)
})

test('uncommitted: what was found stays while a folder cannot be opened', { skip: isRoot }, async t => {
  const r = cloned(t), { env } = fakeHome(t); r.write('deep/mine.txt', 'x\n'); touch(r, 'deep/mine.txt', 30)
  await one(t, r, 'uncommitted', { env })
  fs.chmodSync(path.join(r.dir, 'deep'), 0)
  const { findings } = await look(t, r, 'uncommitted', { env })
  assert.equal(findings.length, 1); assert.ok(findings[0].lastSeen)
})

// macOS has no such names on its disk, but git keeps them in the index all the same.
test('a hidden file whose name is no valid text: told, and no removal', async t => {
  const r = cloned(t).away(), dir = worktree(r, 'left', 31), name = 'f\\377.txt', oid = r.git('rev-parse', 'main:old.txt')
  r.shell(`printf '100644 ${oid}\\t${name}\\0' | git -C '${dir}' update-index -z --index-info`)
  r.git('-C', dir, 'commit', '-qm', 'odd'); r.git('update-ref', 'refs/remotes/origin/left', 'left')
  if (process.platform === 'linux') r.shell(`printf 'mine' > "$(printf '${dir}/${name}')"`)
  r.shell(`printf '${name}\\0' | git -C '${dir}' update-index -z --assume-unchanged --stdin`); rest(r, dir)
  assert.equal(r.git('-C', dir, 'status', '--porcelain'), '')
  const { findings, notChecked } = await look(t, r, ['worktrees', 'uncommitted'])
  assert.deepEqual([findings, notChecked.filter(n => n.check === 'uncommitted').map(n => [n.reason, n.kind])], [[], [['names', 'needs-you']]])
})

test('uncommitted: a changed file whose name is no valid text is told', { skip: process.platform !== 'linux' }, async t => {
  const r = cloned(t); r.shell("printf 'x' > \"$(printf 'new\\377.txt')\"")
  const { findings, notChecked } = await look(t, r, 'uncommitted')
  assert.deepEqual([findings, notChecked.map(n => n.reason)], [[], ['no-date']])
})

test('a token in the name of a branch is not shown in part, wherever the name is cut', async t => {
  const body = 'A' + 'abcde'.repeat(7)
  for (const parts of [4, 5, 6]) {
    const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]])
    r.git('update-ref', `refs/heads/${'feature/'.repeat(parts)}key${['ghp', ''].join('_')}${body}`, 'work'); r.git('branch', '-q', '-D', 'work'); r.away()
    assert.ok(!JSON.stringify(await one(t, r, 'unpushed')).includes(body.slice(0, 4)), `${parts} folders in front`)
  }
})
