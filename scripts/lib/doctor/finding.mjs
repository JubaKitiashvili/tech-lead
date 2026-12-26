// scripts/lib/doctor/finding.mjs
// What a finding is, how severe it is, and which of two findings says the same thing twice. Pure:
// no file, no process, no clock.
//
// finding({check, group, rule, path?, target, evidence, count, text, fix, line?, seen?, fixFacts?,
//   scope?, family?, values?, saved?, test?, installed?, cls?, clsPublic?, parts?, isUsers?}) -> Finding, with an id.
//   A mistake of the check is a TypeError.
//   group     'security' or 'work'
//   rule      tells findings of one file apart. The id is made from check, raw path and raw rule
//   path      '' when there is none. Everything kept or printed is cleaned here (secrets.mjs), which
//             also masks a full commit id. A long path is cut, with `…` at its end. `inexact: true` in the finding: the
//             path that is shown is not the real one, so no command may use it, and there is none in fixFacts
//   isUsers   path begins with `~/` for the home folder of the owner; so it is with scope 'machine'. In the project a
//             folder called ~ is meant, which nobody can tell from the shown path: `inexact` too
//   target    {wt, name, scope?}: what the check looked at, and what a later clean result closes. wt
//             is the id of a worktree, or null for the whole repository and for scope 'machine'.
//             name is an id, a hash or a fixed word: it is saved as it is. checkedTarget(target) ->
//             a copy, or a TypeError
//   evidence  hashes or commit ids; for values and parts it is made here
//   text      fixed words and cleaned names; `list` fills {count} and {worst}
//   count     what {count} says; for parts it is their number, whatever is given
//   fix       one of FIXES: a finding without a next step is none
//   fixFacts  for nextFor (next.mjs). A `command` that cleaning would change is left out: it would name
//             something else. `rules` and `steps` that are too long are a TypeError
//   seen      the facts a reviewer needs; required when the class can become urgent. Its keys, and
//             those of fixFacts, are plain words. With values each value has a `kind`: its own in
//             values[i].seen when the kinds differ, else the one here. 'private-key' decides the class
//   values    of a secret (family 'secret'), one per value: {hash, certainty: 'certain'|'look',
//             on: [remote], unsure, shipped, older?, seen?}. on: only 'owner/repo', or a hash for another host.
//             older: a saved version that is not the one of now has it; only the history knows
//             seen: facts about this value alone; `list` puts those of the values that are left
//             into seen.values
//   cls       'urgent'|'important'|'convenient', of everything without values; clsPublic replaces
//             it when the repository is public
//   parts     of a package finding from GitHub: [{hash, severity}]
// FIXES: the twelve keys of the table of next steps. CLASSES: from severe to not.
// EXPOSURES: from least to most. 'unknown' is above 'private': it may be public.
// expose(f, visibilityOf) -> f with `exposure` in each value. visibilityOf(slug) -> 'public'|
//   'private'|'unknown'
// classify(f, visibility?) -> one of CLASSES. visibility is that of the repository
// rev(f) -> 8 hex: another one when a judgement of f has to be thought over. f.cls is the class
//   before any judgement, so for a finding from `list` take its own `rev`
// covers(judged, f) -> boolean: nothing about f is new or worse than in {evidence, values, cls}
// joinRepeats(findings, order) -> Finding[]: without what another one already says. order: the
//   check ids; the result does not depend on the order of the findings. ships: true when only
//   another check has seen that a value ships with the app; finalText says it. When the finding of that check
//   goes, the one that stays gets its next step too, in fixFacts.steps. worstOnGitHub: the severity that made a lockfile finding
//   important; finalText says it
// finalText(f) -> string: the text with its numbers, after joinRepeats and classify
// rank(findings) -> Finding[]: class, certain before look, security before work, id
import path from 'node:path'
import { canonicalJson, sha256Hex } from '../canonical.mjs'
import { cleanPath, cleanSentence, cleanText } from './secrets.mjs'

export const FIXES = Object.freeze([
  'drop-rule', 'ignore-file', 'prune-worktrees', 'pin', 'key-in-code', 'workflow', 'table-security', 'package',
  'review', 'revoke', 'github-setting', 'keep-work',
])
export const CLASSES = Object.freeze(['urgent', 'important', 'convenient', 'collapsed'])
export const EXPOSURES = Object.freeze(['here', 'private', 'unknown', 'public'])
const CERTAINTIES = ['look', 'certain']
const SEVERITIES = ['low', 'medium', 'moderate', 'high', 'critical'] // GitHub says medium, npm moderate
const NOT_RATED = 'not rated'
const HASH = /^[0-9a-f]{8,64}$/
const SLUG = /^[\w.-]{1,100}\/[\w.-]{1,100}$/
const PLAIN_WORDS = /^(?=.{1,40}$)[A-Za-z][a-z]*(?:(?:_|(?=[A-Z]))[A-Za-z][a-z]*)*$/
export const NO_COPY = 'no copy found outside this computer, as far as this clone knows'
const MAX_TEXT = 500
const MAX_PATH = 200

const higher = (scale, a, b) => (scale.indexOf(a) >= scale.indexOf(b) ? a : b)
const hash16 = text => sha256Hex(text).slice(0, 16)
const need = (ok, what) => { if (!ok) throw new TypeError(`finding: ${what}`) }
const nothingElse = rest => need(Object.keys(rest).length === 0, `unknown field ${Object.keys(rest)[0]}`)
const isCount = n => Number.isSafeInteger(n) && n > 0
const unique = list => [...new Set(list)].sort()

// ---------------------------------------------------------------- making one

export function finding({
  check, group, rule, path: raw = '', target, evidence, count, text, fix, line, seen, fixFacts, scope, family, values, saved = false,
  test = false, installed = '', cls, clsPublic, parts, isUsers, ...rest
}) {
  nothingElse(rest)
  need(/^[a-z][a-z0-9-]*$/.test(check), 'check')
  need(group === 'security' || group === 'work', 'group')
  need(typeof rule === 'string' && typeof raw === 'string' && typeof text === 'string', 'rule, path and text are strings')
  need(FIXES.includes(fix), 'fix is no key of the table of next steps')
  need(isCount(count) && (line === undefined || isCount(line)), 'count and line are 1 or more')
  need(family === undefined || family === 'secret' || family === 'package', 'family')
  const where = targetOf(target, scope)
  need(scope === undefined || scope === (where.scope ?? 'repo'), 'scope is not that of the target')

  const own = CLASSES.slice(0, 3)
  need((values === undefined) !== (cls === undefined), 'either values or cls')
  need(cls === undefined || (own.includes(cls) && (clsPublic === undefined || own.includes(clsPublic))), 'cls')
  need(values === undefined || (family === 'secret' && Array.isArray(values) && values.length > 0 && clsPublic === undefined), 'values belong to a secret')
  need(parts === undefined || (family === 'package' && Array.isArray(parts) && parts.length > 0), 'parts belong to a package')
  // A doubtful value becomes a certain one when another check is certain of it, so all need facts.
  need(!values || values.every(v => typeof kindOf(v, { seen }) === 'string'), 'a secret needs seen.kind')
  need(seen !== undefined || (cls !== 'urgent' && clsPublic !== 'urgent'), 'what can be urgent needs seen')
  need(!fixFacts || Object.values(fixFacts).every(v => typeof v === 'string' || typeof v === 'number'), 'fixFacts is flat')

  const kept = values && oneEach(values.map(valueOf)), bits = parts && oneEach(parts.map(partOf))
  const proof = (kept ?? bits)?.map(x => x.hash) ?? evidence
  need(Array.isArray(proof) && proof.every(x => HASH.test(x)), 'evidence is a list of hashes')
  // Names from a file can hold half a character, which has no canonical form.
  const shown = shownPath(raw), inexact = shown !== raw || (raw.startsWith('~/') && !(isUsers ?? where.scope === 'machine'))
  const id = sha256Hex(canonicalJson([check, raw, rule].map(s => s.toWellFormed()))).slice(0, 8)
  return withoutUndefined({
    id: `${group === 'work' ? 'work' : 'sec'}-${id}`, check, group, rule: strict(rule), path: shown, inexact: inexact || undefined,
    // Two paths can look the same once they are cleaned; repeats are found with these.
    pathId: hash16(raw), folderId: hash16(path.posix.dirname(path.posix.normalize(raw.replace(/^\/+/, '')))),
    line, target: where, scope: where.scope ?? 'repo', family, evidence: unique(proof), count: bits?.length ?? count, text: cleanSentence(text, MAX_TEXT), fix,
    fixFacts: factsForFix(fixFacts, inexact), seen: cleaned(seen), values: kept, saved: saved || undefined, test: test || undefined, installed: cleanPath(installed) || undefined, cls, clsPublic, parts: bits,
  })
}

function shownPath(raw) {
  const all = cleanPath(raw, Infinity)
  return all.length > MAX_PATH ? `${cleanPath(all, MAX_PATH - 1)}…` : all
}

const withoutUndefined = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

export const checkedTarget = target => targetOf(target)

function targetOf(target, scope) {
  const { wt, name, scope: own = scope === 'machine' ? undefined : 'repo', ...rest } = target ?? {}
  nothingElse(rest)
  need(wt === null || /^[\w-]{1,64}$/.test(wt ?? ''), 'target.wt is a worktree id or null')
  need(typeof name === 'string' && /^[\w.:/@-]{0,200}$/.test(name), 'target.name is an id, a hash or a fixed word')
  need(own === 'repo' || (own === 'machine' && wt === null), 'target.scope')
  return own === 'machine' ? { wt, name, scope: own } : { wt, name }
}

function valueOf({ hash, certainty, on = [], unsure = false, shipped = false, older = false, seen, ...rest }) {
  nothingElse(rest)
  need(HASH.test(hash) && CERTAINTIES.includes(certainty), 'a value has a hash and a certainty')
  need(Array.isArray(on) && on.every(x => SLUG.test(x) || HASH.test(x)), 'on is a list of owner/repo and hashes')
  return withoutUndefined({ hash, certainty, on: unique(on.map(x => x.toLowerCase())), unsure: Boolean(unsure), shipped: Boolean(shipped), older: older || undefined, seen: cleaned(seen) })
}

function partOf({ hash, severity, ...rest }) {
  nothingElse(rest)
  need(HASH.test(hash), 'a part has a hash')
  return { hash, severity: SEVERITIES.includes(severity) ? severity : NOT_RATED }
}

// One entry per hash, in order of hash; of two the one with the stronger facts of both.
function oneEach(list) {
  const byHash = new Map()
  for (const x of list) {
    const y = byHash.get(x.hash)
    byHash.set(x.hash, !y ? x : x.severity ? { ...y, severity: higher(SEVERITIES, y.severity, x.severity) }
      : { ...x, ...y, certainty: higher(CERTAINTIES, x.certainty, y.certainty), on: unique([...x.on, ...y.on]), unsure: x.unsure || y.unsure, shipped: x.shipped || y.shipped, ...((x.older || y.older) && { older: true }) })
  }
  return [...byHash.values()].sort(byKey('hash'))
}

const byKey = key => (a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0)

// A name or a line from a file, which can hold a path too: what is masked in either.
const strict = (s, max) => cleanText(cleanPath(s, Infinity), max)

function cleaned(x) {
  if (typeof x === 'string') return strict(x)
  if (Array.isArray(x)) return x.map(cleaned)
  if (x && typeof x === 'object') need(Object.keys(x).every(k => PLAIN_WORDS.test(k)), 'the names of facts are plain words')
  if (x && typeof x === 'object') return withoutUndefined(Object.fromEntries(Object.entries(x).map(([k, v]) => [k, cleaned(v)])))
  need(x === undefined || x === null || typeof x === 'boolean' || Number.isFinite(x), 'facts are text and numbers')
  return x
}

// What the owner acts on is whole or not there. A command quotes names as they are, so it is read as any text.
function factsForFix(facts, inexact) {
  if (!facts) return undefined
  const { command, ...rest } = facts, out = cleaned(rest)
  for (const key of ['rules', 'steps']) {
    if (typeof rest[key] !== 'string') continue
    out[key] = cleanSentence(rest[key], Infinity)
    need(out[key].length <= MAX_TEXT, `${key} is too long`)
  }
  return typeof command === 'string' && !inexact && strict(command, MAX_TEXT) === command ? { ...out, command } : out
}

// ---------------------------------------------------------------- how severe

const neverSeen = () => 'unknown'
const exposureOf = ({ on, unsure }, visibilityOf = neverSeen) =>
  on.map(slug => visibilityOf(slug)).reduce((a, b) => higher(EXPOSURES, a, b), unsure ? 'unknown' : 'here')
const exposed = v => v.exposure ?? exposureOf(v)

export const expose = (f, visibilityOf) => (f.values ? { ...f, values: f.values.map(v => ({ ...v, exposure: exposureOf(v, visibilityOf) })) } : f)

const kindOf = (v, { seen }) => v.seen?.kind ?? seen?.kind

function classOfValue(v, f) {
  const { test, saved, installed } = f
  const certain = v.certainty === 'certain', exposure = exposed(v), isOut = v.shipped || exposure === 'public'
  // A sample in a package of somebody else is nothing that the owner could revoke.
  if (installed || (test && (!certain || kindOf(v, f) === 'private-key'))) return 'collapsed'
  if (isOut && certain && !test) return 'urgent'
  return isOut || exposure !== 'here' || saved ? 'important' : 'convenient'
}

const isWorse = (a, b) => CLASSES.indexOf(a) < CLASSES.indexOf(b)

export function classify(f, visibility) {
  // Each value alone: a certain key here and a doubtful one in public are not a certain one in public.
  if (f.values) return f.values.map(v => classOfValue(v, f)).reduce((a, b) => (isWorse(a, b) ? a : b))
  return (visibility === 'public' && f.clsPublic) || f.cls
}

// What a judgement is about.
export const judgedValues = f => (f.values ?? []).map(v => ({ hash: v.hash, certainty: v.certainty, exposure: exposed(v), shipped: v.shipped })).sort(byKey('hash'))

export const rev = f => sha256Hex(canonicalJson([[...f.evidence].sort(), judgedValues(f), f.cls ?? classify(f)])).slice(0, 8)

export function covers(judged, f) {
  const evidence = new Set(judged.evidence), values = new Map(judged.values.map(v => [v.hash, v]))
  const notHigher = (scale, a, b) => scale.indexOf(a) <= scale.indexOf(b)
  return f.evidence.every(x => evidence.has(x)) && !isWorse(f.cls, judged.cls) && judgedValues(f).every(v => {
    const was = values.get(v.hash)
    return was && notHigher(EXPOSURES, v.exposure, was.exposure) && notHigher(CERTAINTIES, v.certainty, was.certainty) && (was.shipped || !v.shipped)
  })
}

// ---------------------------------------------------------------- repeats

export function joinRepeats(findings, order = []) {
  const out = withoutLockfileParts(withoutCurrentValues(withoutLaterChecks(withStrongestFacts(findings), order)))
  return out.sort((a, b) => byKey('id')(a, b) || byKey('all')({ all: JSON.stringify(a) }, { all: JSON.stringify(b) }))
}

export const isHistory = ({ target, scope }) => target.wt === null && target.name === 'history' && scope === 'repo'
const without = (f, key, gone) => {
  const left = f[key].filter(x => !gone.has(x.hash))
  return left.length === f[key].length ? f : { ...f, [key]: left, evidence: left.map(x => x.hash).sort(), count: left.length }
}

function withStrongestFacts(findings) {
  const facts = new Map()
  for (const v of findings.flatMap(f => f.values ?? [])) {
    const { certainty, exposure, shipped, older } = facts.get(v.hash) ?? {}
    facts.set(v.hash, { certainty: higher(CERTAINTIES, v.certainty, certainty), exposure: higher(EXPOSURES, exposed(v), exposure), shipped: v.shipped || Boolean(shipped), ...((v.older || older) && { older: true }) })
  }
  return findings.map(f => {
    if (!f.values) return f
    const values = f.values.map(v => ({ ...v, ...facts.get(v.hash) }))
    // Its own text does not say so: another check has seen it.
    return { ...f, values, ...(values.some((v, i) => v.shipped && !f.values[i].shipped) && { ships: true }) }
  })
}

// Two checks that read the same file: the earlier one says it all when it has every value of the later one. Two findings of one
// check are two on purpose.
function withoutLaterChecks(findings, order) {
  const placeInOrder = new Map(order.map((check, i) => [check, i])), byFile = new Map()
  const at = f => placeInOrder.get(f.check) ?? order.length
  const fileOf = (f, isCurrent) => canonicalJson([f.scope, isCurrent, f.pathId])
  const isCurrent = f => f.target.wt !== null
  for (const f of findings) {
    if (!f.values) continue
    const file = fileOf(f, isCurrent(f))
    if (!byFile.has(file)) byFile.set(file, [])
    byFile.get(file).push({ f, at: at(f), hashes: new Set(f.values.map(v => v.hash)) })
  }
  const saidBy = (f, current) => (byFile.get(fileOf(f, current)) ?? []).filter(other => other.at < at(f) && f.values.every(v => other.hashes.has(v.hash)))
  const shipping = new Set()
  // What is in the files now never goes because of something older.
  const left = findings.filter(f => {
    const by = f.values ? [...saidBy(f, true), ...(isCurrent(f) ? [] : saidBy(f, false))] : []
    if (by.length && f.values.some(v => v.shipped)) for (const other of by) shipping.add(other.f)
    return !by.length
  })
  return left.map(f => (shipping.has(f) ? withStepForShipped(f) : f))
}

// Out of git is not enough for a key that everybody has who has the app.
function withStepForShipped(f) {
  if (f.fix !== 'ignore-file') return f
  const n = f.values.filter(v => v.shipped).length, first = `after your yes, take ${f.path || 'the file'} out of git, keep it on this computer and add it to .gitignore`
  const revoke = n === 1 ? 'revoke the key that ships, pushed or not, and give the new one a name without the public prefix and use it only on a server'
    : 'revoke the keys that ship, pushed or not, and give the new ones names without the public prefix and use them only on a server'
  return { ...f, fixFacts: { ...f.fixFacts, steps: `${first}; ${revoke}${n < f.values.length ? '; revoke the others if the file was ever pushed' : ''}` } }
}

// An old version says nothing new about a value that is in the files now, unless it is worse there: a
// live key in a test file is less than the same key in old code.
function withoutCurrentValues(findings) {
  const current = new Map()
  for (const f of findings) {
    if (!f.values || f.target.wt === null) continue
    for (const v of f.values) {
      const cls = classOfValue(v, f), was = current.get(v.hash)
      if (!was || isWorse(cls, was)) current.set(v.hash, cls)
    }
  }
  const isShown = (v, f) => current.has(v.hash) && !isWorse(classOfValue(v, f), current.get(v.hash))
  return findings.map(f => (f.values && isHistory(f) ? without(f, 'values', new Set(f.values.filter(v => isShown(v, f)).map(v => v.hash))) : f))
    .filter(f => f.values?.length !== 0)
}

const classOfPart = ({ severity }) => (['low', 'medium', 'moderate'].includes(severity) ? 'convenient' : 'important')
const louder = (a, b) => (isWorse(b, a) ? b : a)

// What a lockfile finding says too is taken out of GitHub's. Malware only when that finding is urgent as well, or nobody would say it.
// Of the others the louder class stays with the lockfile finding, and what is left of GitHub's has the class of what is left.
function withoutLockfileParts(findings) {
  const byFolder = Map.groupBy(findings.filter(f => f.family === 'package' && !f.parts), f => f.folderId), raised = new Map()
  const left = findings.map(f => {
    if (!f.parts || !byFolder.has(f.folderId)) return f
    const gone = new Set(), isMalware = f.cls === 'urgent'
    for (const part of f.parts) {
      const same = byFolder.get(f.folderId).filter(other => other.evidence.includes(part.hash) && (!isMalware || other.cls === 'urgent'))
      if (same.length) gone.add(part.hash)
      for (const other of same) if (isWorse(classOfPart(part), other.cls)) raised.set(other, higher(SEVERITIES, part.severity, raised.get(other)))
    }
    const rest = without(f, 'parts', gone)
    return rest === f || isMalware || !rest.parts.length ? rest : { ...rest, cls: rest.parts.map(classOfPart).reduce(louder) }
  })
  // Its own text names another severity.
  return left.map(f => (raised.has(f) ? { ...f, cls: 'important', worstOnGitHub: raised.get(f) } : f)).filter(f => f.parts?.length !== 0)
}

// ---------------------------------------------------------------- showing

export function finalText(f) {
  const worst = (f.parts ?? []).reduce((a, { severity }) => higher(SEVERITIES, a, severity), NOT_RATED)
  let text = f.text.replace(/\{(count|worst)\}/g, (_, what) => (what === 'count' ? f.count : worst))
  if (f.worstOnGitHub) text = `${text}; worst on GitHub: ${f.worstOnGitHub}`
  const ships = f.ships ? f.values.filter(v => v.shipped).length : 0
  if (ships) text = `${text.replace(/\.$/, '')}; ${f.count === 1 ? 'it ships' : ships === f.count ? 'they ship' : `${ships} of them ${ships === 1 ? 'ships' : 'ship'}`} with the app`
  return f.values && f.cls === 'convenient' ? `${text.replace(/\.$/, '')}; ${NO_COPY}` : text
}

export function rank(findings) {
  const isDoubtful = f => Boolean(f.values) && f.values.every(v => v.certainty === 'look')
  const keyed = findings.map(f => ({ f, key: [CLASSES.indexOf(f.cls), Number(isDoubtful(f)), Number(f.group === 'work')] }))
  return keyed.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2] || byKey('id')(a.f, b.f)).map(x => x.f)
}
