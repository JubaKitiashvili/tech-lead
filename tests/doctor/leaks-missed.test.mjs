// Keys that a scan once lost although gitleaks, or an earlier scan, had seen them. Each through the check or the whole command.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { judgeHit } from '../../scripts/lib/doctor/checks/leak-judge.mjs'
import { judgeValue, scanString } from '../../scripts/lib/doctor/secrets.mjs'
import { isTestPath } from '../../scripts/lib/doctor/test-paths.mjs'
import { made, noLeak, password, privateKey, serviceJwt, token } from './config-fixture.mjs'
import { fakeHome, makeRepo, pushed } from './fixture.mjs'
import { NEEDS } from './leaks-fixture.mjs'
import { doctor } from './scan-fixture.mjs'
import { look as lookFor, URL } from './work-fixture.mjs'

const HEX = '0123456789abcdef', NOW = Date.parse('2026-12-24T10:00:00Z')
const look = async (t, r) => { const found = await lookFor(t, r, 'leaks', { limitMs: 90000 }); assert.deepEqual(found.notChecked, []); return found }
const b64 = text => Buffer.from(text).toString('base64')
const uuid = seed => [8, 4, 4, 4, 12].map((n, i) => made(n, `${seed}${i}`, HEX)).join('-')
const teams = seed => ['https://acme.webhook.off', 'ice.com/webhookb2/', uuid(`${seed}a`), '@', uuid('b'), '/Incoming', 'Webhook/', made(32, `${seed}c`, HEX), '/', uuid(`${seed}d`)].join('')
const putty = (seed, how = 'none') => [['PuTTY-User-', 'Key-File-3: ssh-ed25519'].join(''), `Encryption: ${how}`, 'Comment: deploy', 'Public-Lines: 1', made(68, `${seed}p`), 'Private-Lines: 1', made(44, seed), `Private-MAC: ${made(64, seed, HEX)}`, ''].join('\r\n')
const security = (env, r) => { const { status, stdout, stderr, json } = doctor(env, ['scan', 'security', '--offline', '--all'], { cwd: r.dir, timeout: 120000 }); assert.equal(status, 0, stderr); return { ...json, stdout } }

test('a password in double quotes is found in every file, also one with 20 characters, and one that a file holds now is no old one of unknown name', NEEDS, async t => {
  const pw = seed => `${made(18, seed)}7q`, files = {
    'settings.py': `DB_PASSWORD = "${pw('py')}"\n`, 'app.yml': `db:\n  password: "${pw('yml')}"\n`, 'db.js': `const password = "${pw('js')}";\n`, 'conf.json': `{\n  "user": "a",\n  "password": "${pw('json')}"\n}\n`, 'main.tf': `password = "${pw('tf').slice(6)}"\n`,
    'wp.inc': `'secret_key' => 'sk_${made(29, 'wp')}',\n`,
  }
  const r = makeRepo(t)
  for (const [file, text] of Object.entries(files)) r.write(file, text)
  for (const isSaved of [false, true]) {
    if (isSaved) r.commit('saved')
    const { findings, collapsed } = await look(t, r)
    assert.deepEqual([findings.map(f => [f.path, f.count]).sort(), collapsed], [Object.keys(files).sort().map(file => [file, 1]), []], `${isSaved}`)
  }
  // The twin: words, references and samples in the same places.
  const clean = makeRepo(t, { files: { 'a.py': 'PASSWORD = "correct-horse-battery"\nPASSWORD = "changeme12345"\n', 'b.yml': 'password: "my-app-dev-password"\n', 'c.js': 'const password = "config_db_password";\n' } })
  assert.deepEqual((await look(t, clean)).findings, [])
})

test('a file with a key that leaves git is an item as an old version: PuTTY, PEM, a key store, a binary key, master.key', NEEDS, async t => {
  const store = seed => Buffer.concat([Buffer.from([0x30, 0x82, 9, 0, 2, 1, 3, 0]), Buffer.from(made(900, seed))])
  const files = { 'deploy.ppk': putty('k'), 'server.key': privateKey(), 'release.p12': store('a'), 'der.key': store('b'), 'config/master.key': made(32, 'rails', HEX) }
  // Locked, a debug key, a sample, a binary file of another name: nothing now, and nothing as an old version.
  const quiet = { 'locked.ppk': putty('l', 'aes256-cbc'), 'debug.keystore': store('c'), 'logo.bin': store('d'), 'talk.key': Buffer.concat([store('e'), Buffer.alloc(70000)]), 'words.key': 'just some words\n' }
  const r = makeRepo(t), { env } = fakeHome(t)
  const write = all => { for (const [file, text] of Object.entries(all)) { fs.mkdirSync(path.dirname(path.join(r.dir, file)), { recursive: true }); fs.writeFileSync(path.join(r.dir, file), text) } }
  write({ ...files, ...quiet }); r.commit('all'); pushed(r, URL)
  const before = security(env, r), names = answer => answer.items.map(item => item.path).sort()
  assert.deepEqual([names(before), before.items.every(item => item.check === 'tracked-secrets')], [Object.keys(files).sort(), true])
  r.git('rm', '-q', '--cached', '-r', '.'); r.write('.gitignore', '*\n!.gitignore\n'); r.commit('out of git')
  const after = security(env, r)
  assert.deepEqual([names(after), after.items.every(item => item.check === 'leaks' && /^Old versions of /.test(item.text))], [Object.keys(files).sort(), true])
  for (const secret of [files['config/master.key'], made(44, 'k')]) noLeak(secret, before.stdout, after.stdout)
})

test('a key store that was changed: each old version is one value, of one version', NEEDS, async t => {
  const r = makeRepo(t)
  for (const seed of ['one', 'two']) { fs.writeFileSync(path.join(r.dir, 'a.jks'), Buffer.concat([Buffer.from([0xfe, 0xed, 0xfe, 0xed, 0, 0]), Buffer.from(made(500, seed))])); r.commit(seed) }
  r.git('rm', '-q', 'a.jks'); r.commit('gone')
  const { findings } = await look(t, r)
  assert.deepEqual(findings.map(f => [f.path, f.rule, f.values.map(v => [v.seen.versions, v.unsure])]), [['a.jks', 'key-file', [[1, false], [1, false]]]])
})

test('a key of PuTTY is known by its text in a file of any name', NEEDS, async t => {
  const { findings } = await look(t, makeRepo(t, { files: { 'keys/deploy.txt': putty('t'), 'keys/locked.txt': putty('u', 'aes256-cbc') } }))
  assert.deepEqual(findings.map(f => [f.path, f.rule, f.values[0].certainty]), [['keys/deploy.txt', 'private-key', 'certain']])
})

test('a token with dots that the rule of a provider took is no name in code, one that only its name points at may be', NEEDS, async t => {
  const vault = made(24, 'v').replace(/\d/g, 'k').replace(/^../, 'a4'), terraform = `${made(14, 'tf').replace(/\d/g, 'q')}.atlasv1.${made(67, 'tf').replace(/\d/g, 'z')}`
  const judged = (rule, value) => judgeHit({ rule, value, match: `token = "${value}"`, line: 1 }, { now: NOW }).length
  assert.deepEqual([judged('vault-service-token', `s.${vault}`), judged('hashicorp-tf-api-token', terraform)], [1, 1])
  assert.deepEqual([judged('generic-api-key', 'config.auth.tokenFromRequest'), judged('nuget-config-password', 'Acme.Internal.Feed2Password'), judged('curl-auth-header', 'config.auth.token2FromRequest')], [0, 0, 0])
  assert.equal(judgeValue('config.auth.tokenFromRequest', { name: 'token' }).certainty, 'skip')
  const text = `vault_token = "s.${vault}"\ntfe = "${terraform}"\n`
  const { findings } = await look(t, makeRepo(t, { files: { 'main.tf': text, '.env': `VAULT_TOKEN=s.${vault}\nTFE=${terraform}\n`, 'code.js': 'const token = config.auth.tokenFromRequest\n' } }))
  assert.deepEqual(['main.tf', '.env', 'code.js'].map(file => findings.filter(f => f.path === file || f.seen?.places?.some(p => p.path === file)).reduce((sum, f) => sum + f.count, 0)), [2, 2, 0])
})

test('default.key and default.json are in use, .env.defaults and the like are samples', () => {
  for (const file of ['ssl/default.key', 'default.pem', 'config/default.json', 'server-default.key', 'config.default.json', 'default.env', 'nginx/default', 'azure/template.json']) assert.ok(!isTestPath(file), file)
  for (const file of ['.env.default', '.env.defaults', 'settings.defaults', 'settings.template.json', 'example.key', 'config.sample.json', '.env.dist', '.env.template']) assert.ok(isTestPath(file), file)
})

test('the key in default.key and the password in default.json are items like any other', NEEDS, async t => {
  const r = makeRepo(t, { files: { 'ssl/default.key': privateKey(), 'config/default.json': `{\n  "dbPassword": "${password('d')}"\n}\n` } })
  const { items, collapsed } = security(fakeHome(t).env, r)
  assert.deepEqual([items.map(item => item.path).sort(), collapsed], [['config/default.json', 'ssl/default.key'], []])
})

test('a token in base64 on the last line of a text, and as the neighbour of a change', NEEDS, async t => {
  const dapi = seed => ['da', 'pi', made(32, seed, HEX)].join(''), last = `kind: x\nvalue ${b64(dapi('last'))}`
  const r = makeRepo(t, { files: { a: last, b: `${last.replace(b64(dapi('last')), b64(dapi('b')))}\n`, c: `kind: x\nvalue ${b64(dapi('c'))}\ny: 2\n`, d: `value ${b64(dapi('d'))}\n` } })
  assert.deepEqual((await look(t, r)).findings.map(f => [f.path, f.line, f.rule]).sort(), [['a', 2], ['b', 2], ['c', 2], ['d', 1]].map(x => [...x, 'databricks-api-token']))
})

test('a wrapped JWT is judged as the token in it, wherever it stands; two tokens are two values', NEEDS, async t => {
  const other = `${serviceJwt().slice(0, -43)}${made(43, 'other')}`, unpadded = text => b64(text).replace(/=+$/, '')
  const r = makeRepo(t, { files: { 'a.conf': `t: ${b64(serviceJwt())}`, 'b.conf': `t: ${b64(other)}\nx: 1\n`, 'c.conf': `t: ${unpadded(`${other.slice(0, -4)}abcd`)}\nnext\n` } })
  const { findings } = await look(t, r), hashes = findings.flatMap(f => f.values.map(v => v.hash))
  assert.deepEqual([findings.map(f => [f.path, f.rule, f.count]).sort(), new Set(hashes).size], [['a.conf', 'b.conf', 'c.conf'].map(file => [file, 'jwt-service-role', 1]), 3])
  // What follows on the next line is no part of it, also when nothing between the two says where it ends.
  const even = `${other}${'xy'.slice(0, (3 - other.length % 3) % 3)}`
  const plain = await look(t, makeRepo(t, { files: { a: `t = "${even}"\n`, b: `t: ${b64(even)}\n${b64('abc')}\n` } }))
  assert.equal(new Set(plain.findings.flatMap(f => f.values.map(v => v.hash))).size, 1, 'wrapped or not, one token')
})

test('a webhook of Teams is found, and two of them are two values', NEEDS, async t => {
  const { findings } = await look(t, makeRepo(t, { files: { 'a.yml': `url: ${teams(1)}\n`, 'b.yml': `url: ${teams(2)}\n` } }))
  assert.deepEqual([findings.map(f => [f.path, f.rule, f.values[0].seen.length]).sort(), new Set(findings.map(f => f.values[0].hash)).size], [['a.yml', 'b.yml'].map(file => [file, 'microsoft-teams-webhook', teams(1).length]), 2])
  assert.ok(findings.every(f => f.text.length < 300))
  for (const f of findings) noLeak(made(32, '1c', HEX), JSON.stringify(f))
})

test('an address at localhost whose options name another host is not of this machine', NEEDS, async t => {
  const pw = password('sql'), at = rest => scanString(`DATABASE_URL="postgresql://app:${pw}@${rest}"`).filter(hit => hit.kind === 'password-in-url').map(hit => hit.certainty)
  for (const rest of ['localhost/shop?host=/cloudsql/acme:europe-west1:main', 'localhost/shop?schema=a&host=%2Fcloudsql%2Facme%3Aeu%3Amain', 'localhost:5432/shop?host=db.acme.dev', '127.0.0.1/x?hostaddr=203.0.113.7&sslmode=require', 'localhost/x?socket=/cloudsql/acme:eu:main', 'localhost/x?host=localhost,db.acme.dev', 'localhost/x?host=${INSTANCE_UNIX_SOCKET}', 'localhost/x?host=$DB_HOST&a=b', 'localhost/x?host=${DB_HOST:-db.acme.dev}', 'localhost/x?host=${SOCK:-/cloudsql/acme:eu:main}']) assert.deepEqual(at(rest), ['look'], rest)
  for (const rest of ['localhost/shop', 'localhost/shop?host=localhost', 'localhost/shop?host=/var/run/postgresql', 'localhost/shop?host=%2Fvar%2Frun%2Fpostgresql', 'localhost/shop?host=localhost%3A5432', 'localhost/x?hostname=db.acme.dev', 'localhost/x?host=::1', 'localhost/x?host=[::1]', 'localhost/x?host=', 'localhost/x?sslmode=disable&host=127.0.0.1']) assert.deepEqual(at(rest), ['skip'], rest)
  const line = `DATABASE_URL="postgresql://app:${pw}@localhost/shop?host=/cloudsql/acme:europe-west1:main"\n`
  assert.deepEqual((await look(t, makeRepo(t, { files: { 'notes.txt': line, 'dev.txt': line.replace(/\?.*(?=")/, '').replace(pw, password('dev')) } }))).findings.map(f => f.path), ['notes.txt'])
})
