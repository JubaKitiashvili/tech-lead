// scripts/lib/doctor/state.mjs
// What the doctor remembers between runs, outside every project: what the checks found, and what the
// owner has judged. No lock: every write is a whole new file and a rename, and no file is changed.
//
// Results: one file per check and home, whatever the number of targets, because each write waits for the
// disk. A writer reads all files of the check, writes one with everything that still counts, and then
// removes those that it read. Two that do so at once leave two files, and a reader takes the newest of each
// target from all of them; the next writer joins them. So nothing of either is lost.
//
// openState(repo, {env, now, wt, order, resolveSshHost?}) -> Store. repo: from openRepo. now: when
//   the scan started (milliseconds, a Date or an ISO instant; default the real clock). wt: the id of
//   the scanned worktree (default the one at repo.top). order: the check ids, for joinRepeats.
//   resolveSshHost: from sshHosts, so that `origin` may be an ssh alias.
// Store:
//   key                      Buffer for secretHash
//   checkTarget(check, target, findings?) -> the target as it is saved; a TypeError when saveTarget or
//                            prune would not take it
//   saveTargets(check, [{target, findings, unread?}]) -> [boolean], all in one write. unread: [pathId], whose earlier
//                            findings stay, and are stale in `list`. false when a scan that started
//                            later was there; `list` of this store then calls the findings of this target
//                            stale. Of a clean target for which nothing was saved only a mark is kept, so
//                            that a slower scan which started earlier does not bring its finding back
//   saveTarget(check, target, findings) -> boolean: the same for one
//   prune(check, targets)    removes this check's results for targets that are gone. targets: ALL
//                            that exist now for this worktree, the repository and the machine. The
//                            results of another worktree go only when that worktree is gone
//   visibility(slug, value?) -> 'public'|'private'|'unknown'; value 'public' or 'private' saves it
//   firstTime(what) -> boolean: true once per repository
//   allow(what), allowed(what) -> boolean: the owner's yes, per repository. what: a fixed word
//   assess(findings) -> Finding[] with cls, rev, status and final text, repeats taken out; also the
//                            dismissed ones. For findings that are not saved
//   list({checks?, tried?, done?, dismissed?, of?}) -> Finding[]: the saved findings of this worktree, the repository
//                            and the machine, assessed and ranked, without the dismissed ones, or with them. of: the id of
//                            another worktree, whose findings are wanted instead of this one's. tried:
//                            check ids of this scan, done: the targets they finished; the other
//                            findings of these checks are `stale`. lastSeen: when the finding was last
//                            looked at (an ISO instant), absent when this store has saved it
//   judge([{id, rev, as, reason}]) -> [{id, status, cls}]: all of them, or nothing is written
//   snooze([{id, rev}], days) -> the same, with until: hides them for so many days, an urgent one for at most
//                            MAX_URGENT_DAYS. The judgement before it stays and counts again afterwards
//   summary, machineSummary  from openNotes, for this repository and for what belongs to the whole machine
//   show([{id, rev}])        these items stand in a report that the owner sees
//   shownRev(id) -> rev | undefined: with which rev it stood in the last one that had it
// status: 'open', or the `as` of the newest judgement that covers the finding, or 'snoozed' (with until, an ISO
//   instant, and was, the status without the snooze) while a snooze that is newer than it lasts. `list` gives the snoozed ones.
//
// openNotes(repo, {env, now}) -> what the reminder reads and writes, without a git call. repo: {top, common, worktrees: [{path}]}
//   save(wt, summary, alive)   Summary of one worktree; those of worktrees not in alive ([id]) are removed
//   read() -> Map wt -> Summary = {v: 1, name, top, quickAt, fullAt, urgent, look, important, convenient, later: [{until, kind}]}.
//                            urgent: confirmed ones, look: urgent ones that nobody has checked; later: the snoozed ones, kind is one of these four names
//   note(name), note(name, true) -> ISO instant | null: when something was last said for this repository; true: say that it is now
//   isOff(), setOff(boolean)   the reminder of this repository
// openMachine({env, now, repo}) -> {note, isOff, setOff, repos() -> [{key, common, notes}], claim(ms) -> release() | null}: the same for the
//   computer. repo: where we are, or null; the state may not lie in it. repos: the repositories that a scan has seen and that are still there.
//   common is null when its path looks like a secret and was not saved; nobody knows if that one is still there. claim: null while another process holds it, for at most ms
//
// Errors have a code, and a detail that may be printed: BAD_STATE_ROOT (a sentence with the way out),
// CORRUPT_STATE (the file, whose content is wrong; it is left as it is), STATE_UNREADABLE (the file or
// folder), UNKNOWN_ID, CHANGED, BAD_REASON, BAD_DAYS, BAD_JUDGEMENT.
//
// <root>/tech-lead/doctor/   root: TECH_LEAD_STATE, else ~/.local/state; files 0600, folders 0700
//   key                              32 random bytes
//   machine/                         checks/ and judged/ of what belongs to the whole machine
//   <16 hex of the git folder>/      info.json {v, common, dev, ino, birthtimeMs}: whose folder it is,
//                                    known again by ino and birthtimeMs; dev can change at a restart
//     checks/<check>.<random>.json   {results: [{started, turn, target, findings, fixed}], clean:
//                                    [{started, turn, keys}]}. fixed: how many are gone. keys: of the targets
//                                    that were clean. turn: grows with each write, for two of the same time
//     judged/<id>.<rev>.json         {id, evidence, values, cls, as, reason, at}
//     judged/<id>.<rev>.later.json   the same for a snooze, with until
//     summary/<worktree>.json        Summary; notes/<name>.json {at}; off (empty)
//     reported.json                  {id: rev} of the items that the owner has seen
//     visibility/<slug>.json         {value, at}
//     shown/<what>, allowed/<what>   empty
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { commitExclusive, readJson, storageDir, tempFile } from '../atomic.mjs'
import { canonicalJson, sha256Hex } from '../canonical.mjs'
import { isInside } from './exec.mjs'
import { checkedTarget, classify, CLASSES, covers, expose, finalText, joinRepeats, judgedValues, rank, rev } from './finding.mjs'
import { parseRemote } from './remote.mjs'
import { maskText } from './secrets.mjs'

const MAX_REPORTED = 1000 // the newest; those of other worktrees among them
const AS = ['confirmed', 'dismissed', 'important', 'convenient']
const REASONS = ['verified', 'test-data', 'placeholder', 'public-by-design', 'revoked', 'not-used', 'accepted-risk', 'wrong-match']
const WORD = /^[a-z][a-z0-9-]*$/
const KEY_BYTES = 32
const MAX_SEEN = 20
const DAY_MS = 24 * 60 * 60 * 1000
export const MAX_URGENT_DAYS = 14
export const MAX_DAYS = 365
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants

const fail = (code, detail) => Object.assign(new Error(detail), { code, detail })
const badRoot = detail => fail('BAD_STATE_ROOT', detail)
const corrupt = file => fail('CORRUPT_STATE', file)
const unreadable = file => fail('STATE_UNREADABLE', file)
export const hash16 = text => sha256Hex(text).slice(0, 16)
const quoted = file => `'${file.replaceAll("'", "'\\''")}'`
const orNull = (look, ...codes) => { try { return look() } catch (e) { if (codes.includes(e.code)) return null; throw e } }

// ---------------------------------------------------------------- files

// A folder of ours, or null when it is not there. A link in its path is refused.
function folder(root, dir, create = false) {
  try {
    return storageDir(root, dir, { create })
  } catch (e) {
    if (e.code !== 'CLONE_INVALID') throw e
    throw badRoot(`${dir} is a link or not a folder; the state is kept only in real folders below ${root}`)
  }
}

function fill(dir, content) {
  const { path: tmp, fd } = tempFile(dir)
  try {
    fs.writeFileSync(fd, content)
    fs.fsyncSync(fd)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  } finally {
    fs.closeSync(fd)
  }
  return tmp
}

function replace(file, obj) {
  const tmp = fill(path.dirname(file), `${JSON.stringify(obj)}\n`)
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

// false when it is there with other content.
function createOnce(file, content) {
  try {
    commitExclusive(fill(path.dirname(file), content), file)
    return true
  } catch (e) {
    if (e.code === 'INTEGRITY') return false
    throw e
  }
}

// An empty file that only says that it is there; false when it was.
function mark(file) {
  const fd = orNull(() => fs.openSync(file, 'wx', 0o600), 'EEXIST')
  if (fd !== null) fs.closeSync(fd)
  return fd !== null
}

// null when it is missing.
function readRecord(file, isRight) {
  let record
  // An error of the system has a code; one about the content has none.
  try { record = readJson(file) } catch (e) { throw e.code ? unreadable(file) : corrupt(file) }
  if (record !== null && !isRight(record)) throw corrupt(file)
  return record
}

function namesIn(dir) {
  try { return fs.readdirSync(dir) } catch (e) {
    if (e.code === 'ENOENT') return []
    throw unreadable(dir)
  }
}

const isText = v => typeof v === 'string'
const isInstant = v => isText(v) && !Number.isNaN(Date.parse(v))
const isReported = r => Object.entries(r).every(([id, rev]) => /^(?:sec|work)-[0-9a-f]{8}$/.test(id) && /^[0-9a-f]{8}$/.test(rev))
const isInfo = r => r.v === 1 && (r.common === null || isText(r.common)) && ['dev', 'ino', 'birthtimeMs'].every(name => typeof r[name] === 'number')
const isTurn = r => isInstant(r?.started) && Number.isSafeInteger(r.turn)
const isResult = r => isTurn(r) && isText(r.target?.name) && Number.isSafeInteger(r.fixed)
  && Array.isArray(r.findings) && r.findings.every(f => isText(f?.id) && Array.isArray(f.evidence) && f.target)
const isResults = r => Array.isArray(r.results) && r.results.every(isResult) && Array.isArray(r.clean) && r.clean.every(m => isTurn(m) && Array.isArray(m.keys) && m.keys.every(isText))
const isJudgement = r => isText(r.id) && Array.isArray(r.evidence) && Array.isArray(r.values) && CLASSES.includes(r.cls) && isInstant(r.at) && (r.as === 'snoozed' ? isInstant(r.until) : AS.includes(r.as))
const KINDS = ['urgent', 'look', 'important', 'convenient']
const isSummary = r => r.v === 1 && isText(r.name) && isText(r.top) && [r.quickAt, r.fullAt].every(at => at === null || isInstant(at)) && KINDS.every(kind => Number.isSafeInteger(r[kind]))
  && Array.isArray(r.later) && r.later.every(x => isInstant(x?.until) && KINDS.includes(x.kind))
const isNote = r => isInstant(r.at)
const isVisibility = r => ['public', 'private'].includes(r.value) && isInstant(r.at)

// ---------------------------------------------------------------- the root and the key

function openRoot(env, repo) {
  const named = env.TECH_LEAD_STATE || path.join(env.HOME || os.homedir(), '.local', 'state')
  const way = 'set TECH_LEAD_STATE to a folder of your own outside every project'
  if (!path.isAbsolute(named)) throw badRoot(`the state folder is not an absolute path; ${way}`)
  // Looked at before anything is made, because nothing may be written into a project. A worktree
  // may also lie between the root and our folder.
  const wanted = path.resolve(named), project = repo ? [repo.top, repo.common, ...repo.worktrees.map(w => w.path)] : []
  if (isInside(nearest(path.join(wanted, 'tech-lead', 'doctor'), way), project)) throw badRoot(`the state folder ${wanted} lies in the project; ${way}`)
  let root
  try {
    fs.mkdirSync(wanted, { recursive: true, mode: 0o700 })
    root = fs.realpathSync.native(wanted)
  } catch (e) {
    throw badRoot(`the state folder ${wanted} cannot be made (${e.code}); ${way}`)
  }
  const doctor = folder(root, path.join(root, 'tech-lead', 'doctor'), true)
  onlyOurs(doctor, fs.lstatSync(doctor), '700')
  return { root, doctor }
}

// The file or folder itself, or the deepest one above it that is there.
function nearest(file, way) {
  for (let p = file; ; p = path.dirname(p)) {
    try {
      if (orNull(() => fs.lstatSync(p), 'ENOENT', 'ENOTDIR')) return fs.realpathSync.native(p)
    } catch (e) {
      throw badRoot(`the state folder cannot be reached: ${p} (${e.code}); ${way}`)
    }
  }
}

function onlyOurs(file, st, mode) {
  if (process.getuid && st.uid !== process.getuid()) throw badRoot(`${file} belongs to another user; move it away or set TECH_LEAD_STATE to a folder of your own`)
  if (st.mode & 0o077) throw badRoot(`other users can open ${file}; run: chmod ${mode} ${quoted(file)}`)
}

function openKey(doctor) {
  const file = path.join(doctor, 'key')
  if (!orNull(() => fs.lstatSync(file), 'ENOENT')) createOnce(file, crypto.randomBytes(KEY_BYTES)) // or another process did
  let fd
  try { fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) } catch (e) {
    throw e.code === 'ELOOP' ? badRoot(`${file} is a link; the key is kept only in a real file`) : unreadable(file)
  }
  try {
    const st = fs.fstatSync(fd)
    onlyOurs(file, st, '600')
    if (!st.isFile() || st.size !== KEY_BYTES) throw corrupt(file)
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

// ---------------------------------------------------------------- the folder of a repository

const FOLDER = /^[0-9a-f]{16}$/
const ROUNDS = 10
// A device gets another number when the computer restarts or a disk is plugged in again. Only where the
// system knows no birth time (0) it has to help.
const isSame = (a, b) => a.ino === b.ino && a.birthtimeMs === b.birthtimeMs && (a.birthtimeMs !== 0 || a.dev === b.dev)

function openFolder({ root, doctor }, common, today) {
  const { dev, ino, birthtimeMs } = fs.statSync(common)
  const mine = { v: 1, common: maskText(common) === common ? common : null, dev, ino, birthtimeMs }
  const dir = path.join(doctor, hash16(common)), file = path.join(dir, 'info.json')
  const isReady = () => {
    if (!folder(root, dir)) {
      const moved = findMoved(root, doctor, mine)
      if (moved && !rename(moved, dir)) return false
      folder(root, dir, true)
    }
    const info = readRecord(file, isInfo)
    if (info === null) return createOnce(file, `${JSON.stringify(mine)}\n`)
    if (!isSame(info, mine)) {
      rename(dir, freeName(`${dir}.old-${today}`))
      return false
    }
    if (info.common !== mine.common || info.dev !== mine.dev) replace(file, mine)
    return true
  }
  // Another process may do the same at this moment, or move the folder away between two steps (then
  // ENOENT): each round looks again.
  for (let round = 0; round < ROUNDS; round++) if (orNull(isReady, 'ENOENT')) return dir
  throw unreadable(dir)
}

// false when another process was faster.
const rename = (from, to) => orNull(() => { fs.renameSync(from, to); return true }, 'ENOENT', 'ENOTEMPTY', 'EEXIST') ?? false
const isGone = file => { try { fs.lstatSync(file); return false } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' } }

function freeName(name) {
  for (let i = 1; ; i++) {
    const file = i === 1 ? name : `${name}-${i}`
    if (isGone(file)) return file
  }
}

// The repository of this info.json is no longer where it was: nothing is there, a link, or another one.
function hasLeft({ common, ...info }) {
  try {
    return fs.realpathSync.native(common) !== common || !isSame(fs.lstatSync(common), info)
  } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' }
}

// The folder of this repository from before it was moved: the numbers are the same, and it has left the
// old place. Without a saved path (null) the numbers alone decide. Folders that were put aside (.old-)
// are not looked at.
function findMoved(root, doctor, mine) {
  for (const name of namesIn(doctor)) {
    if (!FOLDER.test(name)) continue
    const dir = path.join(doctor, name)
    let info
    try { info = folder(root, dir) && readRecord(path.join(dir, 'info.json'), isInfo) } catch { continue } // not ours to report
    if (info && isSame(info, mine) && (info.common === null || hasLeft(info))) return dir
  }
  return null
}

// ---------------------------------------------------------------- the store

const targetKey = ({ wt, name, scope }) => hash16(canonicalJson([wt, name, scope ?? 'repo']))
const RESULT = /^([a-z][a-z0-9-]*)\.([0-9a-f]{16})\.json$/
const READ_ROUNDS = 200
// No scan takes that long, also when the computer slept meanwhile, so none can still come with something older.
const MARK_MS = 24 * 60 * 60 * 1000
const isLater = (a, b) => Date.parse(a.started) - Date.parse(b.started) || a.turn - b.turn
const JUDGEMENT = /^((?:sec|work)-[0-9a-f]{8})\.[0-9a-f]{8}(?:\.later)?\.json$/

// ---------------------------------------------------------------- what the reminder knows

const SUMMARY = /^([0-9a-f]{8})\.json$/

function notesIn(root, home, time) {
  const sub = (name, create) => folder(root, path.join(home, name), create)
  const word = name => { if (!WORD.test(name)) throw new TypeError('state: a note has a fixed word'); return `${name}.json` }
  return {
    save(wt, summary, alive) {
      if (!isSummary(summary)) throw new TypeError('state: summary')
      const dir = sub('summary', true)
      replace(path.join(dir, `${wt}.json`), summary)
      for (const name of namesIn(dir)) if (SUMMARY.test(name) && !alive.includes(SUMMARY.exec(name)[1])) fs.rmSync(path.join(dir, name), { force: true })
    },
    read() {
      const dir = sub('summary'), names = dir ? namesIn(dir).filter(name => SUMMARY.test(name)) : []
      return new Map(names.map(name => [SUMMARY.exec(name)[1], readRecord(path.join(dir, name), isSummary)]).filter(([, summary]) => summary))
    },
    note(name, isNow = false) {
      const file = path.join(sub('notes', true), word(name))
      if (isNow) replace(file, { at: new Date(time).toISOString() })
      return readRecord(file, isNote)?.at ?? null
    },
    isOff: () => !isGone(path.join(home, 'off')),
    setOff(isOff) { if (isOff) mark(path.join(home, 'off')); else fs.rmSync(path.join(home, 'off'), { force: true }) },
  }
}

export function openNotes(repo, { env = process.env, now = Date.now() } = {}) {
  const places = openRoot(env, repo)
  return notesIn(places.root, openFolder(places, repo.common, new Date(now).toISOString().slice(0, 10).replaceAll('-', '')), now)
}

export function openMachine({ env = process.env, now = Date.now(), repo = null } = {}) {
  const { root, doctor } = openRoot(env, repo), home = folder(root, path.join(doctor, 'machine'), true)
  return {
    ...notesIn(root, home, now),
    repos: () => namesIn(doctor).filter(name => FOLDER.test(name)).flatMap(key => {
      try {
        const dir = folder(root, path.join(doctor, key)), info = dir && readRecord(path.join(dir, 'info.json'), isInfo)
        return info && (info.common === null || !hasLeft(info)) ? [{ key, common: info.common, notes: notesIn(root, dir, now) }] : []
      } catch { return [] } // one that cannot be read does not hide the others; a scan of it says so
    }),
    // A process that ended without its release is forgotten after ms, by the real clock.
    claim(ms) {
      const file = path.join(home, 'refreshing')
      const age = orNull(() => Date.now() - fs.lstatSync(file).mtimeMs, 'ENOENT')
      if (age !== null && age > ms) fs.rmSync(file, { force: true })
      return mark(file) ? () => fs.rmSync(file, { force: true }) : null
    },
  }
}

export function openState(repo, { env = process.env, now = Date.now(), wt, order = [], resolveSshHost } = {}) {
  const time = new Date(now).getTime()
  if (Number.isNaN(time)) throw new TypeError('openState: now')
  const started = new Date(time).toISOString()
  const here = wt ?? repo.worktrees.find(w => w.path === repo.top)?.id
  if (!here) throw new TypeError('openState: wt')
  const places = openRoot(env, repo)
  const key = openKey(places.doctor)
  const own = openFolder(places, repo.common, started.slice(0, 10).replaceAll('-', ''))
  const machine = folder(places.root, path.join(places.doctor, 'machine'), true)

  const homeOf = scope => (scope === 'machine' ? machine : own)
  const sub = (home, name, create) => folder(places.root, path.join(home, name), create)
  const filesIn = (home, name, re) => {
    const dir = sub(home, name)
    return dir ? namesIn(dir).map(file => re.exec(file)).filter(Boolean).map(m => ({ file: path.join(dir, m[0]), parts: m })) : []
  }
  const isNewer = (record, field) => record !== null && Date.parse(record[field]) > time
  function checkTarget(check, given, findings = []) {
    if (!WORD.test(check)) throw new TypeError('state: check')
    const target = checkedTarget(given)
    if (target.wt !== null && target.wt !== here) throw new TypeError('state: the target is of another worktree')
    if (findings.some(f => f.check !== check || targetKey(f.target) !== targetKey(target))) throw new TypeError('state: a finding of another check or target')
    return target
  }
  const written = new Set() // check and target of the results that this store has saved

  // check -> {files, turn, entries: Map of target key -> the newest {started, turn, result?}}; without a result
  // it was clean. A file that is gone after the listing was replaced by another one: then all is listed again.
  function resultsIn(home, only) {
    const known = new Map(), listed = () => filesIn(home, 'checks', RESULT).filter(({ parts }) => !only || parts[1] === only)
    for (let round = 0, files = listed(); round < READ_ROUNDS; round++) {
      for (const { file } of files) if (!known.get(file)) known.set(file, readRecord(file, isResults))
      const after = listed()
      if (files.every(({ file }) => known.get(file)) && String(after.map(x => x.file)) === String(files.map(x => x.file))) return joined(files, known)
      files = after
    }
    throw unreadable(path.join(home, 'checks'))
  }
  function joined(files, known) {
    const byCheck = new Map()
    for (const { file, parts: [, check] } of files) {
      if (!byCheck.has(check)) byCheck.set(check, { files: [], turn: 0, entries: new Map() })
      const all = byCheck.get(check), { results, clean } = known.get(file)
      all.files.push(file)
      const add = (key, entry) => {
        all.turn = Math.max(all.turn, entry.turn)
        if (!all.entries.has(key) || isLater(entry, all.entries.get(key)) > 0) all.entries.set(key, entry)
      }
      for (const result of results) add(targetKey(result.target), { started: result.started, turn: result.turn, result })
      for (const { started, turn, keys } of clean) for (const key of keys) add(key, { started, turn })
    }
    return byCheck
  }

  // The new file first: whoever reads now finds the old ones or it.
  function writeResults(home, check, { files, entries }) {
    const results = [], clean = []
    for (const [turn, marks] of Map.groupBy([...entries].filter(([, x]) => !x.result && Date.parse(x.started) > time - MARK_MS), ([, x]) => `${x.started} ${x.turn}`)) {
      clean.push({ started: turn.split(' ')[0], turn: Number(turn.split(' ')[1]), keys: marks.map(([key]) => key) })
    }
    for (const { result } of entries.values()) if (result) results.push(result)
    if (results.length || clean.length) replace(path.join(sub(home, 'checks', true), `${check}.${crypto.randomBytes(8).toString('hex')}.json`), { results, clean })
    for (const file of files) fs.rmSync(file, { force: true })
  }

  // The earlier findings of files that nobody could read again: they stay as they were, with the time when they were seen.
  // Of a finding that was seen again in part the other values stay.
  function withUnread(findings, old, unread) {
    const kept = (old?.findings ?? []).filter(f => unread.includes(f.pathId)).flatMap(f => {
      const now = findings.find(x => x.id === f.id), lost = (f.values ?? []).filter(v => !now?.evidence.includes(v.hash))
      if (now && !lost.length) return []
      const values = now && [...now.values, ...lost]
      return [{ ...f, ...(now && { values, evidence: values.map(v => v.hash).sort(), count: values.length }), lastSeen: f.lastSeen ?? old.started }]
    })
    return [...findings.filter(f => !kept.some(x => x.id === f.id)), ...kept]
  }

  function saveTargets(check, given) {
    const batch = given.map(({ target: wanted, findings, unread = [] }) => { const target = checkTarget(check, wanted, findings); return { target, findings, unread, key: targetKey(target) } })
    if (new Set(batch.map(x => x.key)).size < batch.length) throw new TypeError('state: a target is there twice')
    const saved = new Set()
    for (const [home, list] of Map.groupBy(batch, x => homeOf(x.target.scope))) {
      const all = resultsIn(home, check).get(check) ?? { files: [], turn: 0, entries: new Map() }, turn = all.turn + 1
      const mine = list.filter(({ key }) => !isNewer(all.entries.get(key) ?? null, 'started'))
      for (const { key, target, findings: seen, unread } of mine) {
        const old = all.entries.get(key)?.result, findings = withUnread(seen, old, unread), ids = new Set(findings.map(f => f.id)), gone = new Set((old?.findings ?? []).map(f => f.id).filter(id => !ids.has(id)))
        all.entries.set(key, { started, turn, ...((old || findings.length) && { result: { started, turn, target, findings, fixed: (old?.fixed ?? 0) + gone.size } }) })
        saved.add(key)
      }
      if (mine.length) writeResults(home, check, all)
    }
    for (const key of saved) written.add(`${check} ${key}`)
    return batch.map(({ key }) => saved.has(key))
  }
  const saveTarget = (check, target, findings) => saveTargets(check, [{ target, findings }])[0]

  function prune(check, targets) {
    if (!Array.isArray(targets)) throw new TypeError('state: targets is a list')
    const keep = new Set(targets.map(target => targetKey(checkTarget(check, target)))), alive = new Set(repo.worktrees.map(w => w.id))
    const isGone = wt => wt === null || wt === here || !alive.has(wt)
    for (const home of [own, machine]) {
      const all = resultsIn(home, check).get(check)
      const gone = [...(all?.entries ?? [])].filter(([key, x]) => x.result && !keep.has(key) && !isNewer(x, 'started') && isGone(x.result.target.wt))
      for (const [key] of gone) all.entries.delete(key)
      if (gone.length) writeResults(home, check, all)
    }
  }

  function visibility(slug, value) {
    const file = `${hash16(slug.toLowerCase())}.json`
    if (value === undefined) {
      const dir = sub(own, 'visibility')
      return (dir && readRecord(path.join(dir, file), isVisibility)?.value) ?? 'unknown'
    }
    const record = { value, at: started }
    if (!isVisibility(record)) throw new TypeError('state: visibility is public or private')
    const full = path.join(sub(own, 'visibility', true), file)
    if (!isNewer(readRecord(full, isVisibility), 'at')) replace(full, record)
    return visibility(slug)
  }

  // A private origin with a public upstream is a private repository.
  function repoVisibility() {
    const origin = repo.remotes.find(r => r.name === 'origin')
    return (origin ? [origin] : repo.remotes).some(({ url }) => {
      const { kind, owner, repo: name } = parseRemote(url, resolveSshHost)
      return kind === 'github' && visibility(`${owner}/${name}`) === 'public'
    }) ? 'public' : 'unknown'
  }

  // id -> judgements, the newest first.
  function judgementsOf(findings) {
    const byId = new Map(findings.map(f => [f.id, []]))
    // An id says nothing about the scope, and one check can report in both.
    for (const home of [own, machine]) {
      for (const { file, parts } of filesIn(home, 'judged', JUDGEMENT)) {
        if (!byId.has(parts[1])) continue
        const record = readRecord(file, isJudgement)
        if (record) byId.get(parts[1]).push({ ...record, home })
      }
    }
    for (const list of byId.values()) list.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    return byId
  }

  // [{before, after}]: a finding as it is judged, and with the judgement that counts.
  function weigh(findings) {
    const known = new Map(), visibilityOf = slug => {
      if (!known.has(slug)) known.set(slug, visibility(slug))
      return known.get(slug)
    }
    const visible = findings.some(f => f.clsPublic) ? repoVisibility() : 'unknown'
    const joined = joinRepeats(findings.map(f => expose(f, visibilityOf)), order), judgements = judgementsOf(joined)
    return joined.map(f => {
      const before = { ...f, cls: classify(f, visible) }
      before.rev = rev(before)
      before.text = finalText(before)
      const facts = ['certain', 'look'].flatMap(certainty => (f.values ?? []).filter(v => v.certainty === certainty)).map(v => v.seen).filter(Boolean)
      // Only to look at: a finding is known again by its id, evidence and values, which hold all of them.
      if (facts.length) before.seen = { ...f.seen, values: facts.slice(0, MAX_SEEN), ...(facts.length > MAX_SEEN && { more: facts.length - MAX_SEEN }) }
      const mine = judgements.get(f.id).filter(j => j.home === homeOf(f.scope) && covers(j, before)), judged = mine.find(j => j.as !== 'snoozed')
      // Only the newest word counts: who judges an item after its snooze has looked at it.
      const later = mine[0]?.as === 'snoozed' && Date.parse(mine[0].until) > time ? mine[0] : null
      return { before, after: { ...before, ...outcome(judged?.as ?? 'open', before.cls), ...(later && { status: 'snoozed', until: later.until, was: judged?.as ?? 'open' }) }, last: judgements.get(f.id)[0]?.at }
    })
  }
  const outcome = (as, cls) => ({ status: as, cls: as === 'important' || as === 'convenient' ? as : cls })

  function saved({ tried = [], done = [], of = here } = {}) {
    const finished = new Set(done.map(targetKey))
    return [own, machine].flatMap(home => [...resultsIn(home)].flatMap(([check, { entries }]) => [...entries].flatMap(([key, { result }]) => {
      if (!result || (result.target.wt !== null && result.target.wt !== of)) return []
      // Another check may have finished a target of the same name. The time does not tell: a fixed clock
      // gives two scans the same one.
      const isSeen = finished.has(key) && written.has(`${check} ${key}`)
      return result.findings.map(f => ({ ...f, stale: tried.includes(check) && (!isSeen || Boolean(f.lastSeen)), ...(!isSeen && { lastSeen: f.lastSeen ?? result.started }) }))
    })))
  }

  function list({ checks, dismissed = false, ...scan } = {}) {
    return rank(weigh(saved(scan)).map(x => x.after).filter(f => (dismissed || f.status !== 'dismissed') && (!checks || checks.includes(f.check))))
  }

  function judge(entries) {
    // What was sent may hold a value: it is never repeated.
    const bad = detail => fail('BAD_JUDGEMENT', detail)
    if (!Array.isArray(entries) || !entries.length) throw bad('a list of judgements is wanted')
    for (const entry of entries) {
      if (!/^(?:sec|work)-[0-9a-f]{8}$/.test(entry?.id) || !/^[0-9a-f]{8}$/.test(entry.rev)) throw bad('each judgement needs the id and the rev of a finding')
      if (!AS.includes(entry.as)) throw bad(`as is one of ${AS.join(', ')}`)
      if (!REASONS.includes(entry.reason)) throw fail('BAD_REASON', `reason is one of ${REASONS.join(', ')}`)
    }
    return matched(entries).map(({ matches, as, reason }) => {
      write(matches, '', { as, reason })
      return { id: matches[0].before.id, ...outcome(as, matches[0].before.cls) }
    })
  }

  function snooze(entries, days) {
    if (!Number.isSafeInteger(days) || days < 1 || days > MAX_DAYS) throw fail('BAD_DAYS', `days is a whole number from 1 to ${MAX_DAYS}`)
    const found = matched(entries)
    if (days > MAX_URGENT_DAYS && found.some(({ matches }) => matches.some(x => x.after.cls === 'urgent'))) throw fail('BAD_DAYS', `an urgent item can be snoozed for at most ${MAX_URGENT_DAYS} days`)
    const until = new Date(time + days * DAY_MS).toISOString()
    return found.map(({ matches }) => {
      write(matches, '.later', { as: 'snoozed', until })
      return { id: matches[0].before.id, status: 'snoozed', cls: matches[0].after.cls, until }
    })
  }

  // [{matches, ...entry}]: the saved findings that each entry is about. It throws before anything is written.
  function matched(entries) {
    const byId = Map.groupBy(weigh(saved()), x => x.before.id)
    return entries.map(({ id, rev: wanted, ...entry }) => {
      if (!byId.has(id)) throw fail('UNKNOWN_ID', `${id} is not among the saved findings`)
      // More than one when the project and the machine hold the same thing at the same path.
      const matches = byId.get(id).filter(x => x.before.rev === wanted)
      if (!matches.length) throw fail('CHANGED', `${id} has changed since it was shown; scan again`)
      return { ...entry, matches }
    })
  }

  function write(matches, ending, what) {
    const [{ before, last }] = matches, { id, evidence, cls } = before
    // Later than every judgement of this id, also when the clock was set back or stands still.
    const at = new Date(Math.max(time, last ? Date.parse(last) + 1 : 0)).toISOString()
    for (const home of new Set(matches.map(x => homeOf(x.before.scope)))) {
      replace(path.join(sub(home, 'judged', true), `${id}.${before.rev}${ending}.json`), { id, evidence, values: judgedValues(before), cls, ...what, at })
    }
  }

  const reported = path.join(own, 'reported.json')
  const readReported = () => readRecord(reported, isReported) ?? {}
  function show(items) {
    if (!items.length) return
    const now = new Map(items.map(({ id, rev }) => [id, rev])), before = Object.entries(readReported()).filter(([id]) => !now.has(id))
    replace(reported, Object.fromEntries([...before, ...now].slice(-MAX_REPORTED)))
  }

  const word = what => { if (!WORD.test(what)) throw new TypeError('state: allow takes a fixed word'); return what }
  return {
    key, checkTarget, saveTarget, saveTargets, prune, visibility, list, judge, snooze,
    summary: notesIn(places.root, own, time), machineSummary: notesIn(places.root, machine, time),
    show, shownRev: id => (Object.hasOwn(readReported(), id) ? readReported()[id] : undefined),
    assess: findings => weigh(findings).map(x => x.after),
    firstTime: what => mark(path.join(sub(own, 'shown', true), hash16(what))),
    allow: what => { mark(path.join(sub(own, 'allowed', true), word(what))) },
    allowed: what => { const dir = sub(own, 'allowed'); return dir !== null && Boolean(orNull(() => fs.lstatSync(path.join(dir, word(what))), 'ENOENT')?.isFile()) },
  }
}
