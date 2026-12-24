// scripts/lib/doctor/git-read.mjs
// How the doctor reads a git repository that may be hostile. Its configuration can name programs
// (filters, hooks, a file monitor, a signature checker, a transport), so each call switches all
// of them off, fetches nothing, takes no lock and has a time limit.
//
// findRoots(dir, {env}) -> [path]: the folders nothing may be run from: dir, each parent that
//   holds a .git, the main checkout and every linked worktree. Found by reading files, before git
//   runs. Throws UNSAFE_CONFIG when a file it needs cannot be read (over 64 KB, for example), when
//   there are more than 1,000 worktree records, or when one that its folder does not confirm names
//   a folder that holds the owner's git or a folder of PATH.
// readGit(cwd, args, {input, onStdout, buffer, env, vars, timeoutMs = 10000}) -> Promise<string |
//   Buffer>: stdout, as text without its one trailing newline. env is the owner's environment
//   (default process.env), of which git sees what childEnv keeps. vars are variables for this
//   call, only those in VAR_NAMES. Only the commands and options in COMMANDS are run, and only
//   ones that read; anything else is a TypeError. `commit-tree` needs a GIT_OBJECT_DIRECTORY of
//   its own in vars. The working folder is the one that holds the .git, whatever core.worktree
//   says. Throws with code TIMEOUT, UNSAFE_CONFIG (a filter or hook that cannot be switched off,
//   or a folder that is not confirmed, see below), NO_GIT (none outside the project), OLD_GIT
//   (below 2.40, and below 2.45 for a partial clone), SIGNAL, or git's exit status.
//   A folder is confirmed when .git is a folder of its own; when it is a linked worktree and the
//   record in the main repository names it; or when it is a submodule and core.worktree of its git
//   folder leads back to it. Otherwise .git could send us to any other repository. The error has
//   detail 'worktree-moved' (moved by hand: `git worktree repair` helps) or 'separate-git-dir'
//   (made with --separate-git-dir, which leaves no way back: refused, unless its core.worktree is
//   set to the folder), or none.
// readBlobs(cwd, oids, onBlob, {deadline, env}) -> Promise<void>: onBlob(oid, Buffer) for each
//   full object id, in the given order, one at a time; the Buffer is null for an object that this
//   clone does not hold or that is over 64 MB. oids is a sync or async iterable. Throws TIMEOUT
//   at deadline, and what readGit throws.
// openRepo(dir, {env, deadline}) -> Promise<Repo>; throws NOT_A_REPO, NOT_OWNED, TIMEOUT,
//   UNSAFE_CONFIG, NO_GIT or OLD_GIT. deadline, here and above, is in milliseconds as Date.now()
//   gives.
//   Repo = {top, common, head, branch, shallow, partial, roots, git(args, opts?),
//     gitIn(cwd, args, opts?),
//     worktrees: [{path, id, head, branch, detached, locked, prunable, main}],
//     remotes: [{name, url, pushUrls, offsite, refs}]}
//   git and gitIn take the options of readGit except env, and end at the deadline in any case. A
//   branch is named without refs/heads/. A worktree whose folder is gone, or now belongs to
//   another repository, is prunable. refs is 'refs/remotes/<name>/', or null when a ref below it
//   does not prove that a commit is at url.
import { isUtf8 } from 'node:buffer'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { childEnv, findTool, isInside, tool } from './exec.mjs'
import { listInside, readInside } from './read.mjs'
import { hasPlainRefs, isOffsite, samePlace } from './remote.mjs'

const CALL_MS = 10000
const MAX_WORKTREES = 1000
const OLDEST_GIT = [2, 40]
const OLDEST_FOR_PARTIAL = [2, 45] // the first with GIT_NO_LAZY_FETCH
const MAX_BLOB = 64 * 1024 * 1024
const OIDS_PER_WRITE = 500

// LC_ALL: "dubious ownership" is recognised by its text. The two ASKPASS programs only fail.
const VARS = Object.freeze({
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', GIT_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_TRACE2: '0', GIT_TRACE2_PERF: '0',
  GIT_TRACE2_EVENT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false', LC_ALL: 'C',
})
const CONFIG = Object.freeze([
  ['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'], ['core.untrackedCache', 'false'],
  ['core.pager', 'cat'], ['core.quotePath', 'true'], ['color.ui', 'never'],
  ['log.showSignature', 'false'], ['log.showRoot', 'true'], ['submodule.recurse', 'false'],
  ['protocol.allow', 'never'], ['diff.external', ''], ['credential.helper', ''],
  ['core.askPass', ''], ['fetch.bundleURI', ''],
  // These two start a git in a submodule, which drops our settings and obeys the submodule's own.
  ['status.submoduleSummary', 'false'], ['diff.submodule', 'short'],
])

// The variables one call may add. None of them can name a program or undo a setting above.
const VAR_NAMES = /^GIT_(?:(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/

// A format of our own: not empty, it holds a % or starts with format:, so that git does not look
// the name up in the project's settings. No signature (starts gpg) and no description (starts git).
const FORMAT = String.raw`(?:|(?=t?format:|[\s\S]*%)(?![\s\S]*%[-+ ]?(?:G|\(describe))[\s\S]*)`
const REF_FORMAT = String.raw`=(?![\s\S]*(?:signature|describe))[\s\S]*`
const RANGE = '--all|--not|--stdin|--(?:branches|remotes|tags|glob|exclude)(?:=.*)?|--reflog|-\\d+|-n|--max-count=\\d+|--(?:since|until|after|before)=.*'
  + '|--(?:no-)?merges|--first-parent|--no-walk|--reverse|--(?:topo|date|author-date)-order|--boundary'
const only = (...options) => new RegExp(`^(?:${options.join('|')})$`)

// Each command the doctor runs: `options`, every option it may get, spelled out, because git also
// takes any clear beginning of one; `first`, what goes in front; `check`, what else must hold.
// An option that starts a program of the project, prints a patch or writes does not belong here.
const COMMANDS = {
  // Without dirty, git starts a second git in each submodule.
  status: {
    options: only(
      '--porcelain(?:=(?:v?[12]))?', '-z', '--branch', '--untracked-files=(?:all|normal|no)', '--no-renames',
      '--ignored(?:=\\w+)?', '--ignore-submodules=(?:dirty|all)',
    ),
    first: ['--ignore-submodules=dirty'],
    check: ({ options }) => options.some(o => o.startsWith('--porcelain')),
  },
  // The format in front replaces the project's format.pretty; the caller's own comes later and wins.
  log: {
    options: only(
      RANGE, '--raw', '--name-only', '--name-status', '-z', '-c', '-m', '--root', '--no-renames', '--no-abbrev',
      '--diff-filter=\\w+', '--ignore-submodules=\\w+', `--(?:format|pretty)=${FORMAT}`,
    ),
    first: ['--no-ext-diff', '--no-textconv', '--format=medium'],
    // Alone, -c and -m ask for a patch.
    check: ({ options }) => !options.some(o => o === '-c' || o === '-m') || options.some(o => /^--(?:raw|name-only|name-status)$/.test(o)),
  },
  'rev-list': { options: only(
    RANGE, '--objects', '--missing=print', '--parents', '--children', '--timestamp', '--count', '--walk-reflogs',
    '-g', '--no-object-names', '--left-right',
  ) },
  'rev-parse': { options: only(
    '--verify', '--quiet', '-q', '--short(?:=\\d+)?', '--is-[a-z-]+', '--absolute-git-dir', '--git-dir',
    '--git-common-dir', '--git-path', '--show-(?:toplevel|prefix|cdup|object-format)', '--path-format=\\w+',
    '--abbrev-ref', '--symbolic-full-name',
  ) },
  'cat-file': { options: only('-[ptse]', '--batch(?:-check)?(?:=.*)?', '--buffer', '--unordered', '-[zZ]') },
  'ls-files': { options: only(
    '-[sztcoivu]',
    '--(?:stage|cached|others|ignored|deleted|unmerged|exclude-standard|full-name|directory|no-empty-directory|error-unmatch)',
  ) },
  'ls-tree': { options: only('-[zrtdl]', '--(?:long|name-only|object-only|full-tree|full-name)') },
  'for-each-ref': { options: only(
    `--format${REF_FORMAT}`, `--sort${REF_FORMAT}`, '--count=\\d+', '--(?:no-)?(?:contains|merged)(?:=.*)?',
    '--points-at=.*', '--exclude=.*',
  ) },
  'merge-base': { options: only('--is-ancestor', '--all', '-a', '--octopus') },
  'check-attr': { options: only('-z', '--stdin', '-a', '--all', '--cached') },
  cherry: { options: only('-v') },
  // Only staged and saved versions, so that no file is opened. No O (a pager) and no f (a file).
  grep: {
    options: only(
      '--cached', '--no-textconv', '-[zoawEFGPinlLhHcqvI]+', '-e',
      '--(?:and|or|not|all-match|full-name|line-number|column|only-matching|null|text|ignore-case|word-regexp|name-only|count)',
    ),
    values: ['-e'],
    first: ['--no-textconv'],
    check: ({ options }) => options.includes('--cached'),
  },
  config: {
    options: only(
      '--(?:get|get-all|get-regexp|list)', '-l', '-z', '--null', '--name-only', '--show-(?:origin|scope)',
      '--type=(?:bool|int|bool-or-int|path)', '--bool', '--local', '--worktree',
    ),
    check: ({ options }) => options.some(o => /^(?:--get.*|--list|-l)$/.test(o)),
  },
  remote: {
    options: only('--push', '--all'),
    check: ({ words, args }) => args.length === 0 || (args[0] === 'get-url' && words.length === 2),
  },
  worktree: { options: only('--porcelain', '-z'), check: ({ args }) => args[0] === 'list' },
  'symbolic-ref': { options: only('--quiet', '-q', '--short'), check: ({ words }) => words.length === 1 },
  // Writes one object, so never into the project.
  'commit-tree': { options: only('-p', '-m'), values: ['-p', '-m'], check: ({ vars }) => Boolean(vars?.GIT_OBJECT_DIRECTORY) },
}

const fail = (code, message, detail) => Object.assign(new Error(message), detail ? { code, detail } : { code })

// ---------------------------------------------------------------- the file system, before git

const realPath = file => { try { return fs.realpathSync.native(file) } catch { return null } }

// A small file of a git folder, or null when it is not there. git follows links here, so they are
// resolved first. One that we cannot read may still mean something to git, so it is no null.
function readMeta(file) {
  const real = realPath(file)
  if (real === null) return null
  const r = readInside(path.dirname(real), path.basename(real), { max: 64 * 1024 })
  if (!r.ok) throw fail('UNSAFE_CONFIG', 'a file of the git folder cannot be read')
  return r.text.replace(/[\r\n]+$/, '')
}

// The git folder that <folder>/.git is or names, links resolved; null when there is none.
function gitDirAt(folder) {
  const dot = realPath(path.join(folder, '.git'))
  if (dot === null) return null
  if (fs.statSync(dot).isDirectory()) return dot
  const named = readMeta(dot)?.match(/^gitdir: ([\s\S]+)$/)
  return named ? realPath(path.resolve(folder, named[1])) : null
}

function commonOf(gitDir) {
  const named = readMeta(path.join(gitDir, 'commondir'))
  return (named && realPath(path.resolve(gitDir, named))) || gitDir
}

const upFrom = dir => { const up = path.dirname(dir); return up === dir ? [dir] : [dir, ...upFrom(up)] }
const holdersOf = dir => upFrom(dir).filter(p => fs.existsSync(path.join(p, '.git')))

// The folder that a worktree record names; null when it is gone.
function recordedFolder(record) {
  const dotGit = readMeta(path.join(record, 'gitdir'))
  return dotGit && realPath(path.dirname(path.resolve(record, dotGit)))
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
    const records = realPath(path.join(common, 'worktrees'))
    const names = (records && listInside(records).names) || []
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

// What the calls of one repository share: {env, roots, deadline, execPath?, places: Map}. places
// holds a promise of placeOf per folder.
function newSession(dir, env = process.env, deadline = Infinity) {
  return { env, roots: findRoots(dir, { env }), deadline, places: new Map() }
}

function baseEnv({ env, roots, execPath }) {
  const out = childEnv(env, roots)
  if (execPath) out.PATH = `${execPath}:${out.PATH}`
  return out
}

// folder is where git runs, and workTree what it takes for the working folder; without them it
// runs in / and finds no repository.
async function spawnGit(session, args, { end, folder, workTree, config = [], vars, input, onStdout, buffer = false }) {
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
      env, roots: session.roots, timeoutMs: end - Date.now(), input, onStdout, buffer,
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
  return buffer ? r.stdout : r.stdout.replace(/\n$/, '')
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
const PROGRAMS = '^(filter[.]|hook[.]|extensions[.]partialclone$|remote[.].*[.](promisor|partialclonefilter)$)'
async function readPrograms(session, at, end) {
  let out
  try {
    out = await spawnGit(session, ['config', '-z', '--name-only', '--get-regexp', PROGRAMS], { ...at, end, buffer: true })
  } catch (e) {
    if (e.code === 1) return { config: [], partial: false }
    throw e
  }
  if (!isUtf8(out)) throw fail('UNSAFE_CONFIG', 'the name of a filter or hook is not valid text')
  const names = new Set()
  let partial = false
  for (const key of out.toString('utf8').split('\0').filter(Boolean)) {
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
  // Without a work tree of ours: with one given, git calls no repository bare. The path is last
  // because it may hold a newline.
  const [out, { config, partial }] = await Promise.all([
    spawnGit(session, ['rev-parse', '--is-bare-repository', '--is-inside-git-dir', '--is-shallow-repository', '--absolute-git-dir'], { folder, end }),
    readPrograms(session, { folder }, end),
  ])
  if (partial && !atLeast(version, OLDEST_FOR_PARTIAL)) throw fail('OLD_GIT', 'a partial clone needs git 2.45')
  const [bare, inGitDir, shallow, ...rest] = out.split('\n')
  const gitDir = realPath(rest.join('\n'))
  const facts = { gitDir, config, shallow: shallow === 'true', noWork: bare === 'true' || inGitDir === 'true' }
  // git's own answer decides which .git counts, and the file system which folder that is:
  // core.worktree could name any folder of the owner's.
  const workTree = holdersOf(folder).find(p => gitDirAt(p) === gitDir)
  if (!workTree) {
    if (bare === 'true') return { ...facts, workTree: folder }
    throw fail('UNSAFE_CONFIG', 'git reads a repository that no .git here names')
  }
  await confirm(session, workTree, gitDir, end)
  return { ...facts, workTree }
}

// A .git file, a link or a commondir can name the git folder of any other repository, and the scan
// would list that one. So the git folder has to point back at the working folder.
async function confirm(session, workTree, gitDir, end) {
  const refuse = detail => { throw fail('UNSAFE_CONFIG', 'the git folder does not belong to this folder', detail) }
  const common = commonOf(gitDir)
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
    named = await spawnGit(session, ['config', '--get', 'core.worktree'], { folder: workTree, end })
  } catch (e) {
    if (e.code !== 1) throw e
    refuse('separate-git-dir')
  }
  if (realPath(path.resolve(gitDir, named)) !== workTree) refuse()
}

// The arguments for git, or a TypeError for what COMMANDS does not know.
function guarded([command, ...args], vars) {
  const known = Object.hasOwn(COMMANDS, command ?? '') ? COMMANDS[command] : null
  if (!known) throw new TypeError(`git ${command}: not a command the doctor may run`)
  const options = [], words = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') { words.push(...args.slice(i + 1)); break }
    if (!args[i].startsWith('-')) { words.push(args[i]); continue }
    if (!known.options.test(args[i])) throw new TypeError(`git ${command}: an option the doctor may not use: ${args[i]}`)
    options.push(args[i])
    if (known.values?.includes(args[i])) i++
  }
  if (known.check && !known.check({ options, words, args, vars })) throw new TypeError(`git ${command}: not a form the doctor may use`)
  return [command, ...(known.first ?? []), ...args]
}

async function run(session, cwd, args, { timeoutMs = CALL_MS, env, vars, input, onStdout, buffer } = {}) {
  if (env !== undefined) throw new TypeError('git: use vars, not env, for the variables of one call')
  for (const name of Object.keys(vars ?? {})) if (!VAR_NAMES.test(name)) throw new TypeError(`git: ${name} may not be set`)
  const safe = guarded(args, vars)
  const end = Math.min(Date.now() + timeoutMs, session.deadline)
  const folder = realPath(cwd) ?? path.resolve(cwd)
  const { workTree, config } = await placeOf(session, folder, end)
  return spawnGit(session, safe, { folder, workTree, end, config, vars, input, onStdout, buffer })
}

export async function readGit(cwd, args, { env, ...opts } = {}) {
  return run(newSession(cwd, env), cwd, args, opts)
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
  const answer = async bytes => {
    const oid = asked[next++]
    if (next === 10000) { asked.splice(0, next); next = 0 }
    await onBlob(oid, bytes)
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
        if (type === 'missing') { await answer(null); continue }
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
        const bytes = body && body.subarray(0, -1)
        body = null
        await answer(bytes)
      }
    }
  }
  const session = newSession(cwd, env, deadline)
  await run(session, cwd, ['cat-file', '--batch'], { input: lines(), onStdout, timeoutMs: Infinity })
  if (next !== asked.length || left) throw fail('BAD_OUTPUT', 'git did not answer for every version')
}

// ---------------------------------------------------------------- a repository

export async function openRepo(dir, { env, deadline } = {}) {
  const here = realPath(dir)
  const holders = here ? holdersOf(here) : []
  if (!holders.length) throw fail('NOT_A_REPO', 'no .git here or above')
  const session = newSession(here, env, deadline)
  // git's own folder first in PATH: /usr/bin/git on macOS is a stub that looks for it each time.
  session.execPath = await spawnGit(session, ['--exec-path'], { end: Math.min(Date.now() + CALL_MS, session.deadline) })
  if (isInside(session.execPath, session.roots)) throw fail('UNSAFE_CONFIG', 'git itself lies in the project')
  const { workTree: top, gitDir, shallow } = await firstLook(session, here)
  const git = (args, opts) => run(session, top, args, opts)
  const common = commonOf(gitDir)

  const [listed, settings, names] = await Promise.all([
    git(['worktree', 'list', '--porcelain', '-z']), readSettings(git), git(['remote']),
  ])
  const worktrees = parseWorktrees(listed, { common, top, gitDir })
  checkGitItself(session, worktrees)
  const current = worktrees.find(w => w.path === top)
  const remotes = []
  for (const name of names.split('\n').filter(Boolean)) remotes.push(await readRemote(git, session, name, settings))
  return {
    top, common, shallow, roots: session.roots,
    head: current ? current.head : await orNull(git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])),
    branch: current ? current.branch : shortBranch(await orNull(git(['symbolic-ref', '--quiet', 'HEAD']))),
    partial: isPartial(settings), worktrees, remotes,
    git,
    gitIn: (cwd, args, opts) => run(session, cwd, args, opts),
  }
}

const orNull = call => call.catch(e => { if (e.code === 1) return null; throw e })
const shortBranch = ref => ref && ref.replace(/^refs\/heads\//, '')

// placeOf, with the codes of openRepo.
async function firstLook(session, here) {
  let place
  try {
    place = await placeOf(session, here, Math.min(Date.now() + CALL_MS, session.deadline))
  } catch (e) {
    if (typeof e.code !== 'number') throw e
    if (e.stderr.includes('dubious ownership')) throw fail('NOT_OWNED', 'the repository belongs to another user')
    if (e.stderr.includes('not a git repository')) throw fail('NOT_A_REPO', 'not a git repository')
    throw fail('UNSAFE_CONFIG', 'git cannot read the configuration')
  }
  if (place.noWork) throw fail('NOT_A_REPO', 'no working folder here')
  return place
}

// [[key, value]] of the remote.* and extensions.* settings; value is null for a key without one.
async function readSettings(git) {
  const out = await orNull(git(['config', '-z', '--get-regexp', '^(remote|extensions)[.]']))
  return (out ?? '').split('\0').filter(Boolean).map(entry => {
    const nl = entry.indexOf('\n')
    return nl === -1 ? [entry, null] : [entry.slice(0, nl), entry.slice(nl + 1)]
  })
}

const isPartial = settings => settings.some(([key, value]) =>
  key === 'extensions.partialclone' || /^remote\..*\.partialclonefilter$/s.test(key)
  || (/^remote\..*\.promisor$/s.test(key) && !/^(?:false|no|off|0|)$/i.test(value ?? 'true')))

function parseWorktrees(text, { common, top, gitDir }) {
  const out = []
  text.split('\0\0').filter(Boolean).forEach((entry, i) => {
    const facts = new Map(entry.split('\0').filter(Boolean).map(line => {
      const space = line.indexOf(' ')
      return space === -1 ? [line, ''] : [line.slice(0, space), line.slice(space + 1)]
    }))
    if (facts.has('bare')) return
    const main = i === 0
    let folder = realPath(facts.get('worktree'))
    const owned = folder && gitDirAt(folder)
    let there = Boolean(owned) && (main ? owned === common : path.dirname(owned) === path.join(common, 'worktrees'))
    if (main && !there) {
      // For a submodule or a separate git folder git names that folder. The working folder is
      // known only when we stand in it.
      if (gitDir !== common) return
      folder = top
      there = true
    }
    const shown = folder ?? facts.get('worktree')
    const head = facts.get('HEAD')
    out.push({
      path: shown,
      id: crypto.createHash('sha256').update(shown).digest('hex').slice(0, 8),
      head: head && !/^0+$/.test(head) ? head : null,
      branch: shortBranch(facts.get('branch') ?? null),
      detached: facts.has('detached'),
      locked: facts.has('locked'),
      prunable: facts.has('prunable') || !there,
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

async function readRemote(git, session, name, settings) {
  // A remote git cannot give a URL for is still listed, and proves nothing.
  const urlsOf = async (...how) => {
    try { return (await git(['remote', 'get-url', ...how, '--', name])).split('\n').filter(Boolean) } catch (e) {
      if (typeof e.code === 'number') return []
      throw e
    }
  }
  const [[url = ''], pushUrls] = await Promise.all([urlsOf(), urlsOf('--push', '--all')])
  const { env, roots, deadline } = session
  const believed = url !== '' && pushUrls.length > 0 && hasPlainRefs(name, settings)
    && await samePlace(url, pushUrls, { env, roots, timeoutMs: Math.min(3000, deadline - Date.now()) })
  return { name, url, pushUrls, offsite: isOffsite(url), refs: believed ? `refs/remotes/${name}/` : null }
}
