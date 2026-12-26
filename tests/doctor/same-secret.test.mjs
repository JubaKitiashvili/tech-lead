// One key is one item, wherever it stands: what is shown of it, and what a judgement of it does. The checks are made up here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { sha256Hex } from '../../scripts/lib/canonical.mjs'
import { cli } from '../../scripts/doctor.mjs'
import { finding } from '../../scripts/lib/doctor/finding.mjs'
import { openProject } from '../../scripts/lib/doctor/context.mjs'
import { fakeHome, makeRepo } from './fixture.mjs'
import { fakeCheck } from './scan-fixture.mjs'

const h = seed => sha256Hex(`h${seed}`).slice(0, 16)
const NO_COPY = '; no copy found outside this computer, as far as this clone knows'
const HISTORY = { wt: null, name: 'history' }, PUSHED = { on: ['me/app'] }
const value = (seed, more) => ({ hash: h(seed), certainty: 'certain', on: [], ...more })
const at = (path, seeds, { more, ...rest } = {}) => target => finding({
  check: 'leaks', group: 'security', rule: 'github-token', path, target, line: 3, count: seeds.length, text: `'${path}' holds {count} keys`, fix: 'key-in-code', family: 'secret', seen: { kind: 'github-token' }, values: seeds.map(seed => value(seed, more)), ...rest,
})

function setUp(t) {
  const { env } = fakeHome(t), r = makeRepo(t)
  let hour = 0
  // Each command is an hour later. files and history: findings; partly: those of `files` when the check does not come to its end.
  const run = async (command, args, checks) => {
    const { code, out } = await cli([command, '--dir', r.dir, ...args], { ...env, TECH_LEAD_NOW: `2026-12-24T${String(++hour).padStart(2, '0')}:00:00.000Z` }, { checks })
    return code === 0 ? out : { code, ...out }
  }
  const check = ({ files, history, partly }) => fakeCheck('leaks', async ctx => {
    const here = { wt: ctx.repo.worktrees.find(w => w.path === ctx.repo.top).id, name: 'files' }, made = (target, list) => ({ target, findings: list.map(make => make(target)) })
    return { done: [...(files ? [made(here, files)] : []), ...(history ? [made(HISTORY, history)] : [])], partial: partly ? [made(here, partly)] : [], targets: null }
  })
  return {
    scan: (state, ...args) => run('scan', ['--all', ...args], [check(state)]),
    judge: (...items) => run('judge', ['--json', JSON.stringify(items.map(({ id, rev, as = 'dismissed', reason = 'accepted-risk' }) => ({ id, rev, as, reason })))], [check({})]),
    store: async () => (await openProject(r.dir, { env, now: Date.parse('2026-12-25T00:00:00Z'), deadline: Date.now() + 60000, order: ['leaks'] })).store,
  }
}
const one = ({ items }) => { assert.equal(items.length, 1, JSON.stringify(items)); return items[0] }
const paths = ({ items }) => items.map(item => item.path)

test('a key in six files is one item: the loudest class, the first place, up to three others by name, all of them in seen', async t => {
  const { scan } = setUp(t), files = ['f', 'c', 'b', 'a', 'e', 'd'].map(name => at(`${name}.json`, [1]))
  const item = one(await scan({ files }))
  assert.deepEqual([item.path, item.cls, item.count, item.line], ['a.json', 'convenient', 1, 3])
  assert.equal(item.text, `'a.json' holds 1 keys; it is also in 'b.json', 'c.json', 'd.json' and 2 more${NO_COPY}`)
  assert.deepEqual(item.seen.places, ['b', 'c', 'd', 'e', 'f'].map(name => ({ path: `${name}.json`, line: 3 })))
  // One of them is a file whose key got away: the class of all, and no word that there is no copy.
  const pushed = one(await scan({ files: [...files, at('z.json', [1], { more: PUSHED })] }))
  assert.deepEqual([pushed.path, pushed.cls, pushed.text.includes(NO_COPY)], ['a.json', 'important', false])
})

test('each place whose path is not shown as it is is marked, the first one on the item', async t => {
  const { scan } = setUp(t), item = one(await scan({ files: [at('a', [1]), at('b ', [1]), at('c', [1])] }))
  assert.deepEqual([item.path, item.inexact, item.seen.places], ['a', undefined, [{ path: 'b', inexact: true, line: 3 }, { path: 'c', line: 3 }]])
  assert.equal(one(await scan({ files: [at('a ', [1]), at('c', [1])] })).inexact, true)
})

test('two keys in one file stay as they are; findings that share one of their keys are one item that tells of the others', async t => {
  const { scan } = setUp(t)
  assert.deepEqual(paths(await scan({ files: [at('a', [1]), at('a', [2], { rule: 'other' }), at('b', [3])] })).sort(), ['a', 'a', 'b'])
  const item = one(await scan({ files: [at('a', [1]), at('b', [1, 2]), at('c', [2])] }))
  assert.deepEqual([item.count, item.text], [2, `'a' holds 1 keys; it is also in 'b'; 1 other secret is in 'b' and 'c'${NO_COPY}`])
  const some = one(await scan({ files: [at('a', [1, 2, 3]), at('b', [1, 2])] }))
  assert.equal(some.text, `'a' holds 3 keys; 2 of them are also in 'b'${NO_COPY}`)
})

test('old versions: a file and its own old versions are one item, whose text says that they hold it too', async t => {
  const { scan } = setUp(t), older = { older: true }
  assert.equal(one(await scan({ files: [at('a', [1])], history: [at('a', [1])] })).text, `'a' holds 1 keys${NO_COPY}`, 'the version of now is no old one')
  assert.equal(one(await scan({ files: [at('a', [1])], history: [at('a', [1], { more: older })] })).text, `'a' holds 1 keys; old versions hold it too${NO_COPY}`)
  assert.equal(one(await scan({ files: [at('a', [1, 2])], history: [at('b', [1], { more: older })] })).text, `'a' holds 2 keys; old versions hold 1 of them too${NO_COPY}`)
  const gone = one(await scan({ files: [], history: [at('a', [1], { more: older }), at('b', [1], { more: older })] }))
  assert.equal(gone.text, `'a' holds 1 keys; it is also in old versions of 'b'${NO_COPY}`)
})

test('the first place is one of now, also when an old version is worse; of many places twenty are listed', async t => {
  const { scan } = setUp(t), more = { shipped: true }
  const item = one(await scan({ files: [at('tests/a.js', [1], { more, test: true })], history: [at('a.js', [1], { more: { ...more, older: true } })] }))
  assert.deepEqual([item.path, item.cls, item.seen.places], ['tests/a.js', 'urgent', [{ path: 'a.js', line: 3, old: true }]])
  assert.equal(item.text, `'tests/a.js' holds 1 keys; old versions hold it too`)
  const { seen, text } = one(await scan({ files: Array.from({ length: 30 }, (_, i) => at(`f${10 + i}`, [1])), history: [] }))
  assert.deepEqual([seen.places.length, seen.morePlaces, / and 26 more/.test(text)], [20, 9, true])
})

test('a dismissed item is quiet as a whole, also when a place goes; a new place, a new value or a worse class brings all of it back', async t => {
  const { scan, judge } = setUp(t), three = [at('a', [1]), at('b', [1]), at('c', [1])], item = one(await scan({ files: three }))
  const { changed } = await judge(item)
  assert.deepEqual(changed, [{ id: item.id, status: 'dismissed', cls: 'convenient' }])
  for (const files of [three, three.slice(1), three.slice(0, 1), three]) assert.deepEqual(paths(await scan({ files })), [])
  for (const files of [[...three, at('d', [1])], [at('a', [1, 2]), ...three.slice(1)], [...three.slice(0, 2), at('c', [1], { more: PUSHED })]]) {
    const back = one(await scan({ files }))
    assert.deepEqual([back.status, back.seen.places.length + 1 >= 3, back.rev === item.rev], ['open', true, false])
  }
  const fourth = one(await scan({ files: [...three, at('d', [1])] }))
  assert.equal(fourth.path, 'd', 'what is new comes first')
  await judge(fourth)
  assert.deepEqual(paths(await scan({ files: [...three, at('d', [1])] })), [])
})

test('a judgement can be changed afterwards, by the id and rev that were shown', async t => {
  const { scan, judge } = setUp(t), files = [at('a', [1]), at('b', [1])], item = one(await scan({ files }))
  await judge(item)
  assert.deepEqual((await judge({ ...item, as: 'important', reason: 'verified' })).changed, [{ id: item.id, status: 'important', cls: 'important' }])
  const again = one(await scan({ files }))
  assert.deepEqual([again.id, again.rev, again.cls, again.status], [item.id, item.rev, 'important', 'important'])
})

test('judge: an old rev, an unknown id and what is no judgement are refused as before, and nothing is saved', async t => {
  const { scan, judge } = setUp(t), item = one(await scan({ files: [at('a', [1]), at('b', [1])] }))
  await scan({ files: [at('a', [1]), at('b', [1]), at('c', [1])] })
  assert.equal((await judge(item)).reason, 'changed')
  assert.equal((await judge({ id: 'sec-00000000', rev: item.rev })).reason, 'unknown-id')
  const good = one(await scan({ files: [at('a', [1]), at('b', [1]), at('c', [1])] }))
  assert.equal((await judge(good, item)).reason, 'changed')
  for (const bad of [{ ...good, rev: 7 }, { ...good, as: 'x' }, { id: null, rev: good.rev }]) assert.equal((await judge(bad)).error, 'bad-judgement')
  assert.equal(one(await scan({ files: [at('a', [1]), at('b', [1]), at('c', [1])] })).status, 'open')
})

test('a partial target: the item keeps its id and rev, a new place brings a dismissed one back until it was saved and judged', async t => {
  const { scan, judge } = setUp(t), two = [at('a', [1]), at('b', [1])], item = one(await scan({ files: two }))
  const more = one(await scan({ partly: [...two, at('c', [1])] }))
  assert.deepEqual([more.id, more.rev, more.partial, more.seen.places.length], [item.id, item.rev, undefined, 2])
  await judge(item)
  assert.deepEqual(paths(await scan({ partly: two })), [])
  const back = one(await scan({ partly: [...two, at('c', [1])] }))
  assert.deepEqual([back.path, back.id, back.rev], ['c', item.id, item.rev])
  // Nothing of it is saved: it cannot be judged.
  const { scan: other } = setUp(t), fresh = one(await other({ partly: two }))
  assert.deepEqual([fresh.partial, 'rev' in fresh], [true, false])
  // One that was only seen in part joins no two saved items: judge would not know them as one.
  const { scan: third, judge: judgeThird } = setUp(t)
  await third({ files: [at('a', [1]), at('b', [2])] })
  const bridged = await third({ partly: [at('a', [1]), at('b', [2]), at('c', [1, 2])] })
  assert.equal(bridged.items.length, 2)
  assert.equal((await judgeThird(...bridged.items)).changed.length, 2)
})

test('an item in `stale`: only when nobody looked at the place whose step is shown', async t => {
  const { scan } = setUp(t)
  await scan({ files: [at('a', [1])], history: [at('gone', [2]), at('gone 2', [2])] })
  const half = await scan({ files: [at('a', [1])] })
  assert.deepEqual(half.items.map(item => [item.path, item.lastSeen]).sort(), [['a', undefined], ['gone', '2026-12-24']])
  assert.deepEqual(half.stale, half.items.filter(item => item.path === 'gone').map(({ id, rev }) => ({ id, rev })))
  // The old version was seen now, but the step is about the file.
  const { scan: old } = setUp(t)
  const older = [at('b', [1], { more: { shipped: true } })]
  await old({ files: [at('a', [1], { test: true })], history: older })
  const file = await old({ history: older })
  assert.deepEqual([one(file).path, one(file).lastSeen, file.stale.length], ['a', '2026-12-24', 1])
  // Of two places one was seen now, in a part of a scan.
  const { scan: other } = setUp(t)
  await other({ files: [at('a', [1]), at('b', [1])] })
  const seen = await other({ partly: [at('b', [1])] })
  // The other one is worse: its class counts, and nothing says that there is no copy.
  const { scan: third } = setUp(t)
  await third({ files: [at('b', [1, 2], { values: [value(1), value(2, PUSHED)] })] })
  const worse = one(await third({ partly: [at('a', [1])] }))
  assert.deepEqual([worse.path, worse.cls, worse.text], ['a', 'important', "'a' holds 1 keys; it is also in 'b'; 1 other secret is in 'b'"])
  assert.deepEqual([seen.stale, one(seen).path, one(seen).lastSeen, one(seen).seen.places], [[], 'b', undefined, [{ path: 'a', line: 3, lastSeen: '2026-12-24' }]])
})

test('what is only worth a line: it is counted as a place of the item, wakes nothing, and joins no two items', async t => {
  const { scan, judge } = setUp(t), test = more => at('tests/k.pem', [1], { test: true, seen: { kind: 'private-key' }, ...more })
  const item = one(await scan({ files: [at('a', [1])] }))
  const both = await scan({ files: [at('a', [1]), test()] })
  assert.deepEqual([one(both).rev, both.collapsed, one(both).seen.places], [item.rev, [], [{ path: 'tests/k.pem', line: 3 }]])
  await judge(item)
  const quiet = await scan({ files: [at('a', [1]), test()] })
  assert.deepEqual([quiet.items, quiet.collapsed.length], [[], 1])
  const apart = await scan({ files: [at('b', [2]), at('c', [3]), at('tests/k.pem', [2, 3], { test: true, seen: { kind: 'private-key' } })] })
  assert.deepEqual([apart.items.length, apart.collapsed.length], [2, 1])
})

test('what is saved stays one finding for each place', async t => {
  const { scan, store } = setUp(t)
  await scan({ files: [at('a', [1]), at('b', [1])] })
  assert.deepEqual((await store()).list().map(f => [f.path, f.text.includes('also')]).sort(), [['a', false], ['b', false]])
})
