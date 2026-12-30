#!/usr/bin/env node
// scripts/doctor.mjs
// The doctor's command line: reads one project without changing it, remembers what it found outside
// the project, and prints what is open. What it finds is scripts/lib/doctor/'s work; this file reads
// the arguments, starts the scan and prints. It never prints a value, a line of the project or the
// message of an error it does not know.
//
// Usage: node doctor.mjs <command> [flags]; one JSON line on stdout, exit 0 ({state:'ok', ...}; what
// was found does not change the exit code), 2 ({state:'error', error, detail}: usage, bad-now, timeout,
// corrupt-state, state-unreadable, bad-judgement, io, internal) or 3 ({state:'refused', reason, detail}:
// not-a-repo, not-owned, unsafe-config, old-git, no-git, bad-state-root; for judge also unknown-id,
// changed, bad-reason, bad-days). detail is a sentence, the path of a state file, or a code.
//   scan [security|work]... [--dir <path>] [--quick] [--offline] [--all] [--allow-npm-names] [--background]
//        -> {state:'ok', repo:{name, branch, stack:[name and version]}, checks_run, items, more:{urgent,
//           important, convenient}, collapsed:[{text, count}], needs_you:[{check, reason, text, fix?}],
//           not_available:[{check, reason, text}], stale:[{id, rev}], offers:[{skill, args, mode, text,
//           command?}], deep_scan, snoozed}
//        stack: [] also when the manifests could not be read in time
//        items: every urgent one, and others up to ten in all; ranked. {id, rev, cls, status, check,
//           rule, path, inexact?, line?, count, text, next:{kind, text, skill?, command?}, seen?, partial?, lastSeen?}.
//           inexact: true when path is not exactly the real one (masked, cut, cleaned); then there is no command
//           partial: found, but the check did not come to its end; it has no rev and cannot be judged
//        One key is one item, wherever it stands: its text names up to three other places, and seen.places has them:
//           [{path, inexact?, line?, old?, lastSeen?}], old: in old versions; morePlaces: how many more there are
//        more: how many items of each class are open and not in items
//        lastSeen: the day (yyyy-mm-dd, UTC) of the last look, for every item that this scan did not look
//           at: its check does not run with --quick, or could not look. Nobody knows if it still holds
//        stale: of these the ones, in items or in more, whose check was to run now and could not look
//        not_available: each only the first time in this repository
//        --quick: only the checks that read files and git, 9 s instead of 55 s
//        --offline: without the checks that need the network, which are then in needs_you
//        snoozed: how many items the owner has put away for a time; they are not in items or more
//        --all: every item
//        --background: nobody reads the answer, which is only {state: 'ok'}; so nothing counts as told
//        --allow-npm-names: from now on, for this repository, npm may be asked about package names
//           whose origin the lockfile does not say
//   judge [--dir <path>] --json '[{"id":"sec-1234abcd","rev":"9f01c2ab","as":"dismissed","reason":"test-data"}]'
//        -> {state:'ok', changed:[{id, status, cls}]}; all of them, or nothing is saved. A judgement of a key is about all its
//           places; the item comes back when a value or a place is new.
//           A new place that a scan could only look at in part brings it back in each scan, until one has saved that place
//        as: confirmed, dismissed, important, convenient. reason: verified, test-data, placeholder,
//           public-by-design, revoked, not-used, accepted-risk, wrong-match
//   snooze <id> <days> [--dir <path>]   hides an item for 1 to 365 days, an urgent one for at most 14
//   accept <id> [<reason>] [--dir <path>]   closes it as dismissed. reason: as above, without `verified`; default accepted-risk
//        -> {state:'ok', changed:[{id, status, cls, until?, text}]}. Both are about the item as it was last saved; text says what that is
//   off [all] [--dir <path>], on [all]   the reminder at the start of a session, for this repository or for all
//        -> {state:'ok', reminder: 'on'|'off', where: 'project'|'all'}. off all also ends the daily look at all projects
//        Refused as `changed` when it is not what stood in the last report: then something was found that the owner has not seen
//   all  -> {state:'ok', this_computer, projects, not_looked}: every known repository, worst first (lib/doctor/projects.mjs). Up to 50 s
//   refresh [--dir <path>] -> {state:'ok', looked, failed, left} or {state:'ok', busy: true}: the daily look, started by scripts/hooks/doctor-line.mjs
// --dir is any folder of the project, for refresh the folder of the session; without it, the working folder. The state is in
// <TECH_LEAD_STATE, else ~/.local/state>/tech-lead/doctor. The clock is TECH_LEAD_NOW when set (a
// four-digit-year ISO-8601 UTC instant), else the real one; the time limits are always real time.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHECKS } from './lib/doctor/checks/index.mjs'
import { openProject, openScan } from './lib/doctor/context.mjs'
import { stopTools } from './lib/doctor/exec.mjs'
import { CLASSES } from './lib/doctor/finding.mjs'
import { nearby } from './lib/doctor/git-read.mjs'
import { nextFor } from './lib/doctor/next.mjs'
import { overview, refresh } from './lib/doctor/projects.mjs'
import { MACHINE, summariesOf } from './lib/doctor/remind.mjs'
import { codeOf, runChecks } from './lib/doctor/run.mjs'
import { joinSameSecret, judgedTogether } from './lib/doctor/same-secret.mjs'
import { cleanPath, cleanText } from './lib/doctor/secrets.mjs'
import { stackOf } from './lib/doctor/stack.mjs'
import { openMachine, openNotes } from './lib/doctor/state.mjs'
import { isIsoInstant } from './lib/plan-graph.mjs'

const USAGE = 'usage: doctor.mjs scan [security|work]... [--dir <path>] [--quick] [--offline] [--all] [--allow-npm-names]' +
  ' | judge [--dir <path>] --json <list of judgements> | snooze <id> <days> | accept <id> [<reason>] | off [all] | on [all] | all'
const FLAGS = { scan: ['dir', 'quick', 'offline', 'all', 'allow-npm-names', 'background'], judge: ['dir', 'json'], snooze: ['dir'], accept: ['dir'], off: ['dir'], on: ['dir'], all: [], refresh: ['dir'] }
// How many words each may have beside its flags; those of scan are its groups.
const WORDS = { snooze: [2, 2], accept: [1, 2], off: [0, 1], on: [0, 1] }
const WITH_VALUE = new Set(['dir', 'json'])
const GROUPS = ['security', 'work']
const QUICK_MS = 9000
const FULL_MS = 55000
const MAX_ITEMS = 10
const STOP_MS = 100

class Failed extends Error {
  constructor(error, detail) {
    super(detail)
    this.out = { state: 'error', error, detail }
  }
}
const usage = what => new Failed('usage', `${what}; ${USAGE}`)

// What the arguments say is not repeated: one of them may hold a value.
function parseArgs([command, ...rest]) {
  if (!Object.hasOwn(FLAGS, command ?? '')) throw usage('no such command')
  const opts = {}, groups = [], words = [], [least, most] = WORDS[command] ?? [0, 0]
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i].startsWith('--') ? rest[i].slice(2) : null
    if (flag === null && command === 'scan' && GROUPS.includes(rest[i])) groups.push(rest[i])
    else if (flag === null && words.length < most) words.push(rest[i])
    else if (flag === null) throw usage(`${command} got a word that it does not know`)
    else if (!FLAGS[command].includes(flag) || Object.hasOwn(opts, flag)) throw usage(`${command} got a flag that it does not know, or one twice`)
    else if (!WITH_VALUE.has(flag)) opts[flag] = true
    else if (i + 1 < rest.length) opts[flag] = rest[++i]
    else throw usage(`--${flag} needs a value`)
  }
  if (command === 'judge' && opts.json === undefined) throw usage('judge needs --json')
  if (words.length < least) throw usage(`${command} needs more words`)
  if ((command === 'off' || command === 'on') && words.length && words[0] !== 'all') throw usage(`${command} takes only the word all`)
  return { command, opts, words, groups: groups.length ? groups : GROUPS }
}

function clock({ TECH_LEAD_NOW: now }) {
  if (!now) return Date.now()
  if (!isIsoInstant(now)) throw new Failed('bad-now', 'TECH_LEAD_NOW is not a four-digit-year ISO-8601 UTC instant (yyyy-mm-ddThh:mm:ss[.sss]Z)')
  return Date.parse(now)
}

const COMMANDS = {
  async scan({ opts, groups }, env, now, { checks, limitMs = opts.quick ? QUICK_MS : FULL_MS, strays, titleOf }) {
    const { repo, store, ctx } = await openScan(opts.dir ?? '.', { env, now, limitMs, order: checks.map(check => check.id), offline: Boolean(opts.offline) })
    if (opts['allow-npm-names']) store.allow('npm-names')
    // Beside the checks, with which it shares the time. runChecks ends it when it takes too long.
    let stack = [], mistake
    const title = titleOf(ctx).then(names => { stack = names }, e => { mistake = e })
    const found = await runChecks(ctx, checks.filter(check => groups.includes(check.group) && (!opts.quick || check.when === 'quick')), { groups, alongside: title })
    for (const code of new Set(strays)) found.notChecked.push({ check: 'doctor', reason: 'error', kind: 'needs-you', text: `a check left an error behind (${code}), so something may be missing; scan again` })
    if (mistake) found.notChecked.push({ check: 'doctor', reason: 'error', kind: 'needs-you', text: `the title could not be made (${codeOf(mistake)}); the checks do not depend on it` })
    // A scan in which no check came to an end has looked at nothing.
    const isAll = found.checksRun > 0 && GROUPS.every(group => groups.includes(group))
    summarize({ repo, store }, now, { isQuick: isAll, isFull: isAll && !opts.quick })
    return opts.background ? { state: 'ok' } : report(found, { repo, store, stack, all: opts.all })
  },

  async judge({ opts }, env, now, { checks, limitMs = QUICK_MS }) {
    const project = await projectOf(opts, env, now, checks, limitMs), { store } = project
    let entries
    try { entries = JSON.parse(opts.json) } catch { throw new Failed('bad-judgement', '--json is not JSON') }
    const changed = judgeItems(store, entries)
    summarize(project, now)
    return { state: 'ok', changed }
  },

  async snooze({ opts, words: [id, days] }, env, now, { checks, limitMs = QUICK_MS }) {
    const project = await projectOf(opts, env, now, checks, limitMs), item = savedItem(project.store, id)
    const changed = project.store.snooze(item.members, /^\d{1,3}$/.test(days) ? Number(days) : NaN)
    summarize(project, now)
    return { state: 'ok', changed: [{ id, status: 'snoozed', cls: item.cls, until: changed[0].until, text: item.text }] }
  },

  async accept({ opts, words: [id, reason = 'accepted-risk'] }, env, now, { checks, limitMs = QUICK_MS }) {
    if (reason === 'verified') throw Object.assign(new Error('bad reason'), { code: 'BAD_REASON', detail: 'verified is no reason to accept an item' })
    const project = await projectOf(opts, env, now, checks, limitMs), item = savedItem(project.store, id)
    project.store.judge(item.members.map(member => ({ ...member, as: 'dismissed', reason })))
    summarize(project, now)
    return { state: 'ok', changed: [{ id, status: 'dismissed', cls: item.cls, text: item.text }] }
  },

  off: async ({ opts, words }, env, now) => setReminder(words, opts, env, now, true),
  on: async ({ opts, words }, env, now) => setReminder(words, opts, env, now, false),
  all: async (_, env, now, { look }) => ({ state: 'ok', ...await overview({ env, now, dir: path.resolve('.'), look }) }),
  refresh: async ({ opts }, env, now, { look }) => refresh({ env, now, dir: path.resolve(opts.dir ?? '.'), look }),
}

const projectOf = (opts, env, now, checks, limitMs) => openProject(opts.dir ?? '.', { env, now, deadline: Date.now() + limitMs, order: checks.map(check => check.id) })

// The saved item that the owner names by its id alone, with the findings that it stands for.
function savedItem(store, id) {
  const item = joinSameSecret(store.list({ dismissed: true }), { isAll: true }).find(f => f.id === id || f.members?.some(member => member.id === id)) // the report may name another place first
  if (!item) throw Object.assign(new Error('unknown id'), { code: 'UNKNOWN_ID', detail: 'no saved item of this project has this id' })
  if (store.shownRev(id) !== item.rev) throw Object.assign(new Error('changed'), { code: 'CHANGED', detail: `${id} is not what the last report showed; scan again and look at it first` })
  return { cls: item.cls, text: item.text, members: (item.members ?? [item]).map(({ id: own, rev }) => ({ id: own, rev })) }
}

// For the reminder, which reads nothing else. A scan of one group alone says nothing about when the project was looked at.
function summarize({ repo, store }, now, { isQuick = false, isFull = false } = {}) {
  const alive = repo.worktrees.map(w => w.id)
  // Most of what is found belongs to all worktrees, so a verdict changes what the others have to say too.
  for (const { id, path: top } of repo.worktrees) {
    const isHere = top === repo.top
    if (!isHere && !store.summary.read().has(id)) continue
    const findings = store.list({ dismissed: true, of: id }), before = store.summary.read().get(id) // read late: another scan may be at it
    const { project, machine } = summariesOf(findings, { repo: { ...repo, top }, now, before, isQuick: isHere && isQuick, isFull: isHere && isFull })
    store.summary.save(id, project, alive)
    if (isHere) store.machineSummary.save(MACHINE, machine, [MACHINE])
  }
}

function setReminder([where], { dir = '.' }, env, now, isOff) {
  const place = nearby(path.resolve(dir))
  if (!where && !place) throw Object.assign(new Error('no repository'), { code: 'NOT_A_REPO' })
  const notes = where ? openMachine({ env, now, repo: place }) : openNotes(place, { env, now })
  notes.setOff(isOff)
  return { state: 'ok', reminder: isOff ? 'off' : 'on', where: where ?? 'project' }
}

// An item can stand for a key in several places, each with a finding of its own: a judgement is about all of them.
function judgeItems(store, entries) {
  if (!Array.isArray(entries)) return store.judge(entries)
  const saved = store.list({ dismissed: true }), groups = entries.map(entry => (typeof entry?.id === 'string' ? judgedTogether(saved, entry).map(one => ({ ...entry, ...one })) : [entry]))
  const changed = store.judge(groups.flat())
  let at = 0
  return groups.map(({ length }, i) => {
    const own = changed.slice(at, at += length)
    return { ...own[0], id: entries[i].id, cls: CLASSES.find(cls => own.some(one => one.cls === cls)) }
  })
}

// ---------------------------------------------------------------- the report

function report({ findings, collapsed, notChecked, offers, checksRun, snoozed, facts }, { repo, store, stack, all }) {
  const urgent = findings.filter(f => f.cls === 'urgent').length
  const shown = findings.slice(0, all ? undefined : Math.max(MAX_ITEMS, urgent)), rest = findings.slice(shown.length)
  const main = repo.worktrees.find(w => w.main)?.path ?? repo.top
  store.show(shown.filter(f => f.rev))
  const said = kind => notChecked.filter(entry => entry.kind === kind).map(({ kind: _, ...entry }) => entry)
  return {
    state: 'ok',
    repo: { name: path.basename(cleanPath(main, Infinity)).slice(0, 200), branch: repo.branch && cleanText(repo.branch), stack },
    checks_run: checksRun,
    items: shown.map(f => item(f, facts)),
    more: Object.fromEntries(['urgent', 'important', 'convenient'].map(cls => [cls, rest.filter(f => f.cls === cls).length])),
    collapsed,
    needs_you: said('needs-you'),
    // Another number in the same sentence is nothing new.
    not_available: said('not-available').filter(({ check, reason, text }) => store.firstTime(`${check}\n${reason}\n${text.replace(/\d+/g, '#')}`)),
    stale: findings.filter(f => f.stale).map(({ id, rev }) => ({ id, rev })),
    offers,
    deep_scan: facts.deepScan ?? null,
    snoozed,
  }
}

function item({ id, rev, cls, status, check, rule, path: file, inexact, line, count, text, fix, fixFacts, seen, partial, lastSeen }, facts) {
  const next = nextFor(fix, { ...fixFacts, path: file }, { quickReady: Boolean(facts.quickReady) })
  const all = { id, rev, cls, status, check, rule, path: file, inexact, line, count, text, next, seen, partial, lastSeen: lastSeen?.slice(0, 10) }
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined))
}

// ---------------------------------------------------------------- what went wrong

const REFUSED = {
  NOT_A_REPO: ['not-a-repo', 'there is no git repository with a working folder here'],
  NOT_OWNED: ['not-owned', 'the repository belongs to another user of this computer, so git does not trust it'],
  UNSAFE_CONFIG: ['unsafe-config', 'a part of its git folder or its settings cannot be read, or could lead a scan out of this repository; it was not scanned'],
  OLD_GIT: ['old-git', 'reading a repository safely needs git 2.40, and 2.45 for a partial clone; update git'],
  NO_GIT: ['no-git', 'there is no git on PATH outside this project; install git'],
  BAD_STATE_ROOT: ['bad-state-root'], UNKNOWN_ID: ['unknown-id'], CHANGED: ['changed'], BAD_REASON: ['bad-reason'], BAD_DAYS: ['bad-days'],
}
const FAILED = {
  TIMEOUT: ['timeout', 'opening the repository took too long'], CORRUPT_STATE: ['corrupt-state'], STATE_UNREADABLE: ['state-unreadable'], BAD_JUDGEMENT: ['bad-judgement'],
}
// The two cases of UNSAFE_CONFIG that the owner can put right. In every other one `repair` could
// write into the repository of somebody else.
const WAY_OUT = {
  'worktree-moved': 'worktree-moved: this worktree was moved by hand; run `git worktree repair` in this folder',
  'separate-git-dir': 'separate-git-dir: the git folder does not say which working folder is its own; in the main working folder run `git config core.worktree "$PWD"`',
}

function answerOf(e) {
  if (e instanceof Failed) return { code: 2, out: e.out }
  const known = name => (Object.hasOwn(REFUSED, name) ? REFUSED[name] : Object.hasOwn(FAILED, name) ? FAILED[name] : null)
  const [name, sentence] = known(e?.code) ?? []
  // The details of the state are made to be printed; those of openRepo are words for WAY_OUT.
  const detail = (e?.code === 'UNSAFE_CONFIG' && Object.hasOwn(WAY_OUT, e.detail ?? '') && WAY_OUT[e.detail]) || (sentence ?? e?.detail)
  if (name) return Object.hasOwn(REFUSED, e.code) ? { code: 3, out: { state: 'refused', reason: name, detail } } : { code: 2, out: { state: 'error', error: name, detail } }
  const isSystem = typeof e?.syscall === 'string'
  return { code: 2, out: { state: 'error', error: isSystem ? 'io' : 'internal', detail: codeOf(e) } }
}

// Runs one command line: {code, out}, never throws. checks, limitMs, strays (codes of errors that
// nobody waited for), titleOf and look (projects.mjs) are for this file and the tests; no argument reaches them.
export async function cli(argv, env = process.env, { checks = CHECKS, limitMs, strays = [], titleOf = stackOf, look } = {}) {
  try {
    const parsed = parseArgs(argv)
    return { code: 0, out: await COMMANDS[parsed.command](parsed, env, clock(env), { checks, limitMs, strays, titleOf, look }) }
  } catch (e) {
    return answerOf(e)
  }
}

async function main(argv) {
  const strays = []
  let isStopped = false
  // A check that failed can leave a promise or a stream behind. TIMEOUT and SIGNAL are our own work.
  process.on('uncaughtException', e => { if (!['TIMEOUT', 'SIGNAL'].includes(e?.code)) strays.push(codeOf(e)) })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      isStopped = true
      stopTools()
      // Time for the checks to remove their temporary folders.
      setTimeout(() => { stopTools(); process.kill(process.pid, signal) }, STOP_MS)
    })
  }
  const { code, out } = await cli(argv, process.env, { strays })
  if (isStopped) return
  process.exitCode = code
  process.stdout.write(`${JSON.stringify(out)}\n`)
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) await main(process.argv.slice(2))
