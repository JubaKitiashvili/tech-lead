// tests/doctor/git-settings.test.mjs
// Settings of the project or of the owner that would run a program or hide something, through the command line of the
// doctor. The table of all settings that are fixed is in git-read.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { beside, fakeHome, makeRepo, plainGit, script } from './fixture.mjs'
import { password } from './config-fixture.mjs'
import { doctor } from './scan-fixture.mjs'
import { ago, cloned, gitAt, NOW, worktree } from './work-fixture.mjs'

// The items of a scan with nothing left open.
function scan(t, dir, group) {
  const { status, json, stdout } = doctor({ ...fakeHome(t).env, TECH_LEAD_NOW: new Date(NOW).toISOString() }, ['scan', group, '--quick', '--offline', '--dir', dir])
  assert.deepEqual([status, json?.state, json?.needs_you], [0, 'ok', []], stdout)
  return json.items
}
const DASH_M = ['log', '-1', '--raw', '--format=', '-m', 'refs/stash']

test('log.diffMerges: a stash on a merge runs no merge driver, and is not lost', t => {
  const r = makeRepo(t, { files: { a: '1\n', '.gitattributes': '* merge=mine\n' } }), ran = beside(r, 'ran')
  const commit = (text, name) => { r.write('a', text); return r.commit(name, { date: ago(40) }) }
  r.git('checkout', '-q', '-b', 'side'); commit('2\n', 'side')
  r.git('checkout', '-q', 'main'); commit('3\n', 'main')
  gitAt(r, 30, 'merge', '-q', '--no-commit', '-s', 'ours', 'side'); r.write('a', 'only in the stash\n'); r.git('add', 'a'); gitAt(r, 30, 'commit', '-q', '-m', 'both')
  r.git('update-ref', 'refs/stash', 'HEAD'); r.git('reset', '-q', '--hard', 'HEAD^1')
  r.git('config', 'merge.mine.driver', script(beside(r, 'driver'), `echo x >> '${ran}'; exit 1`))
  const stashes = () => scan(t, r.dir, 'work').filter(item => item.check === 'stashes').map(item => item.text)
  const usual = stashes()
  assert.equal(usual.length, 1)
  for (const how of ['remerge', 'off']) {
    r.git('config', 'log.diffMerges', how)
    assert.deepEqual(stashes(), usual, how)
  }
  assert.equal(fs.existsSync(ran), false)
  assert.equal(plainGit(r.dir, DASH_M).stdout, '')
  r.git('config', 'log.diffMerges', 'remerge')
  plainGit(r.dir, DASH_M)
  assert.equal(fs.existsSync(ran), true, 'the trap works')
})

test('color.grep and grep.column do not hide that the code ships a value', t => {
  const name = [['NEXT', 'PUBLIC'].join('_'), 'ADMIN_PASSWORD'].join('_')
  const r = makeRepo(t, { files: { 'package.json': '{}', '.gitignore': '.env.local\n', 'src/a.js': `f(process.env.${name})\n` } })
  r.write('.env.local', `${name}=${password('shipped')}\n`)
  const found = () => scan(t, r.dir, 'security').filter(item => item.check === 'public-names').map(item => [item.cls, item.text])
  const usual = found()
  assert.ok(usual.some(([, text]) => /the code reads it/.test(text)), JSON.stringify(usual))
  for (const [key, value] of [['color.grep', 'always'], ['grep.column', 'true']]) {
    r.git('config', key, value)
    assert.deepEqual(found(), usual, key)
    r.git('config', '--unset', key)
  }
})

test('status.showStash: a left-over worktree is still clean when there is a stash', t => {
  const r = cloned(t).away()
  worktree(r, 'free', 31)
  r.write('base.txt', 'stashed\n'); gitAt(r, 2, 'stash', 'push', '-q')
  const left = () => scan(t, r.dir, 'work').filter(item => item.check === 'worktrees').map(item => item.text)
  const usual = left()
  assert.equal(usual.length, 1)
  r.git('config', 'status.showStash', 'true')
  assert.deepEqual(left(), usual)
})
