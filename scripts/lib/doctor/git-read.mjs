// scripts/lib/doctor/git-read.mjs
// How the doctor reads a git repository that may be hostile. Its configuration can name programs
// (filters, hooks, a file monitor, a signature checker, a transport), so each call switches all
// of them off, fetches nothing, takes no lock and has a time limit.
//
// findRoots(dir, {env}) -> [path]: the folders nothing may be run from: dir, each parent that
//   holds a .git, the main checkout and every linked worktree. Found by reading files, before git
//   runs. Throws UNSAFE_CONFIG when a file or folder it needs is there and cannot be read exactly
//   (no right to, over 64 KB, a path that is not valid UTF-8, a .git file of another form), when
//   there are more than 1,000 worktree records, or when one that its folder does not confirm names
//   a folder that holds the owner's git or a folder of PATH.
// readGit(cwd, args, {input, onStdout, onWarnings, buffer, exact, env, roots, vars, timeoutMs = 10000}) ->
//   Promise<string | Buffer>: stdout, as text without its one trailing newline. In text, bytes
//   that are not valid UTF-8 become U+FFFD; with exact they are UNSAFE_CONFIG. Use exact or buffer
//   when a name matters. env is the owner's environment (default process.env), of which git sees
//   what childEnv keeps. roots are more folders that nothing may be run from, beside those that
//   findRoots gives for cwd. onWarnings(text) is told what git printed on stderr although it ended well:
//   it may quote the project. vars are variables for this call, only those in VAR_NAMES. Only the
//   commands and options in COMMANDS (both in git-commands.mjs) are run, and only ones that read;
//   anything else is a TypeError. `commit-tree` needs a GIT_OBJECT_DIRECTORY of its own in vars.
//   The working folder is the one that holds the .git, whatever core.worktree says.
//   Throws with code TIMEOUT, UNSAFE_CONFIG (a filter or hook that cannot be switched off, or a
//   folder that is not confirmed, see below), NO_GIT (none outside the project), OLD_GIT
//   (below 2.40, and below 2.45 for a partial clone), SIGNAL, or git's exit status.
//   A folder is confirmed when .git is a folder of its own; when it is a linked worktree and the
//   record in the main repository names it; or when it is a submodule and core.worktree of its git
//   folder leads back to it. Otherwise .git could send us to any other repository. The error has
//   detail 'worktree-moved' (moved by hand: `git worktree repair` helps) or 'separate-git-dir'
//   (made with --separate-git-dir, which leaves no way back: refused, unless its core.worktree is
//   set to the folder), or none.
//   What git reads there must be the repository's own too: a link out of the git folder (in its
//   refs, logs, objects, HEAD, index or worktree records), refs kept in another folder and a
//   commondir of another repository are UNSAFE_CONFIG. objects/info/alternates is accepted. So is
//   a bare repository, by readGit and readBlobs; for openRepo it is NOT_A_REPO. Whatever is there
//   and cannot be read or understood exactly is UNSAFE_CONFIG too, never taken for absent.
// readBlobs(cwd, oids, onBlob, {deadline, env}) -> Promise<void>: onBlob(oid, Buffer) for each
//   full object id, in the given order, one at a time; onBlob(oid, null, why) for an object that
//   this clone does not hold ('missing') or that is over 64 MB ('too-big'). oids is a sync or async
//   iterable. Throws TIMEOUT at deadline, and what readGit throws.
// openRepo(dir, {env, deadline, maxFolders}) -> Promise<Repo>; throws NOT_A_REPO, NOT_OWNED,
//   TIMEOUT, UNSAFE_CONFIG, NO_GIT or OLD_GIT. deadline, here and above, is in milliseconds as
//   Date.now() gives. maxFolders is for the tests: how many folders and links the git folder may
//   hold. detail is 'broken-ref' when git cannot read the branch that a worktree is on, and
//   'separate-git-dir' also when nothing says where the main working folder is.
//   Repo = {top, common, head, branch, shallow, partial, roots, git(args, opts?),
//     gitIn(cwd, args, opts?),
//     worktrees: [{path, id, head, branch, detached, locked, prunable, main}],
//     remotes: [{name, url, pushUrls, offsite, refs, holds, ownRefs}]}
//   git and gitIn take the options of readGit except env, and end at the deadline in any case. A
//   branch is named without refs/heads/. A worktree whose folder is gone, or now belongs to
//   another repository, is prunable. refs is 'refs/remotes/<name>/', or null when a ref below it
//   does not prove that a commit is at url. holds is the same folder of refs, or null when one below it
//   does not even prove that a commit is at some place outside this computer. ownRefs is the same folder, or null when
//   more than a fetch from this remote and a push to it can write there.
// nearby(dir) -> {top, common, wt, worktrees, lastWork} | null: the same repository without a git call, for what must be quick
//   and shows nothing of the project. wt is the id of the worktree that dir lies in, worktrees names only that one, and
//   lastWork is when its HEAD last moved (milliseconds, 0 when nothing says so). null also when openRepo would throw UNSAFE_CONFIG
//   for what these few files say; it checks far less than openRepo does
import { isUtf8 } from 'node:buffer'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { childEnv, findTool, isInside, tool } from './exec.mjs'
import { checkedArgs } from './git-commands.mjs'
import { listInside, readInside } from './read.mjs'
import { areElsewhere, hasPlainRefs, isFolder, isOffsite, samePlace } from './remote.mjs'

const CALL_MS = 10000
const MAX_WORKTREES = 1000
const OLDEST_GIT = [2, 40]
const OLDEST_FOR_PARTIAL = [2, 45] // the first with GIT_NO_LAZY_FETCH
const MAX_BLOB = 64 * 1024 * 1024
const OIDS_PER_WRITE = 500
const MAX_FOLDERS = 50000 // and links, in one git folder
const LINKS_MS = 3000

// LC_ALL: "dubious ownership" is recognised by its text. The two ASKPASS programs only fail.
const VARS = Object.freeze({
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', GIT_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_TRACE2: '0', GIT_TRACE2_PERF: '0',
  GIT_TRACE2_EVENT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false', LC_ALL: 'C',
})
const CONFIG = Object.freeze([
  ['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'], ['core.untrackedCache', 'false'],
  ['core.pager', 'cat'], ['core.quotePath', 'true'],
  ['log.showSignature', 'false'], ['log.showRoot', 'true'], ['submodule.recurse', 'false'],
  ['protocol.allow', 'never'], ['diff.external', ''], ['credential.helper', ''],
  ['core.askPass', ''], ['fetch.bundleURI', ''],
  // These two start a git in a submodule, which drops our settings and obeys the submodule's own.
  ['status.submoduleSummary', 'false'], ['diff.submodule', 'short'],
  // For log -m. With remerge git makes each merge again, runs the merge drivers and writes; with off it shows none.
  ['log.diffMerges', 'separate'],
  // What a command prints when nobody has set anything. color.<command> wins over color.ui.
  ['color.ui', 'never'], ['color.grep', 'never'], ['color.diff', 'never'],
  ['status.showStash', 'false'], ['status.showUntrackedFiles', 'normal'], ['status.renames', 'true'],
  ['grep.column', 'false'], ['grep.lineNumber', 'false'], ['grep.fullName', 'false'], ['grep.patternType', 'default'], ['grep.extendedRegexp', 'false'],
  ['log.abbrevCommit', 'false'], ['log.date', 'default'], ['log.decorate', 'false'], ['log.follow', 'false'], ['i18n.logOutputEncoding', 'UTF-8'],
  ['diff.relative', 'false'], ['diff.orderFile', '/dev/null'], ['diff.renames', 'true'], ['diff.ignoreSubmodules', 'none'],
  ['core.abbrev', 'auto'], ['core.warnAmbiguousRefs', 'true'],
  ['attr.tree', ''], // empty: the .gitattributes of the working folder
  ['core.bigFileThreshold', '512m'], // a file above it is binary for cherry, which then finds no equal change
])

const fail = (code, message, detail) => Object.assign(new Error(message), detail ? { code, detail } : { code })

// ---------------------------------------------------------------- the file system, before git

const cannotRead = () => fail('UNSAFE_CONFIG', 'a file or folder of the repository cannot be read')
// Every other error means that something may be there: git could still read it.
const isAbsent = e => e.code === 'ENOENT' || e.code === 'ENOTDIR'
const orAbsent = look => { try { return look() } catch (e) { if (isAbsent(e)) return null; throw cannotRead() } }

// Decoded with replacement characters, a path could be the one of another folder.
function exactText(bytes) {
  if (!isUtf8(bytes)) throw fail('UNSAFE_CONFIG', 'a name in the repository is not valid text')
  return bytes.toString('utf8')
}

// null when there is nothing.
function realPath(file) {
  const bytes = orAbsent(() => fs.realpathSync.native(file, { encoding: 'buffer' }))
  return bytes && exactText(bytes)
}
const statOf = file => orAbsent(() => fs.lstatSync(file))

// A path that a git folder names, resolved as git and the system do it. path.resolve would take
// `link/..` for the folder that holds the link; it is the one above the link's target.
const realFrom = (base, named) => realPath(path.isAbsolute(named) ? named : `${base}/${named}`)

// A small file of a git folder, or null when it is not there. git would follow a link, but makes none here, and
// what lies at its end would be shown as the name of a folder.
function readMeta(file) {
  if (!statOf(file)) return null
  if (statOf(file).isSymbolicLink()) throw fail('UNSAFE_CONFIG', 'a small file of the git folder is a link')
  const real = realPath(file)
  const r = real === null ? { ok: false } : readInside(path.dirname(real), path.basename(real), { max: 64 * 1024, exact: true })
  if (!r.ok) throw cannotRead()
  return r.text.replace(/[\r\n]+$/, '')
}

// The git folder that <folder>/.git is or names, links resolved; null when there is none.
function gitDirAt(folder) {
  const dot = realPath(path.join(folder, '.git'))
  if (dot === null) return null
  if (statOf(dot)?.isDirectory()) return dot
  const named = readMeta(dot)?.match(/^gitdir: ([\s\S]+)$/)
  if (!named) throw fail('UNSAFE_CONFIG', 'a .git file of an unknown form')
  return realFrom(folder, named[1])
}

// The folder with the refs and objects: gitDir itself, or what its commondir names.
function commonOf(gitDir) {
  const named = readMeta(path.join(gitDir, 'commondir'))
  if (named === null) return gitDir
  const common = realFrom(gitDir, named)
  if (common === null) throw fail('UNSAFE_CONFIG', 'the commondir of the git folder leads nowhere')
  return common
}

const upFrom = dir => { const up = path.dirname(dir); return up === dir ? [dir] : [dir, ...upFrom(up)] }
const holdersOf = dir => upFrom(dir).filter(p => realPath(path.join(p, '.git')) !== null)

// The folder in the words of a worktree record, cut as `worktree list` does it; null when it says nothing.
function recordText(record) {
  const dotGit = readMeta(path.join(record, 'gitdir'))?.replace(/[ \t\r\n]+$/, '')
  return dotGit ? dotGit.replace(/\/\.git$/, '') : null
}

// The folder that a worktree record names; null when it is gone.
function recordedFolder(record) {
  const named = recordText(record)
  return named === null ? null : realFrom(record, named || '/')
}

// The folder with the worktree records of a repository, links resolved, and the names in it. None of them leads out of
// the git folder.
function recordsOf(common) {
  const folder = realPath(path.join(common, 'worktrees'))
  if (folder === null) return { names: [] }
  const { names, illegible, why } = listInside(folder)
  if (why || illegible.some(kind => kind === 'dir' || kind === 'link')) throw cannotRead()
  const links = names.map(name => path.join(folder, name)).filter(record => statOf(record)?.isSymbolicLink() && realPath(record) !== null)
  if ([folder, ...links].some(record => !isInside(record, [common]))) throw fail('UNSAFE_CONFIG', 'the worktree records lie outside the git folder')
  return { folder, names }
}

// What decides which files, refs, commits and history git shows, and how many levels of folders to
// open in each. A link there could show another repository's. objects/info/alternates may name one:
// ordinary shared clones do that. Links of config, hooks and info are left alone.
const OWN = Object.entries({ HEAD: 0, index: 0, locked: 0, 'packed-refs': 0, objects: 1, refs: Infinity, logs: Infinity, reftable: Infinity })

// Throws UNSAFE_CONFIG when something in OWN, in the common folder, in a worktree record or in
// gitDir, is or holds a link that leads out of the common folder or a folder that cannot be
// listed, or when a record names another common folder. Folders and links are counted; a file costs
// next to nothing. session.looked holds the git folders that have passed.
function checkLinks({ looked, maxFolders }, common, gitDir, end) {
  const refuse = why => { throw fail('UNSAFE_CONFIG', why) }
  const until = Date.now() + LINKS_MS, seen = new Set()
  let left = maxFolders
  // file, or where the link leads; null when there is nothing. The folder of file is resolved. An
  // old form of a symbolic ref is a link that leads to nothing and that only git can follow.
  const follow = file => {
    const st = statOf(file)
    if (!st?.isSymbolicLink()) return st && file
    const real = realPath(file)
    if (real !== null && !isInside(real, [common])) refuse('a link leads out of the git folder')
    return real
  }
  const inTime = () => {
    if (Date.now() > end) throw fail('TIMEOUT', 'looking through the git folder took too long')
    if (left < 0 || Date.now() > until) refuse('the git folder is too large to look through')
  }
  const look = (file, levels, plain = false) => {
    left--
    inTime()
    const real = plain ? file : follow(file) // plain: known to be a folder and no link
    if (real === null || levels === 0 || seen.has(`${levels} ${real}`)) return
    seen.add(`${levels} ${real}`)
    const inner = []
    const folder = orAbsent(() => fs.opendirSync(real, { encoding: 'buffer' }))
    if (folder === null) return // a file
    try {
      for (let entry; (entry = orAbsent(() => folder.readSync()));) {
        inTime()
        if (entry.isDirectory() || entry.isSymbolicLink()) inner.push([exactText(entry.name), entry.isDirectory()])
      }
    } finally { folder.closeSync() }
    for (const [name, isFolder] of inner) look(path.join(real, name), levels - 1, isFolder)
  }
  const lookAt = git => {
    if (looked.has(git)) return
    for (const [name, levels] of OWN) look(path.join(git, name), levels)
    looked.add(git)
  }

  if (!looked.has(common)) {
    follow(path.join(common, 'worktrees'))
    const { folder, names } = recordsOf(common)
    for (const name of names) {
      const record = follow(path.join(folder, name))
      if (record === null) refuse('a worktree record leads to nothing')
      if (![record, common].includes(commonOf(record))) refuse('a worktree record belongs to another repository')
      lookAt(record)
    }
    lookAt(common) // last: it stands for all of them
  }
  lookAt(gitDir)
}

export function findRoots(dir, { env = process.env } = {}) {
  const here = realPath(dir) ?? path.resolve(dir)
  const roots = new Set([here])
  const claimed = [] // folders named by a record and not confirmed by their own .git
  for (const holder of holdersOf(here)) {
    roots.add(holder)
    const gitDir = gitDirAt(holder)
    if (!gitDir) continue
    const common = commonOf(gitDir)
    roots.add(gitDir).add(common)
    for (const p of upFrom(common)) if (path.basename(p) === '.git') roots.add(path.dirname(p))
    const { folder: records, names } = recordsOf(common)
    if (names.length > MAX_WORKTREES) throw fail('UNSAFE_CONFIG', 'too many worktree records')
    for (const name of names) {
      const record = path.join(records, name)
      const folder = recordedFolder(record)
      if (!folder) continue
      if (gitDirAt(folder) === realPath(record)) roots.add(folder)
      else claimed.push(folder)
    }
  }
  if (claimed.length) {
    // Taken as a root, such a folder would hide the owner's tools from us.
    const safe = [...roots]
    const { PATH } = childEnv(env, safe)
    const git = findTool('git', PATH, safe)
    // The folders of PATH too: they may hold links to programs somewhere else.
    if ([...PATH.split(':').filter(Boolean), ...(git ? [git] : [])].some(file => isInside(file, claimed))) {
      throw fail('UNSAFE_CONFIG', 'a worktree record names a folder of the owner\'s programs')
    }
    for (const folder of claimed) roots.add(folder)
  }
  return [...roots]
}

// ---------------------------------------------------------------- one git call

// What the calls of one repository share: {env, roots, deadline, maxFolders, execPath?, places: Map,
// looked: Set}. places holds a promise of placeOf per folder, looked what checkLinks says.
function newSession(dir, env = process.env, deadline = Infinity, maxFolders = MAX_FOLDERS) {
  return { env, roots: findRoots(dir, { env }), deadline, maxFolders, places: new Map(), looked: new Set() }
}

function baseEnv({ env, roots, execPath }) {
  const out = childEnv(env, roots)
  if (execPath) out.PATH = `${execPath}:${out.PATH}`
  return out
}

// folder is where git runs, and workTree what it takes for the working folder; without them it
// runs in / and finds no repository.
async function spawnGit(session, args, { end, folder, workTree, config = [], vars, input, onStdout, onWarnings, buffer = false, exact = false }) {
  const env = { ...baseEnv(session), ...vars, ...VARS }
  // Alone, without GIT_DIR, so that git still looks at who owns the repository.
  if (workTree) env.GIT_WORK_TREE = workTree
  const settings = [...CONFIG, ...config]
  env.GIT_CONFIG_COUNT = String(settings.length)
  settings.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key
    env[`GIT_CONFIG_VALUE_${i}`] = value
  })
  let r
  try {
    r = await tool('git', [...(folder ? ['-C', folder] : []), ...args], {
      env, roots: session.roots, timeoutMs: end - Date.now(), input, onStdout, buffer: buffer || exact,
    })
  } catch (e) {
    if (e.code === 'E2BIG' && config.length) throw fail('UNSAFE_CONFIG', 'too many filters or hooks')
    throw e
  }
  if (r.missing) throw fail('NO_GIT', 'no git outside the project')
  if (r.timedOut) throw fail('TIMEOUT', 'git took too long')
  if (r.code !== 0) {
    const e = r.code === null ? fail('SIGNAL', `git ended by ${r.signal}`) : fail(r.code, `git failed (exit ${r.code})`)
    // Hidden, so that no one prints it by accident: it may quote the project.
    throw Object.defineProperty(e, 'stderr', { value: r.stderr, enumerable: false })
  }
  if (r.stderr) onWarnings?.(r.stderr)
  return buffer ? r.stdout : (exact ? exactText(r.stdout) : r.stdout).replace(/\n$/, '')
}

// Each git file is asked for its version once. Before 2.31 git knows nothing of GIT_CONFIG_COUNT,
// and none of the settings above would hold.
const versions = new Map()
const atLeast = ([major, minor], [wantMajor, wantMinor]) => major > wantMajor || (major === wantMajor && minor >= wantMinor)
async function readVersion(session, end) {
  const file = findTool('git', baseEnv(session).PATH, session.roots)
  if (!versions.has(file)) {
    const asking = spawnGit(session, ['--version'], { end })
      .then(text => (text.match(/^git version (\d+)\.(\d+)/) ?? [0, 0, 0]).slice(1).map(Number))
    versions.set(file, asking)
    asking.catch(() => versions.delete(file))
  }
  const version = await versions.get(file)
  if (!atLeast(version, OLDEST_GIT)) throw fail('OLD_GIT', 'git is older than 2.40')
  return version
}

// {config, partial}: the settings that empty every filter driver and switch off every hook git
// knows in this folder, and whether any setting speaks of a partial clone. A linked worktree can
// have some of its own. core.hooksPath does not reach hooks in the settings.
const PROGRAMS = '^(filter[.]|hook[.]|extensions[.](partialclone|refstorage)$|remote[.].*[.](promisor|partialclonefilter)$)'
async function readPrograms(session, at, end) {
  let out
  try {
    out = await spawnGit(session, ['config', '-z', '--get-regexp', PROGRAMS], { ...at, end, buffer: true })
  } catch (e) {
    if (e.code === 1) return { config: [], partial: false }
    throw e
  }
  const names = new Set()
  let partial = false
  // "<key>\n<value>", or "<key>" alone. A key holds no newline; a value need not be valid text.
  for (const entry of out.toString('latin1').split('\0').filter(Boolean)) {
    const [latin, value = ''] = entry.split(/\n([\s\S]*)/)
    const key = exactText(Buffer.from(latin, 'latin1'))
    if (key === 'extensions.refstorage') {
      // <format>://<folder> takes the refs from any folder.
      if (value.includes(':')) throw fail('UNSAFE_CONFIG', 'the refs are kept outside the git folder')
      continue
    }
    if (/^(?:extensions|remote)\./.test(key)) { partial = true; continue }
    // <section>.<name>.<variable>; the name may be empty and may hold dots.
    const last = key.lastIndexOf('.')
    if (last > key.indexOf('.')) names.add(key.slice(0, last))
  }
  const config = [...names].flatMap(name => (name.startsWith('hook.')
    ? [[`${name}.enabled`, 'false']]
    : [[`${name}.clean`, ''], [`${name}.smudge`, ''], [`${name}.process`, ''], [`${name}.required`, 'false']]))
  return { config, partial }
}

// What git must be told in a folder, found out once per folder and before any command that reads
// an object: {workTree, gitDir, config, shallow, noWork}. noWork: git sees no working folder here.
function placeOf(session, folder, end) {
  const { places } = session
  if (!places.has(folder)) {
    const looking = lookAround(session, folder, end)
    places.set(folder, looking)
    looking.catch(() => places.delete(folder))
  }
  return places.get(folder)
}

async function lookAround(session, folder, end) {
  const version = await readVersion(session, end)
  // Without a work tree of ours: with one given, git calls no repository bare. A path is last, and
  // alone, because it may hold a newline.
  const [out, commonDir, { config, partial }] = await Promise.all([
    spawnGit(session, ['rev-parse', '--is-bare-repository', '--is-inside-git-dir', '--is-shallow-repository', '--absolute-git-dir'], { folder, end, exact: true }),
    spawnGit(session, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { folder, end, exact: true }),
    readPrograms(session, { folder }, end),
  ])
  if (partial && !atLeast(version, OLDEST_FOR_PARTIAL)) throw fail('OLD_GIT', 'a partial clone needs git 2.45')
  const [bare, inGitDir, shallow, ...rest] = out.split('\n')
  if ([bare, inGitDir, shallow].some(word => word !== 'true' && word !== 'false')) throw fail('UNSAFE_CONFIG', 'git gave an unknown answer')
  const gitDir = realPath(rest.join('\n'))
  try {
    const workTree = await confirm(session, { folder, gitDir, common: realPath(commonDir), bare: bare === 'true' }, end)
    return { workTree, gitDir, config, shallow: shallow === 'true', noWork: bare === 'true' || inGitDir === 'true' }
  } catch (e) {
    if (bare === 'true') e.bare = true // openRepo has another answer then
    throw e
  }
}

// The folder that git has to take for the working folder; in a bare repository, the one we are in.
// A .git file, a link or a commondir can name the git folder of any other repository, and the scan
// would list that one. So the git folder has to point back at the working folder, and nothing that
// git reads in it may lead out of it.
async function confirm(session, { folder, gitDir, common, bare }, end) {
  const refuse = detail => { throw fail('UNSAFE_CONFIG', 'the git folder does not belong to this folder', detail) }
  if (gitDir === null || commonOf(gitDir) !== common) refuse()
  let workTree
  if (bare && upFrom(folder).includes(gitDir)) {
    if (common !== gitDir) refuse()
    workTree = folder
  } else {
    // git's own answer decides which .git counts, and the file system which folder that is:
    // core.worktree could name any folder of the owner's.
    workTree = holdersOf(folder).find(p => gitDirAt(p) === gitDir)
    if (!workTree) refuse()
    await confirmBack(session, { workTree, gitDir, common, refuse }, end)
  }
  checkLinks(session, common, gitDir, end)
  return workTree
}

async function confirmBack(session, { workTree, gitDir, common, refuse }, end) {
  if (common !== gitDir) {
    if (path.dirname(gitDir) !== path.join(common, 'worktrees')) refuse()
    const recorded = recordedFolder(gitDir)
    if (recorded === workTree) return
    // While the worktree is still where the record says, this folder is a copy or a stranger.
    refuse(recorded && gitDirAt(recorded) === gitDir ? undefined : 'worktree-moved')
  }
  if (gitDir === path.join(workTree, '.git')) return
  if (path.basename(gitDir) === '.git') refuse()
  // A submodule. A separate git folder does not name its working folder unless the owner says so.
  let named
  try {
    named = await spawnGit(session, ['config', '--get', 'core.worktree'], { folder: workTree, end, exact: true })
  } catch (e) {
    if (e.code !== 1) throw e
    refuse('separate-git-dir')
  }
  if (realFrom(gitDir, named) !== workTree) refuse()
}

async function run(session, cwd, args, { timeoutMs = CALL_MS, env, vars, input, onStdout, onWarnings, buffer, exact } = {}) {
  if (env !== undefined) throw new TypeError('git: use vars, not env, for the variables of one call')
  const safe = checkedArgs(args, vars)
  const end = Math.min(Date.now() + timeoutMs, session.deadline)
  const folder = realPath(cwd) ?? path.resolve(cwd)
  const { workTree, config } = await placeOf(session, folder, end)
  return spawnGit(session, safe, { folder, workTree, end, config, vars, input, onStdout, onWarnings, buffer, exact })
}

export async function readGit(cwd, args, { env, roots = [], ...opts } = {}) {
  const session = newSession(cwd, env)
  session.roots.push(...roots)
  return run(session, cwd, args, opts)
}

// ---------------------------------------------------------------- file versions

export async function readBlobs(cwd, oids, onBlob, { deadline = Infinity, env } = {}) {
  const asked = [] // sent to git and not answered yet, oldest first
  async function* lines() {
    let batch = []
    for await (const oid of oids) {
      // Anything else could name a file or a branch of the project.
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new TypeError('readBlobs: not a full object id')
      asked.push(oid)
      if (batch.push(oid) === OIDS_PER_WRITE) { yield `${batch.join('\n')}\n`; batch = [] }
    }
    if (batch.length) yield `${batch.join('\n')}\n`
  }

  let head = '', body = null, left = 0, filled = 0, next = 0
  const answer = async (...found) => {
    const oid = asked[next++]
    if (next === 10000) { asked.splice(0, next); next = 0 }
    await onBlob(oid, ...found)
    // A chain of answers that are ready at once would keep the timer of `tool` from firing.
    if (Date.now() >= deadline) throw fail('TIMEOUT', 'reading versions took too long')
  }
  // The stream is, per object, "<oid> <type> <size>\n<content>\n" or "<oid> missing\n".
  const onStdout = async piece => {
    let at = 0
    while (at < piece.length) {
      if (left === 0) {
        const nl = piece.indexOf(10, at)
        head += piece.toString('latin1', at, nl === -1 ? piece.length : nl)
        if (nl === -1) return
        at = nl + 1
        const [oid, type, size] = head.split(' ')
        head = ''
        if (oid !== asked[next]) throw fail('BAD_OUTPUT', 'git answered out of order')
        if (type === 'missing') { await answer(null, 'missing'); continue }
        if (!/^\d+$/.test(size)) throw fail('BAD_OUTPUT', 'git gave an unknown answer')
        left = Number(size) + 1 // with the newline after the content
        filled = 0
        body = left > MAX_BLOB ? null : Buffer.allocUnsafe(left)
      }
      const n = Math.min(left, piece.length - at)
      if (body) piece.copy(body, filled, at, at + n)
      filled += n
      left -= n
      at += n
      if (left === 0) {
        const found = body ? [body.subarray(0, -1)] : [null, 'too-big']
        body = null
        await answer(...found)
      }
    }
  }
  const session = newSession(cwd, env, deadline)
  await run(session, cwd, ['cat-file', '--batch'], { input: lines(), onStdout, timeoutMs: Infinity })
  if (next !== asked.length || left) throw fail('BAD_OUTPUT', 'git did not answer for every version')
}

// ---------------------------------------------------------------- a repository

export async function openRepo(dir, { env, deadline, maxFolders } = {}) {
  const here = realPath(dir)
  const holders = here ? holdersOf(here) : []
  if (!holders.length) throw fail('NOT_A_REPO', 'no .git here or above')
  const session = newSession(here, env, deadline, maxFolders)
  // git's own folder first in PATH: /usr/bin/git on macOS is a stub that looks for it each time.
  session.execPath = await spawnGit(session, ['--exec-path'], { exact: true, end: Math.min(Date.now() + CALL_MS, session.deadline) })
  if (isInside(session.execPath, session.roots)) throw fail('UNSAFE_CONFIG', 'git itself lies in the project')
  const { workTree: top, gitDir, shallow } = await firstLook(session, here)
  const git = (args, opts) => run(session, top, args, opts)
  const ask = args => git(args, { exact: true })
  const common = commonOf(gitDir)

  const [listed, settings, names] = await Promise.all([
    ask(['worktree', 'list', '--porcelain', '-z']), readSettings(ask), ask(['remote']),
  ])
  const worktrees = parseWorktrees(listed, { common, top, gitDir, settings })
  checkGitItself(session, worktrees)
  const current = worktrees.find(w => w.path === top)
  if (!current) throw fail('UNSAFE_CONFIG', 'git does not list the folder it reads')
  const remotes = []
  for (const name of names.split('\n').filter(Boolean)) remotes.push(await readRemote(ask, session, name, settings))
  return {
    top, common, shallow, roots: session.roots, head: current.head, branch: current.branch,
    partial: isPartial(settings), worktrees, remotes,
    git,
    gitIn: (cwd, args, opts) => run(session, cwd, args, opts),
  }
}

export function nearby(dir) {
  try {
    const here = realPath(dir), [top] = here ? holdersOf(here) : [], gitDir = top && gitDirAt(top)
    if (!gitDir || !statOf(path.join(gitDir, 'HEAD'))) return null
    const log = readInside(gitDir, 'logs/HEAD', { last: 4096 })
    const lastWork = Number(/> (\d{1,12}) [+-]\d{4}(?:\t|$)/.exec(log.ok ? log.text.trimEnd().split('\n').at(-1) : '')?.[1] ?? 0) * 1000
    return { top, common: commonOf(gitDir), wt: worktreeId(top), worktrees: [{ path: top }], lastWork }
  } catch (e) {
    if (e.code === 'UNSAFE_CONFIG') return null
    throw e
  }
}

const worktreeId = folder => crypto.createHash('sha256').update(folder).digest('hex').slice(0, 8)
const shortBranch = ref => ref && ref.replace(/^refs\/heads\//, '')

// placeOf, with the codes of openRepo.
async function firstLook(session, here) {
  let place
  try {
    place = await placeOf(session, here, Math.min(Date.now() + CALL_MS, session.deadline))
  } catch (e) {
    // A bare repository, or the folder around one.
    if (e.bare && e.code === 'UNSAFE_CONFIG') throw fail('NOT_A_REPO', 'no working folder here')
    if (typeof e.code !== 'number') throw e
    if (e.stderr.includes('dubious ownership')) throw fail('NOT_OWNED', 'the repository belongs to another user')
    // The second is what git says since 2.56 when .git is a file and the folder that it names is gone.
    if (/not a git repository|gitfile does not point to a valid repository/.test(e.stderr)) throw fail('NOT_A_REPO', 'not a git repository')
    throw fail('UNSAFE_CONFIG', 'git cannot read the configuration')
  }
  if (place.noWork) throw fail('NOT_A_REPO', 'no working folder here')
  return place
}

// [[key, value]] of the settings that openRepo looks at; value is null for a key without one.
async function readSettings(ask) {
  let out = ''
  try { out = await ask(['config', '-z', '--get-regexp', '^(remote[.]|extensions[.]|core[.]worktree$)']) } catch (e) {
    if (e.code !== 1) throw e // 1: there are none
  }
  return out.split('\0').filter(Boolean).map(entry => {
    const nl = entry.indexOf('\n')
    return nl === -1 ? [entry, null] : [entry.slice(0, nl), entry.slice(nl + 1)]
  })
}

const isPartial = settings => settings.some(([key, value]) =>
  key === 'extensions.partialclone' || /^remote\..*\.partialclonefilter$/s.test(key)
  || (/^remote\..*\.promisor$/s.test(key) && !/^(?:false|no|off|0|)$/i.test(value ?? 'true')))

// {folder, path}: the folder that `worktree list` names, null when it is gone, and its path. Before 2.48 git
// gives the text of the record as it is. A relative one leads from the record, but which record it was, git does not say.
function placeNamed(common, named) {
  if (path.isAbsolute(named)) return { folder: realPath(named), path: named }
  const { folder: records, names } = recordsOf(common)
  const places = new Map(names.map(name => path.join(records, name))
    .filter(record => recordText(record) === named)
    .map(record => [recordedFolder(record) ?? path.resolve(record, named), recordedFolder(record)]))
  if (places.size !== 1) throw fail('UNSAFE_CONFIG', 'git names a worktree by a path that no record explains')
  const [[place, folder]] = places
  return { folder, path: place }
}

function parseWorktrees(text, { common, top, gitDir, settings }) {
  const out = []
  text.split('\0\0').filter(Boolean).forEach((entry, i) => {
    const facts = new Map(entry.split('\0').filter(Boolean).map(line => {
      const space = line.indexOf(' ')
      return space === -1 ? [line, ''] : [line.slice(0, space), line.slice(space + 1)]
    }))
    if (facts.has('bare')) return
    const main = i === 0
    const named = placeNamed(common, facts.get('worktree'))
    let { folder } = named
    const owned = folder && gitDirAt(folder)
    let there = Boolean(owned) && (main ? owned === common : path.dirname(owned) === path.join(common, 'worktrees'))
    if (main && !there) {
      // For a submodule or a separate git folder git names that folder. The working folder is the
      // one we stand in, or the one that core.worktree names.
      const set = settings.findLast(([key]) => key === 'core.worktree')?.[1]
      if (gitDir !== common && !set) throw fail('UNSAFE_CONFIG', 'nothing says where the main working folder is', 'separate-git-dir')
      folder = gitDir === common ? top : realFrom(common, set)
      there = folder !== null && gitDirAt(folder) === common
      if (!there) folder ??= path.resolve(common, set)
    }
    const shown = folder ?? named.path
    const head = facts.get('HEAD')
    // git shows a branch that it cannot read like one without a commit, but without its name.
    if (!facts.has('branch') && !facts.has('detached')) throw fail('UNSAFE_CONFIG', 'a branch cannot be read', 'broken-ref')
    out.push({
      path: shown,
      id: worktreeId(shown),
      head: head && !/^0+$/.test(head) ? head : null,
      branch: shortBranch(facts.get('branch') ?? null),
      detached: facts.has('detached'),
      locked: facts.has('locked'),
      prunable: !there,
      main,
    })
  })
  return out
}

// git's own list may name a worktree that the files did not. If the git that has been running
// lies in one, nothing it said can be believed.
function checkGitItself(session, worktrees) {
  const { PATH } = baseEnv(session)
  const used = findTool('git', PATH, session.roots)
  session.roots = [...new Set([...session.roots, ...worktrees.map(w => w.path)])]
  if (findTool('git', PATH, session.roots) !== used) throw fail('UNSAFE_CONFIG', 'git itself lies in a worktree of the project')
}

// ---------------------------------------------------------------- remotes

async function readRemote(ask, session, name, settings) {
  // A remote git cannot give a URL for is still listed, and proves nothing.
  const urlsOf = async (...how) => {
    try { return (await ask(['remote', 'get-url', ...how, '--', name])).split('\n').filter(Boolean) } catch (e) {
      if (typeof e.code === 'number') return []
      throw e
    }
  }
  const [[url = ''], pushUrls] = await Promise.all([urlsOf(), urlsOf('--push', '--all')])
  const { env, roots, deadline } = session
  const isOwn = hasPlainRefs(name, settings), believed = url !== '' && pushUrls.length > 0 && isOwn
    && await samePlace(url, pushUrls, { env, roots, timeoutMs: Math.min(3000, deadline - Date.now()) })
  // git writes these refs after a fetch and after a push. Many forks have a word such as no_push as the
  // push address, which leads nowhere, so that no push to it can work.
  const isNowhere = to => to === '/dev/null' || (!to.includes('/') && isFolder(to) && !roots.some(root => [to, `${to}.git`].some(name => fs.existsSync(path.join(root, name)))))
  const isHeld = believed ? isOffsite(url) : isOffsite(url) && isOwn
    && await areElsewhere([url, ...pushUrls.filter(to => !isNowhere(to))], { env, roots, timeoutMs: Math.min(3000, deadline - Date.now()) })
  return { name, url, pushUrls, offsite: isOffsite(url), refs: believed ? `refs/remotes/${name}/` : null, holds: isHeld ? `refs/remotes/${name}/` : null, ownRefs: isOwn ? `refs/remotes/${name}/` : null }
}
