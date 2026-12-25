// scripts/lib/doctor/checks/work-unpushed.mjs
// Which commits are on no remote, and whether their work is there all the same, because it was merged
// by squash or rebase. "On a remote" is always as far as this clone knows: nothing is fetched.
//
// unpushedWork(ctx) -> Promise<Work>, made once per scan:
//   {state: 'no-remote'}                 no remote outside this Mac
//   {state: 'cannot-tell', remotes}      none of them has refs that prove something
//   {state: 'no-record', remotes, commits}   this clone has never seen a branch of them
//   {state: 'known', tips, isLate, mayBeLost(oid), unusable}
// Tip = {oid, branches: [latin1], worktrees: [path], commits, oldest, newest (milliseconds), isGone, verdict,
//   missing}: a commit that no other unpushed commit builds on.
//   verdict   'young' (the oldest commit is under 7 days old), 'there' (its work is on a remote), 'open',
//             'not-compared': over the limit, out of time or unreadable. Never taken for 'there'
//   isGone    every branch on it follows a branch that is gone on the remote
//   missing   the share of its files whose version is on no remote, 0 to 1
// isLate: some were not compared because the time was over.
// mayBeLost(oid): it belongs to a tip that is not 'there'. unusable: remotes that prove nothing.
//
// One rev-list for all branches and a walk in memory: one call per branch took half a minute in a
// repository with 800 of them.
import path from 'node:path'
import { withTempFolder } from '../exec.mjs'
import { byNul, DAY, OLD, rawLog, remotesOf, shared } from './work-common.mjs'

const MAX_COMPARED = 25
const RESERVE_MS = 1000 // of the check's time, to report what was compared
const RAW = ['--raw', '-z', '-c', '--no-renames', '--no-abbrev', '--ignore-submodules=none', '--format=']
const SUBMODULE = '160000'
const NOBODY = {
  GIT_AUTHOR_NAME: 'doctor', GIT_AUTHOR_EMAIL: 'doctor@localhost', GIT_AUTHOR_DATE: '1000000000 +0000',
  GIT_COMMITTER_NAME: 'doctor', GIT_COMMITTER_EMAIL: 'doctor@localhost', GIT_COMMITTER_DATE: '1000000000 +0000',
}

export const unpushedWork = ctx => shared(ctx, 'unpushed', () => look(ctx))

async function look(ctx) {
  const { repo } = ctx, { offsite, usable, unusable, args } = remotesOf(repo)
  if (!offsite.length) return { state: 'no-remote' }
  const { heads, onRemotes, all } = await readRefs(repo, usable)
  const loose = repo.worktrees.filter(w => w.detached && w.head)
  if (!usable.length && (heads.length || loose.length)) return { state: 'cannot-tell', remotes: unusable }
  const unpushed = await repo.git(['rev-list', '--parents', '--timestamp', '--branches', '--stdin', '--not', ...args], { input: loose.map(w => `${w.head}\n`).join('') })
  const graph = graphOf(unpushed)
  if (!onRemotes.length && graph.size) return unusable.length ? { state: 'cannot-tell', remotes: unusable } : { state: 'no-record', remotes: usable, commits: graph.size }

  const tips = graph.tips().map(oid => {
    const branches = heads.filter(h => h.oid === oid)
    return {
      oid, ...graph.walk(oid), branches: branches.map(h => h.name), worktrees: loose.filter(w => w.head === oid).map(w => w.path),
      isGone: branches.length > 0 && branches.every(h => h.upstream !== '' && !all.has(h.upstream)), missing: 1,
    }
  })
  for (const tip of tips) tip.verdict = ctx.now - tip.oldest < OLD ? 'young' : 'not-compared'
  // The newest first: they are the ones that matter most when not all can be compared.
  tips.sort((a, b) => b.newest - a.newest || (a.oid < b.oid ? -1 : 1))
  const isLate = await compare(ctx, tips.filter(tip => tip.verdict !== 'young').slice(0, MAX_COMPARED), { args, onRemotes, usable })
  let lost
  return { state: 'known', tips, isLate, unusable, mayBeLost: oid => (lost ??= graph.below(tips.filter(tip => tip.verdict !== 'there').map(tip => tip.oid))).has(oid) }
}

// {heads: [{oid, name, upstream}], onRemotes: [{oid, ref}], all: Set of ref}, names as latin1. Not
// %(upstream:track), which counts commits for each branch.
async function readRefs({ git }, usable) {
  const out = await git(['for-each-ref', '--format=%(objectname)%00%(refname)%00%(upstream)', 'refs/heads', 'refs/remotes'], { buffer: true })
  const refs = out.toString('latin1').split('\n').filter(Boolean).map(line => line.split('\0')).map(([oid, ref, upstream]) => ({ oid, ref, upstream }))
  const prefixes = usable.map(r => Buffer.from(r.refs).toString('latin1'))
  return {
    heads: refs.filter(r => r.ref.startsWith('refs/heads/')).map(({ oid, ref, upstream }) => ({ oid, upstream, name: ref.slice('refs/heads/'.length) })),
    onRemotes: refs.filter(r => prefixes.some(prefix => r.ref.startsWith(prefix))),
    all: new Set(refs.map(r => r.ref)),
  }
}

// ---------------------------------------------------------------- the commits in memory

function graphOf(text) {
  const at = new Map(), ids = [], times = [], parents = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    const [time, oid, ...above] = line.split(' ')
    at.set(oid, ids.length)
    ids.push(oid); times.push(Number(time) * 1000); parents.push(above)
  }
  // Numbers for the parents inside, so that walking the same commits for hundreds of tips is cheap.
  const inside = parents.map(list => list.flatMap(oid => at.get(oid) ?? []))
  const seen = new Int32Array(ids.length).fill(-1)
  const walk = (from, mark, visit) => {
    const stack = from.filter(i => i !== undefined)
    while (stack.length) {
      const i = stack.pop()
      if (seen[i] === mark) continue
      seen[i] = mark
      visit(i)
      stack.push(...inside[i])
    }
  }
  let walks = 0
  return {
    size: ids.length,
    tips() {
      const hasChild = new Uint8Array(ids.length)
      for (const list of inside) for (const i of list) hasChild[i] = 1
      return ids.filter((_, i) => !hasChild[i])
    },
    // {commits, oldest, newest, boundary}. boundary: the one commit outside that these build
    // on, or null when there is none or more than one.
    walk(oid) {
      let commits = 0, oldest = Infinity, newest = -Infinity
      const outside = new Set()
      walk([at.get(oid)], walks++, i => {
        commits++
        oldest = Math.min(oldest, times[i]); newest = Math.max(newest, times[i])
        if (inside[i].length < parents[i].length) for (const parent of parents[i]) if (!at.has(parent)) outside.add(parent)
      })
      return { commits, oldest, newest, boundary: outside.size === 1 ? [...outside][0] : null }
    },
    below(oids) {
      const found = new Set()
      walk(oids.map(oid => at.get(oid)), walks++, i => found.add(ids[i]))
      return found
    },
  }
}

// ---------------------------------------------------------------- is the work there all the same?

// Sets the verdict and `missing` of each tip that could be compared; true when the time was over
// before that. In this order, because the first ones are cheap and settle most.
async function compare(ctx, tips, { args, onRemotes, usable }) {
  if (!tips.length) return false
  let isLate = false
  const git = (list, opts) => ctx.repo.git(list, { ...opts, timeoutMs: ctx.left() - RESERVE_MS })
  // A tip that cannot be read, or not in time, stays 'not-compared'.
  const attempt = async work => { try { return await work() } catch (e) { if (e?.code === 'TIMEOUT') isLate = true; else if (typeof e?.code !== 'number' && e?.code !== 'SIGNAL') throw e; return null } }

  // 1. It changes no file: empty commits and merges without a hand-made resolution. A path that is
  // gone in the end is a deletion, or work that the branch itself took back.
  const pending = (await Promise.all(tips.map(tip => attempt(async () => {
    const paths = new Set()
    await git(['log', ...RAW, tip.oid, '--not', ...args, '--'], { onStdout: rawLog(file => { paths.add(file) }) })
    const wanted = new Map()
    if (paths.size) {
      await git(['ls-tree', '-z', '-r', tip.oid], {
        onStdout: byNul(entry => {
          const tab = entry.indexOf('\t'), file = entry.slice(tab + 1)
          if (paths.has(file)) { const [mode, , oid] = entry.slice(0, tab).split(' '); wanted.set(file, { oid, mode }) }
        }),
      })
    }
    if (wanted.size) return { tip, wanted }
    tip.verdict = 'there'
    return null
  })))).filter(Boolean)
  if (!pending.length) return isLate

  // 2. Each file as the tip has it was on a remote at some time since the work began.
  const versions = new Set(pending.flatMap(({ wanted }) => [...wanted].map(([file, { oid }]) => `${oid} ${file}`))), there = new Set()
  const from = Math.floor((Math.min(...pending.map(({ tip }) => tip.oldest)) - DAY) / 1000)
  const isRead = await attempt(async () => {
    await git(['log', ...RAW, `--since=@${from}`, ...args], { onStdout: rawLog((file, oid) => { if (versions.has(`${oid} ${file}`)) there.add(`${oid} ${file}`) }) })
    return true
  })
  if (!isRead) return isLate
  const left = pending.filter(({ tip, wanted }) => {
    const missing = [...wanted].filter(([file, { oid }]) => !there.has(`${oid} ${file}`))
    tip.missing = missing.length / wanted.size
    if (!missing.length) tip.verdict = 'there'
    // cherry may leave submodules out of a change, as the project's .gitmodules asks.
    else if (missing.some(([, { mode }]) => mode === SUBMODULE)) tip.verdict = 'open'
    return tip.verdict === 'not-compared'
  })
  if (!left.length) return isLate

  // 3. Each commit was rebased, or 4. all of them became one, on a remote that had moved on.
  const baseOf = basesOf(git, onRemotes, usable)
  await withTempFolder(async objects => {
    const vars = { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate(path.join(ctx.repo.common, 'objects')) }
    // cherry leaves merge commits out, and one may hold a resolution made by hand: hence the number.
    const isThere = async (base, tip, boundary, commits) => {
      const answer = (await git(['cherry', base, tip, boundary], { vars })).split('\n').filter(Boolean)
      return answer.length === commits && answer.every(line => line.startsWith('- '))
    }
    await Promise.all(left.map(({ tip }) => attempt(async () => {
      const { oid, boundary, commits } = tip
      const base = boundary && await baseOf(boundary)
      if (base) {
        if (await isThere(base, oid, boundary, commits)) { tip.verdict = 'there'; return }
        if (commits > 1) {
          const squashed = await git(['commit-tree', `${oid}^{tree}`, '-p', boundary, '-m', 'all of it'], { vars: { ...vars, ...NOBODY } })
          if (await isThere(base, squashed, boundary, 1)) { tip.verdict = 'there'; return }
        }
      }
      tip.verdict = 'open'
    })))
  })
  return isLate
}

// The entries of this variable are parted by colons, and one that starts with a quote is unquoted.
const alternate = folder => `"${folder.replace(/[\\"]/g, '\\$&')}"`

// boundary -> Promise of the commit of one remote branch that contains it, or null: the default
// branch, else one with a usual name, else the newest.
function basesOf(git, onRemotes, usable) {
  const known = new Map(), byRef = new Map(onRemotes.map(r => [r.ref, r.oid]))
  const first = [...usable].sort((a, b) => Number(b.name === 'origin') - Number(a.name === 'origin'))
  const usual = ['HEAD', 'main', 'master', 'develop'].flatMap(name => first.map(r => byRef.get(`${Buffer.from(r.refs).toString('latin1')}${name}`) ?? []).flat())
  const find = async boundary => {
    for (const oid of new Set(usual)) {
      const isIn = await git(['merge-base', '--is-ancestor', boundary, oid]).then(() => true, e => { if (e.code === 1) return false; throw e })
      if (isIn) return oid
    }
    return (await git(['for-each-ref', `--contains=${boundary}`, '--sort=-committerdate', '--count=1', '--format=%(objectname)', ...usable.map(r => r.refs)])) || null
  }
  return boundary => {
    if (!known.has(boundary)) known.set(boundary, find(boundary))
    return known.get(boundary)
  }
}
