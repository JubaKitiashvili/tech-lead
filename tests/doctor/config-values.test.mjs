// tests/doctor/config-values.test.mjs
// Which names and values the checks for secrets take for a secret, and which ordinary ones stay quiet: two lists each.
import test from 'node:test'
import assert from 'node:assert/strict'
import { nameKind } from '../../scripts/lib/doctor/checks/config-names.mjs'
import { secretHash } from '../../scripts/lib/doctor/secrets.mjs'
import { json, made, password } from './config-fixture.mjs'
import { makeRepo } from './fixture.mjs'
import { look } from './work-fixture.mjs'

const HEX = '0123456789abcdef', hex = (n, seed) => made(n, seed, HEX)
const uuid = seed => hex(32, seed).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
const base64 = seed => Buffer.from(hex(64, seed), 'hex').toString('base64')
const google = seed => ['AI', 'za', made(35, seed)].join('')
const NEXT = ['NEXT', 'PUBLIC_'].join('_'), EXPO = ['EXPO', 'PUBLIC_'].join('_'), VITE = ['VI', 'TE_'].join('')

// Of [label, value] those whose value is in a finding of the check.
async function foundIn(t, check, files, list) {
  const { findings, collapsed, store } = await look(t, makeRepo(t, { files }), check), seen = new Set(findings.flatMap(f => (f.values ?? []).map(v => v.hash)))
  return { found: list.filter(([, value]) => seen.has(secretHash(store.key, value))).map(([label]) => label), collapsed }
}
const labels = list => list.map(([label]) => label)

// ---------------------------------------------------------------- env files and `env` of MCP servers

const ENV_FOUND = [
  ['APP_KEY', `base64:${base64('laravel')}`], ['AZURE_OPENAI_KEY', hex(32, 'azure')], ['OPENAI_KEY', made(48, 'openai')], ['WEATHER_KEY', hex(32, 'weather')], ['WEATHER_KEY_PROD', hex(32, 'weather prod')], ['weatherKey', hex(32, 'camel')],
  ['ALGOLIA_ADMIN_KEY', hex(32, 'algolia')], ['MAPS_SERVER_KEY', uuid('server')], ['KEY', hex(40, 'key')], ['DB_PASSWORD', password('db')], ['OPTIONS', `--api-key=${password('option')}`], ['SESSION_SECRET', hex(32, 'session')],
  ['THING', `postgres://me:${password('url')}@db.example.dev/x`],
]
const ENV_QUIET = [
  ['CACHE_KEY', 'users:list:v2'], ['CACHE_KEY_2', hex(32, 'cache')], ['SORT_KEY', 'created_at'], ['PARTITION_KEY', 'tenant_id'], ['PUBLIC_KEY', base64('public')], ['JWT_PUBLIC_KEY', base64('jwt public')], ['KEY', 'home'], ['PRIMARY_KEY', uuid('primary')],
  ['IDEMPOTENCY_KEY', uuid('idempotency')], ['STORAGE_KEY', 'my-app-state-v3-2026-01-01'], ['STRIPE_PUBLISHABLE_KEY', made(40, 'publishable')], ['RECAPTCHA_SITE_KEY', made(40, 'site')], ['SUPABASE_ANON_KEY', made(40, 'anon')],
  ['PUSHER_APP_KEY', hex(20, 'pusher')], ['POSTHOG_KEY', made(43, 'posthog')], ['KEY_ID', hex(20, 'id')], ['COMMIT', hex(40, 'commit')], ['SSL_KEY', '/etc/ssl/private/server-2026-key.pem'], ['ENCRYPTION_KEY', 'change-me-in-production-please-1'], ['MONKEY', hex(32, 'monkey')],
  ['WEATHER_KEY', 'your-weather-key-goes-here-123'], ['WEATHER_KEY_2', '${WEATHER_KEY}'], ['DEPLOY_KEY_NAME', 'production-2026-deploy-key'], ['TRANSLATION_KEY', 'home.header.title.v2.2026'], ['WIDGET_KEY', 'dashboard-main-widget-v2-2026'], ['WIDGET_KEY_2', hex(12, 'short')],
]
test('env files: names and values that are a secret, and ordinary ones', async t => {
  const env = list => list.map(([name, value]) => `${name}=${value}\n`).join('')
  const run = list => foundIn(t, 'tracked-secrets', { 'prod.env': env(list) }, list.map(([name, value]) => [name, value.match(/^(?:postgres:\/\/me:|--api-key=)([^@]+)/)?.[1] ?? value]))
  assert.deepEqual([(await run(ENV_FOUND)).found, (await run(ENV_QUIET)).found], [labels(ENV_FOUND), []])
})
test('`env` and `headers` of an MCP server: the same lists', async t => {
  const run = (list, field) => foundIn(t, 'mcp-config', { '.mcp.json': json({ mcpServers: Object.fromEntries(list.map(([name, value], i) => [`s${i}`, { command: 'node', [field]: { [name]: value } }])) }) }, list.map(([name, value]) => [name, value.match(/^(?:postgres:\/\/me:|--api-key=)([^@]+)/)?.[1] ?? value]))
  for (const field of ['env', 'headers']) assert.deepEqual([(await run(ENV_FOUND, field)).found, (await run(ENV_QUIET, field)).found], [labels(ENV_FOUND), []], field)
})

// ---------------------------------------------------------------- arguments of MCP servers

// [arguments with X in place of the value, the value]
const ARGS_FOUND = [
  [['--key', 'X'], uuid('smithery')], [['--key=X'], uuid('smithery 2')], [['-k', 'X'], password('k')], [['--auth', 'X'], password('auth')], [['--pat', 'X'], made(52, 'pat')], [['--pat=X'], made(52, 'pat 2')],
  [['--url=https://mcp.example.dev/mcp?key=X'], password('query')], [['--url=https://mcp.example.dev/s/X/mcp'], made(40, 'part')], [['--url', 'https://mcp.example.dev/mcp?key=X'], password('query 2')], [['--api-key', 'X'], password('api')],
  [['--weather-key', 'X'], hex(32, 'weather flag')], [['--env', 'WEATHER_KEY=X'], hex(32, 'weather env')], [['--url=https://me:X@mcp.example.dev/'], password('user')],
]
const ARGS_QUIET = [
  [['--key', 'X'], 'home'], [['--key', 'X'], './certs/server-2026.key'], [['-k', 'X'], 'https://mcp.example.dev/mcp'], [['--auth', 'X'], 'oauth'], [['--auth=X'], 'none'], [['--access', 'X'], 'read-only'], [['--code', 'X'], 'utf8'],
  [['--url=https://github.com/example-org/tool/tree/X'], hex(40, 'tree')], [['--url=https://mcp.example.dev/v1/X/mcp'], 'modelcontextprotocol-server-2025'], [['--cache-key', 'X'], 'users:list:v2'], [['--key', 'X'], '${MCP_KEY}'],
  [['--public-key', 'X'], base64('flag public')], [['--sort-key=X'], 'created_at'], [['--project', 'X'], uuid('project')], [['--keyboard', 'X'], hex(32, 'keyboard')],
]
test('arguments of an MCP server: flags and addresses that hold a secret, and ordinary ones', async t => {
  const run = list => foundIn(t, 'mcp-config', { '.mcp.json': json({ mcpServers: Object.fromEntries(list.map(([args, value], i) => [`s${i}`, { command: 'node', args: ['x.js', ...args.map(arg => arg.replace('X', () => value))] }])) }) }, list.map(([args, value]) => [args.join(' '), value]))
  assert.deepEqual([(await run(ARGS_FOUND)).found, (await run(ARGS_QUIET)).found], [ARGS_FOUND.map(([args]) => args.join(' ')), []])
})

// ---------------------------------------------------------------- variables with a public prefix

const PUBLIC_FOUND = [
  [`${NEXT}POSTGRES_PRISMA_URL`, 'postgres'], [`${NEXT}THING`, 'postgres'], [`${VITE}DATABASE_URL_UNPOOLED`, 'postgres'], [`${EXPO}OPENAI_KEY`, 'text'], [`${NEXT}GH_TOKEN`, 'text'],
].map(([name, kind], i) => [name, password(`public ${i}`), kind])
test('a secret behind a public prefix: a password in an address counts whatever the name is', async t => {
  const text = PUBLIC_FOUND.map(([name, value, kind]) => `${name}=${kind === 'postgres' ? `postgres://me:${value}@db.example.dev/x` : value}\n`).join('')
  for (const [check, file] of [['public-names', '.env.production'], ['tracked-secrets', '.env.production']]) {
    assert.deepEqual((await foundIn(t, check, { 'package.json': '{}', [file]: text }, PUBLIC_FOUND)).found, labels(PUBLIC_FOUND), check)
  }
})
const PUBLIC_QUIET = [
  [`${EXPO}FIREBASE_API_KEY`, google('firebase')], [`${EXPO}GOOGLE_MAPS_API_KEY`, google('maps')], [`${VITE}TOKEN_ADDRESS`, `0x${hex(40, 'address')}`], [`${VITE}USDC_TOKEN`, `0x${hex(40, 'usdc')}`], [`${NEXT}SUPABASE_ANON_KEY`, made(43, 'anon')],
  [`${NEXT}STRIPE_PUBLISHABLE_KEY`, made(40, 'stripe')], [`${NEXT}POSTHOG_KEY`, made(43, 'hog')], [`${VITE}RECAPTCHA_SITE_KEY`, made(40, 'captcha')], [`${NEXT}ALGOLIA_SEARCH_KEY`, hex(32, 'search')], [`${NEXT}SENTRY_DSN`, `https://${hex(32, 'dsn')}@o1.ingest.example.io/2`],
]
test('what is made to be public stays quiet in a pushed env file', async t => {
  const files = { 'package.json': '{}', '.env': PUBLIC_QUIET.map(([name, value]) => `${name}=${value}\n`).join('') }
  for (const check of ['tracked-secrets', 'public-names']) assert.deepEqual(await foundIn(t, check, files, PUBLIC_QUIET), { found: [], collapsed: [] }, check)
})

const HARD = ['DATABASE_URL_UNPOOLED', 'POSTGRES_URL_NON_POOLING', 'POSTGRES_PRISMA_URL', 'POSTGRES_URL', 'GH_TOKEN', 'CF_API_TOKEN', 'SMTP_PASSWORD', 'STRIPE_SECRET', 'MY_SECRET_KEY', 'OPENAI_KEY']
const NOT_HARD = ['PASSWORD_LOGIN', 'PASSWORD_AUTH', 'PASSWORD_STRENGTH', 'PASSWORD_ROUTES', 'SECRET_PAGES', 'PASSWORD_RESET_URL', 'DATABASE_NAME', 'POSTGRES_HOST', 'ENABLE_PASSWORD_LOGIN', 'PASSWORD_SIGNUP', 'SECRET_SANTA_PAGE', 'GH_PAGES', 'CF_BEACON_TOKEN']
test('names that say that the value is a secret, and names that are about one', () => {
  for (const prefix of [NEXT, VITE, EXPO]) {
    assert.deepEqual(HARD.filter(name => nameKind(prefix + name) !== 'hard'), [])
    assert.deepEqual(NOT_HARD.filter(name => nameKind(prefix + name) !== null), [])
  }
})
