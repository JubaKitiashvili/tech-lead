// What a hit of gitleaks is worth: which value, how sure, or nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { budgetOf, fitsPath, judgeHit, ownHits } from '../../scripts/lib/doctor/checks/leak-judge.mjs'
import { childEnv, tool } from '../../scripts/lib/doctor/exec.mjs'
import { searchTexts } from '../../scripts/lib/doctor/gitleaks.mjs'
import { json, made, MARK, privateKey, token } from './config-fixture.mjs'
import { NEEDS, REAL } from './leaks-fixture.mjs'

const NOW = Date.parse('2026-12-24T10:00:00Z'), HEX = '0123456789abcdef'
const judge = (hit, text) => judgeHit({ line: 1, match: hit.value, ...hit }, { lines: text?.split('\n'), now: NOW }).map(({ kind, certainty, value }) => [kind, certainty, value])
const generic = (name, value) => judge({ rule: 'generic-api-key', value, match: `${name} = "${value}"` })

test('a known format is certain, another rule of gitleaks is worth a look, a sample is nothing', () => {
  assert.deepEqual(judge({ rule: 'github-pat', value: token() }), [['github-token', 'certain', token()]])
  const value = made(40, 'other')
  assert.deepEqual(judge({ rule: 'okta-access-token', value }), [['okta-access-token', 'look', value]])
  assert.deepEqual(judge({ rule: 'okta-access-token', value: 'your-token-goes-here-1234' }), [])
})

test('generic-api-key counts only with a name of a secret and a value that no hash, name or word is', () => {
  const value = made(30, 'g')
  assert.deepEqual(generic('clientSecret', value), [['named-secret', 'look', value]])
  assert.equal(generic('deploy_key', value).length, 1)
  for (const [name, other] of [['token_url', value], ['cache_key', value], ['author', value], ['secret', made(64, 'h', HEX)], ['secret', made(40, 'h', HEX)], ['token', '3f2504e0-4f89-41d3-9a0c-0305e82c3301'], ['SECRET', 'STRIPE_WEBHOOK_V2_NAME'], ['token', 'refresh-token-expired']]) assert.deepEqual(generic(name, other), [], `${name} ${other}`)
})

test('a password in an address: not of this machine, not a reference, and the whole of it', () => {
  const value = `${made(12, 'pw')}@${made(6, 'pw')}`, url = match => judge({ rule: 'tl-password-in-url', value: match })
  assert.deepEqual(url(`://me:${value}@db.example.dev/x`), [['password-in-url', 'look', value]])
  assert.deepEqual([url(`://me:${value}@localhost:5432/x`), url('://me:${PASSWORD}@db.example.dev/x'), url('://postgres:postgres@db/x')], [[], [], []])
  assert.deepEqual(url(`://x:${token()}@github.com/a/b`), [['github-token', 'certain', token()]])
})

test('a regular expression for addresses is no address with escaped slashes', () => {
  const url = match => judge({ rule: 'tl-password-in-url', value: match }), pw = made(16, 'pw')
  for (const text of ['(?:[^/]*[@.])?(?:github|gitlab)', '[^:]+:[^@]+@[^/]+', '(\\w+):(\\w+)@(.*)', '.*:.*@.*', '\\S+:\\S+@host', '(\\S{1,20}):(\\S{1,20})@', '(.{1,40}):(.{1,40})@host', '\\w{2,}:\\w{2,}@host']) assert.deepEqual([url(`:\\/\\/${text}`), url(`://${text}`)], [[], []], text)
  for (const user of ['me+shop%40acme.dev', 'alerts+prod', 'DOMAIN\\\\user', 'DOMAIN\\\\worker', 'a(b)', 'x*', 'a{1}', 'me{x']) assert.deepEqual(url(`:\\/\\/${user}:${pw}@db.acme.dev`), [['password-in-url', 'look', pw]], user)
  assert.deepEqual(url(`:\\/\\/[^:]+:${token()}@github.com`), [['github-token', 'certain', token()]])
  assert.deepEqual(url(`:\\/\\/my.user%40x:${pw}@db.acme.dev`), [['password-in-url', 'look', pw]])
})

test('a colour under the name of a design token is no secret, a value under the name of a login is', () => {
  const found = (name, value) => judge({ rule: 'tl-named-value', value, match: `name":"${name}","value":"${value}` }).length
  for (const value of ['#1a2b3c4d', '#1A2B3C4D', '0x1A2B3C4D', 'var(--blue-500)', '$blue-500']) assert.equal(found('token.color.primary', value), 0, value)
  for (const [name, value] of [['DB_PASSWORD', '#1a2b3c4d'], ['token.client_secret', '#1a2b3c4d'], ['token.color.primary', made(24, 'login')], ['API_TOKEN', '1a2b3c4d5e']]) assert.equal(found(name, value), 1, name)
})

test('a login of curl: the password alone, and nothing when the command talks to this machine', () => {
  const value = made(20, 'login'), command = (host, quote = '') => `curl -s \\\n  -u ${quote}me:${value}${quote} \\\n  https://${host}/x`
  const hit = { rule: 'curl-auth-user', value: `me:${value}`, line: 2 }
  assert.deepEqual(judge(hit, command('example.dev')), [['basic-auth', 'look', value]])
  assert.deepEqual(judge({ ...hit, value: `"me:${value}"` }, command('example.dev', '"')), [['basic-auth', 'look', value]])
  assert.deepEqual(judge(hit, command('localhost:3000')), [])
  assert.deepEqual(judge(hit), [['basic-auth', 'look', value]]) // the text could not be read again
})

test('a login or a format that stands many times in one line of 512 KB costs no more than its length', () => {
  const many = make => Array.from({ length: 9000 }, (_, i) => make(i)), size = 512 * 1024, word = i => made(24, `many${i}`)
  for (const [rule, values, text] of [
    ['curl-auth-user', many(i => `me:${word(i)}`), v => `curl -u ${v} http://localhost; `], ['curl-auth-user', ['me:' + word(0)], v => `curl -u ${v} http://localhost; `.repeat(8000)],
    ['tl-provider-token', many(i => `re_${word(i)}`.slice(0, 26)), v => `core_${v} `], ['tl-provider-token', [REAL['resend-key']], v => `core_${v} `.repeat(12000)],
  ]) {
    const lines = [values.map(text).join('').slice(0, size)], budget = budgetOf(), from = process.cpuUsage().user
    for (const value of values) judgeHit({ rule, value, match: value, line: 1 }, { lines, now: NOW, budget })
    const ms = (process.cpuUsage().user - from) / 1000
    assert.ok(ms < 5000, `${rule} ${values.length}: ${ms} ms`)
  }
})

test('a Kubernetes Secret is judged by what is in its base64, a Terraform password without its quotes', () => {
  const b64 = text => Buffer.from(text).toString('base64'), value = made(20, 'k8s')
  assert.deepEqual(judge({ rule: 'kubernetes-secret-yaml', value: `db-password: ${b64(value)}` }), [['named-secret', 'look', value]])
  assert.deepEqual(judge({ rule: 'kubernetes-secret-yaml', value: `token: "${b64(token())}"` }), [['github-token', 'certain', token()]])
  assert.deepEqual(judge({ rule: 'kubernetes-secret-yaml', value: `password: ${b64('changeme')}` }), [])
  assert.deepEqual(judge({ rule: 'hashicorp-tf-password', value: `"${value.slice(0, 16)}"` }), [['hashicorp-tf-password', 'look', value.slice(0, 16)]])
})

test('a format that begins in the middle of a word is none', () => {
  const value = REAL['resend-key'], hit = { rule: 'tl-provider-token', value }
  assert.equal(judge(hit, `k = "${value}"`).length, 1)
  assert.equal(judge(hit, `const core_${value}`).length, 0)
  assert.equal(judge(hit, `x_${value} "${value}"`).length, 1)
  assert.equal(judge(hit, `"a\\n${value}"`).length, 1)
  assert.equal(judge(hit).length, 1)
})

test('our own: private keys', () => {
  const key = privateKey().trim(), lines = key.split('\n'), found = text => ownHits(text).map(({ rule, line, value }) => [rule, line, value])
  assert.deepEqual(found(`a\n${key}\n${key.replace(lines[1], lines[2])}\n`).map(([, line]) => line), [2]) // the second one is no key any more
  assert.deepEqual(found(`a\n${key}\nb\n${key}`).map(([, line]) => line), [2, lines.length + 3])
  // Cut short before a whole one, in a JSON string, and over permission rules.
  assert.ok(found(`${lines[0]}\nMIIB\n${key}\n`).some(([, line, value]) => line === 3 && value === key))
  assert.equal(found(JSON.stringify({ a: 1, key: `${key}\n` }, null, 2))[0][1], 3)
  const rules = found(json({ allow: ['Bash(ls)', ...lines.map(line => `Bash(${line}:*)`)] }))
  assert.deepEqual([rules.length, rules[0][1], rules[0][2]], [1, 4, key])
  assert.deepEqual(found(`${MARK('BEGIN')}\n...\n${MARK('END')}`), [])
})

test('the sources of the doctor hold nothing that it would take for a secret', NEEDS, async () => {
  const root = new URL('../../', import.meta.url).pathname, files = ['scripts', 'skills'].flatMap(folder => fs.readdirSync(`${root}${folder}`, { recursive: true, withFileTypes: true })).filter(e => e.isFile()).map(e => `${e.parentPath}/${e.name}`)
  assert.ok(files.length > 50)
  const texts = files.map(path => ({ path, text: fs.readFileSync(path, 'utf8') })), lines = new Map(texts.map(({ path, text }) => [path, text.split('\n')]))
  const { hits, healthy } = await searchTexts(texts, { run: (args, { vars, ...options }) => tool('gitleaks', args, { roots: [], ...options, env: { ...childEnv(process.env, []), ...vars } }), processes: 2, deadline: Date.now() + 60000, generic: true })
  assert.equal(healthy, true)
  assert.deepEqual(hits.filter(hit => fitsPath(hit.rule, hit.source.path) && judgeHit(hit, { lines: lines.get(hit.source.path), now: NOW }).length).map(hit => `${hit.source.path.slice(root.length)}:${hit.line} ${hit.rule}`), [])
})
