// scripts/lib/doctor/checks/work-files.mjs
// The check `uncommitted`: files that were changed, or never added to git, 7 days ago or more, in every
// worktree of the repository. Each worktree is a target of its own, whichever one is scanned.
//
// statusOf(ctx, worktree) -> Promise<Status>, made once per scan and worktree:
//   {isClean        known for sure: nothing changed, nothing untracked, nothing hidden
//    changed        [{path, oid, isStaged, isMoved}]: tracked and not deleted, no .DS_Store. oid: the staged version. isStaged:
//                   only that one is left. isMoved: nothing but its name is new, as after `git mv`
//    filtered       [path]: look changed, but a filter (Git LFS) decides that, and the scan runs none
//    untracked      [path], at most MAX_LOOKS, and `untrackedCount`: without folders and files of tools
//    made, madeIn   number of untracked files that tools wrote, and [name] of a few of their folders
//    nested         [path]: untracked folders that are repositories of their own
//    hidden         number of files on disk that git was told not to look at
//    illegible      number of such files whose name is no valid text, so that nobody can look for them
//    isUnread       git complained: it could not open a folder, for example}
//   Paths are latin1, one character per byte.
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { finding } from '../finding.mjs'
import { readInside, statInside } from '../read.mjs'
import { byNul, count, fileNamed, isText, named, OLD, placeOf, QUICK, quoted, RECENT, shared, since, some, textOf } from './work-common.mjs'

const STATUS = ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty']
// What tools write for themselves. Not dist, build or tmp: people keep work of their own there. A link
// named node_modules is one of them.
const MADE = /(?:^|\/)(node_modules|\.venv|venv|__pycache__|\.next|\.nuxt|\.expo|\.turbo|\.gradle|\.cache|\.[a-z]+_cache|\.idea|\.vscode|\.orca|\.gstack|\.superpowers|\.firecrawl|\.playwright-mcp)(?:\/|$)|^(coverage)\//
// Beside the skills, agents, prompts and commands that the owner writes.
const MADE_BY_AGENTS = /(?:^|\/)(\.(?:claude|codex|agents|cursor|gemini|opencode|windsurf))\/(?:settings\.local\.json$|(?:worktrees|logs?|sessions?|[^/]*caches?)(?:\/|$))/
const MADE_FILE = /(?:^|\/)(\.DS_Store)$|\.(?:log|pyc)$/
// The Finder writes it anew whenever a folder is looked at. Of all that tools write only this is no work when git tracks it too.
const FINDER = /(?:^|\/)\.DS_Store$/
// Not the hints of git: one of them is about a setting that the scan makes.
const COMPLAINT = /^(?!hint:)./m
const MAX_LOOKS = 40000
const LOOKS_PER_TURN = 500
const MAX_EVIDENCE = 200
const NO_FILTER = new Set(['unspecified', 'unset', 'set', ''])

// The folder or name for which a path counts as made by a tool, '' for a log; null for work of one's own.
export const madeByTool = file => { const m = MADE.exec(file) ?? MADE_BY_AGENTS.exec(file) ?? MADE_FILE.exec(file); return m && (m[1] ?? m[2] ?? '') }

export const statusOf = (ctx, worktree) => shared(ctx, `status ${worktree.id}`, () => readStatus(ctx, worktree))

async function readStatus(ctx, { path: folder }) {
  const { repo } = ctx
  const changed = [], untracked = [], nested = []
  const deleted = new Set(), madeIn = new Set()
  let entries = 0, untrackedCount = 0, made = 0
  const onStatus = byNul(entry => {
    entries++
    const kind = entry[0]
    if (kind === '?') {
      const file = entry.slice(2)
      const tool = madeByTool(file)
      if (tool !== null) { made++; if (tool) madeIn.add(tool); return }
      if (file.endsWith('/')) { nested.push(file.slice(0, -1)); return }
      if (++untrackedCount <= MAX_LOOKS) untracked.push(file)
    } else if (kind === '1' || kind === 'u') {
      const fields = entry.split(' '), [staged, here] = fields[1]
      const file = fields.slice(kind === 'u' ? 10 : 8).join(' ')
      if (FINDER.test(file)) return
      if (kind === '1' && (here === 'D' ? staged === '.' : staged === 'D')) { deleted.add(fields[6]); return }
      changed.push({ path: file, oid: fields[7], isStaged: kind === '1' && here === 'D', isAdded: staged === 'A' && here === '.' })
    }
  })
  const hiddenFiles = []
  const onFile = byNul(entry => { if (/^[a-zS] /.test(entry)) hiddenFiles.push(entry.slice(2)) })
  let isUnread = false
  await Promise.all([repo.gitIn(folder, STATUS, { onStdout: onStatus, onWarnings: text => { isUnread = COMPLAINT.test(text) } }), repo.gitIn(folder, ['ls-files', '-v', '-z'], { onStdout: onFile })])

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
  let hidden = 0, illegible = 0
  for (const [i, file] of hiddenFiles.entries()) {
    if (i % LOOKS_PER_TURN === 0) await turn(ctx)
    if (!isText(file)) illegible++
    else if (statInside(folder, textOf(file))) hidden++
  }
  return {
    isClean: entries === 0 && hidden === 0 && illegible === 0 && !isUnread, changed: changed.filter(c => !underFilter.has(c.path)).map(({ isAdded, ...c }) => ({ ...c, isMoved: isAdded && deleted.has(c.oid) })),
    made, madeIn: [...madeIn], filtered: [...underFilter], untracked, untrackedCount, nested, hidden, illegible, isUnread,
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
      if (doubt.isUnread) notChecked.push({ reason: 'not-read', kind: 'needs-you', text: `git status could not read all of ${placeOf(ctx, worktree.path)}, a folder that may not be opened for example, so nobody knows if there is uncommitted work in it` })
      if (doubt.illegible) notChecked.push({ reason: 'names', kind: 'needs-you', text: `${count(doubt.illegible, 'file')} in ${placeOf(ctx, worktree.path)} ${doubt.illegible === 1 ? 'is' : 'are'} hidden from git status and ${doubt.illegible === 1 ? 'has a name that is' : 'have names that are'} no valid text, so nobody knows if there is a change in ${doubt.illegible === 1 ? 'it' : 'them'}` })
      if (doubt.undated) notChecked.push({ reason: 'no-date', kind: 'needs-you', text: `${count(doubt.undated, 'uncommitted file')} in ${placeOf(ctx, worktree.path)}: the date could not be read` })
    }
    const own = await ownRepositories(ctx, read)
    const collapsed = [], add = (n, text) => { if (n) collapsed.push({ text, count: n }) }
    const sum = what => read.reduce((n, look) => n + look.doubt[what], 0), hidden = sum('hidden'), made = sum('made')
    add(own.length, `${some(own.map(name => fileNamed(name)))} ${own.length === 1 ? 'is a repository of its own and needs a scan of its own' : 'are repositories of their own and need scans of their own'}; what is in ${own.length === 1 ? 'it' : 'them'} was not looked at`)
    add(hidden, `${count(hidden, 'file is', 'files are')} hidden from git status (assume-unchanged or skip-worktree); a change in them is not seen`)
    const madeIn = [...new Set(read.flatMap(look => look.doubt.madeIn))].sort()
    add(made, `${count(made, 'file')} that git does not know ${made === 1 ? 'was' : 'were'} left out, because tools write such files${madeIn.length ? `: in ${some(madeIn.map(name => named(textOf(name))))}` : ''}`)
    return {
      done: read.filter(({ doubt, findings }) => findings.length || !(doubt.undated || doubt.tooMany || doubt.filtered.length || doubt.isUnread || doubt.illegible)).map(({ worktree, findings }) => ({ target: targetOf(worktree), findings })),
      // A worktree whose folder is gone may be on a disk that is not connected.
      targets: repo.worktrees.map(targetOf), notChecked, collapsed,
    }
  },
}

// {findings, doubt: {filtered, undated, hidden, illegible, isUnread, tooMany, made, madeIn}, nested}
async function lookAt(ctx, worktree) {
  const status = await statusOf(ctx, worktree)
  const changed = await datesOf(ctx, worktree, status.changed), fresh = await datesOf(ctx, worktree, status.untracked.map(file => ({ path: file })))
  const filtered = await datesOf(ctx, worktree, status.filtered.map(file => ({ path: file })))
  const f = findingOf(ctx, worktree, { changed, fresh, untrackedCount: status.untrackedCount })
  return {
    findings: [f, putAside(ctx, worktree)].filter(Boolean), nested: status.nested,
    doubt: {
      filtered: filtered.old.map(x => x.path), undated: changed.undated + fresh.undated, hidden: status.hidden, illegible: status.illegible, isUnread: status.isUnread, made: status.made, madeIn: status.madeIn,
      tooMany: status.untrackedCount > status.untracked.length && !fresh.old.length ? status.untrackedCount : 0,
    },
  }
}

// {old: [{path, at}], newest, undated}: when the files were changed last. What is gone by now is left out.
async function datesOf(ctx, { path: folder }, files) {
  const old = []
  let newest = -Infinity, undated = 0
  for (const [i, { path: file, oid, isStaged, isMoved }] of files.entries()) {
    if (i % LOOKS_PER_TURN === 0) await turn(ctx)
    const st = isStaged ? objectOf(ctx, oid) ?? indexOf(ctx, folder) : isMoved ? indexOf(ctx, folder) : isText(file) ? statInside(folder, textOf(file)) : { mtimeMs: null }
    if (!st) continue
    if (st.mtimeMs === null) { undated++; continue }
    newest = Math.max(newest, st.mtimeMs)
    if (ctx.now - st.mtimeMs >= OLD) old.push({ path: file, at: st.mtimeMs })
  }
  return { old, newest, undated }
}

// A version that only the index holds was written into a file of its own when it was staged. After git has packed
// it, and for a new name, the date of the index is the one after which nothing was staged.
const objectOf = ({ repo }, oid) => statInside(repo.common, `objects/${oid.slice(0, 2)}/${oid.slice(2)}`)
function indexOf({ repo }, folder) {
  const record = folderOf(repo, folder)
  return (record !== null && statInside(repo.common, `${record}index`)) || { mtimeMs: null }
}
const folderOf = (repo, folder) => (folder === repo.worktrees.find(w => w.main)?.path ? '' : recordOf(repo, folder))

// 'worktrees/<name>/' of a linked worktree, below the common git folder; null when it cannot be read.
export function recordOf(repo, folder) {
  const dotGit = readInside(folder, '.git', { exact: true })
  const name = dotGit.ok && dotGit.text.match(/^gitdir: [\s\S]*\/worktrees\/([^/]+?)\/?\n?$/)?.[1]
  return name ? `worktrees/${name}/` : null
}

// What `rebase` and `merge` with --autostash put away, for as long as they are not finished. It is in no list of git.
export const AUTOSTASH = { 'rebase-merge/autostash': 'rebase', 'rebase-apply/autostash': 'rebase', MERGE_AUTOSTASH: 'merge' }
function putAside(ctx, worktree) {
  const { repo, now } = ctx, record = folderOf(repo, worktree.path)
  if (record === null) return null
  for (const [name, what] of Object.entries(AUTOSTASH)) {
    const st = statInside(repo.common, record + name)
    if (typeof st?.mtimeMs !== 'number' || now - st.mtimeMs < OLD) continue
    return finding({
      check: 'uncommitted', group: 'work', rule: 'autostash', path: worktree.path, target: targetOf(worktree), evidence: [ctx.hash(`autostash ${st.mtimeMs}`)], count: 1, cls: 'convenient', fix: 'keep-work',
      text: `${placeOf(ctx, worktree.path)} is in the middle of a ${what}, with an edit put aside ${since(now - st.mtimeMs)}`,
      fixFacts: { steps: `finish the ${what} there with git ${what} --continue, or give it up with git ${what} --abort; git then puts the edit back` },
    })
  }
  return null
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
