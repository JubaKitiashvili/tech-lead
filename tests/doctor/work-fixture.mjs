// tests/doctor/work-fixture.mjs
// What the tests of the checks for work that exists only on this disk share. Every age is counted from
// NOW. The remotes are real bare repositories, and get an address outside this computer when all pushes
// are done.
//
// NOW, DAY, URL; ago(days) -> an ISO date; lines(n, {index: text}?) -> a text of n lines
// cloned(t, files?) -> the repo of makeRepo, whose main was pushed 100 days ago, with remote (its folder) and
//   away(url = URL): from now on its remote is outside this computer. clonedPlain(t): one whose path cleaning
//   leaves as it is, so that a command with it is shown
// copied(t, repo): a copy of one that cloned made, with a remote of its own
// save(r, days, files, msg?) commits files `days` ago; branch(r, name, [[days, files]], from?) does so on a new
//   branch and goes back to main; gitAt(r, days, ...args): git with that date for the commits it makes
// pushMain(r): what a push of main leaves here, without the push
// touch(r, file, days): the mtime of a file; worktree(r, name, days, {dir?, args?}) -> dir: a linked
//   worktree whose HEAD and log were last written then
// commitIn(r, dir, ...[files]): a commit for each in that worktree, null deletes a file; rest(r, dir): its HEAD and log are
//   as old again as those of a worktree of 31 days
// look(t, r, ids, {env?, dir?, limitMs?}) -> what the named checks say, unhurried (scan-fixture.mjs) without a limitMs:
//   {findings, notChecked, collapsed}; eachPlace(findings): one for each place of a key; one(...): the
//   one finding, with nothing left open; none(...): neither
// losesNothing(r, f, {onRemote?}?): runs the command that f offers. Every commit, folder and file version that
//   anything in the git folder led to before (a branch, a tag, a stash, a HEAD or a log) must still be led to.
//   onRemote: the address outside this computer is replaced by the real remote for it
// next(f) -> its next step; names(f, ...names) and lacks(f, ...texts): what its text has and has not
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beside, fakeHome, makeRepo } from './fixture.mjs'
import { scanIn, unhurried } from './scan-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { nextFor } from '../../scripts/lib/doctor/next.mjs'
import { runChecks } from '../../scripts/lib/doctor/run.mjs'
import { cleanText } from '../../scripts/lib/doctor/secrets.mjs'

process.env.TMPDIR = '/tmp' // a short path, which cleaning leaves alone more often
export const NOW = Date.parse('2026-12-24T10:00:00Z'), DAY = 86400000
// The findings behind the items: one key in several places is one item.
export const eachPlace = findings => findings.flatMap(f => f.members ?? [f])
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
// What a push of main leaves here. Nothing asks the remote itself, and a real push takes four times as long.
export const pushMain = r => r.git('update-ref', 'refs/remotes/origin/main', 'main')
export const touch = (r, file, days) => fs.lutimesSync(path.join(r.dir, file), new Date(NOW - days * DAY), new Date(NOW - days * DAY))

const START = { 'base.txt': lines(60), 'old.txt': 'old\n' }
let start
export function cloned(t, files) {
  // Six calls of git, made once and then copied.
  return files ? withRemote(made(t, files)) : copied(t, start ??= made(undefined, START))
}
export function copied(t, from) {
  const r = makeRepo(t, { copyOf: from }), config = path.join(r.dir, '.git/config')
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(beside(from, 'remote.git'), beside(r, 'remote.git')))
  return withRemote(r)
}
const withRemote = r => Object.assign(r, { remote: beside(r, 'remote.git'), away: (url = URL) => { r.git('remote', 'set-url', 'origin', url); return r } })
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
    const r = cloned(t), command = `git -C '${r.dir}' worktree remove '${beside(r, 'left')}'`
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
  const { ctx, store } = await scanIn(dir, env, { now: NOW, order: CHECKS.map(c => c.id), limitMs: 60000, ...options })
  const checks = CHECKS.filter(c => [ids].flat().includes(c.id))
  return { ...await runChecks(ctx, options.limitMs === undefined ? checks.map(unhurried) : checks), store }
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

export function losesNothing(r, f, { onRemote = false } = {}) {
  const { command } = next(f), before = ledTo(r)
  assert.ok(command, 'there is a command')
  if (onRemote) r.away(r.remote)
  r.shell(command)
  const after = ledTo(r)
  assert.deepEqual([...before].filter(oid => !after.has(oid)), [], command)
}
// Every object that an id in a file of the git folder leads to. The index is no such file.
function ledTo(r) {
  const root = path.join(r.dir, '.git'), ids = new Set()
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name)
    if (!entry.isFile() || entry.name === 'index' || path.relative(root, file).startsWith('objects/')) continue
    for (const [oid] of fs.readFileSync(file, 'latin1').matchAll(/\b[0-9a-f]{40}\b/g)) if (!/^0+$/.test(oid)) ids.add(oid)
  }
  const ask = (args, input) => {
    const { status, stdout, stderr } = spawnSync('git', ['-C', r.dir, ...args], { input, encoding: 'utf8', maxBuffer: 2 ** 28 })
    assert.equal(status, 0, stderr)
    return stdout.split('\n').filter(Boolean)
  }
  const there = ask(['cat-file', '--batch-check'], [...ids].join('\n')).filter(line => !line.endsWith(' missing')).map(line => line.split(' ')[0])
  return new Set(ask(['rev-list', '--objects', '--no-object-names', '--stdin'], there.join('\n')))
}

// Commits in the worktree, whose log is then as old as before.
export function commitIn(r, dir, ...all) {
  for (const files of all) {
    for (const [file, text] of Object.entries(files)) if (text === null) fs.rmSync(path.join(dir, file)); else fs.writeFileSync(path.join(dir, file), text)
    r.git('-C', dir, 'add', '-A'); gitAt(r, 40, '-C', dir, 'commit', '-q', '--allow-empty', '-m', Object.keys(files).join() || 'nothing')
  }
  rest(r, dir)
}
export function rest(r, dir) {
  const record = r.git('-C', dir, 'rev-parse', '--absolute-git-dir')
  for (const file of ['HEAD', 'logs/HEAD']) fs.utimesSync(path.join(record, file), new Date(NOW - 31 * DAY), new Date(NOW - 31 * DAY))
}
