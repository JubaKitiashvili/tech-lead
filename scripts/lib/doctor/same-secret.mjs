// scripts/lib/doctor/same-secret.mjs
// One key is one item in the report, wherever it stands. What is saved stays one finding for each check, path and rule, so
// that closing, partial targets and `not looked at` work for each place alone. Pure.
//
// joinSameSecret(findings, {order, isAll}?) -> findings, ranked
//   findings  weighed ones, as `list` (with dismissed: true) and `assess` of state.mjs give them; those not saved have
//             `partial` and no rev
//   order     the ids of the checks; isAll: keep also what is dismissed or snoozed
//   Findings of secrets that share a value are one, also over a third one. It has the loudest class, the path, line, text and
//   next step of the first current place, the count and the values of all, seen.places with the other places, and `members`,
//   the findings that it stands for. lastSeen is that of the first place, whose text and next step are shown: one that was seen
//   now comes before the others, but an old version never comes before a current file.
//   It is dismissed or snoozed only when each of them is one of the two.
//   What is worth a collapsed line alone joins nothing and has no part in the rev. It is a place of an item that has all its values.
// judgedTogether(findings, {id, rev}) -> [{id, rev}]: the saved findings that a judgement of a shown item is about. findings:
//   all that are saved, dismissed ones too. An item that is not among them comes back as it is, for `judge` to refuse
import { canonicalJson, sha256Hex } from '../canonical.mjs'
import { count, fileNamed, some } from './checks/work-common.mjs'
import { CLASSES, isHistory, NO_COPY, rank } from './finding.mjs'

const MAX_PLACES = 20
// What the owner has put away: an item is hidden when all its places are.
export const isHidden = f => f.status === 'dismissed' || f.status === 'snoozed'

export function joinSameSecret(findings, { order = [], isAll = false } = {}) {
  const taken = new Set(), out = []
  for (const { loud, quiet } of groupsOf(findings)) {
    for (const f of loud) taken.add(f)
    if (!isAll && loud.every(isHidden)) continue
    for (const f of quiet) taken.add(f)
    out.push(oneOf(loud, quiet, order))
  }
  return rank([...out, ...findings.filter(f => !taken.has(f) && (isAll || !isHidden(f)))])
}

export function judgedTogether(findings, { id, rev }) {
  const item = joinSameSecret(findings, { isAll: true }).find(f => f.members && f.rev === rev && f.members.some(member => member.id === id))
  return item ? item.members.map(member => ({ id: member.id, rev: member.rev })) : [{ id, rev }]
}

// [{loud, quiet}]. Saved findings alone say which ones are one: `judge` knows no others.
function groupsOf(findings) {
  const loud = findings.filter(f => f.values && f.cls !== 'collapsed'), groups = new Set(), byHash = new Map()
  const add = (f, from) => {
    const all = [...from], first = all[0] ?? { loud: [], quiet: [] }
    groups.add(first)
    for (const other of all.slice(1)) { first.loud.push(...other.loud); groups.delete(other) }
    first.loud.push(f)
    for (const x of first.loud) for (const hash of x.evidence) byHash.set(hash, first)
  }
  const near = f => new Set(f.evidence.map(hash => byHash.get(hash)).filter(Boolean))
  for (const f of loud) if (!f.partial) add(f, near(f))
  // Not saved: it goes to the first, also when it has values of two. A value of its own can lead the next one there.
  for (const f of loud) if (f.partial) {
    const [first] = near(f)
    if (!first) { add(f, []); continue }
    first.loud.push(f)
    for (const hash of f.evidence) if (!byHash.has(hash)) byHash.set(hash, first)
  }
  for (const f of findings) {
    if (!f.values || f.cls !== 'collapsed') continue
    const own = new Set(f.evidence.map(hash => byHash.get(hash)))
    if (own.size === 1 && !own.has(undefined)) [...own][0].quiet.push(f)
  }
  return groups
}

const compared = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const placeOf = f => `${f.scope} ${isHistory(f)} ${f.pathId}`

function oneOf(loud, quiet, order) {
  const place = new Map(order.map((check, i) => [check, i]))
  // Of a dismissed item that came back the reason comes first.
  const keyOf = f => [Number(isHistory(f)), Number(Boolean(f.lastSeen)), Number(isHidden(f)), CLASSES.indexOf(f.cls), place.get(f.check) ?? order.length, f.path, f.line ?? 0, f.id]
  const sorted = loud.map(f => ({ f, key: keyOf(f) })).sort((a, b) => a.key.reduce((found, x, i) => found || compared(x, b.key[i]), 0)).map(({ f }) => f)
  const [lead] = sorted, others = [...sorted.slice(1), ...quiet], text = textOf(lead, others)
  if (!others.length) return text === lead.text ? lead : { ...lead, text }
  const open = sorted.filter(f => !isHidden(f)), saved = sorted.filter(f => !f.partial), values = new Map(sorted.flatMap(f => f.values.map(v => [v.hash, v])))
  const { partial: _, rev: __, stale: ___, lastSeen: ____, ...rest } = lead
  const isSeen = !lead.lastSeen, places = placesOf(lead, others)
  return {
    ...rest, text, count: values.size, evidence: [...values.keys()].sort(), values: [...values.values()], members: sorted,
    id: saved[0]?.id ?? lead.id, ...(saved.length ? { rev: revOf(saved) } : { partial: true }),
    cls: CLASSES.find(cls => (open.length ? open : sorted).some(f => f.cls === cls)), status: (open.find(f => f.status === 'open') ?? open[0] ?? lead).status,
    stale: !isSeen && sorted.some(f => f.stale), ...(!isSeen && { lastSeen: lead.lastSeen }),
    seen: { ...lead.seen, ...(places.length && { places: places.slice(0, MAX_PLACES) }), ...(places.length > MAX_PLACES && { morePlaces: places.length - MAX_PLACES }) },
  }
}

const revOf = saved => (saved.length === 1 ? saved[0].rev : sha256Hex(canonicalJson(saved.map(f => [f.id, f.rev]).sort((a, b) => compared(a.join(), b.join())))).slice(0, 8))

const placesOf = (lead, others) => [...new Map(others.filter(f => placeOf(f) !== placeOf(lead) || isBeside(f, lead)).map(f => [`${placeOf(f)} ${placeOf(f) === placeOf(lead) ? f.line : ''}`, {
  path: f.path, ...(f.inexact && { inexact: true }), ...(f.line && { line: f.line }), ...(isHistory(f) && { old: true }), ...(f.lastSeen && { lastSeen: f.lastSeen.slice(0, 10) }),
}]).reverse()).values()].reverse()

// ---------------------------------------------------------------- the words

// Two findings of one check in one file are two things to do: a permission rule, and a value beside it.
const isBeside = (f, lead) => f.check === lead.check && f.id !== lead.id && placeOf(f) === placeOf(lead)

function textOf(lead, others) {
  const isOld = isHistory(lead), own = new Set(lead.evidence), all = [lead, ...others], total = new Set(all.flatMap(f => f.evidence))
  // Of a key that is in the files now it is enough to know that old versions have it. Which ones, seen.places says.
  const there = others.filter(f => isHistory(f) === isOld && placeOf(f) !== placeOf(lead)), says = []
  const shared = new Set(there.flatMap(f => f.evidence).filter(hash => own.has(hash))).size
  if (shared) {
    const what = own.size === 1 ? 'it is' : shared === own.size ? 'they are' : `${shared} of them ${shared === 1 ? 'is' : 'are'}`
    says.push(`${what} also in ${isOld ? 'old versions of ' : ''}${named(there.filter(f => f.evidence.some(hash => own.has(hash))))}`)
  }
  const twice = others.filter(f => isBeside(f, lead) && f.evidence.some(hash => own.has(hash)))
  if (twice.length) says.push(`${own.size === 1 ? 'it is' : 'some of it is'} also in another place of this file${twice[0].line ? ` (line ${twice[0].line})` : ''}`)
  const more = total.size - own.size
  if (more) {
    const holds = there.filter(f => f.evidence.some(hash => !own.has(hash)))
    says.push(`${count(more, 'other secret')} ${more === 1 ? 'is' : 'are'} in ${holds.length ? named(holds) : isOld || others.some(f => !isHistory(f)) ? 'the same file' : 'its old versions'}`)
  }
  const old = isOld ? 0 : new Set(all.flatMap(f => (isHistory(f) ? f.evidence : f.values.filter(v => v.older).map(v => v.hash)))).size
  if (old) says.push(`old versions hold ${total.size === 1 ? 'it' : old === total.size ? 'them' : `${old} of them`} too`)
  if (!says.length) return lead.text
  const end = `; ${NO_COPY}`, has = f => f.text.endsWith(end), base = has(lead) ? lead.text.slice(0, -end.length) : lead.text
  return `${base.replace(/\.$/, '')}; ${says.join('; ')}${all.every(has) ? end : ''}`
}

function named(findings) {
  const files = [...new Map(findings.map(f => [placeOf(f), f.path])).values()], names = files.filter(Boolean)
  return names.length ? some(names.map(file => fileNamed(file)), { of: files.length }) : count(files.length, 'more place')
}
