// scripts/lib/doctor/checks/work-files.mjs
// The check `uncommitted`: files that were changed, or never added to git, 7 days ago or more, in every
// worktree of the repository. Each worktree is a target of its own, whichever one is scanned.
//
// statusOf(ctx, worktree) -> Promise<Status>, made once per scan and worktree:
//   {isClean        nothing changed, nothing untracked, nothing hidden: as `git worktree remove` sees it
//    changed        [{path, isStaged}]: tracked and not deleted. isStaged: only its staged version is left
//    filtered       [path]: look changed, but a filter (Git LFS) decides that, and the scan runs none
//    untracked      [path], at most MAX_LOOKS, and `untrackedCount`: without folders and files of tools
//    nested         [path]: untracked folders that are repositories of their own
//    hidden         number of files on disk that git was told not to look at}
//   Paths are latin1, one character per byte.
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { finding } from '../finding.mjs'
import { readInside, statInside } from '../read.mjs'
import { byNul, count, fileNamed, OLD, placeOf, QUICK, quoted, RECENT, shared, since, some, textOf } from './work-common.mjs'

const STATUS = ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty']
// What tools make for themselves. Not dist, build or tmp: people keep work of their own there.
const TOOLS = /(?:^|\/)(?:node_modules|\.venv|venv|__pycache__|\.next|\.nuxt|\.expo|\.turbo|\.gradle|\.cache|\.[a-z]+_cache|coverage|\.idea|\.vscode|\.claude|\.codex|\.cursor|\.orca|\.gstack|\.superpowers|\.firecrawl|\.playwright-mcp)\/|(?:^|\/)\.DS_Store$|\.(?:log|pyc)$/
const MAX_LOOKS = 40000
const LOOKS_PER_TURN = 500
const MAX_EVIDENCE = 200
const NO_FILTER = new Set(['unspecified', 'unset', 'set', ''])

export const statusOf = (ctx, worktree) => shared(ctx, `status ${worktree.id}`, () => readStatus(ctx, worktree))

async function readStatus(ctx, { path: folder }) {
  const { repo } = ctx
  const changed = [], untracked = [], nested = []
  let entries = 0, untrackedCount = 0
  const onStatus = byNul(entry => {
    entries++
    const kind = entry[0]
    if (kind === '?') {
      const file = entry.slice(2)
      if (TOOLS.test(file)) return
      if (file.endsWith('/')) { nested.push(file.slice(0, -1)); return }
      if (++untrackedCount <= MAX_LOOKS) untracked.push(file)
    } else if (kind === '1' || kind === 'u') {
      const fields = entry.split(' '), [staged, here] = fields[1]
      const file = fields.slice(kind === 'u' ? 10 : 8).join(' ')
      if (kind === '1' && (here === 'D' ? staged === '.' : staged === 'D')) return // only a deletion
      changed.push({ path: file, isStaged: kind === '1' && here === 'D' })
    }
  })
  const hiddenFiles = []
  const onFile = byNul(entry => { if (/^[a-zS] /.test(entry)) hiddenFiles.push(entry.slice(2)) })
  await Promise.all([repo.gitIn(folder, STATUS, { onStdout: onStatus }), repo.gitIn(folder, ['ls-files', '-v', '-z'], { onStdout: onFile })])

  const underFilter = new Set()
  if (changed.length) {
    let triple = []
    const input = Buffer.from(changed.map(c => `${c.path}\0`).join(''), 'latin1')
    await repo.gitIn(folder, ['check-attr', '-z', '--stdin', 'filter'], {
      input, onStdout: byNul(field => {
        if (triple.push(field) < 3) return
        if (!NO_FILTER.has(triple[2])) underFilter.add(triple[0])
        triple = []
      }),
    })
  }
  // A sparse checkout marks what it left out in the same way; that is not on the disk.
  let hidden = 0
  for (const [i, file] of hiddenFiles.entries()) {
    if (i % LOOKS_PER_TURN === 0) await turn(ctx)
    if (statInside(folder, textOf(file))) hidden++
  }
  return {
    isClean: entries === 0 && hidden === 0, changed: changed.filter(c => !underFilter.has(c.path)), filtered: [...underFilter], untracked, untrackedCount, nested, hidden,
  }
}

// Between many looks at files: the timers get their turn, and the time of the check holds.
async function turn(ctx) {
  await nextTurn()
  if (ctx.left() <= 0) throw Object.assign(new Error('the time is over'), { code: 'TIMEOUT' })
}

// ---------------------------------------------------------------- the check

const targetOf = worktree => ({ wt: null, name: worktree.id })

export const uncommitted = {
  ...QUICK, id: 'uncommitted',
  async run(ctx) {
    const { repo } = ctx, there = repo.worktrees.filter(w => !w.prunable)
    // The scanned one first: the calls wait for each other.
    const order = [...there].sort((a, b) => Number(b.path === repo.top) - Number(a.path === repo.top))
    const looks = await Promise.all(order.map(async worktree => {
      try { return { worktree, ...await lookAt(ctx, worktree) } } catch (e) {
        if (e instanceof TypeError || e instanceof ReferenceError) throw e
        return { worktree, problem: e?.code === 'TIMEOUT' ? 'timeout' : 'error' }
      }
    }))
    const where = list => some(list.map(({ worktree }) => placeOf(ctx, worktree.path)))
    const notChecked = []
    for (const [reason, why] of [['timeout', 'not in time'], ['error', 'git cannot read it']]) {
      const missed = looks.filter(look => look.problem === reason)
      if (missed.length) notChecked.push({ reason, kind: 'needs-you', text: `not looked for uncommitted changes in ${where(missed)}: ${why}` })
    }
    const read = looks.filter(look => !look.problem)
    for (const { worktree, doubt } of read) {
      if (doubt.filtered.length) {
        notChecked.push({
          reason: 'not-compared', kind: 'needs-you',
          text: `${count(doubt.filtered.length, 'file')} in ${placeOf(ctx, worktree.path)} may hold uncommitted changes: a filter such as Git LFS handles ${some(doubt.filtered.map(f => fileNamed(textOf(f))))}, and the scan does not run it; git status there tells`,
        })
      }
      if (doubt.tooMany) notChecked.push({ reason: 'too-many', kind: 'needs-you', text: `${count(doubt.tooMany, 'file')} in ${placeOf(ctx, worktree.path)} that git does not know were too many to read all their dates` })
      if (doubt.undated) notChecked.push({ reason: 'no-date', kind: 'needs-you', text: `${count(doubt.undated, 'uncommitted file')} in ${placeOf(ctx, worktree.path)}: the date could not be read` })
    }
    const own = await ownRepositories(ctx, read)
    if (own.length) {
      notChecked.push({
        reason: 'other-repository', kind: 'not-available',
        text: `not looked into ${some(own.map(name => fileNamed(name)))}: ${own.length === 1 ? 'a repository of its own, which needs a scan of its own' : 'repositories of their own, which need scans of their own'}`,
      })
    }
    const hidden = read.reduce((sum, look) => sum + look.doubt.hidden, 0)
    return {
      done: read.filter(({ doubt, findings }) => findings.length || !(doubt.undated || doubt.tooMany)).map(({ worktree, findings }) => ({ target: targetOf(worktree), findings })),
      // A worktree whose folder is gone may be on a disk that is not connected.
      targets: repo.worktrees.map(targetOf), notChecked,
      collapsed: hidden ? [{ text: `${count(hidden, 'file is', 'files are')} hidden from git status (assume-unchanged or skip-worktree); a change in them is not seen`, count: hidden }] : [],
    }
  },
}

// {findings, doubt: {filtered, undated, hidden, tooMany}, nested}
async function lookAt(ctx, worktree) {
  const status = await statusOf(ctx, worktree)
  const changed = await datesOf(ctx, worktree, status.changed), fresh = await datesOf(ctx, worktree, status.untracked.map(file => ({ path: file })))
  const filtered = await datesOf(ctx, worktree, status.filtered.map(file => ({ path: file })))
  const f = findingOf(ctx, worktree, { changed, fresh, untrackedCount: status.untrackedCount })
  return {
    findings: f ? [f] : [], nested: status.nested,
    doubt: {
      filtered: filtered.old.map(x => x.path), undated: changed.undated + fresh.undated, hidden: status.hidden,
      tooMany: status.untrackedCount > status.untracked.length && !fresh.old.length ? status.untrackedCount : 0,
    },
  }
}

// {old: [{path, at}], newest, undated}: when the files were changed last. What is gone by now is left out.
async function datesOf(ctx, { path: folder }, files) {
  const old = []
  let newest = -Infinity, undated = 0
  for (const [i, { path: file, isStaged }] of files.entries()) {
    if (i % LOOKS_PER_TURN === 0) await turn(ctx)
    const st = isStaged ? indexOf(ctx, folder) : statInside(folder, textOf(file))
    if (!st) continue
    if (st.mtimeMs === null) { undated++; continue }
    newest = Math.max(newest, st.mtimeMs)
    if (ctx.now - st.mtimeMs >= OLD) old.push({ path: file, at: st.mtimeMs })
  }
  return { old, newest, undated }
}

// Of a version that only the index holds nobody knows the date. It is not younger than the index.
function indexOf({ repo }, folder) {
  const record = folder === repo.worktrees.find(w => w.main)?.path ? '' : recordOf(repo, folder)
  return (record !== null && statInside(repo.common, `${record}index`)) || { mtimeMs: null }
}

// 'worktrees/<name>/' of a linked worktree, below the common git folder; null when it cannot be read.
export function recordOf(repo, folder) {
  const dotGit = readInside(folder, '.git', { exact: true })
  const name = dotGit.ok && dotGit.text.match(/^gitdir: [\s\S]*\/worktrees\/([^/]+?)\/?\n?$/)?.[1]
  return name ? `worktrees/${name}/` : null
}

function findingOf(ctx, worktree, { changed, fresh, untrackedCount }) {
  const isTracked = changed.old.length > 0, main = isTracked ? changed : fresh
  if (!main.old.length) return null
  const place = placeOf(ctx, worktree.path), byAge = [...main.old].sort((a, b) => a.at - b.at || (a.path < b.path ? -1 : 1))
  const n = isTracked ? main.old.length : untrackedCount, files = some(byAge.slice(0, 3).map(x => fileNamed(textOf(x.path))), { of: n })
  const [oldest, newest] = [byAge[0], byAge.at(-1)].map(x => since(ctx.now - x.at))
  const extra = untrackedCount ? `; ${count(untrackedCount, 'file was', 'files were')} never added to git` : ''
  const when = oldest === newest ? `changed ${oldest}` : `changed between ${oldest} and ${newest}`
  const command = quoted(worktree.path)
  return finding({
    check: 'uncommitted', group: 'work', rule: isTracked ? 'changed' : 'untracked', path: worktree.path, target: targetOf(worktree),
    evidence: [...changed.old, ...fresh.old].map(x => x.path).sort().slice(0, MAX_EVIDENCE).map(file => ctx.hash(`file ${file}`)), count: n,
    text: isTracked
      ? `${count(n, 'changed file')} in ${place} ${n === 1 ? 'is' : 'are'} not committed, ${when}: ${files}${extra}`
      : `${count(n, 'file')} in ${place} ${n === 1 ? 'was' : 'were'} never added to git and ${n === 1 ? 'is' : 'are'} only on this disk, ${n === 1 ? '' : 'the oldest '}changed ${oldest}: ${files}`,
    cls: isTracked && ctx.now - main.newest < RECENT ? 'important' : 'convenient', fix: 'keep-work',
    fixFacts: {
      steps: isTracked ? 'commit and push what you still need, and undo the rest' : 'commit and push what you still need, delete the rest or add it to .gitignore',
      ...(command && { command: `git -C ${command} status` }),
    },
  })
}

// Untracked folders with a git of their own, and submodules, of the scanned folder and the others.
async function ownRepositories(ctx, looks) {
  const { repo } = ctx, linked = new Set(repo.worktrees.map(w => w.path)), found = new Set()
  for (const { worktree, nested } of looks) for (const name of nested) if (!linked.has(path.join(worktree.path, textOf(name)))) found.add(textOf(name))
  // Without the list there is nothing to name; what else is wrong then, status has said.
  const { tracked } = await ctx.files().catch(e => { if (e instanceof TypeError) throw e; return { tracked: [] } })
  for (const file of tracked) if (file.mode === '160000' && statInside(repo.top, `${file.path}/.git`)) found.add(file.path)
  return [...found].sort()
}
