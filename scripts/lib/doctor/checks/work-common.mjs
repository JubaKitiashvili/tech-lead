// scripts/lib/doctor/checks/work-common.mjs
// What the checks for work that exists only on this disk share: ages, words, the remotes that count,
// and how what git prints between NUL bytes is read.
//
// DAY, OLD, RECENT  milliseconds: a day; from which age on work counts (7 days); below which age it is
//                   important (90 days)
// QUICK             the fields that all six checks have in common
// shared(ctx, name, make) -> Promise: make() once per scan, for all checks that ask for name
// remotesOf(repo) -> {offsite, usable, unusable, holding, args}: the remotes outside this computer; those of them
//                   whose tracking refs say what is there, and the others; holding: [{name, refs}], those
//                   where a commit below such a ref is surely not only on this disk, which can be true of an
//                   unusable one too; args: `--remotes=<name>` of these
// cannotTell(remotes, what) -> an entry for notChecked
// byNul(take) -> onStdout: take(token) for each token that ends with NUL. Names are latin1 strings
//                   here, one character per byte, so that every name is told apart
// rawLog(onVersion, onCommit?) -> onStdout for `log --raw -z --no-abbrev`: onVersion(path, oid, mode, was)
//                   with what the commit made of it, and was: the mode in each parent, 000000 for no
//                   file; onCommit(line) for the line of the format
// GONE(oid) -> boolean: the id that stands for "no file"
// textOf(latin1) -> string. isText(latin1) -> boolean: false when textOf gives the name of another file
// named(name, max?) -> the name as it may stand in a sentence, in quotes
// some(names, {max, of}?) -> "'a', 'b' and 3 more"; the names are already in quotes. of: how many there are
//                   in all, when names is not the whole list
// count(n, noun, nouns?) -> '1 file', '30,000 files'. days(ms) -> '1 day', '12 days'.
// since(ms) -> 'today', '12 days ago'
// fileNamed(path, max?) -> like named, for a path: when it is too long, or a folder in it is called like a
//                   token, the last name in it is still shown
// placeOf(ctx, path, max?) -> a folder like that, with ~ for the home folder
// quoted(text) -> text for a command line, or null when it cannot stand in single quotes as it is
import { isUtf8 } from 'node:buffer'
import { cleanPath, cleanText } from '../secrets.mjs'

export const DAY = 86400000
export const OLD = 7 * DAY
export const RECENT = 90 * DAY
export const QUICK = Object.freeze({
  group: 'work', when: 'quick', runsProjectCode: false, needsNetwork: false, needsDatabase: false, timeoutMs: 8500, applies: () => true,
})
const MAX_NAME = 60
const MAX_NAMED = 3

// ctx.facts is one object per scan and is the same for all its checks.
const scans = new WeakMap()
export async function shared(ctx, name, make) {
  if (!scans.has(ctx.facts)) scans.set(ctx.facts, new Map())
  const made = scans.get(ctx.facts)
  if (made.has(name)) {
    // The check that began it may have ended and taken it along; then it is begun again.
    try { return await made.get(name) } catch (e) { if (e?.code !== 'TIMEOUT' || ctx.left() <= 0) throw e }
  }
  const making = make()
  making.catch(() => {})
  made.set(name, making)
  return making
}

export function remotesOf({ remotes }) {
  const offsite = remotes.filter(r => r.offsite), holding = offsite.filter(r => r.refs ?? r.holds).map(r => ({ name: r.name, refs: r.refs ?? r.holds }))
  return { offsite, usable: offsite.filter(r => r.refs), unusable: offsite.filter(r => !r.refs), holding, args: holding.map(r => `--remotes=${r.name}`) }
}

export const cannotTell = (remotes, what) => ({
  reason: 'remote-unknown', kind: 'needs-you',
  text: `cannot tell what is on ${some(remotes.map(r => named(r.name)))}: its settings do not say that fetch and push of all branches lead to one place (git remote lists the remotes; its settings page at the host shows the address); ${what}`,
})

export function byNul(take) {
  let rest = ''
  return piece => {
    const tokens = (rest + piece.toString('latin1')).split('\0')
    rest = tokens.pop()
    for (const token of tokens) take(token)
  }
}

export function rawLog(onVersion, onCommit = () => {}) {
  let version = null
  return byNul(token => {
    // What follows a record is a path, whatever it looks like.
    if (version) { const { oid, mode, was } = version; version = null; onVersion(token, oid, mode, was); return }
    const line = token.replace(/^\n/, '')
    if (line === '') return
    if (!line.startsWith(':')) { onCommit(line); return }
    // One colon, mode and id per parent, then those of the result.
    const parents = line.match(/^:+/)[0].length, fields = line.slice(parents).split(' ')
    version = { mode: fields[parents], oid: fields[2 * parents + 1], was: fields.slice(0, parents) }
  })
}
export const GONE = oid => /^0+$/.test(oid)

export const textOf = latin1 => Buffer.from(latin1, 'latin1').toString('utf8')
export const isText = latin1 => isUtf8(Buffer.from(latin1, 'latin1'))
const short = (text, max) => (text.length > max ? `${text.slice(0, max - 1).toWellFormed().replace(/\ufffd$/, '')}…` : text)
// Cleaned as a whole and as a path too: in a part of it a token is not known again.
export const named = (name, max = MAX_NAME) => `'${short(cleanText(cleanPath(name, Infinity), Infinity), max)}'`
export const some = (names, { max = MAX_NAMED, of = names.length } = {}) => {
  const shown = names.slice(0, max), rest = of - shown.length
  if (rest) return `${shown.join(', ')} and ${rest.toLocaleString('en-US')} more`
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown.join('')
}
export const count = (n, noun, nouns = `${noun}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? noun : nouns}`
export const days = ms => count(Math.max(0, Math.floor(ms / DAY)), 'day')
export const since = ms => (ms < DAY ? 'today' : `${days(ms)} ago`)

// The end of a path says more than its beginning. Cleaned as a whole first: a secret can go over several folders.
export function fileNamed(file, max = MAX_NAME) {
  const text = cleanPath(file, Infinity), last = text.replace(/\/+$/, '').split('/').at(-1)
  return `'${text.length <= max && !text.includes('<secret ') ? text : short(last === text ? text : `…/${last}`, max)}'`
}
export const placeOf = ({ home }, folder, max = MAX_NAME + 20) => fileNamed(folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder, max)

export const quoted = text => (/['\ufffd\p{Cc}]/u.test(text) ? null : `'${text}'`)
