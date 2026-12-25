// tests/doctor/work-fixture.mjs
// What the tests of the checks for work that exists only on this disk share. Every age is counted from
// NOW. The remotes are real bare repositories, and get an address outside this Mac when all pushes
// are done.
//
// NOW, DAY, URL; ago(days) -> an ISO date; lines(n, {index: text}?) -> a text of n lines
// cloned(t, files?) -> the repo of makeRepo, whose main was pushed 100 days ago, with remote (its folder) and
//   away(url = URL): from now on its remote is outside this Mac. clonedPlain(t): one whose path cleaning
//   leaves as it is, so that a command with it is shown
// save(r, days, files, msg?) commits files `days` ago; branch(r, name, [[days, files]], from?) does so on a new
//   branch and goes back to main; gitAt(r, days, ...args): git with that date for the commits it makes
// touch(r, file, days): the mtime of a file; worktree(r, name, days, {dir?, args?}) -> dir: a linked
//   worktree whose HEAD and log were last written then
// look(t, r, ids, {env?, dir?}) -> what the named checks say: {findings, notChecked, collapsed}; one(...): the
//   one finding, with nothing left open; none(...): neither
// next(f) -> its next step; names(f, ...names) and lacks(f, ...texts): what its text has and has not
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { beside, fakeHome, makeRepo } from './fixture.mjs'
import { scanIn } from './scan-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { nextFor } from '../../scripts/lib/doctor/next.mjs'
import { runChecks } from '../../scripts/lib/doctor/run.mjs'
import { cleanText } from '../../scripts/lib/doctor/secrets.mjs'

process.env.TMPDIR = '/tmp' // a short path, which cleaning leaves alone more often
export const NOW = Date.parse('2026-12-24T10:00:00Z'), DAY = 86400000
export const URL = 'https://github.com/example-org/demo.git'
export const ago = days => new Date(NOW - days * DAY).toISOString()
export const lines = (n, changed = {}) => `${Array.from({ length: n }, (_, i) => changed[i] ?? `line ${i}`).join('\n')}\n`

// git with the dates of `days` ago, for the commands that make commits on their own.
export function gitAt(r, days, ...args) {
  const set = { GIT_COMMITTER_DATE: ago(days), GIT_AUTHOR_DATE: ago(days) }
  Object.assign(process.env, set)
  try { return r.git(...args) } finally { for (const name of Object.keys(set)) delete process.env[name] }
}
export const save = (r, days, files, msg = 'work') => {
  for (const [file, text] of Object.entries(files)) r.write(file, text)
  return r.commit(msg, { date: ago(days) })
}
export const touch = (r, file, days) => fs.lutimesSync(path.join(r.dir, file), new Date(NOW - days * DAY), new Date(NOW - days * DAY))

const START = { 'base.txt': lines(60), 'old.txt': 'old\n' }
let start
export function cloned(t, files) {
  // Six calls of git, made once and then copied.
  if (!files) start ??= made(undefined, START)
  const r = files ? made(t, files) : makeRepo(t, { copyOf: start }), remote = beside(r, 'remote.git')
  if (!files) {
    const config = path.join(r.dir, '.git/config')
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(beside(start, 'remote.git'), remote))
  }
  return Object.assign(r, { remote, away: (url = URL) => { r.git('remote', 'set-url', 'origin', url); return r } })
}
function made(t, files) {
  const r = makeRepo(t, { commit: false }), remote = beside(r, 'remote.git')
  save(r, 100, files, 'base')
  r.git('init', '-q', '--bare', '-b', 'main', '--template=', remote)
  r.git('remote', 'add', 'origin', remote)
  r.git('push', '-q', '-u', 'origin', 'main')
  return r
}
export function clonedPlain(t) {
  for (;;) {
    const r = cloned(t), command = `git -C '${r.dir}' worktree remove '${beside(r, 'free')}'`
    if (cleanText(command, 500) === command) return r
  }
}
export function branch(r, name, commits, from = 'main') {
  r.git('checkout', '-q', '-b', name, from)
  for (const [days, files] of commits) save(r, days, files)
  r.git('checkout', '-q', 'main')
  return r
}

export async function look(t, r, ids, { env = fakeHome(t).env, dir = r.dir, ...options } = {}) {
  const { ctx, store } = await scanIn(dir, env, { now: NOW, order: CHECKS.map(c => c.id), ...options })
  return { ...await runChecks(ctx, CHECKS.filter(c => [ids].flat().includes(c.id))), store }
}
export async function one(t, r, id, options) {
  const { findings, notChecked } = await look(t, r, id, options)
  assert.deepEqual(notChecked.filter(n => n.kind === 'needs-you'), [], 'nothing is left open')
  assert.equal(findings.length, 1, `one finding of ${id}`)
  assert.equal(findings[0].check, id)
  return findings[0]
}
export async function none(t, r, id, options) {
  const { findings, notChecked } = await look(t, r, id, options)
  assert.deepEqual([findings.map(f => f.text), notChecked.filter(n => n.kind === 'needs-you')], [[], []])
}
export const next = f => nextFor(f.fix, { ...f.fixFacts, path: f.path })
export const names = (f, ...all) => { for (const name of all) assert.ok(f.text.includes(`'${name}'`), `${name} in: ${f.text}`) }
export const lacks = (f, ...all) => { for (const name of all) assert.ok(!f.text.includes(name), `no ${name} in: ${f.text}`) }

export function worktree(r, name, days, { dir = beside(r, name), args = ['-b', name] } = {}) {
  r.git('worktree', 'add', '-q', ...args, dir)
  const record = r.git('-C', dir, 'rev-parse', '--absolute-git-dir')
  for (const file of ['HEAD', 'logs/HEAD']) fs.utimesSync(path.join(record, file), new Date(NOW - days * DAY), new Date(NOW - days * DAY))
  return dir
}
