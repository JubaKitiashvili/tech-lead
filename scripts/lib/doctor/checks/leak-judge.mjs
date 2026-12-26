// scripts/lib/doctor/checks/leak-judge.mjs
// What a hit in a text is worth, and what we look for ourselves. Pure.
//
// judgeHit({rule, value, match, line}, {lines, now, budget}) -> [{kind, certainty, value, name?, needle}], mostly one or
//   none. It speaks of this one place, so every hit has to be judged before repeats are taken out.
//   lines: those of the text, for the rules in NEEDS_TEXT; without them these are judged by the value alone.
//   budget: {left}, one object for all hits of a text: how many characters may be read again. After that too the value
//   alone counts, so nothing gets harmless because a text is long
//   needle: how the value stands in the text
// NEEDS_TEXT    rules whose hits can only be judged with what stands around them
// fitsPath(rule, path) -> boolean: gitleaks has the rule for files of another name
// ownHits(text) -> [Own]: private keys. Own = {rule, kind, certainty, value, line, allowComment}, judged already
// oldKeyFile(ctx, {oid, path, text?, size}) -> Own, or null: for a version of a file that is named like one with a key, what only this
//   name tells: one line of random text, or a key store, of which value is empty and hash that of the version.
//   `tracked-secrets` says the same of the files that git tracks now, with the same hash. text: none when it is binary
import { OWN_FORMAT } from '../gitleaks.mjs'
import { isKeyFile, isKeyStore, pemBlocks, puttyKind } from '../private-keys.mjs'
import { joinedKeys, judgeValue, scanString, secretName, TOKEN_FORMATS } from '../secrets.mjs'
import { judged } from './config-common.mjs'
import { isRandom } from './key-names.mjs'

const CURL = 'curl-auth-user'
export const NEEDS_TEXT = new Set([OWN_FORMAT, CURL])
const PATHS = { 'freemius-secret-key': /\.php$/i, 'hashicorp-tf-password': /\.(?:tf|hcl)$/i, 'kubernetes-secret-yaml': /\.ya?ml$/i, 'nuget-config-password': /nuget\.config$/i }
export const fitsPath = (rule, path) => !Object.hasOwn(PATHS, rule) || PATHS[rule].test(path)

const live = hits => hits.filter(hit => hit.certainty !== 'skip')
const withNeedle = hits => hits.map(hit => ({ needle: hit.value, ...hit }))

// The regular expressions of gitleaks take a long s and the sign for Kelvin for an s and a k. Without a name '': the value counts alone.
const nameIn = (match, re) => match.normalize('NFKC').match(re)?.[1] ?? ''

// `{"name": "token.color.primary", "value": "#1a2b3c4d"}`: a design token. Only a name with no other word for a secret.
const STYLE = /^(?:#[0-9a-f]{3,8}|0x[0-9a-f]{8}|var\(--[\w-]+\)|\$[a-z]+(?:-\w+)+)$/i
const isStyle = (name, value) => STYLE.test(value) && /\btokens?\b/i.test(name) && !secretName(name.replace(/\btokens?\b/gi, ''))

export const budgetOf = () => ({ left: 8 * 1024 * 1024 })

export function judgeHit(hit, { lines, now, budget = budgetOf() }) {
  const { rule, value, match } = hit
  if (rule === 'generic-api-key') return withNeedle(genericHits(value, match, now))
  // The rule takes the address without its scheme, which says nothing about the password.
  if (rule === 'tl-password-in-url') return withNeedle(live(scanString(`https${match.replace(/^:\\*\/\\*\//, '://').replaceAll('\\/', '/')}`, { now })))
  // Whatever quotes stand there: only the name and the value count.
  if (rule === 'tl-aws-secret-key') return withNeedle(live(scanString(`${nameIn(match, /^([\w-]+)/)}="${value}"`, { now })))
  if (rule === 'tl-named-value') {
    const name = nameIn(match, /^\w+["']?\s*[:=]\s*["']?([\w.-]+)/)
    return (name && !secretName(name)) || isStyle(name, value) ? [] : withNeedle(live([judgeValue(value, { name, now })]))
  }
  if (rule === 'tl-app-password') {
    const name = nameIn(match, /^([\w.-]+)/)
    // `pass` alone is no name for a secret elsewhere: too many things are called so.
    return /^pass$/i.test(name) || secretName(name) ? withNeedle(live([judgeValue(value, { rule: 'named-secret', name, now })])) : []
  }
  if (rule === CURL) return withNeedle(curlHits(hit, { lines, now, budget }))
  if (rule === 'kubernetes-secret-yaml') return kubernetesHits(value, now)
  if (rule === OWN_FORMAT && lines && !isFree(value, lines[hit.line - 1] ?? '', budget)) return []
  if (rule === 'jwt-base64') return withNeedle(live([judgeValue(wrappedJwt(value) ?? value, { rule, now, isToken: true })])).map(hit => ({ ...hit, needle: value }))
  return withNeedle(live([judgeValue(value, { rule, now, isToken: !BY_PLACE.test(rule) })]))
}

// These know a place where a password stands, and nothing about what it looks like.
const BY_PLACE = /^(?:curl-|hashicorp-tf-password$|nuget-)/

// The rule takes what follows on the next lines too. A token that goes on there does not have its three parts on the first.
function wrappedJwt(value) {
  const tokenIn = text => Buffer.from(text, 'base64').toString('latin1').match(/^eyJ[\w-]+\.eyJ[\w-]+\.[\w-]{20,}/)?.[0]
  return tokenIn(value.split(/[\r\n]/, 1)[0]) ?? tokenIn(value)
}

// ---------------------------------------------------------------- generic-api-key

const NO_SECRET = /^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{56}|[0-9a-f]{64}|[0-9a-f]{96}|[0-9a-f]{128}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i
const CONSTANT = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/

function genericHits(value, match, now) {
  if (NO_SECRET.test(value) || CONSTANT.test(value)) return []
  // At most some hundred characters: the rule limits them.
  const words = match.slice(0, match.lastIndexOf(value)).split(/[\s"'`=:>|,?]+/).filter(Boolean), name = words.at(-1) ?? ''
  return judged(value, { name: secretName(name) ? name : words.join(' '), now })
}

// ---------------------------------------------------------------- rules that need more than the value

const MAX_COMMAND = 4000 // characters before and behind the login

// Where a command leads to says whether its login is one for this machine. The login can stand several times in these
// lines, and is harmless only when it is in every place.
function curlHits({ value, line }, { lines, now, budget }) {
  const plain = value.replace(/^(["'])(.*)\1$/s, '$2'), colon = plain.indexOf(':')
  const alone = () => live([judgeValue(plain.slice(colon + 1) || plain.slice(0, colon), { rule: 'basic-auth', now })])
  if (!lines?.[line - 1]) return alone()
  let from = line - 1, to = line
  while (from > 0 && line - from < 40 && isContinued(lines[from - 1])) from--
  while (to < lines.length && to - line < 40 && isContinued(lines[to - 1])) to++
  const text = lines.slice(from, to).join('\n')
  budget.left -= text.length
  // An escaped text does not have the login as gitleaks saw it.
  if (budget.left < 0 || !text.includes(plain)) return alone()
  for (let at = text.indexOf(plain); at !== -1; at = text.indexOf(plain, at + plain.length)) {
    const start = Math.max(0, at - MAX_COMMAND), end = at + plain.length
    budget.left -= 2 * MAX_COMMAND
    if (budget.left < 0) return alone()
    const here = scanString(text.slice(start, end + MAX_COMMAND), { now }).filter(hit => hit.kind === 'basic-auth' && hit.start + start < end && hit.end + start > at)
    // Not known as a login there: then nothing says that it is harmless.
    const found = here.length ? live(here) : alone()
    if (found.length) return found
  }
  return []
}
const isContinued = line => /\\\r?$/.test(line)

function kubernetesHits(value, now) {
  const colon = value.indexOf(':'), name = value.slice(0, colon).trim(), needle = value.slice(colon + 1).replace(/^[\s|>+-]+/, '').replace(/^["']|["']$/g, '')
  const bytes = Buffer.from(needle, 'base64'), text = bytes.toString('utf8')
  const isText = bytes.length > 0 && !/[\p{Cc}\ufffd]/u.test(text.replace(/\s/g, ''))
  return live([judgeValue(isText ? text : needle, { name, rule: secretName(name) ? 'named-secret' : 'kubernetes-secret-yaml', now })]).map(hit => ({ ...hit, name, needle }))
}

const FORMATS = TOKEN_FORMATS.map(({ kind, prefix, rest, front }) => ({ kind, whole: new RegExp(`^${prefix}${rest}$`), front: new RegExp(`${front}$`), behind: new RegExp(`^${rest.match(/\(\?![^)]*\)$/)?.[0] ?? ''}`) }))
const LONGEST_FRONT = 24 // a colour code
function isFree(value, line, budget) {
  const format = FORMATS.find(({ whole }) => whole.test(value))
  budget.left -= line.length
  if (!format || budget.left < 0 || !line.includes(value)) return true // changed since, or joined from pieces
  for (let i = line.indexOf(value); i !== -1; i = line.indexOf(value, i + value.length)) {
    if (format.front.test(line.slice(Math.max(0, i - LONGEST_FRONT), i)) && format.behind.test(line.slice(i + value.length, i + value.length + 1))) return true
  }
  return false
}

// ---------------------------------------------------------------- ours

export function ownHits(text) {
  const found = [...privateKeys(text)]
  if (!found.length) return []
  const lines = text.split('\n')
  let line = 1, next = text.indexOf('\n')
  return found.sort((a, b) => a.at - b.at).map(({ rule, value, at }) => {
    for (; next !== -1 && next < at; next = text.indexOf('\n', next + 1)) line++
    return { rule, kind: rule, certainty: 'certain', value, line, allowComment: lines[line - 1].includes('gitleaks:allow') }
  })
}

function* privateKeys(text) {
  if (puttyKind(text) === 'real') yield { rule: 'private-key', value: text, at: 0 }
  if (!text.includes('PRIVATE KEY')) return
  // A key over several strings, one on each line, as in a list of permission rules.
  const starts = [0]
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  const strings = starts.map((start, i) => stringOf(text.slice(start, (starts[i + 1] ?? text.length + 1) - 1))), joined = joinedKeys(strings)
  for (const { from, value } of joined) yield { rule: 'private-key', value, at: starts[from] }
  for (const { start, end, kind } of pemBlocks(text)) {
    // Its first piece alone looks like a key that was cut off.
    if (kind === 'real' && !joined.some(({ from, to }) => start >= starts[from] && start < (starts[to + 1] ?? Infinity))) yield { rule: 'private-key', value: text.slice(start, end), at: start }
  }
}
function stringOf(line) {
  const text = line.trim().replace(/,$/, '')
  if (!text.startsWith('"')) return null
  try { const value = JSON.parse(text); return typeof value === 'string' ? value : null } catch { return null }
}

const LARGEST_KEY = 64 * 1024 // a larger binary file with the ending .key is a presentation
const LONGEST_RAW = 200
export function oldKeyFile(ctx, { oid, path, text, size }) {
  const own = { line: 1, allowComment: false, certainty: 'look' }
  if (text === undefined) return isKeyStore(path) || (isKeyFile(path) && size <= LARGEST_KEY) ? { ...own, rule: 'key-file', kind: 'key-file', value: '', hash: ctx.hash(`file ${oid}`) } : null
  const value = text.trim()
  return /\.key$/i.test(path) && value.length <= LONGEST_RAW && isRandom(value) && !live(scanString(text, { now: ctx.now })).some(hit => hit.certainty === 'certain') ? { ...own, rule: 'raw-key', kind: 'raw-key', value } : null
}
