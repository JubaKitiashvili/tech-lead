// scripts/lib/doctor/secrets.mjs
// What counts as a secret, how sure we are, and the only way anything about one gets out: kind,
// name and length. The text comes from a project that may be hostile and may be 512 KB on one
// line, so whatever reads forward from a match has a fixed limit, or a position that only moves
// forward, or pays from one budget per text (closeOf). Pure: no file, no process.
//
// scanString(text, {now}?) -> [{start, end, kind, certainty: 'certain'|'look'|'skip', why, value,
//   name}]: in order of start, never overlapping; where two match, the first in list order wins,
//   and a skipped one is only there where nothing else is.
//   why: a valueKind, or 'service', 'other', 'expired', 'local', 'local-default', 'short', 'encrypted', 'pattern'.
// envLines(text) -> [{name, value, line}]: an env file, without expansion. The value is the rest of
//   the line, or what is in the quotes, which may go over several lines. For env files and `env`
//   maps use this and judgeValue, not scanString, which has to follow the rules of a shell.
// judgeValue(value, {name?, rule?, now?, isToken?}?) -> {kind, certainty, why, value}: how sure we are of one
//   value. A known format counts wherever it is in it; kind 'unknown' when nothing speaks for it.
//   The value given back is the part that is the secret (of `Bearer x`, x): hash that one. isToken: the rule of a provider
//   took it, so `a.b.c` is no name in code
// valueKind(v, {isToken}?) -> 'empty'|'ref'|'placeholder'|'dev'|'public'|'word'|'real'
// jwtKind(v, now?) -> 'public'|'service'|'dev'|'expired'|'other': payload only, no signature check
// pemKind(text) -> 'real'|'encrypted'|'not-a-key'|'none': the worst private key in text
// joinedKeys(strings) -> [{from, to, value}]: private keys cut into neighbouring strings, from and
//   to included. A whole key in one string is for scanString.
// secretName(name) -> boolean: a variable, key or option of this name holds a secret
// norm(v) -> string; secretHash(key, v) -> 16 hex: the same for every spelling of one value: quotes
//   around it, escapes of any depth, for a private key also any white space. Only to compare.
// TOKEN_FORMATS -> [{kind, prefix, rest, front}]: the known formats as sources of regular expressions, for a tool
//   that has to find them too; without JWT and private keys. front: what may stand before one
// facts(hit) -> {kind, name, length}: all that is ever shown of a value; name is empty unless it reads
//   as a name
// maskText(text) -> string: known secrets, and what looks like one, as `<secret 40 chars lower+digits>`
// cleanText(s, max = 200) -> string: one masked line without control or invisible characters
// cleanPath(path, max?) -> string: the same for a path. A folder or file can have any name, so nothing is masked there
//   because it is long and mixed. A known format is, whatever stands before it, and an address with a password, also with the one
//   slash that a file system makes of two, and what a name or a command points at. Clean the whole path and cut it then: a part of
//   a secret is not known any more
// cleanSentence(s, max?) -> string: the same for a sentence of ours. The names that it quotes were cleaned before, as a path or a
//   text, and stay as long and mixed as they are. What is masked in a path is masked in them too, if one was quoted as it is
//
// now: milliseconds, a Date or an ISO instant; the real clock when absent. scanString and judgeValue
// also take localDefaults, SHA-256 of keys that are the same on every machine, for the test.
import { createHash, createHmac } from 'node:crypto'
import { compactKeys, pemBlocks, pemKind } from './private-keys.mjs'

export { joinedKeys, pemKind } from './private-keys.mjs'

// What may stand in front of a key: no word. Escapes of a line, a quote or a sign (\n, \u0022, %3D)
// and colour codes end in letters and digits, and are no word either.
const ESCAPE = '\\\\[nrt]|\\\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}|\\[[0-9;]{0,20}m'
const FREE = `(?:^|[^A-Za-z0-9]|${ESCAPE})`
// The same for short beginnings that are also parts of snake_case and kebab-case names.
const ALONE = `(?:^|[^A-Za-z0-9_-]|${ESCAPE})`
// [kind, prefix, the rest, what is in front]. Only the rest tells a sample from a real key.
const CERTAIN = [
  ['anthropic-key', 'sk-ant-[a-z]{2,8}\\d\\d-', '[\\w-]{80,}'],
  ['openrouter-key', 'sk-or-v1-', '[0-9a-f]{64}'],
  ['openai-key', 'sk-(?:proj|svcacct|admin)-', '[\\w-]{40,}'],
  ['openai-key', 'sk-', '[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20,}'],
  ['github-token', 'ghs_', '\\d{1,20}_eyJ[\\w-]{10,1500}\\.[\\w-]{10,1500}\\.[\\w-]{10,1500}'], // since 2026: app id and JWT
  ['github-token', 'gh[pousr]_', '[A-Za-z0-9]{36,}'],
  ['github-token', 'github_pat_', '\\w{60,}'],
  ['gitlab-token', 'gl(?:pat|dt|rt|rtr|cbt|ptt|ft|imt|agent|soat|oas|ffct)-', '[\\w-]{20,}(?:\\.[0-9a-z]{2}\\.?[0-9a-z]{7,9})?'],
  ['slack-token', 'xox[a-ce-z](?:\\.xox[a-z])?-', '[A-Za-z0-9-]{20,}'],
  ['slack-token', 'xoxd-', '(?:%[0-9A-Fa-f]{2}|[\\w+/=.~-]){40,}'],
  ['slack-token', 'xapp-\\d-', '[A-Za-z0-9]{8,}-\\d{8,}-[A-Za-z0-9]{40,}'],
  ['slack-webhook', 'https://hooks\\.slack\\.com/(?:services|workflows|triggers)/', '[\\w/]{30,}'],
  ['stripe-live', '[sr]k_live_', '[A-Za-z0-9]{16,}'],
  ['webhook-secret', 'whsec_', '[A-Za-z0-9+/=]{24,}'],
  ['supabase-token', 'sbp_(?:oauth_)?', '[0-9a-f]{40,}'],
  ['supabase-token', 'sb_secret_', '[\\w-]{20,}'],
  ['npm-token', 'npm_', '[A-Za-z0-9]{36,}'],
  ['vercel-token', 'vc[pkciar]_', '[A-Za-z0-9]{24,}'],
  ['huggingface-token', 'hf_', '[A-Za-z0-9]{34,}', ALONE],
  ['replicate-token', 'r8_', '[A-Za-z0-9]{37,}', ALONE],
  ['groq-key', 'gsk_', '[A-Za-z0-9]{40,}'],
  ['xai-key', 'xai-', '[A-Za-z0-9]{70,}'],
  ['perplexity-key', 'pplx-', '[A-Za-z0-9]{40,}'],
  ['resend-key', 're_', '[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}', ALONE],
  ['sendgrid-key', 'SG\\.', '[\\w-]{20,24}\\.[\\w-]{39,50}', ALONE],
  ['firecrawl-key', 'fc-', '[0-9a-f]{32,}', ALONE],
  ['notion-token', 'ntn_', '[A-Za-z0-9]{40,}'],
  ['linear-token', 'lin_(?:api|oauth)_', '[A-Za-z0-9]{32,}'],
  ['digitalocean-token', 'do[opr]_v1_', '[0-9a-f]{64,}'],
  ['cloudflare-token', 'cf(?:ut|at|k)_', '[A-Za-z0-9]{40,}'],
  ['fly-token', 'FlyV1 fm\\d[a-z]?_', '[\\w+/=-]{40,}(?:,fm\\d[a-z]?_[\\w+/=-]{40,})*'],
  ['fly-token', 'fm\\d[a-z]?_', '[\\w+/=-]{100,}(?:,fm\\d[a-z]?_[\\w+/=-]{40,})*'],
  ['doppler-token', 'dp\\.(?:pt|st|ct|sa|scim|audit)\\.(?:[\\w-]{1,40}\\.)?', '[A-Za-z0-9]{40,}', ALONE], // the middle is a config, also `test`
  ['neon-key', 'napi_', '[a-z0-9]{40,}'],
  ['shopify-token', 'shp[a-z]{2}_', '[a-fA-F0-9]{32,}'],
  ['apify-token', 'apify_api_', '[A-Za-z0-9]{30,}'],
  ['sentry-token', 'sntry[su]_', '[\\w+/=-]{40,}'],
  ['posthog-key', 'phx_', '[A-Za-z0-9]{40,}'],
  ['tavily-key', 'tvly-(?:dev-|prod-)?', '[\\w-]{20,}'],
  ['telegram-bot-token', '', '\\d{8,10}:AA[\\w-]{33}(?![\\w-])', `(?:^|\\D|${ESCAPE})`],
]
const LOOK = [
  ['google-key', '(?:AIza|GOCSPX-)', '[\\w-]{28,}'],
  ['aws-key-id', '(?:AKIA|ASIA|ABIA|ACCA)', '[A-Z0-9]{16}(?![A-Za-z0-9])'],
  ['stripe-test-key', '[sr]k_test_', '[A-Za-z0-9]{16,}'],
]
// The prefix comes first in the pattern and is looked back at, because that is several times faster.
const FORMATS = [...CERTAIN.map(row => ['certain', ...row]), ['', 'jwt', 'eyJ', '[\\w-]{8,}\\.eyJ[\\w-]{8,}\\.[\\w-]{10,}', ALONE], ...LOOK.map(row => ['look', ...row])]
  .map(([certainty, kind, prefix, rest, front = FREE]) => ({
    kind, certainty, re: new RegExp(`${prefix}(?<=${front}${prefix})${rest}`, 'g'), whole: new RegExp(`^${prefix}${rest}$`), prefix: new RegExp(`^${prefix}`),
  }))
// The same for a path, where a token can be a part of a name (`key<token>.js`) and `//` is `/`. The first two parts of a JWT have
// a limit, because each `eyJ` can begin one. endsWord: words end like this too (`core_`, `desk_live_`), so what reads as a name is none.
const IN_PATH = [...CERTAIN, ['jwt', 'eyJ', '[\\w-]{8,500}\\.eyJ[\\w-]{8,2000}\\.[\\w-]{10,}'], ...LOOK].map(([kind, prefix, rest]) => {
  const start = prefix.replace('//', '/{1,2}')
  return { re: new RegExp(start + rest, 'g'), prefix: new RegExp(`^${start}`), endsWord: /^(?:resend|stripe)-/.test(kind) }
})
export const TOKEN_FORMATS = Object.freeze([...CERTAIN, ...LOOK].map(([kind, prefix, rest, front = FREE]) => Object.freeze({ kind, prefix, rest, front })))
const formatOf = v => FORMATS.find(f => f.whole.test(v))
// In random text any short word can appear, so only clear signs of a sample count.
const FAKE = /x{6,}|\*{3,}|\.{3}|example|placeholder|redacted|abcdefgh|12345678|deadbeef|(?:^|[-_.])(?:fake|tests?|testing|dummy|samples?|mock|demo|invalid|your|secret|token)(?=[-_.]|\d{0,3}$)/i
// Fly tokens are packed data, whose zero bytes are runs of A; key ids of AWS are upper case and
// have no digit in one of thirty.
const isSample = (kind, rest) => FAKE.test(rest) || (kind !== 'fly-token' && /(.)\1{7,}/.test(rest))
  || (kind !== 'aws-key-id' && !/\d/.test(rest) && (!/[a-z]/.test(rest) || !/[A-Z]/.test(rest)))
const isSampleOf = (format, v) => format.kind !== 'jwt' && isSample(format.kind, v.replace(format.prefix, ''))
// The default secret key of the Supabase CLI, the same on every machine and printed in its manual.
const LOCAL_DEFAULTS = ['c85debb55f2f204d868cc1552c42faa143b4c675f61363ab040dd50b5b5304cd']

const QUOTE = '\\\\{0,4}["\'`]?' // a quote of any escape level, or none
const AWS_NAME = /^aws_?secret_?access_?key$/i, AWS_VALUE = /^(?![0-9a-f]{40}$)[A-Za-z0-9/+]{40}$/
const AWS = new RegExp(`(aws_?secret_?access_?key)${QUOTE}[ \\t]{0,8}(?:=>|[:=]|[ \\t])[ \\t]{0,8}${QUOTE}([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])`, 'gi')
const TYPE = '(?:readonly )?(?:string|str|String|bytes|any|&(?:\'static )?str|Optional\\[str\\])(?:[ \\t]{0,4}\\|[ \\t]{0,4}(?:null|undefined|None))?'
// name, a type (`: string`, Go's ` string`), the sign, the letter of `b"..."`.
const ASSIGN = new RegExp(`(?<![\\w.$-])([\\w.$-]{1,100})${QUOTE}\\]?(?:(?:[ \\t]{1,4}|[ \\t]{0,4}\\??:[ \\t]{0,4})${TYPE}(?=[ \\t]{0,4}=(?![=>])))?[ \\t]{0,8}(=>|:=|={1,3}|:)[ \\t]{0,8}(?:[brfuBRFUL@$]{1,2}(?=["'\`]))?`, 'g')
const FLAG = /(?<![\w-])--?([a-z][\w-]{0,99})[ \t]{1,8}(?![-\s])/gi
const SCHEME = new RegExp(`${QUOTE}(?:bearer|basic|token|bot|digest)[ \\t]{1,8}`, 'iy')
const BEARER = /\bbearer[ \t]{1,8}([\w.~+/=-]{20,})/gi
const SSHPASS = /\bsshpass[ \t]{1,8}-p[ \t]{0,8}/g
// Only `--name`: what follows `-p` in one word is a password.
const NAME_BEFORE = new RegExp(`(?:(?<![\\w.$-])([\\w.$-]{1,100})${QUOTE}\\]?[ \\t]{0,8}(?:=>|:=|={1,3}|:)|(?<![\\w-])--([\\w-]{1,100})[ \\t])[ \\t]{0,8}${QUOTE}(?:(?:bearer|basic|token|bot)[ \\t]{1,4})?$`, 'i')
const HEADER = /^(?:(?:proxy-)?authorization$|(?:x|private|api)-(?=[\w-]*$).*(?:key|token|secret|auth))/i
// Where the place says "password", so that a plain word is one too.
const PLACES = new Set(['password-in-url', 'basic-auth', 'sshpass', 'curl-auth-user'])
const LOCAL = /^(?:localhost|127\.[\d.]+|0\.0\.0\.0|\[::1\]|host\.docker\.internal|postgres|postgresql|db|database|redis|mysql|mongo|rabbitmq|minio|[\w.-]+\.(?:local|localhost|test|example)|(?:[\w-]+\.)*example\.(?:com|org|net))$/i
// Only the whole host counts: `localhost.evil.dev`, `localhost$X` and `localhost%2e` are none.
const isLocalHost = address => LOCAL.test(address.match(/^(?:\[[^\]]*\]|[\w.-]+)(?![\w.%$\\{@~+-])/)?.[0] ?? '')

const entropy = v => {
  const seen = {}
  for (const c of v) seen[c] = (seen[c] ?? 0) + 1
  return -Object.values(seen).reduce((sum, n) => sum + n / v.length * Math.log2(n / v.length), 0)
}

// ---- values

// Of k backslashes before a quote, how many belong to the quote that ends a string whose first quote
// has `level` of them; -1 when it stands inside: \" in "...", \\\" in \"...\". In "...\\" none do.
// In '...' of a shell nothing is escaped, so the first quote ends it.
function closing(k, level, isShell = false) {
  if (k === level) return level
  let own = 0
  while (own < level && k % 2) { own = own * 2 + 1; k = k >> 1 }
  return k % 2 && !isShell ? -1 : own
}

// Of what is escaped once, twice or not at all, one form: a quote or slash without a backslash,
// everything else, also a line break, with one.
const levelled = s => s.replace(/(?<!\\)\\+u00([2-7][0-9A-Fa-f])/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  .replace(/(?<!\\)\\+(["'`/])/g, '$1').replace(/(?<!\\)\\+/g, '\\').replace(/\r?\n/g, '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')

// Without white space around, and without escaped line breaks at the end.
function trimmed(s) {
  let end = s.length
  while (end > 0) {
    if (/\s/.test(s[end - 1])) end--
    else if (s[end - 2] === '\\' && (s[end - 1] === 'n' || s[end - 1] === 'r')) end -= 2
    else break
  }
  return s.slice(0, end).trimStart()
}

// Without the quotes around it; a value that ends in a backslash keeps it.
function unquoted(s) {
  for (let i = 0; i < 6; i++) {
    const open = s.match(/^\\{0,8}(["'`])/), before = s.length - 1
    if (!open || s[before] !== open[1] || before < open[0].length) return s
    let start = before
    while (s[start - 1] === '\\') start--
    const own = closing(before - start, open[0].length - 1)
    if (own < 0) return s
    s = s.slice(open[0].length, before - own).trim()
  }
  return s
}

export function norm(v) {
  let out = trimmed(levelled(unquoted(compactKeys(String(v)).trim())))
  for (let i = 0; i < 3 && out.length > 1 && /^["'`]/.test(out) && out.endsWith(out[0]); i++) out = trimmed(out.slice(1, -1))
  return out
}

export const secretHash = (key, v) =>
  createHmac('sha256', key).update('tl-doctor-secret-v1\0').update(norm(v)).digest('hex').slice(0, 16)

const PUBLIC = /^(?:pk_(?:live|test)_|sb_publishable_|pk\.eyJ|phc_|G-[A-Z0-9]{6,}$|UA-\d|GTM-|ca-pub-|appl_|goog_|ssh-(?:rsa|ed25519) |ecdsa-sha2|-----BEGIN (?:[A-Z]+ )?(?:PUBLIC KEY|CERTIFICATE))/
// Surely a reference, and what is one only when it reads like a name or an address.
const REF = /^(?:\$\d$|%[A-Z_]+%$|<%.*%>$|(?:op|vault|sm|bws|doppler|secret|keychain):\/\/|arn:aws[\w-]*:|encrypted:|ENC\[.*\]$|!(?:Ref|Sub|GetAtt|vault|secret|env)\b)|(?:^|[!(+ ])(?:process\.env|import\.meta\.env|Deno\.env|os\.environ|(?:os\.|System\.)?getenv)\b/i
const REF_IF_READABLE = /^(?:\$[A-Z_][A-Z0-9_]*$|\$env:\w+$|(?:env[.:(]|file:|vault:|[a-z][a-z0-9+.-]*:\/\/)|@(?=[^/.]*[/.])[\w./@~-]+$|(?:~|\.{1,2})(?:\/[\w.@-]+)+\/?$|(?:\/[\w.@-]+){2,}\/?$)/
// ${NAME}, ${NAME:-default}, $(command), {{ name }}, and $NAME beside something else. The default stays.
const EMBEDDED = /\$?\{\{[^{}]{0,200}\}\}|\$\{[A-Za-z_][\w.]{0,100}:?[-=]([^{}]{0,200})\}|\$\{[!#]?\w[^{}]{0,200}\}|\$\([\w/.~"'][^()]{0,200}\)|(?<![A-Za-z0-9])\$[A-Z_][A-Z0-9_]{2,100}(?![A-Za-z0-9_])/g
const PLACEHOLDER = /^(?:\*+|\.+|-+|_+|#+|0+|<[^<>]*>|\[[^[\]]*\]|\{[^{}]*\}|n\/?a|none|null|nil|undefined|true|false|yes|no|tbd|fixme|empty|unset|hidden|masked)$|(?:^|[^a-z])(?:your|example|placeholder|dummy|change[-_ ]?(?:me|this|it)|replace[-_ ]?(?:me|this|with)|(?:insert|put|fill)[-_ ](?:your|the|here|a)|redacted|goes[-_ ]here|not[-_ ]?a[-_ ]?real|fake|sample|todo|ci[-_](?:only|dummy|test)|build[-_]?time)(?![a-z])|x{4,}|\*{3,}|\.{3}|…|0123456789|1234567890|abcdefgh|deadbeef|^(.)\1+$/i
const DEV = /^(?:(?:my|dev|test|local|db|app|user|admin|postgres)[-_]?)?(?:postgres(?:ql)?|p[a@]ss(?:w[o0]?r?d)?|pwd|root|admin|administrator|test|testing|secret|token|key|user|username|mysql|redis|guest|minio(?:admin)?|supabase|prisma|dev|development|local|docker|app|demo|letmein|qwerty|1234)[\W_]*\d{0,6}[\W_]*$/i
// Signs that no name, path or address has.
const SIGNS = /[#$%^*+<>~|\\;,{}]/
const mixes = v => /\d/.test(v) && /[A-Za-z]/.test(v)

// A piece of a name that a person wrote: a word, camelCase, one short number in or beside it, a
// date, 60x60, v2beta1. Random text of some length does not pass.
const HUMPS = '(?:[A-Z][a-z]+)'
const PIECE = new RegExp(`^(?:[a-z]+(?:\\d{1,4}(?:[a-z]+\\d{0,2})?)?|[A-Z]?[a-z]+${HUMPS}*[A-Z]{0,3}|[A-Z][a-z]+\\d{1,4}${HUMPS}*|[A-Z]+${HUMPS}*|[A-Z]+\\d{1,4}|\\d{1,4}(?:[a-z]+|[A-Z]+)|\\d{1,14}|\\d{1,4}[xT]\\d{1,4})$`)
const isReadable = run => run.split(/[^A-Za-z0-9]+/).every(piece =>
  piece === '' || (piece.length <= 40 && !(piece.length >= 16 && mixes(piece)) && !/(?:[A-Z][a-z]){4}/.test(piece) && PIECE.test(piece)))

// An app password of Google: 16 small letters by chance, shown in four groups. Words are none: more than 6 of their 15 pairs
// of neighbours are among the 120 pairs that English has most (97 of 100 times), and by chance hardly ever (2 of 100).
const PAIRS = new Set(Object.entries({
  a: 'bcdglmnprst', b: 'aeil', c: 'aehiort', d: 'aeio', e: 'acdlmnprst', g: 'ei', h: 'aeioy', i: 'acdlmnost', k: 'e', l: 'aeiloy', m: 'aeio', n: 'acdegiost', o: 'cdglmnprstu',
  p: 'aehior', r: 'aeioty', s: 'acehimopstu', t: 'aehiory', u: 'lmnrst', v: 'e',
}).flatMap(([a, all]) => [...all].map(b => a + b)))
const GROUPS = /[a-z]{4}(?: [a-z]{4}){3}(?![\w-]| [a-z])/y
const isAppPassword = v => {
  const letters = /^(?:[a-z]{16}|[a-z]{4}(?: [a-z]{4}){3})$/.test(v) ? [...v.replaceAll(' ', '')] : []
  return letters.length === 16 && letters.filter((a, i) => PAIRS.has(a + letters[i + 1])).length <= 6
}

export function valueKind(value, { isToken = false } = {}) {
  const v = norm(value)
  if (v === '') return 'empty'
  const format = formatOf(v)
  if (format) return isSampleOf(format, v) ? 'placeholder' : 'real'
  if (PUBLIC.test(v)) return 'public'
  if (REF.test(v) || (REF_IF_READABLE.test(v) && isReadable(v))) return 'ref'
  if (/^[\w./@-]*\*$/.test(v) && !mixes(v)) return 'ref' // src/*
  // "${PREFIX}abc": what is left without the references decides.
  const rest = v.replace(EMBEDDED, (all, value = '') => (value === '' && /^\$(?:\w|\{[^{])/.test(all) && !isReadable(all) ? all : value))
  if (rest !== v && (/\s/.test(v) || !(SIGNS.test(rest) || /["'`()]/.test(rest)))) return isReadable(rest) ? 'ref' : mixes(rest) ? 'real' : 'word'
  if (PLACEHOLDER.test(v)) return 'placeholder'
  if (v.length <= 40 && DEV.test(v)) return 'dev'
  if (isAppPassword(v)) return 'real'
  if (/\s/.test(v)) return 'word'
  if (v.length < 20 && /^\d+(?:\.\d+)*$/.test(v)) return 'word'
  if (!isToken && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(v) && !/\d\d/.test(v)) return 'word'
  const bits = entropy(v.slice(0, 500))
  if (v.length >= 12 && bits >= 3 && /[A-Za-z]/.test(v) && (SIGNS.test(v) || /[&=]/.test(v))) return 'real'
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

// The value that starts at pos: up to its own closing quote, else up to a space or delimiter. next:
// what comes after it.
const OPEN = /\\{0,4}(["'`])/y
const PLAIN = /(?:\$\{\{[^{}\n]{0,200}\}\}|\$\{[^{}\s]{0,200}\}|\$\([^()\n]{0,200}\)|[^\s"'`\\&;|,)(<>{}])*/y
const matchAt = (re, text, pos) => { re.lastIndex = pos; return re.exec(text) }
function valueAt(text, pos, isShell) {
  const m = matchAt(OPEN, text, pos)
  if (m) {
    const start = pos + m[0].length, level = m[0].length - 1
    for (let i = text.indexOf(m[1], start); i !== -1; i = text.indexOf(m[1], i + 1)) {
      let end = i
      while (end > start && text[end - 1] === '\\') end--
      const own = closing(i - end, level, isShell && m[1] === "'")
      if (own < 0) continue
      end = i - own
      if (text.slice(start, end).includes('\n')) break
      return { start, end, next: i + 1, quoted: true }
    }
    pos = start
  }
  const value = matchAt(PLAIN, text, pos)[0], end = pos + value.length - (value.endsWith(':*') ? 2 : 0)
  return { start: pos, end, next: end, quoted: false }
}

// The value of an env file that starts at pos, in the line that ends at lineEnd.
function envValueAt(text, pos, lineEnd) {
  const start = pos + matchAt(/[ \t]*/y, text, pos)[0].length, quote = text[start]
  if (start < lineEnd && /["'`]/.test(quote)) {
    let end = text.indexOf(quote, start + 1)
    for (; quote === '"' && end !== -1; end = text.indexOf(quote, end + 1)) {
      let slashes = 0
      while (text[end - 1 - slashes] === '\\') slashes++
      if (slashes % 2 === 0) break
    }
    // With something behind the quote it is a part of the value; with an assignment inside, it is
    // the quote of another line.
    if (end !== -1 && matchAt(/[ \t]*(?:(?<=[ \t])#.*)?\r?(?=\n|$)/y, text, end + 1)) {
      const value = text.slice(start + 1, end)
      if (!/\n(?:export[ \t]+)?[A-Za-z_]\w*=[^=\s]/.test(value)) return { start: start + 1, end, next: end + 1, quoted: true }
    }
  }
  let value = text.slice(start, lineEnd)
  const comment = start > pos && value.startsWith('#') ? 0 : value.search(/[ \t]#/)
  if (comment !== -1) value = value.slice(0, comment)
  return { start, end: start + value.trimEnd().length, next: lineEnd, quoted: false }
}

export function envLines(text) {
  const found = []
  for (let at = text.startsWith('\ufeff') ? 1 : 0, line = 1; at < text.length; line++) {
    const eol = text.indexOf('\n', at), lineEnd = eol === -1 ? text.length : eol
    const m = matchAt(/[ \t]*(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*=/y, text, at)
    let next = lineEnd
    if (m) {
      const value = envValueAt(text, at + m[0].length, lineEnd)
      found.push({ name: m[1], value: text.slice(value.start, value.end), line })
      for (; next < value.next; next = text.indexOf('\n', next + 1), next = next === -1 ? text.length : next) line++
    }
    at = next + 1
  }
  return found
}

// What a header or an env value puts in front of the secret.
const withoutScheme = v => v.replace(/^(?:bearer|basic|token|bot|digest)[ \t]+/i, '')

// A value for which only its name or its place speaks: [certainty, why]. What is known to be
// harmless in it (an anonymous JWT, an address of this machine) is taken out first.
function judgePlain(value, isPlace, options = {}) {
  const v = withoutScheme(norm(value))
  let rest = v, known
  if (v.length >= 16 && !options.isInside) { // not again inside: addresses can be nested in passwords without end
    let at = 0
    rest = ''
    for (const hit of [...knownFormats(v, { ...options, isInside: true })].filter(h => h.certainty === 'skip').sort((a, b) => a.start - b.start)) {
      known = hit.why
      if (hit.start < at) continue
      rest += v.slice(at, hit.start)
      at = hit.end
    }
    rest += v.slice(at)
  }
  const why = valueKind(rest, options)
  if (why !== 'real' && !(isPlace && why === 'word')) return ['skip', known ?? why]
  return rest.length < (isPlace ? 4 : 8) ? ['skip', 'short'] : ['look', why]
}

function* knownFormats(text, options = {}) {
  const { now, localDefaults = LOCAL_DEFAULTS } = options
  const hit = (start, value, kind, certainty, why, at = start) => ({ start, end: start + value.length, kind, certainty, why, value, at })
  for (const block of pemBlocks(text)) {
    if (block.kind === 'not-a-key') continue
    yield hit(block.start, text.slice(block.start, block.end), 'private-key', block.kind === 'real' ? 'certain' : 'skip', block.kind)
  }
  for (const m of text.matchAll(AWS)) {
    if (AWS_VALUE.test(m[2])) yield { ...hit(m.index + m[0].length - 40, m[2], 'aws-secret-key', ...(isSample('aws-secret-key', m[2]) ? ['skip', 'placeholder'] : ['certain', 'real'])), name: m[1] }
  }
  for (const format of FORMATS) for (const m of text.matchAll(format.re)) {
    const { kind, certainty } = format
    if (kind === 'jwt') {
      const why = jwtKind(m[0], now)
      if (why === 'service') yield hit(m.index, m[0], 'jwt-service-role', 'certain', why)
      else yield hit(m.index, m[0], 'jwt', why === 'other' ? 'look' : 'skip', why)
    } else if (isSampleOf(format, m[0])) yield hit(m.index, m[0], kind, 'skip', 'placeholder')
    else if (kind === 'supabase-token' && localDefaults.includes(createHash('sha256').update(m[0]).digest('hex'))) yield hit(m.index, m[0], kind, 'skip', 'local-default')
    else yield hit(m.index, m[0], kind, certainty, 'real')
  }
  yield* urlPasswords(text, options)
}

// `://[^:]+:([^@]+)@`: a regular expression for addresses, in a command that takes one apart. What a pattern has and hardly any
// password: `(?:`, `[^`, `.*`, `\w+`, `[a-z]+`. Such a value counts for what is left without the signs, so that a real password
// between them is found. Of a class that was cut at its colon (`[^:]+:`) the rest stands before the password.
// A search for a closing bracket would begin again at each open one, so nothing long is looked at.
const PATTERN = /\(\?:|\[\^|\.[*+{]|\\[SwWdD][*+{]|\[[^\]]*\][*+?{]/, IN_PATTERN = /\[\^?[^\]]*\]|\\[SwWdD\d]|\{\d*,?\d*\}|\(\?[:=!]|[().*+?|]/g
const CUT_CLASS = /^[^[\]]*\](?:[*+?]|\{\d*,?\d*\})?\)?:/
function isPattern(user, value, options) {
  if (value.length > 200) return false
  const own = user.lastIndexOf('[') > user.lastIndexOf(']') ? value.replace(CUT_CLASS, '') : value
  return (own !== value || PATTERN.test(value)) && judgePlain(own.replace(IN_PATTERN, ''), true, options)[0] === 'skip'
}

// scheme://user:password@host. The rest of the address is only looked at, not consumed, and ends
// before the next ://, so each part of the text is read once.
// In a path (isPath) one slash is enough, the scheme can be the end of any name, and the user can be an address (`me@x.io`).
// There an address has a limit, because the next one may begin in it, also at the colon behind the user, which is not consumed.
const URL_LOGIN = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/([^\s:/@"'`<>]{0,128}):(?=((?:(?!:\/\/)(?:[^\s"'`]|["'`](?=[\w%])))+))/gi
const PATH_LOGIN = /:\/{1,2}([^\s:/"'`<>]*)(?=:((?:[^\s"'`]|["'`](?=[\w%])){1,500}))/g
// `localhost/db?host=/cloudsql/...`: the host in the options counts for the database, and the one in front is a filler. Another
// folder is a socket of this machine, and a variable names nothing, unless it has a default.
const HERE_OR_UNKNOWN = /^(?:::1|\$(?:\w+|\{\w+\}))$/, HOST_OPTION = /[?&](?:host|hostaddr|socket|unix_socket)=([^&#]+)/gi
const leadsAway = address => [...address.matchAll(HOST_OPTION)].some(([, value]) => {
  const host = value.replace(/%2f/gi, '/').replace(/%3a/gi, ':')
  return host.startsWith('/') ? /cloudsql/i.test(host) : !host.split(',').every(one => HERE_OR_UNKNOWN.test(one) || isLocalHost(one))
})
function* urlPasswords(text, options) {
  for (const m of text.matchAll(options.isPath ? PATH_LOGIN : URL_LOGIN)) {
    const [, user, address] = m
    // host:8080/@x and a.dev:80?x=a@b have a port there, not a password.
    if (/^\d{1,5}(?:\/|$)/.test(address) || (/^\d{1,5}[?#]/.test(address) && /\.|^localhost$/i.test(user))) continue
    // As browsers do, the last @ before the path. People also leave # ? / in a password as they are:
    // then the first @ with a host behind it.
    const slash = address.search(/[/?#]/)
    let at = (slash === -1 ? address : address.slice(0, slash)).lastIndexOf('@')
    if (at === -1) at = address.search(/@(?:\[[^\]\s]{0,60}\]|[\w.-]+)(?![\w.@-])/)
    if (at < 1) continue
    const value = address.slice(0, at), start = m.index + m[0].length + (options.isPath ? 1 : 0)
    const hosts = address.slice(at + 1).split(/[/?#]/, 1)[0].split(',').filter(Boolean)
    const [certainty, why] = hosts.length && hosts.every(isLocalHost) && !leadsAway(address.slice(at)) ? ['skip', 'local'] : isPattern(user, value, options) ? ['skip', 'pattern'] : judgePlain(value, true, options)
    const maskEnd = start + Math.max(at, address.split('/', 1)[0].lastIndexOf('@'))
    yield { start, end: start + at, maskEnd, kind: 'password-in-url', certainty, why, value, at: m.index }
  }
}

// Which quotes are open at a place of its line. For places in rising order, so that a text is read once.
// skipTo: go on there, because what lies before is a whole command.
function openQuotes(text) {
  const re = /\\{0,8}["'`]|\n/g
  let open = [], next = re.exec(text)
  const quotesAt = pos => {
    for (; next && next.index < pos; next = re.exec(text)) {
      const [quote] = next
      if (quote === '\n') open = []
      else if (open.includes(quote)) open.length = open.indexOf(quote)
      else if (quote !== "'" || !isApostrophe(text, next.index)) open.push(quote)
    }
    return open
  }
  return Object.assign(quotesAt, { skipTo: pos => { if (next && next.index < pos) { re.lastIndex = pos; next = re.exec(text) } } })
}
const isApostrophe = (text, pos) => /^[a-z]{2}'(?:s|t|m|d|re|ve|ll)\b/i.test(text.slice(Math.max(0, pos - 2), pos + 4))

// Where the quote, $(...), <(...) or ${...} that starts at pos is closed in a shell; -1 when it is not.
// A read that leads nowhere is paid from the budget of the text, because the next one starts right
// behind its opening. When that is spent, an opening is looked at for a few characters only.
const SPENT = 100
function closeOf(text, pos, limit, budget) {
  const part = text.slice(pos, budget.left > 0 ? limit : Math.min(limit, pos + SPENT)), stack = [], re = /\\[^]|[$<>]\(|\$\{|[()}"'`]/g
  let read = part.length
  for (let m; (m = re.exec(part));) {
    const [sign] = m, top = stack.at(-1)
    if (sign === top) stack.pop()
    else if (sign === "'" && (!top || top === ')')) {
      const end = part.indexOf("'", re.lastIndex)
      if (end === -1) break
      re.lastIndex = end + 1
    } else if (sign === '"' || sign === '`') stack.push(sign)
    else if (sign === '${') stack.push('}')
    else if (/^[$<>]\($/.test(sign) || (sign === '(' && top === ')')) stack.push(')')
    if (stack.length > 0) continue
    const end = pos + re.lastIndex
    // A quote that is closed on another line is one only when the word ends there or goes on as in a shell.
    if (!/^["']/.test(part) || !text.slice(pos, end).includes('\n') || /^(?:[\s;&|)"'`$]|:\*\)|$)/.test(text.slice(end, end + 3))) return end
    read = re.lastIndex
    break
  }
  budget.left -= read
  return -1
}

// What ends a command: an operator, a line end, or the end of what a rule (`:*)`, ` *)`) or $(...) has around it.
const END = /\n|&&|[|;]|&(?=\s|$)|(?:(?::|(?<=\s))\*)?\){1,20}(?=[\s,;:.\]}"'`]|$)|:\*(?=\s|$)/y

// The words of the command that starts at pos, as a shell reads them: `a"b"'c'\ d` is one. A word has
// its text and the pieces it is made of; inside: what may hold commands of its own. isWhole: false when
// a piece could not be read; then it is taken as it is, up to the next white space.
function readWords(text, pos, limitAt, budget) {
  const words = [], inside = []
  let word = null, isWhole = true
  const add = (start, end, value = text.slice(start, end)) => {
    if (!word) words.push(word = { start, end, text: '', pieces: [] })
    word.pieces.push({ at: word.text.length, start, end })
    word.text += value
    word.end = end
  }
  while (pos < text.length && !matchAt(END, text, pos)) {
    const gap = matchAt(/(?:[^\S\n]|\\\r?\n)+/y, text, pos)
    if (gap) {
      if (!/^\\\r?\n$/.test(gap[0])) word = null // a line cut in a word goes on in it
      pos += gap[0].length
      continue
    }
    const open = matchAt(/["'`]|[$<>]\(|\$\{/y, text, pos)?.[0]
    if (open && !(open === "'" && isApostrophe(text, pos))) {
      const end = closeOf(text, pos, limitAt(pos), budget), whole = text.slice(pos, end)
      if (end === -1) {
        isWhole = false
        const start = pos + (open.length === 1 ? 1 : 0)
        pos = start + matchAt(/\S*/y, text, start)[0].length
        add(start, pos)
        continue
      }
      inside.push([pos + open.length, end - 1])
      if (open === '"') {
        let at = pos + 1
        for (const m of whole.slice(1, -1).matchAll(/\\(?:(["\\$`])|\r?\n)/g)) {
          const start = pos + 1 + m.index
          add(at, start)
          at = start + m[0].length
          if (m[1]) add(at - 1, at)
        }
        add(at, end - 1)
      } else if (open === "'") add(pos + 1, end - 1)
      else add(pos, end, open === '`' ? `$(${whole.slice(1, -1)})` : whole)
      pos = end
      continue
    }
    const redirect = matchAt(/(?:(?<!\S)[\d&])?[<>]+(?:&\d?)?/y, text, pos)
    if (redirect) {
      words.push({ text: redirect[0], isRedirect: true })
      word = null
      pos += redirect[0].length
      continue
    }
    if (text[pos] === '\\' && pos + 1 < text.length) pos++, add(pos, ++pos)
    else {
      const run = matchAt(/[^\s"'`\\$&|;<>:)]+|[^]/y, text, pos)[0]
      add(pos, pos += run.length)
    }
  }
  return { words, inside, isWhole, end: pos }
}

const CURL_BARE = '#012346aBfgGiIjJklLMnNOpqRsSvZ', CURL_VALUED = 'AbcCdDeEFhHmoPQrtTUwxXyYz'
const CURL_LONG_BARE = new Set(`silent show-error location fail fail-with-body verbose insecure compressed include head get globoff ipv4 ipv6
  no-progress-meter progress-bar no-buffer basic digest anyauth http1.0 http1.1 http2 http3 remote-name create-dirs path-as-is`.split(/\s+/))
const CURL_LONG_VALUED = new Set(`header request data data-raw data-binary data-urlencode data-ascii json form form-string output user-agent referer
  cookie cookie-jar max-time connect-timeout retry retry-delay retry-max-time proxy proxy-user cacert cert key write-out upload-file range`.split(/\s+/))

// The logins (`-u`) of a curl command, and whether all it talks to is this machine. With an option
// that is not known here (one may lead elsewhere) or without an address, that is not clear: false.
function readCurl({ words, isWhole }) {
  const logins = [], targets = []
  let isClear = isWhole, wants = ''
  const take = (what, word, from) => { if (what === 'login') logins.push({ word, from }); else if (what === 'target') targets.push(word.text.slice(from)) }
  for (const word of words) {
    const { text, isRedirect } = word
    if (isRedirect) { if (/[<>]$/.test(text)) wants ||= 'other'; continue }
    if (wants) { take(wants, word, 0); wants = ''; continue }
    if (!text.startsWith('-') || text === '-') { targets.push(text); continue }
    let what = '', from = text.length // where a value in the same word starts
    if (text.startsWith('--')) {
      const [name] = text.slice(2).split('=', 1)
      if (name.length + 2 < text.length) from = name.length + 3
      what = name === 'user' ? 'login' : name === 'url' ? 'target' : CURL_LONG_VALUED.has(name) ? 'other' : ''
      if (!what && !CURL_LONG_BARE.has(name)) isClear = false
    } else {
      let i = 1
      while (i < text.length && CURL_BARE.includes(text[i])) i++
      if (i < text.length) {
        what = text[i] === 'u' ? 'login' : CURL_VALUED.includes(text[i]) ? 'other' : ''
        if (!what) isClear = false
        from = i + 1
      }
    }
    if (!what) continue
    if (from < text.length) take(what, word, from)
    else wants = what
  }
  const hostOf = target => target.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^/?#@]*@/, '')
  return { logins, isLocal: isClear && targets.length > 0 && targets.every(target => isLocalHost(hostOf(target))) }
}

// Where the string around pos ends: at its own quote with nothing of a word behind it.
function stringEnd(text, pos, quote, limit) {
  const sign = quote.at(-1)
  for (let i = text.indexOf(sign, pos); i !== -1 && i < limit; i = text.indexOf(sign, i + 1)) {
    let start = i
    while (text[start - 1] === '\\') start--
    const own = closing(i - start, quote.length - 1)
    if (own >= 0 && /^(?:[\s,;:.+)\]}"'`\\]|$)/.test(text.slice(i + 1, i + 2))) return i - own
  }
  return endOfLine(text, pos)
}
// A line that ends in a backslash goes on in the next one.
function endOfLine(text, pos) {
  let end = text.indexOf('\n', pos)
  while (end > 0 && text[end - 1] === '\\') end = text.indexOf('\n', end + 1)
  return end === -1 ? text.length : end
}

const ESCAPED = /\\(?:u00([2-7][0-9A-Fa-f])|()([nrt"'`/\\$]))/g
const HIDDEN = /^[^"]*[\s=]\\"[^\s"][^"]*\\"(?:[^"]|(?<=\\)")*$/
const MAX_DEPTH = 8

// `curl -u user:password`: every command, also in strings, in $(...) and in the arguments of another
// one. What stands in a string is read without its escapes, so that only the rules of a shell are left.
// rangeOf: where a character of this text is in the whole one. Each depth reads a text once.
function* curlPasswords(text, options, rangeOf = i => [i, i + 1], depth = 0, budget = { left: 20000 + 4 * text.length }) {
  if (depth > MAX_DEPTH || !text.includes('curl')) return
  const quotesAt = openQuotes(text), within = (from, to, levels) => {
    let part = text.slice(from, to), range = i => rangeOf(from + i)
    for (; levels > 0; levels--) {
      const plain = uncut(part, ESCAPED), outer = range
      if (plain) [part, range] = [plain.text, i => [outer(plain.from[i])[0], outer(plain.to[i] - 1)[1]]]
    }
    return curlPasswords(part, options, range, depth + 1, budget)
  }
  // No quote reaches past its line into another command.
  // In a line of a longer string its quotes are out of sight; then `-H \"a: b\"` tells of them.
  let lineEnd = -1, limit = -1, isPart = false, read = 0
  const limitAt = pos => {
    if (pos >= lineEnd) {
      lineEnd = endOfLine(text, pos)
      isPart = HIDDEN.test(text.slice(pos, lineEnd))
    }
    if (limit < lineEnd) limit = text.indexOf('curl', lineEnd)
    return limit = limit === -1 ? text.length : limit
  }
  for (const { index } of text.matchAll(/(?:\b|(?<=\\[nrt]))curl\b/g)) {
    if (index < read) continue
    const open = quotesAt(index), limit = limitAt(index)
    if (open.length || isPart) {
      const quote = open.at(-1) ?? '\\"', level = Math.max(...[quote, ...open].map(q => q.length - 1))
      const end = open.length ? stringEnd(text, index, quote, limit) : lineEnd, isCode = open.some(q => q.endsWith('"')) || (open.length > 0 && text.slice(index, end).includes("\\'"))
      read = Math.max(end, index + 4)
      yield* within(index, read, Math.log2(level + 1) + (isCode ? 1 : 0))
      continue
    }
    const command = readWords(text, index + 4, limitAt, budget), { logins, isLocal } = readCurl(command)
    read = command.end
    if (command.isWhole) quotesAt.skipTo(read)
    for (const { word, from } of logins) {
      // When its quote took in the next lines, only the first word is the login, and it is not judged:
      // as when the budget is spent, nothing may look harmless because of what was read wrong.
      const isSplit = word.text.includes('\n'), isClear = !isSplit && (command.isWhole || budget.left > 0)
      const whole = word.text.slice(from), login = isSplit ? whole.split(/\s/, 1)[0] : whole, colon = login.indexOf(':')
      // `-u <key>:` has the secret as the user.
      const [a, z] = colon === login.length - 1 ? [0, colon] : [colon + 1, login.length], value = login.slice(a, z)
      if (colon === -1 || value === '') continue
      const placeOf = i => { const piece = word.pieces.findLast(p => p.at <= i); return Math.min(piece.end - 1, piece.start + i - piece.at) }
      const [certainty, why] = isLocal ? ['skip', 'local'] : isClear ? judgePlain(value, a > 0, options) : ['look', 'real']
      yield { start: rangeOf(placeOf(from + a))[0], end: rangeOf(placeOf(from + z - 1))[1], maskEnd: rangeOf(word.end - 1)[1], kind: 'basic-auth', certainty, why, value, name: '' }
    }
    for (const [from, to] of command.inside) yield* within(from, to, 0)
  }
}

// To the end of the unbroken word, or to a quote that may end a string around it.
const WORD = /(?:[^\s"'`\\]|\\+(?!["'`\\])|\\*["'`](?=[^\s,;:)\]}"'`\\]))*/y

// Behind a reference: letters and signs as no command has them.
const isOdd = rest => (mixes(rest) && !isReadable(rest)) || (rest.length >= 8 && /[A-Za-z]/.test(rest) && new Set(rest.match(/[^\w./\s-]/g)).size >= 3)

// Every value that a format, a place or a name points at, in list order. They may overlap.
// maskEnd: how far a careful mask goes; with quoted instead, to the end of the word; maskOnly: too
// vague to report, but masked.
function* find(text, options) {
  yield* knownFormats(text, options)
  // An unclosed quote is not searched to the end each time: the next one of its kind closes it.
  const named = (pos, name, isPlace, kind, isShell, maskOnly = false) => {
    pos = matchAt(SCHEME, text, pos) ? SCHEME.lastIndex : pos
    const { start, end: wordEnd, quoted } = valueAt(text, pos, isShell), groups = quoted ? null : matchAt(GROUPS, text, start)
    const end = groups && isAppPassword(groups[0]) ? start + groups[0].length : wordEnd, value = text.slice(start, end)
    // Nothing that a shell would take: `(`, `{`. Only worth a mask, see wordMask.
    return value === '' ? { start, end, quoted, maskOnly: true, kind, value, name } : { start, end, quoted, maskOnly, kind, ...judged(value, isPlace), value, name }
  }
  const judged = (value, isPlace) => { const [certainty, why] = judgePlain(value, isPlace, options); return { certainty, why } }
  // A line that is one `NAME=value` as a whole follows the rules of env files, not of a shell.
  const envLine = (m, kind) => {
    const before = text.slice(Math.max(0, m.index - 40), m.index).match(/(?:^|\n)(?:export[ \t]+)?$/), pos = m.index + m[1].length + 1
    if (!before || (m.index > 40 && !before[0].startsWith('\n')) || text[pos - 1] !== '=' || /\s/.test(text[pos] ?? ' ')) return null
    if (/[a-z]/.test(m[1]) && /[=>]/.test(text[pos])) return null // code: `token == x`, `token => x`
    const eol = text.indexOf('\n', pos), { start, end, next } = envValueAt(text, pos, eol === -1 ? text.length : eol), value = text.slice(start, end)
    if (value === '' || /\s/.test(value) || value.startsWith('<secret ') || (/[a-z]/.test(m[1]) && /[\w.]\(/.test(value) && /\);?$/.test(value))) return null
    return { start, end, maskEnd: next > end + 1 ? end : next, kind, ...judged(value, false), value, name: m[1] }
  }
  let valueEnd = 0, nested = 0
  for (const m of text.matchAll(ASSIGN)) {
    const isHeader = HEADER.test(m[1]), pos = m.index + m[0].length, kind = isHeader ? 'auth-header' : 'named-secret'
    if (!isHeader && !secretName(m[1])) continue
    // `secret:password=x` is worth a second look, `token=token=token=...` is not read to its end each time.
    nested = m.index < valueEnd ? nested + 1 : 0
    if (nested > 3) continue
    // `password:reset` is a script or a namespace.
    const isTight = !isHeader && m[0].endsWith(':') && !/[\s"'`\\]/.test(text[pos] ?? ' ')
    // `X='...'` of a shell; code and a call have spaces or another kind of name.
    const isShell = m[0].endsWith(m[1] + '=') && (!/[a-z]/.test(m[1]) || /\b(?:export|declare|local|readonly)[ \t]+$/.test(text.slice(Math.max(0, m.index - 20), m.index)))
    const hit = envLine(m, kind) ?? named(pos, m[1], false, kind, isShell, isTight)
    valueEnd = Math.max(valueEnd, hit.end)
    yield hit
  }
  for (const m of text.matchAll(BEARER)) {
    yield { start: m.index + m[0].length - m[1].length, end: m.index + m[0].length, kind: 'auth-header', ...judged(m[1], false), value: m[1], at: m.index }
  }
  yield* curlPasswords(text, options)
  for (const m of text.matchAll(SSHPASS)) yield named(m.index + m[0].length, '', true, 'sshpass', true)
  for (const m of text.matchAll(FLAG)) if (secretName(m[1])) yield named(m.index + m[0].length, m[0].startsWith('--') ? m[1] : '', false, 'named-secret', true)
}

export function scanString(text, options = {}) {
  const taken = new Uint8Array(text.length), hits = [], found = [...find(text, options)].filter(hit => !hit.maskOnly)
  // What is skipped comes last, so that it never stands in front of a real one.
  for (const isSkip of [false, true]) for (const { start, end, kind, certainty, why, value, name, at } of found) {
    if ((certainty === 'skip') !== isSkip || taken.subarray(start, end).includes(1)) continue
    taken.fill(1, start, end)
    // `-phunter2=x`: behind one hyphen there may be a value.
    hits.push({ start, end, kind, certainty, why, value, name: (name ?? nameBefore(text, at)).replace(/^-(?!-).*/s, '') })
  }
  return hits.sort((a, b) => a.start - b.start)
}

export function judgeValue(value, { name = '', rule = '', ...options } = {}) {
  const v = norm(value)
  if (AWS_NAME.test(name) && AWS_VALUE.test(v) && !isSample('aws-secret-key', v)) return { kind: 'aws-secret-key', certainty: 'certain', why: 'real', value: v }
  const known = [...knownFormats(v, options)]
  const best = known.find(h => h.certainty === 'certain') ?? known.find(h => h.certainty === 'look')
  if (best) return { kind: best.kind, certainty: best.certainty, why: best.why, value: best.value }
  const isNamed = secretName(name) || HEADER.test(name), kind = rule || (isNamed ? 'named-secret' : 'unknown')
  if (pemKind(v) === 'not-a-key') return { kind, certainty: 'skip', why: 'placeholder', value: v }
  const [certainty, why] = judgePlain(v, PLACES.has(rule), options)
  if (certainty === 'look' && kind !== 'unknown') return { kind, certainty, why, value: withoutScheme(v) }
  return { kind: known[0]?.kind ?? kind, certainty: 'skip', why, value: known[0]?.value ?? v }
}

// ---- showing

// What stands before a value is not always a name (`{"<key>": ...}`, `-u <key>:<token>`), so only what
// reads as one is shown: each piece between separators is short, or readable, or says "secret" itself
// (oauth2ClientSecret). Such a piece may have two digits and two parts of one or two characters; random
// text mostly has more, or many letters in a run with five consonants in a row.
const PARTS = /(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=\d)(?=[A-Za-z])|(?<=[A-Za-z])(?=\d)/
const isName = name => name.split(/[^A-Za-z0-9]+/).every(piece => {
  if (piece.length <= 4) return true
  if ((piece.match(/[A-Za-z]{12,}/g) ?? []).some(run => /[b-df-hj-np-tv-xz]{5}/i.test(run))) return false
  return isReadable(piece) || (secretName(piece) && (piece.length < 16 || (piece.replace(/\D/g, '').length <= 2 && piece.split(PARTS).filter(part => part.length < 3).length <= 2)))
})

// Nor a name that holds a known secret or repeats its value (`pw_hunter2x: hunter2x`).
export function facts({ kind, name = '', value }) {
  const line = oneLine(String(name)), shown = cut(line, 80), none = { kind, name: '', length: value.length }
  if (!isName(line) || [name, line, uncut(String(name), CUT_IN_NAME)?.text ?? ''].some(seen => !knownFormats(String(seen)).next().done)) return none
  for (let i = 0; i + 8 <= shown.length; i++) if (value.includes(shown.slice(i, i + 8))) return none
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

// How far the mask of a value goes that a name or a place points at: to the end of its unbroken word.
// For values in order of end: a word is read on from where the last one ended, so the text once.
function wordMask(text) {
  const quotesAt = openQuotes(text)
  let wordEnd = 0, endQuote
  const wordFrom = (pos, quoted) => {
    // A quote ends an unquoted word only when it is one of those open around it.
    const open = quotesAt(pos), isEnd = () => !endQuote || quoted || open.includes(endQuote)
    if (pos >= wordEnd) [wordEnd, endQuote] = [pos, '']
    else if (isEnd()) return wordEnd
    do {
      wordEnd += endQuote.length
      wordEnd += matchAt(WORD, text, wordEnd)[0].length
      endQuote = matchAt(/\\{0,8}["'`]/y, text, wordEnd)?.[0]
    } while (!isEnd())
    return wordEnd
  }
  return ({ start, end, quoted, kind, why, value }) => {
    const to = text.startsWith('<secret ', end) ? end : Math.max(end, wordFrom(end, quoted))
    // `$X}^2k9...`: what the shell takes is a reference, but the word goes on as no name does.
    if (value !== '') return why === 'ref' && (quoted || !isOdd(text.slice(end, Math.min(to, end + 100)))) ? start : to
    // Without a value the word is judged, a long one is masked unseen.
    const word = text.slice(start, to), isLong = word.length > 200
    if (word.length < 4 || isLong) return isLong ? to : start
    const [, kindOfWord] = judgePlain(word, PLACES.has(kind))
    return kindOfWord === 'empty' || (kindOfWord === 'ref' && !isOdd(word)) ? start : to
  }
}

// Names that a sentence quotes. An apostrophe inside a word is no quote.
const QUOTED = /(?<![\p{L}\d])'[^']+'(?![\p{L}\d])/gu

// kind: undefined for any text; 'path': a folder or file can be called anything, so a run of signs is no secret because it is long and mixed;
// 'sentence': our own words around names that were cleaned before they were quoted, so in these no run of signs is looked at, but all
// that is looked for in a path.
function secretRanges(text, kind) {
  const ranges = [], maskEndOf = wordMask(text)
  for (const hit of [...find(text, { isPath: kind !== undefined })].sort((a, b) => a.end - b.end)) {
    const { start, end, quoted, why, value } = hit, maskEnd = quoted === undefined ? why === 'ref' ? start : hit.maskEnd ?? end : maskEndOf(hit)
    if (maskEnd > start && why !== 'empty' && !OWN_MASK.test(value)) ranges.push([start, maskEnd])
  }
  if (kind) for (const format of IN_PATH) for (const m of text.matchAll(format.re)) {
    if (!format.endsWord || !isReadable(m[0].replace(format.prefix, ''))) ranges.push([m.index, m.index + m[0].length])
  }
  if (kind === 'path') return ranges
  const names = kind === 'sentence' ? [...text.matchAll(QUOTED)].map(m => [m.index, m.index + m[0].length]) : []
  for (const m of text.matchAll(RUN)) {
    if (names.some(([from, to]) => from < m.index && m.index < to)) continue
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
const CUT = new RegExp(CUTS, 'gv'), CUT_IN_NAME = new RegExp(`${CUTS}| {0,20}(?:[[\\s\\u0085]--[ ]] {0,20})+`, 'gv')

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
    add(hex ? String.fromCharCode(parseInt(hex, 16)) : { n: '\n', r: '\r', t: '\t' }[m[3]] ?? m[3] ?? '', m.index, false)
  }
  if (last === 0) return null
  add(text.slice(last), last, true)
  return { text: out, from, to }
}

function masked(text, cuts, kind) {
  const ranges = secretRanges(text, kind), whole = uncut(text, cuts)
  if (whole) for (const [a, z] of secretRanges(whole.text, kind)) ranges.push([whole.from[a], whole.to[z - 1]])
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
const oneLine = s => s.replace(UNSEEN, '').replace(/[\s\u0085]+/g, ' ').trim()
const cut = (s, max) => (/[\ud800-\udbff]$/.test(s.slice(0, max)) ? s.slice(0, max - 1) : s.slice(0, max))
const cleanedAs = kind => (s, max = 200) => cut(oneLine(masked(String(s ?? ''), CUT_IN_NAME, kind)), max)
export const cleanText = cleanedAs()
export const cleanPath = cleanedAs('path')
export const cleanSentence = cleanedAs('sentence')
