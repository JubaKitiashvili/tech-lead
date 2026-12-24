// tests/doctor/git-read.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import v8 from 'node:v8'
import vm from 'node:vm'
import { spawn, spawnSync } from 'node:child_process'
import { findRoots, openRepo, readBlobs, readGit } from '../../scripts/lib/doctor/git-read.mjs'
import { fakeHome, makeRepo, script, tempDir, treeHash } from './fixture.mjs'

const MB = 1024 * 1024
const STATUS = ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames']
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const beside = (r, name) => path.join(path.dirname(r.dir), name)
// git without any of the protection, to show that a trap works.
const plainGit = (cwd, args, env = {}) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/var/empty', ...env } })
const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
// An environment whose git is a script in front of the real one. body runs first and sees "$@".
function gitInFront(t, body) {
  const { env } = fakeHome(t), bin = tempDir(t)
  script(path.join(bin, 'git'), `[ "$1" = --exec-path ] && { echo '${bin}'; exit; }\n${body}\nexec '${REAL_GIT}' "$@"`)
  return { ...env, PATH: `${bin}:${env.PATH}` }
}
// Runs any command with the environment that readGit gives to git, past the list of commands:
// what the settings alone hold off.
const underSettings = (t, dir, command, more = false) =>
  readGit(dir, STATUS, { env: gitInFront(t, `for a; do if [ "$a" = status ]; then ${more ? '' : 'exec '}'${REAL_GIT}' -C '${dir}' ${command}\nexit; fi; done`) })

// ---------------------------------------------------------------- nothing runs

// A repository, a linked worktree and a submodule in which every program git could start is a
// script that adds its name to the file `ran`.
function hostile(t) {
  const r = makeRepo(t, { files: {
    'a.normal': 'a\n', 'a.equals': 'a\n', 'a.empty': 'a\n', 'a.linked': 'a\n', 'a.proc': 'a\n', 'a.txt': 'a\n',
    '.gitattributes': '*.normal filter=normal\n*.equals filter=a=b\n*.empty filter=\n*.linked filter=linked\n*.proc filter=proc\n*.txt diff=text\n',
  } })
  const ran = beside(r, 'ran'), linked = beside(r, 'linked')
  const trap = (name, cat) => script(beside(r, `traps/${name}`), `echo ${name} >> '${ran}'\n${cat ? 'cat' : 'exit 1'}`)

  const sub = makeRepo(t, { files: { 's.sub': 's\n', '.gitattributes': '*.sub filter=sub\n' } })
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.dir, 'sub')
  // A commit with a signature, so that a request to show it starts the checker.
  const signed = r.git('cat-file', 'commit', r.commit('sub')).replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n')
  fs.writeFileSync(beside(r, 'commit'), `${signed}\n`)
  r.git('update-ref', 'refs/heads/main', r.git('hash-object', '-t', 'commit', '-w', beside(r, 'commit')))
  r.git('worktree', 'add', '-q', linked)

  r.git('-C', path.join(r.dir, 'sub'), 'config', 'filter.sub.clean', trap('submodule-clean', true))
  r.git('-C', path.join(r.dir, 'sub'), 'config', 'core.fsmonitor', trap('submodule-fsmonitor'))
  fs.appendFileSync(path.join(r.dir, '.git/config'), [
    `[filter "normal"]\n\tclean = ${trap('clean', true)}\n\trequired = true`,
    `[filter "a=b"]\n\tclean = ${trap('clean-equals', true)}`,
    `[filter ""]\n\tclean = ${trap('clean-empty', true)}`,
    `[filter "proc"]\n\tprocess = ${trap('process')}`,
    `[diff "text"]\n\ttextconv = ${trap('textconv')}\n\tcommand = ${trap('diff-command')}`,
    `[diff]\n\texternal = ${trap('diff-external')}`,
    `[core]\n\tfsmonitor = ${trap('fsmonitor')}\n\thooksPath = ${beside(r, 'hooks')}\n\tpager = ${trap('pager')}\n\tsshCommand = ${trap('ssh')}`,
    `[log]\n\tshowSignature = true\n[format]\n\tpretty = %G?\n[gpg]\n\tprogram = ${trap('gpg')}`,
    `[credential]\n\thelper = ${trap('credential')}\n[status]\n\tsubmoduleSummary = true\n`,
  ].join('\n'))
  fs.appendFileSync(path.join(r.dir, '.git/config'), ['named', ''].map(name =>
    `[hook "${name}"]\n\tevent = post-index-change\n\tcommand = ${trap(`config-hook-${name || 'empty'}`)}\n`).join(''))
  for (const hook of ['post-index-change', 'reference-transaction', 'post-checkout', 'pre-auto-gc']) {
    fs.mkdirSync(beside(r, 'hooks'), { recursive: true })
    fs.copyFileSync(trap(`hook-${hook}`), path.join(beside(r, 'hooks'), hook))
  }
  r.git('config', 'extensions.worktreeConfig', 'true')
  r.git('-C', linked, 'config', '--worktree', 'filter.linked.clean', trap('clean-linked', true))
  fs.rmSync(ran, { force: true })

  // Same size and content, another mtime: git has to run the filters to compare.
  const old = new Date(Date.now() - 9e6)
  for (const dir of [r.dir, linked, path.join(r.dir, 'sub')]) {
    for (const name of fs.readdirSync(dir)) if (/^[as]\./.test(name)) fs.utimesSync(path.join(dir, name), old, old)
  }
  const names = () => (fs.existsSync(ran) ? [...new Set(fs.readFileSync(ran, 'utf8').trim().split('\n'))].sort() : [])
  return { ...r, ran, linked, names, env: fakeHome(t).env }
}

test('a hostile repository runs nothing', async t => {
  const r = hostile(t)
  const repo = await openRepo(r.dir, { env: r.env })
  assert.equal(repo.worktrees.length, 2)
  for (const w of repo.worktrees) await repo.gitIn(w.path, STATUS)
  assert.match(await repo.git(['log', '-1', '--format=%H']), /^[0-9a-f]{40}$/)
  await repo.git(['log', '-1'])
  await repo.git(['log', '--raw', '-z', '--format='])
  await repo.git(['grep', '--cached', '-zoawE', 'a'])
  await readBlobs(r.dir, [await repo.git(['rev-parse', 'HEAD:a.normal'])], () => {}, { env: r.env })
  await readGit(r.linked, STATUS, { env: r.env })
  assert.deepEqual(r.names(), [])
  assert.equal(fs.existsSync(r.ran), false)
})

test('the fixture can fail: plain git status does run the filter', t => {
  const r = hostile(t)
  plainGit(r.dir, ['-c', 'core.fsmonitor=false', 'status']) // ends early: the process filter breaks off
  plainGit(r.dir, ['-c', 'core.fsmonitor=false', '-c', 'filter.proc.process=', 'status'])
  for (const name of ['clean', 'clean-equals', 'clean-empty', 'process', 'submodule-clean']) assert.ok(r.names().includes(name), `${name}: ${r.names()}`)
  assert.ok(!r.names().includes('clean-linked'))
  plainGit(r.linked, ['status'])
  plainGit(r.dir, ['-c', 'filter.proc.process=', 'status'])
  plainGit(r.dir, ['log', '-1'])
  for (const name of ['clean-linked', 'fsmonitor', 'submodule-fsmonitor', 'gpg', 'hook-post-index-change', 'config-hook-named', 'config-hook-empty']) assert.ok(r.names().includes(name), `${name}: ${r.names()}`)
})

test('a filter whose name is not valid UTF-8 is UNSAFE_CONFIG', async t => {
  const r = makeRepo(t)
  fs.appendFileSync(path.join(r.dir, '.git/config'), Buffer.concat([Buffer.from('[filter "x'), Buffer.from([0xff]), Buffer.from('"]\n\tclean = false\n')]))
  await assert.rejects(openRepo(r.dir), { code: 'UNSAFE_CONFIG' })
  await assert.rejects(readGit(r.dir, STATUS), { code: 'UNSAFE_CONFIG' })
})

test('hooks run neither from the hooks folder nor from the config, whatever the command', async t => {
  const r = hostile(t)
  await underSettings(t, r.dir, 'update-index --refresh').catch(() => {})
  assert.deepEqual(r.names(), [])
  plainGit(r.dir, ['-c', 'filter.proc.process=', 'update-index', '--refresh'])
  for (const name of ['hook-post-index-change', 'config-hook-named', 'config-hook-empty']) assert.ok(r.names().includes(name), `${name}: ${r.names()}`)
})

test('the project cannot ask for a look into its submodules', async t => {
  const r = hostile(t), sub = path.join(r.dir, 'sub')
  r.git('config', 'diff.submodule', 'log')
  r.git('-C', sub, '-c', 'core.fsmonitor=false', '-c', 'filter.sub.clean=', 'commit', '-q', '--allow-empty', '-m', 'inner')
  const LONG = ['status', '--ignore-submodules=dirty']
  assert.match(plainGit(r.dir, ['-c', 'filter.proc.process=', ...LONG]).stdout, /Submodule/)
  assert.doesNotMatch(await underSettings(t, r.dir, LONG.join(' ')), /Submodule/)
  assert.match(plainGit(r.dir, ['diff', '--no-ext-diff', '--ignore-submodules=dirty', '--', 'sub']).stdout, /^Submodule sub/m)
  assert.doesNotMatch(await underSettings(t, r.dir, 'diff --no-ext-diff --ignore-submodules=dirty -- sub'), /^Submodule sub/m)
})

test('only the commands and options that the doctor needs reach git', async t => {
  const repo = await openRepo(makeRepo(t, { files: { a: 'a\n' }, remote: 'https://example.com/r' }).dir)
  const REFUSED = [
    [], ['diff'], ['diff-files'], ['diff-index', 'HEAD'], ['diff-tree', 'HEAD'], ['show'], ['blame', 'a'], ['whatchanged'], ['describe', '--dirty'], ['read-tree', 'HEAD'],
    ['update-index', '--refresh'], ['merge-tree', 'a', 'b'], ['stash', 'list'], ['fetch'], ['gc'], ['no-such-command'], ['-c', 'x.y=z', 'status'],
    // status: long form, a look into submodules, abbreviations
    ['status'], ['status', '--short'], ...['-v', '-vz', '--verbose', '--verb', '--ignore-submodules=none', '--ignore-submodules=untracked', '--ignore-sub=none', '--no-ignore-submodules', '--no-ignore-sub'].map(o => [...STATUS, o]),
    // log: whatever prints a patch, checks a signature or takes a format of the project
    ...['-p', '-u', '--patch', '-U3', '--unified=3', '--patch-with-raw', '--patch-with-stat', '-L1,1:a', '-W', '--binary', '--cc', '-c', '--remerge-diff', '--word-diff', '--color-words',
      '--submodule=diff', '--diff-merges=on', '--ext-diff', '--textconv', '--show-signature', '--alternate-refs', '--format=%G?', '--format=%H %+GS', '--pretty=format:%GK',
      '--format=%H\n%G?', '--format=mine', '--pretty=mine', '--format=%(describe)', '--output=x'].map(o => ['log', o]),
    ['rev-list', '--format=%G?', 'HEAD'], ['rev-list', '--alternate-refs'], ['for-each-ref', '--format=%(signature)'], ['for-each-ref', '--sort=signature'], ['for-each-ref', '--format=%(describe)'],
    ...['--textconv', '--filters', '--textc', '--filt'].map(o => ['cat-file', o, 'HEAD:a']), ['cat-file', '--batch', '--filters'], ['cat-file', '--batch', '--batch-all-objects'],
    ...['--textconv', '--textc', '-O', '-Oless', '-zO', '--open-files-in-pager', '--open-f=x', '--recurse-submodules', '--no-index', '-f'].map(o => ['grep', '--cached', o, 'a']), ['grep', 'a'],
    // what writes
    ['config', 'a.b', 'c'], ['config', '--unset', 'a.b'], ['config', '--edit'], ['config', '--get', '--file', 'x', 'a.b'], ['remote', 'add', 'x', 'y'], ['remote', 'update'], ['remote', '-v', 'update'],
    ['worktree', 'prune'], ['worktree'], ['symbolic-ref', 'HEAD', 'refs/heads/x'], ['symbolic-ref', '-d', 'HEAD'], ['commit-tree', 'HEAD^{tree}', '-m', 'x'], ['commit-tree', '-S', 'HEAD^{tree}'],
  ]
  for (const args of REFUSED) await assert.rejects(repo.git(args), TypeError, args.join(' '))
  await assert.rejects(repo.git(STATUS, { env: {} }), TypeError)

  const ALLOWED = [
    [...STATUS, '--ignore-submodules=dirty'], ['log', '--raw', '-z', '-c', '--no-renames', '--no-abbrev', '--ignore-submodules=none', '--format=', 'HEAD', '--not', '--remotes=origin'],
    ['log', '-1', '--format=%H%x00%ct'], ['rev-list', '--parents', '--timestamp', '--branches', '--stdin', '--not', '--remotes=origin'], ['rev-list', '--objects', '--all', '--reflog', '--missing=print'],
    ['rev-list', '--count', 'HEAD..HEAD'], ['cat-file', '--batch-check'], ['ls-files', '-s', '-z'], ['ls-files', '-v'], ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], ['ls-tree', '-z', '-r', 'HEAD'],
    ['check-attr', '-z', '--stdin', 'filter'], ['grep', '--cached', '--no-textconv', '-zoawE', 'a'], ['grep', '--cached', '-e', 'a'], ['for-each-ref', '--format=%(refname)'], ['merge-base', '--is-ancestor', 'HEAD', 'HEAD'],
    ['cherry', 'HEAD', 'HEAD'], ['remote', 'get-url', '--push', '--all', 'origin'], ['config', '--get', 'core.bare'], ['worktree', 'list'], ['symbolic-ref', 'HEAD'],
  ]
  for (const args of ALLOWED) await repo.git(args, { input: '' })
})

test('vars: only names that cannot undo the protection; commit-tree writes where they say', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), objects = tempDir(t)
  const repo = await openRepo(r.dir)
  for (const name of ['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_99', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'PATH']) {
    await assert.rejects(repo.git(['rev-parse', 'HEAD'], { vars: { [name]: 'x' } }), TypeError, name)
  }
  const before = treeHash(r.dir)
  const who = role => ({ [`GIT_${role}_NAME`]: 'z', [`GIT_${role}_EMAIL`]: 'z@example.com', [`GIT_${role}_DATE`]: '1000000000 +0000' })
  const vars = { ...who('AUTHOR'), ...who('COMMITTER'), GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(r.dir, '.git/objects') }
  const oid = await repo.git(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', '-squashed'], { vars })
  assert.match(await repo.git(['cat-file', '-p', oid], { vars }), /^author z <z@example.com> 1000000000 \+0000$/m)
  assert.equal(treeHash(r.dir), before)
})

test('a partial clone fetches nothing', async t => {
  const up = makeRepo(t, { files: { 'a.txt': 'a\n' } })
  up.git('config', 'uploadpack.allowFilter', 'true')
  const dir = beside(up, 'partial'), ran = beside(up, 'ran')
  up.git('clone', '-q', '--no-checkout', '--filter=blob:none', `file://${up.dir}`, dir)
  up.git('-C', dir, 'config', 'remote.origin.uploadpack', script(beside(up, 'pack'), `touch '${ran}'; exit 1`))
  const oid = up.git('rev-parse', 'HEAD:a.txt')

  const repo = await openRepo(dir)
  assert.equal(repo.partial, true)
  await assert.rejects(repo.git(['cat-file', '-p', oid]), { code: 128 })
  const got = []
  await readBlobs(dir, [oid], (...a) => { got.push(a) })
  assert.deepEqual(got, [[oid, null]])
  assert.equal(fs.existsSync(ran), false)

  plainGit(dir, ['cat-file', '-p', oid])
  assert.equal(fs.existsSync(ran), true, 'the trap works')
})

test('reads change no byte', async t => {
  const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`d${i % 3}/f${i}`, `${i}\n`]))
  const r = makeRepo(t, { files }), linked = beside(r, 'linked')
  r.git('worktree', 'add', '-q', linked)
  for (const dir of [r.dir, linked]) {
    r.git('-C', dir, 'config', 'core.untrackedCache', 'true')
    r.git('-C', dir, 'update-index', '--split-index', '--force-untracked-cache')
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n')
  }
  // Every date in the past, git's own files too, and one file as new as the index.
  const age = (dir, date) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) fs.utimesSync(path.join(e.parentPath, e.name), date, date)
  }
  age(path.dirname(r.dir), new Date(Date.now() - 9e8))
  for (const index of [path.join(r.dir, '.git/index'), path.join(r.dir, '.git/worktrees/linked/index')]) fs.utimesSync(index, new Date(), new Date())
  fs.writeFileSync(path.join(r.dir, 'd0/f0'), '0\n')

  const before = treeHash(path.dirname(r.dir))
  for (const dir of [r.dir, linked]) {
    const repo = await openRepo(dir)
    for (const w of repo.worktrees) await repo.gitIn(w.path, STATUS)
    await repo.git(['ls-files', '-s', '-z'])
    await repo.git(['ls-files', '--others', '--exclude-standard', '-z'])
    await repo.git(['log', '--raw', '--format='])
  }
  assert.equal(treeHash(path.dirname(r.dir)), before)
  plainGit(r.dir, ['status'])
  assert.notEqual(treeHash(path.dirname(r.dir)), before, 'plain git status does write here')
})

test('treeHash sees content, date, mode, a new inode, a new and a lost file', t => {
  const r = makeRepo(t, { files: { a: 'a\n', b: 'b\n' } }), a = path.join(r.dir, 'a')
  const seen = new Set([treeHash(r.dir)])
  const day = new Date(1e12)
  const steps = [
    () => fs.utimesSync(a, day, day),
    () => { fs.writeFileSync(a, 'x\n'); fs.utimesSync(a, day, day) },
    () => fs.chmodSync(a, 0o600),
    () => { fs.copyFileSync(a, `${a}2`); fs.renameSync(`${a}2`, a); fs.chmodSync(a, 0o600); fs.utimesSync(a, day, day) },
    () => fs.writeFileSync(path.join(r.dir, '.git/new'), ''),
    () => fs.rmSync(path.join(r.dir, 'b')),
  ]
  for (const [i, step] of steps.entries()) {
    step()
    assert.equal(seen.size, seen.add(treeHash(r.dir)).size - 1, `step ${i}`)
  }
  assert.equal(treeHash(r.dir), treeHash(r.dir))
})

// ---------------------------------------------------------------- versions

test('readBlobs: 200 MB of versions pass with little memory; the deadline stops it', { timeout: 60000 }, async t => {
  const r = makeRepo(t)
  const COUNT = 200
  let stream = ''
  for (let i = 1; i <= COUNT; i++) {
    const text = `version ${i}\n`.padEnd(MB - 1, `${i} `)
    stream += `blob\nmark :${i}\ndata ${text.length}\n${text}\n`
  }
  const made = spawnSync('git', ['-C', r.dir, 'fast-import', '--quiet', `--export-marks=${beside(r, 'marks')}`], { input: stream })
  assert.equal(made.status, 0, String(made.stderr))
  stream = ''
  const oids = fs.readFileSync(beside(r, 'marks'), 'utf8').trim().split('\n').map(l => l.split(' ')).sort((a, b) => a[0].slice(1) - b[0].slice(1)).map(l => l[1])
  assert.equal(oids.length, COUNT)

  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc')
  gc()
  const start = process.memoryUsage().arrayBuffers
  let n = 0, most = 0, inside = 0
  await readBlobs(r.dir, oids, async (oid, bytes) => {
    assert.equal(++inside, 1, 'one at a time')
    assert.equal(oid, oids[n++])
    assert.equal(bytes.length, MB - 1)
    assert.equal(bytes.toString('latin1', 0, 20).split('\n')[0], `version ${n}`)
    if (n === 1) await wait(300) // time enough to read far ahead, for a reader that does
    if (n % 20 === 1) { gc(); most = Math.max(most, process.memoryUsage().arrayBuffers - start) }
    inside--
  })
  assert.equal(n, COUNT)
  assert.ok(most < 20 * MB, `${Math.round(most / MB)} MB were held`)

  let calls = 0
  const from = Date.now()
  await assert.rejects(readBlobs(r.dir, oids, async () => { calls++; await wait(50) }, { deadline: Date.now() + 500 }), { code: 'TIMEOUT' })
  assert.ok(Date.now() - from < 5000)
  const then = calls
  assert.ok(then > 0 && then < COUNT, `${then} calls`)
  await wait(150)
  assert.equal(calls, then, 'no call after the end')
})

test('readBlobs: small, empty and missing versions in order; only object ids; an onBlob that throws', async t => {
  const r = makeRepo(t, { files: { a: 'a\n', empty: '', zero: 'x\0\n\ny' } })
  const id = name => r.git('rev-parse', `HEAD:${name}`)
  const none = '1'.repeat(40)
  const got = []
  async function* source() { for (const oid of [id('a'), none, id('empty'), id('zero'), id('a')]) yield oid }
  await readBlobs(r.dir, source(), (oid, bytes) => { got.push([oid, bytes && bytes.toString()]) })
  assert.deepEqual(got, [[id('a'), 'a\n'], [none, null], [id('empty'), ''], [id('zero'), 'x\0\n\ny'], [id('a'), 'a\n']])

  const many = Array(12000).fill(id('a'))
  let n = 0
  await readBlobs(r.dir, many, () => { n++ })
  assert.equal(n, many.length)

  await readBlobs(r.dir, [], () => assert.fail('nothing was asked'))
  await assert.rejects(readBlobs(r.dir, ['HEAD:a'], () => {}), TypeError)
  await assert.rejects(readBlobs(r.dir, [id('a')], () => { throw new Error('mine') }), /mine/)
})

// ---------------------------------------------------------------- opening

test('a hanging include ends as TIMEOUT', { timeout: 20000 }, async t => {
  const r = makeRepo(t)
  assert.equal(spawnSync('mkfifo', [beside(r, 'pipe')]).status, 0)
  r.git('config', 'include.path', beside(r, 'pipe'))
  const from = Date.now()
  await assert.rejects(readGit(r.dir, STATUS, { timeoutMs: 500 }), { code: 'TIMEOUT' })
  await assert.rejects(openRepo(r.dir, { deadline: Date.now() + 500 }), { code: 'TIMEOUT' })
  assert.ok(Date.now() - from < 5000)
})

test('openRepo: subfolder, linked worktree, no commit, detached HEAD, shallow', async t => {
  const r = makeRepo(t, { files: { 'a/b/c.txt': 'c\n' } }), linked = beside(r, 'linked\nname')
  const first = r.git('rev-parse', 'HEAD')
  r.git('worktree', 'add', '-q', '-b', 'side/x', linked)
  r.git('worktree', 'lock', linked)
  const second = r.commit('second')

  const repo = await openRepo(path.join(r.dir, 'a/b'))
  assert.equal(repo.top, r.dir)
  assert.equal(repo.common, path.join(r.dir, '.git'))
  assert.deepEqual([repo.head, repo.branch, repo.shallow, repo.partial, repo.remotes], [second, 'main', false, false, []])
  assert.equal(await repo.git(['rev-parse', '--show-prefix']), '', 'git runs in top')
  const [main, side] = repo.worktrees
  assert.match(main.id, /^[0-9a-f]{8}$/)
  assert.notEqual(main.id, side.id)
  assert.deepEqual(main, { path: r.dir, id: main.id, head: second, branch: 'main', detached: false, locked: false, prunable: false, main: true })
  assert.deepEqual(side, { path: linked, id: side.id, head: first, branch: 'side/x', detached: false, locked: true, prunable: false, main: false })

  const fromLinked = await openRepo(linked)
  assert.deepEqual([fromLinked.top, fromLinked.common, fromLinked.head, fromLinked.branch], [linked, repo.common, first, 'side/x'])
  assert.deepEqual(fromLinked.worktrees, repo.worktrees)

  r.git('checkout', '-q', '--detach')
  const detached = await openRepo(r.dir)
  assert.deepEqual([detached.head, detached.branch, detached.worktrees[0].detached], [second, null, true])

  const empty = await openRepo(makeRepo(t, { commit: false }).dir)
  assert.deepEqual([empty.head, empty.branch, empty.worktrees.length], [null, 'main', 1])

  r.git('clone', '-q', '--depth=1', `file://${r.dir}`, beside(r, 'shallow'))
  assert.equal((await openRepo(beside(r, 'shallow'))).shallow, true)
})

test('openRepo: a worktree that is gone, and one whose folder is now another repository, are prunable', async t => {
  const r = makeRepo(t)
  for (const name of ['gone', 'taken']) r.git('worktree', 'add', '-q', beside(r, name))
  for (const name of ['gone', 'taken']) fs.rmSync(beside(r, name), { recursive: true })
  r.git('init', '-q', beside(r, 'taken'))
  const repo = await openRepo(r.dir)
  assert.deepEqual(repo.worktrees.map(w => [path.basename(w.path), w.prunable]), [['repo', false], ['gone', true], ['taken', true]])
})

test('openRepo: a submodule and a worktree of a bare repository have their own folder', async t => {
  const inner = makeRepo(t, { files: { a: 'a\n' } }), r = makeRepo(t)
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner.dir, 'sub')
  r.git('-C', path.join(r.dir, 'sub'), 'worktree', 'add', '-q', beside(r, 'subtree'))
  r.git('clone', '-q', '--bare', inner.dir, beside(r, 'bare'))
  r.git('-C', beside(r, 'bare'), 'worktree', 'add', '-q', beside(r, 'tree'))
  for (const [dir, main] of [[path.join(r.dir, 'sub'), true], [beside(r, 'subtree'), false], [beside(r, 'tree'), false]]) {
    const repo = await openRepo(dir)
    assert.equal(repo.top, dir)
    const own = repo.worktrees.find(w => w.path === dir)
    assert.deepEqual([own.main, own.prunable], [main, false])
    assert.ok(repo.worktrees.every(w => !w.path.includes('.git')), 'a git folder is no working folder')
  }
  assert.ok(findRoots(path.join(r.dir, 'sub')).includes(r.dir))
})

test('a plain folder and a bare repository are NOT_A_REPO', async t => {
  const r = makeRepo(t)
  r.git('clone', '-q', '--bare', r.dir, beside(r, 'bare.git'))
  r.git('clone', '-q', '--bare', r.dir, path.join(r.dir, 'inner.git'))
  fs.mkdirSync(beside(r, 'odd/.git'), { recursive: true })
  for (const dir of [tempDir(t), beside(r, 'bare.git'), path.join(r.dir, 'inner.git'), path.join(r.dir, '.git'), beside(r, 'odd'), beside(r, 'none')]) {
    await assert.rejects(openRepo(dir), { code: 'NOT_A_REPO' }, dir)
  }
})

test('core.worktree does not lead the scan out of the project', async t => {
  const r = makeRepo(t, { files: { a: 'a\n', 'd/b': 'b\n' } }), linked = beside(r, 'linked'), other = tempDir(t)
  r.git('worktree', 'add', '-q', linked)
  fs.writeFileSync(path.join(other, 'private.txt'), 'x')
  fs.writeFileSync(path.join(other, 'a'), 'another a\n')
  r.git('config', 'extensions.worktreeConfig', 'true')
  r.git('config', 'core.worktree', other)
  r.git('-C', linked, 'config', '--worktree', 'core.worktree', other)
  assert.match(plainGit(r.dir, STATUS).stdout, /private/, 'the trap works')

  const OTHERS = ['ls-files', '--others', '-z']
  for (const dir of [r.dir, linked]) {
    const repo = await openRepo(dir)
    assert.equal(repo.top, dir)
    assert.deepEqual(repo.worktrees.map(w => w.path), [r.dir, linked])
    for (const args of [STATUS, OTHERS]) {
      assert.equal(await repo.git(args), '', args[0])
      for (const w of repo.worktrees) assert.equal(await repo.gitIn(w.path, args), '', args[0])
      assert.equal(await readGit(path.join(dir, 'd'), args), '', args[0])
    }
  }
  // Without a .git beside it, too.
  r.git('clone', '-q', '--bare', r.dir, beside(r, 'bare'))
  r.git('-C', beside(r, 'bare'), 'config', 'core.bare', 'false')
  r.git('-C', beside(r, 'bare'), 'config', 'core.worktree', other)
  await assert.rejects(readGit(beside(r, 'bare'), OTHERS), { code: 'UNSAFE_CONFIG' })
  r.git('-C', beside(r, 'bare'), 'config', 'core.worktree', path.dirname(r.dir))
  await assert.rejects(readGit(beside(r, 'bare'), OTHERS), { code: 'UNSAFE_CONFIG' }, 'a folder around it')
  // And no option of a call lets go of it.
  for (const opts of [{ pinned: false }, { workTree: other }]) assert.equal(await readGit(r.dir, STATUS, opts), '')
})

test('a submodule keeps its own folder', async t => {
  const inner = makeRepo(t, { files: { a: 'a\n' } }), r = makeRepo(t)
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner.dir, 'sub')
  fs.writeFileSync(path.join(r.dir, 'sub/new'), '')
  assert.equal(await (await openRepo(path.join(r.dir, 'sub'))).git(STATUS), '? new\0')
})

test('a repository of another user is NOT_OWNED, a broken configuration UNSAFE_CONFIG', async t => {
  const r = makeRepo(t), { env } = fakeHome(t)
  // git has a switch for its own tests; a git in front of the real one sets it.
  const foreign = gitInFront(t, 'export GIT_TEST_ASSUME_DIFFERENT_OWNER=1')
  await assert.rejects(openRepo(r.dir, { env: foreign }), { code: 'NOT_OWNED' })
  await assert.rejects(readGit(r.dir, STATUS, { env: foreign }), { code: 128 })
  fs.appendFileSync(path.join(r.dir, '.git/config'), '[broken\n')
  await assert.rejects(openRepo(r.dir, { env }), { code: 'UNSAFE_CONFIG' })
})

test('readGit: text without its last newline, bytes, input, and the exit status without the text of the error', async t => {
  const r = makeRepo(t, { files: { a: 'a\n\n' } })
  assert.equal(await readGit(r.dir, ['cat-file', '-p', 'HEAD:a']), 'a\n')
  assert.deepEqual(await readGit(r.dir, ['cat-file', '-p', 'HEAD:a'], { buffer: true }), Buffer.from('a\n\n'))
  assert.equal(await readGit(r.dir, ['cat-file', '--batch-check=%(objecttype)'], { input: 'HEAD:a\n' }), 'blob')
  await assert.rejects(readGit(r.dir, ['rev-parse', '--verify', 'secret-branch']), e => {
    assert.equal(e.code, 128)
    assert.ok(!JSON.stringify([e, e.message, Object.keys(e)]).includes('secret-branch'))
    return true
  })
})

test('a git below 2.40 is OLD_GIT; the version is asked once per git file', async t => {
  const r = makeRepo(t), log = path.join(tempDir(t), 'log')
  const says = answer => gitInFront(t, `[ "$1" = --version ] && { echo x >> '${log}'; echo '${answer}'; exit; }`)
  for (const answer of ['git version 2.39.5', 'git version 1.9', 'git version 2.4.0', 'something else']) {
    const env = says(answer)
    await assert.rejects(openRepo(r.dir, { env }), { code: 'OLD_GIT' }, answer)
    await assert.rejects(readGit(r.dir, STATUS, { env }), { code: 'OLD_GIT' }, answer)
    await assert.rejects(readBlobs(r.dir, [], () => {}, { env }), { code: 'OLD_GIT' }, answer)
  }
  fs.rmSync(log)
  for (const answer of ['git version 2.40.0', 'git version 3.0.0.rc1', 'git version 2.54.0 (Apple Git-157)']) {
    const env = says(answer)
    await openRepo(r.dir, { env })
    await readGit(r.dir, STATUS, { env })
  }
  assert.equal(fs.readFileSync(log, 'utf8'), 'x\n'.repeat(3))
})

test('too many filters or worktree records are UNSAFE_CONFIG', { timeout: 60000 }, async t => {
  const many = makeRepo(t)
  fs.appendFileSync(path.join(many.dir, '.git/config'), Array.from({ length: 20000 }, (_, i) => `[filter "${'x'.repeat(40)}${i}"]\n\tclean = false\n`).join(''))
  await assert.rejects(openRepo(many.dir), { code: 'UNSAFE_CONFIG' })
  await assert.rejects(readGit(many.dir, STATUS), { code: 'UNSAFE_CONFIG' })

  const r = makeRepo(t), records = path.join(r.dir, '.git/worktrees')
  for (let i = 0; i < 1000; i++) fs.mkdirSync(path.join(records, String(i)), { recursive: true })
  await openRepo(r.dir)
  fs.mkdirSync(path.join(records, 'one-more'))
  await assert.rejects(openRepo(r.dir), { code: 'UNSAFE_CONFIG' })
  assert.throws(() => findRoots(r.dir), { code: 'UNSAFE_CONFIG' })
})

test('a worktree record that names a folder of the owner\'s programs is UNSAFE_CONFIG, one that names another folder is not', async t => {
  const env = gitInFront(t, ''), bin = env.PATH.split(':')[0]
  // As Homebrew does it: a folder on PATH with links, and the programs somewhere else.
  const brew = tempDir(t), real = script(path.join(brew, 'Cellar/gh/bin/gh'), 'exit')
  fs.mkdirSync(path.join(brew, 'bin'))
  fs.symlinkSync(real, path.join(brew, 'bin/gh'))
  const wrapped = script(path.join(brew, 'Cellar/git/bin/git'), `exec '${bin}/git' "$@"`)
  const links = path.join(tempDir(t), 'links')
  fs.mkdirSync(links)
  fs.symlinkSync(wrapped, path.join(links, 'git'))
  env.PATH = `${links}:${env.PATH}:${brew}/bin`
  for (const [folder, bad] of [['/', true], [bin, true], [path.dirname(bin), true], [`${brew}/bin`, true], [brew, true], [`${brew}/Cellar/git`, true], [tempDir(t), false]]) {
    const r = makeRepo(t), record = path.join(r.dir, '.git/worktrees/x')
    fs.mkdirSync(record, { recursive: true })
    fs.writeFileSync(path.join(record, 'gitdir'), `${path.join(folder, '.git')}\n`)
    fs.writeFileSync(path.join(record, 'commondir'), '../..\n')
    fs.writeFileSync(path.join(record, 'HEAD'), 'ref: refs/heads/main\n')
    if (bad) {
      await assert.rejects(openRepo(r.dir, { env }), { code: 'UNSAFE_CONFIG' }, folder)
      await assert.rejects(readGit(r.dir, STATUS, { env }), { code: 'UNSAFE_CONFIG' }, folder)
    } else assert.equal((await openRepo(r.dir, { env })).worktrees[1].prunable, true)
  }
})

test('gitIn, git and readGit never look into a repository around the project', async t => {
  const outer = makeRepo(t, { files: { a: 'a\n' } }), dir = path.join(outer.dir, 'project')
  outer.write('owner-notes.txt', 'x')
  outer.git('init', '-q', dir)
  fs.writeFileSync(path.join(dir, 'own.txt'), 'x')
  // git takes a HEAD that is a link to nowhere.
  fs.rmSync(path.join(dir, '.git/HEAD'))
  fs.symlinkSync('refs/heads/none', path.join(dir, '.git/HEAD'))
  const repo = await openRepo(dir)
  assert.equal(repo.top, dir)
  for (const text of [await repo.git(STATUS), await repo.gitIn(dir, STATUS), await readGit(dir, STATUS)]) assert.equal(text, '? own.txt\0')

  // git reads a .git file of up to 1 MB.
  const linked = path.join(outer.dir, 'linked')
  outer.git('worktree', 'add', '-q', linked)
  fs.appendFileSync(path.join(linked, '.git'), '\n'.repeat(70 * 1024))
  assert.equal(plainGit(linked, ['rev-parse', '--show-toplevel']).stdout.trim(), linked, 'git does take it')
  assert.throws(() => findRoots(linked), { code: 'UNSAFE_CONFIG' }, 'the main checkout would be missing among the roots')
  await assert.rejects(openRepo(linked), { code: 'UNSAFE_CONFIG' })
  await assert.rejects(readGit(linked, STATUS), { code: 'UNSAFE_CONFIG' })
})

test('a folder that its git folder does not confirm is UNSAFE_CONFIG', async t => {
  const other = makeRepo(t, { files: { 'private.txt': 'x\n' } }), otherLinked = beside(other, 'linked')
  other.git('worktree', 'add', '-q', otherLinked)
  const inner = makeRepo(t, { files: { a: 'a\n' } })
  other.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner.dir, 'sub')
  const refused = async (dir, detail, what) => {
    for (const call of [() => openRepo(dir), () => readGit(dir, STATUS)]) {
      await assert.rejects(call(), e => { assert.deepEqual([e.code, e.detail], ['UNSAFE_CONFIG', detail], what); return true }, what)
    }
  }
  const project = dotGit => {
    const dir = path.join(tempDir(t), 'project')
    fs.mkdirSync(dir)
    dotGit(path.join(dir, '.git'))
    return dir
  }
  const file = target => project(dot => fs.writeFileSync(dot, `gitdir: ${target}\n`))
  const theirs = path.join(other.dir, '.git')
  await refused(file(theirs), undefined, 'the .git of another repository')
  await refused(project(dot => fs.symlinkSync(theirs, dot)), undefined, 'a link to it')
  await refused(file(path.join(theirs, 'worktrees/linked')), undefined, 'a worktree of another repository, still in its place')
  await refused(file(path.join(theirs, 'modules/sub')), undefined, 'a submodule of another repository')
  const borrowed = makeRepo(t).dir
  fs.writeFileSync(path.join(borrowed, '.git/commondir'), `${theirs}\n`)
  await refused(borrowed, undefined, 'a .git folder of its own with the content of another one')

  const r = makeRepo(t)
  r.git('worktree', 'add', '-q', beside(r, 'before'))
  fs.renameSync(beside(r, 'before'), beside(r, 'after'))
  await refused(beside(r, 'after'), 'worktree-moved', 'moved by hand')
  r.git('-C', beside(r, 'after'), 'worktree', 'repair')
  assert.equal((await openRepo(beside(r, 'after'))).top, beside(r, 'after'))

  r.git('init', '-q', '--separate-git-dir', beside(r, 'elsewhere'), beside(r, 'separate'))
  await refused(beside(r, 'separate'), 'separate-git-dir', 'a separate git folder')
  r.git('-C', beside(r, 'separate'), 'config', 'core.worktree', beside(r, 'separate'))
  const separate = await openRepo(beside(r, 'separate'))
  assert.deepEqual(separate.worktrees.map(w => [w.path, w.main]), [[beside(r, 'separate'), true]])
})

const refusedBy = async (dir, what, code = 'UNSAFE_CONFIG') => {
  await assert.rejects(readGit(dir, ['for-each-ref']), { code: 'UNSAFE_CONFIG' }, `readGit: ${what}`)
  await assert.rejects(readBlobs(dir, [], () => {}), { code: 'UNSAFE_CONFIG' }, `readBlobs: ${what}`)
  await assert.rejects(openRepo(dir), { code }, `openRepo: ${what}`)
}
const relink = (target, file) => { fs.rmSync(file, { recursive: true, force: true }); fs.symlinkSync(target, file) }

test('a path in a git folder leads where git goes, through links and back up', async t => {
  const other = makeRepo(t, { files: { 'd/private.txt': 'x\n' } })
  other.git('branch', 'private')
  // As text, link/.. is the folder that holds the link.
  for (const [target, commondir] of [['.git/refs', 'link/..'], ['d', 'link/../.git']]) {
    const r = makeRepo(t)
    fs.symlinkSync(path.join(other.dir, target), path.join(r.dir, '.git/link'))
    fs.writeFileSync(path.join(r.dir, '.git/commondir'), `${commondir}\n`)
    assert.match(plainGit(r.dir, ['for-each-ref']).stdout, /private/, 'git does go there')
    await refusedBy(r.dir, commondir)
    assert.ok(findRoots(r.dir).includes(other.dir), commondir)
  }
  for (const make of [f => fs.writeFileSync(f, 'no/such/place\n'), f => fs.symlinkSync('no-such-file', f)]) {
    const r = makeRepo(t)
    make(path.join(r.dir, '.git/commondir'))
    assert.throws(() => findRoots(r.dir), { code: 'UNSAFE_CONFIG' })
    await refusedBy(r.dir, 'a commondir that leads nowhere')
  }

  // The same for a .git file and for a worktree record.
  const r = makeRepo(t), linked = beside(r, 'linked')
  r.git('worktree', 'add', '-q', linked)
  fs.mkdirSync(path.join(r.dir, 'deep'))
  fs.symlinkSync(path.join(r.dir, 'deep'), path.join(linked, 'link'))
  fs.writeFileSync(path.join(linked, '.git'), 'gitdir: link/../.git/worktrees/linked\n')
  assert.ok(findRoots(linked).includes(r.dir))
  const record = path.join(r.dir, '.git/worktrees/linked')
  fs.mkdirSync(beside(r, 'deep'))
  fs.symlinkSync(beside(r, 'deep'), path.join(record, 'link'))
  fs.writeFileSync(path.join(record, 'gitdir'), 'link/../linked/.git\n')
  assert.ok(findRoots(r.dir).includes(linked))
  assert.equal((await openRepo(linked)).top, linked)
})

test('a bare repository with the content of another one is UNSAFE_CONFIG', async t => {
  const other = makeRepo(t)
  other.git('branch', 'private')
  other.git('clone', '-q', '--bare', other.dir, beside(other, 'bare'))
  const bare = beside(other, 'bare')
  assert.match(await readGit(bare, ['for-each-ref']), /private/)
  assert.match(await readGit(path.join(bare, 'refs'), ['for-each-ref']), /private/)
  // git calls the folder bare when the other repository is.
  other.git('clone', '-q', '--bare', other.dir, beside(other, 'second'))
  for (const target of [beside(other, 'second'), path.join(other.dir, '.git')]) {
    fs.writeFileSync(path.join(bare, 'commondir'), `${target}\n`)
    assert.match(plainGit(bare, ['for-each-ref']).stdout, /private/, 'git does read it')
    await refusedBy(bare, target, 'NOT_A_REPO')
  }
})

test('the folder around a bare repository is NOT_A_REPO, a worktree below it is one', async t => {
  const r = makeRepo(t), hub = beside(r, 'hub'), tree = path.join(hub, 'tree')
  r.git('clone', '-q', '--bare', r.dir, path.join(hub, '.bare'))
  fs.writeFileSync(path.join(hub, '.git'), 'gitdir: ./.bare\n')
  r.git('-C', hub, 'worktree', 'add', '-q', tree)
  fs.mkdirSync(path.join(hub, 'notes'))
  for (const dir of [hub, path.join(hub, 'notes')]) await refusedBy(dir, dir, 'NOT_A_REPO')
  await assert.rejects(openRepo(path.join(hub, '.bare')), { code: 'NOT_A_REPO' })
  const repo = await openRepo(tree)
  assert.deepEqual([repo.top, repo.branch, repo.worktrees.map(w => w.path)], [tree, 'tree', [tree]])
})

test('a link from the git folder into another repository is UNSAFE_CONFIG', async t => {
  const other = makeRepo(t, { files: { 'private.txt': 'x\n' } }), theirs = path.join(other.dir, '.git')
  other.git('branch', 'private')
  other.git('pack-refs', '--all')
  other.git('branch', 'loose')
  const to = (name, target = name) => [name, git => relink(path.join(theirs, target), path.join(git, name))]
  const REFUSED = [
    ...['objects', 'refs', 'logs', 'packed-refs', 'index', 'objects/pack', 'objects/info', 'logs/HEAD'].map(name => to(name)),
    to('objects/ab', 'objects/pack'), to('refs/heads/x', 'refs/heads/loose'), to('refs/a', 'refs/heads'), to('logs/refs/heads', 'logs/refs/heads'), to('reftable', 'refs'),
    ['HEAD', git => relink(`refs/${'../'.repeat(40)}${theirs}/HEAD`, path.join(git, 'HEAD'))],
    ['a link that cannot be followed', git => relink('loop', path.join(git, 'refs/heads/loop'))],
    ['a link to a folder of the git folder that holds a link', git => {
      fs.mkdirSync(path.join(git, 'stuff/more'), { recursive: true })
      fs.symlinkSync(path.join(theirs, 'refs/heads/loose'), path.join(git, 'stuff/more/x'))
      fs.symlinkSync('../stuff', path.join(git, 'refs/a'))
    }],
    // What a linked worktree has for itself. git lists the branch and commit of each.
    ...['HEAD', 'index', 'logs', 'refs'].map(name => [`the worktree's ${name}`, git => relink(name === 'HEAD' ? `refs/${'../'.repeat(40)}${theirs}/HEAD` : path.join(theirs, name), path.join(git, 'worktrees/linked', name))]),
    ['the worktree\'s commondir', git => fs.writeFileSync(path.join(git, 'worktrees/linked/commondir'), `${theirs}\n`)],
    ['worktrees', git => { fs.renameSync(path.join(git, 'worktrees'), path.join(git, '../../moved')); relink('../../moved', path.join(git, 'worktrees')) }, 'NOT_A_REPO'],
    // No link, and the same effect.
    ['extensions.refStorage', git => fs.appendFileSync(path.join(git, 'config'), `[core]\n\trepositoryFormatVersion = 1\n[extensions]\n\trefStorage = files://${theirs}\n`)],
  ]
  for (const [what, make, fromLinked = 'UNSAFE_CONFIG'] of REFUSED) {
    const r = makeRepo(t)
    r.git('worktree', 'add', '-q', beside(r, 'linked'))
    make(path.join(r.dir, '.git'))
    await refusedBy(r.dir, what)
    await assert.rejects(openRepo(beside(r, 'linked')), { code: fromLinked }, `from the linked worktree: ${what}`)
  }

  // Links that git itself makes or made, and settings kept in one place for many repositories.
  const r = makeRepo(t), git = path.join(r.dir, '.git')
  relink('refs/heads/main', path.join(git, 'HEAD'))
  relink('main', path.join(git, 'refs/heads/same'))
  fs.mkdirSync(path.join(git, 'refs/remotes/origin'), { recursive: true })
  relink('refs/remotes/origin/main', path.join(git, 'refs/remotes/origin/HEAD'))
  relink('../refs', path.join(git, 'refs/loop'))
  fs.renameSync(path.join(git, 'config'), beside(r, 'config'))
  relink(beside(r, 'config'), path.join(git, 'config'))
  assert.equal((await openRepo(r.dir)).branch, 'main')
})

test('many loose refs take little time, too many folders are UNSAFE_CONFIG', { timeout: 120000 }, async t => {
  const r = makeRepo(t), head = r.git('rev-parse', 'HEAD'), refs = path.join(r.dir, '.git/refs/heads')
  for (let i = 0; i < 20000; i++) {
    if (i % 100 === 0) fs.mkdirSync(path.join(refs, `team${i / 100}`))
    fs.writeFileSync(path.join(refs, `team${Math.floor(i / 100)}`, String(i)), `${head}\n`)
  }
  const start = Date.now()
  await openRepo(r.dir)
  const took = Date.now() - start
  assert.ok(took < 1000, `${took} ms`)
  for (let i = 0; i < 50000; i++) fs.mkdirSync(path.join(refs, `team${i % 200}`, `folder${i}`))
  await refusedBy(r.dir, 'folders')
})

test('the ordinary shapes of a repository are accepted', async t => {
  const inner = makeRepo(t, { files: { a: 'a\n' } }), middle = makeRepo(t), r = makeRepo(t, { files: { b: 'b\n' } })
  const FILE = ['-c', 'protocol.file.allow=always']
  middle.git(...FILE, 'submodule', 'add', '-q', inner.dir, 'inner')
  middle.commit('inner')
  r.git(...FILE, 'submodule', 'add', '-q', middle.dir, 'middle')
  r.commit('middle')
  r.git(...FILE, 'submodule', 'update', '-q', '--init', '--recursive')
  const at = (...parts) => path.join(r.dir, ...parts)

  r.git('worktree', 'add', '-q', beside(r, 'beside'))
  r.git('worktree', 'add', '-q', at('inside'))
  r.git('worktree', 'add', '-q', '--detach', beside(r, 'detached'))
  r.git('-C', beside(r, 'beside'), ...FILE, 'submodule', 'update', '-q', '--init', '--recursive')
  // As `worktree add --relative-paths` writes them, which git has since 2.48.
  r.git('worktree', 'add', '-q', beside(r, 'relative'))
  fs.writeFileSync(beside(r, 'relative/.git'), 'gitdir: ../repo/.git/worktrees/relative\n')
  fs.writeFileSync(at('.git/worktrees/relative/gitdir'), '../../../../relative/.git\n')
  r.git('init', '-q', '-b', 'main', at('nested'))
  r.git('clone', '-q', '--shared', r.dir, beside(r, 'shared'))
  r.git('clone', '-q', '--reference', r.dir, `file://${r.dir}`, beside(r, 'reference'))
  r.git('config', 'uploadpack.allowFilter', 'true')
  r.git('clone', '-q', '--filter=blob:none', `file://${r.dir}`, beside(r, 'partial'))
  r.git('clone', '-q', '--bare', r.dir, beside(r, 'bare'))
  r.git('-C', beside(r, 'bare'), 'worktree', 'add', '-q', beside(r, 'of-bare'))
  r.git('-C', at('middle'), 'worktree', 'add', '-q', beside(r, 'of-submodule'))
  r.git('init', '-q', '-b', 'main', beside(r, 'empty'))
  fs.symlinkSync(r.dir, beside(r, 'link'))

  const SHAPES = [
    [r.dir, 'main'], [at('nested'), 'main'], [beside(r, 'beside'), 'beside'], [at('inside'), 'inside'], [beside(r, 'detached'), null], [beside(r, 'relative'), 'relative'],
    [beside(r, 'of-bare'), 'of-bare'], [beside(r, 'of-submodule'), 'of-submodule'], [at('middle'), 'main'], [at('middle/inner'), null],
    [beside(r, 'beside/middle'), null], [beside(r, 'beside/middle/inner'), null], [beside(r, 'shared'), 'main'], [beside(r, 'reference'), 'main'], [beside(r, 'partial'), 'main'],
    [beside(r, 'empty'), 'main'], [beside(r, 'link'), 'main', r.dir],
  ]
  // Another letter case names the same folder on most Macs, and nothing on Linux.
  if (fs.existsSync(beside(r, 'REPO'))) SHAPES.push([beside(r, 'REPO'), 'main', r.dir])
  for (const [dir, branch, top = dir] of SHAPES) {
    const repo = await openRepo(dir)
    assert.deepEqual([repo.top, repo.branch], [top, branch], dir)
    const own = repo.worktrees.find(w => w.path === top)
    assert.deepEqual([own.branch, own.prunable], [branch, false], dir)
    assert.equal(await repo.gitIn(own.path, STATUS), await readGit(dir, STATUS), dir)
    for (const w of repo.worktrees) assert.equal(w.prunable, false, `${dir}: ${w.path}`)
  }
})

test('a partial clone with a git below 2.45 is OLD_GIT before anything reads an object', async t => {
  const log = path.join(tempDir(t), 'log')
  const says = version => gitInFront(t, `[ "$1" = --version ] && { echo 'git version ${version}'; exit; }\necho "$3" >> '${log}'`)
  const old = says('2.44.0'), enough = says('2.45.0')
  for (const [key, value] of [['extensions.partialClone', 'origin'], ['remote.a.b.promisor', 'true'], ['remote.origin.partialCloneFilter', 'blob:none']]) {
    const r = makeRepo(t, { files: { a: 'a\n' } })
    r.git('config', key, value)
    fs.rmSync(log, { force: true })
    await assert.rejects(openRepo(r.dir, { env: old }), { code: 'OLD_GIT' }, key)
    await assert.rejects(readGit(r.dir, STATUS, { env: old }), { code: 'OLD_GIT' }, key)
    await assert.rejects(readBlobs(r.dir, [], () => {}, { env: old }), { code: 'OLD_GIT' }, key)
    assert.deepEqual([...new Set(fs.readFileSync(log, 'utf8').trim().split('\n'))].sort(), ['config', 'rev-parse'], key)
    assert.equal((await openRepo(r.dir, { env: enough })).partial, true, key)
  }
  await openRepo(makeRepo(t).dir, { env: old })
})

test('should a fetch start all the same, it reaches no address and asks no program for a password', async t => {
  const up = makeRepo(t, { files: { 'a.txt': 'a\n' } }), dir = beside(up, 'partial'), ran = beside(up, 'ran')
  up.git('config', 'uploadpack.allowFilter', 'true')
  up.git('clone', '-q', '--no-checkout', '--filter=blob:none', `file://${up.dir}`, dir)
  const oid = up.git('rev-parse', 'HEAD:a.txt')
  let requests = 0
  const server = http.createServer((_, res) => { requests++; res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  up.git('-C', dir, 'config', 'fetch.bundleURI', `http://127.0.0.1:${server.address().port}/b`)
  up.git('-C', dir, 'config', 'core.askPass', script(beside(up, 'ask'), `echo x >> '${ran}'; echo x`))
  up.git('-C', dir, 'config', 'remote.origin.url', 'file:///no/such/place')

  // Our environment without GIT_NO_LAZY_FETCH, as an older git would see it. The second address is
  // a bundle on this Mac, which git copies into the repository without asking whether it may.
  const lazy = () => underSettings(t, dir, `--version; unset GIT_NO_LAZY_FETCH; '${REAL_GIT}' -C '${dir}' cat-file -p ${oid}`, true).catch(() => {})
  await lazy()
  const web = up.git('-C', dir, 'config', 'fetch.bundleURI')
  up.git('bundle', 'create', '-q', beside(up, 'bundle'), 'main')
  up.git('-C', dir, 'config', 'fetch.bundleURI', `file://${beside(up, 'bundle')}`)
  const before = treeHash(dir)
  await lazy()
  assert.equal(treeHash(dir), before)
  plainGit(dir, ['cat-file', '-p', oid])
  assert.notEqual(treeHash(dir), before, 'the bundle works')
  await underSettings(t, dir, `credential fill <<'X'\nprotocol=https\nhost=example.com\n\nX\nexit`, true).catch(() => {})
  assert.deepEqual([requests, fs.existsSync(ran)], [0, false])

  // Not spawnSync: the server is in this process. Another object, because the bundle held the first.
  up.git('-C', dir, 'config', 'fetch.bundleURI', web)
  const gone = '1'.repeat(40)
  await new Promise(resolve => {
    spawn('git', ['-C', dir, 'cat-file', '-p', gone], { env: { PATH: process.env.PATH, HOME: '/var/empty', GIT_TERMINAL_PROMPT: '0' }, stdio: 'ignore' }).on('close', resolve)
  })
  assert.ok(requests > 0 && fs.existsSync(ran), `the trap works: ${requests}`)
})
