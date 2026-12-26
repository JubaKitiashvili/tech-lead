// tests/doctor/leaks-env.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { envHits } from '../../scripts/lib/doctor/checks/config-secrets.mjs'
import { LEAKS } from '../../scripts/lib/doctor/checks/leaks.mjs'
import { runChecks } from '../../scripts/lib/doctor/run.mjs'
import { kinds, noLeak, password, privateKey, token } from './config-fixture.mjs'
import { fakeHome, makeRepo, pushed } from './fixture.mjs'
import { NEEDS } from './leaks-fixture.mjs'
import { scanIn } from './scan-fixture.mjs'
import { eachPlace, look, URL } from './work-fixture.mjs'

const env = (...pairs) => pairs.map(([name, value]) => `${name}=${value}\n`).join('')
const DB = (seed = 'db') => ['DB_PASSWORD', password(seed)]
const gone = (r, ...files) => { r.git('rm', '-q', ...files); r.commit('away') }
const found = async (t, r, checks = ['leaks'], options) => look(t, r, checks, options)

test('the password in an .env that was committed and later deleted, also on another branch only', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: 'a\n', '.env': env(['PORT', '3000'], DB()) } })
  gone(r, '.env')
  r.git('checkout', '-q', '-b', 'other'); r.write('api/.env.production', env(DB('other'))); r.commit('b'); r.git('checkout', '-q', 'main')
  const { findings, notChecked } = await found(t, r)
  assert.deepEqual(notChecked, [])
  assert.deepEqual(findings.map(f => [f.path, f.cls, f.line, f.count, f.values[0].seen.name]).sort(), [['.env', 'convenient', 2, 1, 'DB_PASSWORD'], ['api/.env.production', 'convenient', 1, 1, 'DB_PASSWORD']])
  assert.match(findings.find(f => f.path === '.env').text, /^Old versions of '\.env' hold what looks like a secret, value under a secret name \(1 in all\); no copy found outside this computer/)
  noLeak(password('db'), JSON.stringify(findings))
})

test('where it went counts: pushed to a public place, or only in a version that is not the newest', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: 'a\n', '.env': env(DB()) } })
  pushed(r, URL)
  gone(r, '.env')
  const [f] = (await found(t, r)).findings
  assert.deepEqual([f.cls === 'convenient', f.values[0].on], [false, ['example-org/demo']])
  // Pushed in the first version, not in the second one, which has the same value.
  const s = makeRepo(t, { files: { a: 'a\n', '.env': env(DB()) } })
  pushed(s, URL)
  s.write('.env', `${env(DB())}PORT=1\n`); s.commit('two'); gone(s, '.env')
  const [g] = (await found(t, s)).findings
  assert.deepEqual([g.values[0].on, g.values[0].seen.versions], [['example-org/demo'], 2])
})

test('judged as an env file of now is: no placeholder, no public name, no other file; one value for each secret', NEEDS, async t => {
  const pw = password('url'), files = {
    '.env': `${env(['DB_PASSWORD', 'changeme'], ['API_KEY', '${OTHER}'], ['NEXT_PUBLIC_THEME', password('theme')])}# OLD_PASSWORD=${password('note')}\nQUOTED_PASSWORD="a\\"${password('quote')}"\nDATABASE_URL="postgres://me:${pw}@db.acme.dev/x?a=1"\nGH_TOKEN=${token()}\nOPTIONS="--api-key=${password('option')}"\n`,
    '.env.example': env(DB('sample')), 'notes.txt': env(DB('text')), 'node_modules/pkg/.env': env(DB('package')),
  }
  const r = makeRepo(t, { files: { a: 'a\n', ...files } }), home = { env: fakeHome(t).env }
  const now = eachPlace((await found(t, r, ['tracked-secrets'], home)).findings).filter(f => f.path === '.env')
  gone(r, ...Object.keys(files))
  const { findings, collapsed } = await found(t, r, ['leaks'], home), old = findings.filter(f => f.path === '.env')
  assert.deepEqual(old.flatMap(f => f.evidence).sort(), now.flatMap(f => f.evidence).sort())
  assert.equal(old.flatMap(kinds).length, 5)
  assert.deepEqual(findings.filter(f => f.path !== '.env').map(f => f.path), [])
  assert.match(collapsed.map(line => line.text).join('\n'), /1 possible secret in installed packages that old versions hold/)
})

test('a value that stands otherwise in the text, because of an escaped quote, is counted in each version all the same', NEEDS, async t => {
  const text = `A_PASSWORD="a\\"${password('quote')}"\n`, r = makeRepo(t, { files: { a: 'a\n', '.env': text } })
  pushed(r, URL)
  r.write('.env', `${text}PORT=1\n`); r.commit('two'); gone(r, '.env')
  const [{ values: [value], count }] = (await found(t, r)).findings
  assert.deepEqual([count, value.seen.versions, value.on, value.unsure], [1, 2, ['example-org/demo'], false])
})

test('many versions of one file: each name with its value and each line is judged once, and the answer is that of a single look', async () => {
  let asked = 0
  const ctx = { now: 0, left: () => 1000, hash: value => { asked++; return `h ${value}` } }, seen = new Map()
  const texts = Array.from({ length: 40 }, (_, i) => [`${'\n'.repeat(i)}PORT=${i}`, `DB_PASSWORD=${password('db')}`, `see ${token()} there`, `OTHER_PASSWORD=${password('db')}`, `X="a`, `${token('two')}"`, ''].join(i % 2 ? '\r\n' : '\n'))
  for (const [i, text] of texts.entries()) {
    const { hits } = await envHits(ctx, text, seen), once = asked
    assert.deepEqual(hits, (await envHits({ ...ctx, hash: value => `h ${value}` }, text)).hits)
    assert.equal(asked, once)
    assert.deepEqual(hits.map(hit => [hit.name ?? '', hit.line - i, hit.value]).filter(([name]) => name.endsWith('PASSWORD')), [['DB_PASSWORD', 2, password('db')], ['OTHER_PASSWORD', 4, password('db')]])
    assert.ok(hits.some(hit => hit.value === token() && hit.line === i + 3) && hits.some(hit => hit.value === token('two')))
    if (i === 1) asked = 0
  }
  assert.equal(asked, 0)
  // A private key goes over several lines.
  assert.deepEqual((await envHits(ctx, `A=1\n${privateKey()}`, seen)).hits.map(hit => [hit.kind, hit.line]), [['private-key', 2]])
})

test('a tracked .env that still has it: one item; old versions are named only when there are some', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: 'a\n', '.env': env(DB()) } }), checks = ['leaks', 'tracked-secrets']
  const one = async () => { const { findings } = await found(t, r, checks); assert.equal(findings.length, 1); return findings[0] }
  assert.doesNotMatch((await one()).text, /old versions/)
  r.write('.env', `PORT=1\n${env(DB())}`); r.commit('two')
  assert.match((await one()).text, /^'\.env' is in git and holds .*; old versions hold it too; no copy found/)
  r.write('.env', env(DB('new'))); r.commit('three')
  assert.deepEqual((await found(t, r, checks)).findings.map(f => f.values.length).sort(), [1, 1])
})

test('more than there is time or room for is told, and what was found stays', NEEDS, async t => {
  const many = Array.from({ length: 1200 }, (_, i) => [`K${i}_PASSWORD`, password(`many${i}`)]), r = makeRepo(t, { files: { a: 'a\n', '.env': env(...many) } })
  gone(r, '.env')
  const { findings, notChecked } = await found(t, r)
  assert.deepEqual([findings.map(f => f.count), notChecked.map(entry => entry.reason)], [[1000], ['too-many']])
  assert.match(notChecked[0].text, /^'\.env' has more than 1,000 places/)
  // A later version that is cut: nobody knows all that it holds, though most of it is known already.
  const known = many.slice(0, 1000), s = makeRepo(t, { files: { a: 'a\n', '.env': `A_PASSWORD="a\\"${password('quote')}"\n` } })
  pushed(s, URL)
  for (const lines of [known, [...known, ...many.slice(1000, 1005)]]) { s.write('.env', `${env(...lines)}A_PASSWORD="a\\"${password('quote')}"\n`); s.commit('more') }
  gone(s, '.env')
  const third = await found(t, s)
  assert.deepEqual(third.notChecked.map(entry => entry.reason), ['too-many'])
  assert.match(third.notChecked[0].text, /^'\.env' has more than 1,000 places/)
  const quoted = third.findings.flatMap(f => f.values).find(v => v.seen.name === 'A_PASSWORD')
  assert.equal(quoted.unsure, true, 'not each version was judged')
  // The time ends while the lines of one version are judged.
  const { ctx } = await scanIn(r.dir, fakeHome(t).env)
  let kept = 0
  const slow = await runChecks(ctx, [{ ...LEAKS, run: own => LEAKS.run(own, { envJudge: async inTime => { kept = own.left() - inTime.left(); throw Object.assign(new Error(), { code: 'TIMEOUT' }) } }) }])
  assert.ok(kept > 3000, 'time is left to judge and to look where the versions went')
  assert.deepEqual(slow.notChecked.map(entry => entry.reason), ['timeout'])
  assert.match(slow.notChecked[0].text, /^searched \d+ (?:of \d+ )?old versions in time$/)
})
