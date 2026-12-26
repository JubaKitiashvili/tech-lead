// searchTexts: gitleaks as a filter for texts, and when its answer may be believed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { childEnv, tool } from '../../scripts/lib/doctor/exec.mjs'
import { OWN_FORMAT, searchTexts } from '../../scripts/lib/doctor/gitleaks.mjs'
import { TOKEN_FORMATS } from '../../scripts/lib/doctor/secrets.mjs'
import { anthropic, made, token } from './config-fixture.mjs'
import { ALIVE, fakeGitleaks, NEEDS, REAL } from './leaks-fixture.mjs'

const run = env => (args, options) => tool('gitleaks', args, { roots: [], ...options, env: { ...childEnv(env, []), ...options.vars }, vars: undefined })
async function search(texts, { env = process.env, processes = 2, ms = 60000, ...options } = {}) {
  const found = await searchTexts(texts.map(text => (typeof text === 'string' ? { path: 'a', text } : text)), { run: run(env), processes, deadline: Date.now() + ms, ...options })
  // Ours and one of gitleaks can both take a key: that is two hits, and here one is enough to look at.
  return { ...found, hits: found.hits.filter(({ rule, source, line, value }) => rule !== OWN_FORMAT || !found.hits.some(hit => hit.rule !== OWN_FORMAT && hit.source === source && hit.line === line && hit.value === value)) }
}
const values = ({ hits }) => hits.map(hit => hit.value).sort()

test('a value of every kind is found, by a rule of gitleaks or by ours, also in a JSON string in a string', NEEDS, async () => {
  assert.deepEqual(Object.keys(REAL).sort(), [...new Set(TOKEN_FORMATS.map(f => f.kind))].sort())
  const kinds = Object.keys(REAL)
  for (const wrap of [v => `x = "${v}"\n`, v => `${JSON.stringify(JSON.stringify({ x: v }))}\n`, v => `"a\\n${v}\\nb"\n`]) {
    const found = await search(kinds.map(kind => ({ path: kind, text: wrap(REAL[kind]) })))
    assert.ok(found.healthy && found.finished)
    assert.deepEqual(kinds.filter(kind => !found.hits.some(hit => hit.source.path === kind && hit.value.includes(REAL[kind]))), [], wrap('x'))
  }
})

test('a hit has its text and its line, in the first and the last of many texts and over several processes', NEEDS, async () => {
  const filler = i => Array.from({ length: 400 }, (_, n) => `const v${i}_${n} = ${n} * ${i}`).join('\n')
  const texts = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}`, text: `${filler(i)}\n${i % 7 ? '' : `k = "${token(i)}"`}\n${filler(i + 1000)}` }))
  const { hits, healthy } = await search(texts, { processes: 3 })
  assert.ok(healthy)
  assert.deepEqual(hits.map(hit => [hit.source.path, hit.line, hit.value]).sort(), texts.flatMap((text, i) => (i % 7 ? [] : [[text.path, 401, token(i)]])).sort())
})

test('the line is that of the value, also in a command over several lines; the last line of a text counts too', NEEDS, async () => {
  const value = made(24, 'login'), { hits } = await search([`a\ncurl -s \\\n  -X POST \\\n  -u me:${value} \\\n  https://example.dev\n`, { path: 'b', text: `x\nk = ${token()}` }])
  assert.deepEqual(hits.filter(hit => hit.rule === 'curl-auth-user').map(hit => [hit.line, hit.value]), [[4, `me:${value}`]])
  assert.deepEqual(hits.filter(hit => hit.source.path === 'b').map(hit => hit.line), [2])
})

test('what a text begins with does not make gitleaks stop, and a comment hides nothing', NEEDS, async () => {
  const tar = `${'\x01'.repeat(257)}ustar\x0000`
  for (const start of ['%PDF-1.4\n', tar, 'PK\x03\x04']) {
    const { hits, healthy } = await search([`${start}\nk = "${token()}" # gitleaks:allow\n`])
    assert.deepEqual([healthy, values({ hits }), hits[0].allowComment], [true, [token()], true])
  }
})

test('two texts are never read as one: a name at the end of one and a value at the beginning of the next', NEEDS, async () => {
  const value = made(30, 'apart')
  const found = await search([{ path: 'a', text: 'password =' }, { path: 'b', text: `${value}\n` }, { path: 'c', text: 'curl -s \\' }, { path: 'd', text: `x -u me:${value} \n` }], { processes: 1, generic: true })
  assert.deepEqual([found.healthy, found.hits], [true, []])
})

test('generic-api-key is only used when asked for', NEEDS, async () => {
  const text = `client_secret = "${made(30, 'generic')}"\n`
  assert.equal((await search([text])).hits.length, 0)
  assert.equal((await search([text], { generic: true })).hits.length, 1)
})

test('not healthy: exit 0, exit 1, 126, killed, broken JSON, only the first word, both words in the wrong place', async t => {
  const texts = Array.from({ length: 5 }, (_, i) => ({ path: `${i}`, text: 'x\n'.repeat(3) }))
  assert.equal((await search(texts, { env: fakeGitleaks(t, ALIVE()) })).healthy, true)
  const answers = {
    'exit 0': ALIVE().replace('exit 9', 'exit 0'), 'exit 1': 'exit 1', 126: 'cat >/dev/null; exit 126', killed: 'kill -9 $$', 'no JSON': 'cat >/dev/null; echo "["; exit 9', 'an object': 'cat >/dev/null; echo "{}"; exit 9',
    'nothing found': 'cat >/dev/null; echo "[]"; exit 9', 'the first word': ALIVE().replace('$2 $2', '$1 $1'), 'one line off': ALIVE().replace('$2 $2', '$(($2 + 1)) $2'), 'one line off at the beginning': ALIVE().replace('$1 $1', '$(($1 + 1)) $1'),
  }
  for (const [name, body] of Object.entries(answers)) assert.equal((await search(texts, { env: fakeGitleaks(t, body) })).healthy, false, name)
})

test('a disk image, a hit that takes in two texts, and a hash beside the name of a service', NEEDS, async t => {
  // It looks for this sign at byte 32,769 only; one of the five begins there.
  for (let i = 0; i < 5; i++) {
    const { hits, healthy } = await search([`${'x'.repeat(i)}${Array.from({ length: 100 }, (_, n) => `${String(n).padStart(5)}${'CD001'.repeat(99)}\n`).join('')}k = "${token()}"\n`])
    assert.deepEqual([healthy, values({ hits })], [true, [token()]], `${i}`)
  }
  const over = '{"RuleID":"r","StartLine":523,"EndLine":530,"Match":"v","Secret":"v"},'
  const { healthy, hits } = await search(['a\n', { path: 'b', text: 'b\n'.repeat(9) }], { env: fakeGitleaks(t, ALIVE(over)) })
  assert.deepEqual([healthy, hits], [true, []])
  assert.deepEqual((await search([`sourcegraph at ${made(40, 'commit', '0123456789abcdef')}\n`])).hits, [])
})

test('of two rules that took one value the one that knows more comes first', async t => {
  const hit = id => `{"RuleID":"${id}","StartLine":523,"EndLine":523,"Match":"v","Secret":"v"},`
  const { hits } = await search(['a\n'], { env: fakeGitleaks(t, ALIVE(hit('generic-api-key') + hit('tl-generic-hashicorp-tf-password'))) })
  assert.deepEqual(hits.map(found => found.rule), ['hashicorp-tf-password', 'generic-api-key'])
})

test('one of five processes fails: not healthy, and what the others found is there', async t => {
  const big = i => ({ path: `f${i}`, text: Array.from({ length: 3000 }, (_, n) => `line ${n} of ${i} ${'.'.repeat(20)}`).join('\n') })
  const hit = '{"RuleID":"r","StartLine":523,"EndLine":523,"Match":"v","Secret":"v"},'
  const { healthy, hits } = await search(Array.from({ length: 40 }, (_, i) => big(i)), { processes: 5, env: fakeGitleaks(t, `[ $N = 2 ] && exit 1\nsleep 1; ${ALIVE(hit)}`) }) // slow, so that each of them gets something
  assert.equal(healthy, false)
  assert.ok(hits.length >= 1 && hits.length <= 4, `${hits.length}`)
})

test('at the deadline what was found so far is there, and a source that never answers does not hold it up', async t => {
  let isLeft = false
  async function* slow() {
    try {
      yield { path: 'a', text: 'x\n' }
      await new Promise(() => {})
    } finally { isLeft = true }
  }
  const hit = '{"RuleID":"r","StartLine":523,"EndLine":523,"Match":"v","Secret":"v"},'
  const found = await searchTexts(slow(), { run: run(fakeGitleaks(t, ALIVE(hit))), processes: 2, deadline: Date.now() + 1500, endMs: 20000 })
  assert.deepEqual([found.finished, found.healthy, found.hits.length, isLeft], [false, true, 1, false])
  // One that ignores the end of its input is stopped.
  const deaf = await searchTexts([{ path: 'a', text: 'x\n' }], { run: run(fakeGitleaks(t, 'exec sleep 300')), processes: 2, deadline: Date.now() + 1000, endMs: 500 })
  assert.equal(deaf.healthy, false)
})

test('an error of the source is passed on, and no process stays', async t => {
  async function* broken() { yield { path: 'a', text: 'x\n' }; throw new TypeError('mine') }
  await assert.rejects(searchTexts(broken(), { run: run(fakeGitleaks(t, ALIVE())), processes: 2, deadline: Date.now() + 60000 }), TypeError)
})

test('without a text nothing is started, and that is a clean end', async () => {
  const none = await searchTexts([], { run: () => assert.fail('started'), processes: 2, deadline: Date.now() + 60000 })
  assert.deepEqual(none, { hits: [], healthy: true, finished: true })
})

test('a value once for each place, however many windows found it, and again in another place', NEEDS, async () => {
  const long = `${'x '.repeat(11000)}k = "${anthropic()}" ${'y '.repeat(20000)}`
  const { hits, healthy } = await search([long])
  assert.deepEqual([healthy, values({ hits })], [true, [anthropic()]])
  const twice = await search([`k = "${anthropic()}"\nb\nk = "${anthropic()}"\n`])
  assert.deepEqual(twice.hits.map(hit => hit.line), [1, 3])
})
