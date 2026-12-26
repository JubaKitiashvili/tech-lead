// tests/doctor/work-late.test.mjs
// The comparison of `unpushed` when its time runs out. These tests do nothing but wait, so they have a file of their
// own, which runs beside the others. Not in one process: the end of a scan ends every git that this process started.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fakeHome, gitInFront, REAL_GIT } from './fixture.mjs'
import { branch, cloned, look, one, save, worktree } from './work-fixture.mjs'

// The call that reads folders of commits.
const SLOW = 'case "$*" in *"cat-file --batch") sleep 600;; esac'

// All that comes before the call that hangs has to fit in, also on a busy Mac: a multiple of what a scan takes that nothing holds up.
async function limitFor(t, r, ids) {
  const begun = performance.now()
  await look(t, r, ids)
  return Math.max(4000, 8 * (performance.now() - begun))
}

test('out of time: not compared, and what was found before stays', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), { env } = fakeHome(t)
  await one(t, r, 'unpushed', { env })
  const slow = gitInFront(t, SLOW)
  const { findings, notChecked } = await look(t, r, 'unpushed', { env: { ...env, PATH: slow.PATH }, limitMs: await limitFor(t, r, 'unpushed') })
  assert.deepEqual([findings.map(f => f.stale), notChecked.map(n => [n.reason, n.kind])], [[true], [['not-compared', 'needs-you']]])
})

test('out of time while the remote is read: what was found by then counts', async t => {
  const r = branch(branch(cloned(t), 'open', [[30, { 'x.txt': 'x\n' }]]), 'merged', [[29, { 'y.txt': 'y\n' }]])
  save(r, 25, { 'z.txt': 'z\n' })
  save(r, 20, { 'y.txt': 'y\n' }); r.git('push', '-q', 'origin', 'main')
  // Of a tag too nobody may say that it is only here before all of the remote was read.
  branch(r, 'tagged', [[28, { 't.txt': 't\n' }]]); r.git('tag', 'v1', 'tagged'); r.git('branch', '-D', 'tagged'); r.away()
  const slow = gitInFront(t, `case "$*" in *--since*) '${REAL_GIT}' "$@"; sleep 600;; esac`)
  const { findings, notChecked } = await look(t, r, 'unpushed', { env: slow, limitMs: await limitFor(t, r, 'unpushed') })
  assert.deepEqual([findings, notChecked.map(n => n.reason)], [[], ['not-compared']])
  assert.match(notChecked[0].text, /^1 branch and 1 tag were not compared with the remote in time.*'open' and the tag 'v1'$/)
})

test('out of time: a check that waits for the comparison still comes to its end', async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), { env } = fakeHome(t)
  worktree(r, 'left', 31)
  const slow = gitInFront(t, SLOW)
  const { findings, notChecked } = await look(t, r, ['unpushed', 'worktrees'], { env: { ...env, PATH: slow.PATH }, limitMs: await limitFor(t, r, ['unpushed', 'worktrees']) })
  assert.deepEqual([findings.map(f => f.check), notChecked.map(n => [n.check, n.reason])], [['worktrees'], [['unpushed', 'not-compared']]])
})
