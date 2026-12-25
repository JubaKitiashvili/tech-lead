// tests/doctor/work-unpushed.test.mjs
// The checks `no-remote` and `unpushed`: commits that are only on this disk.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beside, fakeHome, gitInFront, makeRepo } from './fixture.mjs'
import { NOW, DAY, URL, ago, branch, cloned, gitAt, lacks, look, names, next, none, one, save, worktree } from './work-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
// ---------------------------------------------------------------- no-remote

test('no-remote: commits without a remote outside this Mac', async t => {
  const r = makeRepo(t, { commit: false })
  await none(t, r, 'no-remote') // no commit yet
  save(r, 200, { a: '1' }); save(r, 89, { a: '2' })
  const f = await one(t, r, 'no-remote')
  assert.equal(f.cls, 'important')
  assert.match(f.text, /2 commits/); assert.match(f.text, /89 days ago/)
  assert.match(next(f).text, /remote/)
  // A folder on this Mac is no other place.
  r.git('init', '-q', '--bare', beside(r, 'backup.git')); r.git('remote', 'add', 'backup', beside(r, 'backup.git')); r.git('push', '-q', 'backup', 'main')
  assert.equal((await one(t, r, 'no-remote')).cls, 'important')
  await none(t, r, 'unpushed')
  r.git('remote', 'add', 'origin', URL)
  await none(t, r, 'no-remote')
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
  assert.equal(next(f).command, "git push -u 'origin' 'feature'")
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

test('a remote whose refs prove nothing: cannot tell, unless all of it is on another one', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]), { env } = fakeHome(t)
  r.git('remote', 'add', 'upstream', 'https://github.com/other-org/demo.git'); r.git('remote', 'set-url', '--push', 'upstream', 'no_push')
  r.away()
  for (const id of ['unpushed', 'stashes']) {
    if (id === 'stashes') { r.write('base.txt', 'stashed\n'); gitAt(r, 30, 'stash', 'push', '-q') }
    const { findings, notChecked } = await look(t, r, id, { env })
    assert.deepEqual(findings, [])
    assert.deepEqual(notChecked.map(n => [n.check, n.kind, n.text.includes("cannot tell what is on 'upstream'")]), [[id, 'needs-you', true]])
  }
  // Everything is on origin: whatever upstream holds, nothing is only here.
  r.git('remote', 'set-url', 'origin', r.remote); r.git('push', '-q', 'origin', 'work'); r.git('stash', 'drop', '-q'); r.away()
  await none(t, r, ['unpushed', 'stashes'], { env })
})

test('nothing to tell about a repository without a commit', async t => {
  const r = makeRepo(t, { commit: false, remote: URL })
  r.git('remote', 'set-url', '--push', 'origin', 'no_push')
  await none(t, r, CHECKS.filter(c => c.group === 'work').map(c => c.id))
})

test('cannot tell keeps what was found before', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), { env } = fakeHome(t)
  await one(t, r, 'unpushed', { env })
  r.git('remote', 'set-url', '--push', 'origin', 'no_push')
  const { findings, notChecked } = await look(t, r, 'unpushed', { env })
  assert.deepEqual([findings.map(f => f.stale), notChecked.length], [[true], 1])
})

test('a remote of which this clone has no record', async t => {
  const r = makeRepo(t, { commit: false, remote: URL })
  await none(t, r, 'unpushed')
  save(r, 1, { a: '1' })
  const f = await one(t, r, 'unpushed')
  assert.equal(f.cls, 'convenient')
  assert.match(f.text, /this clone has no record of what is on the remote/i)
  assert.equal(next(f).command, "git fetch 'origin'")
})

test('over the limit, or unreadable: not compared, and never called safe', async t => {
  const r = cloned(t)
  for (let i = 0; i < 27; i++) branch(r, `b${i}`, [[30 + i, { [`f${i}.txt`]: `${i}\n` }]])
  r.away()
  const { env } = fakeHome(t), many = await look(t, r, 'unpushed', { env })
  assert.match(many.findings[0].text, /25 branches/)
  assert.deepEqual(many.notChecked.map(n => [n.reason, n.kind]), [['not-compared', 'needs-you']])
  assert.match(many.notChecked[0].text, /^2 branches/)
  assert.ok(many.notChecked[0].text.includes("'b26'"), 'the newest are compared first')
  assert.ok(many.findings[0].rev, 'what was compared can be judged')

  const broken = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), state = fakeHome(t).env
  await one(t, broken, 'unpushed', { env: state })
  const tree = broken.git('rev-parse', 'work^{tree}')
  fs.rmSync(path.join(broken.dir, '.git/objects', tree.slice(0, 2), tree.slice(2)), { force: true })
  const { findings, notChecked } = await look(t, broken, 'unpushed', { env: state })
  assert.deepEqual([findings.map(f => f.stale), notChecked.map(n => n.reason)], [[true], ['not-compared']], 'the earlier finding stays')
})

test('out of time: not compared, and what was found before stays', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), { env } = fakeHome(t)
  await one(t, r, 'unpushed', { env })
  const slow = gitInFront(t, 'case "$*" in *ls-tree*) sleep 60;; esac')
  const { findings, notChecked } = await look(t, r, 'unpushed', { env: { ...env, PATH: slow.PATH }, limitMs: 4000 })
  assert.deepEqual([findings.map(f => f.stale), notChecked.map(n => [n.reason, n.kind])], [[true], [['not-compared', 'needs-you']]])
})

test('out of time: a check that waits for the comparison still comes to its end', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), { env } = fakeHome(t)
  worktree(r, 'left', 31)
  const slow = gitInFront(t, 'case "$*" in *ls-tree*) sleep 60;; esac')
  const { findings, notChecked } = await look(t, r, ['unpushed', 'worktrees'], { env: { ...env, PATH: slow.PATH }, limitMs: 4000 })
  assert.deepEqual([findings.map(f => f.check), notChecked.map(n => [n.check, n.reason])], [['worktrees'], [['unpushed', 'not-compared']]])
})

test('300 branches finish in under 5 s', { timeout: 60000 }, async t => {
  const r = cloned(t), base = r.git('rev-parse', 'main')
  const input = Array.from({ length: 300 }, (_, i) => `commit refs/heads/b${i}\ncommitter t <t@example.com> ${Math.floor((NOW - (20 + i) * DAY) / 1000)} +0000\ndata 1\nx\nfrom ${base}\nM 100644 inline f${i}.txt\ndata 2\n${i % 10}\n\n`).join('')
  const made = spawnSync('git', ['-C', r.dir, 'fast-import', '--quiet'], { input })
  assert.equal(made.status, 0, String(made.stderr))
  r.away()
  const begun = Date.now(), { findings } = await look(t, r, CHECKS.filter(c => c.group === 'work').map(c => c.id))
  assert.ok(Date.now() - begun < 5000, `${Date.now() - begun} ms`)
  assert.equal(findings.length, 1)
})

test('names of branches are shown clean, and a command holds only names that git cannot take for more', async t => {
  const odd = { "it's": undefined, '+main': undefined, '-f': undefined, 'ფუნქცია/ა': "git push -u 'origin' 'ფუნქცია/ა'", 'a$(id)': "git push -u 'origin' 'a$(id)'", 'x\u202ey': undefined }
  for (const [name, command] of Object.entries(odd)) {
    const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]])
    r.git('update-ref', `refs/heads/${name}`, 'work'); r.git('branch', '-D', 'work'); r.away()
    const f = await one(t, r, 'unpushed')
    names(f, name.replace('\u202e', ''))
    assert.equal(next(f).command, command, name)
  }
})

test('many branches: a few are named, the rest is a number', async t => {
  const r = cloned(t)
  for (let i = 0; i < 9; i++) branch(r, `b${i}-${'long'.repeat(30)}`, [[30 + i, { [`f${i}.txt`]: `${i}\n` }]])
  const f = await one(t, r.away(), 'unpushed')
  assert.match(f.text, /9 branches/); assert.match(f.text, /6 more/)
  assert.match(f.text, /last fetch/, 'the end of the sentence is still there')
  assert.equal(f.evidence.length, 9)
})
