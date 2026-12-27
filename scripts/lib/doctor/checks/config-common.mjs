// scripts/lib/doctor/checks/config-common.mjs
// What the checks for secrets in settings, MCP files, env files and public names share: which files
// there are, how a JSON file is read string by string, and how the secrets of one file become findings.
//
// SECURITY          the fields that these checks have in common
// isNamed(hit)      whether only its name says that a value is a secret
// ENV_FILE          matches the path of an env file
// configFiles(ctx, test) -> Promise<{files: [File], isWhole, packages}>: those that test(path) wants of the tracked,
//                   untracked and those ignored files that may hold settings, none in node_modules. isWhole: false
//                   when git could not list the ignored ones, or could not open a folder. packages: for appOf (test-paths.mjs)
//   File = {path, entry?, target, read()}. entry: from ctx.files(), when git tracks it. target: each file has
//   its own, so that one that cannot be read keeps nothing else open. read() -> what ctx.texts gives, in the
//   time of the ctx that asked: only paths are kept for all checks, never a ctx
// fileOf(ctx, path, entry?) -> File. userFile(ctx, name, dir, file, max?) -> File of the owner's own
//                   configuration, scope 'machine', also when it is a link; name is the word for its target
// jsonStrings(text) -> every string of a text that JSON.parse takes, also below a key that is there twice:
//   {value, line, key, list, isKey}. key: its name or index in list, the object or array around it:
//   {isArray, key, up, depth}. pathOf(string) -> its keys from the top, or [] deeper than 12
// parsed(text) -> {ok, value}: JSON, as Claude Code reads it: no comments, no trailing comma
// certainIn(text, now) -> [Hit]: only the certain formats, for a text that has no other reader
// Hit = {kind, certainty, value, name?, line?, place?, hash?}: what scanString and judgeValue give, without what they
//   skip. place: fixed words and numbers for the text. hash: instead of that of value
// hitsIn(value, {name, now}) -> [Hit] of one string; judged(value, {name, rule, now}) -> [Hit]: a value as a whole;
// variableHits(value, {name, now}) -> [Hit] of the value of a variable: as a whole, or else what stands in it
// lookAt(ctx, files, look, show) -> Promise<{done, partial, gaps}>: first look(file, texts, refused) -> {found?, why?,
//   isSettled?, ...} for each file, then where the values of all files were pushed to, in a few calls of git, then
//   show(file, secrets, looked) -> Finding[]. found: from findIn. refused: why a part could not be read. why: what
//   stood in the way; then the file is not in done. refused is that too, unless isSettled; its gap has isRefused
// resultOf({done, partial, gaps}, targets, more?) -> CheckResult, with one line per reason
// findIn(ctx, file, texts, read) -> Promise<{found, why?}>: read(text) -> {hits, why?}, for the texts of a file, and
//   later for its versions on the remotes when git tracks it
// Secret = {value: an entry for `values`, hit, hits}: one per value, certain ones first
// common(check, file, secrets) -> the fields of a finding that say what and where
// told(secrets) -> '1 secret (github token GH, line 3) and 2 values that look like a secret (...; ...)'
// shownName(name) -> the name, or '' when it does not read as one: then it may hold a secret. For what is printed or saved
// plainName(name) -> the same with a wider idea of a name, for judging a value: only what is long and random is none
// pause(ctx)        between many short steps: the timers get their turn, and the time of the check holds
import { isUtf8 } from 'node:buffer'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { sha256Hex } from '../../canonical.mjs'
import { readOwners, statInside } from '../read.mjs'
import { cleanText, facts, joinedKeys, judgeValue, scanString, secretName } from '../secrets.mjs'
import { installedIn, packagesIn } from '../test-paths.mjs'
import { keyRule, readsAsName } from './key-names.mjs'
import { byNul, count, fileNamed, QUICK, shared, some, textOf } from './work-common.mjs'

export const SECURITY = Object.freeze({ ...QUICK, group: 'security' })
// Not .env.ts or .env.json, which are code.
export const ENV_FILE = /(?:^|\/)(?:\.env(?:rc|~|[._-][^/]*)?|[^/]+\.env|\.dev\.vars(?:\.[^/]*)?)$(?<!\.(?:[cm]?[jt]sx?|json|ya?ml|py|rb|php|go|md))/i
const IN_PACKAGES = /(?:^|\/)node_modules\//
// git says so and ends well. One line for each folder; a name with a line break in it can add such a line, never hide one.
const UNOPENED = /^warning: could not open directory '(?!(?:[^'\n]*\/)?node_modules\/)/m
const MAYBE_CONFIG = /(?:^|\/)(?:\.claude\/[^/]+|\.mcp\.json|\.env[^/]*)$/
// Looked for by name too: .claude may be a link or a repository of its own, which git does not look into.
const AT_THE_TOP = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json']
const MAX_DEPTH = 12
const MAX_TIPS = 300
const MAX_VERSIONS = 20
const MAX_TEXT = 1024 * 1024
const MAX_ASKED = 40000 // names of versions in one question to git
const MAX_ANSWER = 48 * 1024 * 1024 // of versions together
const SHORTEST = 12 // an address of one sign for each part and a password of four: nothing shorter says of itself that it holds a secret
const SHORTEST_NAMED = 8 // nothing shorter is one because of its name; saves time in a long file of short lines

export async function pause(ctx) {
  await nextTurn()
  if (ctx.left() <= 0) throw Object.assign(new Error('the time is over'), { code: 'TIMEOUT' })
}

// ---------------------------------------------------------------- files

const worktreeOf = ({ repo }) => repo.worktrees.find(w => w.path === repo.top)?.id ?? null
export const hereTarget = (ctx, name) => ({ wt: worktreeOf(ctx), name })
// The path as it is: ctx.hash takes two names for one that differ only by a space or a quote around them.
export const fileOf = (ctx, file, entry) => ({ path: file, entry, target: hereTarget(ctx, sha256Hex(file).slice(0, 16)), read: () => ctx.texts(file) })

export function userFile(ctx, name, dir, file, max) {
  const root = path.resolve(ctx.home, dir), full = path.join(root, file)
  return {
    path: full.startsWith(`${ctx.home}/`) ? `~${full.slice(ctx.home.length)}` : full, target: { wt: null, name, scope: 'machine' }, isUsers: true,
    async read() {
      const { ok, text, why } = readOwners(root, file, { max, notIn: [ctx.repo.top, ...ctx.repo.worktrees.map(w => w.path)] })
      return ok ? { texts: [{ where: 'file', text }] } : { texts: [], refused: why }
    },
  }
}

export async function configFiles(ctx, test) {
  const { paths, isWhole, packages } = await pathsOf(ctx)
  return { files: [...paths].filter(([file]) => test(file)).map(([file, entry]) => fileOf(ctx, file, entry)), isWhole, packages }
}

const pathsOf = ctx => shared(ctx, 'config files', async () => {
  const { tracked, untracked } = await ctx.files(), paths = new Map(), illegible = []
  const add = (file, entry) => { if (!IN_PACKAGES.test(file) && !paths.has(file)) paths.set(file, entry) }
  for (const entry of tracked) add(entry.path, entry)
  for (const file of untracked) add(file)
  let isWhole = true
  const onStdout = byNul(name => {
    if (!MAYBE_CONFIG.test(name)) return
    if (isUtf8(Buffer.from(name, 'latin1'))) add(textOf(name))
    else illegible.push(name)
  })
  const onWarnings = text => { if (UNOPENED.test(text)) isWhole = false }
  // It walks through every ignored folder. Half of the time is for reading what is known.
  try { await ctx.repo.git(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { onStdout, onWarnings, timeoutMs: ctx.left() / 2 }) } catch (e) {
    if (e instanceof TypeError) throw e
    // Only the check that began this has no time left: another one begins it again.
    if (ctx.left() <= 0) throw Object.assign(new Error('the time is over'), { code: 'TIMEOUT' })
    isWhole = false
  }
  for (const file of AT_THE_TOP) if (statInside(ctx.repo.top, file)) add(file)
  return { paths, isWhole: isWhole && !illegible.length, packages: packagesIn([...paths.keys()]) }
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

// 40 hex digits behind 0x are the address of an account or a contract, which everybody may know.
const ADDRESS = /^0x[0-9a-f]{40}$/i

export function judged(value, { name = '', rule, now }) {
  if (value.length < SHORTEST_NAMED || ADDRESS.test(value.trim())) return []
  const why = rule ?? keyRule(name, value)
  return live([judgeValue(value, { name, now, ...(why && { rule: why }) })]).map(hit => ({ ...hit, name }))
}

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

const isMistake = e => e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError
const whyOf = e => (e?.code === 'TIMEOUT' ? 'timeout' : 'special')

export async function lookAt(ctx, files, look, show) {
  const done = [], partial = [], gaps = [], all = []
  for (const file of files) {
    let looked
    try {
      const { texts, refused } = await file.read()
      // What a tracked link leads to is not in the repository, and a submodule is another one.
      const isGap = refused && refused !== 'missing' && !(/^1[26]0000$/.test(file.entry?.mode) && ['link', 'special'].includes(refused))
      looked = await look(file, texts, isGap ? refused : undefined)
      if (isGap && !looked.isSettled && !looked.why) Object.assign(looked, { why: refused, isRefused: true })
    } catch (e) {
      if (isMistake(e)) throw e
      looked = { why: whyOf(e) }
    }
    all.push({ file, looked })
  }
  await placeAll(ctx, all)
  for (const { file, looked } of all) {
    let findings = []
    try { findings = await show(file, looked.found ? secretsOf(looked.found) : [], looked) } catch (e) {
      if (isMistake(e)) throw e
      looked.why ??= whyOf(e)
    }
    const { why } = looked
    if (why) gaps.push({ path: file.path, why, isRefused: looked.isRefused })
    if (!why) done.push({ target: file.target, findings })
    else if (findings.length) partial.push({ target: file.target, findings })
  }
  return { done, partial, gaps }
}

const WHY = {
  link: 'the scan does not follow a link', dangling: 'a link that leads nowhere', 'into-project': 'a link into this project', 'too-big': 'too big', binary: 'not a text', special: 'it cannot be opened', outside: 'it cannot be opened',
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

// found = {values: Map of hash -> {hash, hit, hits}, versions: [{oid, hashes}], entry?, path, hashesIn(text), placesOf(hash)}
export async function findIn(ctx, file, texts, read) {
  const values = new Map(), versions = [], hashOf = hit => hit.hash ?? ctx.hash(hit.value)
  let why
  for (const { where, oid, text } of texts) {
    const { hits, why: gap } = await read(text)
    why ??= gap
    const hashes = new Set()
    for (const hit of hits) {
      const hash = hashOf(hit), known = values.get(hash)
      hashes.add(hash)
      if (!known) values.set(hash, { hash, hit, hits: [hit] })
      else {
        if (known.hit.certainty !== 'certain' && hit.certainty === 'certain') known.hit = hit
        // The staged version says the same again.
        if (where !== 'staged') known.hits.push(hit)
      }
    }
    // The file is the staged version when that is not given beside it. Of a link git keeps the address.
    if (oid || (texts.length === 1 && file.entry?.mode.startsWith('100'))) versions.push({ oid: oid ?? file.entry.oid, hashes })
  }
  const hashesIn = async text => new Set((await read(text)).hits.map(hashOf))
  return { why, found: { values, versions, path: file.path, isTracked: Boolean(file.entry), hashesIn, placesOf: () => ({ on: [], unsure: false }) } }
}

function secretsOf({ values, placesOf }) {
  const secrets = [...values.values()].map(({ hash, hit, hits }) => ({ hit, hits, value: { hash, certainty: hit.certainty, ...placesOf(hash), seen: seenOf(hit) } }))
  return secrets.sort((a, b) => Number(a.hit.certainty !== 'certain') - Number(b.hit.certainty !== 'certain'))
}

function seenOf(hit) {
  const { kind, name: given, length } = facts({ ...hit, value: hit.value ?? '' }), name = shownName(given)
  return { kind, ...(name && { name }), ...(length && { length }), ...(hit.line && { line: hit.line }) }
}

// Where each value was pushed to, for all files together: git is started a few times, not once for each.
async function placeAll(ctx, all) {
  if (!ctx.repo.remotes.length) return
  const open = all.filter(({ looked }) => looked.found?.isTracked && looked.found.values.size)
  if (!open.length) return
  try { await findPlaces(ctx, open.map(({ looked }) => looked.found)) } catch (e) {
    if (isMistake(e)) throw e
    for (const { looked } of open) {
      looked.found.placesOf = () => ({ on: [], unsure: true })
      looked.why ??= whyOf(e)
    }
  }
}

// The version here may be new, and the one on the remote older with the same key in it: so each file is also read as it is
// at the tip of each branch there.
async function findPlaces(ctx, files) {
  const listed = await shared(ctx, 'tips on remotes', async () => {
    const refs = await ctx.repo.git(['for-each-ref', '--format=%(objectname)', '--sort=-committerdate', `--count=${MAX_TIPS}`, 'refs/remotes'])
    return refs.split('\n').filter(Boolean)
  })
  const tips = [...new Set(listed)]
  const asked = files.filter(({ path: file }) => !file.includes('\n')) // one name per line
  const near = tips.slice(0, Math.max(1, Math.floor(MAX_ASKED / Math.max(1, asked.length))))
  const older = await olderVersions(ctx, asked, near)
  const contents = await contentsOf(ctx, new Set([...older.values()].flatMap(({ oids }) => oids)))
  const places = new Map()
  for (const file of files) {
    const all = [...file.versions], { oids = [], isAll = false } = older.get(file) ?? {}
    let isWhole = isAll && listed.length < MAX_TIPS && near.length === tips.length
    for (const oid of oids) {
      if (contents.has(oid)) all.push({ oid, hashes: await file.hashesIn(contents.get(oid)) })
      else isWhole = false
    }
    for (const { oid } of all) if (!places.has(oid)) places.set(oid, await ctx.onRemotes(oid))
    file.placesOf = hash => {
      const own = all.filter(v => v.hashes.has(hash)).map(v => places.get(v.oid))
      const on = [...new Set(own.flatMap(place => place.on))]
      return { on, unsure: own.some(place => place.unsure) || (!isWhole && !on.length) }
    }
  }
}

// Map of file -> {oids, isAll}: its versions at these tips that were not read yet.
async function olderVersions(ctx, files, tips) {
  const out = new Map(files.map(file => [file, { oids: [], isAll: true }]))
  if (!tips.length || !files.length) return out
  const input = files.flatMap(({ path: file }) => tips.map(tip => `${tip}:${file}\n`)).join('')
  // One line of answer for each name, in the same order.
  const answers = (await ctx.repo.git(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input })).split('\n')
  for (const [i, file] of files.entries()) {
    const known = new Set(file.versions.map(v => v.oid)), mine = out.get(file)
    for (const answer of answers.slice(i * tips.length, (i + 1) * tips.length)) {
      const [, oid, size] = answer.match(/^([0-9a-f]{40,64}) blob (\d+)$/) ?? []
      if (!oid || known.has(oid)) continue
      known.add(oid)
      if (mine.oids.length === MAX_VERSIONS || Number(size) > MAX_TEXT) mine.isAll = false
      else mine.oids.push(oid)
    }
  }
  return out
}

// Map of oid -> text. What is too much for one answer is not in it.
async function contentsOf(ctx, oids) {
  const out = new Map()
  if (!oids.size) return out
  const sizes = (await ctx.repo.git(['cat-file', '--batch-check=%(objectname) %(objectsize)'], { input: [...oids].map(oid => `${oid}\n`).join('') })).split('\n').map(line => line.split(' '))
  let left = MAX_ANSWER
  const wanted = sizes.filter(([, size]) => (left -= Number(size) + 100) > 0).map(([oid]) => oid)
  const bytes = await ctx.repo.git(['cat-file', '--batch'], { input: wanted.map(oid => `${oid}\n`).join(''), buffer: true })
  // For each "<oid> blob <size>\n<content>\n".
  for (let at = 0; at < bytes.length;) {
    const end = bytes.indexOf(10, at), [oid, type, size] = bytes.toString('latin1', at, end).split(' ')
    if (type !== 'blob') throw new Error('git gave an unknown answer')
    out.set(oid, bytes.toString('utf8', end + 1, end + 1 + Number(size)))
    at = end + Number(size) + 2
  }
  return out
}

// Nothing but its name says that it is a secret.
export const isNamed = ({ kind, certainty }) => kind === 'named-secret' && certainty !== 'certain'

export const common = (check, file, secrets) => ({
  check, group: 'security', family: 'secret', path: file.path, isUsers: file.isUsers, target: file.target, line: secrets.find(({ hit }) => hit.line)?.hit.line,
  count: secrets.length, values: secrets.map(({ value }) => value),
  ...(file.entry && { installed: installedIn(file.path, { isEnv: ENV_FILE.test(file.path), isNamed: secrets.every(({ hit }) => isNamed(hit)) }) }),
})

// ---------------------------------------------------------------- words

// Cleaning would put a mask in place of a part of it: then it says nothing.
const uncleaned = name => (cleanText(name) === name ? name : '')
export const plainName = name => uncleaned(facts({ kind: '', name, value: '' }).name)
export const shownName = name => { const plain = plainName(name); return readsAsName(plain) ? plain : '' }

const WORDS = { 'named-secret': 'value under a secret name', 'path-segment': 'long random part of an address', 'key-file': 'key store', 'raw-key': 'long random text', jwt: 'login token (JWT)' }
const kindWord = kind => WORDS[kind] ?? kind.replaceAll('-', ' ')
const oneOf = ({ hit, value }) => [`${kindWord(hit.kind)}${value.seen.name ? ` ${value.seen.name}` : ''}`, hit.place, !hit.place && hit.line && `line ${hit.line}`].filter(Boolean).join(', ')

// No colon after the word: cleaning takes what follows `secret:` for one.
export function told(secrets) {
  const [sure, doubtful] = [true, false].map(isSure => secrets.filter(({ hit }) => (hit.certainty === 'certain') === isSure))
  const list = (part, words, max) => part.length && `${count(part.length, ...words)} (${[...part.slice(0, max).map(oneOf), ...(part.length > max ? [`${part.length - max} more`] : [])].join('; ')})`
  return [list(sure, ['secret'], 3), list(doubtful, ['value that looks like a secret', 'values that look like a secret'], 2)].filter(Boolean).join(' and ')
}
