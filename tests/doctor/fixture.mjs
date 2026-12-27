// tests/doctor/fixture.mjs
// Real repositories in temporary folders for the doctor's tests.
//
// makeRepo(t, {files?, commit = true, remote?, copyOf?}) -> {dir, git(...args), write(path, text),
//   commit(msg, {date?}), shell(line)}: a repository on branch main. files ({path: text}) are written and,
//   unless commit is false, committed. remote is the URL of `origin`; nothing is fetched. git
//   returns stdout, trimmed, and throws when git fails. date sets both dates of the commit.
//   shell runs a command line as its owner would, in the repository or, when the line names one, outside
//   it, and throws when it fails.
//   copyOf: a repository made earlier; this one is a copy of it and of all that lies beside it.
// fakeHome(t) -> {home, state, env}: an empty home and state folder, and an environment that
//   names them and nothing else of the owner's except PATH.
// tempDir(t) -> path: an empty folder, removed after the test, links in its path resolved. Without t it is
//   removed when the process ends. What a stopped test could not remove goes then too, and only a
//   SIGKILL leaves something behind.
// script(file, body) -> file: writes an executable shell script and the folders above it.
// STATUS: arguments of a git status that lists every file.
// beside(repo, name) -> path: in the folder that holds the repository, removed with it.
// REAL_GIT: the file of the git on PATH.
// gitHas(major, minor) -> boolean: the git on PATH is this version or a newer one. For what an older git does not
//   have; a test that asks says what is true there instead.
// plainGit(cwd, args, env = {}) -> result of spawnSync: git without any of the doctor's
//   protection, to show that a trap works.
// gitInFront(t, body) -> env: an environment whose git is a script in front of the real one. body
//   runs first and sees "$@".
// pushed(repo, url, {name = 'origin', commit = 'HEAD', branch = 'main'}?): what a fetch from a remote at
//   this address would have left: the remote, and a tracking ref on the commit. Nothing is fetched.
// deletedBranch(repo, url, {amended}?) -> oid: a pull request that was merged as one commit and whose branch is gone
//   on the remote, after `fetch --prune`; the local branch `feature` is still there. The oid is that of a
//   file that only its first commit had; amended: the second one replaced it by a force-push. The remote is a real one beside the repository; at the end
//   its address is url.
// pidsIn(file) -> [number]: the numbers that shell scripts have written there with "echo $$", whole lines only
// gone(pids, what?) -> Promise: these processes have ended, or end within ten seconds. A stopped one is there
//   until the system has cleared it away, and on a busy computer that takes a moment. What would still run was
//   made to sleep far longer, so a program that nobody stopped is always seen.
// commitObject(repo, path) -> oid: the version of a file that HEAD has.
// treeHash(dir) -> string: changes when the content, mtime, inode or mode of a file below dir
//   changes, .git included, or when one appears or goes. .git/sharedindex.* counts without its
//   mtime: git itself refreshes that date on a read.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import '../helpers.mjs'

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  // Maintenance runs on in the background and removes the worktree records that tests make by hand.
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'maintenance.auto', GIT_CONFIG_VALUE_0: 'false', GIT_CONFIG_KEY_1: 'gc.auto', GIT_CONFIG_VALUE_1: '0',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
}

export const STATUS = ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames']
export const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
const [, MAJOR, MINOR] = spawnSync(REAL_GIT, ['--version'], { encoding: 'utf8' }).stdout.match(/^git version (\d+)\.(\d+)/).map(Number)
export const gitHas = (major, minor) => MAJOR > major || (MAJOR === major && MINOR >= minor)
export const beside = (r, name) => path.join(path.dirname(r.dir), name)
export const plainGit = (cwd, args, env = {}) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/var/empty', ...env } })

export function gitInFront(t, body) {
  const { env } = fakeHome(t), bin = tempDir(t)
  script(path.join(bin, 'git'), `[ "$1" = --exec-path ] && { echo '${bin}'; exit; }\n${body}\nexec '${REAL_GIT}' "$@"`)
  return { ...env, PATH: `${bin}:${env.PATH}` }
}

const folders = new Set()
function remove(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch {
    spawnSync('chmod', ['-R', 'u+rwX', dir]) // a test took the rights of a folder away
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  folders.delete(dir)
}
const removeAll = () => { for (const dir of folders) try { remove(dir) } catch { /* the next one */ } }
process.once('exit', removeAll)
// When `node --test` is killed, the next line for it ends this process without an 'exit'.
process.on('uncaughtExceptionMonitor', e => { if (e?.code === 'EPIPE') removeAll() })
// `node --test` can send a second signal while the folders go, so the handler stays until they are gone.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { removeAll(); process.removeAllListeners(signal); process.kill(process.pid, signal) })

export function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tl-doctor-test-')))
  folders.add(dir)
  t?.after(() => remove(dir))
  return dir
}

export function script(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return file
}

export function makeRepo(t, { files = {}, commit = true, remote, copyOf } = {}) {
  const dir = path.join(tempDir(t), 'repo')
  if (copyOf) fs.cpSync(path.dirname(copyOf.dir), path.dirname(dir), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
  else fs.mkdirSync(dir)
  const run = (args, env = {}) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...GIT_ENV, ...env } })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.error}`)
    return r.stdout.trim()
  }
  const repo = {
    dir,
    git: (...args) => run(args),
    write(rel, text) {
      const file = path.join(dir, rel)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    },
    shell(line) {
      const r = spawnSync('/bin/sh', ['-c', line], { cwd: line.startsWith('git -C ') ? '/' : dir, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } })
      if (r.status !== 0) throw new Error(`${line}: ${r.stderr}`)
    },
    commit(msg, { date } = {}) {
      run(['add', '-A'])
      run(['commit', '-q', '--allow-empty', '-m', msg], date && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
      // The files say it too, and thousands of calls of git less are seconds less.
      const [, ref] = /^ref: (.+)\n$/.exec(fs.readFileSync(path.join(dir, '.git/HEAD'), 'utf8')) ?? []
      try { return fs.readFileSync(path.join(dir, '.git', ref), 'utf8').trim() } catch { return run(['rev-parse', 'HEAD']) }
    },
  }
  if (copyOf) return repo
  run(['init', '-q', '-b', 'main', '--template=']) // without the examples for hooks
  for (const [rel, text] of Object.entries(files)) repo.write(rel, text)
  if (commit) repo.commit('first')
  if (remote) run(['remote', 'add', 'origin', remote])
  return repo
}

export function fakeHome(t) {
  const dir = tempDir(t)
  const home = path.join(dir, 'home'), state = path.join(dir, 'state')
  fs.mkdirSync(home)
  fs.mkdirSync(state)
  return { home, state, env: { PATH: process.env.PATH, HOME: home, TECH_LEAD_STATE: state } }
}

export function pushed(repo, url, { name = 'origin', commit = 'HEAD', branch = 'main' } = {}) {
  repo.git('remote', 'add', name, url)
  repo.git('update-ref', `refs/remotes/${name}/${branch}`, commit)
}

export function deletedBranch(repo, url, { amended = false } = {}) {
  const remote = beside(repo, 'remote.git')
  repo.git('init', '-q', '--bare', '-b', 'main', remote)
  repo.git('remote', 'add', 'origin', remote)
  repo.git('push', '-q', '-u', 'origin', 'main')
  repo.git('checkout', '-q', '-b', 'feature')
  repo.write('feature.txt', 'with a key\n'); repo.commit('one')
  const oid = commitObject(repo, 'feature.txt')
  if (amended) repo.git('push', '-q', '-u', 'origin', 'feature')
  repo.write('feature.txt', 'without\n')
  if (amended) { repo.git('add', '-A'); repo.git('commit', '-q', '--amend', '-m', 'one again') } else repo.commit('two')
  repo.git('push', '-q', '--force', '-u', 'origin', 'feature')
  repo.git('checkout', '-q', 'main')
  repo.git('merge', '-q', '--squash', 'feature'); repo.commit('feature (#1)')
  repo.git('push', '-q', 'origin', 'main')
  repo.git('-C', remote, 'update-ref', '-d', 'refs/heads/feature')
  repo.git('fetch', '-q', '--prune')
  repo.git('remote', 'set-url', 'origin', url)
  return oid
}

export const pidsIn = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(0, -1).flatMap(line => line.split(' ')).map(Number) : [])
// In a container the first process may be one that never clears away what has ended: state Z on Linux.
const isEnded = pid => { try { return /^[ZX]/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)) } catch { return false } }
const alive = pid => { try { process.kill(pid, 0); return !isEnded(pid) } catch { return false } }
export async function gone(pids, what) {
  assert.ok(pids.length > 0 && pids.every(pid => pid > 1), 'the numbers of the processes')
  for (const until = Date.now() + 10000; pids.some(alive) && Date.now() < until;) await sleep(20)
  assert.deepEqual(pids.filter(alive), [], what)
}

export const commitObject = (repo, file) => repo.git('rev-parse', `HEAD:${file}`)

export function treeHash(dir) {
  const hash = crypto.createHash('sha256')
  const walk = folder => {
    for (const name of fs.readdirSync(folder).sort()) {
      const file = path.join(folder, name), rel = path.relative(dir, file)
      const st = fs.lstatSync(file, { bigint: true })
      const mtime = /(?:^|\/)\.git\/(?:.*\/)?sharedindex\.[^/]*$/.test(rel) ? '' : st.mtimeNs
      // A folder's own mtime is left out; what appears in it or goes is seen by name.
      hash.update(`${JSON.stringify(rel)} ${st.mode} ${st.isDirectory() ? '' : `${st.ino} ${mtime}`}\n`)
      if (st.isDirectory()) walk(file)
      else if (st.isSymbolicLink()) hash.update(fs.readlinkSync(file))
      else if (st.isFile()) hash.update(crypto.createHash('sha256').update(fs.readFileSync(file)).digest())
    }
  }
  walk(dir)
  return hash.digest('hex')
}
