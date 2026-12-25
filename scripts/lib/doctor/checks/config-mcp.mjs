// scripts/lib/doctor/checks/config-mcp.mjs
// The check `mcp-config`: secrets written into the settings of MCP servers, and servers that are fetched anew
// at each start without an exact version. For the files `.mcp.json` of the project, and in the owner's own
// `.claude.json` the servers for all projects (scope 'machine') and those for this one.
//
// mcpConfig: Check
// packageOf(command, args) -> {spec, kind: 'npm'|'python', isLocalFirst} | null: the package that such a server
//   starts. isLocalFirst: the runner takes the copy that the project has installed, when there is one
// addressHits(url, now) -> [Hit] of an address
// isPinned(spec, kind) -> boolean: an exact version, a commit, or a path on this disk
import path from 'node:path'
import { finding } from '../finding.mjs'
import { judgeValue, secretName, valueKind } from '../secrets.mjs'
import {
  certainIn, configFiles, hereTarget, hitsIn, isTestData, jsonStrings, judged, lookAt, loudAndQuiet, NOT_LISTED, parsed, pathOf, pause, resultOf, SECURITY, secretsOf, shownName, told, userFile, variableHits,
} from './config-common.mjs'
import { count, fileNamed, some } from './work-common.mjs'

const PER_TURN = 200
const MAX_USER_FILE = 64 * 1024 * 1024 // Claude Code keeps a history in it
const MAX_PARTS = 500 // of one address; formats and secret names are found in all of it
const MAX_SPEC = 2000

export const mcpConfig = {
  ...SECURITY, id: 'mcp-config',
  async run(ctx) {
    const { files, isWhole } = await configFiles(ctx), users = userFiles(ctx)
    const all = [...files.filter(file => /(?:^|\/)\.mcp\.json$/.test(file.path)), ...users]
    const looked = await lookAt(ctx, all, async (file, texts) => {
      const { secrets, why } = await secretsOf(ctx, file, texts, text => serverHits(ctx, text))
      // What starts is what the file says now, not its staged version.
      const servers = texts.filter(t => t.where === texts[0].where).flatMap(t => serversOf(parsed(t.text).value))
      return { why, findings: [...literalFindings(file, secrets), ...await unpinnedFindings(ctx, file, servers)] }
    })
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

async function serverHits(ctx, text) {
  const { now } = ctx
  if (text.trim() === '') return { hits: [] }
  const root = parsed(text)
  if (!root.ok) return { hits: certainIn(text, now), why: 'not-json' }
  const isDeep = isWrapped(root.value), hits = [], args = new Map(), numbers = new Map()
  let i = 0
  for (const s of jsonStrings(text)) {
    if (i++ % PER_TURN === 0) await pause(ctx)
    const keys = pathOf(s), [server, field, ...rest] = isDeep ? keys.slice(keys[0] === 'mcpServers' ? 1 : keys.length) : keys
    if (server !== undefined && !numbers.has(server)) numbers.set(server, numbers.size + 1)
    const add = (found, where) => { for (const hit of found) hits.push({ ...hit, line: s.line, place: server === undefined ? undefined : `${where ? `${where} of ` : ''}${serverName(server, numbers.get(server))}` }) }
    const isMember = !s.isKey && !s.list?.isArray, name = isMember ? s.key : ''
    if (isMember && (field === 'env' || field === 'headers') && rest.length === 1) add(variableHits(s.value, { name, now }), field)
    else if (isMember && field === 'url' && !rest.length) add(addressHits(s.value, now), 'url')
    else if (!s.isKey && field === 'args' && rest.length === 1) {
      const before = args.get(s.list)
      args.set(s.list, s)
      add(argumentHits(s.value, before?.key === s.key - 1 ? before.value : '', now), 'args')
    } else add(hitsIn(s.value, { name, now }), typeof field === 'string' ? shownName(field) : '')
  }
  return { hits }
}

const FLAG = /^--?([A-Za-z][\w-]{0,99})$/, SETTING = /^(?:--?)?([A-Za-z_][\w.-]{0,99})=([^]*)$/
const CODE_HOST = /^https?:\/\/(?:[^/]*[@.])?(?:github|gitlab|bitbucket|githubusercontent|npmjs|pypi|pythonhosted)\.(?:com|org)[/:]/i

function argumentHits(value, before, now) {
  const [, name, rest] = value.match(SETTING) ?? []
  if (/^https?:\/\//i.test(value) && !CODE_HOST.test(value)) return addressHits(value, now)
  const flag = value.startsWith('-') ? undefined : before.match(FLAG)?.[1]
  return [...(name ? judged(rest, { name, now }) : flag ? judged(value, { name: flag, now }) : []), ...hitsIn(value, { now })]
}

// Names that say in an address what they do not say elsewhere.
const KEY_PARAMETER = /^(?:key|k|code|sig|signature|auth|access|pat)$/i
const SHORTEST_PART = 20
const decoded = text => { try { return decodeURIComponent(text) } catch { return text } }

// A password in it, a parameter, and a long random part of the path, by which some services know their user.
export function addressHits(url, now) {
  const hits = hitsIn(url, { now }), [address, ...parameters] = url.split(/[?&#;]/)
  for (const parameter of parameters.slice(0, MAX_PARTS)) {
    const [name, ...rest] = parameter.split('='), value = decoded(rest.join('='))
    hits.push(...judged(value, { name, now, rule: KEY_PARAMETER.test(name) || secretName(name) ? 'named-secret' : undefined }))
  }
  for (const part of address.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').split('/').slice(0, MAX_PARTS)) {
    if (part.length < SHORTEST_PART || valueKind(part) !== 'real' || shownName(part)) continue
    const hit = judgeValue(part, { rule: 'path-segment', now })
    if (hit.certainty !== 'skip') hits.push(hit)
  }
  return hits
}

const literalFindings = (file, all) => loudAndQuiet(file, all).map(([isLoud, secrets]) => finding({
  check: 'mcp-config', group: 'security', family: 'secret', rule: `${file.part ?? ''}${isLoud ? 'literal' : 'literal-in-test-data'}`, path: file.path, target: file.target,
  line: file.isUsers ? undefined : secrets.find(({ hit }) => hit.line)?.hit.line, count: secrets.length, values: secrets.map(({ value }) => value), test: isTestData(file),
  text: `The MCP servers ${whereOf(file)} hold ${told(secrets)}`, fix: 'revoke',
  fixFacts: { steps: `if the file was ever pushed or shared, revoke the key at its provider; keep the key in the environment of your shell and write \${NAME} in its place in ${fileNamed(file.path)}` },
}))

const whereOf = file => `in ${fileNamed(file.path)}${file.part ? ' for this project' : file.isUsers ? ' for all your projects' : ''}`

// ---------------------------------------------------------------- unpinned

// Runners that fetch a package and start it: the words after the command, and the options that take a value.
const NPM_VALUES = ['-p', '--package', '-c', '--call', '-w', '--workspace', '--registry', '--cache', '--prefix', '--userconfig', '--node-options', '--loglevel']
const UV_VALUES = ['--from', '--with', '--with-requirements', '--with-editable', '-p', '--python', '--index', '--default-index', '--index-url', '-i', '--extra-index-url', '--find-links', '-f', '--env-file', '--directory', '--project', '--cache-dir', '--refresh-package', '--index-strategy', '--prerelease', '--constraints', '--overrides']
const RUNNERS = [
  { words: ['npx'], kind: 'npm', values: NPM_VALUES, from: ['-p', '--package'], isLocalFirst: true },
  { words: ['bunx'], kind: 'npm', values: NPM_VALUES, from: ['-p', '--package'], isLocalFirst: true },
  { words: ['bun', 'x'], kind: 'npm', values: NPM_VALUES, from: ['-p', '--package'], isLocalFirst: true },
  { words: ['npm', 'exec'], kind: 'npm', values: NPM_VALUES, from: ['--package'], isLocalFirst: true },
  { words: ['pnpm', 'dlx'], kind: 'npm', values: NPM_VALUES, from: ['--package'] },
  { words: ['yarn', 'dlx'], kind: 'npm', values: NPM_VALUES, from: ['-p', '--package'] },
  { words: ['uvx'], kind: 'python', values: UV_VALUES, from: ['--from'] },
  { words: ['uv', 'tool', 'run'], kind: 'python', values: UV_VALUES, from: ['--from'] },
  { words: ['pipx', 'run'], kind: 'python', values: ['--spec', '--python', '--index-url', '-i', '--pip-args'], from: ['--spec'] },
]
const COMMIT = '[0-9a-f]{7,64}'
const NPM_VERSION = /^[v=]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const PYTHON_VERSION = '\\d+(?:\\.\\d+)*(?:(?:a|b|rc|\\.post|\\.dev)\\d+)*(?:\\+[0-9A-Za-z.]+)?'
const PYTHON_PINNED = new RegExp(`^[\\w.-]+(?:\\[[\\w,. -]*\\])?\\s*(?:===?|@)\\s*${PYTHON_VERSION}$`, 'i')
// ./server, /opt/x, ~/x, C:\x, file:..., ${CLAUDE_PLUGIN_ROOT}/x
const ON_DISK = /^(?:\.{1,2}(?:[/\\]|$)|[/~$]|[A-Za-z]:[/\\]|(?:file|link|workspace|portal):)/
const FROM_GIT = /^(?:git[+@:]|(?:github|gitlab|bitbucket|gist):|(?:https?|ssh):\/\/|[\w.-]+\/[\w.-]+(?:#|$))/i

const isRunner = words => RUNNERS.find(r => r.words.every((word, i) => words[i] === word))

export function packageOf(command, args) {
  let words = [command, ...(Array.isArray(args) ? args : [])].filter(word => typeof word === 'string')
  if (words.length === 1) words = words[0].trim().split(/\s+/)
  if (/^(?:.*[/\\])?cmd(?:\.exe)?$/i.test(words[0]) && /^\/c$/i.test(words[1])) words = words.slice(2)
  // sh -c 'cd x && npx y'
  if (/^(?:.*\/)?(?:ba|z)?sh$/.test(words[0]) && /^-[a-z]*c$/.test(words[1]) && words[2]) words = words[2].split(/&&|[;|\n]/).map(part => part.trim().replace(/^exec\s+/, '').split(/\s+/)).findLast(part => isRunner(part)) ?? []
  if (!words.length) return null
  words[0] = words[0].replace(/^.*[/\\]/, '').replace(/\.(?:cmd|exe)$/i, '')
  const runner = isRunner(words)
  if (!runner) return null
  const { kind, isLocalFirst = false } = runner
  let first
  for (let i = runner.words.length; i < words.length; i++) {
    const [option, ...value] = words[i].split('=')
    if (runner.from.includes(option)) {
      const spec = value.length ? value.join('=') : words[i + 1]
      return spec ? { spec, kind, isLocalFirst } : null
    }
    if (words[i] === '--') { first ??= words[i + 1]; break }
    if (!words[i].startsWith('-')) { first = words[i]; break } // what follows is for the server
    if (!value.length && runner.values.includes(option)) i++
  }
  return first ? { spec: first, kind, isLocalFirst } : null
}

export function isPinned(given, kind) {
  const spec = given.trim().replace(/^(?:@[^/@]+\/)?[^/@:]+@npm:/, '').replace(/^npm:/, '')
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
    if (!found || isPinned(found.spec, found.kind)) continue
    // The lockfile of the project decides then.
    if (found.isLocalFirst && !file.isUsers && (installed ??= await installedNear(ctx, file)).has(found.spec)) continue
    open.push({ name: serverName(name, number), hash: ctx.hash(`unpinned ${name} ${found.spec}`) })
  }
  if (!open.length) return []
  return [finding({
    check: 'mcp-config', group: 'security', rule: `${file.part ?? ''}unpinned`, path: file.path, target: file.target, evidence: open.map(x => x.hash), count: open.length, cls: 'convenient', fix: 'pin',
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
