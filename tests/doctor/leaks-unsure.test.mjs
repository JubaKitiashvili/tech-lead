// The check `leaks` when gitleaks is missing, old, broken or too slow: never clean, and nothing is closed.
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { LEAKS } from '../../scripts/lib/doctor/checks/leaks.mjs'
import { runChecks } from '../../scripts/lib/doctor/run.mjs'
import { token } from './config-fixture.mjs'
import { fakeHome, makeRepo, pushed, tempDir } from './fixture.mjs'
import { ALIVE, fakeGitleaks } from './leaks-fixture.mjs'
import { scanIn } from './scan-fixture.mjs'
import { URL } from './work-fixture.mjs'

// A hit in the first line of the first text of a process, as gitleaks would give it.
const HIT = `{"RuleID":"github-pat","StartLine":523,"EndLine":523,"Match":"${token()}","Secret":"${token()}"},`
async function look(r, env, { check = {} } = {}) {
  const { ctx } = await scanIn(r.dir, env, { limitMs: 120000 })
  return runChecks(ctx, [{ ...LEAKS, ...check }])
}
// The same state for another gitleaks.
const withTool = (env, other) => ({ ...env, PATH: other.PATH })

test('not checked, never clean: exit 0, exit 1, 126, killed, broken JSON, only the first word found, version 8.18.0, missing, one of five processes failing', async t => {
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}`, Array.from({ length: 1500 }, (_, n) => `line ${n} of ${i} ${'.'.repeat(30)}`).join('\n')]))
  const r = makeRepo(t, { files }), env = fakeGitleaks(t, ALIVE(HIT)), first = await look(r, env)
  assert.deepEqual(first.notChecked, [])
  const ids = first.findings.map(f => f.id).sort()
  assert.ok(ids.length > 0)
  const bodies = { 'exit 0': ALIVE().replace('exit 9', 'exit 0'), 'exit 1': 'exit 1', 126: 'cat >/dev/null; exit 126', killed: 'kill -9 $$', 'broken JSON': 'cat >/dev/null; echo "[{"; exit 9', 'first word': ALIVE().replace('$2 $2', '$1 $1'), 'one of five': `[ $N = 2 ] && exit 1\nsleep 1; ${ALIVE()}` }
  const tools = Object.entries(bodies).map(([name, body]) => [name, fakeGitleaks(t, body), /did not prove/])
  tools.push(['8.18.0', fakeGitleaks(t, ALIVE(), '8.18.0'), /older than 8\.30\.1/], ['no version', fakeGitleaks(t, ALIVE(), 'unknown'), /older than 8\.30\.1/])
  const bin = tempDir(t), git = path.dirname(process.execPath)
  tools.push(['missing', { PATH: `${bin}:/usr/bin:/bin:${git.includes('homebrew') ? '' : git}` }, /gitleaks is not installed/])
  for (const [name, other, says] of tools) {
    const { findings, notChecked } = await look(r, withTool(env, other))
    assert.deepEqual([notChecked.map(n => n.kind), findings.map(f => f.id).sort(), findings.every(f => f.stale)], [['needs-you'], ids, true], name)
    assert.match(notChecked[0].text, says, name)
    if (says.source !== 'did not prove') assert.match(notChecked[0].fix, /^brew (?:install|upgrade) gitleaks$/)
  }
  // And when it works again, what is gone is closed.
  assert.deepEqual((await look(r, withTool(env, fakeGitleaks(t, ALIVE())))).findings, [])
})

test('at the deadline: the hits so far in partial, earlier findings stay', async t => {
  const r = makeRepo(t, { files: { early: `${token('early')}\n` } }), env = fakeGitleaks(t, ALIVE(HIT.replaceAll(token(), token('early')))), first = await look(r, env)
  assert.equal(first.findings.length, 1)
  r.git('rm', '-q', 'early'); r.write('new', `${token()}\n`); r.commit('new')
  // git needs longer for the versions than the check has.
  const slow = fakeGitleaks(t, ALIVE(HIT)), { ctx } = await scanIn(r.dir, withTool(env, slow), { limitMs: 120000 })
  const readBlobs = async function* () { await new Promise(() => {}) }
  const { findings, notChecked } = await runChecks(ctx, [{ ...LEAKS, timeoutMs: 9000, run: own => LEAKS.run(own, { savedTexts: () => ({ texts: readBlobs(), state: { big: 0, utf16: 0, missing: 0, listed: 7, searched: 2, isWhole: false, why: 'timeout' }, versionsOf: () => [], isListed: () => true }) }) }])
  assert.ok(findings.some(f => f.path === 'new' && !f.stale))
  assert.ok(findings.some(f => f.id === first.findings[0].id))
  assert.deepEqual(notChecked.map(n => [n.reason, n.kind]), [['timeout', 'needs-you']])
  assert.match(notChecked[0].text, /searched 2 of 7 old versions/)
})

test('without gitleaks nothing is asked of the project', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), { env } = fakeHome(t)
  const { findings, notChecked } = await look(r, { ...env, PATH: '/usr/bin:/bin' })
  assert.deepEqual([findings, notChecked.length], [[], 1])
})

test('no time or no answer for the question where a version was pushed: nobody can say, and nothing else is lost', async t => {
  const r = makeRepo(t, { files: { a: `${token()}\n` } })
  pushed(r, URL)
  const { ctx } = await scanIn(r.dir, fakeGitleaks(t, ALIVE(HIT)), { limitMs: 120000 })
  const { done } = await LEAKS.run({ ...ctx, onRemotes: async () => { throw Object.assign(new Error(), { code: 'TIMEOUT' }) } })
  assert.deepEqual(done.map(({ findings }) => findings.map(f => [f.path, f.values[0].on, f.values[0].unsure])), [[['a', [], true]], [['a', [], true]]])
})

test('settings for gitleaks in the shell of the owner do not count', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), env = fakeGitleaks(t, `[ -z "$GITLEAKS_CONFIG" ] || exit 1\n${ALIVE()}`)
  assert.deepEqual((await look(r, { ...env, GITLEAKS_CONFIG: '/dev/null' })).notChecked, [])
})
