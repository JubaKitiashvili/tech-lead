// scripts/lib/doctor/projects.mjs
// All repositories of this computer that the owner works on with Claude Code: the background look at them, and the
// list of `all`. Each is scanned by a process of its own, so that one that hangs or fails holds up no other.
//
// repo: where we are, or null; the state may not lie in it.
// knownProjects({env, now, repo}) -> [{dir, common, tops, notes?}]: one for each repository, from the project lists of all Claude
//   profiles and from what the doctor has seen before. dir: its main working folder, or one that is known. tops: all folders of it that are known. notes: from openMachine
// dir: the folder of the session, from which this was started.
// refresh({env, now, dir, budgetMs, look}) -> Promise<{state: 'ok', looked, failed, left} | {state: 'ok', busy: true}>: a quick look at each, the
//   oldest first, one after another. busy: another process is at it
// overview({env, now, dir, limitMs, look}) -> Promise<{this_computer, projects: [Row], not_looked}>: first a quick look at those whose last one is over a day old.
//   this_computer: the four counts of what belongs to no project, such as the settings of the user.
//   Row = {name, path?, urgent, to_look, important, convenient, last_look, last_full, old?: true, reminder?: 'off'}, worst first; the times are days.
//   old: the look now came to no end, so the numbers are those of last_look.
//   not_looked: how many are known by name only, because no scan of them came to an end
// look(dir, env) -> Promise<boolean>: for the tests
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanPath as cleanSearchPath, isInside, runOwn } from './exec.mjs'
import { nearby } from './git-read.mjs'
import { listInside, readOwners, statInside } from './read.mjs'
import { machineCounts, overallOf, REFRESH_MS } from './remind.mjs'
import { cleanPath } from './secrets.mjs'
import { hash16, openMachine } from './state.mjs'

const DOCTOR = fileURLToPath(new URL('../../doctor.mjs', import.meta.url))
const LOOK_MS = 15000
const BUDGET_MS = 5 * 60 * 1000
const AT_ONCE = 3
const MAX_FILE = 64 * 1024 * 1024
const PROFILES = ['Library', 'Application Support', 'orca', 'claude-profiles']

const orNull = look => { try { return look() } catch { return null } }

function listed(env) {
  const home = env.HOME || os.homedir(), profiles = path.join(home, ...PROFILES)
  const dirs = [home, env.CLAUDE_CONFIG_DIR, ...(listInside(profiles).names ?? []).map(name => path.join(profiles, name, 'home'))].filter(Boolean)
  return dirs.flatMap(dir => {
    const { ok, text } = readOwners(dir, '.claude.json', { max: MAX_FILE })
    return (ok && orNull(() => Object.keys(JSON.parse(text).projects))) || []
  }).filter(dir => path.isAbsolute(dir))
}

export function knownProjects({ env, now, repo }) {
  const byCommon = new Map(), seen = openMachine({ env, now, repo }).repos(), notesOf = new Map(seen.map(({ key, notes }) => [key, notes]))
  const add = place => {
    if (!place) return
    // The main working folder stands above its `.git`; a repository without one is known by a worktree.
    const main = path.basename(place.common) === '.git' ? nearby(path.dirname(place.common)) : null
    const dir = main?.common === place.common ? main.top : place.top, old = byCommon.get(place.common)
    byCommon.set(place.common, { common: place.common, dir: old?.dir ?? dir, tops: [...(old?.tops ?? []), place.top, dir], notes: notesOf.get(hash16(place.common)) })
  }
  for (const { key, common, notes } of seen) {
    const tops = orNull(() => [...notes.read().values()].map(summary => summary.top)) ?? []
    // common can be null (state.mjs); its hash knows the repository again.
    add([...(common ? [path.dirname(common)] : []), ...tops].map(dir => nearby(dir)).find(place => place && hash16(place.common) === key))
  }
  for (const dir of new Set(listed(env))) add(nearby(dir))
  return [...byCommon.values()]
}

// Nobody reads the answer of this scan, so it does not count as told (--background).
const lookAt = (dir, env) => runOwn(DOCTOR, ['scan', '--quick', '--offline', '--background', '--dir', dir], { env, timeoutMs: LOOK_MS })

// A folder in the owner's PATH can belong to a project. A scan leaves out those of the project it looks at; here all folders go
// that the owner works in, repositories or not, and the one of the session that started this (dir). Not the home folder or one
// above it, which hold the owner's own programs, and none that cannot be looked at: isInside would take every program for its own.
function cleanEnv({ NODE_OPTIONS: _, ...env }, projects, dir) {
  const home = env.HOME || os.homedir()
  const roots = new Set([...projects.flatMap(({ tops }) => tops), ...listed(env), ...[dir, nearby(dir)?.top].filter(Boolean)])
  return { ...env, PATH: cleanSearchPath(env.PATH, [...roots].filter(root => !isInside(home, [root]) && statInside(root, '')?.kind === 'dir')) }
}

const lastLook = (project, now) => { const at = project.notes && orNull(() => overallOf(project.notes, now))?.quickAt; return at ? Date.parse(at) : 0 }
const oldestFirst = (projects, now) => projects.map(project => ({ project, at: lastLook(project, now) })).sort((a, b) => a.at - b.at)

export async function refresh({ env, now, dir, budgetMs = BUDGET_MS, look = lookAt }) {
  const repo = nearby(dir), machine = openMachine({ env, now, repo }), release = machine.claim(budgetMs + 2 * LOOK_MS)
  if (!release) return { state: 'ok', busy: true }
  try {
    // Before the work, so that a refresh that always fails is not begun with every session.
    machine.note('refresh', true)
    const end = Date.now() + budgetMs, projects = knownProjects({ env, now, repo }), todo = oldestFirst(projects, now), clean = cleanEnv(env, projects, dir)
    let looked = 0, failed = 0
    for (const { project } of todo) {
      if (Date.now() >= end) break
      if (await look(project.dir, clean)) looked++
      else failed++
    }
    return { state: 'ok', looked, failed, left: todo.length - looked - failed }
  } finally { release() }
}

export async function overview({ env, now, dir: from, limitMs = 50000, look = lookAt }) {
  const repo = nearby(from), end = Date.now() + limitMs - LOOK_MS, known = knownProjects({ env, now, repo }), clean = cleanEnv(env, known, from), todo = oldestFirst(known, now).filter(({ at }) => now - at > REFRESH_MS)
  const worker = async () => { while (todo.length && Date.now() < end) await look(todo.shift().project.dir, clean) }
  await Promise.all(Array.from({ length: AT_ONCE }, worker))

  const day = at => at?.slice(0, 10) ?? null, rows = []
  let notLooked = 0
  for (const { dir, notes } of knownProjects({ env, now, repo })) {
    const all = notes && orNull(() => overallOf(notes, now))
    if (!all?.quickAt) { notLooked++; continue }
    const { name, urgent, look: toLook, important, convenient, quickAt, fullAt } = all
    rows.push({ name, ...(cleanPath(dir) === dir && { path: dir }), urgent, to_look: toLook, important, convenient, last_look: day(quickAt), last_full: day(fullAt), ...(now - Date.parse(quickAt) > REFRESH_MS && { old: true }), ...(notes.isOff() && { reminder: 'off' }) })
  }
  const order = ['urgent', 'to_look', 'important', 'convenient']
  rows.sort((a, b) => order.reduce((found, kind) => found || b[kind] - a[kind], 0) || (a.name < b.name ? -1 : 1))
  const { urgent, look: toLook, important, convenient } = machineCounts(openMachine({ env, now, repo }), now)
  return { this_computer: { urgent, to_look: toLook, important, convenient }, projects: rows, not_looked: notLooked }
}
