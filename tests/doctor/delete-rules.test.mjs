// tests/doctor/delete-rules.test.mjs
// skills/doctor/scripts/delete-rules.mjs: deletes permission rules by the numbers that the scan prints, and never shows a rule.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beside, fakeHome, gitHas, makeRepo, plainGit, script, tempDir } from './fixture.mjs'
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

test('a write that fails half way leaves the file as it was, and no other file', t => {
  const text = json(settings(upTo(4000)))
  const { dir, file } = folder(t, text)
  // A limit for the size of a file, 8 KiB, stands for a full disk.
  const r = spawnSync('/bin/sh', ['-c', 'ulimit -f 16; exec "$@"', 'sh', process.execPath, SCRIPT, FILE, 'allow', '1'], { cwd: dir, encoding: 'utf8' })
  assert.deepEqual([r.status, r.stdout, r.stderr], [3, 'not changed: the file could not be written\n', ''])
  assert.equal(fs.readFileSync(file, 'utf8'), text)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json'])
})

test('a link stays a link; a file with a second hard link or without the right to write is left alone', t => {
  const text = json(settings(upTo(2)))
  const { dir, file } = folder(t, text), real = path.join(dir, 'real.json')
  fs.renameSync(file, real)
  fs.symlinkSync(real, file)
  assert.equal(run(dir, [FILE, 'allow', '1']).status, 0)
  assert.ok(fs.lstatSync(file).isSymbolicLink())
  assert.deepEqual(JSON.parse(fs.readFileSync(real, 'utf8')), settings([rule(2)]))

  fs.writeFileSync(real, text)
  fs.linkSync(real, path.join(dir, 'second.json'))
  assert.match(run(dir, [FILE, 'allow', '1']).out, /^not changed: .*hard link/)
  fs.rmSync(path.join(dir, 'second.json'))
  fs.chmodSync(real, 0o400)
  assert.equal(run(dir, [FILE, 'allow', '1']).status, 3)
  assert.equal(fs.readFileSync(real, 'utf8'), text)
})

test('a key that stands twice, at any level and however it is written: nothing is changed', t => {
  const list = `["${rule(1)}", "${rule(2)}"]`
  for (const text of [`{"permissions": {"allow": ${list}, "allow": ${list}}}`, `{"permissions": {"allow": ${list}, "\\u0061llow": ${list}}}`,
    `{"permissions": {"allow": ${list}}, "permissions": {"allow": ${list}}}`, `{"permissions": {"allow": ${list}}, "a": [{"b": 1, "b": 2}]}`]) {
    const { dir, file } = folder(t, text), r = run(dir, [FILE, 'allow', '1'])
    assert.equal(r.status, 3)
    assert.match(r.out, /^not changed: .*twice/)
    assert.equal(fs.readFileSync(file, 'utf8'), text)
  }
  const { dir } = folder(t, `{"permissions": {"allow": ${list}}, "a": [{"b": 1}, {"b": 2}], "c": {"b": "a"}}`)
  assert.equal(run(dir, [FILE, 'allow', '1']).status, 0)
})

test('Windows line ends stay', t => {
  const crlf = value => json(value).replaceAll('\n', '\r\n')
  const { dir, file } = folder(t, crlf(settings(upTo(2))))
  assert.equal(run(dir, [FILE, 'allow', '1']).status, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), crlf(settings([rule(2)])))
})

test('a project with a folder named ~: the file in the home folder is not taken for its file', t => {
  const { home, env } = fakeHome(t), own = path.join(home, FILE), text = json(settings(upTo(3)))
  fs.mkdirSync(path.dirname(own))
  fs.writeFileSync(own, text)
  const r = makeRepo(t, { files: { [`~/${FILE}`]: json(settings(upTo(2))), 'sub/a': 'a' } }), theirs = path.join(r.dir, '~', FILE)
  for (const cwd of [r.dir, path.join(r.dir, 'sub')]) {
    const refused = run(cwd, [`~/${FILE}`, 'allow', '1'], env)
    assert.equal(refused.status, 3)
    assert.match(refused.out, /^not changed: the project has a folder named ~/)
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(theirs, 'utf8')), settings(upTo(2)))
  assert.match(run(r.dir, [`./~/${FILE}`, 'allow', '1'], env).out, /^1 deleted, 1 left \(allow\); git tracks the file/)
  assert.deepEqual(JSON.parse(fs.readFileSync(theirs, 'utf8')), settings([rule(2)]))
  assert.equal(fs.readFileSync(own, 'utf8'), text)
  assert.equal(run(r.dir, [own, 'allow', '1'], env).status, 0)
})

test('a link in the project that leads out of it: nothing is changed, whatever holds the file at its end', t => {
  const text = json(settings(upTo(3)))
  for (const isTracked of [false, true]) {
    const owner = isTracked ? makeRepo(t, { files: { 'settings.json': text } }).dir : tempDir(t), own = path.join(owner, 'settings.json')
    fs.writeFileSync(own, text)
    const folderLink = r => { fs.rmSync(path.join(r, '.claude'), { recursive: true, force: true }); fs.symlinkSync(owner, path.join(r, '.claude')) }
    const fileLink = r => { fs.rmSync(path.join(r, FILE), { force: true }); fs.symlinkSync(own, path.join(r, FILE)) }
    for (const link of [folderLink, fileLink]) {
      const repo = makeRepo(t, { files: { [FILE]: text, 'sub/a': 'a' } }).dir, { dir: plain } = folder(t, text)
      link(repo); link(plain)
      for (const [cwd, name] of [[repo, FILE], [path.join(repo, 'sub'), `../${FILE}`], ['/', path.join(repo, FILE)], [plain, FILE]]) {
        const r = run(cwd, [name, 'allow', '2'])
        assert.deepEqual([r.status, r.out], [3, 'not changed: the path leads out of the project through a link'], `${link.name} ${name}`)
      }
    }
    assert.equal(fs.readFileSync(own, 'utf8'), text)
  }
})

test('a project that is opened through a link, and a link that stays in the project', t => {
  const text = json(settings(upTo(3))), after = settings([rule(1), rule(3)])
  for (const inRepo of [true, false]) {
    for (const nameOf of [() => FILE, link => path.join(link, FILE)]) {
      const dir = inRepo ? makeRepo(t, { files: { [FILE]: text } }).dir : folder(t, text).dir, link = path.join(tempDir(t), 'link')
      fs.symlinkSync(dir, link)
      assert.match(run(link, [nameOf(link), 'allow', '2']).out, /^1 deleted, 2 left/)
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')), after)
    }
  }
  const r = makeRepo(t, { files: { 'agents/settings.json': text } })
  fs.symlinkSync('agents', path.join(r.dir, '.claude'))
  assert.match(run(r.dir, [FILE, 'allow', '2']).out, /^1 deleted, 2 left/)
})

test('a file of the owner that is named in full may lie behind a link', t => {
  const r = makeRepo(t, { files: { a: 'a' } }), { dir } = folder(t, json(settings(upTo(3)))), config = path.join(tempDir(t), 'config')
  fs.symlinkSync(path.join(dir, '.claude'), config)
  assert.match(run(r.dir, [path.join(config, 'settings.json'), 'allow', '2']).out, /^1 deleted, 2 left/)
})

// ---------------------------------------------------------------- nothing of the repository runs

test('a staged copy that this clone does not hold is not fetched', t => {
  const r = makeRepo(t, { files: { [FILE]: json(settings(upTo(3))) } }), ran = beside(r, 'ran'), oid = r.git('rev-parse', `:${FILE}`)
  for (const [key, value] of [['extensions.partialClone', 'origin'], ['remote.origin.url', 'ssh://git@example.invalid/x.git'], ['remote.origin.promisor', 'true'], ['core.sshCommand', script(beside(r, 'ssh'), `echo x >> '${ran}'; exit 1`)]]) r.git('config', key, value)
  r.git('config', 'core.repositoryFormatVersion', '1')
  fs.rmSync(path.join(r.dir, '.git/objects', oid.slice(0, 2), oid.slice(2)))
  const { status, out } = run(r.dir, [FILE, 'allow', '2'])
  assert.equal(status, 3)
  assert.match(out, gitHas(2, 45) ? /^not changed: the staged copy of the file could not be read/ : /^not changed: git could not say/)
  assert.equal(fs.existsSync(ran), false)
  plainGit(r.dir, ['cat-file', 'blob', oid])
  assert.equal(fs.existsSync(ran), true, 'the trap works')
})

test('no git of the project is run, for its own file and for the one in the home folder', t => {
  const { home, env } = fakeHome(t)
  fs.mkdirSync(path.join(home, '.claude'))
  const r = makeRepo(t, { files: { [FILE]: json(settings(upTo(3))) } }), ran = beside(r, 'ran')
  for (const bin of ['node_modules/.bin', 'tools']) {
    script(path.join(r.dir, bin, 'git'), `echo x >> '${ran}'; exit 1`)
    const PATH = `${path.join(r.dir, bin)}:${process.env.PATH}`
    fs.writeFileSync(path.join(home, FILE), json(settings(upTo(3))))
    r.write(FILE, json(settings(upTo(3))))
    assert.match(run(r.dir, [FILE, 'allow', '3'], { ...env, PATH }).out, /^1 deleted, 2 left/, bin)
    assert.match(run(r.dir, [`~/${FILE}`, 'allow', '3'], { ...env, PATH }).out, /^1 deleted, 2 left/, bin)
  }
  assert.equal(fs.existsSync(ran), false)
})
