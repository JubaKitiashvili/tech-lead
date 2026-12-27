// tests/doctor/work-compared.test.mjs
// The check `unpushed`: what could not be compared, many branches, and names.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beside, fakeHome, makeRepo } from './fixture.mjs'
import { DAY, NOW, URL, branch, cloned, gitAt, look, losesNothing, names, next, none, one, pushMain, save } from './work-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'

test('the commands for branches and for a remote without a record lose nothing', async t => {
  const r = branch(branch(cloned(t), 'one', [[30, { 'x.txt': 'x\n' }]]), 'two', [[40, { 'y.txt': 'y\n' }]])
  const f = await one(t, r.away(), 'unpushed')
  assert.equal(next(f).command, "git push -u 'origin' 'refs/heads/two:refs/heads/two' 'refs/heads/one:refs/heads/one'", 'the oldest first')
  losesNothing(r, f, { onRemote: true })
  await none(t, r.away(), 'unpushed')

  const fresh = cloned(t)
  fresh.git('update-ref', '-d', 'refs/remotes/origin/main')
  losesNothing(fresh, await one(t, fresh.away(), 'unpushed'), { onRemote: true })
  await none(t, fresh.away(), 'unpushed')
})

test('a remote whose refs prove nothing: cannot tell, unless all of it is on another one', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]), { env } = fakeHome(t)
  r.git('remote', 'add', 'upstream', 'https://github.com/other-org/demo.git'); r.git('remote', 'set-url', '--push', 'upstream', 'no_push')
  r.away()
  for (const id of ['unpushed', 'stashes']) {
    if (id === 'stashes') { r.write('base.txt', 'stashed\n'); gitAt(r, 30, 'stash', 'push', '-q') }
    const { findings, notChecked } = await look(t, r, id, { env })
    assert.deepEqual(findings, [])
    assert.deepEqual(notChecked.map(n => [n.check, n.kind, n.text.includes("cannot tell what is on 'upstream'") && n.text.includes('(git remote lists the remotes') && !n.text.includes('-v')]), [[id, 'needs-you', true]])
  }
  // Everything is on origin: whatever upstream holds, nothing is only here.
  r.git('remote', 'set-url', 'origin', r.remote); r.git('push', '-q', 'origin', 'work'); r.git('stash', 'drop', '-q'); r.away()
  await none(t, r, ['unpushed', 'stashes'], { env })
})

test('what a tracking ref of a remote that cannot be pushed to holds is not only here', async t => {
  const r = cloned(t); branch(r, 'theirs', [[30, { 'x.txt': 'x\n' }]]); r.git('tag', 'v1', 'theirs')
  r.git('remote', 'add', 'upstream', 'https://github.com/other-org/demo.git'); r.git('remote', 'set-url', '--push', 'upstream', 'no_push')
  r.git('update-ref', 'refs/remotes/upstream/main', 'theirs'); r.git('branch', '-q', '-D', 'theirs'); r.away()
  // A squash there is a proof too.
  branch(r, 'work', [[29, { 'y.txt': 'y\n' }]]); r.git('checkout', '-q', '--detach', 'upstream/main'); save(r, 20, { 'y.txt': 'y\n' }); r.git('update-ref', 'refs/remotes/upstream/main', 'HEAD'); r.git('checkout', '-q', 'main')
  r.write('base.txt', 'stashed\n'); gitAt(r, 30, 'stash', 'push', '-q'); r.git('update-ref', 'refs/remotes/upstream/wip', 'stash@{0}')
  await none(t, r, ['unpushed', 'stashes'])
  // When a push goes to a folder on this computer, such a ref proves nothing.
  r.git('init', '-q', '--bare', beside(r, 'backup.git')); r.git('remote', 'set-url', '--push', 'upstream', beside(r, 'backup.git'))
  for (const push of [beside(r, 'backup.git'), 'ssh://git@localhost/backup/r.git', 'ext::git-receive-pack /backup/r.git']) {
    r.git('remote', 'set-url', '--push', 'upstream', push)
    const { findings, notChecked } = await look(t, r, 'unpushed')
    assert.deepEqual([findings, notChecked.map(n => n.reason)], [[], ['remote-unknown']], push)
  }
})

test('a damaged branch does not cost the others their comparison', async t => {
  const r = branch(branch(cloned(t), 'broken', [[30, { 'x.txt': 'x\n' }]]), 'merged', [[40, { 'y.txt': 'y\n' }]])
  save(r, 20, { 'y.txt': 'y\n' }); pushMain(r); r.away()
  const tree = r.git('rev-parse', 'broken^{tree}')
  fs.rmSync(path.join(r.dir, '.git/objects', tree.slice(0, 2), tree.slice(2)), { force: true })
  const { findings, notChecked } = await look(t, r, 'unpushed')
  assert.deepEqual([findings, notChecked.map(n => n.reason)], [[], ['not-compared']])
  assert.match(notChecked[0].text, /^1 branch was not compared .*'broken'/)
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
  assert.equal(next(f).command, "git fetch --no-prune 'origin'")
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

test('300 branches finish in under 5 s', { timeout: 60000 }, async t => {
  const r = cloned(t), base = r.git('rev-parse', 'main')
  const input = Array.from({ length: 300 }, (_, i) => `commit refs/heads/b${i}\ncommitter t <t@example.com> ${Math.floor((NOW - (20 + i) * DAY) / 1000)} +0000\ndata 1\nx\nfrom ${base}\nM 100644 inline f${i}.txt\ndata 2\n${i % 10}\n\n`).join('')
    + Array.from({ length: 30 }, (_, i) => `commit refs/tags/v${i}\ncommitter t <t@example.com> ${Math.floor((NOW - (20 + i) * DAY) / 1000)} +0000\ndata 1\nx\nfrom ${base}\nM 100644 inline t${i}.txt\ndata 2\n${i % 10}\n\n`).join('')
  const made = spawnSync('git', ['-C', r.dir, 'fast-import', '--quiet'], { input })
  assert.equal(made.status, 0, String(made.stderr))
  r.away()
  const begun = Date.now(), { findings, notChecked } = await look(t, r, CHECKS.filter(c => c.group === 'work').map(c => c.id))
  assert.ok(Date.now() - begun < 5000, `${Date.now() - begun} ms`)
  assert.deepEqual([findings.map(f => f.rule).sort(), notChecked.map(n => n.text.split(' were')[0])], [['tags', 'unpushed'], ['275 branches']])
})

test('names of branches are shown clean, and a command holds only names that git cannot take for more', async t => {
  const pushOf = name => `git push -u 'origin' 'refs/heads/${name}:refs/heads/${name}'`, odd = { "it's": undefined, '+main': pushOf('+main'), '-f': pushOf('-f'), 'ფუნქცია/ა': pushOf('ფუნქცია/ა'), 'a$(id)': pushOf('a$(id)'), 'x\u202ey': undefined }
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
