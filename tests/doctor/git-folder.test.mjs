// tests/doctor/git-folder.test.mjs
// Which repository a folder belongs to, and what is refused in its git folder.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { isInside } from '../../scripts/lib/doctor/exec.mjs'
import { cli } from '../../scripts/doctor.mjs'
import { findRoots, openRepo, readBlobs, readGit } from '../../scripts/lib/doctor/git-read.mjs'
import { REAL_GIT, STATUS, beside, fakeHome, gitHas, gitInFront, makeRepo, plainGit, script, tempDir } from './fixture.mjs'

// ---------------------------------------------------------------- opening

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
  // Some computers allow every folder in the settings for all users, and the doctor follows them: not here.
  const system = path.join(tempDir(t), 'gitconfig'), foreign = gitInFront(t, `export GIT_TEST_ASSUME_DIFFERENT_OWNER=1 GIT_CONFIG_SYSTEM='${system}'`)
  fs.writeFileSync(system, '')
  await assert.rejects(openRepo(r.dir, { env: foreign }), { code: 'NOT_OWNED' })
  await assert.rejects(readGit(r.dir, STATUS, { env: foreign }), { code: 128 })
  fs.writeFileSync(system, '[safe]\n\tdirectory = *\n')
  assert.equal((await openRepo(r.dir, { env: foreign })).branch, 'main', 'the owner allows it')
  fs.appendFileSync(path.join(r.dir, '.git/config'), '[broken\n')
  await assert.rejects(openRepo(r.dir, { env }), { code: 'UNSAFE_CONFIG' })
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

// code is that of openRepo, direct that of the other two.
const refusedBy = async (dir, what, code = 'UNSAFE_CONFIG', direct = 'UNSAFE_CONFIG') => {
  await assert.rejects(readGit(dir, ['for-each-ref']), { code: direct }, `readGit: ${what}`)
  await assert.rejects(readBlobs(dir, [], () => {}), { code: direct }, `readBlobs: ${what}`)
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

// Before 2.48 git gives the text of the record as it is, and calls the worktree prunable because it looks for that
// path from the folder it runs in.
test('a worktree that git names by a relative path is looked for from its record, not from where the doctor runs', async t => {
  const r = makeRepo(t), a = beside(r, 'a'), answer = beside(r, 'answer')
  for (const name of ['a', 'b']) {
    r.git('worktree', 'add', '-q', beside(r, name))
    fs.writeFileSync(path.join(r.dir, '.git/worktrees', name, 'gitdir'), `../../../../${name}/.git\n`)
  }
  const head = r.git('rev-parse', 'HEAD'), prunable = 'prunable gitdir file points to non-existent location'
  const says = (...names) => fs.writeFileSync(answer, [[r.dir, 'main'], ...names.map(name => [name, 'a', prunable])]
    .map(([name, branch, ...more]) => [`worktree ${name}`, `HEAD ${head}`, `branch refs/heads/${branch}`, ...more, '', ''].join('\0')).join(''))
  const env = gitInFront(t, `for a; do [ "$a" = worktree ] && { cat '${answer}'; exit; }; done`)
  const listed = async dir => (await openRepo(dir, { env })).worktrees.map(w => [w.path, w.prunable])
  says('../../../../a', '../../../../b')
  for (const dir of [r.dir, a]) assert.deepEqual(await listed(dir), [[r.dir, false], [a, false], [beside(r, 'b'), false]])
  fs.rmSync(beside(r, 'b'), { recursive: true })
  assert.deepEqual(await listed(r.dir), [[r.dir, false], [a, false], [beside(r, 'b'), true]])

  // One text in two records that leads to two places, and one that no record has.
  for (const [name, to] of [['a', a], ['b', r.dir]]) {
    const record = path.join(r.dir, '.git/worktrees', name)
    fs.mkdirSync(path.join(to, 'deep'))
    fs.symlinkSync(path.join(to, 'deep'), path.join(record, 'link'))
    fs.writeFileSync(path.join(record, 'gitdir'), 'link/../.git\n')
  }
  for (const name of ['link/..', 'tests']) {
    says(name)
    await assert.rejects(openRepo(r.dir, { env }), { code: 'UNSAFE_CONFIG' }, name)
  }

  // One that leads to another repository counts as a dead one, whose folder no check looks into.
  const other = makeRepo(t, { files: { 'private.txt': 'x\n' } }), away = path.relative(path.join(r.dir, '.git/worktrees/b'), other.dir)
  fs.writeFileSync(path.join(r.dir, '.git/worktrees/b/gitdir'), `${away}/.git\n`)
  says(away)
  assert.deepEqual(await listed(r.dir), [[r.dir, false], [other.dir, true]])
})

test('white space at the end of a record is cut off as git does it', async t => {
  for (const [end, folder] of [[' ', 'linked'], ['\t \r', 'linked'], ['', 'linked '], ['\u00a0', null]]) {
    const r = makeRepo(t), linked = beside(r, folder ?? 'linked')
    r.git('worktree', 'add', '-q', '-b', 'side', linked)
    const [name] = fs.readdirSync(path.join(r.dir, '.git/worktrees'))
    fs.writeFileSync(path.join(r.dir, '.git/worktrees', name, 'gitdir'), `${linked}/.git${end}\n`)
    if (folder === null) { await assert.rejects(openRepo(linked), { code: 'UNSAFE_CONFIG' }); continue }
    for (const dir of [r.dir, linked]) assert.deepEqual((await openRepo(dir)).worktrees.map(w => [w.path, w.prunable]), [[r.dir, false], [linked, false]], JSON.stringify(end))
    assert.equal(await readGit(linked, STATUS), '')
  }
  // An empty one, as a crash leaves it, names nothing.
  const r = makeRepo(t)
  r.git('worktree', 'add', '-q', beside(r, 'linked'))
  fs.writeFileSync(path.join(r.dir, '.git/worktrees/linked/gitdir'), '')
  assert.deepEqual((await openRepo(r.dir)).worktrees.map(w => w.path), [r.dir])
})

test('no file of a worktree record is read through a link out of the git folder', async t => {
  const text = 'a text of the owner', outside = path.join(tempDir(t), 'note')
  const LINKS = {
    ...Object.fromEntries(['gitdir', 'commondir', 'HEAD', 'locked'].map(name => [name, record => { fs.writeFileSync(outside, `${text}\n`); relink(outside, path.join(record, name)) }])),
    // Also when what is there would do.
    'a gitdir that would do': record => { fs.copyFileSync(path.join(record, 'gitdir'), outside); relink(outside, path.join(record, 'gitdir')) },
    'a commondir that would do': record => { fs.copyFileSync(path.join(record, 'commondir'), outside); relink(outside, path.join(record, 'commondir')) },
    'the record': record => { const moved = path.join(tempDir(t), 'moved'); fs.renameSync(record, moved); fs.writeFileSync(path.join(moved, 'gitdir'), `${text}\n`); relink(moved, record) },
  }
  for (const [what, make] of Object.entries(LINKS)) {
    const r = makeRepo(t)
    r.git('worktree', 'add', '-q', beside(r, 'linked'))
    make(path.join(r.dir, '.git/worktrees/linked'))
    await refusedBy(r.dir, what)
    const { code, out } = await cli(['scan', '--quick', '--offline', '--dir', r.dir], fakeHome(t).env)
    assert.deepEqual([code, out.reason], [3, 'unsafe-config'], what)
    assert.doesNotMatch(JSON.stringify(out), /of the owner/, what)
  }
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
    // What a linked worktree has for itself. git lists the branch and commit of each. The link of HEAD goes through the
    // folder refs, which git makes there since 2.44; without it the link leads nowhere, see below.
    ...['HEAD', 'index', 'logs', 'refs'].map(name => [`the worktree's ${name}`, git => {
      fs.mkdirSync(path.join(git, 'worktrees/linked/refs'), { recursive: true })
      relink(name === 'HEAD' ? `refs/${'../'.repeat(40)}${theirs}/HEAD` : path.join(theirs, name), path.join(git, 'worktrees/linked', name))
    }]),
    ['the worktree\'s commondir', git => fs.writeFileSync(path.join(git, 'worktrees/linked/commondir'), `${theirs}\n`)],
    ['worktrees', git => { fs.renameSync(path.join(git, 'worktrees'), path.join(git, '../../moved')); relink('../../moved', path.join(git, 'worktrees')) }, 'NOT_A_REPO'],
    // No link, and the same effect. Before 2.54 git does not know this form and reads nothing in such a repository.
    ['extensions.refStorage', git => fs.appendFileSync(path.join(git, 'config'), `[core]\n\trepositoryFormatVersion = 1\n[extensions]\n\trefStorage = files://${theirs}\n`), 'UNSAFE_CONFIG', gitHas(2, 54) ? 'UNSAFE_CONFIG' : 128],
  ]
  for (const [what, make, fromLinked = 'UNSAFE_CONFIG', direct] of REFUSED) {
    const r = makeRepo(t)
    r.git('worktree', 'add', '-q', beside(r, 'linked'))
    make(path.join(r.dir, '.git'))
    if (direct === 128) assert.equal(plainGit(r.dir, ['for-each-ref']).status, 128, `git itself: ${what}`)
    await refusedBy(r.dir, what, 'UNSAFE_CONFIG', direct)
    await assert.rejects(openRepo(beside(r, 'linked')), { code: fromLinked }, `from the linked worktree: ${what}`)
  }

  // Without the folder that the link goes through, nobody comes to the other repository, git neither.
  other.git('symbolic-ref', 'HEAD', 'refs/heads/private')
  const without = makeRepo(t), record = path.join(without.dir, '.git/worktrees/linked')
  without.git('worktree', 'add', '-q', beside(without, 'linked'))
  relink(`refs/${'../'.repeat(40)}${theirs}/HEAD`, path.join(record, 'HEAD'))
  const list = () => plainGit(without.dir, ['worktree', 'list', '--porcelain']).stdout
  fs.rmSync(path.join(record, 'refs'), { recursive: true, force: true })
  assert.doesNotMatch(list(), /heads.private/)
  assert.deepEqual((await openRepo(without.dir)).worktrees.map(w => [w.path, w.branch]), [[without.dir, 'main'], [beside(without, 'linked'), null]])
  fs.mkdirSync(path.join(record, 'refs'))
  assert.match(list(), /heads.private/, 'with it git does')
  await refusedBy(without.dir, 'the folder refs came later')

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

test('many loose refs take little time, too many folders are UNSAFE_CONFIG', { timeout: 60000 }, async t => {
  const r = makeRepo(t), head = r.git('rev-parse', 'HEAD'), refs = path.join(r.dir, '.git/refs/heads')
  for (let i = 0; i < 20000; i++) {
    if (i % 100 === 0) fs.mkdirSync(path.join(refs, `team${i / 100}`))
    fs.writeFileSync(path.join(refs, `team${Math.floor(i / 100)}`, String(i)), `${head}\n`)
  }
  const start = Date.now()
  await openRepo(r.dir)
  const took = Date.now() - start
  assert.ok(took < 1000, `${took} ms`)
  await assert.rejects(openRepo(r.dir, { maxFolders: 150 }), { code: 'UNSAFE_CONFIG' })
  await openRepo(r.dir, { maxFolders: 250 })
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
    [beside(r, 'beside/middle'), null], [beside(r, 'beside/middle/inner'), null], [beside(r, 'shared'), 'main'], [beside(r, 'reference'), 'main'],
    [beside(r, 'empty'), 'main'], [beside(r, 'link'), 'main', r.dir],
  ]
  // An older git could fetch while it reads a partial clone, so that one is refused: see 'a partial clone fetches nothing'.
  if (gitHas(2, 45)) SHAPES.push([beside(r, 'partial'), 'main'])
  else await assert.rejects(openRepo(beside(r, 'partial')), { code: 'OLD_GIT' })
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

const ROOT = process.getuid?.() === 0

test('worktree records that cannot be listed are UNSAFE_CONFIG, and the git folder in use is always looked at', { skip: ROOT }, async t => {
  const other = makeRepo(t, { files: { 'private.txt': 'x\n' } }), r = makeRepo(t), linked = beside(r, 'linked'), ran = beside(r, 'ran')
  const { env } = fakeHome(t)
  r.git('worktree', 'add', '-q', linked)
  const record = path.join(r.dir, '.git/worktrees/linked')
  fs.writeFileSync(path.join(linked, '.git'), 'gitdir: ../repo/.git/worktrees/linked\n')
  fs.writeFileSync(path.join(record, 'gitdir'), '../../../../linked/.git\n')
  script(path.join(linked, 'bin/git'), `touch '${ran}'\nexec '${REAL_GIT}' "$@"`)
  relink(path.join(other.dir, '.git/index'), path.join(record, 'index'))
  fs.chmodSync(path.dirname(record), 0o311)
  assert.match(plainGit(linked, ['ls-files', '-s']).stdout, /private/, 'git does read it')

  const options = { env: { ...env, PATH: `${linked}/bin:${env.PATH}` } }
  for (const dir of [r.dir, linked]) {
    await assert.rejects(openRepo(dir, options), { code: 'UNSAFE_CONFIG' }, dir)
    await assert.rejects(readGit(dir, ['ls-files', '-s'], options), { code: 'UNSAFE_CONFIG' }, dir)
    assert.throws(() => findRoots(dir), { code: 'UNSAFE_CONFIG' }, dir)
  }
  assert.equal(fs.existsSync(ran), false)
})

test('a path in a git folder, or from git, that is not valid text is UNSAFE_CONFIG', async t => {
  // What a careless reader makes of the byte ff is a name that may exist too.
  const bytes = text => Buffer.from(text.replaceAll('\ufffd', '\xff'), 'latin1')
  const helper = makeRepo(t) // its git runs in a folder that is not renamed
  const odd = file => { fs.writeFileSync(file, bytes(fs.readFileSync(file, 'utf8'))) }
  for (const which of ['.git', 'gitdir', 'commondir']) {
    const r = makeRepo(t), linked = beside(r, 'linked\ufffd')
    fs.renameSync(r.dir, beside(r, 'main\ufffd'))
    const main = beside(r, 'main\ufffd'), record = path.join(main, '.git/worktrees/linked')
    helper.git('-C', main, 'worktree', 'add', '-q', '-b', 'linked', linked)
    const at = path.join(main, '.git/worktrees', fs.readdirSync(path.dirname(record))[0])
    fs.writeFileSync(path.join(at, 'commondir'), `${main}/.git\n`)
    await openRepo(linked)
    odd({ '.git': path.join(linked, '.git'), gitdir: path.join(at, 'gitdir'), commondir: path.join(at, 'commondir') }[which])
    assert.throws(() => findRoots(linked), { code: 'UNSAFE_CONFIG' }, which)
    await refusedBy(linked, which)
  }

  // git's own answers, by a git that prints the byte ff in place of that character.
  const r = makeRepo(t), dir = beside(r, 'x\ufffd')
  fs.renameSync(r.dir, dir)
  for (const call of ['--absolute-git-dir', '--git-common-dir', 'worktree']) {
    const env = gitInFront(t, `for a; do [ "$a" = ${call} ] && { '${REAL_GIT}' "$@" | LC_ALL=C sed "s/$(printf '\\357\\277\\275')/$(printf '\\377')/g"; exit; }; done`)
    await assert.rejects(openRepo(dir, { env }), { code: 'UNSAFE_CONFIG' }, call)
  }
  await openRepo(dir)

  // An answer that is neither yes nor no.
  const env = gitInFront(t, `for a; do [ "$a" = --is-shallow-repository ] && { '${REAL_GIT}' "$@" | sed 's/^false$/perhaps/'; exit; }; done`)
  await assert.rejects(openRepo(dir, { env }), { code: 'UNSAFE_CONFIG' })

  // And the system's: a folder whose real name is not valid text.
  const { native } = fs.realpathSync
  t.mock.method(fs.realpathSync, 'native', (file, options) => {
    const real = bytes(native(file))
    return options?.encoding === 'buffer' ? real : real.toString()
  })
  assert.throws(() => findRoots(dir), { code: 'UNSAFE_CONFIG' })
  assert.equal(isInside(dir, []), true, 'nothing is run from it')
  assert.equal(isInside(r.dir.replace(/repo$/, ''), []), false)
})

// macOS makes no file whose name is not valid UTF-8, so the folder listing is changed: `odd` in a
// name becomes the byte ff, or what node makes of it when it is asked for text.
function oddNames(t) {
  const swap = (entry, options) => {
    const latin = Buffer.from(entry.name).toString('latin1').replace('odd', '\xff')
    const name = Buffer.from(latin, 'latin1')
    return Object.assign(Object.create(entry), { name: options?.encoding === 'buffer' ? name : name.toString() })
  }
  const { opendirSync, readdirSync } = fs
  t.mock.method(fs, 'opendirSync', (file, options) => {
    const folder = opendirSync(file, options)
    return { readSync: () => { const entry = folder.readSync(); return entry && swap(entry, options) }, closeSync: () => folder.closeSync() }
  })
  t.mock.method(fs, 'readdirSync', (file, options) => {
    const entries = readdirSync(file, { ...options, withFileTypes: true }).map(entry => swap(entry, options))
    return options?.withFileTypes ? entries : entries.map(entry => entry.name)
  })
}

test('a folder or link in the git folder whose name is not valid text is UNSAFE_CONFIG, a file is not', async t => {
  const REFUSED = {
    'a folder of refs': git => fs.mkdirSync(path.join(git, 'refs/heads/odd')),
    'a link in refs': git => fs.symlinkSync('main', path.join(git, 'refs/heads/odd')),
    'a worktree record': git => fs.mkdirSync(path.join(git, 'worktrees/odd'), { recursive: true }),
    'a linked worktree record': git => { fs.mkdirSync(path.join(git, 'worktrees')); fs.symlinkSync('..', path.join(git, 'worktrees/odd')) },
  }
  const repos = Object.entries(REFUSED).map(([what, make]) => {
    const r = makeRepo(t)
    make(path.join(r.dir, '.git'))
    return [what, r.dir]
  })
  const fine = makeRepo(t)
  fs.mkdirSync(path.join(fine.dir, '.git/worktrees'))
  for (const name of ['refs/heads/odd', 'logs/odd', 'worktrees/odd']) fs.writeFileSync(path.join(fine.dir, '.git', name), '')
  oddNames(t)
  for (const [what, dir] of repos) {
    await refusedBy(dir, what)
    if (what.includes('record')) assert.throws(() => findRoots(dir), { code: 'UNSAFE_CONFIG' }, what)
  }
  await openRepo(fine.dir)
})

test('what cannot be read in a git folder is UNSAFE_CONFIG, not absent', { skip: ROOT }, async t => {
  const linkedRepo = () => {
    const r = makeRepo(t)
    r.git('worktree', 'add', '-q', beside(r, 'linked'))
    return r
  }
  const locked = linkedRepo()
  fs.chmodSync(path.join(locked.dir, '.git/worktrees/linked'), 0o600) // listed, and nothing in it can be reached
  assert.throws(() => findRoots(locked.dir), { code: 'UNSAFE_CONFIG' })
  await refusedBy(locked.dir, 'a record that cannot be entered')

  const away = linkedRepo()
  fs.mkdirSync(beside(away, 'closed'))
  away.git('worktree', 'move', beside(away, 'linked'), beside(away, 'closed/linked'))
  fs.chmodSync(beside(away, 'closed'), 0o000)
  assert.throws(() => findRoots(away.dir), { code: 'UNSAFE_CONFIG' }, 'a worktree in a folder that cannot be entered')

  const garbled = linkedRepo()
  fs.writeFileSync(beside(garbled, 'linked/.git'), 'something else\n')
  assert.throws(() => findRoots(beside(garbled, 'linked')), { code: 'UNSAFE_CONFIG' }, 'a .git file of another form')

  // git lists a branch it cannot read as one without a commit.
  for (const where of ['repo', 'linked']) {
    const broken = linkedRepo()
    fs.writeFileSync(path.join(broken.dir, '.git/refs/heads', where === 'repo' ? 'main' : 'linked'), '')
    await assert.rejects(openRepo(broken.dir), { code: 'UNSAFE_CONFIG', detail: 'broken-ref' }, where)
  }
})

test('from a linked worktree, the main working folder of a submodule is listed; one that nothing names is UNSAFE_CONFIG', async t => {
  const inner = makeRepo(t), r = makeRepo(t)
  r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner.dir, 'sub')
  r.git('-C', path.join(r.dir, 'sub'), 'worktree', 'add', '-q', beside(r, 'subtree'))
  const main = (await openRepo(beside(r, 'subtree'))).worktrees.find(w => w.main)
  assert.deepEqual([main?.path, main?.prunable, main?.branch], [path.join(r.dir, 'sub'), false, 'main'])
  fs.rmSync(path.join(r.dir, 'sub'), { recursive: true })
  const gone = (await openRepo(beside(r, 'subtree'))).worktrees.find(w => w.main)
  assert.deepEqual([gone.path, gone.prunable], [path.join(r.dir, 'sub'), true])

  r.git('init', '-q', '-b', 'main', '--separate-git-dir', beside(r, 'elsewhere'), beside(r, 'separate'))
  r.git('-C', beside(r, 'separate'), 'commit', '-q', '--allow-empty', '-m', 'x')
  r.git('-C', beside(r, 'separate'), 'worktree', 'add', '-q', beside(r, 'side'))
  await assert.rejects(openRepo(beside(r, 'side')), { code: 'UNSAFE_CONFIG', detail: 'separate-git-dir' })
  r.git('-C', beside(r, 'separate'), 'config', 'core.worktree', beside(r, 'separate'))
  const side = await openRepo(beside(r, 'side'))
  assert.deepEqual(side.worktrees.map(w => [w.path, w.main]), [[beside(r, 'separate'), true], [beside(r, 'side'), false]])
  assert.ok(side.roots.includes(beside(r, 'separate')))
})

test('the look through the git folder ends at the deadline', async t => {
  const r = makeRepo(t)
  const { opendirSync } = fs
  // Each folder takes 100 ms; there are more than twenty.
  t.mock.method(fs, 'opendirSync', (...args) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    return opendirSync(...args)
  })
  for (let i = 0; i < 20; i++) fs.mkdirSync(path.join(r.dir, '.git/refs/heads', String(i)))
  const start = Date.now()
  await assert.rejects(openRepo(r.dir, { deadline: start + 500 }), { code: 'TIMEOUT' })
  assert.ok(Date.now() - start < 1000, `${Date.now() - start} ms`)
})
