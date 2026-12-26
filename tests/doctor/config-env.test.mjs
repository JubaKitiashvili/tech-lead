// tests/doctor/config-env.test.mjs
// tracked-secrets: env files and key files that git tracks.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ENV_FILE } from '../../scripts/lib/doctor/checks/config-common.mjs'
import { anthropic, certainties, home, kinds, made, noLeak, password, privateKey, publicKey, serviceJwt, token } from './config-fixture.mjs'
import { makeRepo, pushed } from './fixture.mjs'
import { noSlower, scanIn } from './scan-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { eachPlace, look as lookFor, next, none, one, URL } from './work-fixture.mjs'

const ID = 'tracked-secrets'
const look = (t, r, options) => lookFor(t, r, ID, options)

test('env by content: .env with a real key is found, .env.example with placeholders and .env with only references are clean', async t => {
  const r = makeRepo(t, { files: { '.env': `# settings\nPORT=3000\nGH=${token()}\nexport DB_PASSWORD="${password()}"\n`, '.env.example': 'GH=your-token-here\nDB_PASSWORD=changeme\nKEY=\n', 'app/.env': 'GH=$GH_TOKEN\nKEY=${KEY}\nAPI_TOKEN=op://vault/item/key\n', 'src/env.ts': `export const A_TOKEN = 1\n` } })
  const f = await one(t, r, ID)
  assert.deepEqual([f.path, f.line, kinds(f), certainties(f)], ['.env', 3, ['github-token', 'named-secret'], ['certain', 'look']])
  assert.match(f.text, /^'\.env' is in git and holds 1 secret \(github token GH, line 3\) and 1 value that looks like a secret \(value under a secret name DB_PASSWORD, line 4\)/)
  assert.match(next(f).text, /take \.env out of git, keep it on this computer and add it to \.gitignore/)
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
  assert.deepEqual(eachPlace(findings).map(f => [f.path, certainties(f)[0]]).sort(), [['AuthKey.p8', 'certain'], ['both.pem', 'certain'], ['der.key', 'look'], ['id_deploy', 'certain'], ['id_rsa', 'certain'], ['k/a.key', 'certain'], ['p.ppk', 'certain'], ['release.keystore', 'look'], ['x.p12', 'look']])
})

test('sample files and test folders: doubtful values and private keys collapse, a token of a provider stays an item', async t => {
  const r = makeRepo(t, { files: { '.env.example': `A=${token()}\nMY_PASSWORD=${password()}\n`, 'tests/a.pem': privateKey(), 'tests/b.pem': privateKey(), 'docs/prod.env': `K=${anthropic()}\n`, 'examples/.env': `X_SECRET=${password('x')}\n` } })
  const { findings, collapsed } = await look(t, r)
  assert.deepEqual(findings.map(f => [f.path, kinds(f)]).sort(), [['.env.example', ['github-token']], ['docs/prod.env', ['anthropic-key']]])
  assert.deepEqual(collapsed.map(line => line.count), [4])
  assert.match(next(findings.find(f => f.path === '.env.example')).text, /put a placeholder in place of the value in '\.env\.example'/)
})

test('two files whose names differ only by a space at the end', async t => {
  const r = makeRepo(t, { files: { '.env.a': `A=${token('a')}\n`, '.env.a ': `A=${token('b')}\n`, "'.env.a'": 'x' } })
  assert.deepEqual((await look(t, r)).findings.map(f => f.values[0].seen.kind), ['github-token', 'github-token'])
})

test('an assignment that is commented out counts like the one without the sign; words and placeholders do not', async t => {
  const r = makeRepo(t, { files: { '.env': `A=1\n# DB_PASSWORD=${password('c')}\n  #export WEATHER_KEY=${made(32, 'c', '0123456789abcdef')}\n# Set API_KEY=${password('w')} here\n# API_KEY=your-api-key\n#A_TOKEN=\n` } })
  const f = await one(t, r, ID)
  assert.deepEqual(f.values.map(v => [v.seen.name, v.seen.line]).sort(), [['DB_PASSWORD', 2], ['WEATHER_KEY', 3]])
})

test("a raw key in a .key file, as Rails' master.key, is a doubtful value; words and a list are none", async t => {
  const hex = made(32, 'rails', '0123456789abcdef')
  const r = makeRepo(t, { files: { 'config/master.key': hex, 'config/credentials/production.key': `${hex}1\n`, 'x/server.key': `${made(43, 'raw')}=\n`, 'i18n.key': 'home.title\n', 'notes.key': 'one two three four five six seven\n', 'empty.key': '' } })
  assert.deepEqual((await look(t, r)).findings.map(f => [f.path, certainties(f)]).sort(), [['config/credentials/production.key', ['look']], ['config/master.key', ['look']], ['x/server.key', ['look']]])
})

test('live env files are no test data because of their folder', async t => {
  const r = makeRepo(t, { files: { 'apps/docs/package.json': '{}', 'apps/docs/.env': `X_SECRET=${password('d')}\n`, 'examples/web/.env.local': `X_SECRET=${password('e')}\n`, 'examples/web/.env.example': `X_SECRET=${password('s')}\n` } })
  const { findings, collapsed } = await look(t, r)
  assert.deepEqual([findings.map(f => f.path).sort(), collapsed.length], [['apps/docs/.env', 'examples/web/.env.local'], 1])
})

test('what git could not say about the remote is unknown, never "no copy outside this computer"', async t => {
  const r = makeRepo(t, { files: { '.env': `A=${token()}\n` } })
  pushed(r, URL, { commit: r.git('commit-tree', r.git('hash-object', '-t', 'tree', '-w', '/dev/null'), '-m', 'other') })
  let closed
  const run = async front => {
    const { ctx } = await scanIn(r.dir, home(t).env, {})
    const { done, partial, notChecked } = await CHECKS.find(c => c.id === ID).run({ ...ctx, repo: { ...ctx.repo, git: (args, options) => front(args, () => ctx.repo.git(args, options), options) } })
    closed = [done.length > 0, notChecked.length]
    return [...done, ...partial].flatMap(x => x.findings)[0].values[0].unsure
  }
  assert.equal(await run((args, git) => git()), false)
  assert.deepEqual(closed, [true, 0])
  assert.equal(await run((args, git) => { if (args[0] === 'cat-file') throw Object.assign(new Error(), { code: 128 }); return git() }), true)
  assert.deepEqual(closed, [false, 1])
  // More branches than are looked at.
  assert.equal(await run(async (args, git) => (args[0] === 'for-each-ref' ? Array(300).fill('refs/remotes/origin/main').join('\n') : git())), true)
  // More names than are asked for in one go: 140 files at 299 tips.
  for (let i = 0; i < 139; i++) r.write(`z${i}/.env`, `A=${token()}\n`)
  r.commit('many')
  const withTips = n => run(async (args, git, options) => {
    if (args[0] === 'for-each-ref') return Array.from({ length: n }, (_, i) => `tip${i}`).join('\n')
    return args[0] === 'cat-file' ? options.input.replace(/(?=\n)/g, ' missing').trimEnd() : git()
  })
  assert.deepEqual([await withTips(299), await withTips(100)], [true, false])
  // An older version that is too much for one answer.
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  r.write('.env', `A=${token('later')}\n`)
  r.commit('later')
  const isSizes = args => args[1] === '--batch-check=%(objectname) %(objectsize)'
  assert.equal(await run(async (args, git) => (isSizes(args) ? (await git()).replace(/\d+$/gm, '99999999') : git())), true)
  assert.equal(await run((args, git) => git()), false)
})

test('an env file that cannot be read is named once, and a tracked one with a shipped key is one item', async t => {
  const name = ['NEXT', 'PUBLIC', 'OPENAI', 'API', 'KEY'].join('_')
  const r = makeRepo(t, { files: { 'package.json': '{}', '.env': Buffer.from([65, 0, 1]), '.env.production': `${name}=${anthropic()}\nDB_PASSWORD=${password()}\n`, 'a.ts': `f(process.env.${name})\n` } })
  const { findings, notChecked } = await lookFor(t, r, [ID, 'public-names'])
  assert.deepEqual([notChecked.length, findings.map(f => [f.path, f.cls, f.count])], [1, [['.env.production', 'urgent', 2]]])
  assert.match(findings[0].text, /1 of them ships with the app/)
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
})

test('a hostile .env file is read in time', async t => {
  const hostile = ['A="\n'.repeat(250000), 'A_TOKEN=b\n'.repeat(100000)]
  await noSlower(hostile, hostile.map(text => `# ${'a'.repeat(98)}\n`.repeat(text.length / 101)), async ([one, two]) => {
    const r = makeRepo(t, { files: { '.env': one, 'x/.env': two } }), at = home(t)
    return () => none(t, r, ID, { env: at.env })
  })
})

test('which files are env files', () => {
  for (const file of ['.env', 'a b/.env.local', '.env.production.local', '.envrc', 'prod.env', '.dev.vars', '.dev.vars.staging', '.env_old', '.env~', '.env.sh']) assert.ok(ENV_FILE.test(file), file)
  for (const file of ['.env.ts', '.env.d.ts', '.envoy', 'env', 'src/env.js', '.environment/x', '.env.json', 'a.env.ts', '.env/x']) assert.ok(!ENV_FILE.test(file), file)
})

test('a service-role JWT is certain whatever its name says', async t => {
  assert.deepEqual(certainties(await one(t, makeRepo(t, { files: { 'prod.env': `ANON=${serviceJwt()}\n` } }), ID)), ['certain'])
})
