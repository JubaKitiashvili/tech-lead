// tests/doctor/config-env.test.mjs
// tracked-secrets: env files and key files that git tracks.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ENV_FILE } from '../../scripts/lib/doctor/checks/config-common.mjs'
import { anthropic, certainties, home, kinds, made, noLeak, password, privateKey, publicKey, serviceJwt, token } from './config-fixture.mjs'
import { makeRepo, pushed } from './fixture.mjs'
import { look as lookFor, next, none, one, URL } from './work-fixture.mjs'

const ID = 'tracked-secrets'
const look = (t, r, options) => lookFor(t, r, ID, options)

test('env by content: .env with a real key is found, .env.example with placeholders and .env with only references are clean', async t => {
  const r = makeRepo(t, { files: { '.env': `# settings\nPORT=3000\nGH=${token()}\nexport DB_PASSWORD="${password()}"\n`, '.env.example': 'GH=your-token-here\nDB_PASSWORD=changeme\nKEY=\n', 'app/.env': 'GH=$GH_TOKEN\nKEY=${KEY}\nAPI_TOKEN=op://vault/item/key\n', 'src/env.ts': `export const A_TOKEN = 1\n` } })
  const f = await one(t, r, ID)
  assert.deepEqual([f.path, f.line, kinds(f), certainties(f)], ['.env', 3, ['github-token', 'named-secret'], ['certain', 'look']])
  assert.match(f.text, /^'\.env' is in git and holds 1 secret \(github token GH, line 3\) and 1 value that looks like a secret \(value under a secret name DB_PASSWORD, line 4\)/)
  assert.match(next(f).text, /take \.env out of git, keep it on this Mac and add it to \.gitignore/)
  noLeak(password(), JSON.stringify(f))
})

test('a name alone needs eight characters; a commented key and an unquoted private key count', async t => {
  const r = makeRepo(t, { files: { '.env': `PASSWORD=a7Bk2\nMY_TOKEN=${made(7, 's')}\n` } })
  await none(t, r, ID)
  r.write('.env', `# OLD=${anthropic()}\nKEY=${privateKey()}\n`)
  assert.deepEqual(kinds(await one(t, r, ID)), ['anthropic-key', 'private-key'])
})

test('a staged key behind a blanked .env, and a file that is deleted here but still staged', async t => {
  const r = makeRepo(t, { files: { '.env': `KEY=${token()}\n`, 'a/.env': `KEY=${token('a')}\n` } })
  r.write('.env', 'KEY=\n')
  fs.rmSync(path.join(r.dir, 'a/.env'))
  assert.deepEqual((await look(t, r)).findings.map(f => f.path).sort(), ['.env', 'a/.env'])
  r.git('add', '-A')
  await none(t, r, ID)
})

test('only what git tracks: an ignored .env is where secrets belong', async t => {
  const r = makeRepo(t, { files: { '.gitignore': '.env\n' } })
  r.write('.env', `KEY=${token()}\n`)
  await none(t, r, ID)
})

test('key files: by content, key stores by name; certificates, public keys and debug.keystore are none', async t => {
  const CERT = ['-----BEGIN ', 'CERTIFICATE-----\n', made(64), '\n-----END ', 'CERTIFICATE-----\n'].join(''), store = Buffer.concat([Buffer.from([0xfe, 0xed, 0, 0]), Buffer.from(made(200))])
  const r = makeRepo(t, { files: {
    'id_rsa': privateKey(), 'id_deploy': privateKey().replace(/\n/g, '\r\n'), 'k/a.key': privateKey(), 'AuthKey.p8': privateKey(), 'cert.pem': CERT, 'pub.pem': publicKey(), 'id_rsa.pub': 'ssh-rsa AAAA x\n', 'id_card.ts': 'x\n',
    'both.pem': CERT + privateKey(), 'p.ppk': `PuTTY-User-Key-File-3: ssh-rsa\nEncryption: none\nPrivate-Lines: 1\n${made(64)}\n`, 'locked.ppk': 'PuTTY-User-Key-File-3: ssh-rsa\nEncryption: aes256-cbc\n',
    'release.keystore': store, 'x.p12': store, 'android/debug.keystore': store, 'truststore.jks': store, 'der.key': store, 'slides.key': Buffer.alloc(100000),
  } })
  const { findings, notChecked } = await look(t, r)
  assert.deepEqual(notChecked, [])
  assert.deepEqual(findings.map(f => [f.path, certainties(f)[0]]).sort(), [['AuthKey.p8', 'certain'], ['both.pem', 'certain'], ['der.key', 'look'], ['id_deploy', 'certain'], ['id_rsa', 'certain'], ['k/a.key', 'certain'], ['p.ppk', 'certain'], ['release.keystore', 'look'], ['x.p12', 'look']])
})

test('sample files and test folders: doubtful values and private keys collapse, a token of a provider stays an item', async t => {
  const r = makeRepo(t, { files: { '.env.example': `A=${token()}\nMY_PASSWORD=${password()}\n`, 'tests/a.pem': privateKey(), 'tests/b.pem': privateKey(), 'docs/prod.env': `K=${anthropic()}\n`, 'examples/.env': `X_SECRET=${password('x')}\n` } })
  const { findings, collapsed } = await look(t, r)
  assert.deepEqual(findings.map(f => [f.path, kinds(f)]).sort(), [['.env.example', ['github-token']], ['docs/prod.env', ['anthropic-key']]])
  assert.deepEqual(collapsed.map(line => line.count), [4])
  assert.match(next(findings.find(f => f.path === '.env.example')).text, /put a placeholder in place of the value in '\.env\.example'/)
})

test('exposure: pushed, not pushed, and pushed in an earlier version only', async t => {
  const r = makeRepo(t, { files: { '.env': `A=${token()}\n` } }), first = r.git('rev-parse', 'HEAD')
  assert.equal((await one(t, r, ID)).cls, 'convenient')
  r.write('.env', `A=${token()}\nB=2\n`)
  r.commit('two')
  pushed(r, URL, { commit: first })
  const f = await one(t, r, ID)
  assert.deepEqual([f.cls, f.values[0].on], ['important', ['example-org/demo']])
  assert.ok(!f.text.includes('no copy found'))
})

test('.env that is a tracked link is no gap, a binary or huge one is', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } })
  fs.symlinkSync('../shared/.env', path.join(r.dir, '.env'))
  r.commit('link')
  await none(t, r, ID)
  r.write('b/.env', Buffer.from([0, 1, 2]))
  r.write('c/.env', 'A=1\n'.repeat(300000))
  r.commit('more')
  assert.deepEqual((await look(t, r)).notChecked.map(n => n.reason), ['not-read', 'not-read'])
  const at = home(t), hostile = makeRepo(t, { files: { '.env': 'A="\n'.repeat(250000), 'x/.env': 'A_TOKEN=b\n'.repeat(100000) } }), begun = Date.now()
  await none(t, hostile, ID, { env: at.env })
  assert.ok(Date.now() - begun < 6000)
})

test('which files are env files', () => {
  for (const file of ['.env', 'a b/.env.local', '.env.production.local', '.envrc', 'prod.env', '.dev.vars', '.dev.vars.staging', '.env_old', '.env~', '.env.sh']) assert.ok(ENV_FILE.test(file), file)
  for (const file of ['.env.ts', '.env.d.ts', '.envoy', 'env', 'src/env.js', '.environment/x', '.env.json', 'a.env.ts', '.env/x']) assert.ok(!ENV_FILE.test(file), file)
})

test('a service-role JWT is certain whatever its name says', async t => {
  assert.deepEqual(certainties(await one(t, makeRepo(t, { files: { 'prod.env': `ANON=${serviceJwt()}\n` } }), ID)), ['certain'])
})
