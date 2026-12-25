// scripts/lib/doctor/checks/work-worktrees.mjs
// The check `worktrees`: records of worktrees whose folder is gone, and linked worktrees that look left
// over. It proposes to remove something, so whatever could be lost with it keeps a worktree off the list.
import { isInside } from '../exec.mjs'
import { finding } from '../finding.mjs'
import { listInside, readInside, statInside } from '../read.mjs'
import { count, DAY, days, placeOf, QUICK, quoted, some } from './work-common.mjs'
import { recordOf, statusOf } from './work-files.mjs'
import { unpushedWork } from './work-unpushed.mjs'

const IDLE = 14 * DAY
const LSOF_MS = 2000
const MAX_NAMED = 5
const UNDERWAY = /^(?:rebase-merge|rebase-apply|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|sequencer)$/

const DEAD = { wt: null, name: 'dead' }

export const worktrees = {
  ...QUICK, id: 'worktrees',
  async run(ctx) {
    const { repo } = ctx, main = repo.worktrees.find(w => w.main)?.path ?? repo.common
    // What is left over depends on which one is scanned, because that one is in use.
    const LEFT = { wt: repo.worktrees.find(w => w.path === repo.top).id, name: 'left-over' }
    const linked = repo.worktrees.filter(w => !w.main && w.path !== repo.top)
    const dead = await deadOnes(ctx, linked.filter(w => w.prunable), main)
    const left = await leftOver(ctx, linked.filter(w => !w.prunable), main, LEFT)
    return { targets: [DEAD, LEFT], done: [{ target: DEAD, findings: dead }, { target: LEFT, findings: left }] }
  },
}

// Would a commit be lost with this worktree? One on a branch stays with the branch, but as long as it is
// not on a remote the worktree is no leftover.
async function holdsCommits(ctx, { head, detached }) {
  if (!head) return false
  const work = await unpushedWork(ctx)
  if (work.state === 'known') return work.mayBeLost(head)
  return detached && await ctx.repo.git(['rev-list', '--max-count=1', head, '--not', '--branches', '--']) !== ''
}

// ---------------------------------------------------------------- dead records

async function deadOnes(ctx, records, main) {
  const plain = [], taken = [], holding = []
  for (const w of records) {
    if (w.locked) continue // somebody said that it comes back
    const volume = w.path.match(/^\/Volumes\/([^/]+)\//)?.[1]
    if (statInside(w.path, '.git')) taken.push(w)
    else if (volume && !statInside('/Volumes', volume)) holding.push({ w, how: 'connect the disk of' })
    else if (w.detached && await holdsCommits(ctx, w)) holding.push({ w, how: 'make a branch for the commits of' })
    else plain.push(w)
  }
  const all = [...plain, ...taken]
  if (!all.length) return []
  const list = some_ => some(some_.map(w => placeOf(ctx, w.path))), where = quoted(main)
  const gone = plain.length ? `${count(plain.length, 'worktree record points', 'worktree records point')} to ${plain.length === 1 ? 'a folder that is' : 'folders that are'} gone: ${list(plain)}` : ''
  const other = taken.length ? `${count(taken.length, 'worktree record names', 'worktree records name')} a folder that another repository uses now: ${list(taken)}` : ''
  const steps = !plain.length ? 'delete these records in the folder worktrees of the git folder by hand; git worktree prune leaves them'
    : holding.length ? `first ${holding[0].how} ${list(holding.filter(h => h.how === holding[0].how).map(h => h.w))}, because git worktree prune removes all dead records at once, that one too`
      : 'after your yes, remove the records with git worktree prune; it deletes no file of yours'
  return [finding({
    check: 'worktrees', group: 'work', rule: 'dead', target: DEAD, evidence: all.map(w => ctx.hash(`worktree ${w.path}`)), count: all.length, cls: 'convenient', fix: 'prune-worktrees',
    text: [gone, other].filter(Boolean).join('; '), fixFacts: { steps, ...(plain.length && !holding.length && where && { command: `git -C ${where} worktree prune` }) },
  })]
}

// ---------------------------------------------------------------- left over

async function leftOver(ctx, linked, main, target) {
  const orca = orcaFolders(ctx), found = []
  const idle = linked.filter(w => !w.path.includes('/.claude/worktrees/') && !isInside(w.path, orca)).map(w => ({ w, idle: idleFor(ctx, w) })).filter(x => x.idle >= IDLE)
  await Promise.all(idle.map(async x => {
    let status
    try { status = await statusOf(ctx, x.w) } catch (e) {
      if (typeof e?.code !== 'number' && e?.code !== 'UNSAFE_CONFIG') throw e
      return // unreadable, and `uncommitted` says so
    }
    if (status.isClean && !await holdsCommits(ctx, x.w)) found.push(x)
  }))
  if (!found.length) return []
  const inUse = await foldersInUse(ctx)
  const all = found.sort((a, b) => b.idle - a.idle || (a.w.path < b.w.path ? -1 : 1))
    .map(x => ({ ...x, label: x.w.locked ? 'locked' : inUse?.some(folder => `${folder}/`.startsWith(`${x.w.path}/`)) ? 'in use' : '' }))
  const free = all.filter(x => !x.label)
  if (!free.length) return []
  const each = [...free, ...all.filter(x => x.label)].map(x => `${placeOf(ctx, x.w.path)} (${[days(x.idle), x.label].filter(Boolean).join(', ')})`)
  const [where, path] = [quoted(main), quoted(free[0].w.path)]
  const remove = `after your yes, remove ${free.length === 1 ? 'it' : 'those without a label'} with git worktree remove; ignored files in ${free.length === 1 ? 'it' : 'them'}, such as .env, go too`
  return [finding({
    check: 'worktrees', group: 'work', rule: 'left-over', target, evidence: free.map(x => ctx.hash(`worktree ${x.w.path}`)), count: free.length, cls: 'convenient', fix: 'prune-worktrees',
    text: `${count(all.length, 'linked worktree looks', 'linked worktrees look')} left over, clean, with nothing unpushed and not touched for 14 days or more${inUse ? '' : ' (not known whether in use)'}: ${some(each, { max: MAX_NAMED })}`,
    fixFacts: {
      steps: inUse ? remove : `look first whether a program still works there; ${remove}`,
      ...(inUse && free.length === 1 && where && path && { command: `git -C ${where} worktree remove ${path}` }),
    },
  })]
}

// Since when HEAD and its log are untouched; 0 when that cannot be read or something is underway.
function idleFor({ repo, now }, w) {
  const record = recordOf(repo, w.path), inside = record && listInside(repo.common, record).names
  if (!inside || inside.some(name => UNDERWAY.test(name))) return 0
  const head = statInside(repo.common, `${record}HEAD`), log = statInside(repo.common, `${record}logs/HEAD`)
  if (typeof head?.mtimeMs !== 'number' || log?.mtimeMs === null) return 0
  return now - Math.max(head.mtimeMs, log?.mtimeMs ?? 0)
}

// The working folders of this user's processes, or null when nobody can say.
async function foldersInUse(ctx) {
  const { stdout, timedOut, missing } = await ctx.tool('lsof', ['-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn'], { timeoutMs: LSOF_MS })
  // It can end with an error and still have a list. A whole one has this process in it.
  const lines = stdout.split('\n')
  if (missing || timedOut || !lines.includes(`p${process.pid}`)) return null
  return lines.filter(line => line.startsWith('n')).map(line => unescaped(line.slice(1)))
}

// lsof writes what it takes for not printable as \xe1, a backslash as \\.
const unescaped = text => Buffer.from(Buffer.from(text).toString('latin1').replace(/\\(?:x([0-9a-f]{2})|(\\))/g, (_, hex) => (hex ? String.fromCharCode(Number.parseInt(hex, 16)) : '\\')), 'latin1').toString('utf8')

// Where Orca keeps its worktrees: the usual folder, and what a profile of it names. Its database is newer
// than this file, but is its own business.
function orcaFolders({ home, env }) {
  const folders = [`${home}/orca/workspaces`]
  for (const base of ['Library/Application Support/orca/profiles', ...(env.XDG_CONFIG_HOME ? [] : ['.config/orca/profiles'])]) {
    for (const profile of listInside(home, base).names ?? []) {
      const file = readInside(home, `${base}/${profile}/orca-data.json`, { max: 16 * 1024 * 1024 })
      if (!file.ok) continue
      try {
        const named = JSON.parse(file.text)?.settings?.workspaceDir
        if (typeof named === 'string' && named.startsWith('/')) folders.push(named)
      } catch { /* not ours to repair */ }
    }
  }
  return folders
}
