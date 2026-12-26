// tests/doctor/scan-fixture.mjs
// To try a check, or the whole command line, on a repository of fixture.mjs.
//
// fakeCheck(id, run, more?) -> Check: a quick security check that always applies.
// NOTHING: the CheckResult of a check that looked and found that there is nothing to look at: what it
//   had saved is removed.
// NOT_LOOKED: that of a check that could not look: everything it had saved stays.
// scanIn(dir, env, options?) -> Promise<{repo, store, ctx}>: openScan (context.mjs) with 20 s.
// doctor(env, args, {node = [], ...options of spawnSync}?) -> {status, signal, stdout, stderr,
//   json}: the command line in a process of its own, never longer than 30 s. json is null when
//   stdout is not exactly one JSON line. node: arguments for node in front of the script.
// unhurried(check) -> the check with wide limits, for a test that is not about time
// noSlower(input, harmless, prepare, {times = 20, isWall = false}?): prepare(input) gives the work to measure. It may take
//   `times` as long as the same work with a harmless input of the same size, so a busy Mac changes nothing.
//   Measured is the time of the processor; isWall: that of the clock, for work that other programs do
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT } from '../helpers.mjs'
import { openScan } from '../../scripts/lib/doctor/context.mjs'

export const DOCTOR = path.join(ROOT, 'scripts/doctor.mjs')
export const NOTHING = Object.freeze({ done: [], targets: [] })
export const NOT_LOOKED = Object.freeze({ done: [], targets: null })

export const fakeCheck = (id, run, more = {}) => ({
  id, group: 'security', when: 'quick', runsProjectCode: false, needsNetwork: false, needsDatabase: false, timeoutMs: 10000, applies: () => true, run, ...more,
})

// The limits of a check and of the programs that it starts are for the owner, who waits. What a test finds must not depend on
// what else this computer does.
const WIDE_MS = 60000
export const unhurried = check => ({
  ...check, timeoutMs: WIDE_MS, run: ctx => check.run({ ...ctx, tool: (name, args, options = {}) => ctx.tool(name, args, { ...options, timeoutMs: Math.max(options.timeoutMs ?? 0, WIDE_MS / 2) }) }),
})

const LEAST_MS = 150 // below that it is chance
export async function noSlower(input, harmless, prepare, { times = 20, isWall = false } = {}) {
  const clock = isWall ? () => performance.now() : () => { const { user, system } = process.cpuUsage(); return (user + system) / 1000 }
  const taken = []
  for (const each of [harmless, input]) {
    const work = await prepare(each), begun = clock()
    await work()
    taken.push(Math.round(clock() - begun))
  }
  const [usual, ms] = taken
  assert.ok(ms < times * Math.max(usual, LEAST_MS), `${ms} ms, and ${usual} ms with a harmless input`)
}

export const scanIn = (dir, env, options = {}) => openScan(dir, { env, limitMs: 20000, ...options })

export function doctor(env, args, { node = [], ...options } = {}) {
  const r = spawnSync(process.execPath, [...node, DOCTOR, ...args], { encoding: 'utf8', env, cwd: '/', timeout: 30000, killSignal: 'SIGKILL', ...options })
  let json = null
  if (/^[^\n]*\n$/.test(r.stdout)) try { json = JSON.parse(r.stdout) } catch { /* the test shows stdout */ }
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, json }
}
