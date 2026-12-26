// tests/doctor/work-late.test.mjs
// The comparison of `unpushed` when its time runs out. A file of its own, and one test after the other: they stop the clock of
// the whole process, and the end of a scan ends every git that this process started.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fakeHome, gitInFront, REAL_GIT, tempDir } from './fixture.mjs'
import { branch, cloned, look, one, save, worktree } from './work-fixture.mjs'

const TOO_LONG = { timeout: 120000 }, LIMIT_MS = 60000

// `look` with a git that hangs where `when` fits, after `first`. How fast the computer is decides nothing: the clock stands still until
// that call is reached and the others with a limit of their own have ended, and then jumps to the end of its time.
async function lookLate(t, r, ids, { when, first = '', env = fakeHome(t).env }) {
  const reached = path.join(tempDir(t), 'reached'), slow = gitInFront(t, `case "$*" in ${when}) ${first} : > '${reached}'; sleep 600;; esac`)
  const { now } = Date, { setTimeout: start, clearTimeout: stop } = globalThis, begun = now(), waiting = new Map()
  let at = begun, turns = 0
  Date.now = () => at
  globalThis.setTimeout = (call, ms, ...rest) => {
    const timer = { unref: () => timer, ref: () => timer }
    waiting.set(timer, { due: at + (ms || 0), call: () => call(...rest) })
    return timer
  }
  globalThis.clearTimeout = timer => { if (!waiting.delete(timer)) stop(timer) }
  const watch = setInterval(() => {
    if (!fs.existsSync(reached)) return
    const due = Math.min(...[...waiting.values()].map(timer => timer.due))
    // Some turns more: what git printed before is in the pipe, and has to be read.
    if (due < begun + LIMIT_MS / 2 || ++turns < 10) return
    clearInterval(watch)
    at = due
    for (const [timer, { due, call }] of [...waiting]) if (due <= at) { waiting.delete(timer); call() }
  }, 10)
  try { return await look(t, r, ids, { env: { ...env, PATH: slow.PATH } }) } finally {
    clearInterval(watch)
    Date.now = now
    Object.assign(globalThis, { setTimeout: start, clearTimeout: stop })
  }
}
// The call that reads folders of commits.
const FOLDERS = '*"cat-file --batch"'

test('out of time: not compared, and what was found before stays', TOO_LONG, async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away(), { env } = fakeHome(t)
  await one(t, r, 'unpushed', { env })
  const { findings, notChecked } = await lookLate(t, r, 'unpushed', { when: FOLDERS, env })
  assert.deepEqual([findings.map(f => f.stale), notChecked.map(n => [n.reason, n.kind])], [[true], [['not-compared', 'needs-you']]])
})

test('out of time while the remote is read: what was found by then counts', TOO_LONG, async t => {
  const r = branch(branch(cloned(t), 'open', [[30, { 'x.txt': 'x\n' }]]), 'merged', [[29, { 'y.txt': 'y\n' }]])
  save(r, 25, { 'z.txt': 'z\n' })
  save(r, 20, { 'y.txt': 'y\n' }); r.git('push', '-q', 'origin', 'main')
  // Of a tag too nobody may say that it is only here before all of the remote was read.
  branch(r, 'tagged', [[28, { 't.txt': 't\n' }]]); r.git('tag', 'v1', 'tagged'); r.git('branch', '-D', 'tagged'); r.away()
  const { findings, notChecked } = await lookLate(t, r, 'unpushed', { when: '*--since*', first: `'${REAL_GIT}' "$@";` })
  assert.deepEqual([findings, notChecked.map(n => n.reason)], [[], ['not-compared']])
  assert.match(notChecked[0].text, /^1 branch and 1 tag were not compared with the remote in time.*'open' and the tag 'v1'$/)
})

test('out of time: a check that waits for the comparison still comes to its end', TOO_LONG, async t => {
  const r = branch(cloned(t), 'work', [[30, { 'x.txt': 'x\n' }]]).away()
  worktree(r, 'left', 31)
  const { findings, notChecked } = await lookLate(t, r, ['unpushed', 'worktrees'], { when: FOLDERS })
  assert.deepEqual([findings.map(f => f.check), notChecked.map(n => [n.check, n.reason])], [['worktrees'], [['unpushed', 'not-compared']]])
})
