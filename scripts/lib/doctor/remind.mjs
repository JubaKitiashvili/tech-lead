// scripts/lib/doctor/remind.mjs
// The one line that the owner sees at the start of a session. It is read from what earlier scans saved:
// no git, no network, nothing of the project except the names in its git folder. So it is quick.
//
// summariesOf(findings, {repo, now, before, isQuick, isFull}) -> {project, machine}: each a Summary (state.mjs), of what
//   belongs to the project and to the whole machine. findings: all that are saved,
//   with the dismissed ones. before: the last Summary of this worktree. isQuick, isFull: what this scan was
// countsOf(summary, now) -> {urgent, look, important, convenient}, with the snoozed ones whose time is over
// machineCounts(machine, now) -> the same of what belongs to the whole machine. machine: from openMachine
// overallOf(notes, now) -> {quickAt, fullAt, urgent, look, important, convenient} | null: of the worktree that needs the owner most,
//   with the newest times of all
// reminder(dir, {env, now}) -> {line: string | null, isStale}: what is due, and it counts as said now. isStale: the last
//   look at all projects is over REFRESH_MS old. Throws what the state throws
import path from 'node:path'
import { nearby } from './git-read.mjs'
import { isHidden, joinSameSecret } from './same-secret.mjs'
import { cleanPath, cleanText } from './secrets.mjs'
import { hash16, openMachine, openNotes } from './state.mjs'

const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR
export const REFRESH_MS = DAY
const URGENT_MS = 8 * HOUR
const OTHERS_MS = DAY
const DUE_MS = 7 * DAY
const CHECK_MS = 30 * DAY // how old a full check may be, and how recent the last work in a project that needs one
const GONE_MS = 3 * DAY
const KINDS = ['urgent', 'look', 'important', 'convenient']

const orNull = look => { try { return look() } catch { return null } }

// ---------------------------------------------------------------- what is known

const kindOf = f => (f.cls === 'urgent' && (f.was ?? f.status) !== 'confirmed' ? 'look' : f.cls)

export function summariesOf(findings, { repo, now, before, isQuick, isFull }) {
  const main = repo.worktrees.find(w => w.main)?.path ?? repo.top, at = new Date(now).toISOString()
  const named = { name: path.basename(cleanPath(main, Infinity)).slice(0, 200), top: cleanPath(repo.top, Infinity), quickAt: isQuick ? at : before?.quickAt ?? null, fullAt: isFull ? at : before?.fullAt ?? null }
  // Parted before a key becomes one item: one that is in both must not count only for the computer.
  const [machine, project] = [true, false].map(isMachine => ({ v: 1, ...named, ...countedOf(joinSameSecret(findings.filter(f => (f.scope === 'machine') === isMachine), { isAll: true })) }))
  return { project, machine }
}

function countedOf(items) {
  const counts = Object.fromEntries(KINDS.map(kind => [kind, 0])), later = []
  for (const f of items) {
    if (f.cls === 'collapsed') continue
    const members = f.members ?? [f], asleep = members.filter(m => m.status === 'snoozed' && m.was !== 'dismissed')
    if (!members.every(isHidden)) counts[kindOf(f)]++
    else if (asleep.length) later.push({ until: asleep.map(m => m.until).sort()[0], kind: KINDS.find(kind => asleep.some(m => kindOf(m) === kind)) ?? 'convenient' })
  }
  return { ...counts, later }
}

export function countsOf(summary, now) {
  const counts = Object.fromEntries(KINDS.map(kind => [kind, summary[kind]]))
  for (const { until, kind } of summary.later) if (Date.parse(until) <= now) counts[kind]++
  return counts
}

export const MACHINE = '00000000' // in place of the id of a worktree
export function machineCounts(machine, now) {
  const summary = machine.read().get(MACHINE)
  return summary ? countsOf(summary, now) : Object.fromEntries(KINDS.map(kind => [kind, 0]))
}

const newest = times => times.filter(Boolean).sort().at(-1) ?? null
const byNeed = (a, b) => KINDS.reduce((found, kind) => found || b[kind] - a[kind], 0)

export function overallOf(notes, now) {
  const all = [...notes.read().values()]
  if (!all.length) return null
  const [worst] = all.map(summary => ({ name: summary.name, ...countsOf(summary, now) })).sort(byNeed)
  return { ...worst, quickAt: newest(all.map(x => x.quickAt)), fullAt: newest(all.map(x => x.fullAt)) }
}

// ---------------------------------------------------------------- the line

export function reminder(dir, { env = process.env, now = Date.now() } = {}) {
  const place = nearby(dir), machine = openMachine({ env, now, repo: place }), isOver = (notes, name, ms) => { const at = notes.note(name); return !at || Math.abs(now - Date.parse(at)) >= ms }
  if (machine.isOff()) return { line: null, isStale: false }
  const said = []
  if (place) {
    const own = openNotes(place, { env, now })
    // Who switched it off here wants no line here, about nothing.
    if (own.isOff()) return { line: null, isStale: isOver(machine, 'refresh', REFRESH_MS) }
    const what = ownLine(place, own, machine, now, isOver)
    if (what) {
      own.note(what.note, true)
      said.push(what.text)
    }
  }
  // Of one whose path was not saved only the daily look tells that it is still there.
  const isThere = (common, { quickAt }) => common !== null || now - Date.parse(quickAt ?? 0) < GONE_MS
  const others = machine.repos().filter(({ key, notes }) => key !== (place && hash16(place.common)) && !notes.isOff())
    .map(({ common, notes }) => ({ common, all: orNull(() => overallOf(notes, now)) })).filter(({ common, all }) => all && all.urgent + all.look > 0 && isThere(common, all)).map(({ all }) => all)
  if (others.length && isOver(machine, 'others', OTHERS_MS)) {
    machine.note('others', true)
    said.push(othersLine(others.sort(byNeed)))
  }
  return { line: said.length ? said.join(' · ') : null, isStale: isOver(machine, 'refresh', REFRESH_MS) }
}

function ownLine(place, own, machine, now, isOver) {
  const overall = overallOf(own, now), here = own.read().get(place.wt), mine = here ? countsOf(here, now) : overall ?? { urgent: 0, look: 0 }, shared = machineCounts(machine, now)
  const urgent = mine.urgent + shared.urgent, look = mine.look + shared.look
  if (urgent + look > 0) return isOver(own, 'urgent', URGENT_MS) ? { note: 'urgent', text: `${urgentText(urgent, look)}: /tech-lead:doctor` } : null
  const { fullAt } = overall ?? {}, isDue = !fullAt || now - Date.parse(fullAt) > CHECK_MS
  if (!isDue || now - place.lastWork > CHECK_MS || !isOver(own, 'due', DUE_MS)) return null
  return { note: 'due', text: fullAt ? `The last full health check of this project was ${Math.floor((now - Date.parse(fullAt)) / DAY)} days ago: /tech-lead:doctor` : 'No full health check of this project is on record: /tech-lead:doctor' }
}

const items = (n, what) => `${n} ${what} item${n === 1 ? '' : 's'}`
function urgentText(urgent, look) {
  if (!urgent) return `${items(look, 'possibly urgent')} to look at`
  return `${items(urgent, 'urgent')} open${look ? `, ${look} more to look at` : ''}`
}
function othersLine(others) {
  const names = others.slice(0, 2).map(({ name }) => cleanText(name).slice(0, 60)), more = others.length - names.length
  return `Something urgent to look at in ${names.join(', ')}${more ? ` and ${more} more project${more === 1 ? '' : 's'}` : ''}: /tech-lead:doctor all`
}
