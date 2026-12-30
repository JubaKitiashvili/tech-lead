// scripts/lib/doctor/run.mjs
// Runs the checks of one scan, all at the same time, saves what they finished and says what is open.
// A check that throws, returns something else than a CheckResult or does not end is NOT CHECKED:
// nothing of it is saved, so what it found earlier stays open.
//
// runChecks(ctx, checks, {groups, alongside}?) -> Promise<{findings, collapsed, notChecked, offers,
//   checksRun, snoozed, facts}>. alongside: a promise of other work with this ctx. After the
//   checks it gets one more second; if that is not enough, ctx ends, and the work with it.
//   Its errors are the caller's. ctx: from openScan (context.mjs). checks: like CHECKS (checks/index.mjs). Throws only what
//   the state throws, and a TypeError for a check that registry refuses.
//   findings    ranked, from `list` of the state, of these groups (default: those of `checks`): also
//               what checks outside this scan found earlier. stale: its check was to run now and did not look at
//               it again. lastSeen: an ISO instant, when it was not looked at now, for whatever reason; then its
//               fixFacts have no command, because one belongs to what this scan has seen.
//               partial: true, without rev: found now and not saved
//   collapsed   [{text, count}]
//   notChecked  [{check, reason, kind: 'needs-you'|'not-available', text, fix?}]. Of the runner:
//               reason 'timeout', 'error', 'offline', 'file-names', and 'not-saved': the scan had no time left for it
//   checksRun   how many came to an end
//   snoozed     how many items the owner has put away for a time
//   facts       ctx.facts
//
// CheckResult = {
//   done        [{target, findings}]: targets looked at to the end. They are saved: a finding that
//               was there before and is not in `findings` is closed. With unread: [pathId] the findings of
//               these paths stay as they were, marked as not looked at
//   partial?    [{target, findings}]: found before the time ran out. Shown, not saved, closes nothing
//   targets     [target]: ALL that exist now, those of `done` and `partial` among them; the results of others are
//               removed. []: nothing exists any more. null: they could not all be listed, or the check
//               could not look at all; so [] together with a 'needs-you' is an error
//   collapsed?  [{text, count}]   things to mention in one line
//   notChecked? [{reason, kind, text, fix?}]. reason: a fixed word. 'needs-you' is shown every time,
//               'not-available' once per check, reason and text (another number in it is no new text)
//   offers?     [{skill, args?, mode: 'start'|'ask'|'print', text, command?}], all text. A command that
//               cleaning would change is left out
//   facts?      goes into ctx.facts, objects one level deep are joined
// }
// Texts are fixed sentences with cleaned names; they go through cleanSentence once more here.
import { insideOf, contextFor } from './context.mjs'
import { registry } from './checks/index.mjs'
import { count, fileNamed, some } from './checks/work-common.mjs'
import { canonicalJson } from '../canonical.mjs'
import { stopTools } from './exec.mjs'
import { covers, FIXES, judgedValues } from './finding.mjs'
import { isHidden, joinSameSecret } from './same-secret.mjs'
import { cleanSentence } from './secrets.mjs'

const MAX_TEXT = 500
const ALONGSIDE_MS = 1000
const SAVING_MS = 2000 // after the end of the scan, the second above among them; what is not begun by then is not saved
const KINDS = ['needs-you', 'not-available']
const MODES = ['start', 'ask', 'print']
const OFFLINE = Symbol('offline')
const ID = { security: /^sec-[0-9a-f]{8}$/, work: /^work-[0-9a-f]{8}$/ }
const RESULT_FIELDS = ['done', 'partial', 'targets', 'collapsed', 'notChecked', 'offers', 'facts']

export async function runChecks(ctx, given, { groups, alongside } = {}) {
  const scan = insideOf(ctx), { store, facts } = scan, checks = registry(given)
  let runs
  const beside = Promise.resolve(alongside).then(() => true, () => true)
  try {
    runs = await Promise.all(checks.map(check => runOne(scan, check)))
    if (!(await isDoneWithin(beside, ALONGSIDE_MS))) scan.end()
  } finally { stopTools() }

  // Before anything gets a class: who can see the repository may have been learned in this scan.
  for (const [slug, value] of Object.entries(facts.visibility ?? {})) if (value === 'public' || value === 'private') store.visibility(slug, value)
  const done = [], unsaved = []
  for (const run of runs) {
    try { save(store, run, { done, unsaved, isOver: Date.now() > scan.endAt + SAVING_MS }) } catch (e) {
      if (!(e instanceof TypeError)) throw e
      run.problem = problemOf(run.check, e) // a target or a finding that the state cannot take
      run.result = null
    }
  }

  const shown = new Set(groups ?? checks.map(check => check.group)), tried = runs.filter(run => run.applies).map(run => run.check.id)
  const saved = store.list({ tried, done, dismissed: true }).filter(f => shown.has(f.group))
  const fresh = onlyNew(store.assess(unsaved), saved) // it marks what was seen again
  const all = joinSameSecret([...saved.map(withoutOldCommand), ...fresh], { order: runs.map(run => run.check.id) })
  const results = runs.filter(run => run.result)
  const notChecked = runs.flatMap(({ check, result, problem }) => [...(problem ? [problem] : []), ...(result?.notChecked ?? [])].map(entry => ({ check: check.id, ...entry })))
  if (scan.illegible > 0) {
    notChecked.push({ check: 'files', reason: 'file-names', kind: 'needs-you', text: `${scan.illegible} file name${scan.illegible === 1 ? ' is' : 's are'} not valid text; these files were not read` })
  }
  return {
    findings: all.filter(f => f.cls !== 'collapsed'),
    collapsed: [...results.flatMap(run => run.result.collapsed ?? []).map(({ text, count }) => ({ text: line(text), count })), ...linesOf(all.filter(f => f.cls === 'collapsed'))],
    notChecked: notChecked.map(({ check, reason, kind, text, fix }) => ({ check, reason, kind, text: line(text), ...(fix && { fix: line(fix) }) })),
    offers: results.flatMap(run => run.result.offers ?? []).map(offerOf),
    checksRun: results.length, facts,
    snoozed: joinSameSecret(saved, { isAll: true }).filter(f => (f.members ?? [f]).every(isHidden) && (f.members ?? [f]).some(m => m.status === 'snoozed')).length,
  }
}

async function isDoneWithin(done, ms) {
  let timer
  const late = new Promise(resolve => { timer = setTimeout(resolve, ms, false) })
  try { return await Promise.race([done, late]) } finally { clearTimeout(timer) }
}

const line = text => cleanSentence(text, MAX_TEXT)
const offerOf = ({ skill, args = '', mode, text, command }) => ({ skill: line(skill), args: line(args), mode, text: line(text), ...(command && line(command) === command && { command }) })

// ---------------------------------------------------------------- one check

// {check, applies, result, problem}: a result, a problem, or neither when it does not apply.
async function runOne(scan, check) {
  const { ctx, cutAt, end } = contextFor(scan, check)
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('late'), { code: 'TIMEOUT' })), Math.max(0, cutAt - Date.now())) })
  const work = async () => {
    if (!(await check.applies(ctx))) return null
    if (scan.offline && check.needsNetwork) return OFFLINE
    return checkedResult(check, await check.run(ctx))
  }
  try {
    const result = await Promise.race([work(), late])
    if (result === OFFLINE) return { check, applies: true, problem: { reason: 'offline', kind: 'needs-you', text: `${check.id} needs the network and was left out (--offline)` } }
    if (result?.facts) learn(scan.facts, result.facts)
    return { check, applies: result !== null, result }
  } catch (e) {
    return { check, applies: true, problem: problemOf(check, e, ctx.left() <= 0) }
  } finally {
    clearTimeout(timer)
    end()
  }
}

function problemOf({ id }, e, isOver = false) {
  if (isOver || e?.code === 'TIMEOUT') return { reason: 'timeout', kind: 'needs-you', text: `${id} did not come to an end in its time (timeout); what it found earlier stays open` }
  return { reason: 'error', kind: 'needs-you', text: `${id} stopped with an error (${codeOf(e)}); what it found earlier stays open` }
}

// What may be said about an error: never its message, which can quote the project.
export function codeOf(e) {
  if (typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(e.code)) return e.code
  if (Number.isSafeInteger(e?.code)) return `exit ${e.code}`
  return ['TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError'].find(name => e?.name === name) ?? 'unknown'
}

function learn(facts, more) {
  const isMap = x => x !== null && typeof x === 'object' && !Array.isArray(x)
  for (const [name, value] of Object.entries(more)) facts[name] = isMap(value) && isMap(facts[name]) ? { ...facts[name], ...value } : value
}

const nameOf = ({ wt, name, scope }) => JSON.stringify([wt, name, scope])

function checkedResult({ id, group }, result) {
  const need = (ok, what) => { if (!ok) throw new TypeError(`result of ${id}: ${what}`) }
  const isListOf = (list, test) => list === undefined || (Array.isArray(list) && list.every(test))
  const isText = x => typeof x === 'string' && x !== ''
  const isLooked = ({ target, findings } = {}) => Boolean(target) && Array.isArray(findings) && findings.every(f => f?.check === id && f.group === group && ID[group].test(f.id) && typeof f.text === 'string' && Array.isArray(f.evidence) && f.target && FIXES.includes(f.fix))
  need(result && typeof result === 'object' && Object.keys(result).every(key => RESULT_FIELDS.includes(key)), 'an unknown field')
  const { done, partial, targets, collapsed, notChecked, offers } = result
  need(done !== undefined && isListOf(done, isLooked) && isListOf(partial, isLooked), 'done and partial are lists of {target, findings} with findings of this check')
  need(targets === null || Array.isArray(targets), 'targets is a list or null')
  need(new Set(done.map(({ target }) => nameOf(target))).size === done.length, 'a target is twice in done')
  const all = targets && new Set(targets.map(target => nameOf(target ?? {})))
  need(!all || [...done, ...(partial ?? [])].every(({ target }) => all.has(nameOf(target))), 'done or partial has a target that targets does not name')
  need(isListOf(collapsed, x => isText(x?.text) && Number.isSafeInteger(x.count)), 'collapsed')
  need(isListOf(notChecked, x => /^[a-z][a-z0-9-]*$/.test(x?.reason) && KINDS.includes(x.kind) && isText(x.text)), 'notChecked')
  need(targets?.length !== 0 || !notChecked?.some(x => x.kind === 'needs-you'), 'targets is null when the check could not look; [] says that nothing exists any more')
  need(isListOf(offers, x => isText(x?.skill) && MODES.includes(x.mode) && isText(x.text) && [x.args, x.command].every(s => s === undefined || typeof s === 'string')), 'offers')
  return result
}

// ---------------------------------------------------------------- what is left open

function save(store, run, { done, unsaved, isOver }) {
  const { check, applies, result } = run
  if (!applies) { if (!isOver) store.prune(check.id, []); return }
  if (!result) return
  // All of it before the first is saved: a result counts whole or not at all.
  for (const { target, findings } of [...result.done, ...(result.partial ?? [])]) store.checkTarget(check.id, target, findings)
  for (const target of result.targets ?? []) store.checkTarget(check.id, target)
  unsaved.push(...(result.partial ?? []).flatMap(x => x.findings))
  if (isOver && result.done.length) {
    unsaved.push(...result.done.flatMap(x => x.findings))
    const n = result.done.length
    run.problem = { reason: 'not-saved', kind: 'needs-you', text: `${check.id}: ${n} result${n === 1 ? ' was' : 's were'} not saved, because the time of the scan was over; what was saved earlier stays open` }
  }
  if (isOver) return
  // false: a scan that started later has saved its own. What this one saw is shown all the same.
  for (const [i, isSaved] of store.saveTargets(check.id, result.done).entries()) {
    if (isSaved) done.push(result.done[i].target)
    else unsaved.push(...result.done[i].findings)
  }
  if (result.targets) store.prune(check.id, result.targets)
}

// The findings that are not saved and say more than the saved one with the same id. That one counts
// as looked at again when all of it was seen, and when what the owner would act on is still the same: its text and its
// command are shown, and this scan may have found that they no longer hold.
function onlyNew(unsaved, saved) {
  const out = [], byId = Map.groupBy(saved, s => s.id)
  for (const f of unsaved) {
    if (isHidden(f)) continue
    const same = byId.get(f.id)?.find(s => covers({ evidence: s.evidence, values: judgedValues(s), cls: s.cls }, f))
    if (!same) {
      const { rev, ...rest } = f
      out.push({ ...rest, partial: true })
    } else if (same.evidence.length === f.evidence.length && nameOf(same.target) === nameOf(f.target) && stepOf(same) === stepOf(f)) Object.assign(same, { stale: false, lastSeen: undefined })
  }
  return out
}

function withoutOldCommand(f) {
  if (!f.fixFacts?.command || !(f.stale || f.lastSeen)) return f
  const { command, ...fixFacts } = f.fixFacts
  return { ...f, fixFacts }
}

const stepOf = ({ text, path, inexact = false, line = null, fix, fixFacts = null }) => canonicalJson([text, path, inexact, line, fix, fixFacts])

// One line per check and rule, and one for all that came with packages.
function linesOf(findings) {
  const installed = findings.filter(f => f.installed), n = new Set(installed.flatMap(f => f.evidence)).size
  if (!n) return oneLineEach(findings)
  const folders = [...new Set(installed.map(f => f.installed))].sort(), isTracked = installed.some(f => f.target.wt !== null)
  const text = `${count(n, 'possible secret')} in installed packages that ${isTracked ? 'git tracks' : 'old versions hold'} (${some(folders.map(folder => fileNamed(folder)))}); such a folder does not belong in git`
  return [...oneLineEach(findings.filter(f => !f.installed)), { text: line(text), count: n }]
}
function oneLineEach(findings) {
  return [...Map.groupBy(findings, f => `${f.check} ${f.rule}`).values()].map(([first, ...more]) => ({
    text: line(more.length ? `${first.text}; the same in ${more.length} more place${more.length === 1 ? '' : 's'}` : first.text),
    count: [first, ...more].reduce((sum, f) => sum + f.count, 0),
  }))
}
