// scripts/lib/doctor/context.mjs
// What a check may use: ctx. Everything in it has a time limit, starts nothing of the project and
// ends with the check, so a check needs no protection of its own.
//
// openProject(dir, {env, now, deadline, order}) -> Promise<{repo, store, resolveSshHost}>: the
//   repository and its state, opened in the one way that `scan` and `judge` share: the same order
//   and the same names of ssh hosts, else the two would see different classes. order: check ids.
//   Throws what openRepo and openState throw.
// openScan(dir, {env, now, limitMs, order, offline}) -> Promise<{repo, store, ctx}>: one scan. now:
//   what the clock says, for everything that is compared or saved. limitMs: how long the scan may
//   take from this call on, in real time.
// For run.mjs: insideOf(ctx) -> the scan behind a ctx from openScan; its end() ends that ctx. contextFor(scan, {timeoutMs,
//   needsNetwork}) -> {ctx, cutAt, end()}: the ctx of one check.
// isVersion(bytes, oid) -> boolean: git keeps these bytes under this id
//
// ctx = {
//   repo         from openRepo. git and gitIn wait until fewer than four git processes run, and
//                end with the check. A chain (one git that reads what another one prints) has at
//                most four calls, all started in the same tick: then no two chains wait for each
//                other. Inside `onStdout` or `input` of one, git, gitIn, files, texts and onRemotes
//                are a TypeError
//   env          the owner's environment. Never for a child: that is childEnv(ctx.env, ctx.repo.roots)
//   home, configDir   the home folder, and the one of Claude Code
//   now          milliseconds; the only clock for ages, and for scanString, judgeValue and jwtKind
//   left()       milliseconds of real time until the check has to be done. At 0 its processes are
//                ended and every function here throws TIMEOUT; then there is a short rest, a tenth
//                of its time but at most 0.5 s, to return what it has (`partial`)
//   hash(value)  16 hex, keyed: the only form in which a value, a path or an advisory is saved
//   tool(cmd, args, options?)   exec.mjs. roots, env and timeoutMs have the right defaults here;
//                env replaces the whole environment. Never git
//   fetch(url, options?)        for a check with needsNetwork; a TypeError for others. Reading the
//                answer ends with the check too
//   files()      Promise<{tracked: [{path, oid, mode}], untracked: [path]}>, read once and frozen.
//                Of a file in conflict our version. No ignored files. Folders that are another
//                repository are left out of untracked. Names that are not valid text are left out
//                of both, and the runner says so
//   texts(path)  Promise<{texts: [{where: 'file'|'staged', oid?, text}], refused?}>: the file, and
//                its staged version when that differs (of a file in conflict, all of them), up to
//                1 MB each. refused: the `why` of readInside for what was not read, the staged
//                version included. Only 'missing' is no gap
//   onRemotes(oid)    Promise<{on: [remote], unsure}>, for `values`: the remotes outside this computer
//                that hold this version (any object id), as owner/repo or a hash, or held it before
//                a force-push, as far as this clone knows. unsure: one of them may hold it and
//                cannot be asked, or only a tag reaches it, or a branch (its earlier tips
//                included) whose upstream outside this computer is gone or has no tracking ref
//   resolveSshHost    for parseRemote: the answers of ssh that this scan uses everywhere
//   allowed(what)     the owner's yes: 'npm-names'
//   saved(check)      Finding[]: what earlier scans saved for this check and is still open, without the dismissed ones
//   facts        shared by all checks. What one learns for the others or for the report:
//                visibility {'owner/repo': 'public'|'private'}, deepScan, quickReady. Written as soon as
//                it is known, it also counts when the check runs out of time later
// }
// Between two calls a check should not compute for long: a timer cannot stop it there. Each call
// gives the timers their turn.
import { AsyncLocalStorage } from 'node:async_hooks'
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { childEnv, tool } from './exec.mjs'
import { openRepo } from './git-read.mjs'
import { isRefusal, typesOf } from './git-tips.mjs'
import { readInside } from './read.mjs'
import { isOffsite, parseRemote, sshHosts } from './remote.mjs'
import { secretHash } from './secrets.mjs'
import { openState } from './state.mjs'

const GIT_AT_ONCE = 4
const GIT_MS = 10000
const SSH_MS = 3000
const REST_MS = 500
const MAX_TEXT = 1024 * 1024
const BINARY_LOOK = 8000
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

const timeout = () => Object.assign(new Error('the time of this check is over'), { code: 'TIMEOUT' })
const scans = new WeakMap()
const inGit = new AsyncLocalStorage() // true in what a running git calls: it holds one of the places

export function insideOf(ctx) {
  const scan = scans.get(ctx)
  if (!scan) throw new TypeError('ctx is not from openScan')
  return scan
}

export async function openProject(dir, { env = process.env, now = Date.now(), deadline = Infinity, order = [] } = {}) {
  const repo = await openRepo(dir, { env, deadline })
  const resolveSshHost = await sshHosts(repo.remotes.flatMap(r => [r.url, ...r.pushUrls]), { env, roots: repo.roots, timeoutMs: Math.min(SSH_MS, deadline - Date.now()) })
  return { repo, resolveSshHost, store: openState(repo, { env, now, order, resolveSshHost }) }
}

export async function openScan(dir, { env = process.env, now = Date.now(), limitMs, order, offline = false }) {
  const begun = Date.now(), endAt = begun + limitMs
  const project = await openProject(dir, { env, now, deadline: endAt, order })
  const scan = { ...project, env, now: new Date(now).getTime(), offline, endAt, facts: {}, illegible: 0, inSlot: slots(GIT_AT_ONCE) }
  // Read once for all checks, so with the time of the scan and not of the check that asks first.
  const { ctx, end } = contextFor(scan, { from: begun, timeoutMs: limitMs, needsNetwork: true })
  scan.index = once(async () => {
    const index = await readIndex(ctx.repo)
    scan.illegible = index.illegible
    return index
  })
  scan.held = once(() => heldOutside(scan, ctx.repo))
  scan.end = end
  scans.set(ctx, scan)
  return { repo: project.repo, store: project.store, ctx }
}

const once = make => { let made; return () => (made ??= quiet(make())) }
// A check may leave a promise behind; when that one fails later, it is no crash.
const quiet = promise => { promise.catch(() => {}); return promise }

// Runs at most `size` functions at once, in the order in which they came.
function slots(size) {
  let free = size
  const waiting = []
  return async fn => {
    if (free > 0) free--
    else await new Promise(resolve => { waiting.push(resolve) })
    try { return await fn() } finally {
      if (waiting.length) waiting.shift()()
      else free++
    }
  }
}

// {ctx, cutAt, end()}: ctx for one check that starts at `from`. cutAt: when nobody waits for it any
// more. end(): it is done, and what it left behind can start nothing.
export function contextFor(scan, { from = Date.now(), timeoutMs, needsNetwork }) {
  const { repo, env, store, facts, now, resolveSshHost } = scan
  const cutAt = Math.min(from + timeoutMs, scan.endAt), stopAt = cutAt - Math.ceil(Math.min(REST_MS, (cutAt - from) / 10))
  const life = new AbortController()
  const left = () => (life.signal.aborted ? 0 : Math.max(0, stopAt - Date.now()))
  const inTime = () => { if (left() <= 0) throw timeout() }
  // A loop over answers that are ready at once would keep every timer from firing: hence the turn.
  const timed = fn => (...args) => quiet((async () => {
    inTime()
    await nextTurn()
    inTime() // or the check has ended meanwhile
    return fn(...args)
  })())
  // What the call waits for may be busy with the work of another check.
  const bounded = fn => timed(async (...args) => {
    let timer
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(timeout()), left()) })
    try { return await Promise.race([fn(...args), late]) } finally { clearTimeout(timer) }
  })
  // A git that waits for a place, while the one that calls it keeps its own until this one is done,
  // would hang as soon as all places are taken so.
  const needsGit = fn => bounded((...args) => {
    if (inGit.getStore()) throw new TypeError('ctx: a call that needs git, inside onStdout or input of another one')
    return fn(...args)
  })
  const git = (call, opts = {}) => scan.inSlot(() => {
    inTime() // it may have waited
    return inGit.run(true, () => call({ ...opts, timeoutMs: Math.min(opts.timeoutMs ?? GIT_MS, left()) }))
  })
  let clock
  const home = env.HOME || os.homedir()
  const own = {
    ...repo,
    git: needsGit((args, opts) => git(o => repo.git(args, o), opts)),
    gitIn: needsGit((cwd, args, opts) => git(o => repo.gitIn(cwd, args, o), opts)),
  }
  const ctx = Object.freeze({
    repo: Object.freeze(own), env, home, configDir: env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), now, left, facts, resolveSshHost,
    hash: value => secretHash(store.key, value),
    allowed: what => store.allowed(what),
    saved: check => store.list({ checks: [check] }),
    tool: timed((cmd, args, opts = {}) => {
      if (cmd === 'git') throw new TypeError('ctx.tool: git runs only through ctx.repo')
      return tool(cmd, args, {
        ...opts, roots: [...repo.roots, ...(opts.roots ?? [])], env: opts.env ?? childEnv(env, repo.roots), timeoutMs: Math.min(opts.timeoutMs ?? Infinity, left()),
      })
    }),
    fetch: bounded(async (url, options = {}) => {
      if (!needsNetwork) throw new TypeError('ctx.fetch: the check says needsNetwork: false')
      // The reason of the signal is also the error of a body that is still being read.
      clock ??= setTimeout(() => life.abort(timeout()), left()).unref()
      const signal = options.signal ? AbortSignal.any([life.signal, options.signal]) : life.signal
      try { return await globalThis.fetch(url, { ...options, signal }) } catch (e) {
        inTime()
        throw e
      }
    }),
    files: needsGit(async () => {
      const { tracked, untracked } = await scan.index()
      return { tracked, untracked }
    }),
    texts: needsGit(async file => readTexts(own, await scan.index(), file)),
    onRemotes: needsGit(async oid => {
      if (!OID.test(oid)) throw new TypeError('ctx.onRemotes: not a full object id')
      const { remotes, maybe } = await scan.held()
      const on = [...new Set(remotes.filter(r => r.has(oid)).map(r => r.name))].sort()
      return { on, unsure: remotes.some(r => !r.isWhole && !r.has(oid)) || (on.length === 0 && maybe(oid)) }
    }),
  })
  return { ctx, cutAt, end: () => { clearTimeout(clock); life.abort(timeout()) } }
}

// ---------------------------------------------------------------- files

// {tracked, untracked, staged: Map of path -> [{oid, mode}], illegible}
async function readIndex(repo) {
  const read = args => repo.git(['ls-files', ...args, '-z'], { buffer: true, timeoutMs: Infinity })
  const [index, others] = await Promise.all([read(['-s']), read(['--others', '--exclude-standard'])])
  let illegible = 0
  const entries = bytes => bytes.toString('latin1').split('\0').filter(Boolean).flatMap(entry => {
    if (!/[\x80-\xff]/.test(entry)) return [entry]
    const exact = Buffer.from(entry, 'latin1')
    if (isUtf8(exact)) return [exact.toString('utf8')]
    illegible++
    return []
  })
  const staged = new Map(), tracked = new Map()
  for (const entry of entries(index)) {
    const [, mode, oid, stage, file] = entry.match(/^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/)
    if (!staged.has(file)) staged.set(file, [])
    staged.get(file).push({ oid, mode })
    if (!tracked.has(file) || stage === '2') tracked.set(file, Object.freeze({ path: file, oid, mode }))
  }
  return {
    staged, illegible, tracked: Object.freeze([...tracked.values()]),
    untracked: Object.freeze(entries(others).filter(file => !file.endsWith('/'))),
  }
}

export const isVersion = (bytes, oid) => createHash(oid.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === oid

async function readTexts(repo, { staged }, file) {
  const here = readInside(repo.top, file, { max: MAX_TEXT })
  const texts = here.ok ? [{ where: 'file', text: here.text }] : []
  let refused = here.why
  const bytes = here.ok ? Buffer.from(here.text) : null
  for (const { oid, mode } of staged.get(file) ?? []) {
    // Of a link git keeps the path, of a submodule a commit.
    if (!mode.startsWith('100') || (bytes && isVersion(bytes, oid))) continue
    const { text, why } = await stagedText(repo, oid)
    if (why) refused = !refused || refused === 'missing' ? why : refused
    else if (!texts.some(t => t.text === text)) texts.push({ where: 'staged', oid, text })
  }
  return { texts, ...(refused && { refused }) }
}

// The rules of readInside, for a version that git keeps.
async function stagedText(repo, oid) {
  let bytes
  try { bytes = await repo.git(['cat-file', 'blob', oid], { buffer: true }) } catch (e) {
    if (e.code === 'TOO_MUCH_OUTPUT') return { why: 'too-big' }
    throw e
  }
  if (bytes.length > MAX_TEXT) return { why: 'too-big' }
  return bytes.subarray(0, BINARY_LOOK).includes(0) ? { why: 'binary' } : { text: bytes.toString('utf8') }
}

// ---------------------------------------------------------------- what a remote holds

// {remotes: [{name, has(oid), isWhole}], maybe(oid)}: what each remote outside this computer holds, and what
// was perhaps pushed although none of them is known to hold it.
async function heldOutside(scan, { git }) {
  const offsite = scan.repo.remotes.filter(r => [r.url, ...r.pushUrls].some(isOffsite))
  const known = offsite.filter(r => r.refs).map(r => `--glob=${r.refs}*`)
  // A clone gets tags from its remote, and keeps no record of the ones that it pushed.
  const others = async () => {
    const { tips, isWhole } = await tipsPushed(git, offsite), { has, isCut } = await objectsFrom(git, ['--stdin', '--not', ...known], tips)
    return isWhole && !isCut ? has : () => true // what cannot be read may have held it
  }
  const [maybe, ...remotes] = await Promise.all([others(), ...offsite.map(r => objectsAt(scan, git, r))])
  return { remotes: remotes.flat(), maybe }
}

// {tips, isWhole}: what was perhaps pushed, one id per line: the tags, when there is a remote that could have them, and the
// tips, now and earlier, of the local branches that follow a branch outside this computer which has no
// tracking ref: a pull request that was merged and deleted (the reflog went with the ref), one that was
// checked out by its number, or a branch at an address without a name. isWhole: git can read all of these refs and tips.
async function tipsPushed(git, remotes) {
  // Bytes as latin1: a name that is not valid text has to reach git as it is.
  const read = async (args, opts) => (await git(args, { ...opts, buffer: true, timeoutMs: Infinity })).toString('latin1')
  const names = new Set(remotes.map(r => Buffer.from(r.name).toString('latin1'))), follows = new Map(), broken = []
  // git leaves out a ref that it cannot read, and says so.
  const onWarnings = text => { for (const [, ref] of text.matchAll(/^warning: ignoring broken ref (.+)$/gm)) broken.push(Buffer.from(ref).toString('latin1')) }
  // Not %(upstream:track), which counts commits for each branch; and %(upstream) is empty for the last two.
  const [refs, settings] = await Promise.all([
    read(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(upstream)', 'refs/heads', 'refs/remotes', ...(remotes.length ? ['refs/tags'] : [])], { onWarnings }),
    read(['config', '-z', '--get-regexp', '^branch[.].*[.](remote|merge)$']).catch(e => { if (e.code === 1) return ''; throw e }), // 1: none
  ])
  for (const entry of settings.split('\0')) {
    const [, name, key, value] = entry.match(/^branch\.([\s\S]*)\.(remote|merge)\n([\s\S]*)$/) ?? []
    if (key) follows.set(`refs/heads/${name}`, { ...follows.get(`refs/heads/${name}`), [key]: value })
  }
  const list = refs.split('\n').filter(Boolean).map(line => line.split('\0')), there = new Set(list.map(([ref]) => ref))
  const followsOutside = ref => { const { remote, merge } = follows.get(ref) ?? {}; return Boolean(remote && merge && (names.has(remote) || isOffsite(remote))) }
  const isOwn = ref => ref.startsWith('refs/heads/') && !followsOutside(ref)
  const wanted = list.filter(([ref, , upstream]) => ref.startsWith('refs/tags/') || (followsOutside(ref) && !there.has(upstream)))
  // One that cannot be read would end git, or be left out with its whole reflog.
  const types = await typesOf(git, wanted.map(([, oid]) => oid), { timeoutMs: Infinity })
  const tips = wanted.filter((_, i) => types[i]), gone = tips.filter(([ref]) => ref.startsWith('refs/heads/'))
  const lines = (rows, column) => Buffer.from(rows.map(row => `${row[column]}\n`).join(''), 'latin1')
  // The tips by themselves too: a branch can be without a reflog.
  const earlier = gone.length ? await walked(git, ['rev-list', '--walk-reflogs', '--ignore-missing', '--stdin'], { input: lines(gone, 0), buffer: true }) : Buffer.alloc(0)
  return { tips: Buffer.concat([lines(tips, 1), earlier ?? Buffer.alloc(0)]), isWhole: tips.length === wanted.length && broken.every(isOwn) && earlier !== null }
}

// What git says of reflogs, or null when a damaged commit in one of them ends it: then nobody knows what was there.
async function walked(git, args, opts) {
  try { return await git(args, { ...opts, timeoutMs: Infinity }) } catch (e) { if (isRefusal(e)) return null; throw e }
}

// [{name, has(oid), isWhole}], one for each address outside this computer. isWhole: what is not in it is not there, as far as
// this clone knows.
async function objectsAt(scan, git, { url, pushUrls, refs, ownRefs }) {
  const { repo, store, resolveSshHost } = scan
  const nameOf = address => {
    const { kind, owner, repo: slug, host, path: place } = parseRemote(address, resolveSshHost)
    return kind === 'github' ? `${owner}/${slug}`.toLowerCase() : secretHash(store.key, `remote ${host ? `${host} ${place}` : address}`)
  }
  if (!refs) {
    const { fetched, pushed } = ownRefs ? await notedIn(git, ownRefs) : { fetched: () => false, pushed: () => false }, places = new Map()
    for (const [address, has] of [...(url ? [[url, fetched]] : []), ...pushUrls.map(to => [to, pushed])]) {
      if (!isOffsite(address)) continue
      const name = nameOf(address), known = places.get(name)
      places.set(name, known ? oid => known(oid) || has(oid) : has)
    }
    return [...places].map(([name, has]) => ({ name, has, isWhole: false }))
  }
  // What a force-push replaced was there, and somebody may have it. git leaves out what it cannot
  // read in a reflog, and says nothing when there is none.
  const earlier = await walked(git, ['rev-list', '--walk-reflogs', `--glob=${refs}*`])
  const { has, size, isCut } = await objectsFrom(git, [`--glob=${refs}*`, '--stdin'], `${[...new Set((earlier ?? '').split('\n'))].join('\n')}\n`)
  // No ref at all: this clone has no record of what is there.
  return [{ name: nameOf(url), has, isWhole: size > 0 && !isCut && !repo.shallow && earlier !== null }]
}

// {fetched(oid), pushed(oid)}: what came from the address that a remote is fetched from, and what went to all addresses that
// it pushes to. git writes into the reflog of a tracking ref which of the two it was, and nowhere else.
async function notedIn(git, refs) {
  const notes = (await walked(git, ['log', '--walk-reflogs', '--format=%H %gs', `--glob=${refs}*`]) ?? '').split('\n')
  const objects = async word => {
    const tips = notes.filter(note => word.test(note.slice(note.indexOf(' ') + 1))).map(note => note.split(' ')[0])
    return tips.length ? (await objectsFrom(git, ['--stdin'], `${[...new Set(tips)].join('\n')}\n`)).has : () => false
  }
  const [fetched, pushed] = await Promise.all([objects(/^(?:fetch|pull|clone)\b/), objects(/^update by push$/)])
  return { fetched, pushed }
}

// {has(oid), size, isCut}: every object that these revisions reach. isCut: not all of them, because this clone does not hold
// something on the way, or git cannot read it.
async function objectsFrom(git, revisions, input) {
  const seen = idSet()
  let rest = '', isCut = false
  await git(['rev-list', '--objects', '--no-object-names', '--missing=print', ...revisions], {
    timeoutMs: Infinity, input,
    // Before 2.56 git goes on after an empty tree, and only says so.
    onWarnings: text => { isCut ||= /^error: /m.test(text) },
    onStdout: piece => {
      const lines = (rest + piece.toString('latin1')).split('\n')
      rest = lines.pop()
      for (const line of lines) {
        const isMissing = line.startsWith('?') // a partial clone: it is there, but not what it leads to
        isCut ||= isMissing
        seen.add(isMissing ? line.slice(1) : line)
      }
    },
  }).catch(e => { if (!isRefusal(e)) throw e; isCut = true })
  return { has: seen.done(), size: seen.size(), isCut }
}

// Ten million object ids do not fit into a Set. The first eight bytes of each tell them apart.
function idSet() {
  let bytes = Buffer.alloc(8 * 1024), used = 0
  return {
    size: () => used,
    add(oid) {
      if (used === bytes.length) bytes = Buffer.concat([bytes], bytes.length * 2)
      used += bytes.write(oid.slice(0, 16), used, 'hex')
    },
    done() {
      const ids = new BigUint64Array(new Uint8Array(bytes.subarray(0, used)).buffer).sort()
      return oid => {
        const [id] = new BigUint64Array(new Uint8Array(Buffer.from(oid.slice(0, 16), 'hex')).buffer)
        let low = 0, high = ids.length
        while (low < high) {
          const middle = (low + high) >>> 1
          if (ids[middle] < id) low = middle + 1
          else high = middle
        }
        return ids[low] === id
      }
    },
  }
}
