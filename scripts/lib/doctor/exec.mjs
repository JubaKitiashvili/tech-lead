// scripts/lib/doctor/exec.mjs
// How the doctor starts a program. The scanned project may be hostile, so a program that lies
// inside it is never run, whatever PATH says, and a child sees only the variables named here.
//
// childEnv(env, roots) -> object: the few variables of env a child may see, PATH cleaned. A
//   caller that needs one more for a tool adds it to the result.
// cleanPath(PATH, roots) -> string: PATH without empty, relative and missing folders, folders
//   inside a root, and any node_modules/.bin.
// isInside(file, roots) -> boolean: file, links resolved, is one of the roots or below one. A
//   file that does not resolve counts as inside, and so does every file while a root is there and
//   cannot be looked at.
// findTool(cmd, PATH, roots) -> file | null: the first program of that name in PATH whose real
//   path is not inside a root.
// tool(cmd, args, options) -> Promise<{code, signal, stdout, stderr, missing, timedOut}>: runs
//   the program called cmd from the cleaned PATH, in its own process group. Options:
//     roots      the folders nothing may be run from (git-read.mjs findRoots); required
//     timeoutMs  after it the whole group is killed and timedOut is true; required
//     env        the WHOLE environment of the child, made with childEnv; its default is
//                childEnv(process.env, roots). PATH is cleaned again in any case
//     cwd        default '/'
//     input      string, Buffer, or a sync or async iterable of them; stdin is empty without it
//     onStdout   gets each piece (Buffer); the next piece waits for its promise. No size limit,
//                and stdout in the result is empty
//     buffer     stdout in the result is a Buffer instead of text
//   missing: no such program outside the roots. It rejects when a program cannot be started,
//   when input or onStdout throws (the group is killed first), and with code TOO_MUCH_OUTPUT
//   when more than 64 MB would have to be kept. Nothing a child prints is logged.
// runOwn(script, args, {timeoutMs}) -> Promise<boolean>: runs a script of this plugin with this node and the owner's whole
//   environment, in '/', without its output. true when it ended with 0. At timeoutMs it is asked to stop, and killed 2 s later
// stopTools(): kills every program that `tool` has started and that still runs, with its group. For
//   the end of a scan, so that nothing outlives it, whatever a check left behind.
// withTempFolder(fn, {roots = []}) -> Promise: calls fn(folder) with a new empty folder (0700) and removes it
//   afterwards, also when fn throws. It never lies in one of roots, the folders of the scanned project; when every
//   place for such folders does, it rejects with code NO_TEMP.
import { isUtf8 } from 'node:buffer'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const KEPT = [
  'HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'XDG_CONFIG_HOME', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
  ...['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap(name => [name, name.toUpperCase()]),
]
const KEPT_LOCALE = /^LC_[A-Z]+$/
const MAX_KEPT_OUTPUT = 64 * 1024 * 1024
const MAX_TIMER_MS = 2 ** 31 - 1 // a longer timer would fire at once
const REAP_MS = 1000
const running = new Set() // the children of `tool`

export function childEnv(env, roots) {
  const out = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (KEPT.includes(name) || KEPT_LOCALE.test(name))) out[name] = value
  }
  out.PATH = cleanPath(env.PATH, roots)
  return out
}

export function cleanPath(PATH, roots) {
  return (PATH ?? '').split(':')
    .filter(dir => path.isAbsolute(dir) && !isInBin(dir) && !isInside(dir, roots))
    .join(':')
}

function isInBin(dir) {
  return [dir, realPath(dir) ?? ''].some(p => path.normalize(`${p}/`).includes('/node_modules/.bin/'))
}

// The native form also gives the true letter case, which the other one does not. null: we cannot
// tell, also when the name is not valid text and would reach us changed.
function realPath(file) {
  try {
    const bytes = fs.realpathSync.native(file, { encoding: 'buffer' })
    return isUtf8(bytes) ? bytes.toString('utf8') : null
  } catch { return null }
}

// Folders are compared by device and inode: on macOS one folder has several names (letter case,
// Unicode form, /System/Volumes/Data). null: there is nothing; undefined: we cannot tell.
function identity(file) {
  try {
    const s = fs.statSync(file, { bigint: true })
    return `${s.dev}:${s.ino}`
  } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : undefined }
}

export function isInside(file, roots) {
  const real = realPath(file)
  if (real === null) return true
  const ids = new Set(roots.map(identity))
  if (ids.has(undefined)) return true
  ids.delete(null)
  for (let p = real; ; p = path.dirname(p)) {
    const id = identity(p)
    if (id == null || ids.has(id)) return true
    if (p === path.dirname(p)) return false
  }
}

export function findTool(cmd, PATH, roots) {
  for (const dir of PATH.split(':').filter(Boolean)) {
    const file = path.join(dir, cmd)
    try {
      if (!fs.statSync(file).isFile()) continue
      fs.accessSync(file, fs.constants.X_OK)
    } catch { continue }
    if (!isInside(file, roots)) return file
  }
  return null
}

export async function tool(cmd, args, { input, onStdout, buffer = false, env, cwd = '/', timeoutMs, roots } = {}) {
  if (!Array.isArray(roots)) throw new TypeError('tool: roots is required')
  if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs)) throw new TypeError('tool: timeoutMs is required')
  if (!/^[\w.-]+$/.test(cmd)) throw new TypeError('tool: cmd is a name, not a path')

  const kept = [], keptErr = []
  const result = more => ({
    code: null, signal: null, missing: false, timedOut: false, ...more,
    stdout: buffer ? Buffer.concat(kept) : Buffer.concat(kept).toString('utf8'),
    stderr: Buffer.concat(keptErr).toString('utf8'),
  })
  const vars = { ...(env ?? childEnv(process.env, roots)) }
  vars.PATH = cleanPath(vars.PATH, roots)
  const file = findTool(cmd, vars.PATH, roots)
  if (!file) return result({ missing: true })
  if (timeoutMs <= 0) return result({ timedOut: true })

  const child = spawn(file, args, {
    cwd, env: vars, detached: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
  running.add(child)
  const run = { over: false }
  const ended = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  // stdout is read while the input is still being written, so neither side can block the other.
  const work = Promise.all([
    ended,
    drain(child.stdout, onStdout ?? keepIn(kept), run),
    drain(child.stderr, keepIn(keptErr), run),
    input === undefined ? null : feed(child.stdin, input, ended),
  ])
  let timer, finished = false
  const late = new Promise(resolve => { timer = setTimeout(resolve, Math.min(timeoutMs, MAX_TIMER_MS)) })
  try {
    const all = await Promise.race([work, late])
    finished = true
    if (!all) {
      killGroup(child)
      const how = await Promise.race([ended, sleep(REAP_MS, {}, { ref: false })])
      return result({ ...how, timedOut: true })
    }
    return result(all[0])
  } catch (e) {
    // The file is there, so this is a script whose interpreter is not.
    if (e.code === 'ENOENT' && e.syscall?.startsWith('spawn') && fs.existsSync(cwd)) return result({ missing: true })
    throw e
  } finally {
    clearTimeout(timer)
    run.over = true
    running.delete(child)
    work.catch(() => {})
    if (!finished) killGroup(child)
  }
}

export function runOwn(script, args, { env, timeoutMs }) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, ...args], { cwd: '/', env, stdio: 'ignore' })
    const timers = [setTimeout(() => child.kill('SIGTERM'), timeoutMs), setTimeout(() => child.kill('SIGKILL'), timeoutMs + 2000)]
    const end = isGood => { timers.forEach(clearTimeout); resolve(isGood) }
    child.once('error', () => end(false))
    child.once('exit', code => end(code === 0))
  })
}

export function stopTools() {
  for (const child of running) killGroup(child)
}

function killGroup(child) {
  if (child.pid) {
    try { process.kill(-child.pid, 'SIGKILL') } catch { /* all of it has ended */ }
  }
  // A process that left the group may still hold the pipes open.
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy()
}

function keepIn(list) {
  let size = 0
  return piece => {
    size += piece.length
    if (size > MAX_KEPT_OUTPUT) throw Object.assign(new Error('a tool printed more than 64 MB'), { code: 'TOO_MUCH_OUTPUT' })
    list.push(piece)
  }
}

async function drain(stream, take, run) {
  try {
    for await (const piece of stream) {
      if (run.over) return
      await take(piece)
      if (run.over) return
    }
  } catch (e) {
    // The stream was closed under us: the timeout, or a program that did not start.
    if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw e
  }
}

// Writes input to stdin at the pace the child reads it. A child that stops reading or ends early
// is no error: the rest of the input is left unread, also when its next piece never comes.
async function feed(stdin, input, ended) {
  stdin.on('error', () => {}) // EPIPE; 'close' follows
  if (typeof input === 'string' || Buffer.isBuffer(input)) { stdin.end(input); return }
  let gone = false, wake = () => {}
  const leave = () => { gone = true; wake() }
  stdin.once('close', leave)
  ended.then(leave, leave)
  const waitFor = start => new Promise((resolve, reject) => { wake = resolve; start(resolve, reject) })

  const pieces = input[Symbol.asyncIterator]?.() ?? input[Symbol.iterator]()
  while (!gone) {
    const next = await waitFor((resolve, reject) => { Promise.resolve(pieces.next()).then(resolve, reject) })
    if (gone) break
    if (next.done) { stdin.end(); return }
    if (!stdin.write(next.value) && !gone) await waitFor(resolve => { stdin.once('drain', resolve) })
  }
  // Not awaited: a generator that waits for something answers only after that.
  Promise.resolve(pieces.return?.()).catch(() => {})
}

export async function withTempFolder(fn, { roots = [] } = {}) {
  const place = [os.tmpdir(), '/tmp', '/var/tmp'].find(dir => !isInside(dir, roots))
  if (!place) throw Object.assign(new Error('no place for temporary files outside the project'), { code: 'NO_TEMP' })
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(place, 'tl-doctor-')))
  try {
    return await fn(folder)
  } finally {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  }
}
