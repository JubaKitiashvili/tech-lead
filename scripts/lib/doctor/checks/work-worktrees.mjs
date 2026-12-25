// scripts/lib/doctor/checks/work-worktrees.mjs
// The check `worktrees`: records of worktrees whose folder is gone, and linked worktrees that look left
// over. It proposes to remove something, so what is changed or not pushed there keeps a worktree off the list, and
// what else would go with it is said, without a command.
import path from 'node:path'
import { isInside } from '../exec.mjs'
import { finding } from '../finding.mjs'
import { listInside, readInside, statInside } from '../read.mjs'
import { byNul, count, DAY, days, fileNamed, named, placeOf, QUICK, quoted, remotesOf, some, textOf } from './work-common.mjs'
import { AUTOSTASH, recordOf, statusOf } from './work-files.mjs'
import { unpushedWork } from './work-unpushed.mjs'

const IDLE = 14 * DAY
const LSOF_MS = 2000
const MAX_NAMED = 5
const MAX_TEXT = 500 // letters: a longer text would lose its end
const MAX_LOG = 16 * 1024 * 1024
const UNDERWAY = /^(?:rebase-merge|rebase-apply|MERGE_HEAD|MERGE_AUTOSTASH|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|sequencer)$/
// What an install, a build or a run makes again, when git ignores it. A shorter list than that of what is no work of
// one's own in work-files.mjs: notes and settings of a tool are left out there, but nothing brings them back.
// These names nobody gives to work of one's own, so all below them counts.
const MADE_AGAIN = new RegExp(`(?:^|/)(?:${[
  'node_modules', '\\.venv', '\\.tox', '\\.nox', '__pycache__', '[^/]*\\.py[co]', // packages and what an interpreter keeps
  '\\.cache', '\\.[a-z]+[_-]?cache', '\\.turbo', '\\.gradle', '\\.expo', '\\.DS_Store', '[^/]*\\.tsbuildinfo', // caches
].join('|')})(?:/|$)`)
// People use these for folders of their own too, with a file in them that git ignores. So they count only as a
// folder that git ignores as a whole.
const OUTPUT = /(?:^|\/)(?:dist|build|out|target|venv|\.next|\.nuxt|\.output|\.svelte-kit)\/$|^coverage\/$/

const DEAD = { wt: null, name: 'dead' }

export const worktrees = {
  ...QUICK, id: 'worktrees',
  async run(ctx) {
    const { repo } = ctx, main = repo.worktrees.find(w => w.main)?.path ?? repo.common
    // What is left over depends on which one is scanned, because that one is in use.
    const LEFT = { wt: repo.worktrees.find(w => w.path === repo.top).id, name: 'left-over' }
    const linked = repo.worktrees.filter(w => !w.main && w.path !== repo.top)
    const dead = await deadOnes(ctx, linked.filter(w => w.prunable), main)
    const { findings, isUnsure } = await leftOver(ctx, linked.filter(w => !w.prunable), main, LEFT)
    const left = { target: LEFT, findings }
    // One whose branch was not compared may be left over all the same: then an earlier line stays.
    return { targets: [DEAD, LEFT], done: [{ target: DEAD, findings: dead }, ...(isUnsure ? [] : [left])], partial: isUnsure && findings.length ? [left] : [] }
  },
}

// ---------------------------------------------------------------- what would go with a worktree

// Does its record hold commits that no branch and no remote reaches: a detached HEAD, what its own log of
// HEAD names, an edit that a rebase put aside? What the log of its branch names stays with the
// branch. True also when that cannot be told.
async function holdsCommits({ repo }, w, record) {
  const own = readInside(repo.common, `${record}logs/HEAD`, { max: MAX_LOG }), ofBranch = w.branch ? readInside(repo.common, `logs/refs/heads/${w.branch}`, { max: MAX_LOG }) : { text: '' }
  if (!own.ok && own.why !== 'missing') return true
  const aside = Object.keys(AUTOSTASH).map(name => readInside(repo.common, record + name).text ?? '')
  const ids = text => text?.match(/(?<![^\s])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![^\s])/g) ?? []
  const idsOfLog = text => ids(text?.replace(/^(\S+ \S+).*$/gm, '$1'))
  const mine = new Set([...(w.head ? [w.head] : []), ...idsOfLog(own.text), ...ids(aside.join('\n'))]), kept = new Set(idsOfLog(ofBranch.text))
  const all = [...new Set([...mine, ...kept])].filter(oid => !/^0+$/.test(oid))
  if (!all.length) return false
  // What git has thrown away already cannot get lost.
  const there = new Set((await repo.git(['cat-file', '--batch-check'], { input: `${all.join('\n')}\n` })).split('\n').map(line => line.split(' ')).filter(([, type]) => type === 'commit').map(([oid]) => oid))
  const input = [...[...mine].filter(oid => there.has(oid)), ...[...kept].filter(oid => there.has(oid)).map(oid => `^${oid}`)].map(line => `${line}\n`).join('')
  return await repo.git(['rev-list', '--max-count=1', '--stdin', '--not', '--branches', ...remotesOf(repo).args], { input }) !== ''
}

// The submodules whose git folder lies in the record: a commit made there may exist nowhere else.
const rescueOf = (record, name) => `in ${fileNamed(`${record}modules/${name}`, 50)} of the git folder, make a branch there and push it`
const modulesOf = ({ repo }, record) => listInside(repo.common, `${record}modules`).names ?? []

// ---------------------------------------------------------------- dead records

async function deadOnes(ctx, records, main) {
  const { repo } = ctx, plain = [], taken = [], away = [], holding = [], split = []
  // The folder is gone, so only the record itself says which one it belongs to.
  const recordAt = new Map((listInside(repo.common, 'worktrees').names ?? []).map(name => {
    const file = readInside(repo.common, `worktrees/${name}/gitdir`, { exact: true })
    return [file.ok ? path.dirname(path.resolve(repo.common, 'worktrees', name, file.text.replace(/\n$/, ''))) : name, `worktrees/${name}/`]
  }))
  for (const w of records) {
    if (w.locked) continue // somebody said that it comes back
    const volume = w.path.match(/^\/Volumes\/([^/]+)\//)?.[1], record = recordAt.get(w.path)
    if (volume && !statInside('/Volumes', volume)) { away.push(w); continue }
    if (record && modulesOf(ctx, record).length) split.push({ w, record, modules: modulesOf(ctx, record) })
    else if (!record || await holdsCommits(ctx, w, record)) holding.push(w)
    else if (statInside(w.path, '.git')) taken.push(w)
    else plain.push(w)
  }
  const all = [...plain, ...holding, ...split.map(x => x.w), ...taken]
  if (!all.length) return []
  const where = quoted(main), gone = [...plain, ...holding, ...split.map(x => x.w)], list = (some_, max) => some(some_.map(w => fileNamed(shortPlace(ctx, w), 40)), { max })
  const says = [
    gone.length && `${count(gone.length, 'worktree record points', 'worktree records point')} to ${gone.length === 1 ? 'a folder that is' : 'folders that are'} gone: ${list(gone)}`,
    holding.length && `${list(holding, 1)} ${holding.length === 1 ? 'holds' : 'hold'} commits that may be on no branch`,
    split.length && `${list(split.map(x => x.w), 1)} ${split.length === 1 ? 'holds' : 'hold'} the git data of a submodule (${some(split.flatMap(x => x.modules).map(name => named(name, 30)), { max: 1 })}), and a commit made there may exist nowhere else`,
    taken.length && `${count(taken.length, 'worktree record names', 'worktree records name')} a folder that another repository uses now: ${list(taken)}`,
  ]
  const first = some_ => fileNamed(shortPlace(ctx, some_[0]), 24)
  const before = [
    away.length && `connect the disk of ${first(away)}`, holding.length && `make a branch for the commits of ${first(holding)}`, split.length && `save the submodule commits ${rescueOf(split[0].record, split[0].modules[0])}, with git --work-tree=.`,
  ].filter(Boolean)
  const steps = [
    gone.length && 'if you moved the folder, run git worktree repair <new path> instead',
    gone.length && (before.length ? `else first ${before.join(', ')}, because git worktree prune removes all of them`
      : 'else, after your yes, remove the records with git worktree prune: a record and what was staged there are lost'),
    taken.length && `${gone.length ? 'prune leaves the records of folders that another repository uses' : 'git worktree prune leaves these records'}: delete them by hand in worktrees of the git folder`,
  ]
  return [finding({
    check: 'worktrees', group: 'work', rule: 'dead', target: DEAD, evidence: all.map(w => ctx.hash(`worktree ${w.path}`)), count: all.length, cls: 'convenient', fix: 'prune-worktrees',
    text: says.filter(Boolean).join('; '), fixFacts: { steps: steps.filter(Boolean).join('; '), ...(plain.length && !before.length && where && { command: `git -C ${where} worktree prune` }) },
  })]
}

const shortPlace = ({ home }, { path: folder }) => (folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder)

// ---------------------------------------------------------------- left over

// {findings, isUnsure}
async function leftOver(ctx, linked, main, target) {
  const orca = orcaFolders(ctx), found = []
  let isUnsure = false
  const idle = linked.filter(w => !w.path.includes('/.claude/worktrees/') && !isInside(w.path, orca)).map(w => ({ w, idle: idleFor(ctx, w) })).filter(x => x.idle >= IDLE)
  await Promise.all(idle.map(async x => {
    let status
    try { status = await statusOf(ctx, x.w) } catch (e) {
      if (typeof e?.code !== 'number' && e?.code !== 'UNSAFE_CONFIG') throw e
      isUnsure = true // unreadable, and `uncommitted` says so
      return
    }
    if (!status.isClean) return
    const { w } = x, work = await unpushedWork(ctx), record = recordOf(ctx.repo, w.path)
    if (work.state === 'known' && w.head && work.mayBeLost(w.head)) { isUnsure ||= work.isUnsure(w.head); return }
    const [commits, ignored] = await Promise.all([holdsCommits(ctx, w, record), ignoredIn(ctx, w)])
    found.push({ ...x, record, isKnown: work.state === 'known' || !w.head, commits, ignored, modules: modulesOf(ctx, record) })
  }))
  if (!found.length) return { findings: [], isUnsure }
  const inUse = await foldersInUse(ctx)
  const all = found.sort((a, b) => b.idle - a.idle || (a.w.path < b.w.path ? -1 : 1))
    .map(x => ({ ...x, label: x.w.locked ? 'locked' : inUse?.some(folder => `${folder}/`.startsWith(`${x.w.path}/`)) ? 'in use' : '' }))
  const free = all.filter(x => !x.label)
  return { findings: free.length ? [leftOverFinding(ctx, { free, all, inUse, main, target })] : [], isUnsure }
}

function leftOverFinding(ctx, { free, all, inUse, main, target }) {
  const kept = x => x.commits || x.modules.length > 0 || x.ignored.length > 0
  const said = x => [
    days(x.idle), x.commits && 'commits on no branch', x.modules.length && `submodule ${named(x.modules[0], 20)}`,
    x.ignored.length && `ignored files that go with it: ${some(x.ignored.map(file => fileNamed(textOf(file), 30)))}`,
  ].filter(Boolean).join(', ')
  const labels = ['in use', 'locked'].map(label => [label, all.filter(x => x.label === label).length]).filter(([, n]) => n)
  const textOfThem = (shown, max) => {
    const away = shown.filter(x => !x.isKnown && !x.commits)
    return [
      `${count(free.length, 'linked worktree looks', 'linked worktrees look')} left over, clean${free.every(x => x.isKnown && !x.commits) ? ', with nothing unpushed' : ''} and not touched for 14 days or more${inUse ? '' : ' (not known whether in use)'}: ${some(shown.map(x => `${placeOf(ctx, x.w.path, max)} (${said(x)})`), { max: MAX_NAMED, of: free.length })}`,
      labels.length > 0 && `${labels.map(([label, n], i) => `${n}${i ? '' : ' more'} ${n === 1 ? 'is' : 'are'} ${label}`).join(' and ')}: leave ${all.length - free.length === 1 ? 'that one' : 'those'}`,
      away.length === 1 && `${shown.length === 1 ? 'its commits' : `the commits of ${placeOf(ctx, away[0].w.path, max)}`} stay on ${away[0].w.branch ? `the branch ${named(away[0].w.branch, 40)}` : 'a branch'}, which is not known to be on a remote`,
      away.length > 1 && 'their commits stay on their branches, which are not known to be on a remote',
    ].filter(Boolean).join('; ')
  }
  // As many as the text has room for, and the last one with a shorter name. The step is about those that are
  // named here, and no other.
  const ranked = [...free.filter(x => !kept(x)), ...free.filter(kept)].slice(0, MAX_NAMED)
  const tries = [...ranked.map((_, i) => [ranked.slice(0, ranked.length - i), undefined]), [ranked.slice(0, 1), 40], [ranked.slice(0, 1), 24]]
  const [shown, max] = tries.find(([some_, max]) => textOfThem(some_, max).length <= MAX_TEXT) ?? tries.at(-1), text = textOfThem(shown, max)
  const clear = shown.filter(x => !kept(x)), split = shown.find(x => x.modules.length)
  const first = [
    !inUse && 'look whether a program still works there', shown.some(x => x.commits) && 'make a branch for the commits that are on none (git log -g in that folder names them)',
    split && `save the submodule commits ${rescueOf(split.record, split.modules[0])}`, shown.some(x => x.ignored.length) && 'copy the ignored files that you still need, because they go too',
  ].filter(Boolean)
  const [where, folder] = [quoted(main), quoted(shown[0].w.path)], what = shown.length === 1 ? 'it' : 'the ones named here'
  return finding({
    check: 'worktrees', group: 'work', rule: 'left-over', target, evidence: shown.map(x => ctx.hash(`worktree ${x.w.path}`)), count: free.length, cls: 'convenient', fix: 'prune-worktrees', text,
    fixFacts: {
      steps: `${first.length ? `first ${first.join('; ')}; then, ` : ''}after your yes, remove ${what} with git worktree remove`,
      ...(inUse && shown.length === 1 && clear.length === 1 && where && folder && { command: `git -C ${where} worktree remove ${folder}` }),
    },
  })
}

// What git ignores there and nothing makes again: it exists nowhere else, and goes with the folder.
async function ignoredIn({ repo }, w) {
  const files = [], folders = new Set()
  await repo.gitIn(w.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
    onStdout: byNul(file => {
      // A folder that git does not ignore itself, but that holds nothing else, is in the list too, beside what is in
      // it. Of one that git ignores itself nothing more is listed.
      for (let end = file.lastIndexOf('/', file.length - 2); end > 0; end = file.lastIndexOf('/', end - 1)) folders.add(file.slice(0, end + 1))
      if (!MADE_AGAIN.test(file)) files.push(file)
    }),
  })
  return files.filter(file => !folders.has(file) && !OUTPUT.test(file))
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
