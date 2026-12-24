#!/usr/bin/env node
// scripts/plan-graph.mjs
// The plan-graph CLI: the /tech-lead run's plan as a JSON file, so that code, not the model, does
// the bookkeeping (validation, which tasks can run now, status, resume after compaction or in a
// new session). It never runs an agent and never decides anything. All plan logic is
// scripts/lib/plan-graph.mjs's; this file reads and writes the plan file and prints.
//
// Layout: <V>/plans/<run_id>.json, <V> from loop-paths.mjs's planPaths, under the state root
// (TECH_LEAD_STATE, else TECH_LEAD_CACHE, else ~/.local/state). A plan written before 1.1.0 sits
// under the cache root: it is still found, and a change to it is written where it is; create
// always uses the state root. <P> is an existing directory that is either the top level of a git
// working tree or inside no working tree at all, such as a workspace folder holding several
// repositories; a folder below a repository's top level is refused not-toplevel. A plan's `files` are relative to <P>, repo or
// not. run_id = <UTC yyyymmddThhmmssZ>-<4 lower-case hex>.
// A plan is created with createExclusive and every change is written whole with writeReplace
// (atomic.mjs), updated_at set; <V>/plans is checked with storageDir before any read or write.
// A plan file that does not parse, or fails validatePlan, or whose run_id or project is not its
// own, is never repaired: exit 2 corrupt-plan. Read-modify-write is not locked: two concurrent
// writers to one plan can lose an update (one lead session owns a run).
// The clock is TECH_LEAD_NOW when set, else the real clock. TECH_LEAD_NOW must be a four-digit-year
// ISO-8601 UTC instant (yyyy-mm-ddThh:mm:ss[.sss]Z, a real time: isIsoInstant), else exit 2 bad-now.
// create validates the finished plan (run id and timestamps included) before it writes it, as
// every other write does: a plan that fails validatePlan is exit 2 invalid-plan {problems},
// never written.
//
// Usage: node plan-graph.mjs <command> [<P>] [flags]; one JSON line on stdout, exit 0 (ok), 2
// ({state:'error', error, detail}: usage, bad-now, not-a-directory, not-toplevel, git-failed,
// bad-cache, identity-mismatch, io, corrupt-plan {file, problems}, invalid-plan {problems}) or 3 ({state:'invalid', problems:[{task,
// kind, detail}]}, {state:'refused', reason, detail}, or {state:'clone-invalid', detail} when
// <V>/plans is not a real directory in <V>).
//   validate --file <draft.json>              -> {state:'valid', tasks, waves:[[id]]} (waves: the
//                                                schedule if every task succeeds, decisions ignored)
//   create <P> --file <draft.json>            -> {state:'created', run_id, file, tasks, waves}
//   next <P> [--run <id>]                     -> {state:'ok', run_id, file, wave:[{id, title, executor,
//                                                model, effort, stakes, files, verify, decision (only
//                                                when one was recorded)}], held:[{id,
//                                                overlaps}], blocked:[{id, reason, dependencies |
//                                                needs_decision}], running:[id], counts, total, finished}
//   mark <P> --task <id> --status <s> [--result <text>] [--force] [--run <id>]
//   mark <P> --task <id> --decided [--result <text>] [--run <id>]
//                                             -> {state:'marked', run_id, task:{id, status, attempts},
//                                                finished}; refused: unknown-task, bad-status,
//                                                done-is-final, illegal-transition, not-ready,
//                                                files-held (its files overlap a running task's;
//                                                --force starts it anyway), result-too-long,
//                                                no-open-decision, decided-too-late (done or skipped)
//   add <P> --file <task.json> [--run <id>]   -> {state:'added', run_id, task: id}
//   status <P> [--run <id>]                   -> {state:'ok', run_id, file, goal, session_model,
//                                                session_id, counts, total, finished, tasks:[{id, title, executor, model,
//                                                status, attempts, result, decision (only when one
//                                                was recorded)}]}
//   list <P>                                  -> {state:'ok', runs:[{run_id, file, goal, created_at,
//                                                finished, counts}]} newest first
// Without --run a command takes the unfinished plan of the calling session (session_id, from
// CLAUDE_CODE_SESSION_ID; create, mark and add record it), else the newest plan that is not
// finished (by created_at). Exit 3 refused no-open-run: there is none, or this session's
// newest plan is finished (status still shows an older open one of its own). More than one open:
// other_open_runs: <n others>. With plans in the old place that cannot be read, every command but
// list, and status of the session's own plan, needs --run; list names them in old_store_error.
// validate, create and add take the draft from --file <path> or inline from --json <text>, exactly
// one of the two (inline needs no file and no shell redirection).
// A --run naming no plan: exit 3 refused no-such-run. An unreadable or non-JSON input file: exit
// 2 io, or exit 3 invalid not-json.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createExclusive, readJson, storageDir, writeReplace } from './lib/atomic.mjs'
import { checkIdentity, ensureV, planPaths } from './lib/loop-paths.mjs'
import {
  RUN_ID_RE, addTask, buildPlan, decide, draftTasks, isIsoInstant, nextWave, runIdOf, schedule, transition, validateDraft,
  validatePlan,
} from './lib/plan-graph.mjs'

const USAGE = 'usage: plan-graph.mjs validate (--file <draft.json> | --json <text>) | create <P> (--file <draft.json> | --json <text>) | next <P> [--run <id>]' +
  ' | mark <P> --task <id> (--status <s> [--force] | --decided) [--result <text>] [--run <id>]' +
  ' | add <P> (--file <task.json> | --json <text>) [--run <id>] | status <P> [--run <id>] | list <P>'
// The flags each command takes (a boolean one has no value), the ones it needs, and whether it takes <P>.
const FLAGS = {
  validate: ['file', 'json'], create: ['file', 'json'], next: ['run'], mark: ['task', 'status', 'result', 'force', 'decided', 'run'],
  add: ['file', 'json', 'run'], status: ['run'], list: [],
}
const BOOLEAN = new Set(['force', 'decided'])
const REQUIRED = { mark: ['task'] }
// The commands that read a draft: it comes from --file <path> or inline from --json <text>.
const INPUT = new Set(['validate', 'create', 'add'])
const RUN_FILE = /^(\d{8}T\d{6}Z-[0-9a-f]{4})\.json$/
const CREATE_ATTEMPTS = 8

class Refused extends Error {
  constructor(out) {
    super(out.detail || out.state)
    this.out = out
  }
}
class Failed extends Error {
  constructor(error, detail, extra = {}) {
    super(detail)
    this.error = error
    this.extra = extra
  }
}
const usage = detail => new Failed('usage', detail ? `${detail}; ${USAGE}` : USAGE)
const refuse = (reason, detail) => new Refused({ state: 'refused', reason, detail })
const invalid = problems => new Refused({ state: 'invalid', problems })

function parseArgs(argv) {
  const [command, ...rest] = argv
  if (!Object.hasOwn(FLAGS, command ?? '')) throw usage()
  const opts = {}, pos = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    const key = a.slice(2)
    if (!a.startsWith('--')) pos.push(a)
    else if (!FLAGS[command].includes(key) || Object.hasOwn(opts, key)) throw usage(`${a} is not a flag of ${command}, or is given twice`)
    else if (BOOLEAN.has(key)) opts[key] = true
    else if (i + 1 < rest.length) opts[key] = rest[++i]
    else throw usage(`${a} needs a value`)
  }
  if (pos.length !== (command === 'validate' ? 0 : 1)) throw usage(`${command} takes ${command === 'validate' ? 'no' : 'exactly one'} <P>`)
  const missing = (REQUIRED[command] ?? []).filter(k => !Object.hasOwn(opts, k))
  if (missing.length) throw usage(`${command} needs --${missing.join(', --')}`)
  if (INPUT.has(command) && Object.hasOwn(opts, 'file') === Object.hasOwn(opts, 'json')) throw usage(`${command} takes exactly one of --file <path> and --json <text>`)
  if (command === 'mark') {
    if (Boolean(opts.decided) === Object.hasOwn(opts, 'status')) throw usage('mark takes exactly one of --status <s> and --decided')
    if (opts.decided && opts.force) throw usage('--force goes with --status, not --decided')
  }
  if (Object.hasOwn(opts, 'run') && !RUN_ID_RE.test(opts.run)) throw usage(`--run takes a run id <yyyymmddThhmmssZ>-<4 hex>, not ${JSON.stringify(opts.run)}`)
  return { command, P: pos[0], opts }
}

function clock(env) {
  if (!env.TECH_LEAD_NOW) return new Date().toISOString()
  if (!isIsoInstant(env.TECH_LEAD_NOW)) {
    throw new Failed('bad-now', `TECH_LEAD_NOW is not a four-digit-year ISO-8601 UTC instant (yyyy-mm-ddThh:mm:ss[.sss]Z): ${JSON.stringify(env.TECH_LEAD_NOW)}`)
  }
  return new Date(env.TECH_LEAD_NOW).toISOString()
}

// The draft's JSON value, from --json <text> or --file <path>: exit 2 io when the file cannot be
// read, exit 3 invalid when the text is not JSON.
function readInput({ file, json }) {
  let text = json
  const what = file === undefined ? '--json' : file
  if (file !== undefined) {
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (e) {
      throw new Failed('io', `${file}: ${e.code || e.message}`)
    }
  }
  try {
    return JSON.parse(text)
  } catch (e) {
    throw invalid([{ task: null, kind: 'not-json', detail: `${what} is not JSON: ${e.message}` }])
  }
}

// The paths of <P> without creating anything; a <V> bound to another R is refused (the old one
// when it is read, in stores()).
const openWorkspace = (P, env) => checkIdentity(planPaths(P, { env }))

const plansDir = (paths, create) => storageDir(paths.V, path.join(paths.V, 'plans'), { create })

// The places that can hold plans of the project, the state one first, each opened only when it is
// reached: a broken old place must not block a plan that the new one answers for.
const stores = paths => [() => plansDir(paths, false), paths.old && (() => plansDir(checkIdentity(paths.old), false))].filter(Boolean)

// One plan, read and checked: null when the file is missing.
function loadPlan(paths, dir, runId) {
  const file = path.join(dir, `${runId}.json`)
  let plan
  try {
    plan = readJson(file)
  } catch (e) {
    if (/^corrupt: /.test(e.message)) throw new Failed('corrupt-plan', `${file} is not a JSON object or not a regular file`, { file, problems: [] })
    throw new Failed('io', `${file}: ${e.code || e.message}`)
  }
  if (plan === null) return null
  const problems = validatePlan(plan)
  if (plan.run_id !== runId) problems.push({ task: null, kind: 'wrong-run-id', detail: `the file is named ${runId} but holds run_id ${JSON.stringify(plan.run_id)}` })
  if (plan.project !== paths.R) problems.push({ task: null, kind: 'wrong-project', detail: `the plan belongs to ${JSON.stringify(plan.project)}, not ${paths.R}` })
  if (problems.length) throw new Failed('corrupt-plan', `${file} fails validation (${problems.length} problem${problems.length === 1 ? '' : 's'})`, { file, problems })
  return { file, plan }
}

// The plans in one store.
function plansIn(paths, store) {
  const dir = store()
  if (!dir) return []
  const ids = fs.readdirSync(dir).map(n => RUN_FILE.exec(n)?.[1]).filter(Boolean)
  // One bad file fails the store, and the plans that can be read go with the error: list shows them.
  const plans = []
  let failed = null
  for (const id of ids) {
    try { plans.push(loadPlan(paths, dir, id)) } catch (e) { failed ||= e }
  }
  if (failed) throw Object.assign(failed, { readable: plans.filter(Boolean) })
  return plans.filter(Boolean)
}

// Every plan of the project, newest first, and `failed`: why the old store could not be read, or
// null. A failure of the new store is thrown.
function allPlans(paths) {
  const [now, old] = stores(paths)
  const plans = plansIn(paths, now)
  let failed = null
  if (old) {
    try { plans.push(...plansIn(paths, old)) } catch (e) {
      failed = e
      plans.push(...(e.readable ?? []))
    }
  }
  // By the full time: a run id holds whole seconds and a random end.
  const age = ({ plan }) => `${new Date(plan.created_at).toISOString()} ${plan.run_id}`
  return { plans: plans.sort((a, b) => (age(a) < age(b) ? 1 : -1)), failed }
}

const isFinished = plan => nextWave(plan.tasks).finished

// The session that runs this command, as Claude Code names it in the environment, or null.
const sessionOf = env => (typeof env.CLAUDE_CODE_SESSION_ID === 'string' && env.CLAUDE_CODE_SESSION_ID.slice(0, 200)) || null
// Every change records its session, so the plan belongs to the session that worked on it last.
const owned = (plan, env) => (sessionOf(env) ? { ...plan, session_id: sessionOf(env) } : plan)

// The run a command acts on: --run, else this session's newest unfinished plan, else the newest
// unfinished one. {file, plan, other}. When the old store cannot be read, the run meant may be the
// one that cannot be seen: that failure is the answer, except for `status` (reading) when the
// session has a plan of its own.
function selectRun(paths, run, env, { reading = false } = {}) {
  if (run !== undefined) {
    let got = null
    for (const store of stores(paths)) {
      const dir = got ? null : store()
      if (dir) got = loadPlan(paths, dir, run)
    }
    if (!got) throw refuse('no-such-run', `no plan ${run} for ${paths.R}`)
    return { ...got, other: 0 }
  }
  const { plans, failed } = allPlans(paths)
  const open = plans.filter(p => !isFinished(p.plan))
  const mine = sessionOf(env) && open.find(p => p.plan.session_id === sessionOf(env))
  if (failed && !(reading && mine)) {
    const detail = `${failed.message}; to work on a plan that can be read, pass --run <id> (list shows the ids)`
    failed.message = detail
    if (failed.out) failed.out.detail = detail
    throw failed
  }
  // This session's newest plan is finished: an older open one is not taken silently, whoever owns it.
  const last = sessionOf(env) && plans.find(p => p.plan.session_id === sessionOf(env))
  if (last && isFinished(last.plan) && open.length && !(reading && mine)) {
    throw refuse('no-open-run', `this session's plan ${last.plan.run_id} is finished; ${(mine || open[0]).plan.run_id} is an older or another session's unfinished one; pass --run <id>`)
  }
  if (open.length === 0) throw refuse('no-open-run', `no unfinished plan for ${paths.R}; pass --run <id> to read a finished one`)
  return { ...(mine || open[0]), other: open.length - 1 }
}

const others = n => (n > 0 ? { other_open_runs: n } : {})

// A plan is written only once it passes validatePlan; one that does not is a bug here.
function checked(plan) {
  const problems = validatePlan(plan)
  if (problems.length) throw new Failed('invalid-plan', `refusing to write a plan that fails validation (${problems.map(p => p.kind).join(', ')})`, { problems })
  return plan
}

// The plan create writes, validated: throws invalid-plan instead of returning one that fails.
export const freshPlan = (draft, { runId, project, now }) => checked(buildPlan(draft, { runId, project, now }))

function save(file, plan) {
  writeReplace(file, checked(plan))
}

function changed(r) {
  if (r.refused) throw refuse(r.refused.reason, r.refused.detail)
  if (r.problems) throw invalid(r.problems)
  return r.plan
}

const COMMANDS = {
  validate(_P, opts) {
    const draft = readInput(opts)
    const problems = validateDraft(draft)
    if (problems.length) throw invalid(problems)
    return { state: 'valid', tasks: draft.tasks.length, waves: schedule(draftTasks(draft)) }
  },

  create(P, opts, env) {
    const base = openWorkspace(P, env)
    const draft = readInput(opts)
    const problems = validateDraft(draft)
    if (problems.length) throw invalid(problems)
    const paths = ensureV(base)
    const dir = plansDir(paths, true)
    const now = clock(env)
    for (let i = 0; i < CREATE_ATTEMPTS; i++) {
      const runId = runIdOf(now, crypto.randomBytes(2).toString('hex'))
      const plan = checked(owned(freshPlan(draft, { runId, project: paths.R, now }), env))
      const file = path.join(dir, `${runId}.json`)
      if (createExclusive(file, plan)) return { state: 'created', run_id: runId, file, tasks: plan.tasks.length, waves: schedule(plan.tasks) }
    }
    throw new Failed('io', `could not find a free run id in ${dir} after ${CREATE_ATTEMPTS} attempts`)
  },

  next(P, { run }, env) {
    const { file, plan, other } = selectRun(openWorkspace(P, env), run, env)
    return { state: 'ok', run_id: plan.run_id, file, ...nextWave(plan.tasks), ...others(other) }
  },

  mark(P, { task, status, result, force, decided, run }, env) {
    const { file, plan, other } = selectRun(openWorkspace(P, env), run, env)
    const now = clock(env)
    const next = changed(decided ? decide(plan, task, { now, result }) : transition(plan, task, status, { now, result, force: Boolean(force) }))
    save(file, owned(next, env))
    const t = next.tasks.find(x => x.id === task)
    return { state: 'marked', run_id: next.run_id, task: { id: t.id, status: t.status, attempts: t.attempts }, finished: isFinished(next), ...others(other) }
  },

  add(P, opts, env) {
    const { file, plan, other } = selectRun(openWorkspace(P, env), opts.run, env)
    const draftTask = readInput(opts)
    const next = changed(addTask(plan, draftTask, { now: clock(env) }))
    save(file, owned(next, env))
    return { state: 'added', run_id: next.run_id, task: draftTask.id, ...others(other) }
  },

  status(P, { run }, env) {
    const { file, plan, other } = selectRun(openWorkspace(P, env), run, env, { reading: true })
    const { counts, total, finished } = nextWave(plan.tasks)
    return {
      state: 'ok', run_id: plan.run_id, file, goal: plan.goal, session_model: plan.session_model, session_id: plan.session_id ?? null, counts, total, finished,
      tasks: plan.tasks.map(({ id, title, executor, model, status, attempts, result, decision }) => ({ id, title, executor, model, status, attempts, result, decision })),
      ...others(other),
    }
  },

  list(P, _opts, env) {
    const { plans, failed } = allPlans(openWorkspace(P, env))
    const runs = plans.map(({ file, plan }) => {
      const { counts, finished } = nextWave(plan.tasks)
      return { run_id: plan.run_id, file, goal: plan.goal, created_at: plan.created_at, finished, counts }
    })
    return { state: 'ok', runs, ...(failed ? { old_store_error: failed.message } : {}) }
  },
}

// Runs one command line: {code, out}, never throws.
export function cli(argv, env = process.env) {
  try {
    const { command, P, opts } = parseArgs(argv)
    if (env.TECH_LEAD_NOW !== undefined) clock(env)
    return { code: 0, out: COMMANDS[command](P, opts, env) }
  } catch (e) {
    if (e instanceof Refused) return { code: 3, out: e.out }
    if (e instanceof Failed) return { code: 2, out: { state: 'error', error: e.error, detail: e.message, ...e.extra } }
    if (e.code === 'CLONE_INVALID') return { code: 3, out: { state: 'clone-invalid', detail: e.message } }
    const m = /^([a-z][a-z-]*): /.exec(e.message || '')
    return { code: 2, out: { state: 'error', error: m ? m[1] : 'io', detail: e.message } }
  }
}

function main(argv) {
  const { code, out } = cli(argv)
  process.stdout.write(`${JSON.stringify(out)}\n`)
  return code
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
