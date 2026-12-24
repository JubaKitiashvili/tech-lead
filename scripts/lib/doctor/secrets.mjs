// scripts/lib/doctor/secrets.mjs
// What counts as a secret, how sure we are, and the only way anything about one gets out: kind,
// name and length. The text comes from a project that may be hostile and may be 512 KB on one
// line, so no pattern here takes more than linear time. Pure: no file, no process.
//
// scanString(text, {now}?) -> [{start, end, kind, certainty: 'certain'|'look'|'skip', why, value,
//   name}]: in order of start, never overlapping; where two match, the first in list order wins.
//   why: a valueKind, or 'service', 'other', 'expired', 'local', 'short', 'encrypted'.
// judgeValue(value, {name?, rule?, now?}?) -> {kind, certainty, why}: how sure we are of one value.
//   A known format counts wherever it is in the value; kind 'unknown' when nothing speaks for it.
// valueKind(v) -> 'empty'|'ref'|'placeholder'|'dev'|'public'|'word'|'real'
// jwtKind(v, now?) -> 'public'|'service'|'dev'|'expired'|'other': payload only, no signature check
// pemKind(text) -> 'real'|'encrypted'|'not-a-key'|'none': the worst private key in text
// joinedKeys(strings) -> [{from, to, value}]: private keys cut into neighbouring strings, from and
//   to included. A whole key in one string is for scanString.
// secretName(name) -> boolean: a variable, key or option of this name holds a secret
// norm(v) -> string; secretHash(key, v) -> 16 hex: the same for every spelling of one value
// facts(hit) -> {kind, name, length}: all that is ever shown of a value
// maskText(text) -> string: known secrets, and what looks like one, as `<secret 40 chars lower+digits>`
// cleanText(s, max = 200) -> string: one masked line without control or invisible characters
//
// now: milliseconds, a Date or an ISO instant; the real clock when absent.
import { createHmac } from 'node:crypto'

// Not in the middle of a word. The n of an escaped newline and the end of a %3D are no word.
const FREE = '(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt])|(?<=%[0-9A-Fa-f]{2}))'
// The same for short beginnings that are also parts of snake_case and kebab-case names.
const ALONE = '(?:(?<![A-Za-z0-9_-])|(?<=\\\\[nrt])|(?<=%[0-9A-Fa-f]{2}))'
const CERTAIN = [
  ['anthropic-key', FREE + 'sk-ant-[\\w-]{20,}'],
  ['openrouter-key', FREE + 'sk-or-v1-[0-9a-f]{64}'],
  ['openai-key', `${FREE}sk-(?:(?:proj|svcacct|admin)-[\\w-]{40,}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20,})`],
  ['github-token', `${FREE}(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\\w{60,})`],
  ['gitlab-token', FREE + 'gl(?:pat|dt|rt|rtr|cbt|ptt|ft|imt|agent|soat|oas|ffct)-[\\w-]{20,}(?:\\.[\\w-]+){0,2}'],
  ['slack-token', `${FREE}(?:xox[a-z](?:\\.xox[a-z])?-[A-Za-z0-9-]{20,}|xapp-\\d-[A-Za-z0-9-]{20,})`],
  ['slack-webhook', 'https://hooks\\.slack\\.com/(?:services|workflows|triggers)/[\\w/]{30,}'],
  ['stripe-live', FREE + '[sr]k_live_[A-Za-z0-9]{16,}'],
  ['webhook-secret', FREE + 'whsec_[A-Za-z0-9+/=]{24,}'],
  ['supabase-token', `${FREE}(?:sbp_(?:oauth_)?[0-9a-f]{40,}|sb_secret_[\\w-]{20,})`],
  ['npm-token', FREE + 'npm_[A-Za-z0-9]{36,}'],
  ['vercel-token', FREE + 'vc[pkciar]_[A-Za-z0-9]{24,}'],
  ['huggingface-token', ALONE + 'hf_[A-Za-z0-9]{34,}'],
  ['replicate-token', ALONE + 'r8_[A-Za-z0-9]{37,}'],
  ['groq-key', FREE + 'gsk_[A-Za-z0-9]{40,}'],
  ['xai-key', FREE + 'xai-[A-Za-z0-9]{70,}'],
  ['perplexity-key', FREE + 'pplx-[A-Za-z0-9]{40,}'],
  ['resend-key', ALONE + 're_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}'],
  ['sendgrid-key', ALONE + 'SG\\.[\\w-]{20,24}\\.[\\w-]{39,50}'],
  ['firecrawl-key', ALONE + 'fc-[0-9a-f]{32,}'],
  ['notion-token', FREE + 'ntn_[A-Za-z0-9]{40,}'],
  ['linear-token', FREE + 'lin_(?:api|oauth)_[A-Za-z0-9]{32,}'],
  ['digitalocean-token', FREE + 'do[opr]_v1_[0-9a-f]{64,}'],
  ['cloudflare-token', FREE + 'cf(?:ut|at|k)_[A-Za-z0-9]{40,}'],
  ['fly-token', FREE + 'FlyV1 fm\\d_[\\w+/=,-]{40,}'],
  ['doppler-token', ALONE + 'dp\\.(?:pt|st|ct|sa|scim|audit)\\.[\\w.-]{40,}'],
  ['neon-key', FREE + 'napi_[a-z0-9]{40,}'],
  ['shopify-token', FREE + 'shp[a-z]{2}_[a-fA-F0-9]{32,}'],
  ['apify-token', FREE + 'apify_api_[A-Za-z0-9]{30,}'],
  ['sentry-token', FREE + 'sntry[su]_[\\w+/=-]{40,}'],
  ['posthog-key', FREE + 'phx_[A-Za-z0-9]{40,}'],
  ['tavily-key', FREE + 'tvly-[\\w-]{20,}'],
  ['telegram-bot-token', '(?<!\\d)\\d{8,10}:AA[\\w-]{33}(?![\\w-])'],
]
const LOOK = [
  ['google-key', `${FREE}(?:AIza[\\w-]{35,}|GOCSPX-[\\w-]{28,})`],
  ['aws-key-id', FREE + '(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}(?![A-Za-z0-9])'],
  ['stripe-test-key', FREE + '[sr]k_test_[A-Za-z0-9]{16,}'],
]
const JWT = ALONE + 'eyJ[\\w-]{8,}\\.eyJ[\\w-]{8,}\\.[\\w-]{10,}'
const FORMATS = [...CERTAIN.map(([kind, re]) => [kind, 'certain', new RegExp(re, 'g')]), ['jwt', '', new RegExp(JWT, 'g')],
  ...LOOK.map(([kind, re]) => [kind, 'look', new RegExp(re, 'g')])]
const KNOWN = new RegExp(`^(?:${[...CERTAIN, ...LOOK].map(([, re]) => re).join('|')}|${JWT})$`)
// Inside a known format, whose random part may hold any short word, only a clear sign of a sample.
const FAKE = /x{6,}|\*{3,}|\.{3}|(.)\1{7,}|example|placeholder|redacted|your[-_]|[-_]here\b|abcdefgh|12345678|deadbeef/i
const isSample = v => FAKE.test(v) || (!/\d/.test(v) && (!/[a-z]/.test(v) || !/[A-Z]/.test(v)))

const QUOTE = '\\\\{0,4}["\'`]?' // a quote of any escape level, or none
const AWS_NAME = /^aws_?secret_?access_?key$/i, AWS_VALUE = /^(?![0-9a-f]{40}$)[A-Za-z0-9/+]{40}$/
const AWS = new RegExp(`(aws_?secret_?access_?key)${QUOTE}[ \\t]{0,8}(?:=>|[:=]|[ \\t])[ \\t]{0,8}${QUOTE}([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])`, 'gi')
const ASSIGN = new RegExp(`(?<![\\w.$-])([\\w.$-]{1,100})${QUOTE}\\]?[ \\t]{0,8}(=>|:=|={1,3}|:)[ \\t]{0,8}`, 'g')
const FLAG = /(?<![\w-])--?([a-z][\w-]{0,99})[ \t]{1,8}(?![-\s])/gi
const SCHEME = new RegExp(`${QUOTE}(?:bearer|basic|token|bot|digest)[ \\t]{1,8}`, 'iy')
const BEARER = /\bbearer[ \t]{1,8}([\w.~+/=-]{20,})/gi
const SSHPASS = /\bsshpass[ \t]{1,8}-p[ \t]{0,8}/g
const NAME_BEFORE = new RegExp(`(?:(?<![\\w.$-])([\\w.$-]{1,100})${QUOTE}\\]?[ \\t]{0,8}(?:=>|:=|={1,3}|:)|(?<![\\w-])--?([\\w-]{1,100})[ \\t])[ \\t]{0,8}${QUOTE}(?:(?:bearer|basic|token|bot)[ \\t]{1,4})?$`, 'i')
const HEADER = /^(?:(?:proxy-)?authorization|(?:x|private|api)-[\w-]*(?:key|token|secret|auth)[\w-]*)$/i
// Where the place says "password", so that a plain word is one too.
const PLACES = new Set(['password-in-url', 'basic-auth', 'sshpass', 'curl-auth-user'])
const LOCAL = /^(?:localhost|127\.[\d.]+|0\.0\.0\.0|\[::1\]|host\.docker\.internal|postgres|postgresql|db|database|redis|mysql|mongo|rabbitmq|minio|[\w.-]+\.(?:local|localhost|test|example)|(?:[\w-]+\.)*example\.(?:com|org|net))$/i
const LOCAL_CURL = /(?<![\w.-])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(?![\w.-])/

const entropy = v => {
  const seen = {}
  for (const c of v) seen[c] = (seen[c] ?? 0) + 1
  return -Object.values(seen).reduce((sum, n) => sum + n / v.length * Math.log2(n / v.length), 0)
}

// ---- values

export function norm(v) {
  let out = String(v).replace(/(?<!\\)\\+r/g, '').replace(/(?<!\\)\\+n/g, '\n').replaceAll('\r', '').trim()
  for (let i = 0; i < 3; i++) {
    const quote = out.match(/^\\{0,4}["'`]/)?.[0]
    if (!quote || out.length < 2 * quote.length || !out.endsWith(quote)) break
    out = out.slice(quote.length, -quote.length).trim()
  }
  return out
}

export const secretHash = (key, v) =>
  createHmac('sha256', key).update('tl-doctor-secret-v1\0').update(norm(v)).digest('hex').slice(0, 16)

const PUBLIC = /^(?:pk_(?:live|test)_|sb_publishable_|pk\.eyJ|phc_|G-[A-Z0-9]{6,}$|UA-\d|GTM-|ca-pub-|appl_|goog_|ssh-(?:rsa|ed25519) |ecdsa-sha2|-----BEGIN (?:[A-Z]+ )?(?:PUBLIC KEY|CERTIFICATE))/
const REF = /^(?:\$\{|\$\(|\$(?:[A-Z_][A-Z0-9_]*|[A-Za-z_]+|\d)$|\$env:|`|%[A-Z_]+%$|\{\{|<%|(?:op|vault|sm|bws|doppler|secret|keychain):\/\/|vault:|arn:aws:|env[.:(]|file:|encrypted:|ENC\[|https?:\/\/|!(?:Ref|Sub|GetAtt|vault|secret|env)\b)|\b(?:process\.env|import\.meta\.env|Deno\.env|os\.environ|getenv)\b/i
const EMBEDDED = /\$\{[^{}]{0,200}\}|\$\([^()]{0,200}\)|\{\{[^{}]{0,200}\}\}|(?<![A-Za-z0-9])\$[A-Z_][A-Z0-9_]{2,}/g
const PLACEHOLDER = /^(?:\*+|\.+|-+|_+|#+|0+|<[^<>]*>|\[[^[\]]*\]|\{[^{}]*\}|n\/?a|none|null|nil|undefined|true|false|yes|no|tbd|fixme|empty|unset|hidden|masked)$|(?:^|[^a-z])(?:your|example|placeholder|dummy|change[-_ ]?(?:me|this|it)|replace[-_ ]?(?:me|this|with)|(?:insert|put|fill)[-_ ](?:your|the|here|a)|redacted|goes[-_ ]here|not[-_ ]?a[-_ ]?real|fake|sample|todo|ci[-_](?:only|dummy|test)|build[-_]?time)(?![a-z])|x{4,}|\*{3,}|\.{3}|…|0123456789|1234567890|abcdefgh|deadbeef|^(.)\1+$/i
const DEV = /^(?:(?:my|dev|test|local|db|app|user|admin|postgres)[-_]?)?(?:postgres(?:ql)?|p[a@]ss(?:w[o0]?r?d)?|pwd|root|admin|administrator|test|testing|secret|token|key|user|username|mysql|redis|guest|minio(?:admin)?|supabase|prisma|dev|development|local|docker|app|demo|letmein|qwerty|1234)[\W_]*\d{0,6}[\W_]*$/i
const mixes = v => /\d/.test(v) && /[A-Za-z]/.test(v)

// A piece of a name that a person wrote: a word, camelCase, one short number in or beside it, a
// date, 60x60, v2beta1. Random text of some length does not pass.
const HUMPS = '(?:[A-Z][a-z]+)'
const PIECE = new RegExp(`^(?:[a-z]+(?:\\d{1,4}(?:[a-z]+\\d{0,2})?)?|[A-Z]?[a-z]+${HUMPS}*[A-Z]{0,3}|[A-Z][a-z]+\\d{1,4}${HUMPS}*|[A-Z]+${HUMPS}*|[A-Z]+\\d{1,4}|\\d{1,4}(?:[a-z]+|[A-Z]+)|\\d{1,14}|\\d{1,4}[xT]\\d{1,4})$`)
const isReadable = run => run.split(/[^A-Za-z0-9]+/).every(piece =>
  piece === '' || (piece.length <= 40 && !(piece.length >= 16 && mixes(piece)) && !/(?:[A-Z][a-z]){4}/.test(piece) && PIECE.test(piece)))

export function valueKind(value) {
  const v = norm(value)
  if (v === '') return 'empty'
  if (KNOWN.test(v)) return isSample(v) ? 'placeholder' : 'real'
  if (PUBLIC.test(v)) return 'public'
  // "${PREFIX}abc": what is left without the references decides.
  const rest = v.replace(EMBEDDED, '')
  if (rest !== v) return rest.length >= 12 && !/\s/.test(rest) && mixes(rest) && !isReadable(rest) ? 'real' : 'ref'
  if (REF.test(v) || (/^(?:~|\.{1,2})?\/|^@/.test(v) && isReadable(v))) return 'ref'
  if (PLACEHOLDER.test(v)) return 'placeholder'
  if (v.length <= 40 && DEV.test(v)) return 'dev'
  if (/\s/.test(v)) return 'word'
  if (v.length < 20 && /^\d+(?:\.\d+)*$/.test(v)) return 'word'
  if (v.length < 14 && /^[\w-]*\*/.test(v)) return 'ref'
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(v) && !/\d\d/.test(v)) return 'word'
  const bits = entropy(v.slice(0, 500))
  if (bits < 2.3 || (!mixes(v) && (v.length < 20 || bits < 3.8 || isReadable(v)))) return 'word'
  return 'real'
}

export function jwtKind(v, now = Date.now()) {
  let claims
  try { claims = JSON.parse(Buffer.from(String(v).split('.', 2)[1], 'base64url').toString('utf8')) } catch { return 'other' }
  if (claims === null || typeof claims !== 'object') return 'other'
  if (claims.role === 'anon') return 'public'
  if (claims.iss === 'supabase-demo' || claims.sub === '1234567890') return 'dev' // the samples of Supabase and jwt.io
  if (typeof claims.exp === 'number' && claims.exp * 1000 < +new Date(now)) return 'expired'
  return claims.role === 'service_role' ? 'service' : 'other'
}

// ---- private keys

const MARKER = /-----(BEGIN|END) ((?:[A-Z0-9]{1,20} ){0,4})PRIVATE KEY( BLOCK)?-----/g
const BREAK = '(?:\\\\{1,8}[nrt]|[\\s"\'`,])'
// The lines of a key whose END is missing: full lines, then one shorter one.
const CUT_OFF = new RegExp(`${BREAK}*[A-Za-z0-9+/=]{40,}(?:${BREAK}+[A-Za-z0-9+/=]{40,})*(?:${BREAK}+[A-Za-z0-9+/=]{4,39}(?![\\w+/=]))?`, 'y')

// PKCS#1, PKCS#8 and SEC 1 all start with a sequence whose first member is version 0 or 1.
function isDer(bytes) {
  const at = bytes[1] < 0x80 ? 2 : 2 + (bytes[1] & 0x7f)
  return bytes[0] === 0x30 && at <= 6 && bytes[at] === 2 && bytes[at + 1] === 1 && bytes[at + 2] <= 1
}

function bodyKind(label, block, text) {
  if (label.includes('ENCRYPTED') || text.includes('Proc-Type: 4,ENCRYPTED')) return 'encrypted'
  const body = text.replace(/(?<!\\)\\+[nrt]/g, '\n').replace(/^[\w-]{1,40}: .*$/gm, '').replace(/^[ \t]*[#>*]/gm, '')
    .replace(/["'`][\s,;+\\]*["'`]/g, '').replace(/["'`,;\s]+/g, '')
  const lead = body.match(/^[A-Za-z0-9+/=]*/)[0]
  if (lead.length < 64 || lead.length < body.length * 0.95 || /([A-Za-z0-9+/])\1{23}/.test(lead)) return 'not-a-key'
  const bytes = Buffer.from(lead.slice(0, 88), 'base64')
  if (block) return /^[lx]/.test(lead) ? 'real' : 'not-a-key' // the packet of an OpenPGP secret key
  const magic = 'openssh-key-v1\0'
  if (bytes.toString('latin1', 0, magic.length) === magic) {
    const start = magic.length + 4
    return bytes.toString('latin1', start, start + bytes.readUInt32BE(magic.length)) === 'none' ? 'real' : 'encrypted'
  }
  return isDer(bytes) ? 'real' : 'not-a-key'
}

// Every BEGIN with its own END, or, when that is no key, with the key lines right after it.
function* pemBlocks(text) {
  const markers = [...text.matchAll(MARKER)]
  for (const [i, m] of markers.entries()) {
    if (m[1] !== 'BEGIN') continue
    const next = markers[i + 1], start = m.index, bodyAt = start + m[0].length
    if (next?.[1] === 'END') {
      const kind = bodyKind(m[2], m[3], text.slice(bodyAt, next.index))
      if (kind !== 'not-a-key') { yield { start, end: next.index + next[0].length, kind }; continue }
    }
    CUT_OFF.lastIndex = bodyAt
    const end = CUT_OFF.test(text) ? CUT_OFF.lastIndex : bodyAt
    yield { start, end, kind: end > bodyAt ? bodyKind(m[2], m[3], text.slice(bodyAt, end)) : 'not-a-key' }
  }
}

export function pemKind(text) {
  const kinds = new Set([...pemBlocks(String(text))].map(block => block.kind))
  return ['real', 'encrypted', 'not-a-key'].find(kind => kinds.has(kind)) ?? 'none'
}

const MAX_JOINED = 80
export function joinedKeys(strings) {
  const found = []
  const markersOf = i => (typeof strings[i] === 'string' ? [...strings[i].matchAll(MARKER)] : [])
  const tail = s => s.replace(/(?::\*)?\)$/, '') // the end of a permission rule, `Bash(...:*)`
  for (let from = 0; from < strings.length; from++) {
    const begin = markersOf(from).at(-1)
    if (begin?.[1] !== 'BEGIN') continue
    const parts = [tail(strings[from].slice(begin.index))]
    for (let to = from + 1; to < strings.length && to < from + MAX_JOINED; to++) {
      const s = typeof strings[to] === 'string' ? strings[to] : '', marker = markersOf(to)[0]
      if (marker?.[1] === 'BEGIN') break
      if (!marker) { parts.push(s.match(/^\w{1,40}\(([A-Za-z0-9+/=\r\n]*)(?::\*)?\)$/)?.[1] ?? s); continue }
      parts.push(s.slice(0, marker.index + marker[0].length).replace(/^\w{1,40}\(/, ''))
      const value = parts.join('\n')
      const [block] = pemBlocks(value)
      if (block.kind === 'real' && block.end === value.length) found.push({ from, to, value })
      break
    }
  }
  return found
}

// ---- names

const PUBLIC_PREFIX = /(^|\.)(?:(?:NEXT|EXPO|NUXT)_PUBLIC|VITE|REACT_APP|GATSBY|PUBLIC)_/
const SECRET_WORD = /^(?:secrets?|tokens?|bearer|pw|sshpass|\w*(?:passw(?:or)?ds?|passphrase|pwd|apikey|secretkey|accesskey|privatekey|credentials?|(?:auth|access|api|bot|refresh)token|(?:client|api|app)secret))$/
const KEY_OF = new Set('api access private auth secret encryption signing master service role admin account shared'.split(' '))
const HARMLESS = new Set(['public', 'publishable', 'anon'])
const COUNTED = new Set('max min num total count cached prompt completion input output used'.split(' '))
const ABOUT = new Set(`name names id ids url uri path file field input label type count limit length size min max ttl expiry
  expires expiration hint header endpoint manager provider store ref policy prefix reset validator validation regex pattern
  schema error required enabled`.split(/\s+/)) // token_url and passwordInput say something about a secret

export function secretName(name) {
  const plain = String(name).slice(-200).replace(PUBLIC_PREFIX, '$1')
  if (/(?:^|[^A-Za-z0-9])_auth$/.test(plain)) return true // .npmrc
  const words = plain.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).filter(Boolean).map(w => w.toLowerCase())
  if (words.some(w => HARMLESS.has(w))) return false
  const last = words.findLastIndex((w, i) => SECRET_WORD.test(w) || (i > 0 && (w === 'pass' || (w === 'key' && KEY_OF.has(words[i - 1])))))
  if (last < 0 || (words[last] === 'tokens' && COUNTED.has(words[last - 1]))) return false
  const after = words.slice(last + 1)
  return after.length <= 2 && !after.some(w => ABOUT.has(w))
}

// ---- finding

const nameBefore = (text, at) => {
  const m = text.slice(Math.max(0, at - 140), at).match(NAME_BEFORE)
  return m ? m[1] ?? m[2] : ''
}

// The value that starts at pos: up to its own closing quote, else up to a space or delimiter.
// JSON in JSON escapes quotes, so a quote closes only when it has no more backslashes than the first.
function valueAt(text, pos) {
  const open = /\\{0,4}(["'`])/y
  open.lastIndex = pos
  const m = open.exec(text)
  if (m) {
    const start = pos + m[0].length, level = m[0].length - 1
    for (let i = text.indexOf(m[1], start); i !== -1; i = text.indexOf(m[1], i + 1)) {
      let end = i
      while (end > start && text[end - 1] === '\\') end--
      if (i - end > level) continue
      if (text.slice(start, end).includes('\n')) break
      return { start, end, quoted: true }
    }
    pos = start
  }
  const plain = /[^\s"'`\\&;|,)(<>{}]*/y
  plain.lastIndex = pos
  const value = plain.exec(text)[0]
  return { start: pos, end: pos + value.length - (value.endsWith(':*') ? 2 : 0), quoted: false }
}

// A value for which only its name or its place speaks: [certainty, why].
function judgePlain(v, isPlace) {
  const why = valueKind(v)
  if (why !== 'real' && !(isPlace && why === 'word')) return ['skip', why]
  return norm(v).length < (isPlace ? 4 : 8) ? ['skip', 'short'] : ['look', why]
}

function* knownFormats(text, now) {
  const hit = (start, value, kind, certainty, why, at = start) => ({ start, end: start + value.length, kind, certainty, why, value, at })
  for (const block of pemBlocks(text)) {
    if (block.kind === 'not-a-key') continue
    yield hit(block.start, text.slice(block.start, block.end), 'private-key', block.kind === 'real' ? 'certain' : 'skip', block.kind)
  }
  for (const m of text.matchAll(AWS)) {
    if (AWS_VALUE.test(m[2])) yield { ...hit(m.index + m[0].length - 40, m[2], 'aws-secret-key', ...(isSample(m[2]) ? ['skip', 'placeholder'] : ['certain', 'real'])), name: m[1] }
  }
  for (const [kind, certainty, re] of FORMATS) for (const m of text.matchAll(re)) {
    if (kind !== 'jwt') { yield hit(m.index, m[0], kind, ...(isSample(m[0]) ? ['skip', 'placeholder'] : [certainty, 'real'])); continue }
    const why = jwtKind(m[0], now)
    if (why === 'service') yield hit(m.index, m[0], 'jwt-service-role', 'certain', why)
    else yield hit(m.index, m[0], 'jwt', why === 'other' ? 'look' : 'skip', why)
  }
  yield* urlPasswords(text)
}

// scheme://user:password@host. The rest of the address is only looked at, not consumed, and ends
// before the next ://, so each part of the text is read once. A password may hold @ and /.
function* urlPasswords(text) {
  const re = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@"'`<>]{0,128}:(?!\d{1,5}(?:[/?#\s"'`]|$))(?=((?:(?!:\/\/)(?:[^\s"'`]|["'`](?=[\w%])))+))/gi
  for (const m of text.matchAll(re)) {
    const address = m[1].split(/[?#]/, 1)[0], slash = address.indexOf('/')
    let at = slash === -1 ? -1 : address.lastIndexOf('@', slash)
    if (at === -1) at = address.lastIndexOf('@')
    if (at < 1) continue
    const value = address.slice(0, at), start = m.index + m[0].length, host = address.slice(at + 1).match(/^(?:\[[^\]]*\]|[^:/,]*)/)[0]
    const [certainty, why] = LOCAL.test(host) ? ['skip', 'local'] : judgePlain(value, true)
    yield { start, end: start + at, kind: 'password-in-url', certainty, why, value, at: m.index }
  }
}

// `curl -u user:password`, one command at a time.
function* curlPasswords(text) {
  let from = 0
  for (const end of [...[...text.matchAll(/\n|&&|\||;(?=\s)/g)].map(m => m.index), text.length]) {
    const command = text.slice(from, end), offset = from
    from = end
    if (!/\bcurl\b/.test(command)) continue
    const isLocal = LOCAL_CURL.test(command)
    for (const m of command.matchAll(/(?<=[\s"'`])(?:--user[= \t]|-[A-Za-z]{0,8}u)[ \t]{0,8}/g)) {
      const all = valueAt(command, m.index + m[0].length), login = command.slice(all.start, all.end), colon = login.indexOf(':')
      if (colon === -1) continue
      // `-u <key>:` has the secret as the user.
      const [a, z] = colon === login.length - 1 ? [0, colon] : [colon + 1, login.length], value = login.slice(a, z)
      const [certainty, why] = isLocal ? ['skip', 'local'] : judgePlain(value, a > 0)
      yield { start: offset + all.start + a, end: offset + all.start + z, kind: 'basic-auth', certainty, why, value, name: '' }
    }
  }
}

// Every value that a format, a place or a name points at, in list order. They may overlap.
// maskEnd: how far a careful mask goes; maskOnly: too vague to report, but masked.
function* find(text, now) {
  yield* knownFormats(text, now)
  let wordStart = 0, wordEnd = 0 // the unbroken word that was measured last, so that it is measured once
  const named = (pos, name, isPlace, kind, maskOnly = false) => {
    SCHEME.lastIndex = pos
    if (SCHEME.test(text)) pos = SCHEME.lastIndex
    const { start, end, quoted } = valueAt(text, pos)
    let maskEnd = end
    if (!quoted && !text.startsWith('<secret ', start)) {
      if (start < wordStart || start >= wordEnd) {
        const word = /[^\s"'`]*/y
        word.lastIndex = wordStart = start
        word.test(text)
        wordEnd = word.lastIndex
      }
      maskEnd = Math.max(end, wordEnd)
    }
    const value = text.slice(start, end)
    const [certainty, why] = /^[$`{]/.test(text.slice(start, start + 1)) && !quoted
      ? judgePlain(text.slice(start, Math.min(maskEnd, start + 200)), isPlace) : judgePlain(value, isPlace)
    return { start, end, maskEnd, maskOnly: maskOnly || end === start, kind, certainty, why, value, name }
  }
  let valueEnd = 0, nested = 0
  for (const m of text.matchAll(ASSIGN)) {
    const isHeader = HEADER.test(m[1]), pos = m.index + m[0].length
    if (!isHeader && !secretName(m[1])) continue
    // `secret:password=x` is worth a second look, `token=token=token=...` is not read to its end each time.
    nested = m.index < valueEnd ? nested + 1 : 0
    if (nested > 3) continue
    // `password:reset` is a script or a namespace.
    const isTight = !isHeader && m[0].endsWith(':') && !/[\s"'`\\]/.test(text[pos] ?? ' ')
    const hit = named(pos, m[1], false, isHeader ? 'auth-header' : 'named-secret', isTight)
    valueEnd = Math.max(valueEnd, hit.end)
    yield hit
  }
  for (const m of text.matchAll(BEARER)) {
    const [certainty, why] = judgePlain(m[1], false)
    yield { start: m.index + m[0].length - m[1].length, end: m.index + m[0].length, kind: 'auth-header', certainty, why, value: m[1], at: m.index }
  }
  yield* curlPasswords(text)
  for (const m of text.matchAll(SSHPASS)) yield named(m.index + m[0].length, '', true, 'sshpass')
  for (const m of text.matchAll(FLAG)) if (secretName(m[1])) yield named(m.index + m[0].length, m[1], false, 'named-secret')
}

export function scanString(text, { now } = {}) {
  const taken = new Uint8Array(text.length), hits = []
  for (const { start, end, maskOnly, kind, certainty, why, value, name, at } of find(text, now)) {
    if (maskOnly || taken.subarray(start, end).includes(1)) continue
    taken.fill(1, start, end)
    hits.push({ start, end, kind, certainty, why, value, name: name ?? nameBefore(text, at) })
  }
  return hits.sort((a, b) => a.start - b.start)
}

export function judgeValue(value, { name = '', rule = '', now } = {}) {
  const v = norm(value)
  if (AWS_NAME.test(name) && AWS_VALUE.test(v) && !isSample(v)) return { kind: 'aws-secret-key', certainty: 'certain', why: 'real' }
  const known = [...knownFormats(v, now)]
  const best = known.find(h => h.certainty === 'certain') ?? known.find(h => h.certainty === 'look') ?? known[0]
  if (best) return { kind: best.kind, certainty: best.certainty, why: best.why }
  const isNamed = secretName(name) || HEADER.test(name)
  const kind = rule || (isNamed ? 'named-secret' : 'unknown')
  if (pemKind(v) === 'not-a-key') return { kind, certainty: 'skip', why: 'placeholder' }
  const [certainty, why] = judgePlain(v, PLACES.has(rule))
  return { kind, certainty: rule || isNamed ? certainty : 'skip', why }
}

// ---- showing

// A name could repeat its value (`pw_hunter2x: hunter2x`); then it is not shown.
export function facts({ kind, name = '', value }) {
  const shown = cleanText(name, 80)
  for (let i = 0; i + 8 <= shown.length; i++) if (value.includes(shown.slice(i, i + 8))) return { kind, name: '', length: value.length }
  return { kind, name: shown, length: value.length }
}

const mask = v => {
  const classes = [[/[a-z]/, 'lower'], [/[A-Z]/, 'upper'], [/\d/, 'digits'], [/[^A-Za-z0-9]/, 'symbols']]
  return `<secret ${v.length} chars ${classes.filter(([re]) => re.test(v)).map(([, word]) => word).join('+')}>`
}
const OWN_MASK = /^<secret \d+ chars [a-z+]+>$/
const RUN = /[A-Za-z0-9+/_=.~%@:!#$^&*?-]{16,}/g
// The folders in front of a random file name stay, so that the owner can find the file; so does NAME=.
const LEAD = /^(?:(?:[A-Z_-]+|[a-z_-]+)=)?(?:[a-z]+:\/\/|\/)?(?:[a-z._-]+\/)*/

function secretRanges(text) {
  const ranges = []
  for (const { start, end, maskEnd = end, why, value } of find(text)) {
    if (maskEnd > start && why !== 'ref' && why !== 'empty' && !OWN_MASK.test(value)) ranges.push([start, maskEnd])
  }
  for (const m of text.matchAll(RUN)) {
    // Digits and letters mixed, or both cases in a way that no name has.
    if ((mixes(m[0]) || /[a-z][A-Z].*[a-z][A-Z]/.test(m[0])) && !isReadable(m[0])) ranges.push([m.index + m[0].match(LEAD)[0].length, m.index + m[0].length])
  }
  return ranges
}

const ANSI = '\\u001b\\[[0-9;?]{0,40}[A-Za-z]'
const INVISIBLE = '[[\\p{Cc}--[\\t-\\r\\u0085]]\\p{Cf}\\p{Cs}\\p{Co}\\u{e0100}-\\u{e01ef}]'
const Q = '\\\\{0,4}["\'`]'
// What cuts a value without ending it: codes and invisible characters, escapes, a backslash at the
// end of a line, "a" + "b", 'a'"b".
const CUTS = `${ANSI}|${INVISIBLE}|%([2-7][0-9A-Fa-f])|\\\\{1,4}(?:u00|x)([2-7][0-9A-Fa-f])|\\\\{1,4}(\\/)|\\\\\\r?\\n|${Q}\\s{0,20}[+.]\\s{0,20}${Q}|'"(?!\\s)|"'(?!\\s)|(?<=[\\w+\\/.~\\-])${Q}(?:${Q})?(?=[\\w+\\/.~\\-])`
const CUT = new RegExp(CUTS, 'gv'), CUT_IN_NAME = new RegExp(`${CUTS}|[ \\t]{0,20}[\\r\\n]+[ \\t]{0,20}`, 'gv')

// The text without its cuts, and for each of its characters where it came from; null without cuts.
function uncut(text, re) {
  let out = '', last = 0
  const from = [], to = []
  const add = (s, start, isWhole) => {
    out += s
    for (let i = 0; i < s.length; i++) { from.push(isWhole ? start + i : start); to.push(isWhole ? start + i + 1 : last) }
  }
  for (const m of text.matchAll(re)) {
    add(text.slice(last, m.index), last, true)
    last = m.index + m[0].length
    const hex = m[1] ?? m[2]
    add(hex ? String.fromCharCode(parseInt(hex, 16)) : m[3] ?? '', m.index, false)
  }
  if (last === 0) return null
  add(text.slice(last), last, true)
  return { text: out, from, to }
}

function masked(text, cuts) {
  const ranges = secretRanges(text), whole = uncut(text, cuts)
  if (whole) for (const [a, z] of secretRanges(whole.text)) ranges.push([whole.from[a], whole.to[z - 1]])
  ranges.sort((a, b) => a[0] - b[0])
  let out = '', at = 0
  for (let i = 0; i < ranges.length;) {
    let [start, end] = ranges[i++]
    while (i < ranges.length && ranges[i][0] <= end) end = Math.max(end, ranges[i++][1])
    out += text.slice(at, start) + mask(text.slice(start, end))
    at = end
  }
  return out + text.slice(at)
}

export const maskText = text => masked(String(text), CUT)

const UNSEEN = new RegExp(`${ANSI}|${INVISIBLE}`, 'gv')
export function cleanText(s, max = 200) {
  const line = masked(String(s ?? ''), CUT_IN_NAME).replace(UNSEEN, '').replace(/[\s\u0085]+/g, ' ').trim()
  const cut = line.slice(0, max)
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut
}
