// scripts/lib/plan-graph.mjs
// The plan graph of one /tech-lead run (pure: no fs, no clock; `now` is an argument). The lead
// writes the plan as a draft, and this module does the bookkeeping: it validates the draft and
// the stored plan, computes which tasks can run now (the wave), applies status transitions and
// appends tasks. It never runs an agent and never decides anything. scripts/plan-graph.mjs
// owns every read and write of the plan file.
//   draft   {goal, session_model?, tasks:[{id, title, executor, model?, effort?, stakes?, files?,
//           depends_on?, verify?, needs_decision?}]}; the omitted keys default to null, 'normal',
//           [], [], null, null
//   plan    {v:1, run_id, project, goal, session_model, created_at, updated_at, tasks:[{...the
//           draft keys, status, attempts, result, started_at, finished_at}]}, every key present;
//           session_id is the one optional key
//   problem {task: id|null, kind: <kebab-case slug>, detail: <one sentence>}; a validator
//           collects every problem, it never stops at the first
//   validateDraft(draft) -> problem[]           validatePlan(plan) -> problem[]
//   draftTasks(draft) -> tasks (defaults filled in, status pending), for schedule
//   buildPlan(draft, {runId, project, now}) -> plan (the draft must be valid)
//   nextWave(tasks, {ignoreDecisions}) -> {wave, held, blocked, running, counts, total, finished}
//   schedule(tasks) -> [[id]]: the waves in order, assuming every task succeeds, decisions ignored
//   readiness(tasks, id) -> {ready, blocked}    heldBy(tasks, id) -> the running task holding id's files | null
//   overlaps(a, b) -> bool: two paths compared in a normalized form (one trailing / stripped,
//           case folded) overlap when equal or when either is a path-segment prefix of the other,
//           so `a`, `a/` and `A/b.js` all overlap and `a` and `ab.js` do not; a false overlap only
//           delays a task, a missed one lets two workers edit one file. Entries of one task that
//           normalize alike are a duplicate-path.
//   a stored task's fields must fit its status (bad-state): pending has started_at and
//           finished_at null; running has attempts >= 1, started_at set, finished_at null; done
//           and failed have attempts >= 1 and both times set; skipped has finished_at set
//   a plan holds at most MAX_TASKS tasks (too-many-tasks); the cycle walk is iterative
//   isIsoInstant(s) -> bool: a four-digit-year ISO-8601 UTC instant that names a real time
//   transition(plan, id, to, {now, result, force}) -> {plan} | {refused: {reason, detail}}
//   decide(plan, id, {now, result}) -> {plan} | {refused}: the answer goes to the task's `decision`,
//           which no later move changes; a task that is done or skipped is refused (decided-too-late)
//   addTask(plan, draftTask, {now}) -> {plan} | {problems}
//   runIdOf(now, hex4) -> '<yyyymmddThhmmssZ>-<hex4>'
// Every function that changes a plan returns a new one; its argument is left as it was.

export const EXECUTORS = ['main', 'fast-worker', 'deep-reasoner', 'codex', 'explore', 'general-purpose', 'panel', 'research']
export const MODELS = ['fable', 'opus', 'sonnet', 'haiku', 'codex']
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
export const CODEX_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']
export const STAKES = ['normal', 'high']
export const STATUSES = ['pending', 'running', 'done', 'failed', 'skipped']
export const TASK_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
export const RUN_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{4}$/
export const GOAL_MAX = 500
export const TITLE_MAX = 200
export const RESULT_MAX = 500
export const MAX_TASKS = 500

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const PLAN_KEYS = ['v', 'run_id', 'project', 'goal', 'session_model', 'created_at', 'updated_at', 'tasks']
// session_id: the Claude Code session that created the plan or last changed it. Optional: a plan
// from before 1.1.0, or one made outside a session, has none.
const PLAN_OPTIONAL = ['session_id']
const DRAFT_KEYS = ['goal', 'session_model', 'tasks']
const DRAFT_TASK_KEYS = ['id', 'title', 'executor', 'model', 'effort', 'stakes', 'files', 'depends_on', 'verify', 'needs_decision']
const STATE_KEYS = ['status', 'attempts', 'result', 'started_at', 'finished_at']
const TASK_KEYS = [...DRAFT_TASK_KEYS, ...STATE_KEYS]
// decision: what was decided for a task that had needs_decision. Optional: only such a task has it.
const TASK_OPTIONAL = ['decision']
const DRAFT_REQUIRED = ['id', 'title', 'executor']
const DEFAULTS = { model: null, effort: null, stakes: 'normal', files: [], depends_on: [], verify: null, needs_decision: null }
// The legal moves; pending -> running also needs the task ready (or force).
const MOVES = { pending: ['running', 'skipped'], running: ['done', 'failed', 'skipped'], failed: ['pending', 'skipped'], skipped: ['pending'], done: [] }
const WAVE_FIELDS = ['id', 'title', 'executor', 'model', 'effort', 'stakes', 'files', 'verify']

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
// The round trip refuses what Date rolls over (2026-02-30, 24:00:00) instead of naming.
export const isIsoInstant = v => {
  if (typeof v !== 'string' || !ISO_RE.test(v)) return false
  const d = new Date(v)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 19) === v.slice(0, 19)
}
const isIso = isIsoInstant
const isText = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= max
const json = v => JSON.stringify(v)
const clone = v => structuredClone(v)

export function runIdOf(now, hex4) {
  const d = new Date(now)
  if (Number.isNaN(d.getTime())) throw new Error(`bad-now: ${json(now)} is not a date`)
  if (!/^[0-9a-f]{4}$/.test(hex4)) throw new Error(`bad-suffix: ${json(hex4)} is not 4 lower-case hex digits`)
  return `${d.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z-${hex4}`
}

// A repo-relative path's problem, or null. A trailing `/` marks a directory; no segment may be
// empty, `.` or `..`, so two spellings of one path cannot dodge the overlap test.
function pathProblem(p) {
  if (typeof p !== 'string' || p === '') return 'is not a non-empty string'
  if (p.startsWith('/')) return 'starts with /'
  const segs = (p.endsWith('/') ? p.slice(0, -1) : p).split('/')
  if (segs.includes('..')) return 'has a .. segment'
  if (segs.some(s => s === '' || s === '.')) return 'has an empty or . segment'
  if (/[\0\n\r]/.test(p)) return 'holds a NUL or a line break'
  return null
}

// The form paths are compared in: one trailing / stripped, case folded.
const normPath = p => (p.endsWith('/') ? p.slice(0, -1) : p).toLowerCase()

export function overlaps(a, b) {
  const x = normPath(a), y = normPath(b)
  return x === y || y.startsWith(`${x}/`) || x.startsWith(`${y}/`)
}

const filesOverlap = (fa, fb) => {
  for (const a of fa) for (const b of fb) if (overlaps(a, b)) return true
  return false
}

// The first of others (in their order), the task itself aside, whose files overlap t's: the
// one rule both the wave and a start (transition to running) hold a task by.
const clashOf = (t, others) => others.find(o => o.id !== t.id && filesOverlap(t.files, o.files)) ?? null

// The problems of one task's own fields (not its links to other tasks).
function taskProblems(t, where, { plan }) {
  const out = []
  const add = (kind, detail) => out.push({ task: where, kind, detail })
  const allowed = plan ? [...TASK_KEYS, ...TASK_OPTIONAL] : DRAFT_TASK_KEYS
  for (const k of Object.keys(t)) if (!allowed.includes(k)) add('unknown-key', `task key ${json(k)} is not one of ${allowed.join(', ')}`)
  for (const k of plan ? TASK_KEYS : DRAFT_REQUIRED) if (!Object.hasOwn(t, k)) add('missing-key', `task has no ${json(k)}`)
  const v = k => (Object.hasOwn(t, k) ? t[k] : DEFAULTS[k])
  const has = k => Object.hasOwn(t, k) || Object.hasOwn(DEFAULTS, k)

  if (has('title')) {
    const title = v('title')
    if (!isText(title, TITLE_MAX) || /[\n\r]/.test(title)) add('bad-title', `title must be a single-line string of 1..${TITLE_MAX} characters`)
  }
  const executor = v('executor'), model = v('model'), effort = v('effort')
  const execOk = EXECUTORS.includes(executor)
  if (has('executor') && !execOk) add('bad-executor', `executor ${json(executor)} is not one of ${EXECUTORS.join(', ')}`)
  const modelOk = model === null || MODELS.includes(model)
  if (has('model') && !modelOk) add('bad-model', `model ${json(model)} is not null or one of ${MODELS.join(', ')}`)
  // A stored plan from before 1.1.0 may hold a Codex task at max: it is still read, a new one is refused.
  const efforts = executor !== 'codex' ? EFFORTS : plan ? [...CODEX_EFFORTS, 'max'] : CODEX_EFFORTS
  const effortOk = effort === null || efforts.includes(effort)
  if (has('effort') && !effortOk) add('bad-effort', `effort ${json(effort)} is not null or one of ${efforts.join(', ')}`)

  if (execOk && has('model') && modelOk) {
    if (executor === 'main') {
      if (model !== null) add('main-has-model', 'executor main is the session itself, so its model must be null')
    } else {
      if (model === null) add('delegate-needs-model', `executor ${executor} is a delegate and must pin a model`)
      if (model === 'fable') add('fable-on-delegate', `model fable is never allowed on a delegate (executor ${executor})`)
      if ((executor === 'codex') !== (model === 'codex') && model !== null) add('codex-pairing', 'executor codex requires model codex, and model codex requires executor codex')
      if (executor === 'fast-worker' && model !== null && model !== 'sonnet') add('fast-worker-model', `executor fast-worker requires model sonnet, not ${model}`)
      if (executor === 'deep-reasoner' && model !== null && model !== 'opus') add('deep-reasoner-model', `executor deep-reasoner requires model opus, not ${model}`)
    }
  }
  if (execOk && effortOk && executor === 'main' && effort !== null) add('main-has-effort', 'executor main must have effort null')
  if (execOk && executor !== 'main' && model === 'sonnet' && (effort === 'xhigh' || effort === 'max')) {
    add('sonnet-effort', `a delegate on sonnet may not use effort ${effort}`)
  }

  const stakes = v('stakes')
  if (!STAKES.includes(stakes)) add('bad-stakes', `stakes ${json(stakes)} is not normal or high`)
  else if (stakes === 'high' && executor === 'fast-worker') add('high-stakes-fast-worker', 'a high-stakes task may not use executor fast-worker')
  // A stored plan from before this rule is still read; a new one is refused.
  else if (stakes === 'high' && !plan && executor === 'general-purpose' && (model === 'sonnet' || model === 'haiku')) {
    add('high-stakes-model', `a high-stakes task on executor general-purpose requires model opus, not ${model}`)
  }

  const files = v('files')
  if (!Array.isArray(files)) add('bad-files', 'files must be an array of repo-relative paths')
  else {
    const seen = new Map()
    for (const p of files) {
      const why = pathProblem(p)
      if (why) { add('bad-path', `path ${json(p)} ${why}`); continue }
      const key = normPath(p)
      if (seen.has(key)) add('duplicate-path', `path ${json(p)} is the same path as ${json(seen.get(key))} (compared without a trailing / and case folded)`)
      else seen.set(key, p)
    }
    if (executor === 'fast-worker' && files.length === 0) add('fast-worker-needs-files', 'executor fast-worker needs at least one path in files')
  }

  const verify = v('verify')
  if (verify !== null && !isText(verify, Infinity)) add('bad-verify', 'verify must be null or a non-empty string')
  else if (verify === null && executor === 'fast-worker') add('fast-worker-needs-verify', 'executor fast-worker needs a verify command or check')
  const nd = v('needs_decision')
  if (nd !== null && !isText(nd, Infinity)) add('bad-needs-decision', 'needs_decision must be null or a non-empty string')

  const deps = v('depends_on')
  if (!Array.isArray(deps)) add('bad-depends-on', 'depends_on must be an array of task ids')

  if (plan) {
    if (Object.hasOwn(t, 'status') && !STATUSES.includes(t.status)) add('bad-status', `status ${json(t.status)} is not one of ${STATUSES.join(', ')}`)
    if (Object.hasOwn(t, 'attempts') && !(Number.isSafeInteger(t.attempts) && t.attempts >= 0)) add('bad-attempts', 'attempts must be an integer >= 0')
    if (Object.hasOwn(t, 'result') && t.result !== null && !(typeof t.result === 'string' && t.result.length <= RESULT_MAX)) {
      add('bad-result', `result must be null or a string of at most ${RESULT_MAX} characters`)
    }
    if (Object.hasOwn(t, 'decision') && !isText(t.decision, RESULT_MAX)) add('bad-decision', `decision must be a string of 1..${RESULT_MAX} characters`)
    if (Object.hasOwn(t, 'decision') && v('needs_decision') !== null) add('bad-state', 'a task with a recorded decision must have needs_decision null')
    let timesOk = true
    for (const k of ['started_at', 'finished_at']) {
      if (Object.hasOwn(t, k) && t[k] !== null && !isIso(t[k])) {
        add(`bad-${k.replace('_', '-')}`, `${k} must be null or an ISO-8601 UTC timestamp`)
        timesOk = false
      }
    }
    if (timesOk && STATUSES.includes(t.status) && Number.isSafeInteger(t.attempts) && t.attempts >= 0) {
      const why = stateProblem(t)
      if (why) add('bad-state', `a ${t.status} task ${why}`)
    }
  }
  return out
}

// What a stored task's attempts and times say against its status, or null when they fit it.
function stateProblem({ status, attempts, started_at: started, finished_at: finished }) {
  const ran = attempts >= 1 && started !== null
  switch (status) {
    case 'pending': return started !== null || finished !== null ? 'must have started_at and finished_at null' : null
    case 'running': return !ran || finished !== null ? 'must have attempts >= 1, started_at set and finished_at null' : null
    case 'done':
    case 'failed': return !ran || finished === null ? 'must have attempts >= 1, started_at and finished_at set' : null
    default: return finished === null ? 'must have finished_at set' : null
  }
}

// The id of each task (null when it is not a valid id) and the problems of ids and links.
function graphProblems(tasks) {
  const out = []
  const ids = new Set(), dupes = new Set()
  const idOf = t => (isObject(t) && typeof t.id === 'string' && TASK_ID_RE.test(t.id) ? t.id : null)
  tasks.forEach((t, i) => {
    if (!isObject(t)) return
    const id = idOf(t)
    if (Object.hasOwn(t, 'id') && id === null) out.push({ task: null, kind: 'bad-id', detail: `task ${i + 1} has id ${json(t.id)}, which does not match ${TASK_ID_RE}` })
    if (id !== null) {
      if (ids.has(id) && !dupes.has(id)) out.push({ task: id, kind: 'duplicate-id', detail: `id ${id} is used by more than one task` })
      if (ids.has(id)) dupes.add(id)
      ids.add(id)
    }
  })
  const edges = new Map()
  for (const t of tasks) {
    const id = idOf(t)
    if (id === null || !Array.isArray(t.depends_on)) continue
    const seen = new Set(), good = []
    for (const d of t.depends_on) {
      if (d === id) out.push({ task: id, kind: 'self-dependency', detail: `task ${id} depends on itself` })
      else if (typeof d !== 'string' || !ids.has(d)) out.push({ task: id, kind: 'unknown-dependency', detail: `dependency ${json(d)} is not a task in the plan` })
      else if (seen.has(d)) out.push({ task: id, kind: 'duplicate-dependency', detail: `dependency ${d} is listed twice` })
      else good.push(d)
      if (typeof d === 'string') seen.add(d)
    }
    if (!edges.has(id)) edges.set(id, good)
  }
  // Three-colour DFS in plan order, iterative (a deep chain must not overflow the call stack);
  // each back edge closes one cycle, reported from its first node. path holds the grey nodes.
  const colour = new Map()
  for (const root of edges.keys()) {
    if (colour.has(root)) continue
    const path = [root], next = [0]
    colour.set(root, 1)
    while (path.length) {
      const top = path.length - 1, id = path[top], deps = edges.get(id) || []
      if (next[top] === deps.length) {
        colour.set(id, 2)
        path.pop()
        next.pop()
        continue
      }
      const d = deps[next[top]++]
      if (colour.get(d) === 1) {
        const cyc = path.slice(path.indexOf(d))
        out.push({ task: cyc[0], kind: 'cycle', detail: `the dependencies form a cycle: ${[...cyc, cyc[0]].join(' -> ')}` })
      } else if (!colour.has(d)) {
        colour.set(d, 1)
        path.push(d)
        next.push(0)
      }
    }
  }
  return out
}

function tasksProblems(tasks, { plan }) {
  if (!Array.isArray(tasks)) return [{ task: null, kind: 'bad-tasks', detail: 'tasks must be an array' }]
  const out = []
  if (tasks.length === 0) out.push({ task: null, kind: 'bad-tasks', detail: 'tasks must hold at least one task' })
  if (tasks.length > MAX_TASKS) out.push({ task: null, kind: 'too-many-tasks', detail: `a plan holds at most ${MAX_TASKS} tasks, not ${tasks.length}` })
  tasks.forEach((t, i) => {
    if (!isObject(t)) out.push({ task: null, kind: 'not-an-object', detail: `task ${i + 1} is not a JSON object` })
    else out.push(...taskProblems(t, typeof t.id === 'string' && TASK_ID_RE.test(t.id) ? t.id : null, { plan }))
  })
  return [...out, ...graphProblems(tasks)]
}

function headProblems(obj, keys, required, what) {
  const out = []
  for (const k of Object.keys(obj)) if (!keys.includes(k)) out.push({ task: null, kind: 'unknown-key', detail: `key ${json(k)} is not one of ${keys.join(', ')}` })
  for (const k of required) if (!Object.hasOwn(obj, k)) out.push({ task: null, kind: 'missing-key', detail: `the ${what} has no ${json(k)}` })
  if (Object.hasOwn(obj, 'goal') && !isText(obj.goal, GOAL_MAX)) out.push({ task: null, kind: 'bad-goal', detail: `goal must be a string of 1..${GOAL_MAX} characters` })
  const sm = obj.session_model
  if (Object.hasOwn(obj, 'session_model') && sm !== null && typeof sm !== 'string') out.push({ task: null, kind: 'bad-session-model', detail: 'session_model must be a string or null' })
  return out
}

export function validateDraft(draft) {
  if (!isObject(draft)) return [{ task: null, kind: 'not-an-object', detail: 'the draft is not a JSON object' }]
  return [...headProblems(draft, DRAFT_KEYS, ['goal', 'tasks'], 'draft'), ...(Object.hasOwn(draft, 'tasks') ? tasksProblems(draft.tasks, { plan: false }) : [])]
}

export function validatePlan(plan) {
  if (!isObject(plan)) return [{ task: null, kind: 'not-an-object', detail: 'the plan is not a JSON object' }]
  const out = headProblems(plan, [...PLAN_KEYS, ...PLAN_OPTIONAL], PLAN_KEYS, 'plan')
  const bad = (kind, detail) => out.push({ task: null, kind, detail })
  if (Object.hasOwn(plan, 'v') && plan.v !== 1) bad('bad-version', `v must be 1, not ${json(plan.v)}`)
  if (Object.hasOwn(plan, 'run_id') && !(typeof plan.run_id === 'string' && RUN_ID_RE.test(plan.run_id))) bad('bad-run-id', `run_id ${json(plan.run_id)} does not match ${RUN_ID_RE}`)
  if (Object.hasOwn(plan, 'project') && !(typeof plan.project === 'string' && plan.project.startsWith('/'))) bad('bad-project', 'project must be an absolute path')
  if (Object.hasOwn(plan, 'session_id') && !isText(plan.session_id, 200)) bad('bad-session-id', 'session_id must be a string of 1..200 characters')
  for (const k of ['created_at', 'updated_at']) if (Object.hasOwn(plan, k) && !isIso(plan[k])) bad(`bad-${k.replace('_', '-')}`, `${k} must be an ISO-8601 UTC timestamp`)
  return Object.hasOwn(plan, 'tasks') ? [...out, ...tasksProblems(plan.tasks, { plan: true })] : out
}

const fullTask = t => ({
  id: t.id, title: t.title, executor: t.executor, model: t.model,
  ...Object.fromEntries(Object.entries(DEFAULTS).map(([k, d]) => [k, Object.hasOwn(t, k) ? clone(t[k]) : clone(d)])),
  status: 'pending', attempts: 0, result: null, started_at: null, finished_at: null,
})

export const draftTasks = draft => draft.tasks.map(fullTask)

export function buildPlan(draft, { runId, project, now }) {
  return {
    v: 1, run_id: runId, project, goal: draft.goal, session_model: draft.session_model ?? null,
    created_at: now, updated_at: now, tasks: draftTasks(draft),
  }
}

const countsOf = tasks => Object.fromEntries(STATUSES.map(s => [s, tasks.filter(t => t.status === s).length]))

// Why a pending task cannot run yet, or null when it can: a failed or skipped dependency first,
// then an unfinished one, then an open decision.
function blockOf(t, byId, ignoreDecisions) {
  const deps = t.depends_on.map(d => byId.get(d))
  const dead = deps.filter(d => d.status === 'failed' || d.status === 'skipped').map(d => d.id)
  if (dead.length) return { id: t.id, reason: 'dependency-failed', dependencies: dead }
  const open = deps.filter(d => d.status !== 'done').map(d => d.id)
  if (open.length) return { id: t.id, reason: 'waiting-on', dependencies: open }
  if (!ignoreDecisions && t.needs_decision !== null) return { id: t.id, reason: 'needs-decision', needs_decision: t.needs_decision }
  return null
}

export function readiness(tasks, id) {
  const byId = new Map(tasks.map(t => [t.id, t]))
  const t = byId.get(id)
  if (!t || t.status !== 'pending') return { ready: false, blocked: null }
  const blocked = blockOf(t, byId, false)
  return { ready: blocked === null, blocked }
}

export function heldBy(tasks, id) {
  const t = tasks.find(x => x.id === id)
  return t ? clashOf(t, tasks.filter(x => x.status === 'running')) : null
}

export function nextWave(tasks, { ignoreDecisions = false } = {}) {
  const byId = new Map(tasks.map(t => [t.id, t]))
  const running = tasks.filter(t => t.status === 'running')
  const wave = [], held = [], blocked = []
  for (const t of tasks) {
    if (t.status !== 'pending') continue
    const why = blockOf(t, byId, ignoreDecisions)
    if (why) { blocked.push(why); continue }
    const clash = clashOf(t, [...running, ...wave])
    if (clash) held.push({ id: t.id, overlaps: clash.id })
    else wave.push(t)
  }
  const counts = countsOf(tasks)
  return {
    wave: wave.map(t => ({ ...Object.fromEntries(WAVE_FIELDS.map(k => [k, clone(t[k])])), ...(t.decision ? { decision: t.decision } : {}) })),
    held, blocked, running: running.map(t => t.id), counts, total: tasks.length,
    finished: counts.pending === 0 && counts.running === 0,
  }
}

// The waves `next` would give if every task succeeded the moment it ran and no decision were open.
export function schedule(tasks) {
  const sim = tasks.map(t => ({ ...t, status: t.status === 'running' ? 'pending' : t.status }))
  const waves = []
  for (;;) {
    const { wave } = nextWave(sim, { ignoreDecisions: true })
    if (wave.length === 0) break
    const ids = new Set(wave.map(w => w.id))
    for (const t of sim) if (ids.has(t.id)) t.status = 'done'
    waves.push([...ids])
  }
  return waves
}

const refused = (reason, detail) => ({ refused: { reason, detail } })

function withTask(plan, id, now, change) {
  const next = clone(plan)
  const t = next.tasks.find(x => x.id === id)
  change(t)
  next.updated_at = now
  return { plan: next }
}

export function transition(plan, id, to, { now, result, force = false } = {}) {
  const t = plan.tasks.find(x => x.id === id)
  if (!t) return refused('unknown-task', `no task ${json(id)} in run ${plan.run_id}`)
  if (!STATUSES.includes(to)) return refused('bad-status', `status ${json(to)} is not one of ${STATUSES.join(', ')}`)
  if (result !== undefined && result !== null && result.length > RESULT_MAX) {
    return refused('result-too-long', `the result has ${result.length} characters; at most ${RESULT_MAX} are stored`)
  }
  if (t.status === 'done') return refused('done-is-final', `task ${id} is done, and done is final`)
  if (!MOVES[t.status].includes(to)) {
    return refused('illegal-transition', `task ${id} cannot go from ${t.status} to ${to}; from ${t.status} it can go to ${MOVES[t.status].join(' or ')}`)
  }
  if (to === 'running' && !force) {
    const { blocked } = readiness(plan.tasks, id)
    if (blocked) {
      const why = blocked.reason === 'needs-decision' ? `it needs a decision: ${blocked.needs_decision}` : `${blocked.reason} ${blocked.dependencies.join(', ')}`
      return refused('not-ready', `task ${id} is not ready (${why}); pass --force to start it anyway`)
    }
    const holder = heldBy(plan.tasks, id)
    if (holder) return refused('files-held', `task ${id}'s files overlap those of running task ${holder.id}; pass --force to start it anyway`)
  }
  return withTask(plan, id, now, x => {
    // Before the first start `result` can hold a decision that a version before 1.1.0 stored there.
    if (to === 'running') Object.assign(x, { attempts: x.attempts + 1, started_at: now, finished_at: null, result: x.attempts === 0 ? x.result : null })
    // A skip reason is not the result of the task that is taken up again.
    else if (to === 'pending') Object.assign(x, { started_at: null, finished_at: null, ...(x.status === 'skipped' ? { result: null } : {}) })
    else x.finished_at = now
    x.status = to
    if (result !== undefined && result !== null) x.result = result
  })
}

export function decide(plan, id, { now, result } = {}) {
  const t = plan.tasks.find(x => x.id === id)
  if (!t) return refused('unknown-task', `no task ${json(id)} in run ${plan.run_id}`)
  if (t.status === 'done' || t.status === 'skipped') return refused('decided-too-late', `task ${id} is ${t.status}; a decision cannot change it any more`)
  if (t.needs_decision === null) return refused('no-open-decision', `task ${id} has no open decision to clear`)
  if (result !== undefined && result !== null && result.length > RESULT_MAX) {
    return refused('result-too-long', `the result has ${result.length} characters; at most ${RESULT_MAX} are stored`)
  }
  return withTask(plan, id, now, x => {
    x.needs_decision = null
    if (result) x.decision = result
  })
}

const asDraft = t => Object.fromEntries(DRAFT_TASK_KEYS.map(k => [k, t[k]]))

export function addTask(plan, draftTask, { now }) {
  // A stored task that only today's rules for a draft refuse is no reason to refuse a new one:
  // Codex at max (from before 1.1.0), a high task on general-purpose below opus (from before that rule).
  const stored = plan.tasks.map(asDraft).map(t => (t.executor === 'codex' && t.effort === 'max' ? { ...t, effort: 'xhigh' }
    : t.executor === 'general-purpose' && t.stakes === 'high' && t.model !== 'opus' ? { ...t, model: 'opus', effort: null } : t))
  const draft = { goal: plan.goal, tasks: [...stored, draftTask] }
  const problems = validateDraft(draft)
  if (problems.length) return { problems }
  const next = clone(plan)
  next.tasks.push(fullTask(draftTask))
  next.updated_at = now
  return { plan: next }
}
