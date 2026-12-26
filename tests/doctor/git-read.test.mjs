// tests/doctor/git-read.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import v8 from 'node:v8'
import vm from 'node:vm'
import { spawn, spawnSync } from 'node:child_process'
import { cli } from '../../scripts/doctor.mjs'
import { openRepo, readBlobs, readGit } from '../../scripts/lib/doctor/git-read.mjs'
import { REAL_GIT, STATUS, beside, fakeHome, gitHas, gitInFront, makeRepo, plainGit, script, tempDir, treeHash } from './fixture.mjs'

const MB = 1024 * 1024
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
// Runs any command with the environment that readGit gives to git, past the list of commands:
// what the settings alone hold off.
const underSettings = (t, dir, command, more = false) =>
  readGit(dir, STATUS, { env: gitInFront(t, `for a; do if [ "$a" = status ]; then ${more ? '' : 'exec '}'${REAL_GIT}' -C '${dir}' ${command}\nexit; fi; done`) })

// ---------------------------------------------------------------- nothing runs

// git starts the commands of [hook "<name>"] sections since 2.54. Before it these two traps cannot fire, and that they do
// not is what the tests want to see then; every other trap has to fire with every git.
const CONFIG_HOOKS = ['config-hook-named', 'config-hook-empty'], knowsConfigHooks = gitHas(2, 54)
const firesConfigHooks = names => { for (const name of CONFIG_HOOKS) assert.equal(names.includes(name), knowsConfigHooks, `${name}: ${names}`) }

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
  for (const name of ['clean-linked', 'fsmonitor', 'submodule-fsmonitor', 'gpg', 'hook-post-index-change']) assert.ok(r.names().includes(name), `${name}: ${r.names()}`)
  firesConfigHooks(r.names())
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
  assert.ok(r.names().includes('hook-post-index-change'), `${r.names()}`)
  firesConfigHooks(r.names())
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

// The driver of a repository in which two branches changed the same file and a merge took one side.
function withMergeDriver(t) {
  const r = makeRepo(t, { files: { a: '1\n', '.gitattributes': '* merge=mine\n' } }), ran = beside(r, 'ran')
  r.git('checkout', '-q', '-b', 'side'); r.write('a', '2\n'); r.commit('side')
  r.git('checkout', '-q', 'main'); r.write('a', '3\n'); r.commit('main')
  r.git('merge', '-q', '-s', 'ours', 'side')
  r.git('config', 'merge.mine.driver', script(beside(r, 'driver'), `echo x >> '${ran}'; exit 1`))
  return { ...r, ran }
}

test('log makes no merge again: neither through -m and log.diffMerges, nor in the form the doctor uses', async t => {
  const r = withMergeDriver(t), DASH_M = ['log', '-1', '--raw', '--format=', '-m'], FORM = ['log', '-1', '--raw', '--format=', '--diff-merges=separate']
  const want = plainGit(r.dir, FORM).stdout.trim()
  assert.equal(want.split('\n').length, 1)
  for (const how of ['remerge', 'off', 'combined']) {
    r.git('config', 'log.diffMerges', how)
    assert.equal((await underSettings(t, r.dir, DASH_M.join(' '))).trim(), want, how)
    assert.equal(await readGit(r.dir, FORM), want, how)
  }
  assert.equal(fs.existsSync(r.ran), false)
  r.git('config', 'log.diffMerges', 'remerge')
  plainGit(r.dir, DASH_M)
  assert.equal(fs.existsSync(r.ran), true, 'the trap works')
})

// [setting, value, a call that it changes, the folder of the call]
const CHANGES = [
  ['color.grep', 'always', ['grep', '--cached', '-zonawE', 'word']], ['color.diff', 'always', ['log', '-1', '--raw']],
  ['grep.column', 'true', ['grep', '--cached', '-zonawE', 'word']], ['grep.lineNumber', 'true', ['grep', '--cached', 'word']], ['grep.fullName', 'true', ['grep', '--cached', 'word'], 'sub'],
  ['grep.patternType', 'fixed', ['grep', '--cached', 'wor.']], ['grep.extendedRegexp', 'true', ['grep', '--cached', 'word+']],
  ['status.showStash', 'true', STATUS], ['status.showUntrackedFiles', 'no', ['status', '--porcelain']], ['status.renames', 'false', ['status', '--porcelain']],
  ['log.abbrevCommit', 'true', ['log', '-1']], ['log.date', 'raw', ['log', '-1', '--format=%ad']], ['log.decorate', 'full', ['log', '-1']], ['log.follow', 'true', ['log', '--format=%H', '--', 'sub/new']],
  ['i18n.logOutputEncoding', 'latin1', ['log', '--format=%s']], ['i18n.commitEncoding', 'latin1', ['log', '--format=%s']],
  ['diff.relative', 'true', ['log', '--raw', '--format='], 'sub'], ['diff.orderFile', '/no/such/file', STATUS], ['diff.renames', 'false', ['log', '--raw', '--format=']], ['diff.ignoreSubmodules', 'all', ['log', '--raw', '--format=']],
  ['core.abbrev', '5', ['rev-parse', '--short', 'HEAD']], ['core.warnAmbiguousRefs', 'false', ['for-each-ref', '--format=%(refname:short)']],
  ['core.bigFileThreshold', '1', ['cherry', 'theirs', 'ours']],
  ...(gitHas(2, 43) ? [['attr.tree', 'HEAD', ['check-attr', '-z', 'filter', 'a.big']]] : []),
]
test('no setting changes what the doctor reads', async t => {
  const r = makeRepo(t, { files: { a: 'word\nword+\nwor.\n', old: '1\n2\n3\n', 'sub/b': 'word\n', '.gitattributes': '*.big filter=big\n' } })
  r.git('mv', 'old', 'sub/new'); r.commit('é')
  r.git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},module`); r.git('commit', '-q', '-m', 'module')
  r.git('branch', 'other'); r.git('tag', 'other')
  // The same change in two versions of a file that differ far away from it.
  const long = changed => `${Array.from({ length: 30 }, (_, i) => (changed.includes(i) ? 'new' : `line ${i}`)).join('\n')}\n`
  r.write('long', long([])); r.commit('long')
  r.git('checkout', '-q', '-b', 'ours'); r.write('long', long([25])); r.commit('change')
  r.git('checkout', '-q', '-b', 'theirs', 'main'); r.write('long', long([2])); r.commit('before'); r.write('long', long([2, 25])); r.commit('the same change')
  r.git('checkout', '-q', 'main')
  r.write('a', 'word\nstashed\n'); r.git('stash', 'push', '-q')
  r.git('mv', 'sub/b', 'sub/c'); r.write('.gitattributes', '*.big filter=here\n'); r.write('untracked', 'x\n')
  for (const [key, value, args, folder = ''] of CHANGES) {
    const dir = path.join(r.dir, folder), before = await readGit(dir, args), plain = plainGit(dir, args)
    assert.equal(plain.status, 0, plain.stderr)
    r.git('config', key, value)
    assert.equal(await readGit(dir, args), before, `${key} = ${value}`)
    // cherry of git 2.43 does not obey this one, that of 2.54 does; those between were not tried.
    if (key !== 'core.bigFileThreshold' || gitHas(2, 54)) assert.notEqual(plainGit(dir, args).stdout, plain.stdout, `${key} = ${value} changes the answer of plain git`)
    r.git('config', '--unset', key)
  }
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
      '--submodule=diff', '-m', '--diff-merges=on', '--diff-merges=remerge', '--diff-merges=separate', '--ext-diff', '--textconv', '--show-signature', '--alternate-refs', '--format=%G?', '--format=%H %+GS', '--pretty=format:%GK',
      '--format=%H\n%G?', '--format=mine', '--pretty=mine', '--format=%(describe)', '--output=x'].map(o => ['log', o]),
    ['log', '--raw', '-m'], ['log', '--raw', '--diff-merges=on'], ['log', '--raw', '--diff-merges=remerge'],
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
    ['log', '-1', '--raw', '--diff-merges=separate'], ['log', '-1', '--format=%H%x00%ct'], ['rev-list', '--parents', '--timestamp', '--branches', '--stdin', '--not', '--remotes=origin'], ['rev-list', '--objects', '--all', '--reflog', '--missing=print'], ['rev-list', '--walk-reflogs', '--ignore-missing', '--stdin'],
    ['rev-list', '--count', 'HEAD..HEAD'], ['cat-file', '--batch-check'], ['ls-files', '-s', '-z'], ['ls-files', '-v'], ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], ['ls-tree', '-z', '-r', 'HEAD'],
    ['check-attr', '-z', '--stdin', 'filter'], ['grep', '--cached', '--no-textconv', '-zoawE', 'a'], ['grep', '--cached', '-e', 'a'], ['grep', '--cached', '--no-textconv', '-zonawE', 'a', '--', ':(icase)*'], ['for-each-ref', '--format=%(refname)'], ['merge-base', '--is-ancestor', 'HEAD', 'HEAD'],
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

  if (gitHas(2, 45)) {
    const repo = await openRepo(dir)
    assert.equal(repo.partial, true)
    await assert.rejects(repo.git(['cat-file', '-p', oid]), { code: 128 })
    const got = []
    await readBlobs(dir, [oid], (...a) => { got.push(a) })
    assert.deepEqual(got, [[oid, null, 'missing']])
  } else {
    // GIT_NO_LAZY_FETCH is not known yet: nothing is read, and the owner is told what to do.
    for (const call of [() => openRepo(dir), () => readGit(dir, ['cat-file', '-p', oid]), () => readBlobs(dir, [oid], () => {})]) await assert.rejects(call, { code: 'OLD_GIT' })
    const { code, out } = await cli(['scan', '--quick', '--dir', dir], fakeHome(t).env)
    assert.deepEqual([code, out.state, out.reason], [3, 'refused', 'old-git'])
    assert.match(out.detail, /2\.45 for a partial clone; update git/)
  }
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
  // Node frees the memory of a collected buffer a little later, in another thread, so one look
  // right after gc() also counts dead buffers. What is still there after a second is held.
  const held = async () => {
    for (let i = 0; ; i++) {
      gc()
      const bytes = process.memoryUsage().arrayBuffers - start
      if (bytes < 20 * MB || i === 20) return bytes
      await wait(50)
    }
  }
  let n = 0, most = 0, inside = 0
  await readBlobs(r.dir, oids, async (oid, bytes) => {
    assert.equal(++inside, 1, 'one at a time')
    assert.equal(oid, oids[n++])
    assert.equal(bytes.length, MB - 1)
    assert.equal(bytes.toString('latin1', 0, 20).split('\n')[0], `version ${n}`)
    if (n === 1) await wait(300) // time enough to read far ahead, for a reader that does
    if (n % 20 === 1) most = Math.max(most, await held())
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

test('a graft file hides no history', async t => {
  const r = makeRepo(t, { files: { a: '1\n' } })
  r.write('a', '2\n')
  const head = r.commit('two')
  fs.mkdirSync(path.join(r.dir, '.git/info'), { recursive: true })
  fs.writeFileSync(path.join(r.dir, '.git/info/grafts'), `${head}\n`)
  assert.equal((await readGit(r.dir, ['rev-list', '--objects', '--all'])).trim().split('\n').length, 6)
})

test('readBlobs: small, empty and missing versions in order; only object ids; an onBlob that throws', async t => {
  const r = makeRepo(t, { files: { a: 'a\n', empty: '', zero: 'x\0\n\ny' } })
  const id = name => r.git('rev-parse', `HEAD:${name}`)
  const none = '1'.repeat(40)
  const got = []
  async function* source() { for (const oid of [id('a'), none, id('empty'), id('zero'), id('a')]) yield oid }
  await readBlobs(r.dir, source(), (oid, bytes, why) => { got.push([oid, bytes ? bytes.toString() : why]) })
  assert.deepEqual(got, [[id('a'), 'a\n'], [none, 'missing'], [id('empty'), ''], [id('zero'), 'x\0\n\ny'], [id('a'), 'a\n']])

  const many = Array(12000).fill(id('a'))
  let n = 0
  await readBlobs(r.dir, many, () => { n++ })
  assert.equal(n, many.length)

  await readBlobs(r.dir, [], () => assert.fail('nothing was asked'))
  await assert.rejects(readBlobs(r.dir, ['HEAD:a'], () => {}), TypeError)
  await assert.rejects(readBlobs(r.dir, [id('a')], () => { throw new Error('mine') }), /mine/)
})

// ---------------------------------------------------------------- calls

test('a hanging include ends as TIMEOUT', { timeout: 20000 }, async t => {
  const r = makeRepo(t)
  assert.equal(spawnSync('mkfifo', [beside(r, 'pipe')]).status, 0)
  r.git('config', 'include.path', beside(r, 'pipe'))
  const from = Date.now()
  await assert.rejects(readGit(r.dir, STATUS, { timeoutMs: 500 }), { code: 'TIMEOUT' })
  await assert.rejects(openRepo(r.dir, { deadline: Date.now() + 500 }), { code: 'TIMEOUT' })
  assert.ok(Date.now() - from < 5000)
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
    const { code, out } = await cli(['scan', '--quick', '--dir', r.dir], old)
    assert.deepEqual([code, out.state, out.reason], [3, 'refused', 'old-git'])
    assert.match(out.detail, /2\.45 for a partial clone; update git/)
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
  // a bundle on this computer, which git copies into the repository without asking whether it may.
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
