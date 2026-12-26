// scripts/lib/doctor/checks/key-names.mjs
// What the name of a variable, a header or an option says about its value, where secretName (secrets.mjs) is
// not enough: names with a prefix that makes the value public, and names that end in KEY. All lists of
// words are here. Pure.
//
// PREFIXES          prefix -> the form in which its framework reads it: 'process', 'meta' or ''
// PREFIX            matches it at the beginning of a name
// nameKind(name) -> 'hard': no value of this name may be public; 'soft': perhaps not; null: it may, or the name has
//   no such prefix
// keyRule(name, value) -> 'named-secret' when the name ends in KEY, is not one of a key that is public or no
//   secret (CACHE_KEY), and the value is long and random; else undefined
// parameterRule(name) -> 'named-secret' for names that say in an address, or as an option, what they do not say
//   elsewhere (key, k, auth, pat); else undefined
// isRandom(value) -> boolean: long, real, and no name, path or address
// readsAsName(name) -> boolean: words with one sign between two of them, as a person writes a name (`Sentry (EU)`), and
//   not many short pieces that are no known word, as between the signs of random text. For names of at most 80 characters
import { facts, valueKind } from '../secrets.mjs'

// Nuxt reads its settings in its own way.
export const PREFIXES = { EXPO_PUBLIC: 'process', NEXT_PUBLIC: 'process', NUXT_PUBLIC: '', VITE: 'meta', REACT_APP: 'process', GATSBY: 'process', PUBLIC: 'meta' }
// The last words of a name that says something about a secret, or is no value to hide.
const ABOUT = `URL URI URLS HOST DOMAIN ORIGIN ENDPOINT PATH ROUTE ROUTES FILE DIR ID IDS NAME NAMES LABEL TITLE TEXT HINT MESSAGE PLACEHOLDER TYPE MODE KIND
  VERSION FORMAT ALGORITHM REGEX PATTERN RULES POLICY MIN MAX LENGTH SIZE LIMIT COUNT TTL EXPIRY EXPIRES EXPIRES_IN EXPIRATION TIMEOUT ENABLED DISABLED
  REQUIRED PROTECTED PROTECTION VISIBLE RESET HEADER PREFIX SUFFIX FIELD PARAM REGION ADDRESS SYMBOL DECIMALS
  LOGIN SIGNIN SIGN_IN SIGNUP SIGN_UP AUTH STRENGTH PAGE PAGES SCREEN FORM LINK BUTTON METER CONFIRM CONFIRMATION RECOVERY FEATURE FLAG`
const QUESTIONS = 'SHOW HIDE HAS IS ENABLE DISABLE REQUIRE ALLOW USE FORGOT FORGOTTEN RESET CHANGE'
const DATABASES = 'DATABASE DB POSTGRES POSTGRESQL PG MONGO MONGODB MYSQL MARIADB REDIS'
// What Vercel, Neon, Supabase and Prisma put into the name of an address for one way to the same database.
const WAYS = 'PRISMA DIRECT POOLED POOLER POOLING UNPOOLED NON_POOLING CONNECTION PRIMARY REPLICA READ WRITE MAIN'
// API_SECRET is in SOFT.
const HARD = `(?<!API_)SECRETS? SECRET_(?:KEY|TOKEN|ACCESS_KEY) PRIVATE_KEY SERVICE_ROLE SERVICE_KEY PASSWORD PASSWD PASSPHRASE ADMIN_KEY ADMIN_API_KEY
  MASTER_KEY`
const SOFT = 'TOKEN CREDENTIALS API_SECRET ACCESS_KEY'
// Made to be public: keys of a site or a client, maps, analytics, Firebase.
const MEANT = `ANON PUBLISHABLE PUBLIC SITE_KEY SITEKEY CLIENT_ID CLIENT_KEY CLIENT_TOKEN DSN SEARCH_KEY SEARCH_API_KEY WRITE_KEY APP_KEY FIREBASE RECAPTCHA HCAPTCHA
  TURNSTILE MAP MAPS MAPBOX MAPTILER MAPKIT ARCGIS CESIUM ANALYTICS GA GTM POSTHOG MIXPANEL AMPLITUDE SEGMENT PLAUSIBLE UMAMI HOTJAR CLARITY BEACON REVENUECAT
  INTERCOM ONESIGNAL APPSYNC`
// Whose KEY or TOKEN spends money or opens an account: AI, mail and messages, cloud and code.
const PROVIDERS = `AI LLM OPENAI ANTHROPIC CLAUDE GEMINI GENAI GROQ GROK XAI MISTRAL COHERE DEEPSEEK PERPLEXITY OPENROUTER REPLICATE HUGGINGFACE HUGGING_FACE HF
  TOGETHER FIREWORKS ELEVENLABS ELEVEN_LABS DEEPGRAM ASSEMBLYAI STABILITY FAL PINECONE TAVILY FIRECRAWL LANGCHAIN LANGSMITH
  RESEND SENDGRID MAILGUN POSTMARK MAILCHIMP MAILJET BREVO SENDINBLUE SPARKPOST TWILIO SLACK TELEGRAM
  AWS AZURE GCP CLOUDFLARE CF DIGITALOCEAN VERCEL NETLIFY HEROKU FLY GITHUB GH GITLAB NPM`
// Whose KEY finds or orders something, in a cache, a table, a bucket or a text, and opens nothing.
const LOOKED_UP = `CACHE SORT PARTITION STORAGE PRIMARY FOREIGN UNIQUE IDEMPOTENCY TRANSLATION I18N LOCALE HASH OBJECT BUCKET S3 GROUP ROUTING QUERY LOOKUP ROW INDEX
  DEDUPE DEDUPLICATION EVENT FEATURE FLAG ISSUE PROJECT SHORTCUT HOT REGISTRY LOCK QUEUE TOPIC`
// Not public, whatever service the name says.
const OF_SERVER = 'SERVER BACKEND ADMIN PRIVATE SECRET'

const anyOf = list => list.trim().split(/\s+/).join('|')
const has = list => new RegExp(`(?:^|_)(?:${anyOf(list)})(?=_|$)`)
const endsIn = list => new RegExp(`(?:^|_)(?:${anyOf(list)})$`)
export const PREFIX = new RegExp(`^(${Object.keys(PREFIXES).join('|')})_`)
const DATABASE_ADDRESS = new RegExp(`(?:^|_)(?:${anyOf(DATABASES)})_(?:(?:${anyOf(WAYS)})_)*(?:URL|URI|DSN|CONNECTION_STRING)(?:_(?:${anyOf(WAYS)}))*$`)
const IS_ABOUT = endsIn(ABOUT), IS_QUESTION = new RegExp(`^(?:${anyOf(QUESTIONS)})_`), IS_HARD = has(HARD), IS_SOFT = endsIn(SOFT), IS_MEANT = has(MEANT)
const OF_PROVIDER = has(PROVIDERS), IS_KEY = has('KEY TOKEN SECRET PAT'), IS_LOOKED_UP = has(LOOKED_UP), IS_OF_SERVER = has(OF_SERVER)
// Which of several deployments a name is for says nothing about it.
const STAGE = /_(?:DEV|DEVELOPMENT|PROD|PRODUCTION|STAGING|STAGE|PREVIEW|TEST|LOCAL|LIVE|V?\d+)$/

// openaiApiKey, OPENAI_APIKEY and openai-api-key as OPENAI_API_KEY.
const inWords = name => name.replace(/([a-z0-9])(?=[A-Z])/g, '$1_').toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  .replace(/(?<=API|SECRET|ACCESS|PRIVATE)(?=KEY(?:_|$))|(?<=ACCESS|AUTH)(?=TOKEN(?:_|$))/g, '_').replace(STAGE, '')

export function nameKind(name) {
  const [prefix] = name.match(PREFIX) ?? []
  if (!prefix) return null
  const rest = inWords(name.slice(prefix.length))
  if (/(?:^|_)FIREBASE_/.test(rest) && !IS_HARD.test(rest)) return null
  if (DATABASE_ADDRESS.test(rest)) return 'hard'
  if (IS_ABOUT.test(rest) || IS_QUESTION.test(rest)) return null
  if (IS_HARD.test(rest)) return 'hard'
  if (IS_MEANT.test(rest)) return null
  if (OF_PROVIDER.test(rest) && IS_KEY.test(rest)) return 'hard'
  return IS_SOFT.test(rest) ? 'soft' : null
}

const SHORTEST = 20
const HEX = /^(?:[0-9a-f]{32,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i
export function isRandom(given) {
  const value = given.trim()
  if (value.length < SHORTEST || valueKind(value) !== 'real' || !/\d/.test(value) || value.includes('://')) return false
  return HEX.test(value) || facts({ kind: '', name: value, value: '' }).name === ''
}

const MAX_NAME = 200
const LARAVEL = /^["']?base64:[A-Za-z0-9+/]{40,}={0,2}["']?$/ // its APP_KEY, which elsewhere is the public name of an app
export function keyRule(name, value) {
  if (!/key/i.test(name) || name.length > MAX_NAME) return undefined
  // PUBLIC_KEY is one half of a pair, not KEY behind the prefix of SvelteKit.
  const words = inWords(name.startsWith('PUBLIC_') && nameKind(name) !== 'hard' ? name : name.replace(PREFIX, ''))
  if (!/(?:^|_)KEY$/.test(words)) return undefined
  const isNone = IS_LOOKED_UP.test(words) || (IS_MEANT.test(words) && !IS_OF_SERVER.test(words) && !LARAVEL.test(value))
  return !isNone && isRandom(value) ? 'named-secret' : undefined
}

const PARAMETER = /^(?:key|k|code|sig|signature|auth|access|pat)$/i
export const parameterRule = name => (PARAMETER.test(name) ? 'named-secret' : undefined)

// ---------------------------------------------------------------- what may be shown

// Short words of server, header and variable names: any other short piece may be one of random text.
const SHORT_WORDS = new Set(`ai api app aws bot cli db dev eu gcp git gpt id io ip js jwt k8s key llm mcp my next npm pat pg prod qa rpc s3 sdk sql ssh sse test tls ui uk
  url us user v2 vite web x`.split(/\s+/))
const PIECE = '[\\p{L}\\p{M}\\p{N}]+'
const BETWEEN = "(?:[ _.:/@+&'#-]|__|--|, ?|: | [-+&#/|@] ?| ?[(\\[]|[)\\]] ?|/\\.|://)"
const NAME = new RegExp(`^[@#$._/~(\\[-]{0,3}${PIECE}(?:${BETWEEN}${PIECE})*[)\\]#]?$`, 'u')
// One way of writing, perhaps with a number behind it. K8s, n8n and 4o have another, xK9 too.
const PLAIN = /^(?:\p{Lu}*|\p{Lu}?[\p{Ll}\p{Lo}\p{M}]*)\p{N}{0,3}$/u
const SPEAKABLE = /[aeiouy]|[^\0-\x7f]/i
const MAX_DIGITS = 9 // a date has 8
const MAX_SHORT = 3 // pieces, and characters in them together
const MAX_IN_SHORT = 9

export function readsAsName(name) {
  if (!NAME.test(name) || (name.match(/\p{N}/gu)?.length ?? 0) > MAX_DIGITS) return false
  const pieces = name.match(new RegExp(PIECE, 'gu')), short = pieces.filter(piece => piece.length <= 4 && !/^\p{N}+$/u.test(piece) && !SHORT_WORDS.has(piece.toLowerCase()))
  if (short.length > MAX_SHORT || short.join('').length > MAX_IN_SHORT) return false
  const isOdd = short.some(piece => !PLAIN.test(piece))
  return !(isOdd && short.length > 1) && !(short.length === MAX_SHORT && pieces.length === MAX_SHORT && !short.every(piece => SPEAKABLE.test(piece)))
}
