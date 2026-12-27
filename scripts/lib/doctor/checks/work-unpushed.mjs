// scripts/lib/doctor/checks/work-unpushed.mjs
// Which commits are on no remote, and whether their work is there all the same, because it was merged
// by squash or rebase. "On a remote" is always as far as this clone knows: nothing is fetched.
//
// unpushedWork(ctx) -> Promise<Work>, made once per scan:
//   {state: 'no-remote'}                 no remote outside this computer
//   {state: 'cannot-tell', remotes}      none of them has refs that prove something
//   {state: 'no-record', remotes, commits}   this clone has never seen a branch of them
//   {state: 'known', tips, tags, isLate, hasNoPlace, unusable, mayBeLost(oid), isUnsure(oid)}
// tips: Tip[], the commits with a branch or a worktree that say something of their own: no other
//   unpushed branch or worktree builds on them, or one does that dropped a part of their work.
// Tip = {oid, branches: [latin1], worktrees: [path], tags: [latin1], commits, oldest, newest (milliseconds), isGone,
//   verdict, missing, dropped}
//   verdict   'young' (the oldest commit is under 7 days old), 'there' (its work is on a remote), 'open',
//             'not-compared': over the limit, out of time or unreadable. Never taken for 'there'
//   isGone    every branch on it follows a branch that is gone on the remote
//   missing   the share of its files whose version is on no remote, 0 to 1
//   dropped   of one below a merged one: the files whose work that one dropped, see work-stacks.mjs
// tags: the same for each commit with a tag that no branch and no worktree reaches.
// isLate: some were not compared because the time was over; hasNoPlace: because all folders for temporary files lie in the
//   project.
// mayBeLost(oid): it belongs to a tip that is not 'there'. isUnsure(oid): only to such that were not
//   compared. unusable: remotes that prove nothing.
//
// "Already there" is asked in this order, the cheap questions first, for all at once:
//   1. it changes no file: empty commits, and merges without a resolution made by hand
//   2. each file, as the tip has it, was on a remote at some time since the work began. A file that is gone
//      in the end is a deletion, or work that the branch itself took back
//   3. each of its commits was rebased, or 4. all of them became one, on a remote that had moved on. These two cost
//      a comparison with every commit there since, so at most MAX_COMPARED tips, the newest first
import path from 'node:path'
import { withTempFolder } from '../exec.mjs'
import { readBlobs } from '../git-read.mjs'
import { DAY, OLD, remotesOf, shared } from './work-common.mjs'
import { graphOf } from './work-graph.mjs'
import { droppedFiles, keyOf } from './work-stacks.mjs'
import { changesOf, versionsAt } from './work-versions.mjs'

const MAX_COMPARED = 25
const RESERVE_MS = 1000 // of the check's time, to report what was compared
const SUBMODULE = '160000'
const NOBODY = {
  GIT_AUTHOR_NAME: 'doctor', GIT_AUTHOR_EMAIL: 'doctor@localhost', GIT_AUTHOR_DATE: '1000000000 +0000',
  GIT_COMMITTER_NAME: 'doctor', GIT_COMMITTER_EMAIL: 'doctor@localhost', GIT_COMMITTER_DATE: '1000000000 +0000',
}

export const unpushedWork = ctx => shared(ctx, 'unpushed', () => look(ctx))

async function look(ctx) {
  const { repo } = ctx, { offsite, usable, unusable, holding, args } = remotesOf(repo)
  if (!offsite.length) return { state: 'no-remote' }
  const { heads, tags, onRemotes, all } = await readRefs(repo, holding)
  const loose = repo.worktrees.filter(w => w.detached && w.head)
  if (!holding.length && (heads.length || loose.length || tags.length)) return { state: 'cannot-tell', remotes: unusable }
  const unpushed = { revs: ['--branches', '--tags', '--stdin', '--not', ...args], input: loose.map(w => `${w.head}\n`).join('') }
  const graph = graphOf(await repo.git(['rev-list', '--parents', '--timestamp', ...unpushed.revs], { input: unpushed.input }))
  if (!onRemotes.length && graph.size) return unusable.length ? { state: 'cannot-tell', remotes: unusable } : { state: 'no-record', remotes: usable, commits: graph.size }

  const tipOf = oid => {
    const branches = heads.filter(h => h.oid === oid), { outside, ...own } = graph.walk(oid)
    return {
      oid, ...own, outside, branches: branches.map(h => h.name), worktrees: loose.filter(w => w.head === oid).map(w => w.path), tags: tags.filter(x => x.oid === oid).map(x => x.name),
      isGone: branches.length > 0 && branches.every(h => h.upstream !== '' && !all.has(h.upstream)), missing: 1, verdict: 'not-compared',
    }
  }
  const named = [...new Set([...heads.map(h => h.oid), ...loose.map(w => w.head)])].filter(graph.has), reached = graph.below(named)
  const isTip = new Set(graph.tips(named)), own = named.map(tipOf), onlyTagged = [...new Set(tags.map(x => x.oid))].filter(oid => graph.has(oid) && !reached.has(oid)).map(tipOf)
  const tips = own.filter(tip => isTip.has(tip.oid)), lower = own.filter(tip => !isTip.has(tip.oid))
  const { isLate, hasNoPlace, dropped } = await compare(ctx, { tips, lower, tags: onlyTagged }, { graph, unpushed, args, onRemotes, holding })
  const said = [...tips, ...dropped]
  for (const tip of [...said, ...onlyTagged]) if (tip.verdict !== 'there' && ctx.now - tip.oldest < OLD) tip.verdict = 'young'
  const once = make => { let made; return oid => (made ??= graph.below(make().map(tip => tip.oid))).has(oid) }
  const mayBeLost = once(() => said.filter(tip => tip.verdict !== 'there')), isOpen = once(() => said.filter(tip => ['open', 'young'].includes(tip.verdict)))
  return { state: 'known', tips: said, tags: onlyTagged, isLate, hasNoPlace, unusable, mayBeLost, isUnsure: oid => mayBeLost(oid) && !isOpen(oid) }
}

// {heads: [{oid, name, upstream}], tags: [{oid, name}], onRemotes: [{oid, ref}], all: Set of ref}, names as latin1.
// Not %(upstream:track), which counts commits for each branch.
async function readRefs({ git }, holding) {
  const out = await git(['for-each-ref', '--format=%(objectname)%00%(refname)%00%(upstream)%00%(*objectname)%00%(*objecttype)', 'refs/heads', 'refs/remotes', 'refs/tags'], { buffer: true })
  const refs = out.toString('latin1').split('\n').filter(Boolean).map(line => line.split('\0')).map(([oid, ref, upstream, inTag, type]) => ({ oid: inTag || oid, ref, upstream, isNested: type === 'tag' }))
  // Before 2.45 git looks into a tag, but not into a tag in that one.
  const nested = refs.filter(r => r.isNested), found = nested.length ? (await git(['cat-file', '--batch-check'], { input: nested.map(r => `${r.oid}^{commit}\n`).join('') })).split('\n') : []
  nested.forEach((r, i) => { r.oid = /^([0-9a-f]+) commit /.exec(found[i])?.[1] ?? r.oid })
  const prefixes = holding.map(r => Buffer.from(r.refs).toString('latin1'))
  const below = prefix => refs.filter(r => r.ref.startsWith(prefix)).map(({ oid, ref, upstream }) => ({ oid, upstream, name: ref.slice(prefix.length) }))
  return { heads: below('refs/heads/'), tags: below('refs/tags/'), onRemotes: refs.filter(r => prefixes.some(prefix => r.ref.startsWith(prefix))), all: new Set(refs.map(r => r.ref)) }
}

// ---------------------------------------------------------------- is the work there all the same?

// Sets the verdict and `missing` of tips, tags and those of lower that hold something of their own:
// {isLate, dropped: those of lower}.
async function compare(ctx, { tips, lower, tags }, { graph, unpushed, args, onRemotes, holding }) {
  const old = [...tips, ...tags].filter(tip => ctx.now - tip.oldest >= OLD)
  if (!old.length) return { isLate: false, dropped: [] }
  let isLate = false, hasNoPlace = false
  const git = (list, opts) => ctx.repo.git(list, { ...opts, timeoutMs: ctx.left() - RESERVE_MS })
  // What cannot be read, or not in time, stays 'not-compared'.
  const attempt = async work => { try { await work(); return true } catch (e) { if (e?.code === 'TIMEOUT') isLate = true; else if (typeof e?.code !== 'number' && e?.code !== 'SIGNAL') throw e; return false } }

  const commits = new Map(), keep = commit => { commits.set(commit.oid, commit) }
  const isRead = await attempt(() => changesOf(git, unpushed.revs, keep, { input: unpushed.input }))
  // One damaged branch ends the call for all: then each one alone.
  if (!isRead && !isLate) await Promise.all(newestFirst(old).slice(0, MAX_COMPARED).map(tip => attempt(() => changesOf(git, [tip.oid, '--not', ...args], keep))))
  const known = []
  for (const tip of [...old, ...lower]) {
    const files = new Set()
    let isWhole = true
    graph.walk(tip.oid, oid => {
      const commit = commits.get(oid)
      if (!commit) isWhole = false
      else for (const { file } of commit.files) files.add(file)
    })
    if (isWhole) known.push({ tip, tree: commits.get(tip.oid).tree, files: [...files] })
  }
  if (!known.length || !await attempt(async () => { const all = await versionsAt(git, known); known.forEach((x, i) => { x.versions = all[i] }) })) return { isLate, dropped: [] }

  // Since when each version is on a remote, as far back as the work of the oldest one began.
  const read = known.filter(x => x.versions), seen = new Map(), paths = new Map(), contents = new Set(), isLower = new Set(lower.map(tip => tip.oid))
  const wanted = new Set(read.flatMap(x => [...x.versions].map(([file, version]) => keyOf(file, version)))), wantedContents = new Set(read.flatMap(x => [...x.versions.values()].map(v => v.oid)))
  let isWhole = true
  if (wanted.size) {
    const from = Math.floor((Math.min(...read.map(({ tip }) => tip.oldest)) - DAY) / 1000)
    if (lower.length) for (const { files } of commits.values()) for (const v of files) wanted.add(keyOf(v.file, v))
    for (const { tip, files } of read) if (isLower.has(tip.oid)) for (const file of files) paths.set(file, [])
    // What was read until the time was over counts too, and the newest comes first.
    isWhole = await attempt(() => changesOf(git, [`--since=@${from}`, ...args], ({ at, files }) => {
      for (const version of files) {
        const key = keyOf(version.file, version)
        if (wanted.has(key)) seen.set(key, Math.min(at, seen.get(key) ?? Infinity))
        if (wantedContents.has(version.oid)) contents.add(version.oid)
        paths.get(version.file)?.push({ oid: version.oid, at })
      }
    }))
  }
  const left = [], byTip = new Map(read.map(x => [x.tip, x]))
  for (const x of read) {
    const { tip, versions } = x
    x.lacking = [...versions].filter(([file, version]) => !seen.has(keyOf(file, version)))
    tip.missing = versions.size ? x.lacking.length / versions.size : 0
    if (!x.lacking.length) tip.verdict = 'there'
    else if (!isLower.has(tip.oid)) left.push(x)
  }
  const settle = settler(ctx, { git, attempt, onRemotes, holding, isWhole, onNoPlace: () => { hasNoPlace = true } })
  await settle(left)

  // Below a tip that is there: did that one build on its work, or drop a part?
  const above = new Map(), covered = graph.below(tips.filter(tip => tip.verdict !== 'there').map(tip => tip.oid))
  for (const tip of tips) if (tip.verdict === 'there') graph.walk(tip.oid, oid => { if (isLower.has(oid)) above.set(oid, [...(above.get(oid) ?? []), tip.oid]) })
  const doubtful = lower.filter(tip => !covered.has(tip.oid) && tip.verdict !== 'there')
  const below = doubtful.filter(tip => byTip.has(tip)).map(tip => ({ ...byTip.get(tip), uppers: above.get(tip.oid) }))
  for (const x of below) x.lacking = x.lacking.filter(([, { oid }]) => !contents.has(oid))
  const reader = {
    versions: wants => versionsAt(git, wants),
    texts: (oids, take) => readBlobs(ctx.repo.top, oids, take, { deadline: Date.now() + ctx.left() - RESERVE_MS, env: ctx.env }),
    checkTime: () => { if (ctx.left() <= RESERVE_MS) throw Object.assign(new Error('the time is over'), { code: 'TIMEOUT' }) },
  }
  let files = null
  if (isWhole) await attempt(async () => { files = await droppedFiles(below, { graph, commits, remote: { seen, paths } }, reader) })
  for (const { tip } of below) { const { gone = [], unread = [] } = files?.get(tip) ?? {}; if (files && !gone.length && !unread.length) tip.verdict = 'there'; else tip.dropped = gone }
  const dropped = doubtful.filter(tip => tip.verdict !== 'there')
  await settle(dropped.filter(tip => byTip.has(tip)).map(tip => byTip.get(tip)))
  // Nothing of it is surely gone, but a file could not be read to see that.
  for (const tip of dropped) if (tip.verdict === 'open' && files?.get(tip) && !tip.dropped.length) tip.verdict = 'not-compared'
  return { isLate, hasNoPlace, dropped: dropped.filter(tip => tip.verdict !== 'there') }
}

const newestFirst = tips => [...tips].sort((a, b) => b.newest - a.newest || (a.oid < b.oid ? -1 : 1))

// settle(list) sets the verdict of each {tip, lacking} by the questions 3 and 4, for all calls together
// MAX_COMPARED times. isWhole: every version on the remotes was read, so that what is lacking is lacking.
function settler(ctx, { git, attempt, onRemotes, holding, isWhole, onNoPlace }) {
  const baseOf = basesOf(git, onRemotes, holding)
  let free = MAX_COMPARED
  return async list => {
    // cherry may leave submodules out of a change, as the project's .gitmodules asks. Without a commit of
    // a remote to begin at there is nothing to compare. A tag gets no more than the cheap questions.
    const isAnswered = ({ tip, lacking }) => !tip.outside.length || lacking.some(([, { mode }]) => mode === SUBMODULE) || !(tip.branches.length || tip.worktrees.length)
    if (isWhole) for (const x of list) if (isAnswered(x)) x.tip.verdict = 'open'
    const next = newestFirst(list.filter(x => !isAnswered(x) && x.tip.verdict === 'not-compared').map(x => x.tip)).slice(0, free)
    free -= next.length
    if (!next.length) return
    await withTempFolder(async objects => {
      const vars = { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate(path.join(ctx.repo.common, 'objects')) }
      // cherry leaves merge commits out, and one may hold a resolution made by hand: hence the number.
      const isThere = async (base, tip, from, commits) => {
        const answer = (await git(['cherry', base, tip, from], { vars })).split('\n').filter(Boolean)
        return answer.length === commits && answer.every(line => line.startsWith('- '))
      }
      await Promise.all(next.map(tip => attempt(async () => {
        const { oid, outside, commits } = tip, base = await baseOf(outside)
        if (base) {
          if (outside.length === 1 && await isThere(base, oid, outside[0], commits)) { tip.verdict = 'there'; return }
          // Where main was merged into the branch, the last common commit is the one to begin at.
          const common = outside.length === 1 ? outside : (await git(['merge-base', '--all', base, oid])).split('\n').filter(Boolean)
          if (common.length === 1 && (commits > 1 || outside.length > 1)) {
            const squashed = await git(['commit-tree', `${oid}^{tree}`, '-p', common[0], '-m', 'all of it'], { vars: { ...vars, ...NOBODY } })
            if (await isThere(base, squashed, common[0], 1)) { tip.verdict = 'there'; return }
          }
        }
        tip.verdict = 'open'
      })))
    }, { roots: ctx.repo.roots }).catch(e => { if (e?.code !== 'NO_TEMP') throw e; onNoPlace() })
  }
}

// The entries of this variable are parted by colons, and one that starts with a quote is unquoted.
const alternate = folder => `"${folder.replace(/[\\"]/g, '\\$&')}"`

// outside -> Promise of the commit of one remote branch that contains one of these commits, or null: the
// default branch, else one with a usual name, else the newest.
function basesOf(git, onRemotes, holding) {
  const known = new Map(), byRef = new Map(onRemotes.map(r => [r.ref, r.oid]))
  const first = [...holding].sort((a, b) => Number(b.name === 'origin') - Number(a.name === 'origin'))
  const usual = [...new Set(['HEAD', 'main', 'master', 'develop'].flatMap(name => first.map(r => byRef.get(`${Buffer.from(r.refs).toString('latin1')}${name}`) ?? []).flat()))]
  const once = (key, make) => { if (!known.has(key)) known.set(key, make()); return known.get(key) }
  const isIn = (oid, base) => once(`${oid} ${base}`, () => git(['merge-base', '--is-ancestor', oid, base]).then(() => true, e => { if (e.code === 1) return false; throw e }))
  return async outside => {
    for (const base of usual) for (const oid of outside) if (await isIn(oid, base)) return base
    return (await once(outside[0], () => git(['for-each-ref', `--contains=${outside[0]}`, '--sort=-committerdate', '--count=1', '--format=%(objectname)', ...holding.map(r => r.refs)]))) || null
  }
}
