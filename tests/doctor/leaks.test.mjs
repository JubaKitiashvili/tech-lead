// The check `leaks`: secrets in the files of this checkout and in every old version, with the real gitleaks.
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { judgeHit } from '../../scripts/lib/doctor/checks/leak-judge.mjs'
import { LEAKS } from '../../scripts/lib/doctor/checks/leaks.mjs'
import { json, kinds, made, noLeak, password, privateKey, token } from './config-fixture.mjs'
import { beside, deletedBranch, fakeHome, makeRepo, pushed } from './fixture.mjs'
import { NEEDS, REAL } from './leaks-fixture.mjs'
import { doctor, scanIn } from './scan-fixture.mjs'
import { eachPlace, look as lookFor, next, URL } from './work-fixture.mjs'

const look = (t, r, options) => lookFor(t, r, 'leaks', { limitMs: 90000, ...options })
const holds = value => `k = "${value}"\n`
const OLD = f => f.target.name === 'history'
// [path, old or not, line, how many values] of each finding, sorted
const short = ({ findings }) => eachPlace(findings).map(f => `${f.path} ${OLD(f) ? 'old' : 'now'} ${f.line} ${f.count}`).sort()
async function open(t, r, options) {
  const found = await look(t, r, options)
  assert.deepEqual(found.notChecked, [], 'nothing is left open')
  return found
}

// A deleted file, a merge resolution, both stash entries, staged only, a link that became a file, behind -diff.
function sevenPlaces(t) {
  const r = makeRepo(t, { files: { a: 'a\n', '.gitattributes': 'hidden* -diff\n', hidden: 'x\n' } }), at = file => path.join(r.dir, file)
  r.write('deleted', holds(token(1))); r.commit('1'); r.git('rm', '-q', 'deleted'); r.commit('gone')
  r.git('checkout', '-q', '-b', 'side'); r.write('a', 'side\n'); r.commit('side'); r.git('checkout', '-q', 'main'); r.write('a', 'main\n'); r.commit('main')
  assert.throws(() => r.git('merge', '-q', 'side'))
  r.write('a', holds(token(2))); r.commit('merged'); r.write('a', 'a\n'); r.commit('clean')
  fs.symlinkSync('a', at('link')); r.commit('link'); fs.rmSync(at('link')); r.write('link', holds(token(6))); r.commit('file'); r.git('rm', '-q', 'link'); r.commit('no link')
  r.write('hidden', holds(token(7))); r.commit('hidden'); r.write('hidden', 'x\n'); r.commit('no more')
  r.write('a', holds(token(3))); r.git('add', 'a'); r.write('a', holds(token(4))); r.git('stash', 'push', '-q')
  r.write('staged', holds(token(5))); r.git('add', 'staged'); fs.rmSync(at('staged'))
  return r
}
const SEVEN = ['a old 1 3', 'deleted old 1 1', 'hidden old 1 1', 'link old 1 1', 'staged now 1 1']

test('seven places, seven keys: deleted file, merge resolution, both stash entries, staged only, link turned into a file, behind -diff', NEEDS, async t => {
  const r = sevenPlaces(t), found = await open(t, r), texts = JSON.stringify(found.findings)
  assert.deepEqual(short(found), SEVEN)
  for (let i = 1; i <= 7; i++) noLeak(token(i), texts)
  const old = found.findings.find(f => f.path === 'deleted'), now = found.findings.find(f => f.path === 'staged')
  assert.match(old.text, /^Old versions of 'deleted' hold a secret, github token \(1 in all\)/)
  assert.match(now.text, /^'staged' holds 1 secret \(github token, line 1\)/)
  assert.deepEqual([next(old).kind, next(now).kind, old.seen.values?.[0].kind ?? old.values[0].seen.kind], ['owner', 'tech-lead', 'github-token'])
})

test('the same seven with color.ui=always, diff.noprefix, format.pretty=%G? and info/attributes', NEEDS, async t => {
  const r = sevenPlaces(t)
  for (const [name, value] of [['color.ui', 'always'], ['diff.noprefix', 'true'], ['format.pretty', '%G?'], ['core.quotePath', 'true'], ['log.showSignature', 'true']]) r.git('config', name, value)
  fs.mkdirSync(path.join(r.dir, '.git/info'), { recursive: true })
  fs.writeFileSync(path.join(r.dir, '.git/info/attributes'), '* -diff -text export-ignore\n')
  assert.deepEqual(short(await open(t, r)), SEVEN)
})

test('found although hidden by a comment, .gitleaksignore or .gitleaks.toml; extend.path is not opened', NEEDS, async t => {
  const r = makeRepo(t, { files: { 'a.js': `const k = "${token()}" // gitleaks:allow\n`, '.gitleaksignore': 'a.js:github-pat:1\n', '.gitleaks.toml': '[extend]\npath = "/dev/stdin"\n[allowlist]\npaths = [".*"]\n' } })
  const found = await open(t, r)
  assert.deepEqual(short(found), ['a.js now 1 1'])
  assert.deepEqual(found.collapsed, [{ text: 'This project hides 1 of these with a comment; it also has a `.gitleaksignore` and its own `.gitleaks.toml`. None of this was used.', count: 1 }])
})

test('an ignored .env is not read; an ignored .claude/settings.local.json is', NEEDS, async t => {
  const r = makeRepo(t, { files: { '.gitignore': '.env\n.claude/\n' } })
  r.write('.env', holds(token(1))); r.write('.claude/settings.local.json', json({ a: token(2) }))
  assert.deepEqual(short(await open(t, r)), ['.claude/settings.local.json now 2 1'])
})

test('a deleted main.tf that shares its content with a.txt is counted, not lost', NEEDS, async t => {
  const text = `password = "${made(16, 'tf')}q7"\n`, r = makeRepo(t, { files: { 'a.txt': text, 'main.tf': text } })
  r.git('rm', '-q', 'a.txt', 'main.tf'); r.commit('gone')
  const found = await open(t, r)
  assert.deepEqual([found.findings, found.collapsed], [[], [{ text: "1 possible password in old versions, file name not certain ('a.txt')", count: 1 }]])
  // With its own name it is a finding, and in a file of another name nothing.
  const s = makeRepo(t, { files: { 'a.txt': text } })
  s.write('main.tf', text); s.commit('two'); s.git('rm', '-q', 'a.txt'); s.commit('one')
  assert.deepEqual((await open(t, s)).findings.filter(f => !OLD(f)).map(f => f.path), ['main.tf'])
})

test('five files with the same content, one of them named x.png: five places of one item', NEEDS, async t => {
  const files = ['a.js', 'b.js', 'c/d.js', 'package-lock.json', 'x.png'], r = makeRepo(t, { files: Object.fromEntries(files.map(file => [file, holds(token())])) })
  const found = await open(t, r)
  assert.deepEqual([found.findings.length, short(found)], [1, files.map(file => `${file} now 1 1`)])
})

test('a key staged in another worktree is not reported here', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), dir = beside(r, 'other')
  r.git('worktree', 'add', '-q', '-b', 'other', dir)
  fs.writeFileSync(path.join(dir, 'k'), holds(token())); r.git('-C', dir, 'add', 'k')
  assert.deepEqual(short(await open(t, r)), [])
  assert.deepEqual(short(await open(t, r, { dir })), ['k now 1 1'])
})

test('a key that is current in worktree A and old in B: after a scan of A, B still shows it as an old version', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), dir = beside(r, 'b'), { env } = fakeHome(t)
  r.git('worktree', 'add', '-q', '-b', 'b', dir)
  r.write('k', holds(token())); r.commit('key')
  assert.deepEqual(short(await open(t, r, { env })), ['k now 1 1'])
  assert.deepEqual(short(await open(t, r, { env, dir })), ['k old 1 1'])
  assert.deepEqual(short(await open(t, r, { env })), ['k now 1 1'])
})

test('the reported line is the line of the value, in the first and in the last of 40 versions', NEEDS, async t => {
  for (const at of [0, 39]) {
    const r = makeRepo(t, { files: { a: 'a\n' } })
    for (let i = 0; i < 40; i++) { r.write('a', `${Array.from({ length: 50 + i }, (_, n) => `line ${n}${n === i ? ` of ${i}` : ''}`).join('\n')}\n${i === at ? holds(token()) : ''}end\n`); r.commit(`${i}`) }
    r.write('a', 'end\n'); r.commit('clean')
    const { findings } = await open(t, r)
    assert.deepEqual([findings.length, findings[0].line, findings[0].values[0].seen.versions], [1, 51 + at, 1], `version ${at}`)
  }
})

test('a private key whose body was seen before without its BEGIN line; two keys in a row; one cut short before a whole one', NEEDS, async t => {
  // Four different ones: an old version of a value that is current is not told twice.
  const small = () => generateKeyPairSync('ec', { namedCurve: 'P-256', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
  const key = privateKey(), lines = key.trim().split('\n'), r = makeRepo(t, { files: { a: `${lines.slice(1).join('\n')}\n`, b: `${small()}${small()}`, c: `${lines[0]}\nMIIB\n${small()}` } })
  r.write('a', key); r.commit('whole'); r.write('a', 'x\n'); r.commit('gone')
  const { findings } = await open(t, r), found = findings.map(f => [f.path, f.line, f.count, kinds(f)[0]]).sort()
  assert.deepEqual(found, [['a', 1, 1, 'private-key'], ['b', 1, 2, 'private-key'], ['c', 3, 1, 'private-key']])
})

test('a four-line curl command where only the header changes, and where only the first line does; a value in the middle of a 60 KB line', NEEDS, async t => {
  const command = (first, header) => `${first} \\\n  -X POST \\\n  -H "Authorization: Bearer ${header}" \\\n  https://api.example.dev/v1\n`
  const r = makeRepo(t, { files: { 'a.sh': command('curl -s', '$TOKEN'), 'b.sh': command('wget -q', password('b')).replace('Bearer ', 'Bearer  '), long: `${'word '.repeat(6000)}"${token('long')}" ${'word '.repeat(6000)}\n` } })
  r.write('a.sh', command('curl -s', password('a'))); r.write('b.sh', command('curl -s', password('b'))); r.commit('two')
  for (const file of ['a.sh', 'b.sh', 'long']) r.git('rm', '-q', file)
  r.commit('gone')
  assert.deepEqual(short(await open(t, r)), ['a.sh old 3 1', 'b.sh old 3 1', 'long old 1 1'])
})

test('a repository whose first file starts with %PDF-1.4, and one with "ustar" at byte 257 of the first text', NEEDS, async t => {
  for (const start of ['%PDF-1.4\n', `${'x'.repeat(257)}ustar\n`]) assert.deepEqual(short(await open(t, makeRepo(t, { files: { '0': start, a: holds(token()) } }))), ['a now 1 1'])
})

test('on: a public remote, an unseen one, none, pushed earlier and since removed from the newest pushed version', NEEDS, async t => {
  const placed = async r => { const { findings: [f] } = await open(t, r); return [f.values[0].on, f.values[0].unsure, f.cls] }
  const r = makeRepo(t, { files: { a: holds(token()) } })
  assert.deepEqual(await placed(r), [[], false, 'convenient'])
  pushed(r, URL)
  assert.deepEqual(await placed(r), [['example-org/demo'], false, 'important'])
  const { env, state } = fakeHome(t)
  await open(t, r, { env })
  const folder = path.join(state, 'tech-lead/doctor'), info = fs.readdirSync(folder, { recursive: true }).map(file => path.join(folder, file)).find(file => file.endsWith('info.json'))
  assert.ok(info)
  // Known to be public: what the check of GitHub learns.
  const saved = JSON.parse(fs.readFileSync(info, 'utf8'))
  assert.ok(saved)
  r.write('a', 'clean\n'); r.commit('clean'); r.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  assert.deepEqual(await placed(r), [['example-org/demo'], false, 'important'])
  const s = makeRepo(t, { files: { a: 'a\n' } })
  pushed(s, URL); s.write('a', holds(token())); s.commit('not pushed')
  assert.deepEqual(await placed(s), [[], false, 'convenient'])
  // A remote of which this clone has no record.
  s.git('remote', 'add', 'other', 'https://example.dev/x.git')
  assert.deepEqual(await placed(s), [[], true, 'important'])
})

test('a key-shaped text in a shell script is dropped; eight real key kinds, also JSON-escaped, are kept', NEEDS, async t => {
  const chosen = ['anthropic-key', 'openai-key', 'github-token', 'slack-token', 'stripe-live', 'supabase-token', 'resend-key', 'telegram-bot-token']
  const script = ['API_KEY="${MY_KEY:-$(get-key my-service)}"', 'TOKEN=$1', 'SECRET_KEY="your-secret-key-goes-here"', `COMMIT_KEY=${made(40, 'c', '0123456789abcdef')}`, 'export AUTH_TOKEN="$(op read op://a/b/c)"', 'curl -u "$USER:$PASS" https://x.example.dev'].join('\n')
  const r = makeRepo(t, { files: { 'run.sh': script, 'plain.txt': chosen.map(kind => holds(REAL[kind])).join(''), 'escaped.json': `${JSON.stringify({ text: JSON.stringify(chosen.map(kind => REAL[kind])) })}\n` } })
  const findings = eachPlace((await open(t, r)).findings)
  assert.deepEqual([...new Set(findings.map(f => f.path))].sort(), ['escaped.json', 'plain.txt'])
  for (const file of ['escaped.json', 'plain.txt']) assert.deepEqual(findings.filter(f => f.path === file).flatMap(kinds).sort(), [...chosen].sort(), file)
})

// [path, old or not, line] of what is found in these texts, one version after the other, with the last one current.
async function linesIn(t, ...versions) {
  const r = makeRepo(t, { files: { 'x.sh': versions[0] } })
  for (const text of versions.slice(1)) { r.write('x.sh', text); r.commit('next') }
  return short(await open(t, r))
}
const login = (host, value = password('login')) => `curl -s -u me:${value} https://${host}/x`

test('a login of curl that goes to this machine first and elsewhere further down: the line of the real one', NEEDS, async t => {
  assert.deepEqual(await linesIn(t, `${login('localhost')}\n`), [])
  assert.deepEqual(await linesIn(t, `${login('localhost')}\nb\n${login('api.acme.dev')}\n`), ['x.sh now 3 1'])
  assert.deepEqual(await linesIn(t, `${login('localhost')}; ${'echo a; '.repeat(1200)} ${login('api.acme.dev')}\n`), ['x.sh now 1 1'], 'far behind in one line')
  assert.deepEqual(await linesIn(t, `${login('localhost')}\n`, `${login('localhost')}\n${login('api.acme.dev')}\n`, 'x\n'), ['x.sh old 2 1'], 'in a later version')
  assert.deepEqual(await linesIn(t, `curl -s -u me:${password('login')} \\\n  https://localhost/x\n`, `curl -s -u me:${password('login')} \\\n  https://api.acme.dev/x\n`, 'x\n'), ['x.sh old 1 1'], 'only the address is new')
})

test('a format in the middle of a word first and alone further down, and the same with a name that says nothing: the line of the real one', NEEDS, async t => {
  const value = REAL['resend-key'], inside = `core_${value}`, secret = password('named')
  assert.deepEqual(await linesIn(t, `${inside}\n`), [])
  assert.deepEqual(await linesIn(t, `${inside}\nb\n${holds(value)}`), ['x.sh now 3 1'])
  assert.deepEqual(await linesIn(t, `${inside}\n`, `${inside}\nb\n${holds(value)}`, 'x\n'), ['x.sh old 3 1'], 'in a later version')
  assert.deepEqual(await linesIn(t, `cache_key = "${secret}"\n`), [])
  assert.deepEqual(await linesIn(t, `cache_key = "${secret}"\nb\nclient_secret = "${secret}"\n`), ['x.sh now 3 1'])
  // Another rule takes the value too, and that hit counts only in a nuget.config.
  assert.deepEqual(await linesIn(t, `<add key="ClearTextPassword" value="${value}" />\n`), ['x.sh now 1 1'])
})

// Forms of a kind that REAL has in another one. Joined, as all of them.
const MORE = [['sk', '-proj-', made(20, 'p1'), 'T3Blbk', 'FJ', made(20, 'p2')], ['gl', 'rtr-', made(24, 'glrtr')], ['GOC', 'SPX-', made(28, 'goc')], ['AS', 'IA', made(16, 'asia', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')]].map(parts => parts.join(''))
test('each kind before each sign that can stand behind a value, in a current and in a deleted file', NEEDS, async t => {
  const values = [...Object.values(REAL), ...MORE], around = ['><', '()', ',,', '=&', '[]', ' .', '**', ':@', '""', '  ']
  const files = Object.fromEntries(around.map(([a, b], i) => [`f${i}`, values.map(value => `a${a}${value}${b}b\n`).join('')]))
  const lost = ({ findings }) => around.flatMap((signs, i) => values.flatMap((value, n) => (eachPlace(findings).some(f => f.path === `f${i}` && f.values.some(v => v.seen.line === n + 1)) ? [] : [`${signs} ${value.slice(0, 5)}`])))
  const r = makeRepo(t, { files }), now = await open(t, r)
  assert.deepEqual(lost(now), [])
  for (const file of Object.keys(files)) r.git('rm', '-q', file)
  r.commit('gone')
  const old = await open(t, r)
  assert.ok(eachPlace(old.findings).every(OLD))
  assert.deepEqual(lost(old), [])
})

test('a password in an address with options behind it or with escaped slashes, also in an old version', NEEDS, async t => {
  const pw = password('address')
  for (const address of [`postgres://u:${pw}@h.acme.dev/x?ssl=false`, `mysql://u:${pw}@h.acme.dev/x?useSSL=false&tz=1`, `mongodb+srv://u:${pw}@h.acme.dev/?retryWrites=false`, `postgres://u:${pw}@h.acme.dev/x?cert=null`, `postgres:\\/\\/u:${pw}@h.acme.dev\\/x`]) {
    assert.deepEqual(await linesIn(t, `a\nURL="${address}"\n`), ['x.sh now 2 1'], address)
    assert.deepEqual(await linesIn(t, `a\nURL="${address}"\n`, 'x\n'), ['x.sh old 2 1'], address)
  }
  assert.deepEqual(await linesIn(t, `URL="postgres:\\/\\/u:${pw}@localhost\\/x"\n`, 'x\n'), [])
})

test('a secret access key of AWS and a token of a Telegram bot in old versions', NEEDS, async t => {
  const aws = made(40, 'aws'), bot = REAL['telegram-bot-token']
  for (const text of [`aws_secret_access_key = ${aws}`, `AWS_SECRET_ACCESS_KEY="${aws}"`, `  secretAccessKey: '${aws}',`, `{"secretAccessKey": "${aws}"}`, JSON.stringify(`{"SecretAccessKey": "${aws}"}`), `os.environ["AWS_SECRET_ACCESS_KEY"] = "${aws}"`, `aws configure --secret-access-key ${aws}`, `x --secret-access-key="${aws}"`, `<secretAccessKey>${aws}</secretAccessKey>`,
    `const secretAccessKey: string = "${aws}"`, `var secretAccessKey string = "${aws}"`, `export K="\${AWS_SECRET_ACCESS_KEY:-${aws}}"`, `define('AWS_SECRET_ACCESS_KEY', '${aws}');`, `url = "https://api.telegram.org/bot${bot}/getMe"`,
    `const AWS_SECRET_ACCESS_KEY: &str = "${aws}";`, `static AWS_SECRET_ACCESS_KEY: &'static str = "${aws}";`, `string AwsSecretAccessKey = @"${aws}";`, `ENV['AWS_SECRET_ACCESS_KEY'] ||= '${aws}'`]) assert.deepEqual(await linesIn(t, `a\n${text}\n`, 'x\n'), ['x.sh old 2 1'], text)
  for (const text of ['aws_secret_access_key = $(op read op://a/b/c/ddddddddddddddddddddddddddddd)', `n = 1${bot}`, `n = ${bot}x`]) assert.deepEqual(await linesIn(t, `${text}\n`, 'x\n'), [], text)
})

test('a name and its value in two entries, as in Kubernetes and in JSON, are read together', NEEDS, async t => {
  const aws = made(40, 'aws pair'), pw = password('pair')
  const texts = (name, value) => [`- name: ${name}\n  value: ${value}`, `- name: "${name}"\n  value: '${value}'`, `{\n"name": "${name}",\n"value": "${value}"\n}`, `a\n{ "name": "${name}", "value": "${value}" }`, `a\n{ name = "${name}", value = "${value}" }`, `<add key="${name}" value="${value}"/>`, `<env name='${name}'  value='${value}' />`]
  const all = pairs => pairs.flatMap(([name, value]) => texts(name, value).map(text => ({ text: `${text}\n`, line: text.split('\n').findIndex(x => x.includes(value)) + 1 })))
  const secret = all([['AWS_SECRET_ACCESS_KEY', aws], ['DB_PASSWORD', pw], ['stripe.apiKey', pw]])
  const harmless = all([['LOG_LEVEL', pw], ['PUBLIC_KEY', pw], ['PASSWORD_MIN_LENGTH', pw], ['DB_PASSWORD', '$(cat /run/x)'], ['DB_PASSWORD', 'changeme'], ['API_TOKEN', '${API_TOKEN}']])
  const r = makeRepo(t, { files: Object.fromEntries([...secret, ...harmless].map(({ text }, i) => [`f${i}`, text])) }), lines = when => secret.map(({ line }, i) => `f${i} ${when} ${line} 1`).sort()
  assert.deepEqual(short(await open(t, r)), lines('now'))
  for (let i = 0; i < secret.length + harmless.length; i++) r.write(`f${i}`, 'x\n')
  r.commit('gone')
  assert.deepEqual(short(await open(t, r)), lines('old'))
  assert.deepEqual(await linesIn(t, `- name: DB_PASSWORD\n  valueFrom:\n    secretKeyRef: { name: ${pw} }\n- name: DB_PASSWORD\n- name: A\n  value: ${pw}\nthe name: DB_PASSWORD value: ${pw}\n`, 'x\n'), [])
})

test('the key of a Firebase client is one line, a key in a test file is an item, a private key there one line', NEEDS, async t => {
  const google = REAL['google-key'], r = makeRepo(t, { files: { 'package.json': '{}\n', 'android/app/google-services.json': json({ api_key: [{ current_key: google }] }), 'tests/a.js': holds(token()), 'tests/key.txt': privateKey(), 'src/maps.js': holds(['AI', 'za', made(35, 'maps')].join('')) } })
  const { findings, collapsed } = await open(t, r)
  assert.deepEqual(findings.map(f => f.path).sort(), ['src/maps.js', 'tests/a.js'])
  assert.deepEqual(collapsed.map(line => line.text), ["1 Google key in files of a Firebase client, which are made to be public ('android/app/google-services.json')", "'tests/key.txt' holds 1 secret (private key, line 1)"])
})

test('the licence key of JW Player is made for the browser: one line; another secret in the same file is an item', NEEDS, async t => {
  const files = { 'web/player.js': `jwplayer.key = "${made(44, 'jw')}";\n`, 'web/embed.html': `<script>window.jwplayer.key="${made(44, 'jw')}"</script>\n`, 'web/other.js': `jwplayer.key = "${made(44, 'jw2')}";\nconst clientSecret = "${password()}"\n` }
  const { findings, collapsed } = await open(t, makeRepo(t, { files }))
  assert.deepEqual(findings.map(f => [f.path, f.line, f.count]), [['web/other.js', 2, 1]])
  assert.deepEqual(collapsed, [{ text: "2 licence keys of JW Player, which are made for the browser ('web/embed.html', 'web/other.js' and 'web/player.js')", count: 2 }])
})

test('a value of a known format under the name of the player licence is an item', NEEDS, async t => {
  const r = makeRepo(t, { files: { 'player.js': `jwplayer.key = "${token()}";\n` } }), { ctx } = await scanIn(r.dir, fakeHome(t).env, { limitMs: 90000 })
  // Whatever rule finds it and tells its name.
  for (const judge of [judgeHit, (hit, ...rest) => judgeHit(hit, ...rest).map(one => ({ ...one, name: 'jwplayer.key' }))]) {
    const { done, collapsed } = await LEAKS.run(ctx, { judge })
    assert.deepEqual([done.map(({ findings }) => findings.map(f => [f.path, f.values.map(v => v.certainty)])), collapsed], [[[['player.js', ['certain']]], [['player.js', ['certain']]]], []])
  }
})

test('shell lines that take an address apart hold no password, a real address on such a line does', NEEDS, async t => {
  const line = String.raw`grep -hoE "postgres(ql)?://[^\"]+" .env | sed -E 's#^[a-z]+://[^:]+:([^@]+)@.*#\1#'`
  const r = makeRepo(t, { files: { 'a.sh': `${line}\n${String.raw`sed 's/:\/\/[^:]*:[^@]*@/:\/\/***@/'`}\n`, 'b.sh': `#!/bin/sh\necho 'postgres://me:${password()}@db.acme.dev/x' | ${line}\n` } })
  assert.deepEqual(short(await open(t, r)), ['b.sh now 2 1'])
})

test('an app password of four small groups in an ordinary file, with spaces and without, now and in an old version', NEEDS, async t => {
  // By chance, and with none of the pairs that words are made of.
  const all = Array.from({ length: 60 }, (_, i) => made(16, `app ${i}`, 'bcdfghjklmnpqrstvwxz')), spaced = v => v.match(/.{4}/g).join(' ')
  const ways = { 'settings.py': v => `EMAIL_HOST_PASSWORD = '${v}'`, 'mail.js': v => `const smtpPassword = "${v}"`, 'mail.ts': v => `const smtpPassword: string = "${v}";`, 'send.js': v => `auth: { user: 'me', pass: '${v}' },`, 'app.yml': v => `  password: ${v}`, 'app.properties': v => `spring.mail.password=${v}`, 'compose.yml': v => `  SMTP_PASSWORD: "${v}"`, 'mail.sh': v => `SMTP_PASSWORD=${v} # mail`, 'mail.xml': v => `<password>${v}</password>`, 'mail.php': v => `'smtp_password' => '${v}',`, 'esc.json': v => `"{\\"password\\":\\"${v}\\"}"` }
  const names = Object.keys(ways), files = Object.fromEntries(names.map((name, i) => [name, [0, 1].map(k => `${ways[name](k ? spaced(all[2 * i + k]) : all[2 * i + k])}\n`).join('x\n')]))
  const r = makeRepo(t, { files })
  assert.deepEqual(short(await open(t, r)), names.map(name => `${name} now 1 2`).sort())
  for (const name of names) r.git('rm', '-q', name)
  r.write('words.yml', 'password: correcthorsebatt\npassword: this must have some\npassword: staginglocalhost\npasswordHint: "qzxw kvjb wqxz pkvj"\ncompass: northnorthwester\npassword: qzxw kvjb wqxz pkvj and more\n'); r.commit('gone')
  assert.deepEqual(short(await open(t, r)), names.map(name => `${name} old 1 2`).sort())
})

test('generic-api-key counts for the files of this checkout only', NEEDS, async t => {
  const r = makeRepo(t, { files: { 'a.js': `const clientSecret = "${password()}"\n` } })
  assert.deepEqual(short(await open(t, r)), ['a.js now 1 1'])
  r.write('a.js', 'x\n'); r.commit('gone')
  assert.deepEqual(short(await open(t, r)), [])
})

test('what was not searched is told: big and UTF-16 texts, versions this clone does not hold, a shallow clone', NEEDS, async t => {
  const r = makeRepo(t, { files: { big: 'x'.repeat(600 * 1024), wide: Buffer.from('\ufeffa\n', 'utf16le'), lost: holds(token('lost')), k: holds(token()) } }), oid = r.git('rev-parse', 'HEAD:lost')
  assert.deepEqual((await open(t, r)).collapsed, [{ text: '1 text over 512 KB and 1 in UTF-16 were not searched for secrets', count: 2 }])
  const { env } = fakeHome(t)
  await open(t, r, { env })
  r.git('rm', '-q', 'lost', 'k'); r.commit('gone')
  fs.rmSync(path.join(r.dir, '.git/objects', oid.slice(0, 2), oid.slice(2)))
  const { findings, notChecked } = await look(t, r, { env })
  assert.deepEqual([notChecked.map(n => [n.kind, n.text]), findings.map(f => [f.path, OLD(f)]).sort()], [[['needs-you', 'this clone does not hold 1 old version, so it was not searched for secrets; nothing was fetched']], [['k', true], ['lost', true]]], 'what was found in the lost version stays open')
  const whole = makeRepo(t, { files: { a: holds(token()) } })
  whole.write('a', 'x\n'); whole.commit('two')
  const dir = beside(whole, 'shallow')
  whole.git('clone', '-q', '--depth', '1', `file://${whole.dir}`, dir)
  const shallow = await look(t, whole, { dir })
  assert.deepEqual([shallow.findings, shallow.notChecked.map(n => [n.kind, n.text])], [[], [['not-available', 'only the downloaded history was searched for secrets, because this clone is shallow']]])
})

test('a file that cannot be opened now: told, and what was found in it stays open', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), { env } = fakeHome(t)
  r.write('new', holds(token()))
  assert.deepEqual(short(await open(t, r, { env })), ['new now 1 1'])
  fs.chmodSync(path.join(r.dir, 'new'), 0)
  const { findings, notChecked } = await look(t, r, { env })
  assert.deepEqual([findings.map(f => f.path), notChecked.map(n => [n.kind, n.text])], [['new'], [['needs-you', "not looked for secrets in 'new': it cannot be opened"]]])
})

test('a file with a finding that is now over the limit, in UTF-16 or binary: the finding stays open and is told', NEEDS, async t => {
  const wide = Buffer.from(`\ufeff${holds(token())}`, 'utf16le')
  for (const [name, content] of [['over 512 KB', holds(token()) + 'x\n'.repeat(300 * 1024)], ['UTF-16', wide], ['a zero byte', `\0${holds(token())}`]]) {
    const r = makeRepo(t, { files: { a: 'a\n' } }), { env } = fakeHome(t)
    r.write('new', holds(token())); r.write('other', content)
    assert.deepEqual(short(await open(t, r, { env })), ['new now 1 1'], 'a file without a finding is no gap')
    r.write('new', content)
    const { findings, notChecked } = await look(t, r, { env })
    assert.deepEqual([findings.map(f => [f.path, f.stale]), notChecked.map(n => [n.kind, n.text])], [[['new', true]], [['needs-you', "'new' held a secret and is now over 512 KB or no plain text, so nobody looked whether it still does"]]], name)
    fs.rmSync(path.join(r.dir, 'new'))
    assert.deepEqual(short(await open(t, r, { env })), [], 'and when the file is gone, so is the finding')
  }
})

test('a file that cannot be searched any more keeps its own finding open and no other one', NEEDS, async t => {
  const r = makeRepo(t, { files: { 'package.json': '{}\n' } }), { env } = fakeHome(t), grown = text => `${text}${'x\n'.repeat(300 * 1024)}`, two = holds(token(1)) + holds(token(2))
  for (const [file, text] of [['b.js', holds(token(3))], ['fix.json', two], ['tests/k.txt', privateKey()]]) r.write(file, text)
  const first = await open(t, r, { env })
  assert.deepEqual([short(first), first.collapsed.length], [['b.js now 1 1', 'fix.json now 1 2'], 1])
  const text = first.findings.find(f => f.path === 'fix.json').text
  r.write('tests/k.txt', grown(privateKey())); r.write('b.js', 'clean\n')
  // Test data is one line without an id, which nobody could dismiss: nothing to ask the owner for.
  const quiet = await open(t, r, { env })
  assert.deepEqual([short(quiet), quiet.collapsed.map(line => line.text).sort()], [['fix.json now 1 2'], ["'tests/k.txt' holds 1 secret (private key, line 1)", '1 text over 512 KB was not searched for secrets']])
  r.write('fix.json', grown(two)); r.write('c.js', holds(token(4)))
  for (let i = 0; i < 3; i++) {
    const { findings, notChecked } = await look(t, r, { env }), old = findings.find(f => f.path === 'fix.json')
    assert.deepEqual([findings.map(f => [f.path, f.count, f.stale, Boolean(f.lastSeen), Boolean(f.partial)]).sort(), notChecked.length, old.text], [[['c.js', 1, false, false, false], ['fix.json', 2, true, true, false]], 1, text], `${i}`)
  }
  // Staged with one of the two: that one is seen, and nobody knows about the other.
  r.write('fix.json', holds(token(1))); r.git('add', 'fix.json'); r.write('fix.json', grown(two))
  assert.deepEqual((await look(t, r, { env })).findings.filter(f => f.path === 'fix.json' && !OLD(f)).map(f => [f.values.length, f.stale]), [[2, true]])
  r.write('fix.json', holds(token(2))); r.git('rm', '-q', '-f', '--cached', 'fix.json'); fs.rmSync(path.join(r.dir, 'tests/k.txt'))
  const last = await open(t, r, { env })
  assert.deepEqual([last.findings.map(f => [f.path, f.count, f.stale, f.lastSeen]).sort(), last.collapsed], [[['c.js', 1, false, undefined], ['fix.json', 1, false, undefined]], []])
})

test('a key that was pushed in an earlier version and is in a later one that was not', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: holds(token()) } })
  pushed(r, URL)
  r.write('a', `more\n${holds(token())}`); r.commit('not pushed')
  const { findings: [f] } = await open(t, r)
  assert.deepEqual([f.values[0].on, f.values[0].seen.versions], [['example-org/demo'], 2])
})

test('a key with other line breaks in the version that was pushed; a value that is only there in base64', NEEDS, async t => {
  const r = makeRepo(t, { files: { 'k.txt': privateKey() } })
  pushed(r, URL)
  r.write('k.txt', privateKey().replaceAll('\n', '\r\n')); r.commit('not pushed')
  for (const isGone of [false, true]) {
    if (isGone) { r.git('rm', '-q', 'k.txt'); r.commit('gone') }
    const { findings: [f] } = await open(t, r)
    assert.deepEqual([f.values[0].on, f.values[0].seen.versions, OLD(f)], [['example-org/demo'], 2, isGone])
  }
  const packed = `data: ${Buffer.from(holds(token())).toString('base64')}\n`, s = makeRepo(t, { files: { a: packed } })
  pushed(s, URL)
  s.write('a', `more\n${packed}`); s.commit('not pushed')
  const { findings: [f] } = await open(t, s)
  assert.deepEqual([f.path, f.values[0].unsure], ['a', true])
})

test('a token of which one rule takes less than another is one value, and the whole of it', NEEDS, async t => {
  const long = ['gh', 'p_', made(44, 'long')].join('')
  const { findings } = await open(t, makeRepo(t, { files: { a: holds(long) } }))
  assert.deepEqual(findings.map(f => [f.count, f.values[0].seen.length]), [[1, long.length]])
})

test('through the whole command, with all other checks: once, without a piece of the value, and nothing is written into the project', NEEDS, async t => {
  const r = makeRepo(t, { files: { 'src/a.js': holds(token()), '.env': `GITHUB_TOKEN=${token('env')}\n` } })
  r.write('src/a.js', 'x\n'); r.commit('gone')
  const before = fs.readdirSync(r.dir).sort(), { json: answer, stdout, stderr, status } = doctor(fakeHome(t).env, ['scan', 'security', '--offline'], { cwd: r.dir, timeout: 120000 })
  assert.equal(status, 0, stderr || stdout)
  assert.deepEqual(answer.items.map(item => [item.check, item.path]).sort(), [['leaks', 'src/a.js'], ['tracked-secrets', '.env']])
  for (const value of [token(), token('env')]) noLeak(value, stdout, stderr)
  assert.deepEqual(fs.readdirSync(r.dir).sort(), before)
})

test('a branch that was merged and deleted on the remote: nobody can say where its key is', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } })
  deletedBranch(r, URL)
  r.git('checkout', '-q', 'feature'); r.write('k', holds(token())); r.commit('key'); r.git('checkout', '-q', 'main')
  const { findings: [f] } = await open(t, r)
  assert.deepEqual([f.path, f.values[0].unsure], ['k', true])
})

test('a damaged branch: the keys of all others and of its earlier commits are found, and what is lost is told', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } })
  for (const [n, branch] of ['healthy', 'damaged'].entries()) {
    r.git('checkout', '-q', '-b', branch, 'main'); r.write(branch, holds(token(n))); r.commit('key'); r.git('rm', '-q', branch)
    const tip = r.commit('gone')
    if (branch === 'damaged') fs.rmSync(path.join(r.dir, '.git/objects', tip.slice(0, 2), tip.slice(2)))
  }
  r.git('symbolic-ref', 'HEAD', 'refs/heads/main'); r.git('reset', '-q', '--hard')
  const found = await look(t, r)
  assert.deepEqual(short(found), ['damaged old 1 1', 'healthy old 1 1'])
  assert.deepEqual(found.notChecked.map(({ reason, text }) => [reason, text]), [['not-held', 'this clone does not hold 1 old version, so it was not searched for secrets; nothing was fetched']])
})

test('a folder with a long, mixed name is shown in the path and in the sentence; one that holds a token is masked in both', NEEDS, async t => {
  const long = 'AcmeThing.WebProject.Release.v2.1.Settings-Prod2x', other = token('folder')
  const { findings } = await open(t, makeRepo(t, { files: { [`${long}/x.json`]: holds(token()), [`${other}/a.js`]: holds(token(2)), [`${other}.js`]: holds(token(3)) } }))
  const at = path => findings.find(f => f.path === path) ?? assert.fail(findings.map(f => f.path).join())
  assert.ok(at(`${long}/x.json`).text.startsWith(`'${long}/x.json' holds 1 secret`))
  assert.ok(at('<secret 40 chars lower+upper+digits+symbols>/a.js').text.startsWith("'…/a.js' holds 1 secret"))
  assert.ok(findings.every(f => !`${f.path} ${f.text}`.includes(other)))
})

test('one key in two files and in old versions is one item, and the text tells of old versions only when there are some', NEEDS, async t => {
  const r = makeRepo(t, { files: { 'a.js': holds(token()), 'b.js': `b\n${holds(token())}`, 'c.js': holds(token(2)), 'package.json': '{}\n' } }), { env } = fakeHome(t), END = '; no copy found outside this computer, as far as this clone knows'
  const texts = async () => (await open(t, r, { env })).findings.map(f => f.text.replace(/ holds 1 secret \([^)]*\)/, '')).sort()
  // The version that git has is the one of now.
  assert.deepEqual(await texts(), [`'a.js'; it is also in 'b.js'${END}`, `'c.js'${END}`])
  r.write('c.js', `changed\n${holds(token(2))}`); r.commit('c')
  assert.deepEqual(await texts(), [`'a.js'; it is also in 'b.js'${END}`, `'c.js'; old versions hold it too${END}`])
  r.git('rm', '-q', 'b.js'); r.commit('b')
  assert.deepEqual(await texts(), [`'a.js'; old versions hold it too${END}`, `'c.js'; old versions hold it too${END}`])
})

test('installed packages and machine-made folders that git tracks: one line for all of them, the .env of the owner in one counts', NEEDS, async t => {
  const installed = {
    'venv/lib/python3.12/site-packages/lib_a/docs.py': holds(token('doc')), 'venv/lib/python3.12/site-packages/lib_a/tests/key.pem': privateKey(), 'web/node_modules/pkg/index.js': holds(token('js')),
    'node_modules/pkg/.env': `A_TOKEN=${token('env')}\n`, 'web/bower_components/x/x.js': holds(token('bower')), '.vs/app/config.json': `{"clientSecret": "${password('vs')}"}\n`, '.venv/lib/python3.12/site-packages/lib_a/docs.py': holds(token('doc')),
  }
  const own = { 'venv/.env': `DB_PASSWORD=${password('own')}\n`, 'PubTmp/Out/.env.local': `B_TOKEN=${token('own 2')}\n`, 'my-venv/a.js': holds(token('own 3')) }
  const line = n => `${n} possible secrets in installed packages that git tracks ('.venv', '.vs', 'node_modules' and 3 more); such a folder does not belong in git`
  const r = makeRepo(t, { files: { ...installed, ...own } }), { env } = fakeHome(t), ids = ['tracked-secrets', 'leaks'], options = { env, limitMs: 90000 }
  pushed(r, URL)
  const first = await lookFor(t, r, ids, options)
  assert.deepEqual([first.notChecked, [...new Set(first.findings.map(f => f.path))].sort()], [[], Object.keys(own).sort()])
  assert.deepEqual(first.collapsed, [{ text: line(6), count: 6 }])
  // Out of git and away: old versions still hold them. A name alone counts in the files of now.
  for (const file of Object.keys(installed)) r.git('rm', '-q', file)
  r.commit('gone')
  const { findings, collapsed } = await lookFor(t, r, ids, options)
  assert.deepEqual([...new Set(findings.map(f => f.path))].sort(), Object.keys(own).sort())
  assert.deepEqual(collapsed, [{ text: "5 possible secrets in installed packages that old versions hold ('.venv', 'node_modules', 'venv' and 2 more); such a folder does not belong in git", count: 5 }])
})

test('a known token in a folder that a tool filled: a line in packages of other people, an item in all others', NEEDS, async t => {
  const inside = (folder, file = 'x/a.js') => [`${folder}/${file}`, holds(token(folder))]
  for (const folder of ['node_modules', 'site-packages', 'bower_components', 'venv/lib/python3.12/site-packages', '.venv/lib/python3.12/site-packages']) {
    const { findings, collapsed } = await open(t, makeRepo(t, { files: Object.fromEntries([inside(folder)]) }))
    assert.deepEqual([findings, collapsed.map(line => line.count)], [[], [1]], folder)
  }
  for (const folder of ['PubTmp', '.vs', 'venv', '.venv']) {
    const [name, text] = inside(folder), r = makeRepo(t, { files: { [name]: text, [`${folder}/url.txt`]: `postgres://me:${password('url')}@db.acme.dev/x\n`, [`${folder}/named.js`]: `const clientSecret = "${password('named')}"\n` } })
    const { findings, collapsed } = await open(t, r), isOwn = folder === 'PubTmp'
    assert.deepEqual(findings.map(f => f.path).sort(), [name, `${folder}/url.txt`, ...(isOwn ? [`${folder}/named.js`] : [])].sort(), folder)
    assert.deepEqual(collapsed.map(line => line.count), isOwn ? [] : [1], folder)
  }
  // What was published and its source: one key.
  const { findings } = await open(t, makeRepo(t, { files: { 'app/appsettings.json': holds(token()), 'app/obj/PubTmp/Out/appsettings.json': `\n${holds(token())}` } }))
  assert.deepEqual(findings.map(f => [f.path, f.seen.places.map(place => place.path)]), [['app/appsettings.json', ['app/obj/PubTmp/Out/appsettings.json']]])
})
