// scripts/lib/doctor/checks/config-common.mjs
// What the checks for secrets in settings, MCP files, env files and public names share: which files
// there are, how a JSON file is read string by string, and how the secrets of one file become findings.
//
// SECURITY          the fields that these checks have in common
// ENV_FILE          matches the path of an env file
// configFiles(ctx) -> Promise<{files: [File], isWhole}>, once per scan: tracked, untracked and those ignored
//                   files that may hold settings, none in node_modules. isWhole: false when git could
//                   not list the ignored ones
//   File = {path, entry?, target, read()}. entry: from ctx.files(), when git tracks it. target: each file has
//   its own, so that one that cannot be read keeps nothing else open. read() -> what ctx.texts gives
// fileOf(ctx, path, entry?) -> File. userFile(ctx, name, dir, file, max?) -> File of the owner's own
//                   configuration, scope 'machine'; name is the word for its target
// jsonStrings(text) -> every string of a text that JSON.parse takes, also below a key that is there twice:
//   {value, line, key, list, isKey}. key: its name or index in list, the object or array around it:
//   {isArray, key, up, depth}. pathOf(string) -> its keys from the top, or [] deeper than 12
// parsed(text) -> {ok, value}: JSON, as Claude Code reads it: no comments, no trailing comma
// certainIn(text, now) -> [Hit]: only the certain formats, for a text that has no other reader
// Hit = {kind, certainty, value, name?, line?, place?, hash?}: what scanString and judgeValue give, without what they
//   skip. place: fixed words and numbers for the text. hash: instead of that of value
// hitsIn(value, {name, now}) -> [Hit] of one string; judged(value, {name, rule, now}) -> [Hit]: a value as a whole;
// variableHits(value, {name, now}) -> [Hit] of the value of a variable: as a whole, or else what stands in it
// lookAt(ctx, files, look) -> Promise<{done, partial, gaps}>: look(file, texts) -> {findings, why?} for each file.
//   why: what stood in the way; then the file is not in done. Its third argument is why a part could not be
//   read; with isSettled in the answer that is no gap
// resultOf({done, partial, gaps}, targets, more?) -> CheckResult, with one line per reason
// secretsOf(ctx, file, texts, read) -> Promise<{secrets, why?}>: read(text) -> {hits, why?}, for the texts of
//   a file, and for the versions on the remotes when git tracks it. secrets: one per value,
//   {value: an entry for `values`, hit, hits}, certain ones first
// isTestData(file)  as isTestPath, but nothing in the owner's own configuration is test data
// loudAndQuiet(file, secrets) -> [[isLoud, secrets]], without empty ones: in test data only a provider's token is loud
// told(secrets) -> '1 secret (github token GH, line 3) and 2 values that look like a secret (...; ...)'
// shownName(name) -> the name, or '' when it does not read as one: then it may hold a secret
// pause(ctx)        between many short steps: the timers get their turn, and the time of the check holds
import { isUtf8 } from 'node:buffer'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { readInside, statInside } from '../read.mjs'
import { facts, joinedKeys, judgeValue, scanString, secretName } from '../secrets.mjs'
import { isTestPath } from '../test-paths.mjs'
import { byNul, count, fileNamed, QUICK, shared, some, textOf } from './work-common.mjs'

export const SECURITY = Object.freeze({ ...QUICK, group: 'security' })
// Not .env.ts or .env.json, which are code.
export const ENV_FILE = /(?:^|\/)(?:\.env(?:rc|~|[._-][^/]*)?|[^/]+\.env|\.dev\.vars(?:\.[^/]*)?)$(?<!\.(?:[cm]?[jt]sx?|json|ya?ml|py|rb|php|go|md))/i
const IN_PACKAGES = /(?:^|\/)node_modules\//
const MAYBE_CONFIG = /(?:^|\/)(?:\.claude\/[^/]+|\.mcp\.json|\.env[^/]*)$/
// Looked for by name too: .claude may be a link or a repository of its own, which git does not look into.
const AT_THE_TOP = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json']
const MAX_DEPTH = 12
const MAX_TIPS = 300
const MAX_VERSIONS = 20
const MAX_TEXT = 1024 * 1024
const SHORTEST = 12 // `a://b:cdef@h`: nothing shorter says of itself that it holds a secret
const SHORTEST_NAMED = 8 // nothing shorter is one because of its name; saves time in a long file of short lines

export async function pause(ctx) {
  await nextTurn()
  if (ctx.left() <= 0) throw Object.assign(new Error('the time is over'), { code: 'TIMEOUT' })
}

// ---------------------------------------------------------------- files

const worktreeOf = ({ repo }) => repo.worktrees.find(w => w.path === repo.top)?.id ?? null
export const hereTarget = (ctx, name) => ({ wt: worktreeOf(ctx), name })
export const fileOf = (ctx, file, entry) => ({ path: file, entry, target: hereTarget(ctx, ctx.hash(`file ${file}`)), read: () => ctx.texts(file) })

export function userFile(ctx, name, dir, file, max) {
  const root = path.resolve(ctx.home, dir), full = path.join(root, file)
  return {
    path: full.startsWith(`${ctx.home}/`) ? `~${full.slice(ctx.home.length)}` : full, target: { wt: null, name, scope: 'machine' }, isUsers: true,
    async read() {
      const { ok, text, why } = readInside(root, file, { max })
      return ok ? { texts: [{ where: 'file', text }] } : { texts: [], refused: why }
    },
  }
}

export const configFiles = ctx => shared(ctx, 'config files', async () => {
  const { tracked, untracked } = await ctx.files(), files = new Map(), illegible = []
  const add = (file, entry) => { if (!IN_PACKAGES.test(file) && !files.has(file)) files.set(file, fileOf(ctx, file, entry)) }
  for (const entry of tracked) add(entry.path, entry)
  for (const file of untracked) add(file)
  let isWhole = true
  const onStdout = byNul(name => {
    if (!MAYBE_CONFIG.test(name)) return
    if (isUtf8(Buffer.from(name, 'latin1'))) add(textOf(name))
    else illegible.push(name)
  })
  // It walks through every ignored folder. Half of the time is for reading what is known.
  try { await ctx.repo.git(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { onStdout, timeoutMs: ctx.left() / 2 }) } catch (e) {
    if (e instanceof TypeError) throw e
    isWhole = false
  }
  for (const file of AT_THE_TOP) if (statInside(ctx.repo.top, file)) add(file)
  return { files: [...files.values()], isWhole: isWhole && !illegible.length }
})

// ---------------------------------------------------------------- JSON

export function parsed(text) {
  try { return { ok: true, value: JSON.parse(text.replace(/^\ufeff/, '')) } } catch { return { ok: false } }
}

// Only for a text that `parsed` took. Not JSON.parse alone: it says no line, and of a key that is there
// twice it drops the first value.
export function* jsonStrings(text) {
  let list = null, key, line = 1, wantsKey = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\n') line++
    else if (c === '{' || c === '[') {
      list = { isArray: c === '[', key, up: list, depth: (list?.depth ?? 0) + 1 }
      key = list.isArray ? 0 : ''
      wantsKey = !list.isArray
    } else if (c === '}' || c === ']') {
      key = list.key
      list = list.up
      wantsKey = false
    } else if (c === ',') {
      if (list.isArray) key++
      else wantsKey = true
    } else if (c === '"') {
      const start = i
      for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++
      const value = JSON.parse(text.slice(start, i + 1))
      if (wantsKey) key = value
      yield { value, line, key, list, isKey: wantsKey }
      wantsKey = false
    }
  }
}

export function pathOf({ key, list }) {
  if (!list || list.depth > MAX_DEPTH) return []
  const keys = [key]
  for (let at = list; at.up; at = at.up) keys.unshift(at.key)
  return keys
}

// ---------------------------------------------------------------- secrets in a text

const live = hits => hits.filter(hit => hit.certainty !== 'skip')

export const judged = (value, { name = '', rule, now }) => (value.length < SHORTEST_NAMED ? [] : live([judgeValue(value, { name, now, ...(rule && { rule }) })]).map(hit => ({ ...hit, name })))

export function hitsIn(value, { name = '', now }) {
  const hits = value.length < SHORTEST ? [] : live(scanString(value, { now }))
  return hits.length || !secretName(name) ? hits : judged(value, { name, now })
}

export function variableHits(value, { name, now }) {
  const hits = judged(value, { name, now })
  // OPTIONS="--api-key=..."
  return hits.length ? hits : hitsIn(value, { now })
}

export function certainIn(text, now) {
  const hits = scanString(text, { now }).filter(hit => hit.certainty === 'certain')
  if (text.includes('PRIVATE KEY')) {
    // One string on each line, as in a list of permission rules.
    const strings = text.split('\n').map(line => { const { value } = parsed(line.trim().replace(/,$/, '')); return typeof value === 'string' ? value : null })
    for (const { from, value } of joinedKeys(strings)) hits.push({ kind: 'private-key', certainty: 'certain', value, line: from + 1 })
  }
  let line = 1, next = text.indexOf('\n')
  return hits.map(hit => {
    if (hit.line) return hit
    for (; next !== -1 && next < hit.start; next = text.indexOf('\n', next + 1)) line++
    return { ...hit, line }
  })
}

// ---------------------------------------------------------------- one file after the other

export async function lookAt(ctx, files, look) {
  const done = [], partial = [], gaps = []
  for (const file of files) {
    let result
    try {
      const { texts, refused } = await file.read()
      // What a tracked link leads to is not in the repository, and a submodule is another one.
      const isGap = refused && refused !== 'missing' && !(/^1[26]0000$/.test(file.entry?.mode) && ['link', 'special'].includes(refused))
      result = await look(file, texts, isGap ? refused : undefined)
      if (isGap && !result.isSettled) result.why ??= refused
    } catch (e) {
      if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError) throw e
      result = { findings: [], why: e?.code === 'TIMEOUT' ? 'timeout' : 'special' }
    }
    const { findings, why } = result
    if (why) gaps.push({ path: file.path, why })
    if (!why) done.push({ target: file.target, findings })
    else if (findings.length) partial.push({ target: file.target, findings })
  }
  return { done, partial, gaps }
}

const WHY = {
  link: 'the scan does not follow a link', 'too-big': 'too big', binary: 'not a text', special: 'it cannot be opened', outside: 'it cannot be opened',
  'not-json': 'not valid JSON (a comment or a comma too many is enough), so only known key formats were looked for', timeout: 'not in time',
}
const REASON = { timeout: 'timeout', 'not-json': 'not-json' }

export function resultOf({ done, partial, gaps }, targets, { notChecked = [], collapsed = [] } = {}) {
  const entries = [...Map.groupBy(gaps, gap => WHY[gap.why])].map(([sentence, list]) => ({
    reason: REASON[list[0].why] ?? 'not-read', kind: 'needs-you', text: `not fully looked for secrets in ${some([...new Set(list.map(gap => fileNamed(gap.path)))])}: ${sentence}`,
  }))
  return { done, partial, targets, collapsed, notChecked: [...entries, ...notChecked] }
}

export const NOT_LISTED = { reason: 'not-listed', kind: 'needs-you', text: 'the files that git ignores could not all be listed, so settings, MCP and env files among them may be missing here' }

// ---------------------------------------------------------------- the secrets of one file

export async function secretsOf(ctx, file, texts, read) {
  const found = new Map(), versions = []
  let why
  const hashOf = hit => hit.hash ?? ctx.hash(hit.value)
  for (const { where, oid, text } of texts) {
    const { hits, why: gap } = await read(text)
    why ??= gap
    const hashes = new Set()
    for (const hit of hits) {
      const hash = hashOf(hit), known = found.get(hash)
      hashes.add(hash)
      if (!known) found.set(hash, { hash, hit, hits: [hit] })
      else {
        if (known.hit.certainty !== 'certain' && hit.certainty === 'certain') known.hit = hit
        // The staged version says the same again.
        if (where !== 'staged') known.hits.push(hit)
      }
    }
    // The file is the staged version when that is not given beside it. Of a link git keeps the address.
    if (oid || (texts.length === 1 && file.entry?.mode.startsWith('100'))) versions.push({ oid: oid ?? file.entry.oid, hashes })
  }
  if (!found.size) return { secrets: [], why }
  let placesOf = () => ({ on: [], unsure: false })
  if (file.entry && ctx.repo.remotes.length) {
    try { placesOf = await placesIn(ctx, file, versions, async text => new Set((await read(text)).hits.map(hashOf))) } catch (e) {
      if (e instanceof TypeError || e instanceof ReferenceError) throw e
      placesOf = () => ({ on: [], unsure: true })
      why ??= e?.code === 'TIMEOUT' ? 'timeout' : 'special'
    }
  }
  const secrets = [...found.values()].map(({ hash, hit, hits }) => ({ hit, hits, value: { hash, certainty: hit.certainty, ...placesOf(hash), seen: seenOf(hit) } }))
  return { why, secrets: secrets.sort((a, b) => Number(a.hit.certainty !== 'certain') - Number(b.hit.certainty !== 'certain')) }
}

function seenOf(hit) {
  const { kind, name, length } = facts({ ...hit, value: hit.value ?? '' })
  return { kind, ...(name && { name }), ...(length && { length }), ...(hit.line && { line: hit.line }) }
}

// Where each value was pushed to. The version here may be new, and the one on the remote older with the same
// key in it: so the file is also read as it is at the tip of each branch there.
async function placesIn(ctx, { path: file }, versions, hashesIn) {
  const all = [...versions], known = new Set(all.map(v => v.oid))
  const tips = await shared(ctx, 'tips on remotes', async () => (await ctx.repo.git(['for-each-ref', '--format=%(refname)', '--sort=-committerdate', `--count=${MAX_TIPS}`, 'refs/remotes'])).split('\n').filter(Boolean))
  let isAll = tips.length < MAX_TIPS && !file.includes('\n') // one name per line
  if (tips.length && !file.includes('\n')) {
    const answer = await ctx.repo.git(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: tips.map(tip => `${tip}:${file}\n`).join('') })
    const older = new Map([...answer.matchAll(/^([0-9a-f]{40,64}) blob (\d+)$/gm)].map(([, oid, size]) => [oid, Number(size)]).filter(([oid]) => !known.has(oid)))
    for (const [oid, size] of [...older].slice(0, MAX_VERSIONS)) {
      if (size > MAX_TEXT) { isAll = false; continue }
      all.push({ oid, hashes: await hashesIn(await ctx.repo.git(['cat-file', 'blob', oid])) })
    }
    if (older.size > MAX_VERSIONS) isAll = false
  }
  const places = new Map()
  for (const { oid } of all) places.set(oid, await ctx.onRemotes(oid))
  return hash => {
    const own = all.filter(v => v.hashes.has(hash)).map(v => places.get(v.oid))
    const on = [...new Set(own.flatMap(place => place.on))]
    return { on, unsure: own.some(place => place.unsure) || (!isAll && !on.length) }
  }
}

export const isTestData = file => !file.isUsers && isTestPath(file.path)

export function loudAndQuiet(file, secrets) {
  const isLoud = ({ hit }) => !isTestData(file) || (hit.certainty === 'certain' && hit.kind !== 'private-key')
  return [true, false].map(loud => [loud, secrets.filter(secret => isLoud(secret) === loud)]).filter(([, list]) => list.length)
}

// ---------------------------------------------------------------- words

export const shownName = name => facts({ kind: '', name, value: '' }).name

const WORDS = { 'named-secret': 'value under a secret name', 'path-segment': 'long random part of an address', 'key-file': 'key store', jwt: 'login token (JWT)' }
const kindWord = kind => WORDS[kind] ?? kind.replaceAll('-', ' ')
const oneOf = ({ hit, value }) => [`${kindWord(hit.kind)}${value.seen.name ? ` ${value.seen.name}` : ''}`, hit.place, !hit.place && hit.line && `line ${hit.line}`].filter(Boolean).join(', ')

// No colon after the word: cleaning takes what follows `secret:` for one.
export function told(secrets) {
  const [sure, doubtful] = [true, false].map(isSure => secrets.filter(({ hit }) => (hit.certainty === 'certain') === isSure))
  const list = (part, words, max) => part.length && `${count(part.length, ...words)} (${[...part.slice(0, max).map(oneOf), ...(part.length > max ? [`${part.length - max} more`] : [])].join('; ')})`
  return [list(sure, ['secret'], 3), list(doubtful, ['value that looks like a secret', 'values that look like a secret'], 2)].filter(Boolean).join(' and ')
}
