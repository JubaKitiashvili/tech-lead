// scripts/lib/doctor/remote.mjs
// What the address of a git remote says, and whether the tracking refs of a remote can be
// believed. Nothing here opens a connection or a file.
//
// isOffsite(url) -> boolean: not a place on this computer: neither a folder nor a server at an address of this computer, such as
//   localhost. An ssh name that the settings lead back here, and a command (`ext::`), are not told apart: areElsewhere.
// isFolder(url) -> boolean: names a folder and no host.
// parseRemote(url, resolveSshHost?) -> {kind: 'github'|'other-host'|'local'|'unparsed', host?,
//   path?, owner?, repo?, credential}: pure. host has the port when it is not the usual one. path
//   has no '.git' at its end; on a host that is no known forge it keeps its first slash, because
//   an ssh path without one is below the home folder. credential: the URL holds a password or a
//   token. resolveSshHost(host) -> host | {host, port?} gives the real name of an ssh host.
// sshHosts(urls, {env, roots, timeoutMs = 3000}) -> Promise<resolveSshHost>: looks up, with
//   `ssh -G`, what the owner's ssh settings say about the hosts in urls.
// samePlace(url, pushUrls, {env, roots, timeoutMs}) -> Promise<boolean>: every push URL surely
//   leads to the repository at url. When in doubt, false.
// areElsewhere(urls, {env, roots, timeoutMs}) -> Promise<boolean>: each of them surely leads to another computer:
//   isOffsite, and neither a command nor this computer under the name of a host. When in doubt, false.
// hasPlainRefs(name, settings) -> boolean: refs/remotes/<name>/ is written by the usual fetch
//   rule of this remote and by nothing else. settings: [[key, value]] of the remote.* settings.
import os from 'node:os'
import { childEnv, tool } from './exec.mjs'

const SSH_MS = 3000
const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i
// [user@]host:path, the colon before the first slash; a host in brackets may hold colons.
const SCP = /^(?:([^/@]*)@)?(\[[^\]/]+\]|[^/:[\]]+):([\s\S]*)$/
const HOST = /^[a-z0-9_][a-z0-9_.-]*$/i // never an option for ssh
const SEGMENT = /^(?!\.{1,2}$)[\w.-]+$/
const DEFAULT_PORT = { http: '80', https: '443', ssh: '22', 'git+ssh': '22', 'ssh+git': '22', git: '9418' }
// Hosts where `host:a/b` and `host:/a/b` are one repository, whoever logs in.
const FORGES = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org'])
const TOKEN = /^(?:gh[a-z]_|github_pat_|glpat-|gldt-)|^[A-Za-z0-9]{40,}$/
const decoded = text => { try { return decodeURIComponent(text) } catch { return text } }
const isSsh = scheme => /^(?:ssh|git\+ssh|ssh\+git)$/.test(scheme)

export function isFolder(url) {
  const scheme = url.match(SCHEME)
  if (scheme) return scheme[1].toLowerCase() === 'file'
  const host = url.match(SCP)?.[2]
  return host === undefined || host.length < 2
}

export const isOffsite = url => !isFolder(url) && !isThisComputer(splitAddress(url)?.host ?? '')

function hasCredential(url) {
  const login = url.match(/^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/i)
  if (login) {
    const [user, ...password] = login[2].split(':')
    if (password.join(':') !== '' || (/^https?$/i.test(login[1]) && TOKEN.test(decoded(user)))) return true
  }
  return /^[^/@:]+:[^/@]+@[^/:]+:/.test(url) || /[?&](?:access_token|private_token|token)=[^&]/i.test(url)
}

// {scheme, user, host, port, path} of an address with a host, or null when it has no usable one.
function splitAddress(url) {
  if (/[\x00-\x1f\x7f]/.test(url) || /^[\w+.-]+::/.test(url)) return null // `ext::<command>`
  const scheme = url.match(SCHEME)?.[1].toLowerCase()
  if (scheme) {
    let u
    try { u = new URL(url) } catch { return null }
    return { scheme, user: decoded(u.username), host: u.hostname, port: u.port, path: decoded(u.pathname) }
  }
  const [, user = '', host, path] = url.match(SCP)
  return user.includes(':') ? null : { scheme: 'ssh', user, host, port: '', path }
}

// parseRemote's answer without `credential`; `account`: what else decides which repository an ssh
// address on a host of its own means; `unsure`: the ssh settings for the host are not known.
function locate(url, resolveSshHost) {
  if (isFolder(url)) {
    const path = SCHEME.test(url) ? decoded(url.replace(/^file:\/\/(?:localhost(?=\/))?/i, '')) : url
    return { found: { kind: 'local', path: path.replace(/(?<=.)\/+$/, '') } }
  }
  const at = splitAddress(url)
  const name = at?.host.replace(/^\[(.*)\]$/, '$1') ?? ''
  if (!HOST.test(name) && !/^[0-9a-f:.]+$/i.test(name)) return { found: { kind: 'unparsed' } }
  let real = { host: name }
  if (isSsh(at.scheme) && HOST.test(name)) {
    const answer = resolveSshHost(name)
    real = typeof answer === 'string' ? { host: answer } : answer
  }
  let host = real.host.toLowerCase()
  if (host === 'ssh.github.com' || (host === 'www.github.com' && at.scheme.startsWith('http'))) host = 'github.com'
  const bare = at.path.replace(/\/+$/, '').replace(/\.git$/i, '')
  if (FORGES.has(host)) {
    const path = bare.replace(/^\/+/, '')
    if (host !== 'github.com') return { found: { kind: 'other-host', host, path } }
    const [owner, repo, ...rest] = path.split('/')
    if (rest.length || !SEGMENT.test(owner) || !SEGMENT.test(repo ?? '')) return { found: { kind: 'unparsed' } }
    return { found: { kind: 'github', host, path, owner, repo } }
  }
  const port = at.port || real.port || ''
  if (port && port !== DEFAULT_PORT[at.scheme]) host = `${host}:${port}`
  const belowHome = isSsh(at.scheme) && !/^\/(?!~)/.test(bare)
  return {
    found: { kind: 'other-host', host, path: bare },
    unsure: real.unsure,
    account: `${real.via ?? ''}\n${belowHome ? at.user || real.user || '' : ''}`,
  }
}

export function parseRemote(url, resolveSshHost = host => host) {
  return { ...locate(url, resolveSshHost).found, credential: hasCredential(url) }
}

export async function sshHosts(urls, { env, roots, timeoutMs = SSH_MS }) {
  const asked = new Set()
  for (const url of urls) parseRemote(url, host => { asked.add(host); return host })
  for (const forge of FORGES) asked.delete(forge) // a setting for one changes the way there, not the place
  const known = new Map()
  const end = Date.now() + timeoutMs
  for (const host of asked) known.set(host, await askSsh(host, { env, roots, timeoutMs: end - Date.now() }))
  return host => known.get(host) ?? (FORGES.has(host) ? host : { host, unsure: true })
}

// `ssh -G` prints the settings for a host and connects to nothing. {host, port, user, via}, where
// via is a jump host or proxy: the same name behind another one may be another machine. Any
// failure: the name itself, marked unsure.
async function askSsh(host, { env, roots, timeoutMs }) {
  const unknown = { host, unsure: true }
  try {
    const r = await tool('ssh', ['-G', '--', host], { env: childEnv(env ?? process.env, roots), roots, timeoutMs })
    if (r.code !== 0) return unknown
    const get = key => r.stdout.match(new RegExp(`^${key} (.+)$`, 'm'))?.[1]
    if (!get('hostname') || r.stdout.includes('\ufffd')) return unknown // not valid text
    // ssh always names all three. A forge needs no port and no user to be known.
    const unsure = !get('port') || !get('user')
    return { unsure, host: get('hostname'), port: get('port'), user: get('user'), via: get('proxyjump') ?? get('proxycommand') }
  } catch { return unknown }
}

export async function samePlace(url, pushUrls, { env, roots, timeoutMs }) {
  const others = pushUrls.filter(p => p !== url)
  if (!others.length) return true
  // A query, a fragment or an encoded character can name another repository on the same path.
  if ([url, ...others].some(u => /[?#%]/.test(u))) return false
  const resolve = await sshHosts([url, ...others], { env, roots, timeoutMs })
  const placeOf = u => {
    const { found, account = '', unsure } = locate(u, resolve)
    if (found.kind === 'unparsed' || unsure) return null
    const path = found.kind === 'github' ? found.path.toLowerCase() : found.path
    return JSON.stringify([found.kind, found.host, path, account.trim()])
  }
  const want = placeOf(url)
  return want !== null && others.every(p => placeOf(p) === want)
}

const isThisComputer = host => {
  // In the short form a port stands in the brackets: [localhost:2222].
  const name = host.replace(/^\[(.*)\]$/, '$1').replace(/^([^:]+):\d+$/, '$1').toLowerCase().replace(/\.$/, ''), own = os.hostname().toLowerCase().replace(/\.local$/, '')
  return /(?:^|\.)localhost$|^127\.|^0(?:\.|$)|^::1?$|^::ffff:(?:127\.|7f)/.test(name) || name.replace(/\.local$/, '') === own
    || Object.values(os.networkInterfaces()).flat().some(x => x.address.toLowerCase() === name)
}
export async function areElsewhere(urls, { env, roots, timeoutMs }) {
  const resolve = await sshHosts(urls, { env, roots, timeoutMs })
  return urls.every(url => {
    const at = isOffsite(url) ? splitAddress(url) : null, host = at?.host.replace(/^\[(.*)\]$/, '$1')
    if (!host || isThisComputer(host)) return false
    const { found, unsure } = locate(url, resolve)
    return found.kind !== 'unparsed' && !unsure && (!isSsh(at.scheme) || FORGES.has(host) || !isThisComputer(resolve(host).host ?? resolve(host)))
  })
}

// The full name git gives to the target of a fetch rule.
const fullRef = ref => (ref.startsWith('refs/') ? ref : /^(?:heads|tags|remotes)\//.test(ref) ? `refs/${ref}` : `refs/heads/${ref}`)

export function hasPlainRefs(name, settings) {
  if (/[*?[\\\s]/.test(name)) return false // as a pattern it would match the refs of other remotes
  const mine = `refs/remotes/${name}/`
  const own = [], others = []
  for (const [key, value] of settings) {
    if (/^remote\..*\.fetch$/s.test(key)) (key === `remote.${name}.fetch` ? own : others).push(value ?? '')
  }
  if (own.length !== 1 || own[0] !== `+refs/heads/*:${mine}*`) return false
  return !others.some(rule => {
    const target = rule.split(':')[1]
    if (!target) return false
    const [fixed, ...wild] = fullRef(target).split('*')
    return fixed.startsWith(mine) || (wild.length > 0 && mine.startsWith(fixed))
  })
}
