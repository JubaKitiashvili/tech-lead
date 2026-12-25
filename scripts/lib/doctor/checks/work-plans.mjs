// scripts/lib/doctor/checks/work-plans.mjs
// The check `unfinished-plan`: plans of /tech-lead that are not finished and that nobody touched for 7
// days. A plan counts under the same conditions as for scripts/plan-graph.mjs; where one is not met,
// the worktree is NOT CHECKED for plans.
import path from 'node:path'
import { keyOf } from '../../loop-paths.mjs'
import { nextWave, RUN_ID_RE, validatePlan } from '../../plan-graph.mjs'
import { finding } from '../finding.mjs'
import { listInside, readInside } from '../read.mjs'
import { count, days, OLD, placeOf, QUICK, some } from './work-common.mjs'

const targetOf = worktree => ({ wt: null, name: worktree.id })

export const unfinishedPlan = {
  ...QUICK, id: 'unfinished-plan',
  async run(ctx) {
    const { repo, now } = ctx, done = [], partial = [], unread = []
    for (const worktree of repo.worktrees.filter(w => !w.prunable)) {
      const { plans, isWhole } = plansOf(ctx, worktree.path)
      const open = plans.filter(plan => !nextWave(plan.tasks).finished && now - Date.parse(plan.updated_at) >= OLD)
      const found = { target: targetOf(worktree), findings: open.length ? [findingOf(ctx, worktree, open)] : [] }
      if (isWhole) done.push(found)
      else { unread.push(placeOf(ctx, worktree.path)); if (open.length) partial.push(found) }
    }
    return {
      done, partial, targets: repo.worktrees.map(targetOf),
      notChecked: unread.length ? [{ reason: 'plans', kind: 'needs-you', text: `the tech-lead plans of ${some(unread)} could not all be read: a file is damaged, or belongs to another project` }] : [],
    }
  },
}

// {plans, isWhole}. Not planPaths of loop-paths.mjs: it starts git without the doctor's protection.
function plansOf({ env, home }, project) {
  const cache = env.TECH_LEAD_CACHE || path.join(home, '.cache')
  const roots = new Set([env.TECH_LEAD_STATE || env.TECH_LEAD_CACHE || path.join(home, '.local/state'), cache])
  const plans = []
  let isWhole = true
  for (const root of roots) {
    if (!path.isAbsolute(root)) { isWhole = false; continue }
    const store = `tech-lead/${keyOf(project)}`, { names, why } = listInside(root, `${store}/plans`)
    if (why === 'missing') continue
    const runs = (names ?? []).filter(name => name.endsWith('.json') && RUN_ID_RE.test(name.slice(0, -5)))
    if (why || (runs.length && jsonOf(root, `${store}/identity.json`)?.R !== project)) { isWhole = false; continue }
    for (const name of runs) {
      const plan = jsonOf(root, `${store}/plans/${name}`)
      if (plan && validatePlan(plan).length === 0 && plan.run_id === name.slice(0, -5) && plan.project === project) plans.push(plan)
      else isWhole = false
    }
  }
  return { plans, isWhole }
}

function jsonOf(root, rel) {
  const file = readInside(root, rel, { max: 16 * 1024 * 1024 })
  try { return file.ok ? JSON.parse(file.text) : null } catch { return null }
}

function findingOf(ctx, worktree, open) {
  const byAge = open.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
  const each = byAge.map(({ tasks, updated_at: at }) => `${nextWave(tasks).counts.done} of ${count(tasks.length, 'task')} done, last touched ${days(ctx.now - Date.parse(at))} ago`)
  return finding({
    check: 'unfinished-plan', group: 'work', rule: 'plan', path: worktree.path, target: targetOf(worktree), evidence: open.map(plan => ctx.hash(`plan ${plan.run_id}`)), count: open.length,
    text: `${count(open.length, 'tech-lead plan')} in ${placeOf(ctx, worktree.path)} ${open.length === 1 ? 'is' : 'are'} not finished: ${some(each)}`,
    cls: 'convenient', fix: 'keep-work',
    fixFacts: { steps: `open the project and ask /tech-lead to go on with the plan of ${some(byAge.map(plan => plan.created_at.slice(0, 10)))}, or to mark its open tasks as skipped` },
  })
}
