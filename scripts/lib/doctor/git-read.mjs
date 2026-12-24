// scripts/lib/doctor/git-read.mjs
// How the doctor reads a git repository that may be hostile. Its configuration can name programs
// (filters, hooks, a file monitor, a signature checker, a transport), so each call switches all
// of them off, fetches nothing, takes no lock and has a time limit.
//
// findRoots(dir) -> [path]: the folders nothing may be run from: dir, each parent that holds a
//   .git, the main checkout and every linked worktree. Found by reading files, before git runs.
// readGit(cwd, args, {input, onStdout, buffer, env, vars, timeoutMs = 10000}) -> Promise<string |
//   Buffer>: stdout, as text without its one trailing newline. env is the owner's environment
//   (default process.env), of which git sees what childEnv keeps; vars are variables for this
//   call, and cannot undo the protection. Throws with code TIMEOUT, UNSAFE_CONFIG (a filter that
//   cannot be switched off), NO_GIT (none outside the project), SIGNAL, or git's exit status.
//   Commands that would run project code, or that the doctor must not use, are a TypeError.
// readBlobs(cwd, oids, onBlob, {deadline, env}) -> Promise<void>: onBlob(oid, Buffer) for each
//   full object id, in the given order, one at a time; the Buffer is null for an object that this
//   clone does not hold or that is over 64 MB. oids is a sync or async iterable. Throws TIMEOUT
//   at deadline.
// openRepo(dir, {env, deadline}) -> Promise<Repo>; throws NOT_A_REPO, NOT_OWNED, TIMEOUT,
//   UNSAFE_CONFIG or NO_GIT. deadline, here and above, is in milliseconds as Date.now() gives.
//   Repo = {top, common, head, branch, shallow, partial, roots, git(args, opts?),
//     gitIn(cwd, args, opts?),
//     worktrees: [{path, id, head, branch, detached, locked, prunable, main}],
//     remotes: [{name, url, pushUrls, offsite, refs}]}
//   git and gitIn take the options of readGit except env, and end at the deadline in any case. A
//   branch is named without refs/heads/. A worktree whose folder is gone, or now belongs to
//   another repository, is prunable. refs is 'refs/remotes/<name>/', or null when a ref below it
//   does not prove that a commit is at url.
// isOffsite(url) -> boolean: not a place on this Mac.
// parseRemote(url, resolveSshHost?) -> {kind: 'github'|'other-host'|'local'|'unparsed', host?,
//   path?, owner?, repo?, credential}: pure; resolveSshHost(host) -> host is asked for the real
//   name of an ssh host. credential: the URL holds a password or a token.
// sshHosts(urls, {env, roots, timeoutMs}) -> Promise<resolveSshHost>: looks up, with `ssh -G`,
//   the names that the owner's ssh settings give to the hosts in urls.
import { isUtf8 } from 'node:buffer'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { childEnv, findTool, tool } from './exec.mjs'
import { listInside, readInside } from './read.mjs'

const CALL_MS = 10000
const SSH_MS = 3000
const MAX_BLOB = 64 * 1024 * 1024
const OIDS_PER_WRITE = 500

// LC_ALL: "dubious ownership" is recognised by its text.
const VARS = Object.freeze({
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', GIT_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_TRACE2: '0', GIT_TRACE2_PERF: '0',
  GIT_TRACE2_EVENT: '0', LC_ALL: 'C',
})
const CONFIG = Object.freeze([
  ['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'], ['core.untrackedCache', 'false'],
  ['core.pager', 'cat'], ['core.quotePath', 'true'], ['color.ui', 'never'],
  ['log.showSignature', 'false'], ['log.showRoot', 'true'], ['submodule.recurse', 'false'],
  ['protocol.allow', 'never'], ['diff.external', ''], ['credential.helper', ''],
])
// These run textconv or external diff programs, or write.
const NEVER = new Set(['diff', 'diff-files', 'merge-tree', 'stash'])
const NO_EXT = ['--no-ext-diff', '--no-textconv']

const fail = (code, message) => Object.assign(new Error(message), { code })

// ---------------------------------------------------------------- the file system, before git

const realPath = file => { try { return fs.realpathSync.native(file) } catch { return null } }

// A small file of a git folder. git follows links here, so they are resolved first.
function readMeta(file) {
  const real = realPath(file)
  if (real === null) return null
  const r = readInside(path.dirname(real), path.basename(real), { max: 64 * 1024 })
  return r.ok ? r.text.replace(/[\r\n]+$/, '') : null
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

export function findRoots(dir) {
  const here = realPath(dir) ?? path.resolve(dir)
  const roots = new Set([here])
  for (const holder of holdersOf(here)) {
    roots.add(holder)
    const gitDir = gitDirAt(holder)
    if (!gitDir) continue
    const common = commonOf(gitDir)
    roots.add(gitDir).add(common)
    for (const p of upFrom(common)) if (path.basename(p) === '.git') roots.add(path.dirname(p))
    const records = realPath(path.join(common, 'worktrees'))
    for (const name of (records && listInside(records).names) || []) {
      const record = path.join(records, name)
      const dotGit = readMeta(path.join(record, 'gitdir'))
      const folder = dotGit && realPath(path.dirname(path.resolve(record, dotGit)))
      if (folder) roots.add(folder)
    }
  }
  return [...roots]
}

// ---------------------------------------------------------------- one git call

// What the calls of one repository share: {env, roots, deadline, execPath?, off: Map}. off holds,
// per working folder, the settings that switch its filters off.
const newSession = (env, roots, deadline = Infinity) => ({ env: env ?? process.env, roots, deadline, off: new Map() })

function baseEnv({ env, roots, execPath }) {
  const out = childEnv(env, roots)
  if (execPath) out.PATH = `${execPath}:${out.PATH}`
  return out
}

async function spawnGit(session, args, { end, config = [], vars, input, onStdout, buffer = false }) {
  const env = { ...baseEnv(session), ...vars, ...VARS }
  const settings = [...CONFIG, ...config]
  env.GIT_CONFIG_COUNT = String(settings.length)
  settings.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key
    env[`GIT_CONFIG_VALUE_${i}`] = value
  })
  const r = await tool('git', args, { env, roots: session.roots, timeoutMs: end - Date.now(), input, onStdout, buffer })
  if (r.missing) throw fail('NO_GIT', 'no git outside the project')
  if (r.timedOut) throw fail('TIMEOUT', 'git took too long')
  if (r.code !== 0) {
    const e = r.code === null ? fail('SIGNAL', `git ended by ${r.signal}`) : fail(r.code, `git failed (exit ${r.code})`)
    // Hidden, so that no one prints it by accident: it may quote the project.
    throw Object.defineProperty(e, 'stderr', { value: r.stderr, enumerable: false })
  }
  return buffer ? r.stdout : r.stdout.replace(/\n$/, '')
}

// The settings that empty every filter driver git knows in this folder. A linked worktree can
// have drivers of its own.
async function readFilters(session, cwd, end) {
  let out
  try {
    out = await spawnGit(session, ['-C', cwd, 'config', '-z', '--name-only', '--get-regexp', '^filter[.]'], { end, buffer: true })
  } catch (e) {
    if (e.code === 1) return []
    throw e
  }
  if (!isUtf8(out)) throw fail('UNSAFE_CONFIG', 'a filter name is not valid text')
  const names = new Set()
  for (const key of out.toString('utf8').split('\0')) {
    // filter.<name>.<variable>; the name may be empty and may hold dots.
    const dot = key.lastIndexOf('.')
    if (dot >= 'filter.'.length) names.add(key.slice('filter.'.length, dot))
  }
  return [...names].flatMap(name => [
    [`filter.${name}.clean`, ''], [`filter.${name}.smudge`, ''], [`filter.${name}.process`, ''], [`filter.${name}.required`, 'false'],
  ])
}

function filtersOff(session, cwd, end) {
  if (!session.off.has(cwd)) {
    const reading = readFilters(session, cwd, end)
    session.off.set(cwd, reading)
    reading.catch(() => session.off.delete(cwd))
  }
  return session.off.get(cwd)
}

// args, or a TypeError for what must not be run on a scanned repository.
function guarded([command, ...rest]) {
  if (NEVER.has(command) || command.startsWith('-')) throw new TypeError(`git ${command} is not allowed on a scanned repository`)
  if (command === 'status') {
    if (rest.some(a => a === '-v' || a === '-vv' || a === '--verbose')) throw new TypeError('git status -v is not allowed')
    // Otherwise git runs a second git in each submodule, which drops our settings and obeys the
    // submodule's own.
    if (rest.some(a => /^--ignore-submodules=(?!dirty$|all$)/.test(a))) throw new TypeError('git status must not look into submodules')
    return [command, '--ignore-submodules=dirty', ...rest]
  }
  if (command === 'log' || command === 'show' || command === 'diff-tree') {
    if (command === 'log' && rest.some(a => a === '-p' || a === '-u' || a === '--patch')) throw new TypeError('git log -p is not allowed')
    // The project's format.pretty may ask for the signature, and that starts gpg.program. A format
    // among the arguments comes later and wins.
    return [command, ...NO_EXT, ...(command === 'diff-tree' ? [] : ['--format=medium']), ...rest]
  }
  return [command, ...rest]
}

async function run(session, cwd, args, { timeoutMs = CALL_MS, env, ...opts } = {}) {
  if (env !== undefined) throw new TypeError('git: use vars, not env, for the variables of one call')
  const safe = guarded(args)
  const end = Math.min(Date.now() + timeoutMs, session.deadline)
  const folder = path.resolve(cwd)
  const config = await filtersOff(session, folder, end)
  return spawnGit(session, ['-C', folder, ...safe], { ...opts, end, config })
}

export async function readGit(cwd, args, { env, ...opts } = {}) {
  return run(newSession(env, findRoots(cwd)), cwd, args, opts)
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
  const session = newSession(env, findRoots(cwd), deadline)
  await run(session, cwd, ['cat-file', '--batch'], { input: lines(), onStdout, timeoutMs: Infinity })
  if (next !== asked.length || left) throw fail('BAD_OUTPUT', 'git did not answer for every version')
}

// ---------------------------------------------------------------- a repository

export async function openRepo(dir, { env, deadline } = {}) {
  const here = realPath(dir)
  const holders = here ? holdersOf(here) : []
  if (!holders.length) throw fail('NOT_A_REPO', 'no .git here or above')
  const session = newSession(env, findRoots(here), deadline)
  // git's own folder first in PATH: /usr/bin/git on macOS is a stub that looks for it each time.
  session.execPath = await spawnGit(session, ['--exec-path'], { end: Math.min(Date.now() + CALL_MS, session.deadline) })
  const git = (args, opts) => run(session, here, args, opts)

  const { gitDir, shallow } = await firstLook(git)
  // The folder is taken from the file system and not from git, because core.worktree can point
  // anywhere. No match: git found a bare repository in between.
  const top = holders.find(p => gitDirAt(p) === gitDir)
  if (!top) throw fail('NOT_A_REPO', 'git reads another repository here')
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
    git: (args, opts) => run(session, top, args, opts),
    gitIn: (cwd, args, opts) => run(session, cwd, args, opts),
  }
}

const orNull = call => call.catch(e => { if (e.code === 1) return null; throw e })
const shortBranch = ref => ref && ref.replace(/^refs\/heads\//, '')

async function firstLook(git) {
  let out
  try {
    // The path is last because it may hold a newline.
    out = await git(['rev-parse', '--is-bare-repository', '--is-inside-git-dir', '--is-shallow-repository', '--absolute-git-dir'])
  } catch (e) {
    if (typeof e.code !== 'number') throw e
    if (e.stderr.includes('dubious ownership')) throw fail('NOT_OWNED', 'the repository belongs to another user')
    if (e.stderr.includes('not a git repository')) throw fail('NOT_A_REPO', 'not a git repository')
    throw fail('UNSAFE_CONFIG', 'git cannot read the configuration')
  }
  const [bare, inGitDir, shallow, ...gitDir] = out.split('\n')
  if (bare === 'true' || inGitDir === 'true') throw fail('NOT_A_REPO', 'no working folder here')
  return { gitDir: realPath(gitDir.join('\n')), shallow: shallow === 'true' }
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
  const plain = hasPlainRefs(name, settings) && url !== '' && pushUrls.length > 0
  return { name, url, pushUrls, offsite: isOffsite(url), refs: plain && await samePlace(session, url, pushUrls) ? `refs/remotes/${name}/` : null }
}

// True when refs/remotes/<name>/ is written by the usual fetch rule of this remote and by nothing
// else. A name with a wildcard would match the refs of other remotes.
function hasPlainRefs(name, settings) {
  if (/[*?[\\\s]/.test(name)) return false
  const mine = `refs/remotes/${name}/`
  const rules = settings.filter(([key]) => /^remote\..*\.fetch$/s.test(key)).map(([key, value]) => ({ own: key === `remote.${name}.fetch`, rule: value ?? '' }))
  const own = rules.filter(r => r.own)
  if (own.length !== 1 || own[0].rule !== `+refs/heads/*:${mine}*`) return false
  return !rules.some(({ own, rule }) => {
    const target = rule.split(':')[1] ?? ''
    const fixed = target.split('*')[0]
    return !own && target !== '' && (fixed.startsWith(mine) || (target.includes('*') && mine.startsWith(fixed)))
  })
}

// A push moves the tracking refs too, so they speak for the fetch URL only when every push goes
// to the same repository.
async function samePlace(session, url, pushUrls) {
  const others = pushUrls.filter(p => p !== url)
  if (!others.length) return true
  const resolve = await sshHosts([url, ...others], { ...session, timeoutMs: Math.min(SSH_MS, session.deadline - Date.now()) })
  const placeOf = u => {
    const r = parseRemote(u, resolve)
    if (r.kind === 'unparsed') return null
    const place = `${r.kind === 'local' ? 'local' : r.host}\n${r.path}`
    return r.kind === 'github' ? place.toLowerCase() : place
  }
  const want = placeOf(url)
  return want !== null && others.every(p => placeOf(p) === want)
}

const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i
// [user@]host:path, the colon before the first slash; a host in brackets may hold colons.
const SCP = /^(?:([^/@]*)@)?(\[[^\]/]+\]|[^/:[\]]+):([\s\S]*)$/

export function isOffsite(url) {
  const scheme = url.match(SCHEME)
  if (scheme) return scheme[1].toLowerCase() !== 'file'
  const host = url.match(SCP)?.[2]
  return host !== undefined && host.length > 1
}

const HOST = /^[a-z0-9_][a-z0-9_.-]*$/i // never an option for ssh
const SEGMENT = /^(?!\.{1,2}$)[\w.-]+$/
const DEFAULT_PORT = { http: '80', https: '443', ssh: '22', 'git+ssh': '22', 'ssh+git': '22', git: '9418' }
const TOKEN = /^(?:gh[a-z]_|github_pat_|glpat-|gldt-)|^[A-Za-z0-9]{40,}$/
const decoded = text => { try { return decodeURIComponent(text) } catch { return text } }

function hasCredential(url) {
  const login = url.match(/^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/i)
  if (login) {
    const [user, ...password] = login[2].split(':')
    if (password.join(':') !== '' || (/^https?$/i.test(login[1]) && TOKEN.test(decoded(user)))) return true
  }
  return /^[^/@:]+:[^/@]+@[^/:]+:/.test(url) || /[?&](?:access_token|private_token|token)=[^&]/i.test(url)
}

// {scheme, host, port, path} of a remote address with a host, or null when it has no usable one.
function splitAddress(url) {
  if (/[\x00-\x1f\x7f]/.test(url) || /^[\w+.-]+::/.test(url)) return null // `ext::<command>`
  const scheme = url.match(SCHEME)?.[1].toLowerCase()
  if (scheme) {
    let u
    try { u = new URL(url) } catch { return null }
    const port = u.port === (DEFAULT_PORT[scheme] ?? '') ? '' : u.port
    return { scheme, host: u.hostname, port, path: decoded(u.pathname) }
  }
  const [, user = '', host, rest] = url.match(SCP)
  return user.includes(':') ? null : { scheme: 'ssh', host, port: '', path: rest }
}

export function parseRemote(url, resolveSshHost = host => host) {
  const credential = hasCredential(url)
  if (!isOffsite(url)) {
    const place = SCHEME.test(url) ? decoded(url.replace(/^file:\/\/(?:localhost(?=\/))?/i, '')) : url
    return { kind: 'local', path: place.replace(/(?<=.)\/+$/, ''), credential }
  }
  const at = splitAddress(url)
  const name = at?.host.replace(/^\[(.*)\]$/, '$1') ?? ''
  if (!HOST.test(name) && !/^[0-9a-f:.]+$/i.test(name)) return { kind: 'unparsed', credential }
  const web = at.scheme === 'http' || at.scheme === 'https'
  let host = (isSsh(at.scheme) && HOST.test(name) ? resolveSshHost(name) : name).toLowerCase()
  const github = host === 'github.com' || host === 'ssh.github.com' || (web && host === 'www.github.com')
  const place = at.path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  if (!github) {
    if (at.port) host = `${host}:${at.port}`
    return { kind: 'other-host', host, path: place, credential }
  }
  const [owner, repo, ...rest] = place.split('/')
  if (rest.length || !SEGMENT.test(owner) || !SEGMENT.test(repo ?? '')) return { kind: 'unparsed', credential }
  return { kind: 'github', host: 'github.com', path: place, owner, repo, credential }
}

const isSsh = scheme => /^(?:ssh|git\+ssh|ssh\+git)$/.test(scheme)

export async function sshHosts(urls, { env, roots, timeoutMs = SSH_MS }) {
  const asked = new Set()
  for (const url of urls) parseRemote(url, host => { asked.add(host); return host })
  const known = new Map()
  asked.delete('github.com') // a setting for it changes the way there, not the place
  const end = Date.now() + timeoutMs
  for (const host of asked) known.set(host, await sshHostName(host, { env, roots, timeoutMs: end - Date.now() }))
  return host => known.get(host) ?? host
}

// `ssh -G` prints the settings for a host and connects to nothing. Any failure: the name itself.
async function sshHostName(host, { env, roots, timeoutMs }) {
  if (!HOST.test(host)) return host
  try {
    const r = await tool('ssh', ['-G', '--', host], { env: childEnv(env ?? process.env, roots), roots, timeoutMs })
    return (r.code === 0 && r.stdout.match(/^hostname (\S+)$/m)?.[1]) || host
  } catch { return host }
}
