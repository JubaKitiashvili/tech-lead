// scripts/lib/doctor/checks/repo-actions.mjs
// The check `actions`: workflows of GitHub that run the code of a stranger with the rights of the project, put
// text from outside into a command, may write everything, or start an action whose code can change.
//
// actions: Check. Each workflow is a target of its own; the actions without a fixed commit are one line and
//   one target over all of them
import { finding } from '../finding.mjs'
import { hereTarget, pause, SECURITY, shownName } from './config-common.mjs'
import { eachText, fileTarget, gapsTold, hereHash, proof, someOf, trackedFiles } from './repo-common.mjs'
import { lockedWorkflows, OUTSIDE, readWorkflow } from './repo-workflow.mjs'
import { count, fileNamed, named } from './work-common.mjs'

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/i
const LOCK = '.github/workflows/actions.lock'
const MAX_PLACES = 10
const COMMIT = /@(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

export const actions = {
  ...SECURITY, id: 'actions',
  async run(ctx) {
    const { files, gaps, isWhole } = await trackedFiles(ctx, { isWanted: file => WORKFLOW.test(file), isFolder: file => /^\.github(?:\/workflows)?$/i.test(file) })
    const locked = await locks(ctx), found = new Map(), open = []
    await eachText(ctx, files, async (file, text) => {
      await pause(ctx)
      const workflow = readWorkflow(text)
      // What follows the first unknown form is often only its consequence.
      for (const { line, what } of workflow.gaps.slice(0, 1)) gaps.push({ path: file.path, why: `it has a form that the scan does not know, ${what}`, line })
      found.set(file.path, findingsOf(ctx, file.path, workflow))
      for (const { spec, isCall } of workflow.uses) if (!isFixed(spec) && (isCall || !locked.has(file.path))) open.push({ spec, file: file.path })
    }, gaps)

    const missed = new Set(gaps.map(gap => gap.path)), paths = [...new Set([...files.map(file => file.path), ...missed])]
    if (!paths.length) return { done: [], targets: [] }
    const done = [], partial = []
    const put = (target, findings, isDone) => { if (isDone) done.push({ target, findings }); else if (findings.length) partial.push({ target, findings }) }
    for (const [file, findings] of found) put(fileTarget(ctx, 'workflow', file), findings, !missed.has(file))
    const all = hereTarget(ctx, 'unpinned')
    put(all, unpinned(ctx, all, open), !missed.size)
    return {
      done, partial, targets: isWhole ? [...paths.map(file => fileTarget(ctx, 'workflow', file)), all] : null, notChecked: gapsTold(gaps, 'GitHub workflows'),
    }
  },
}

// A lock that cannot be read locks nothing: then more is reported, not less.
async function locks(ctx) {
  const { tracked } = await ctx.files()
  if (!tracked.some(entry => entry.path === LOCK)) return new Set()
  const { texts } = await ctx.texts(LOCK)
  return lockedWorkflows(texts[0]?.text ?? '')
}

// The code of GitHub itself counts as fixed.
function isFixed(spec) {
  if (/^\.\//.test(spec) || /^(?:actions|github)\//i.test(spec)) return true
  return /^docker:\/\//i.test(spec) ? /@sha256:[0-9a-f]{64}$/i.test(spec) : COMMIT.test(spec)
}

const jobNamed = job => (job === null ? 'the whole workflow' : shownName(job.name) ? `job '${shownName(job.name)}'` : `job ${job.number}`)
const placed = (hits, more) => someOf(hits, hit => `${jobNamed(hit.job)}, line ${hit.line}${more ? `, ${more(hit)}` : ''}`)
const factsOf = (hits, more = () => ({})) => {
  const [first, ...others] = hits.slice(0, MAX_PLACES).map(hit => ({ job: jobNamed(hit.job), line: hit.line, ...more(hit) }))
  return { ...first, ...(others.length && { others }) }
}

function findingsOf(ctx, file, { triggers, heads, eventTexts, writeAll }) {
  const target = fileTarget(ctx, 'workflow', file), name = fileNamed(file), out = []
  const add = (rule, hits, hashes, more) => {
    if (hits.length) out.push(finding({ check: 'actions', group: 'security', rule, path: file, target, line: hits[0].line, count: hits.length, evidence: proof(ctx, hashes), cls: 'important', fix: 'workflow', ...more }))
  }
  const trigger = OUTSIDE.filter(x => triggers.includes(x)).join(' and ')
  // What the job does with this code decides, so a change of the job brings the item back.
  add('pr-head-checkout', heads, [...new Set(heads.map(hit => JSON.stringify([trigger, hit.ref, hit.does])))].map(does => hereHash(ctx, 'pr-head', does)), {
    clsPublic: 'urgent', seen: { trigger, ...factsOf(heads, hit => ({ ref: hit.ref })) },
    text: `The workflow ${name} starts on ${trigger}, with the rights and keys of this project, and takes the code of the pull request, which a stranger can write: ${placed(heads, hit => hit.ref)}`,
    fixFacts: { steps: `in ${name}, build the code of a pull request only in a workflow that starts on pull_request, which gets no keys, or do not take that code here` },
  })
  add('event-text-in-run', eventTexts, eventTexts.map(hit => hereHash(ctx, 'event-text', hit.job.name, hit.place)), {
    seen: factsOf(eventTexts, hit => ({ field: hit.field })),
    text: `The workflow ${name} puts text that a stranger can write straight into a command, which can then run what the text says: ${placed(eventTexts, hit => hit.field)}`,
    fixFacts: { steps: `in ${name}, give this text to the step through env: and use it as a quoted variable, "$TITLE" for example` },
  })
  add('write-all', writeAll, writeAll.map(hit => hereHash(ctx, 'write-all', hit.job?.name ?? null)), {
    seen: factsOf(writeAll), text: `The workflow ${name} may write everything in this repository (write-all): ${placed(writeAll)}`,
    fixFacts: { steps: `in ${name}, replace write-all by the few permissions that the jobs need` },
  })
  return out
}

function unpinned(ctx, target, open) {
  const specs = [...new Set(open.map(use => use.spec))].sort(), files = [...new Set(open.map(use => use.file))]
  if (!specs.length) return []
  return [finding({
    check: 'actions', group: 'security', rule: 'unpinned-action', path: '.github/workflows', target, count: specs.length, evidence: proof(ctx, specs.map(spec => hereHash(ctx, 'unpinned', spec))), cls: 'convenient', fix: 'pin',
    text: `${count(specs.length, 'action')} of others ${specs.length === 1 ? 'is' : 'are'} used without a fixed commit, so the code that runs can change at any time: ${someOf(specs, spec => named(spec))}, in ${someOf(files, file => fileNamed(file))}`,
    fixFacts: { steps: 'after your yes, write the full commit id behind the @ of each of these actions, and the version in a comment beside it' },
  })]
}
