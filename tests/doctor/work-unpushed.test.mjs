// tests/doctor/work-unpushed.test.mjs
// The checks `no-remote` and `unpushed`: commits that are only on this disk.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { beside, fakeHome, makeRepo } from './fixture.mjs'
import { DAY, NOW, URL, ago, branch, cloned, commitIn, gitAt, lacks, lines, look, losesNothing, names, next, none, one, pushMain, save } from './work-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'

// ---------------------------------------------------------------- no-remote

test('no-remote: commits without a remote outside this computer', async t => {
  const r = makeRepo(t, { commit: false })
  await none(t, r, 'no-remote') // no commit yet
  save(r, 200, { a: '1' }); save(r, 89, { a: '2' })
  const f = await one(t, r, 'no-remote')
  assert.equal(f.cls, 'important')
  assert.match(f.text, /2 commits/); assert.match(f.text, /89 days ago/)
  assert.match(next(f).text, /remote/)
  // A folder on this computer is no other place.
  r.git('init', '-q', '--bare', beside(r, 'backup.git')); r.git('remote', 'add', 'backup', beside(r, 'backup.git')); r.git('push', '-q', 'backup', 'main')
  assert.equal((await one(t, r, 'no-remote')).cls, 'important')
  await none(t, r, 'unpushed')
  // Nor is a server that runs here.
  for (const url of ['ssh://git@localhost/backup/r.git', 'git@localhost:backup/r.git', 'http://127.0.0.1:3000/o/r', 'ssh://[::1]/r']) {
    r.git('remote', 'set-url', 'backup', url); r.git('update-ref', 'refs/remotes/backup/main', 'main')
    assert.equal((await one(t, r, 'no-remote')).cls, 'important', url)
  }
  r.git('remote', 'add', 'origin', URL)
  await none(t, r, 'no-remote')
})

test('unpushed: a branch that was pushed only to a server on this computer', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away()
  r.git('remote', 'add', 'here', 'git@localhost:r.git'); r.git('update-ref', 'refs/remotes/here/work', 'work')
  names(await one(t, r, 'unpushed'), 'work')
  r.git('remote', 'set-url', 'here', 'https://github.com/other/r'); await none(t, r, 'unpushed')
})

test('no-remote: convenient once the newest commit is 90 days old; a detached HEAD without a branch counts', async t => {
  const r = makeRepo(t, { commit: false })
  save(r, 200, { a: '1' }); save(r, 91, { a: '2' })
  assert.equal((await one(t, r, 'no-remote')).cls, 'convenient')
  r.git('checkout', '-q', '--detach'); r.git('branch', '-D', 'main')
  assert.match((await one(t, r, 'no-remote')).text, /2 commits/)
})

// ---------------------------------------------------------------- unpushed

test('unpushed: a branch with a commit of 7 days or more, and its clean twin', async t => {
  const r = branch(cloned(t), 'feature', [[30, { 'new.txt': 'one\n' }], [2, { 'new.txt': 'two\n' }]])
  branch(r, 'young', [[6, { 'young.txt': 'x\n' }]])
  r.away()
  const f = await one(t, r, 'unpushed')
  assert.equal(f.cls, 'important')
  names(f, 'feature'); lacks(f, 'young')
  assert.match(f.text, /2 commits/); assert.match(f.text, /30 days/)
  assert.deepEqual([f.path, f.evidence.length], ['', 1])
  assert.equal(next(f).command, "git push -u 'origin' 'refs/heads/feature:refs/heads/feature'")
  assert.equal(next(f).kind, 'owner')

  r.git('remote', 'set-url', 'origin', r.remote); r.git('push', '-q', 'origin', 'feature'); r.away()
  await none(t, r, 'unpushed')
})

test('unpushed: when it is convenient', async t => {
  const old = branch(cloned(t), 'old', [[95, { 'new.txt': 'one\n' }]]).away()
  assert.equal((await one(t, old, 'unpushed')).cls, 'convenient')

  // The branch was pushed once, and is gone on the remote.
  const gone = branch(cloned(t), 'gone', [[30, { 'new.txt': 'one\n' }]])
  gone.git('push', '-q', '-u', 'origin', 'gone'); gone.git('-C', gone.remote, 'update-ref', '-d', 'refs/heads/gone')
  gone.git('fetch', '-q', '--prune'); gone.away()
  const f = await one(t, gone, 'unpushed')
  assert.equal(f.cls, 'convenient')

  // One of four files is missing: 25% is not more than 25%. Two of four are.
  for (const [missing, cls] of [[1, 'convenient'], [2, 'important']]) {
    const part = cloned(t), all = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n', 'd.txt': 'd\n' }
    branch(part, 'part', [[30, all]])
    save(part, 20, Object.fromEntries(Object.entries(all).slice(missing)))
    part.git('push', '-q', 'origin', 'main'); part.away()
    assert.equal((await one(t, part, 'unpushed')).cls, cls)
  }
})

test('a file named like a revision does not stop git', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]])
  r.write('base.txt', 'stashed\n'); gitAt(r, 30, 'stash', 'push', '-q')
  r.write('refs/stash', 'x'); r.write(r.git('rev-parse', 'work'), 'x'); r.away()
  await one(t, r, 'unpushed'); await one(t, r, 'stashes')
})

test('a commit that is only on a local backup remote is unpushed', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]])
  r.git('init', '-q', '--bare', beside(r, 'backup.git')); r.git('remote', 'add', 'backup', beside(r, 'backup.git')); r.git('push', '-q', 'backup', 'work')
  r.write('.git/FETCH_HEAD', 'x')
  const f = await one(t, r.away(), 'unpushed')
  names(f, 'work')
  assert.match(f.text, /age of the last fetch not known/, 'two remotes: whose fetch it was is not known')
})

test('a detached HEAD of another worktree is unpushed work, also when its folder is gone', async t => {
  const r = cloned(t), wt = beside(r, 'side')
  r.git('worktree', 'add', '-q', '--detach', wt)
  fs.writeFileSync(path.join(wt, 'x.txt'), 'x\n')
  r.git('-C', wt, 'add', '-A'); gitAt(r, 30, '-C', wt, 'commit', '-qm', 'loose'); r.away()
  const f = await one(t, r, 'unpushed')
  assert.match(f.text, /^1 worktree without a branch holds commits/); assert.match(f.text, /side' \(1 commit\)/)
  assert.equal(next(f).command, undefined, 'there is no name to push')
  fs.rmSync(wt, { recursive: true })
  assert.match((await one(t, r, 'unpushed')).text, /without a branch/)
})

// ---------------------------------------------------------------- tags

test('commits that only a tag holds', async t => {
  const r = cloned(t)
  branch(r, 'dropped', [[40, { 'one.txt': '1\n' }]]); branch(r, 'other', [[30, { 'two.txt': '2\n' }]]); branch(r, 'young', [[3, { 'three.txt': '3\n' }]])
  r.git('tag', 'light', 'dropped'); r.git('tag', '-a', '-m', 'x', 'full', 'other'); r.git('tag', 'new', 'young'); r.git('tag', 'known', 'main')
  r.git('branch', '-q', '-D', 'dropped', 'other', 'young'); r.away()
  const f = await one(t, r, 'unpushed')
  assert.equal(f.cls, 'convenient'); names(f, 'light', 'full'); lacks(f, 'new', 'known')
  assert.match(f.text, /^2 tags hold commits that no branch has, the oldest from 40 days ago: .*; git does not record whether a tag was pushed$/)
  assert.equal(next(f).command, "git push 'origin' 'refs/tags/light:refs/tags/light' 'refs/tags/full:refs/tags/full'")
  losesNothing(r, f, { onRemote: true })
  assert.match(r.git('-C', r.remote, 'tag'), /full\nlight/)
  // One line for the branch, one for the tags; a tag on a branch says nothing new.
  r.away(); branch(r, 'work', [[20, { 'four.txt': '4\n' }]]); r.git('tag', 'on-it', 'work')
  const { findings } = await look(t, r, 'unpushed')
  assert.deepEqual(findings.map(x => [x.rule, x.count]).sort(), [['tags', 2], ['unpushed', 1]])
  // Merged by squash: the work is there.
  r.away(r.remote); save(r, 10, { 'one.txt': '1\n', 'two.txt': '2\n', 'four.txt': '4\n' }); pushMain(r); r.away()
  await none(t, r, 'unpushed')
})

test('without a remote, or a record of one, a commit that no branch has gets a branch first', async t => {
  const make = (t, remote) => {
    const r = makeRepo(t, { commit: false, remote }), side = beside(r, 'side'); save(r, 60, { a: '1' }); r.git('worktree', 'add', '-q', '--detach', side)
    return { r, side }
  }
  for (const [id, remote, last] of [['no-remote', undefined, /then make a private repository .* push every branch and every tag to it$/], ['unpushed', URL, /if it is empty, first .* push every branch and every tag to it$/]]) {
    await t.test(id, async t => {
      const { r, side } = make(t, remote), before = await one(t, r, id)
      lacks(before, 'no branch'); assert.ok(!next(before).text.includes('make a branch'))
      commitIn(r, side, { b: '2' }); const oid = r.git('-C', side, 'rev-parse', 'HEAD')
      const f = await one(t, r, id), [command] = next(f).text.match(/git branch <new name> '[0-9a-f]+'/) ?? assert.fail(next(f).text)
      assert.match(f.text, /2 commits/); assert.match(f.text, /; no branch and no tag has the commits on which the worktree '[^']*side' stands$/); assert.match(next(f).text, last)
      r.git('tag', oid.slice(0, 10), 'main'); r.shell(command.replace('<new name>', 'rescue')); assert.equal(r.git('rev-parse', 'rescue'), oid)
      lacks(await one(t, r, id), 'no branch')
    })
  }
  await t.test('more than there is room for', async t => {
    for (const format of ['sha1', 'sha256']) {
      const r = makeRepo(t, { commit: false }); fs.rmSync(path.join(r.dir, '.git'), { recursive: true }); r.git('init', '-q', '-b', 'main', `--object-format=${format}`); save(r, 60, { a: '1' })
      const { env } = fakeHome(t), add = name => { r.git('worktree', 'add', '-q', '--detach', beside(r, name)); commitIn(r, beside(r, name), { [name]: '1' }) }
      const before = await one(t, r, 'no-remote', { env }); for (const name of ['a', 'b', 'c', 'd']) add(name)
      const f = await one(t, r, 'no-remote', { env })
      assert.notEqual(f.rev, before.rev); assert.equal(f.evidence.length, 5)
      assert.equal(next(f).text.match(/git branch <new name> '/g).length, 2); assert.match(next(f).text, /\), then scan again before any push, because 2 more commits need one; after that, make a private repository .* every tag to it$/)
    }
  })
  await t.test('only tags', async t => {
    const r = makeRepo(t, { commit: false, remote: URL }); save(r, 60, { a: '1' }); r.git('tag', 'v1'); r.git('checkout', '-q', '--orphan', 'new'); r.git('branch', '-q', '-D', 'main')
    assert.match(next(await one(t, r, 'unpushed')).text, /push every branch and every tag to it$/)
  })
})

test('the fetch for a remote without a record takes no tag away', async t => {
  const r = cloned(t); r.git('update-ref', '-d', 'refs/remotes/origin/main'); r.git('tag', 'only-here'); r.git('config', 'fetch.prune', 'true'); r.git('config', 'fetch.pruneTags', 'true'); r.away()
  const f = await one(t, r, 'unpushed'); assert.equal(next(f).command, "git fetch --no-prune 'origin'")
  r.git('remote', 'set-url', 'origin', r.remote); r.shell(next(f).command); assert.equal(r.git('tag'), 'only-here')
})

// Before 2.45 git looks into one tag only.
test('a tag on a tag on commits that nothing else has', async t => {
  const r = branch(cloned(t), 'dropped', [[40, { 'one.txt': '1\n' }]])
  r.git('tag', '-a', '-m', 'x', 'inner', 'dropped'); r.git('tag', '-a', '-m', 'x', 'outer', 'inner'); r.git('tag', '-d', 'inner'); r.git('tag', 'of-a-file', 'main:base.txt'); r.git('tag', '-a', '-m', 'x', 'in-a-tag', 'of-a-file')
  r.git('branch', '-q', '-D', 'dropped'); r.away()
  const f = await one(t, r, 'unpushed')
  assert.equal(f.rule, 'tags'); names(f, 'outer'); assert.match(f.text, /^1 tag holds/)
})

test('a push that the settings would send to another branch', async t => {
  const r = branch(cloned(t), 'topic', [[30, { 'x.txt': 'x\n' }]]), main = r.git('-C', r.remote, 'rev-parse', 'main')
  r.git('config', 'remote.origin.push', '+refs/heads/topic:refs/heads/main'); r.away()
  losesNothing(r, await one(t, r, 'unpushed'), { onRemote: true })
  assert.deepEqual(['main', 'topic'].map(name => r.git('-C', r.remote, 'rev-parse', name)), [main, r.git('rev-parse', 'topic')])
})

test('a folder for temporary files that lies in the project is not used', async t => {
  const r = branch(cloned(t), 'work', [[60, { 'base.txt': lines(60, { 5: 'work' }) }]]), inside = path.join(r.dir, 'tmp'), before = process.env.TMPDIR
  save(r, 25, { 'base.txt': lines(60, { 40: 'main' }) }); r.git('merge', '-q', '--squash', 'work'); r.commit('work (#1)', { date: ago(20) }); pushMain(r); r.away()
  const { env } = fakeHome(t); fs.mkdirSync(inside); const made = fs.statSync(inside, { bigint: true }).ctimeNs
  process.env.TMPDIR = inside
  try { await none(t, r, 'unpushed', { env }) } finally { process.env.TMPDIR = before }
  assert.equal(fs.statSync(inside, { bigint: true }).ctimeNs, made, 'nothing came and went there')
})

test('no-remote: a tag counts, and is to be pushed too', async t => {
  const r = makeRepo(t, { commit: false })
  save(r, 200, { a: '1' }); r.git('checkout', '-q', '-b', 'side'); save(r, 40, { a: '2' }); r.git('tag', 'v1'); r.git('checkout', '-q', 'main'); r.git('branch', '-q', '-D', 'side')
  const f = await one(t, r, 'no-remote')
  assert.match(f.text, /2 commits .* 40 days ago/); assert.match(next(f).text, /every tag/)
})

test('the age of the last fetch', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away()
  const fetched = (dir, days, text = 'x') => { const file = path.join(dir, 'FETCH_HEAD'); fs.writeFileSync(file, text); fs.utimesSync(file, new Date(NOW - days * DAY), new Date(NOW - days * DAY)) }
  assert.match((await one(t, r, 'unpushed')).text, /age of the last fetch not known/)
  fetched(path.join(r.dir, '.git'), 12)
  assert.match((await one(t, r, 'unpushed')).text, /as of the last fetch 12 days ago/)
  // Each worktree has a file of its own; a fetch that failed leaves an empty one.
  r.git('worktree', 'add', '-q', beside(r, 'side'), '-b', 'side')
  fetched(path.join(r.dir, '.git/worktrees/side'), 3)
  assert.match((await one(t, r, 'unpushed')).text, /as of the last fetch 3 days ago/)
  fetched(path.join(r.dir, '.git/worktrees/side'), 1, '')
  assert.match((await one(t, r, 'unpushed')).text, /as of the last fetch 12 days ago/)
})

test('nothing to tell about a repository without a commit', async t => {
  const r = makeRepo(t, { commit: false, remote: URL })
  r.git('remote', 'set-url', '--push', 'origin', 'no_push')
  await none(t, r, CHECKS.filter(c => c.group === 'work').map(c => c.id))
})

test('more merged branches than are compared one by one', async t => {
  // 40 that git can settle all at once, and an older one that needs a comparison of its own.
  const r = cloned(t)
  for (let i = 0; i < 40; i++) branch(r, `b${i}`, [[30 + i % 9, { [`f${i}.txt`]: `${i}\n` }]])
  branch(r, 'work', [[60, { 'base.txt': lines(60, { 5: 'work' }) }]]); branch(r, 'open', [[70, { 'open.txt': 'x\n' }]])
  save(r, 25, { ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}.txt`, `${i}\n`])), 'base.txt': lines(60, { 40: 'main' }) })
  r.git('merge', '-q', '--squash', 'work'); r.commit('work (#1)', { date: ago(20) }); pushMain(r)
  const f = await one(t, r.away(), 'unpushed')
  names(f, 'open'); assert.match(f.text, /^1 branch holds/)
})
