// tests/doctor/git-read.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import v8 from 'node:v8'
import vm from 'node:vm'
import { spawnSync } from 'node:child_process'
import { findRoots, isOffsite, openRepo, parseRemote, readBlobs, readGit, sshHosts } from '../../scripts/lib/doctor/git-read.mjs'
import { fakeHome, makeRepo, script, tempDir, treeHash } from './fixture.mjs'

const MB = 1024 * 1024
const STATUS = ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames']
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const beside = (r, name) => path.join(path.dirname(r.dir), name)
// git without any of the protection, to show that a trap works.
const plainGit = (cwd, args, env = {}) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/var/empty', ...env } })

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
  await repo.git(['diff-tree', '-r', '-z', '--raw', 'HEAD'])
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
  for (const name of ['clean-linked', 'fsmonitor', 'submodule-fsmonitor', 'gpg', 'hook-post-index-change']) assert.ok(r.names().includes(name), `${name}: ${r.names()}`)
})

test('a filter whose name is not valid UTF-8 is UNSAFE_CONFIG', async t => {
  const r = makeRepo(t)
  fs.appendFileSync(path.join(r.dir, '.git/config'), Buffer.concat([Buffer.from('[filter "x'), Buffer.from([0xff]), Buffer.from('"]\n\tclean = false\n')]))
  await assert.rejects(openRepo(r.dir), { code: 'UNSAFE_CONFIG' })
  await assert.rejects(readGit(r.dir, STATUS), { code: 'UNSAFE_CONFIG' })
})

test('commands that would run project code are refused before git starts', async t => {
  const repo = await openRepo(makeRepo(t).dir)
  for (const args of [
    ['diff'], ['diff-files'], ['merge-tree', 'a', 'b'], ['stash', 'list'], ['status', '-v'], ['log', '-p'], ['-c', 'x.y=z', 'status'],
    ['status', '--ignore-submodules=none'],
  ]) await assert.rejects(repo.git(args), TypeError, args.join(' '))
  await assert.rejects(repo.git(['status'], { env: {} }), TypeError)
})

test('vars reach git and cannot undo the protection', async t => {
  const r = hostile(t)
  const repo = await openRepo(r.dir, { env: r.env })
  const vars = { GIT_AUTHOR_NAME: 'z', GIT_AUTHOR_EMAIL: 'z@example.com', GIT_AUTHOR_DATE: '1000000000 +0000', GIT_CONFIG_COUNT: '0', GIT_OPTIONAL_LOCKS: '1' }
  assert.equal(await repo.git(['var', 'GIT_AUTHOR_IDENT'], { vars }), 'z <z@example.com> 1000000000 +0000')
  await repo.git(STATUS, { vars })
  assert.equal(await repo.git(['var', 'GIT_PAGER'], { vars: { GIT_PAGER: 'less' } }), 'cat')
  assert.deepEqual(r.names(), [])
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

test('openRepo: a submodule, a separate git folder and a worktree of a bare repository have their own folder', async t => {
  const inner = makeRepo(t, { files: { a: 'a\n' } }), r = makeRepo(t)
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner.dir, 'sub')
  r.git('init', '-q', '--separate-git-dir', beside(r, 'elsewhere'), beside(r, 'separate'))
  r.git('clone', '-q', '--bare', inner.dir, beside(r, 'bare'))
  r.git('-C', beside(r, 'bare'), 'worktree', 'add', '-q', beside(r, 'tree'))
  for (const [dir, main] of [[path.join(r.dir, 'sub'), true], [beside(r, 'separate'), true], [beside(r, 'tree'), false]]) {
    const repo = await openRepo(dir)
    assert.equal(repo.top, dir)
    assert.deepEqual(repo.worktrees.map(w => [w.path, w.main]), [[dir, main]])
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
  const r = makeRepo(t), other = tempDir(t)
  r.git('config', 'core.worktree', other)
  const repo = await openRepo(r.dir)
  assert.equal(repo.top, r.dir)
  assert.deepEqual(repo.worktrees.map(w => w.path), [r.dir])
})

test('a repository of another user is NOT_OWNED, a broken configuration UNSAFE_CONFIG', async t => {
  const r = makeRepo(t), { env } = fakeHome(t)
  // git has a switch for its own tests; a git in front of the real one sets it.
  const bin = tempDir(t)
  const real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  script(path.join(bin, 'git'), `[ "$1" = --exec-path ] && { echo '${bin}'; exit; }\nGIT_TEST_ASSUME_DIFFERENT_OWNER=1 exec '${real}' "$@"`)
  await assert.rejects(openRepo(r.dir, { env: { ...env, PATH: `${bin}:${env.PATH}` } }), { code: 'NOT_OWNED' })
  fs.appendFileSync(path.join(r.dir, '.git/config'), '[broken\n')
  await assert.rejects(openRepo(r.dir, { env }), { code: 'UNSAFE_CONFIG' })
})

test('readGit: text without its last newline, bytes, input, and the exit status without the text of the error', async t => {
  const r = makeRepo(t, { files: { a: 'a\n\n' } })
  assert.equal(await readGit(r.dir, ['cat-file', '-p', 'HEAD:a']), 'a\n')
  assert.deepEqual(await readGit(r.dir, ['cat-file', '-p', 'HEAD:a'], { buffer: true }), Buffer.from('a\n\n'))
  assert.equal(await readGit(r.dir, ['hash-object', '--stdin'], { input: 'a\n\n' }), r.git('rev-parse', 'HEAD:a'))
  await assert.rejects(readGit(r.dir, ['rev-parse', '--verify', 'secret-branch']), e => {
    assert.equal(e.code, 128)
    assert.ok(!JSON.stringify([e, e.message, Object.keys(e)]).includes('secret-branch'))
    return true
  })
})

// ---------------------------------------------------------------- remotes

test('refs: null for another push host and for two push URLs; kept for https to fetch and ssh to push of one repository', async t => {
  const URL_ = 'https://github.com/o/r.git', RULE = '+refs/heads/*:refs/remotes/origin/*'
  for (const [what, change, want] of [
    ['one URL', [], true],
    ['ssh to push', [['remote.origin.pushurl', 'git@github.com:O/r']], true],
    ['ssh on port 443', [['remote.origin.pushurl', 'ssh://git@ssh.github.com:443/o/r.git']], true],
    ['insteadOf leads to the same place', [['url.git@github.com:.pushInsteadOf', 'https://github.com/']], true],
    ['another push host', [['remote.origin.pushurl', 'https://example.com/o/r.git']], false],
    ['another push path', [['remote.origin.pushurl', 'https://github.com/o/r2.git']], false],
    ['a push folder on this Mac', [['remote.origin.pushurl', '../r']], false],
    ['two push URLs', [['remote.origin.pushurl', URL_], ['remote.origin.pushurl', 'https://example.com/o/r.git']], false],
    ['two URLs', [['remote.origin.url', 'https://example.com/o/r.git']], false],
    ['pushInsteadOf leads elsewhere', [['url./backup/.pushInsteadOf', 'https://github.com/']], false],
    ['a second fetch rule', [['remote.origin.fetch', '+refs/tags/*:refs/tags/*']], false],
    ['another remote writes there', [['remote.b.url', '../b'], ['remote.b.fetch', RULE]], false],
    ['a remote with a name below it', [['remote.origin/b.url', '../b'], ['remote.origin/b.fetch', '+refs/heads/*:refs/remotes/origin/b/*']], false],
    ['another remote beside it', [['remote.b.url', '../b'], ['remote.b.fetch', '+refs/heads/*:refs/remotes/b/*']], true],
  ]) {
    const r = makeRepo(t, { remote: URL_ })
    for (const [key, value] of change) r.git('config', '--add', key, value)
    const origin = (await openRepo(r.dir)).remotes.find(x => x.name === 'origin')
    assert.equal(origin.refs, want ? 'refs/remotes/origin/' : null, what)
    assert.equal(origin.url, URL_, what)
    assert.equal(origin.offsite, true, what)
  }
})

test('remotes: insteadOf is applied, a missing fetch rule, a local one, odd names', async t => {
  const r = makeRepo(t, { remote: 'hub:o/r' })
  r.git('config', 'url.https://github.com/.insteadOf', 'hub:')
  r.git('config', 'remote.backup.url', '../backup.git')
  r.git('config', 'remote.-dash.url', 'https://example.com/a')
  r.git('config', 'remote.none.fetch', 'x')
  const remotes = Object.fromEntries((await openRepo(r.dir)).remotes.map(({ name, ...rest }) => [name, rest]))
  assert.deepEqual(remotes.origin, { url: 'https://github.com/o/r', pushUrls: ['https://github.com/o/r'], offsite: true, refs: 'refs/remotes/origin/' })
  assert.deepEqual(remotes.backup, { url: '../backup.git', pushUrls: ['../backup.git'], offsite: false, refs: null })
  assert.deepEqual(remotes['-dash'], { url: 'https://example.com/a', pushUrls: ['https://example.com/a'], offsite: true, refs: null })
  assert.deepEqual([remotes.none.offsite, remotes.none.refs], [false, null])
})

test('offsite', () => {
  for (const [url, want] of [
    ['git@host:a/b', true], ['https://h/a', true], ['backup.git', false], ['../b', false], ['file:///b', false], ['C:/b', false],
    ['host:b', true], ['ssh://h/a', true], ['FILE:///b', false], ['C:\\b', false], ['./a:b', false], ['/a:b/c', false], ['[::1]:a', true], ['', false],
  ]) assert.equal(isOffsite(url), want, url)
})

const TOKEN = ['gh', 'p_', 'x'.repeat(36)].join('')
const HUB = { kind: 'github', host: 'github.com', path: 'o/r', owner: 'o', repo: 'r', credential: false }
const other = (host, place, credential = false) => ({ kind: 'other-host', host, path: place, credential })
const URLS = [
  ['https://github.com/o/r', HUB], ['https://github.com/o/r.git', HUB], ['https://github.com/o/r/', HUB], ['https://www.github.com/o/r', HUB],
  ['HTTPS://GitHub.com/o/r', HUB], ['git@github.com:o/r.git', HUB], ['github.com:/o/r', HUB], ['ssh://git@github.com/o/r.git', HUB],
  ['ssh://git@ssh.github.com:443/o/r.git', HUB], ['git://github.com/o/r', HUB], ['work:o/r.git', HUB], ['ssh://git@work/o/r', HUB],
  ['https://github.com/O/R.js', { ...HUB, path: 'O/R.js', owner: 'O', repo: 'R.js' }],
  ['https://me@github.com/o/r', HUB],
  [`https://${TOKEN}@github.com/o/r`, { ...HUB, credential: true }],
  [`https://me:${TOKEN}@github.com/o/r`, { ...HUB, credential: true }],
  [`https://x:${'pw'}@example.com/o/r`, other('example.com', 'o/r', true)],
  ['https://example.com/r?private_token=x', other('example.com', 'r', true)],
  // An alias counts for ssh only.
  ['https://work/o/r', other('work', 'o/r')], ['git@example.com:group/sub/r.git', other('example.com', 'group/sub/r')],
  ['https://example.com:443/r', other('example.com', 'r')], ['ssh://git@example.com:2222/r', other('example.com:2222', 'r')], ['[::1]:r', other('::1', 'r')],
  ['https://github.com/o', { kind: 'unparsed', credential: false }], ['https://github.com/o/r/tree/x', { kind: 'unparsed', credential: false }],
  ['https://github.com/o/..', { kind: 'unparsed', credential: false }], ['ext::sh -c x', { kind: 'unparsed', credential: false }],
  ['git@-oProxyCommand=x:o/r', { kind: 'unparsed', credential: false }], ['ssh://-oProxyCommand=x/o/r', { kind: 'unparsed', credential: false }],
  ['https://a b/o/r', { kind: 'unparsed', credential: false }], ['https://github.com/o/r\nx', { kind: 'unparsed', credential: false }],
  ['/srv/r.git', { kind: 'local', path: '/srv/r.git', credential: false }], ['../r/', { kind: 'local', path: '../r', credential: false }],
  ['file:///srv/a%20b', { kind: 'local', path: '/srv/a b', credential: false }], ['C:\\r', { kind: 'local', path: 'C:\\r', credential: false }],
]

test('remote forms', () => {
  const asked = []
  const fakeSsh = host => { asked.push(host); return host === 'work' ? 'github.com' : host }
  for (const [url, want] of URLS) assert.deepEqual(parseRemote(url, fakeSsh), want, url)
  assert.ok(asked.length && asked.every(host => /^[a-z]/i.test(host)), String(asked))
})

test('sshHosts asks ssh -G once per host, and never with an option or a github.com', async t => {
  const dir = tempDir(t), log = path.join(dir, 'log')
  script(path.join(dir, 'bin/ssh'), `echo "$@" >> '${log}'\n[ "$3" = broken ] && exit 1\necho user x; echo hostname github.com`)
  const lookup = await sshHosts(['work:o/r', 'git@work:o/r2', 'git@github.com:o/r', 'broken:o/r', '-oProxyCommand=x:o/r', 'https://example.com/r', '../r'], {
    env: { PATH: `${dir}/bin:${process.env.PATH}` }, roots: [],
  })
  assert.deepEqual(['work', 'broken', 'never-asked'].map(lookup), ['github.com', 'broken', 'never-asked'])
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['-G -- work', '-G -- broken'])
  const without = await sshHosts(['work:o/r'], { env: { PATH: `${dir}/bin` }, roots: [dir] })
  assert.equal(without('work'), 'work')
})

test('an ssh alias counts when fetch and push are compared', async t => {
  const r = makeRepo(t, { remote: 'https://github.com/o/r' }), bin = tempDir(t), { env } = fakeHome(t)
  script(path.join(bin, 'ssh'), 'echo hostname github.com')
  r.git('config', 'remote.origin.pushurl', 'work:o/r')
  const open = PATH => openRepo(r.dir, { env: { ...env, PATH } })
  assert.equal((await open(`${bin}:${env.PATH}`)).remotes[0].refs, 'refs/remotes/origin/')
})
