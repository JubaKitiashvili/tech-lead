// The check `leaks` when gitleaks is missing, old, broken or too slow: never clean, and nothing is closed.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { judgeHit } from '../../scripts/lib/doctor/checks/leak-judge.mjs'
import { LEAKS } from '../../scripts/lib/doctor/checks/leaks.mjs'
import { runChecks } from '../../scripts/lib/doctor/run.mjs'
import { made, password, token } from './config-fixture.mjs'
import { REAL_GIT, fakeHome, makeRepo, pushed, script, tempDir } from './fixture.mjs'
import { ALIVE, fakeGitleaks, NEEDS } from './leaks-fixture.mjs'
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
  // A folder with git and nothing else: gitleaks can be in the folder of any other program.
  const bin = tempDir(t)
  script(path.join(bin, 'git'), `exec '${REAL_GIT}' "$@"`)
  tools.push(['missing', { PATH: bin }, /gitleaks is not installed/])
  for (const [name, other, says] of tools) {
    const { findings, notChecked } = await look(r, withTool(env, other))
    assert.deepEqual([notChecked.map(n => n.kind), findings.map(f => f.id).sort(), findings.every(f => f.stale)], [['needs-you'], ids, true], name)
    assert.match(notChecked[0].text, says, name)
    if (says.source !== 'did not prove') assert.match(notChecked[0].fix, process.platform === 'darwin' ? /^brew (?:install|upgrade) gitleaks$/ : /^(?:install|upgrade) gitleaks from https:\/\/github\.com\/gitleaks\/gitleaks\/releases$/)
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

const address = (file, i) => `postgres://u:${password(`${file} ${i}`)}@h.acme.dev/x\n`
const manyIn = (file, n) => Array.from({ length: n }, (_, i) => address(file, i)).join('')

test('of thousands of hits in one text the first are looked at, and the rest is told', NEEDS, async t => {
  const r = makeRepo(t, { files: { few: manyIn('few', 3), many: manyIn('many', 2500) } }), { findings, notChecked } = await look(r, fakeHome(t).env)
  assert.deepEqual(findings.map(f => [f.path, f.target.name, f.count, Boolean(f.partial)]).sort(), [['few', 'files', 3, false], ['many', 'files', 1000, false]])
  assert.deepEqual(notChecked.map(n => [n.reason, n.kind, n.text]), [['too-many', 'needs-you', "'many' has more than 1,000 places that look like a secret; only the first 1,000 of a text were looked at"]])
})

test('one crowded file keeps no other finding open, and none of its own is closed', NEEDS, async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), { env } = fakeHome(t), open = async () => { const { findings, notChecked } = await look(r, env); return [findings.map(f => [f.path, f.count, Boolean(f.stale), Boolean(f.partial)]).sort(), notChecked.map(n => n.reason)] }
  r.write('few', manyIn('few', 3)); r.write('many', address('last', 1))
  assert.deepEqual(await open(), [[['few', 3, false, false], ['many', 1, false, false]], []])
  fs.rmSync(path.join(r.dir, 'few')); r.write('many', manyIn('many', 1200) + address('last', 1))
  // The value of `many` that is now behind the first thousand was not looked at.
  assert.deepEqual(await open(), [[['many', 1001, true, false]], ['too-many']])
})

test('when the time ends while the hits are judged, what was not looked at is told, and nothing is called done', NEEDS, async t => {
  const r = makeRepo(t, { files: Object.fromEntries(['a', 'b', 'c'].map(file => [file, manyIn(file, 400)])) }), { ctx } = await scanIn(r.dir, fakeHome(t).env, { limitMs: 90000 })
  // The time jumps when the judge has asked for it some times.
  let asked = 0, isJudging = false
  const late = { ...ctx, get now() { isJudging = true; return ctx.now }, left: () => (isJudging && ++asked > 5 ? 2500 : 30000) }
  const { done, partial, notChecked } = await LEAKS.run(late), found = partial.flatMap(result => result.findings)
  assert.deepEqual(done, [])
  const judged = found.reduce((sum, f) => sum + f.count, 0)
  assert.ok(judged > 0 && judged < 1200, `${judged} values`)
  assert.deepEqual(notChecked.map(n => [n.reason, n.kind]), [['timeout', 'needs-you']])
  assert.match(notChecked[0].text, /^there was no time to look at all that gitleaks found: what it found in [123] of 3 files and 3 of 3 old versions was left out$/)
  // Nobody can say then where they are.
  assert.ok(found.every(f => f.values.every(v => v.on.length === 0)))
})

test('a hit that cannot be judged is told, and all others are reported', NEEDS, async t => {
  // To gitleaks this is an s: its (?i) knows two more signs than ours.
  const long = '\u017f', files = { odd: `- name: DB_${long}ecret\n  value: ${password('odd')}\n${long}ecret_access_key = ${made(40, 'odd')}\n- name: API_TO\u212aEN\n  value: ${password('kelvin')}\n`, plain: `${token()}\n` }
  const r = makeRepo(t, { files }), { env } = fakeHome(t), first = await look(r, env)
  assert.deepEqual([first.notChecked, first.findings.map(f => [f.path, f.count]).sort()], [[], [['odd', 3], ['plain', 1]]])
  // Whatever else may be in a text.
  const { ctx } = await scanIn(r.dir, env, { limitMs: 90000 }), judge = (hit, ...rest) => { if (hit.source.path === 'odd') throw new TypeError(token()); return judgeHit(hit, ...rest) }
  const { done, partial, notChecked } = await LEAKS.run(ctx, { judge })
  assert.deepEqual([done, partial.map(x => x.findings.map(f => f.path))], [[], [['plain'], ['plain']]])
  assert.deepEqual(notChecked.map(n => [n.reason, n.kind, n.text]), [['not-judged', 'needs-you', "gitleaks found something in 'odd' that the doctor could not judge"]])
})
