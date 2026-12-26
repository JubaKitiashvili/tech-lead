// scripts/lib/doctor/checks/work.mjs
// The six checks for work that exists only on this disk, and two of them: `no-remote` and `unpushed`.
// How commits are compared is in work-unpushed.mjs; the others have a file each.
//
// WORK: Check[], in the order of the report.
import { finding } from '../finding.mjs'
import { listInside, statInside } from '../read.mjs'
import { cannotTell, count, fileNamed, named, placeOf, QUICK, quoted, RECENT, remotesOf, since, some, textOf } from './work-common.mjs'
import { uncommitted } from './work-files.mjs'
import { unfinishedPlan } from './work-plans.mjs'
import { stashes } from './work-stashes.mjs'
import { unpushedWork } from './work-unpushed.mjs'
import { worktrees } from './work-worktrees.mjs'

const MOSTLY_THERE = 0.25
const MAX_LOOSE = 2 // more would not fit into the step
const TARGET = { wt: null, name: 'repository' }
const found = (...findings) => ({ done: [{ target: TARGET, findings }], targets: [TARGET] })

const noRemote = {
  ...QUICK, id: 'no-remote',
  async run(ctx) {
    const { repo } = ctx, { offsite } = remotesOf(repo)
    if (offsite.length) return found()
    const input = repo.worktrees.filter(w => w.detached && w.head).map(w => `${w.head}\n`).join('')
    const [newest, commits] = await Promise.all(['--timestamp', '--count'].map(how => repo.git(['rev-list', how, ...(how === '--count' ? [] : ['--max-count=1']), '--branches', '--tags', '--stdin'], { input })))
    if (!newest) return found()
    const age = ctx.now - Number(newest.split(' ')[0]) * 1000, loose = await looseOnes(repo)
    return found(finding({
      check: 'no-remote', group: 'work', rule: 'no-remote', target: TARGET, evidence: [ctx.hash('no remote'), ...tipsOf(ctx, loose)], count: Number(commits), cls: age < RECENT ? 'important' : 'convenient', fix: 'keep-work',
      text: `This repository has no remote outside this computer: ${count(Number(commits), 'commit')} ${commits === '1' ? 'exists' : 'exist'} only on this disk, the newest from ${since(age)}${saidOf(ctx, loose)}`,
      fixFacts: { steps: `${branchFirst(loose)}make a private repository at a host such as GitHub, add it as a remote and push every branch and every tag to it` },
    }))
  },
}

// The worktrees on a commit that no branch and no tag has: pushing all of these would leave it out.
async function looseOnes(repo) {
  const all = repo.worktrees.filter(w => w.detached && w.head)
  const own = await Promise.all(all.map(w => repo.git(['rev-list', '--max-count=1', w.head, '--not', '--branches', '--tags'])))
  return all.filter((_, i) => own[i] !== '')
}
const saidOf = (ctx, loose) => (loose.length ? `; no branch and no tag has the commits on which ${some(loose.map(w => `the worktree ${placeOf(ctx, w.path)}`))} ${loose.length === 1 ? 'stands' : 'stand'}` : '')
const headsOf = loose => [...new Set(loose.map(w => w.head))], tipsOf = (ctx, loose) => headsOf(loose).map(oid => ctx.hash(`detached ${oid}`))
// The whole id, because a tag can be called like the beginning of one. In quotes cleaning leaves it as it is.
function branchFirst(loose) {
  if (!loose.length) return ''
  const heads = headsOf(loose), more = heads.length - MAX_LOOSE
  return `first make a branch for the commits that are on none (${heads.slice(0, MAX_LOOSE).map(oid => `git branch <new name> '${oid}'`).join(', ')}), then ${more > 0 ? `scan again before any push, because ${count(more, 'more commit needs', 'more commits need')} one; after that, ` : ''}`
}

// ---------------------------------------------------------------- unpushed

// Commits that only a tag holds have a line of their own.
const TAGS = { wt: null, name: 'tags' }

const unpushed = {
  ...QUICK, id: 'unpushed',
  async run(ctx) {
    const work = await unpushedWork(ctx)
    if (work.state === 'no-remote') return { done: [], targets: [] }
    if (work.state === 'cannot-tell') return { done: [], targets: null, notChecked: [cannotTell(work.remotes, 'commits may be only on this disk')] }
    if (work.state === 'no-record') return found(noRecord(ctx, work, await looseOnes(ctx.repo)))
    const of = (list, verdict) => list.filter(tip => tip.verdict === verdict)
    const [open, unknown, tagged, unknownTags] = [of(work.tips, 'open'), of(work.tips, 'not-compared'), of(work.tags, 'open'), of(work.tags, 'not-compared')]
    const all = [...open, ...unknown, ...tagged, ...unknownTags]
    if (all.length && work.unusable.length) {
      return { done: [], targets: null, notChecked: [cannotTell(work.unusable, `the work of ${some(all.flatMap(tip => namesOf(ctx, tip)))} may be only on this disk`)] }
    }
    // A line stays open with what was compared. With nothing of it, or not in time, this scan has no say
    // over the earlier line.
    const lines = [
      { target: TARGET, findings: open.length ? [findingOf(ctx, open)] : [], isSure: !unknown.length || (!work.isLate && open.length > 0) },
      { target: TAGS, findings: tagged.length ? [tagsFinding(ctx, tagged)] : [], isSure: !unknownTags.length || (!work.isLate && tagged.length > 0) },
    ]
    const pick = isSure => lines.filter(line => line.isSure === isSure && (isSure || line.findings.length)).map(({ target, findings }) => ({ target, findings }))
    return {
      done: pick(true), partial: pick(false), targets: [TARGET, TAGS],
      notChecked: unknown.length || unknownTags.length ? [{ reason: 'not-compared', kind: 'needs-you', text: notCompared(ctx, [...unknown, ...unknownTags], work) }] : [],
    }
  },
}

// What a tip is called: its branches, else the worktree that stands on it, else its tags.
const namesOf = (ctx, { branches, worktrees: folders, tags }) => {
  if (branches.length) return branches.map(name => named(textOf(name)))
  return folders.length ? folders.map(folder => `the worktree ${placeOf(ctx, folder)}`) : tags.map(name => `the tag ${named(textOf(name))}`)
}
const subjectOf = tips => {
  const sum = (list, what) => list.reduce((n, tip) => n + tip[what].length, 0), noBranch = tips.filter(tip => !tip.branches.length)
  const branches = sum(tips, 'branches'), loose = sum(noBranch, 'worktrees'), tags = sum(noBranch.filter(tip => !tip.worktrees.length), 'tags')
  return [branches && count(branches, 'branch', 'branches'), loose && count(loose, 'worktree without a branch', 'worktrees without a branch'), tags && count(tags, 'tag')].filter(Boolean).join(' and ')
}

function notCompared(ctx, tips, { isLate, hasNoPlace }) {
  const names = tips.flatMap(tip => namesOf(ctx, tip))
  return `${subjectOf(tips)} ${names.length === 1 ? 'was' : 'were'} not compared with the remote ${isLate ? 'in time' : hasNoPlace ? '(no folder for temporary files outside the project)' : '(too many, or not readable)'}, so nobody knows if the work is only on this disk: ${some(names)}`
}

// A branch below a merged one looks merged, so its line says what is not.
const onlyThere = ({ dropped = [] }) => (dropped.length ? `, only there: ${some(dropped.map(file => fileNamed(textOf(file), 30)), { max: 1 })}` : '')

function findingOf(ctx, tips) {
  const { repo } = ctx, { usable } = remotesOf(repo)
  // Only a few are named: first those that count most, then the oldest.
  const isImportant = tip => ctx.now - tip.newest < RECENT && !tip.isGone && tip.missing > MOSTLY_THERE
  const ranked = [...tips].sort((a, b) => Number(isImportant(b)) - Number(isImportant(a)) || a.oldest - b.oldest || (a.oid < b.oid ? -1 : 1))
  const branches = ranked.flatMap(tip => tip.branches), names = ranked.flatMap(tip => namesOf(ctx, tip).map(name => `${name} (${count(tip.commits, 'commit')}${tip.isGone ? ', deleted on the remote' : ''}${onlyThere(tip)})`))
  const oldest = Math.min(...tips.map(tip => tip.oldest))
  return finding({
    check: 'unpushed', group: 'work', rule: 'unpushed', target: TARGET, count: names.length, cls: tips.some(isImportant) ? 'important' : 'convenient', fix: 'keep-work',
    evidence: tips.flatMap(tip => (tip.branches.length ? tip.branches.map(name => ctx.hash(`branch ${name} ${tip.oid}`)) : [ctx.hash(`detached ${tip.oid}`)])),
    text: `${subjectOf(tips)} ${names.length === 1 ? 'holds' : 'hold'} commits whose work is on no remote, the oldest from ${since(ctx.now - oldest)}: ${some(names)}; ${lastFetch(ctx)}`,
    fixFacts: branches.length === names.length ? pushThem(usable, branches) : { steps: 'make a branch for commits that are on none, push what you still need, and delete the rest' },
  })
}

function tagsFinding(ctx, tips) {
  const { usable } = remotesOf(ctx.repo), names = [...tips].sort((a, b) => a.oldest - b.oldest || (a.oid < b.oid ? -1 : 1)).flatMap(tip => tip.tags), oldest = Math.min(...tips.map(tip => tip.oldest))
  return finding({
    check: 'unpushed', group: 'work', rule: 'tags', target: TAGS, count: names.length, cls: 'convenient', fix: 'keep-work', evidence: tips.flatMap(tip => tip.tags.map(name => ctx.hash(`tag ${name} ${tip.oid}`))),
    text: `${count(names.length, 'tag holds', 'tags hold')} commits that no branch has, the oldest from ${since(ctx.now - oldest)}: ${some(names.map(name => named(textOf(name))))}; git does not record whether a tag was pushed`,
    fixFacts: { ...pushThem(usable, names, 'refs/tags/', ''), steps: `push the ${names.length === 1 ? 'tag' : 'tags'} you still need, which changes nothing when the remote has ${names.length === 1 ? 'it' : 'them'}, and delete the rest` },
  })
}

// Both sides in full: for a name alone git looks into remote.<name>.push, which can lead to another branch, with force.
// git takes a remote that starts with - for an option.
function pushThem(usable, names, folder = 'refs/heads/', how = '-u ') {
  const remote = usable.length === 1 ? usable[0].name : usable.find(r => r.name === 'origin')?.name
  const words = [remote === undefined || /^[-+]/.test(remote) ? null : quoted(remote), ...names.map(name => quoted(`${folder}${textOf(name)}:${folder}${textOf(name)}`))]
  return { steps: 'push what you still need, and delete the rest', ...(words.every(Boolean) && words.length <= 4 && { command: `git push ${how}${words.join(' ')}` }) }
}

// A fetch writes this file in the folder of its worktree, and empties it when it fails.
function lastFetch({ repo, now }) {
  const records = (listInside(repo.common, 'worktrees').names ?? []).map(name => `worktrees/${name}/`)
  const times = ['', ...records].map(folder => statInside(repo.common, `${folder}FETCH_HEAD`)).filter(st => st?.size > 0).map(st => st.mtimeMs)
  return repo.remotes.length > 1 || !times.length ? 'age of the last fetch not known' : `as of the last fetch ${since(now - Math.max(...times))}`
}

function noRecord(ctx, { remotes, commits }, loose) {
  // The settings can let a fetch remove tags that are only here.
  const remote = /^[-+]/.test(remotes[0].name) ? null : quoted(remotes[0].name)
  return finding({
    check: 'unpushed', group: 'work', rule: 'no-record', target: TARGET, evidence: [...remotes.map(r => ctx.hash(`no record ${r.name}`)), ...tipsOf(ctx, loose)], count: commits, cls: 'convenient', fix: 'keep-work',
    text: `This clone has no record of what is on the remote ${some(remotes.map(r => named(r.name)))}, so its ${count(commits, 'commit')} may exist only on this disk${saidOf(ctx, loose)}`,
    fixFacts: { steps: `fetch from it and scan again; if it is empty, ${branchFirst(loose)}push every branch and every tag to it`, ...(remote && { command: `git fetch --no-prune ${remote}` }) },
  })
}

export const WORK = [noRemote, unpushed, uncommitted, stashes, worktrees, unfinishedPlan]
