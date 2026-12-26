// tests/doctor/delete-rules.test.mjs
// skills/doctor/scripts/delete-rules.mjs: deletes permission rules by the numbers that the scan prints, and never shows a rule.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fakeHome, makeRepo, tempDir } from './fixture.mjs'
import { ROOT } from '../helpers.mjs'

const SCRIPT = path.join(ROOT, 'skills/doctor/scripts/delete-rules.mjs')
const FILE = '.claude/settings.json'
const rule = n => `Bash(tool-${n}:*)`
const settings = (allow, deny = []) => ({ model: 'opus', permissions: { allow, deny }, env: { A: '1' } })
const json = value => `${JSON.stringify(value, null, 2)}\n`
const upTo = n => Array.from({ length: n }, (_, i) => rule(i + 1))

// No output may hold a part of a rule, whatever happens.
function run(cwd, args, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/var/empty', ...env } })
  assert.doesNotMatch(r.stdout + r.stderr, /tool-|Bash/)
  return { status: r.status, out: r.stdout.trim(), err: r.stderr }
}

function folder(t, text) {
  const dir = tempDir(t), file = path.join(dir, FILE)
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, text)
  return { dir, file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) }
}

test('numbers and ranges, as the scan prints them, go from one list; all else stays', t => {
  const { dir, read } = folder(t, json(settings(upTo(8), upTo(3))))
  assert.deepEqual(run(dir, [FILE, 'allow', '1, 3 to 5, 8']), { status: 0, out: '5 deleted, 3 left (allow)', err: '' })
  assert.deepEqual(read(), settings([rule(2), rule(6), rule(7)], upTo(3)))
})

test('indentation, the last line break and the mode of the file stay', t => {
  for (const text of [`${JSON.stringify(settings(upTo(2)), null, '\t')}`, json(settings(upTo(2)))]) {
    const { dir, file } = folder(t, text)
    fs.chmodSync(file, 0o600)
    assert.equal(run(dir, [FILE, 'allow', '1']).status, 0)
    assert.equal(fs.readFileSync(file, 'utf8'), text.replace(/\s*"Bash\(tool-1:\*\)",/, ''))
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  }
})

test('~/ is the home folder', t => {
  const { home, env } = fakeHome(t), file = path.join(home, FILE)
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, json(settings(upTo(2))))
  assert.equal(run('/', [`~/${FILE}`, 'allow', '2'], env).out, '1 deleted, 1 left (allow)')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), settings([rule(1)]))
})

test('while the staged copy differs nothing is changed; once they are the same it works and asks to stage the file', t => {
  const r = makeRepo(t, { files: { [FILE]: json(settings([], upTo(4))) } }), working = json(settings([], [1, 2, 4].map(rule)))
  r.write(FILE, working)
  const refused = run(r.dir, [FILE, 'deny', '3'])
  assert.equal(refused.status, 3)
  assert.match(refused.out, /^not changed: .*staged copy/)
  assert.equal(fs.readFileSync(path.join(r.dir, FILE), 'utf8'), working)

  r.git('add', FILE)
  assert.match(run(path.join(r.dir, '.claude'), [path.join(r.dir, FILE), 'deny', '3']).out, /^1 deleted, 2 left \(deny\); git tracks the file: stage it now/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.dir, FILE), 'utf8')), settings([], [rule(1), rule(2)]))
})

test('a change that git was told to overlook is seen too', t => {
  const r = makeRepo(t, { files: { [FILE]: json(settings(upTo(3))) } })
  r.git('update-index', '--skip-worktree', FILE)
  r.write(FILE, json(settings(upTo(2))))
  assert.equal(run(r.dir, [FILE, 'allow', '2']).status, 3)
})

test('an untracked file in a repository has no staged copy', t => {
  const r = makeRepo(t, { files: { 'a.txt': 'a' } })
  r.write(FILE, json(settings(upTo(2))))
  assert.equal(run(r.dir, [FILE, 'allow', '2']).out, '1 deleted, 1 left (allow)')
})

test('whatever does not fit changes nothing, and says why in fixed words', t => {
  const text = json(settings(upTo(3)))
  const { dir, file } = folder(t, text)
  for (const args of [[FILE, 'allow', '4'], [FILE, 'allow', '0'], [FILE, 'allow', '1, 9'], [FILE, 'allow', '3 to 2'], [FILE, 'allow', '1 (allow)'], [FILE, 'allow', ''],
    [FILE, 'env', '1'], [FILE, 'ask', '1'], [FILE, 'allow'], [FILE, 'allow', '1', '2'], ['none.json', 'allow', '1'], []]) {
    const r = run(dir, args)
    assert.ok(r.status === 2 || r.status === 3, args.join(' '))
    assert.match(r.out, /^not changed: /)
    assert.equal(r.err, '')
    assert.equal(fs.readFileSync(file, 'utf8'), text)
  }
  fs.writeFileSync(file, `{"permissions": {"allow": ["${rule(1)}" oops`)
  assert.match(run(dir, [FILE, 'allow', '1']).out, /^not changed: /)
})
