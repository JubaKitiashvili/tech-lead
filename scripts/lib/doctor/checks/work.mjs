// scripts/lib/doctor/checks/work.mjs
// The six checks for work that exists only on this disk, and two of them: `no-remote` and `unpushed`.
// How commits are compared is in work-unpushed.mjs; the others have a file each.
//
// WORK: Check[], in the order of the report.
import { finding } from '../finding.mjs'
import { listInside, statInside } from '../read.mjs'
import { cannotTell, count, days, named, placeOf, QUICK, quoted, RECENT, remotesOf, since, some, textOf } from './work-common.mjs'
import { uncommitted } from './work-files.mjs'
import { unfinishedPlan } from './work-plans.mjs'
import { stashes } from './work-stashes.mjs'
import { unpushedWork } from './work-unpushed.mjs'
import { worktrees } from './work-worktrees.mjs'

const MOSTLY_THERE = 0.25
const TARGET = { wt: null, name: 'repository' }
const found = (...findings) => ({ done: [{ target: TARGET, findings }], targets: [TARGET] })

const noRemote = {
  ...QUICK, id: 'no-remote',
  async run(ctx) {
    const { repo } = ctx, { offsite } = remotesOf(repo)
    if (offsite.length) return found()
    const input = repo.worktrees.filter(w => w.detached && w.head).map(w => `${w.head}\n`).join('')
    const [newest, commits] = await Promise.all(['--timestamp', '--count'].map(how => repo.git(['rev-list', how, ...(how === '--count' ? [] : ['--max-count=1']), '--branches', '--stdin'], { input })))
    if (!newest) return found()
    const age = ctx.now - Number(newest.split(' ')[0]) * 1000
    return found(finding({
      check: 'no-remote', group: 'work', rule: 'no-remote', target: TARGET, evidence: [ctx.hash('no remote')], count: Number(commits), cls: age < RECENT ? 'important' : 'convenient', fix: 'keep-work',
      text: `This repository has no remote outside this Mac: ${count(Number(commits), 'commit')} ${commits === '1' ? 'exists' : 'exist'} only on this disk, the newest from ${since(age)}`,
      fixFacts: { steps: 'make a private repository at a host such as GitHub, add it as a remote and push every branch to it' },
    }))
  },
}

// ---------------------------------------------------------------- unpushed

const unpushed = {
  ...QUICK, id: 'unpushed',
  async run(ctx) {
    const work = await unpushedWork(ctx)
    if (work.state === 'no-remote') return { done: [], targets: [] }
    if (work.state === 'cannot-tell') return { done: [], targets: null, notChecked: [cannotTell(work.remotes, 'commits may be only on this disk')] }
    if (work.state === 'no-record') return found(noRecord(ctx, work))
    const open = work.tips.filter(tip => tip.verdict === 'open'), unknown = work.tips.filter(tip => tip.verdict === 'not-compared')
    if (!open.length && !unknown.length) return found()
    if (work.unusable.length) {
      return { done: [], targets: null, notChecked: [cannotTell(work.unusable, `the work of ${some([...open, ...unknown].flatMap(tip => namesOf(ctx, tip)))} may be only on this disk`)] }
    }
    const notChecked = unknown.length ? [{ reason: 'not-compared', kind: 'needs-you', text: notCompared(ctx, unknown, work) }] : []
    const findings = open.length ? [findingOf(ctx, open)] : []
    // The one line stays open with what was compared. With nothing of it, or not in time, this scan has
    // no say over the earlier line.
    if (unknown.length && (work.isLate || !open.length)) return { done: [], partial: findings.length ? [{ target: TARGET, findings }] : [], targets: null, notChecked }
    return { ...found(...findings), notChecked }
  },
}

// What a tip is called: its branches, or the worktree that stands on it.
const namesOf = (ctx, { branches, worktrees: folders }) => (branches.length ? branches.map(name => named(textOf(name))) : folders.map(folder => `the worktree ${placeOf(ctx, folder)}`))
const subjectOf = tips => {
  const branches = tips.reduce((sum, tip) => sum + tip.branches.length, 0), loose = tips.filter(tip => !tip.branches.length).reduce((sum, tip) => sum + tip.worktrees.length, 0)
  return [branches && count(branches, 'branch', 'branches'), loose && count(loose, 'worktree without a branch', 'worktrees without a branch')].filter(Boolean).join(' and ')
}

function notCompared(ctx, tips, { isLate }) {
  const names = tips.flatMap(tip => namesOf(ctx, tip))
  return `${subjectOf(tips)} ${names.length === 1 ? 'was' : 'were'} not compared with the remote ${isLate ? 'in time' : '(too many, or not readable)'}, so nobody knows if the work is only on this disk: ${some(names)}`
}

function findingOf(ctx, tips) {
  const { repo } = ctx, { usable } = remotesOf(repo)
  // Those that count most in front, because only a few are named.
  const isImportant = tip => ctx.now - tip.newest < RECENT && !tip.isGone && tip.missing > MOSTLY_THERE
  const ranked = [...tips].sort((a, b) => Number(isImportant(b)) - Number(isImportant(a)))
  const branches = ranked.flatMap(tip => tip.branches), names = ranked.flatMap(tip => namesOf(ctx, tip).map(name => `${name} (${count(tip.commits, 'commit')}${tip.isGone ? ', deleted on the remote' : ''})`))
  const oldest = Math.min(...tips.map(tip => tip.oldest))
  return finding({
    check: 'unpushed', group: 'work', rule: 'unpushed', target: TARGET, count: names.length, cls: tips.some(isImportant) ? 'important' : 'convenient', fix: 'keep-work',
    evidence: tips.flatMap(tip => (tip.branches.length ? tip.branches.map(name => ctx.hash(`branch ${name} ${tip.oid}`)) : [ctx.hash(`detached ${tip.oid}`)])),
    text: `${subjectOf(tips)} ${names.length === 1 ? 'holds' : 'hold'} commits whose work is on no remote, the oldest from ${since(ctx.now - oldest)}: ${some(names)}; ${lastFetch(ctx)}`,
    fixFacts: branches.length === names.length ? pushThem(usable, branches) : { steps: 'make a branch for commits that are on none, push what you still need, and delete the rest' },
  })
}

// git takes a name that starts with - for an option, and one that starts with + for a forced push.
function pushThem(usable, branches) {
  const remote = usable.length === 1 ? usable[0].name : usable.find(r => r.name === 'origin')?.name
  const words = [remote, ...branches.map(textOf)].map(name => (name === undefined || /^[-+]/.test(name) ? null : quoted(name)))
  return { steps: 'push what you still need, and delete the rest', ...(words.every(Boolean) && words.length <= 4 && { command: `git push -u ${words.join(' ')}` }) }
}

// A fetch writes this file in the folder of its worktree, and empties it when it fails.
function lastFetch({ repo, now }) {
  const records = (listInside(repo.common, 'worktrees').names ?? []).map(name => `worktrees/${name}/`)
  const times = ['', ...records].map(folder => statInside(repo.common, `${folder}FETCH_HEAD`)).filter(st => st?.size > 0).map(st => st.mtimeMs)
  return repo.remotes.length > 1 || !times.length ? 'age of the last fetch not known' : `as of the last fetch ${since(now - Math.max(...times))}`
}

function noRecord(ctx, { remotes, commits }) {
  const remote = /^[-+]/.test(remotes[0].name) ? null : quoted(remotes[0].name)
  return finding({
    check: 'unpushed', group: 'work', rule: 'no-record', target: TARGET, evidence: remotes.map(r => ctx.hash(`no record ${r.name}`)), count: commits, cls: 'convenient', fix: 'keep-work',
    text: `This clone has no record of what is on the remote ${some(remotes.map(r => named(r.name)))}, so its ${count(commits, 'commit')} may exist only on this disk`,
    fixFacts: { steps: 'fetch from it and scan again; if it is empty, push your branches to it', ...(remote && { command: `git fetch ${remote}` }) },
  })
}

export const WORK = [noRemote, unpushed, uncommitted, stashes, worktrees, unfinishedPlan]
