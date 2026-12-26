// scripts/lib/doctor/checks/work-worktrees.mjs
// The check `worktrees`: records of worktrees whose folder is gone, and linked worktrees that look left
// over. For these it proposes to remove something, so what is changed or not pushed there keeps a worktree off the
// list, and what else would go with it is said, without a command.
import path from 'node:path'
import { isInside } from '../exec.mjs'
import { finding } from '../finding.mjs'
import { listInside, readInside, statInside } from '../read.mjs'
import { cleanSentence } from '../secrets.mjs'
import { byNul, count, DAY, days, fileNamed, isText, named, placeOf, QUICK, quoted, remotesOf, some, textOf } from './work-common.mjs'
import { AUTOSTASH, recordOf, statusOf } from './work-files.mjs'
import { unpushedWork } from './work-unpushed.mjs'

const IDLE = 14 * DAY
const LSOF_MS = 2000
const MAX_NAMED = 5
const MAX_TEXT = 500 // letters: a longer text would lose its end
const MAX_LOOKS = 500 // folders of submodules
const MAX_LOG = 16 * 1024 * 1024
const UNDERWAY = /^(?:rebase-merge|rebase-apply|MERGE_HEAD|MERGE_AUTOSTASH|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|sequencer)$/
// What an install, a build or a run makes again, when git ignores it. A shorter list than that of what is no work of
// one's own in work-files.mjs: notes and settings of a tool are left out there, but nothing brings them back.
// These names nobody gives to work of one's own, so all below them counts, and the files that are a cache.
const MADE_AGAIN = new RegExp(`(?:^|/)(?:${[
  'node_modules', '\\.venv', '\\.tox', '\\.nox', '__pycache__', '[^/]*\\.py[co]', // packages and what an interpreter keeps
  '\\.DS_Store', '[^/]*\\.tsbuildinfo',
].join('|')})(?:/|$)|(?:^|/)\\.[a-z]+[_-]?cache$`)
// People use these for folders of their own too, with a file in them that git ignores. So they count only as a
// folder that git ignores as a whole.
const OUTPUT = /(?:^|\/)(?:dist|build|out|target|venv|\.next|\.nuxt|\.output|\.svelte-kit|\.(?:[a-z]+[_-]?)?cache|\.turbo|\.gradle|\.expo)\/$|^coverage\/$/

const DEAD = { wt: null, name: 'dead' }

export const worktrees = {
  ...QUICK, id: 'worktrees',
  async run(ctx) {
    // Where the commands run. When core.worktree names a folder without this git folder in it, git would find another
    // repository from there, or none.
    const { repo } = ctx, main = repo.worktrees.find(w => w.main && !w.prunable)?.path ?? repo.common
    // What is left over depends on which one is scanned, because that one is in use.
    const LEFT = { wt: repo.worktrees.find(w => w.path === repo.top).id, name: 'left-over' }
    const linked = repo.worktrees.filter(w => !w.main && w.path !== repo.top)
    const dead = await deadOnes(ctx)
    const { findings, isUnsure } = await leftOver(ctx, linked.filter(w => !w.prunable), main, LEFT)
    return { targets: [DEAD, LEFT], done: [{ target: DEAD, findings: dead }, ...(isUnsure ? [] : [{ target: LEFT, findings }])] }
  },
}

// ---------------------------------------------------------------- what would go with a worktree

// What its record holds of commits that no branch, no tag and no remote reaches: [] for nothing, else the ids that it
// names (a detached HEAD, its own log of HEAD, ORIG_HEAD, an edit put aside), its own refs, and 'not known' when that
// cannot be told or something is underway: then other files name commits too. What the log of its branch names stays
// with the branch.
async function commitsIn({ repo }, { head, branch }, record) {
  const { names } = listInside(repo.common, record), read = file => readInside(repo.common, file, { max: MAX_LOG }), idsOfLog = text => text?.replace(/^(\S+ \S+).*$/gm, '$1').match(/(?<![^\s])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![^\s])/g) ?? []
  const own = ['logs/HEAD', 'ORIG_HEAD', ...Object.keys(AUTOSTASH)].map(file => read(record + file))
  const isKnown = names && !names.some(name => name === 'reftable' || UNDERWAY.test(name)) && own.every(file => file.ok || file.why === 'missing')
  const found = [...refsIn(repo, `${record}refs`), ...(isKnown ? [] : ['not known'])]
  const mine = new Set([...(head ? [head] : []), ...own.flatMap(file => idsOfLog(file.text))]), kept = new Set(branch ? idsOfLog(read(`logs/refs/heads/${branch}`).text) : [])
  const all = [...new Set([...mine, ...kept])].filter(oid => !/^0+$/.test(oid))
  if (!all.length) return found
  // What git has thrown away already cannot get lost.
  const there = new Set((await repo.git(['cat-file', '--batch-check'], { input: `${all.join('\n')}\n` })).split('\n').map(line => line.split(' ')).filter(([, type]) => type === 'commit').map(([oid]) => oid))
  const ids = [...mine].filter(oid => there.has(oid)), input = [...ids, ...[...kept].filter(oid => there.has(oid)).map(oid => `^${oid}`)].map(line => `${line}\n`).join('')
  const isLost = await repo.git(['rev-list', '--max-count=1', '--stdin', '--not', '--branches', '--tags', ...remotesOf(repo).args], { input }) !== ''
  return isLost ? [...found, ...ids] : found
}

// Refs that are only for this worktree (refs/worktree, refs/bisect, refs/rewritten) are files in its record: ['name id'].
function refsIn(repo, folder) {
  const { names, illegible, why } = listInside(repo.common, folder)
  if (!names) return why === 'missing' ? [] : [`${folder} not known`]
  return [...illegible.map(() => `${folder} not known`), ...names.flatMap(name => {
    const file = `${folder}/${name}`
    return statInside(repo.common, file)?.kind === 'dir' ? refsIn(repo, file) : [`${file} ${readInside(repo.common, file).text ?? 'not known'}`]
  })]
}

// The submodules whose git folder lies in the record: a commit made there may exist nowhere else. {names, record,
// folders, isWhole}, or null for none. Their names are paths, and a submodule can have submodules, so a git folder is one
// that has a HEAD. folders is empty when there is something, but no such folder; isWhole: these are surely all.
function modulesOf({ repo }, record) {
  const root = `${record}modules`, top = listInside(repo.common, root), open = [root], folders = []
  if (top.why === 'missing' || top.names?.length + top.illegible?.length === 0) return null
  let isWhole = true
  for (let looks = 0; open.length; looks++) {
    const folder = open.pop(), { names, illegible, why } = listInside(repo.common, folder)
    if (looks > MAX_LOOKS || why || illegible.length) isWhole = false
    if (looks > MAX_LOOKS) break
    if (!names) continue
    const isGit = names.includes('HEAD')
    if (isGit) folders.push(folder)
    open.push(...names.filter(name => (isGit ? name === 'modules' : statInside(repo.common, `${folder}/${name}`)?.kind === 'dir')).map(name => `${folder}/${name}`))
  }
  folders.sort()
  return { record, folders, isWhole, names: folders.length ? folders.map(folder => folder.slice(root.length + 1)) : top.names?.length ? top.names : ['modules'] }
}

// How to save their commits, the best wording first. git gets the git folder by name: when it only stands in a wrong
// folder, it takes the repository around it, the project's own, and all looks well. The working folder may be gone,
// so git gets one that is there.
function rescues(all) {
  const folders = all.flatMap(x => x.folders), isWhole = all.every(x => x.isWhole)
  const git = folder => `git --git-dir=${folder} --work-tree=.`
  // A commit that no branch there has stands only in the log. The setting for the working folder can name one that is
  // gone, and then git stops, also for the log.
  const run = (folder, name, others = `any other branch there, and commits that only ${git(folder)} log -g --all names`) => `save submodule commits: in the git folder run ${git(folder)} branch ${name} HEAD, then ${git(folder)} push origin ${name} (and ${others})`
  if (!folders.length) return [`look at what is in ${all.length === 1 ? fileNamed(`${all[0].record}modules`, 50) : 'worktrees/*/modules'} of the git folder`]
  return [
    isWhole && folders.length === 1 && quoted(folders[0]) && run(quoted(folders[0]), 'rescue'),
    isWhole && folders.every(quoted) && `${run('<folder>', '<new name>')}, for ${folders.map(quoted).join(' and ')}`,
    `${run('<folder>', '<new name>')}, for each folder with a HEAD below worktrees/*/modules`,
    `${run('<folder>', '<new name>', 'what log -g --all names')}, for each HEAD below worktrees/*/modules`,
  ].filter(Boolean)
}
// The first of these that fits and that cleaning leaves as it is.
const fitting = tries => tries.find(text => cleanSentence(text, MAX_TEXT) === text) ?? tries.at(-1)

// ---------------------------------------------------------------- dead records

// Only told, with what may be in them: git clears them, and to say for sure that one holds nothing would take far more.
// Read as folders, because the list of git leaves some out.
async function deadOnes(ctx) {
  const { repo } = ctx, live = new Set(repo.worktrees.filter(w => !w.main && !w.prunable).map(w => recordOf(repo, w.path))), dead = []
  for (const name of listInside(repo.common, 'worktrees').names ?? []) {
    const record = `worktrees/${name}/`, textIn = file => readInside(repo.common, record + file, { exact: true }).text?.trimEnd()
    const volume = textIn('gitdir')?.match(/^\/Volumes\/([^/]+)\//)?.[1]
    // One that is locked, or on a disk that is not connected, comes back.
    if (live.has(record) || statInside(repo.common, record)?.kind !== 'dir' || statInside(repo.common, `${record}locked`) || (volume && !statInside('/Volumes', volume))) continue
    const at = textIn('HEAD')?.match(/^(?:ref: refs\/heads\/(?<branch>.+)|(?<head>[0-9a-f]{40,64}))$/)?.groups, modules = modulesOf(ctx, record)
    const commits = at ? await commitsIn(ctx, at, record) : ['not known'], kinds = [
      commits.length > 0 && 'commits', refsIn(repo, `${record}refs`).length > 0 && 'refs of its own',
      modules && `submodule ${some(modules.names.map(name => named(name, 20)), { max: 1 })}`,
    ].filter(Boolean).join(', ')
    dead.push({ record, kinds, state: [textIn('gitdir'), kinds, commits] })
  }
  if (!dead.length) return []
  const holding = dead.filter(x => x.kinds), ranked = [...holding, ...dead.filter(x => !x.kinds)]
  return [finding({
    check: 'worktrees', group: 'work', rule: 'dead', target: DEAD, count: dead.length, cls: 'convenient', fix: 'keep-work',
    // Another worktree can get the same name later, with other work in it.
    evidence: dead.map(x => ctx.hash(`record ${x.record} ${JSON.stringify(x.state)}`)),
    text: `${count(dead.length, 'record')} of worktrees that are not there any more${holding.length ? `, ${dead.length === 1 ? '' : `${holding.length} of `}which may hold work that is nowhere else` : ''}: ${some(ranked.map(x => `${fileNamed(x.record.slice(0, -1), 40)}${x.kinds && ` (${x.kinds})`}`))}`,
    fixFacts: { steps: `${holding.length ? 'git clears such records by itself, at times soon, so whoever wants what is in them looks into the folder worktrees/ of the git folder now, also for staged files, which this scan does not look at'
      : 'nothing has to be done: git clears such records by itself; this scan does not look at staged files, so whoever misses some looks into the folder worktrees/ of the git folder, at best now'}; only if you moved the folder, run git worktree repair <new path>` },
  })]
}

// ---------------------------------------------------------------- left over

// {findings, isUnsure}. isUnsure: an earlier line stays, because none of them could be read or compared. Only while each
// is on a branch: that line can have a command, which would take new commits on a detached HEAD with it.
async function leftOver(ctx, linked, main, target) {
  const orca = orcaFolders(ctx), found = []
  let unsure = 0
  const own = linked.filter(w => !w.path.includes('/.claude/worktrees/') && !isInside(w.path, orca))
  const idle = own.map(w => ({ w, idle: idleFor(ctx, w) })).filter(x => x.idle >= IDLE)
  await Promise.all(idle.map(async x => {
    let status
    try { status = await statusOf(ctx, x.w) } catch (e) {
      if (typeof e?.code !== 'number' && e?.code !== 'UNSAFE_CONFIG') throw e
      if (x.w.branch) unsure++ // unreadable, and `uncommitted` says so
      return
    }
    if (!status.isClean) return
    const { w } = x, work = await unpushedWork(ctx), record = recordOf(ctx.repo, w.path)
    if (work.state === 'known' && w.head && work.mayBeLost(w.head)) { if (w.branch && work.isUnsure(w.head)) unsure++; return }
    const [commits, ignored, linked] = await Promise.all([commitsIn(ctx, w, record), ignoredIn(ctx, w), submodulesIn(ctx, w)])
    // git removes none with a submodule in it, and for git the folder for their git data is enough, even an empty one.
    const isRefused = linked.length > 0 || statInside(ctx.repo.common, `${record}modules`) !== null
    found.push({ ...x, record, isKnown: work.state === 'known' || !w.head, commits: commits.length > 0, ignored, modules: modulesOf(ctx, record), linked, isRefused })
  }))
  if (!found.length) return { findings: [], isUnsure: unsure > 0 && unsure === own.length }
  const inUse = await foldersInUse(ctx)
  const all = found.sort((a, b) => b.idle - a.idle || (a.w.path < b.w.path ? -1 : 1))
    .map(x => ({ ...x, label: x.w.locked ? 'locked' : inUse?.some(folder => `${folder}/`.startsWith(`${x.w.path}/`)) ? 'in use' : '' }))
  const free = all.filter(x => !x.label)
  return { findings: free.length ? [leftOverFinding(ctx, { free, all, inUse, main, target })] : [], isUnsure: false }
}

function leftOverFinding(ctx, { free, all, inUse, main, target }) {
  const kept = x => x.commits || x.isRefused || x.ignored.length > 0
  const submodulesOf = x => [...new Set([...x.modules?.names ?? [], ...x.linked.map(one => one.name)])]
  const said = x => [
    days(x.idle), x.commits && 'commits on no branch', submodulesOf(x).length && `submodule ${some(submodulesOf(x).map(name => named(name, 20)), { max: 1 })}`,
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
  const clear = shown.filter(x => !kept(x)), split = shown.flatMap(x => x.modules ?? []), refused = shown.filter(x => x.isRefused)
  // The commits in a git folder of the record have a step of their own.
  const isMany = refused.flatMap(submodulesOf).length > 1, own = shown.some(x => x.linked.some(one => one.isWhole)) ? 'commits and ' : ''
  const lookAt = isShort => refused.length > 0 && `look at ${own}changes in ${isMany ? `${isShort ? '' : 'the '}submodules` : 'the submodule'}`
  const first = (rescue, isShort) => [
    !inUse && (isShort ? 'see if a program runs there' : 'look whether a program still works there'),
    shown.some(x => x.commits) && (isShort ? 'make a branch for commits on none' : 'make a branch for the commits that are on none (git log -g, git for-each-ref and git rev-parse ORIG_HEAD in that folder name them)'),
    rescue, lookAt(isShort), shown.some(x => x.ignored.length) && (isShort ? 'copy ignored files that you need' : 'copy the ignored files that you still need, because they go too'),
  ].filter(Boolean)
  const byForce = isShort => (!refused.length ? '' : shown.length === 1 ? ' --force (git asks for it when there is a submodule)' : isShort ? ', --force for a submodule (git asks)' : ', and with --force where a submodule is (git asks for it)')
  const ways = split.length ? rescues(split) : [null]
  const steps = (way, isShort) => `${first(way).length ? `first ${first(way, isShort).join('; ')}; then, ` : ''}after your yes, remove ${shown.length === 1 ? 'it' : isShort ? 'these' : 'the ones named here'} with git worktree remove${byForce(isShort)}`
  const [where, folder] = [quoted(main), quoted(shown[0].w.path)]
  return finding({
    check: 'worktrees', group: 'work', rule: 'left-over', target, count: free.length, cls: 'convenient', fix: 'prune-worktrees', text,
    // All that the step depends on is in it. Else an earlier step, with a command, could come back as the one of today.
    evidence: shown.map(x => ctx.hash(`worktree ${x.w.path} ${JSON.stringify([x.w.head, x.commits, x.isRefused, x.isKnown, submodulesOf(x), x.ignored.length > 0, inUse !== null])}`)),
    fixFacts: {
      steps: fitting([false, true].flatMap(isShort => ways.map(way => steps(way, isShort)))),
      ...(inUse && shown.length === 1 && clear.length === 1 && where && folder && { command: `git -C ${where} worktree remove ${folder}` }),
    },
  })
}

// The submodules that are filled there: [{name, isWhole}]. isWhole: its git folder is in it, and goes with it.
async function submodulesIn({ repo }, w) {
  const files = []
  await repo.gitIn(w.path, ['ls-files', '--stage', '-z'], { onStdout: byNul(entry => { if (entry.startsWith('160000 ')) files.push(entry.slice(entry.indexOf('\t') + 1)) }) })
  return files.map(file => ({ name: textOf(file), inside: isText(file) ? statInside(w.path, `${textOf(file)}/.git`) : { kind: 'dir' } })).filter(x => x.inside).map(({ name, inside }) => ({ name, isWhole: inside.kind === 'dir' }))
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
  const { stdout, stderr, code, signal, timedOut, missing } = await ctx.tool('lsof', ['-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn'], { timeoutMs: LSOF_MS })
  // It can end with 1 and still have a list, but then it has nothing to complain about. A whole one ends with a line
  // end and has this process in it.
  const lines = stdout.split('\n')
  if (missing || timedOut || signal || (code !== 0 && stderr.trim()) || lines.at(-1) !== '' || !lines.includes(`p${process.pid}`)) return null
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
