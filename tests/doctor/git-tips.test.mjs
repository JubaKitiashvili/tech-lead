// What git can still read of a damaged repository: git-tips.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { idsInLogs, typesOf, walkApart } from '../../scripts/lib/doctor/git-tips.mjs'
import { openRepo } from '../../scripts/lib/doctor/git-read.mjs'
import { beside, makeRepo } from './fixture.mjs'

const objectFile = (r, oid) => path.join(r.dir, '.git/objects', oid.slice(0, 2), oid.slice(2))

test('typesOf gives the same answers beside a damaged object as without one, through tags of tags', async t => {
  const r = makeRepo(t, { files: { a: 'a' } }), base = r.git('rev-parse', 'HEAD'), blob = r.git('rev-parse', 'HEAD:a')
  r.write('b', 'b'); const lost = r.commit('lost'); r.git('checkout', '-q', '--detach', base)
  const tag = (name, to) => { r.git('tag', '-a', '-m', name, name, to); return r.git('rev-parse', name) }
  const whole = tag('whole', base), nested = tag('nested', 'whole'), ofBlob = tag('of-blob', blob), bad = tag('bad', lost), badNested = tag('bad-nested', 'bad')
  const asked = [bad, whole, lost, nested, '1'.repeat(40), ofBlob, badNested, base, whole], { git } = await openRepo(r.dir)
  fs.chmodSync(objectFile(r, lost), 0o644)
  for (const damage of [() => fs.writeFileSync(objectFile(r, lost), 'other'), () => fs.writeFileSync(objectFile(r, lost), ''), () => fs.rmSync(objectFile(r, lost))]) {
    damage()
    assert.deepEqual(await typesOf(git, asked), [null, 'commit', null, 'commit', null, 'blob', null, 'commit', 'commit'])
  }
  assert.deepEqual(await typesOf(git, []), [])
})

test('walkApart walks every id that can be, nothing twice, and stops at any other error', async () => {
  const calls = [], walk = bad => async input => { const [ids, not] = [/^[^^]/, /^\^/].map(kind => input.split('\n').filter(line => kind.test(line))); calls.push([ids.join(''), not.join('')]); if (ids.some(id => bad.includes(id))) throw Object.assign(new Error('x'), { code: 128 }) }
  assert.equal(await walkApart(['a', 'b', 'c', 'd'], walk(['c'])), false)
  assert.deepEqual(calls, [['abcd', ''], ['ab', ''], ['cd', '^a^b'], ['c', '^a^b'], ['d', '^a^b']])
  assert.equal(await walkApart(['a', 'b'], walk([])), true)
  assert.equal(await walkApart([], walk([])), true)
  await assert.rejects(walkApart(['a', 'b'], async () => { throw Object.assign(new Error('x'), { code: 'TIMEOUT' }) }), { code: 'TIMEOUT' })
})

test('idsInLogs: from and to of each entry, of linked worktrees too, and no id in a message', async t => {
  const r = makeRepo(t), first = r.git('rev-parse', 'HEAD'), said = '2'.repeat(40)
  r.write('b', 'b'); const second = r.commit(said)
  r.git('worktree', 'add', '-q', '--detach', beside(r, 'other')); r.git('-C', beside(r, 'other'), 'commit', '-q', '--allow-empty', '-m', 'there')
  const third = r.git('-C', beside(r, 'other'), 'rev-parse', 'HEAD'), repo = await openRepo(r.dir)
  const { ids, isWhole } = idsInLogs(repo)
  assert.deepEqual([[...ids].sort(), isWhole], [[first, second, third].sort(), true])
  const log = path.join(r.dir, '.git/logs/HEAD'), text = fs.readFileSync(log)
  fs.rmSync(log); fs.symlinkSync('/etc/hosts', log)
  assert.equal(idsInLogs(repo).isWhole, false, 'a link')
  fs.rmSync(log); fs.writeFileSync(log, text); fs.mkdirSync(path.join(r.dir, '.git/reftable'))
  assert.equal(idsInLogs(repo).isWhole, false, 'kept in another form')
})
