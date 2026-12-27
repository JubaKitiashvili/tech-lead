// scripts/lib/doctor/checks/config-mcp.mjs
// The check `mcp-config`: secrets written into the settings of MCP servers, and servers that are fetched anew
// at each start without an exact version. For the files `.mcp.json` of the project, and in the owner's own
// `.claude.json` the servers for all projects (scope 'machine') and those for this one.
//
// mcpConfig: Check
// packageOf(command, args) -> {specs, kind: 'npm'|'python', isLocalFirst} | null: the packages that the start of such a
//   server fetches; null when it fetches none. isLocalFirst: the runner takes the copy that the project has installed, when there is one
// addressHits(url, now) -> [Hit] of an address
// isPinned(spec, kind) -> boolean: an exact version, a commit, or a path on this disk
import path from 'node:path'
import { finding } from '../finding.mjs'
import { sha256Hex } from '../../canonical.mjs'
import { judgeValue, secretName, valueKind } from '../secrets.mjs'
import {
  certainIn, common, configFiles, findIn, hereTarget, hitsIn, jsonStrings, judged, lookAt, NOT_LISTED, parsed, pathOf, pause, plainName, resultOf, SECURITY, shownName, told, userFile, variableHits,
} from './config-common.mjs'
import { parameterRule } from './key-names.mjs'
import { count, fileNamed, some } from './work-common.mjs'

const PER_TURN = 200
const MAX_USER_FILE = 64 * 1024 * 1024 // Claude Code keeps a history in it
const MAX_PARTS = 500 // of one address; formats and secret names are found in all of it
const MAX_SPEC = 2000

export const mcpConfig = {
  ...SECURITY, id: 'mcp-config',
  async run(ctx) {
    const { files, isWhole } = await configFiles(ctx, file => /(?:^|\/)\.mcp\.json$/.test(file)), all = [...files, ...userFiles(ctx)]
    const look = async (file, texts) => ({
      ...await findIn(ctx, file, texts, text => serverHits(ctx, file, text)),
      // What starts is what the file says now, not its staged version.
      servers: texts.filter(t => t.where === texts[0].where).flatMap(t => serversOf(parsed(t.text).value)),
    })
    const looked = await lookAt(ctx, all, look, async (file, secrets, { servers = [] }) => [...(secrets.length ? [literalFinding(file, secrets)] : []), ...await unpinnedFindings(ctx, file, servers)])
    return resultOf(looked, isWhole ? all.map(file => file.target) : null, { notChecked: isWhole ? [] : [NOT_LISTED] })
  },
}

// Two parts of one file, which is read once.
function userFiles(ctx) {
  const file = userFile(ctx, 'user-mcp', ctx.env.CLAUDE_CONFIG_DIR ? ctx.configDir : ctx.home, '.claude.json', MAX_USER_FILE)
  let read
  const part = pick => async () => {
    read ??= file.read()
    const { texts, refused } = await read
    if (!texts.length) return { texts, refused }
    const { ok, value } = parsed(texts[0].text)
    // Not searched as a mere text: what was typed in every session is in it, and is no setting.
    if (!ok) return { texts: [], refused: 'not-json' }
    return { texts: pick(value ?? {}).filter(servers => servers && typeof servers === 'object').map(mcpServers => ({ where: 'file', text: JSON.stringify({ mcpServers }) })) }
  }
  // Claude Code names a project by its folder, and a worktree by that of the main one.
  const tops = new Set([ctx.repo.top, ctx.repo.worktrees.find(w => w.main)?.path])
  const isHere = folder => tops.has(folder) || folder.startsWith(`${ctx.repo.top}/`)
  return [
    { ...file, read: part(({ mcpServers }) => [mcpServers]) },
    { ...file, target: hereTarget(ctx, 'project-mcp'), part: 'project-', read: part(({ projects }) => Object.entries(projects ?? {}).filter(([folder]) => isHere(folder)).map(([, project]) => project?.mcpServers)) },
  ]
}

const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
// A plugin may leave the name `mcpServers` out.
const isWrapped = root => isObject(root) && Object.hasOwn(root, 'mcpServers')
const serversOf = root => Object.entries((isWrapped(root) ? root.mcpServers : root) ?? {}).filter(([, server]) => isObject(server)).map(([name, server], i) => ({ name, server, number: i + 1 }))

const serverName = (name, number) => { const shown = shownName(String(name)); return shown ? `'${shown}'` : `server ${number}` }

// ---------------------------------------------------------------- literal

// What a hit is in, for the text. A line says where it is, except in the owner's file, of which a part was written anew.
function placeIn(file, { server, field, number, isName, line }) {
  if (server === undefined) return undefined
  const shown = shownName(String(server)), named = shown ? `'${shown}'` : file.isUsers ? `server ${number}` : 'a server'
  const part = isName ? 'name' : typeof field === 'string' ? shownName(field) : ''
  return `${part ? `${part} of ` : ''}${named}${file.isUsers ? '' : `, line ${line}`}`
}

async function serverHits(ctx, file, text) {
  const { now } = ctx
  if (text.trim() === '') return { hits: [] }
  const root = parsed(text)
  if (!root.ok) return { hits: certainIn(text, now), why: 'not-json' }
  const isDeep = isWrapped(root.value), hits = [], args = new Map(), numbers = new Map()
  let i = 0
  for (const s of jsonStrings(text)) {
    if (i++ % PER_TURN === 0) await pause(ctx)
    const all = pathOf(s), keys = !isDeep ? all : all[0] === 'mcpServers' ? all.slice(1) : [], [server, field, ...rest] = keys
    if (server !== undefined && !numbers.has(server)) numbers.set(server, numbers.size + 1)
    const found = hitsOf(s, { field, rest, args, now })
    if (!found.length) continue
    const place = placeIn(file, { server, field, number: numbers.get(server), isName: s.isKey && keys.length === 1, line: s.line })
    for (const hit of found) hits.push({ ...hit, ...(!file.isUsers && { line: s.line }), place })
  }
  return { hits }
}

// args: for each list the string before this one.
function hitsOf(s, { field, rest, args, now }) {
  const isMember = !s.isKey && !s.list?.isArray, name = isMember ? s.key : ''
  if (isMember && (field === 'env' || field === 'headers') && rest.length === 1) return variableHits(s.value, { name, now })
  if (isMember && field === 'url' && !rest.length) return addressHits(s.value, now)
  if (s.isKey || field !== 'args' || rest.length !== 1) return hitsIn(s.value, { name, now })
  const before = args.get(s.list)
  args.set(s.list, s)
  return argumentHits(s.value, before?.key === s.key - 1 ? before.value : '', now)
}

const FLAG = /^--?([A-Za-z][\w-]{0,99})$/, SETTING = /^(?:--?)?([A-Za-z_][\w.-]{0,99})=([^]*)$/
const CODE_HOST = /^https?:\/\/(?:[^/]*[@.])?(?:github|gitlab|bitbucket|githubusercontent|npmjs|pypi|pythonhosted)\.(?:com|org)[/:]/i

const isAddress = value => /^https?:\/\//i.test(value) && !CODE_HOST.test(value)

function argumentHits(value, before, now) {
  if (isAddress(value)) return addressHits(value, now)
  const [, name, rest] = value.match(SETTING) ?? []
  if (name && isAddress(rest)) return addressHits(rest, now)
  const flag = value.startsWith('-') ? undefined : before.match(FLAG)?.[1]
  const own = name ? judged(rest, { name, now, rule: parameterRule(name) }) : flag ? judged(value, { name: flag, now, rule: parameterRule(flag) }) : []
  return [...own, ...hitsIn(value, { now })]
}

const SHORTEST_PART = 20
const decoded = text => { try { return decodeURIComponent(text) } catch { return text } }

// A password in it, a parameter, and a long random part of the path, by which some services know their user.
export function addressHits(url, now) {
  const [address, ...parameters] = url.split(/[?&#;]/), hits = []
  for (const parameter of parameters.slice(0, MAX_PARTS)) {
    const [name, ...rest] = parameter.split('='), rule = parameterRule(name) ?? (secretName(name) ? 'named-secret' : undefined)
    hits.push(...judged(decoded(rest.join('=')), { name, now, rule }))
  }
  for (const part of address.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').split('/').slice(0, MAX_PARTS)) {
    if (part.length < SHORTEST_PART || valueKind(part) !== 'real' || plainName(part)) continue
    const hit = judgeValue(part, { rule: 'path-segment', now })
    if (hit.certainty !== 'skip') hits.push(hit)
  }
  // The address as a text gives the same value once more, perhaps with its signs written as %2B.
  const known = new Set(hits.map(hit => hit.value))
  return [...hitsIn(url, { now }).filter(hit => !known.has(decoded(hit.value))), ...hits]
}

const literalFinding = (file, secrets) => finding({
  ...common('mcp-config', file, secrets), rule: `${file.part ?? ''}literal`, text: `The MCP servers ${whereOf(file)} hold ${told(secrets)}`, fix: 'revoke',
  fixFacts: { steps: `if the file was ever pushed or shared, revoke the key at its provider; keep the key in the environment of your shell and write \${NAME} in its place in ${fileNamed(file.path)}` },
})

const whereOf = file => `in ${fileNamed(file.path)}${file.part ? ' for this project' : file.isUsers ? ' for all your projects' : ''}`

// ---------------------------------------------------------------- unpinned

// Runners that fetch a package and start it: the words after the command, and the options that take a value.
const NPM_VALUES = ['-p', '--package', '-c', '--call', '-w', '--workspace', '--registry', '--cache', '--prefix', '--userconfig', '--node-options', '--loglevel']
const UV_VALUES = ['--from', '--with', '--with-requirements', '--with-editable', '-p', '--python', '--index', '--default-index', '--index-url', '-i', '--extra-index-url', '--find-links', '-f', '--env-file', '--directory', '--project', '--cache-dir', '--refresh-package', '--index-strategy', '--prerelease', '--constraints', '--overrides']
// words: the command, and what may follow it, where more than one name is good for the same. never: with it nothing is fetched.
const NPM = { kind: 'npm', values: NPM_VALUES, from: ['-p', '--package'], never: ['--no-install', '--no'] }
const RUNNERS = [
  { ...NPM, words: [['npx'], ['bunx'], ['bun', 'x'], ['npm', 'exec'], ['npm', 'x']], isLocalFirst: true },
  { ...NPM, words: [['pnpx'], ['pnpm', 'dlx'], ['yarn', 'dlx']] },
  { kind: 'python', words: [['uvx'], ['uv', 'tool', 'run']], values: UV_VALUES, from: ['--from'] },
  { kind: 'python', words: [['pipx', 'run']], values: ['--spec', '--python', '--index-url', '-i', '--pip-args'], from: ['--spec'] },
].flatMap(({ words, ...runner }) => words.map(list => ({ ...runner, words: list })))
const BEFORE_VALUES = ['-C', '--dir', '--cwd', '-F', '--filter', '--color', '--directory', '--project'] // between the command and the word after it
const COMMIT = '[0-9a-f]{7,64}'
const NPM_VERSION = /^[v=]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const PYTHON_VERSION = '\\d+(?:\\.\\d+)*(?:(?:a|b|rc|\\.post|\\.dev)\\d+)*(?:\\+[0-9A-Za-z.]+)?'
const PYTHON_PINNED = new RegExp(`^[\\w.-]+(?:\\[[\\w,. -]*\\])?\\s*(?:===?|@)\\s*${PYTHON_VERSION}$`, 'i')
// ./server, /opt/x, ~/x, C:\x, file:..., ${CLAUDE_PLUGIN_ROOT}/x
const ON_DISK = /^(?:\.{1,2}(?:[/\\]|$)|[/~$]|[A-Za-z]:[/\\]|(?:file|link|workspace|portal):)/
const FROM_GIT = /^(?:git[+@:]|(?:github|gitlab|bitbucket|gist):|(?:https?|ssh):\/\/|[\w.-]+\/[\w.-]+(?:#|$))/i

const nameOf = word => word.replace(/^.*[/\\]/, '').replace(/\.(?:cmd|exe)$/i, '')
const ASSIGNED = /^[A-Za-z_]\w*=/
const wordsOf = text => text.trim().split(/\s+/)

// {runner, rest: the words after it} | null. Options may stand between its words.
function runnerOf(words) {
  if (!words.length) return null
  for (const runner of RUNNERS) {
    let i = 1, isIt = nameOf(words[0]) === runner.words[0]
    for (const wanted of runner.words.slice(1)) {
      while (words[i]?.startsWith('-')) i += !words[i].includes('=') && [...runner.values, ...BEFORE_VALUES].includes(words[i]) ? 2 : 1
      isIt &&= words[i++] === wanted
    }
    if (isIt) return { runner, rest: words.slice(i) }
  }
  return null
}

// The command that really runs: without `cmd /c`, `sh -c "..."`, `env A=1` and assignments around it.
const MAX_AROUND = 5
function unwrapped(given) {
  let words = given
  for (let i = 0; i < MAX_AROUND && words.length; i++) {
    if (words.length === 1 && /\s/.test(words[0].trim())) { words = wordsOf(words[0]); continue }
    const name = nameOf(words[0]).toLowerCase()
    if (ASSIGNED.test(words[0]) || name === 'exec' || name === 'export') words = words.slice(1)
    else if (name === 'cmd') words = words.slice(words.findIndex(word => /^\/[ck]$/i.test(word)) + 1 || words.length)
    else if (name === 'env') words = afterEnv(words)
    else if (/^(?:ba|z|da)?sh$/.test(name)) {
      const at = words.findIndex(word => /^-[a-z]*c$/.test(word))
      // cd x && npx y
      words = at > 0 && words[at + 1] ? words[at + 1].split(/&&|\|\||[;|\n]/).map(part => unwrapped(wordsOf(part))).findLast(runnerOf) ?? [] : []
    } else break
  }
  return words
}

function afterEnv(words) {
  let i = 1
  for (; i < words.length && (words[i].startsWith('-') || ASSIGNED.test(words[i])); i++) if (/^(?:-u|--unset|-C|--chdir)$/.test(words[i])) i++
  return words.slice(i)
}

export function packageOf(command, args) {
  const found = runnerOf(unwrapped([command, ...(Array.isArray(args) ? args : [])].filter(word => typeof word === 'string')))
  if (!found) return null
  const { runner: { kind, values, from, never = [], isLocalFirst = false }, rest: words } = found, specs = []
  let first
  for (let i = 0; i < words.length; i++) {
    const [option, ...value] = words[i].split('=')
    if (never.includes(option)) return null
    if (words[i] === '--') { first = words[i + 1]; break }
    if (!words[i].startsWith('-')) { first = words[i]; break } // what follows is for the server
    if (from.includes(option)) specs.push(value.length ? value.join('=') : words[i + 1])
    if (!value.length && values.includes(option)) i++
  }
  const all = specs.length ? specs : [first]
  return all.every(Boolean) ? { specs: all, kind, isLocalFirst } : null
}

export function isPinned(given, kind) {
  // ${PKG:-pkg}: what starts when nobody sets it.
  const [, usual] = given.length > MAX_SPEC ? [] : given.trim().match(/^\$\{\w+:?-([^{}]*)\}$/) ?? []
  const spec = (usual ?? given).trim().replace(/^(?:@[^/@]+\/)?[^/@:]+@npm:/, '').replace(/^npm:/, '')
  if (ON_DISK.test(spec)) return true
  if (spec.length > MAX_SPEC) return false
  if (kind === 'python') {
    const address = spec.replace(/^[\w.-]+(?:\[[\w,. -]*\])?\s*@\s*(?=[a-z+]+:)/i, '')
    if (/^[a-z][a-z+]*:/i.test(address)) return address.startsWith('file:') || new RegExp(`@${COMMIT}(?:#.*)?$`, 'i').test(address)
    return PYTHON_PINNED.test(spec)
  }
  if (FROM_GIT.test(spec)) return new RegExp(`[#@]${COMMIT}$`, 'i').test(spec)
  const at = spec.lastIndexOf('@')
  return at > 0 && NPM_VERSION.test(spec.slice(at + 1))
}

async function unpinnedFindings(ctx, file, servers) {
  const open = []
  let installed
  for (const { name, server, number } of servers) {
    const found = packageOf(server.command, server.args)
    const loose = found?.specs.filter(spec => !isPinned(spec, found.kind)) ?? []
    if (!loose.length) continue
    const names = found.isLocalFirst && !file.isUsers ? installed ??= await installedNear(ctx, file) : new Set()
    // The lockfile of the project decides then.
    if (loose.every(spec => names.has(spec))) continue
    open.push({ name: serverName(name, number), hash: ctx.hash(sha256Hex(JSON.stringify([name, ...loose]))) }) // ctx.hash alone takes `a` and `a ` for one
  }
  if (!open.length) return []
  return [finding({
    check: 'mcp-config', group: 'security', rule: `${file.part ?? ''}unpinned`, path: file.path, isUsers: file.isUsers, target: file.target, evidence: open.map(x => x.hash), count: open.length, cls: 'convenient', fix: 'pin',
    text: `${count(open.length, 'MCP server')} ${whereOf(file)} ${open.length === 1 ? 'starts a package' : 'start packages'} without an exact version, so new code can run at any start: ${some(open.map(x => x.name))}`,
  })]
}

// The packages that the project itself installs, from the package.json beside the file and the one at the top.
async function installedNear(ctx, file) {
  const names = new Set()
  for (const place of new Set([path.posix.join(path.posix.dirname(file.path), 'package.json'), 'package.json'])) {
    const { texts } = await ctx.texts(place), { value } = parsed(texts[0]?.text ?? '')
    for (const list of ['dependencies', 'devDependencies', 'optionalDependencies']) if (isObject(value?.[list])) for (const name of Object.keys(value[list])) names.add(name)
  }
  return names
}
