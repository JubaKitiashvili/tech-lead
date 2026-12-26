// tests/doctor/run.test.mjs
// What a check gets: ctx. The runner itself and the command line are in cli.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { beside, commitObject, deletedBranch, fakeHome, gitHas, gitInFront, gone, makeRepo, pidsIn, pushed, script, tempDir } from './fixture.mjs'
import { fakeCheck, NOTHING, scanIn } from './scan-fixture.mjs'
import { finding } from '../../scripts/lib/doctor/finding.mjs'
import { parseRemote } from '../../scripts/lib/doctor/remote.mjs'
import { insideOf } from '../../scripts/lib/doctor/context.mjs'
import { runChecks } from '../../scripts/lib/doctor/run.mjs'
import { secretHash } from '../../scripts/lib/doctor/secrets.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
// Runs fn(ctx) as a check would, with the time and the limits of one; its answer, or its error.
async function inCheck(scan, fn, more) {
  let got
  const r = await runChecks(scan.ctx, [fakeCheck('probe', async ctx => {
    try { got = { value: await fn(ctx) } } catch (error) { got = { error } }
    return NOTHING
  }, more)])
  return { ...got, notChecked: r.notChecked }
}

test('ctx has the agreed fields and nothing else', async t => {
  const { env, home } = fakeHome(t), r = makeRepo(t)
  const scan = await scanIn(r.dir, { ...env, SECRET_OF_THE_OWNER: 'x' }, { now: Date.parse('2026-12-24T10:00:00Z') })
  const { value: ctx } = await inCheck(scan, ctx => ctx)
  const FIELDS = ['allowed', 'configDir', 'env', 'facts', 'fetch', 'files', 'hash', 'home', 'left', 'now', 'onRemotes', 'repo', 'resolveSshHost', 'saved', 'texts', 'tool']
  assert.deepEqual([Object.keys(ctx).sort(), Object.keys(scan.ctx).sort()], [FIELDS, FIELDS])
  assert.deepEqual([ctx.home, ctx.configDir, ctx.now], [home, path.join(home, '.claude'), Date.parse('2026-12-24T10:00:00Z')])
  assert.equal(ctx.hash('a value'), secretHash(scan.store.key, 'a value'))
  assert.deepEqual(ctx.saved('probe'), [])
  assert.equal(ctx.allowed('npm-names'), false)
  scan.store.allow('npm-names')
  assert.equal(ctx.allowed('npm-names'), true)
  assert.equal(ctx.repo.top, r.dir)
  // The answer of the scan itself: ssh is asked once.
  script(path.join(home, 'bin/ssh'), `echo x >> '${home}/asked'; echo "hostname github.com"; echo "port 22"`)
  r.git('remote', 'add', 'origin', 'git@work:me/app.git')
  const aliased = await scanIn(r.dir, { ...env, PATH: `${home}/bin:${env.PATH}` })
  const { value: found } = await inCheck(aliased, ctx => parseRemote('git@work:me/app.git', ctx.resolveSshHost))
  assert.deepEqual([found.kind, found.owner, fs.readFileSync(path.join(home, 'asked'), 'utf8')], ['github', 'me', 'x\n'])
  const other = await scanIn(r.dir, { ...env, CLAUDE_CONFIG_DIR: '/else/where' })
  assert.equal(other.ctx.configDir, '/else/where')
})

test('a tool sees the cleaned environment, runs nothing of the project and never git', async t => {
  const { env } = fakeHome(t), r = makeRepo(t), out = tempDir(t)
  script(path.join(r.dir, 'bin/made-up'), 'echo planted')
  script(path.join(out, 'made-up'), 'echo "own [$SECRET_OF_THE_OWNER]"')
  const scan = await scanIn(r.dir, { ...env, PATH: `${r.dir}/bin:${out}:${env.PATH}`, SECRET_OF_THE_OWNER: 'x' })
  const { value } = await inCheck(scan, ctx => ctx.tool('made-up', []))
  assert.equal(value.stdout, 'own []\n')
  // Roots that a check names are added to those of the scan.
  const more = await inCheck(scan, ctx => ctx.tool('made-up', [], { roots: [], env: { PATH: `${r.dir}/bin:${out}:${env.PATH}` } }))
  assert.equal(more.value.stdout, 'own []\n')
  assert.equal((await inCheck(scan, ctx => ctx.tool('made-up', [], { roots: [out] }))).value.missing, true)
  const { error } = await inCheck(scan, ctx => ctx.tool('git', ['status']))
  assert.ok(error instanceof TypeError)
})

test('files: tracked with oid and mode, untracked, not ignored; read once for all checks', async t => {
  const r = makeRepo(t, { files: { '.gitignore': '*.log\n', 'a b/ü\n.txt': 'x\n', 'run.sh': 'y\n' } }), dir = tempDir(t)
  fs.symlinkSync('run.sh', path.join(r.dir, 'link'))
  r.commit('second')
  r.write('new.txt', 'n'); r.write('x.log', 'l'); r.write('nested/n.txt', 'n')
  assert.equal(spawnSync('git', ['init', '-q', path.join(r.dir, 'nested')], { env: { PATH: process.env.PATH, HOME: '/var/empty' } }).status, 0)
  const env = gitInFront(t, `case "$*" in *ls-files*) echo x >> '${dir}/calls';; esac`)
  const { ctx } = await scanIn(path.join(r.dir, 'a b'), env)
  const [{ tracked, untracked }, again] = await Promise.all([ctx.files(), ctx.files()])
  assert.deepEqual(tracked.map(f => [f.path, f.mode]), [['.gitignore', '100644'], ['a b/ü\n.txt', '100644'], ['link', '120000'], ['run.sh', '100644']])
  assert.equal(tracked.find(f => f.path === 'run.sh').oid, commitObject(r, 'run.sh'))
  assert.deepEqual(untracked, ['new.txt'])
  assert.deepEqual([again.tracked, again.untracked], [tracked, untracked])
  // One check cannot change what the next one sees.
  for (const change of [() => tracked.reverse(), () => untracked.push('x'), () => { tracked[0].path = 'x' }]) assert.throws(change, TypeError)
  assert.equal(fs.readFileSync(path.join(dir, 'calls'), 'utf8'), 'x\nx\n')
})

test('files: a file in conflict is one entry, and texts gives every staged version', async t => {
  const r = makeRepo(t, { files: { 'a.txt': 'base\n' } }), { env } = fakeHome(t)
  r.git('checkout', '-q', '-b', 'other'); r.write('a.txt', 'theirs\n'); r.commit('t')
  r.git('checkout', '-q', 'main'); r.write('a.txt', 'ours\n'); r.commit('o')
  assert.throws(() => r.git('merge', 'other'))
  const { ctx } = await scanIn(r.dir, env)
  assert.deepEqual((await ctx.files()).tracked, [{ path: 'a.txt', oid: commitObject(r, 'a.txt'), mode: '100644' }])
  const { texts } = await ctx.texts('a.txt')
  assert.deepEqual(texts.filter(x => x.where === 'staged').map(x => x.text).sort(), ['base\n', 'ours\n', 'theirs\n'])
})

test('a file name that is not valid text is counted as not checked, once and by number', async t => {
  const r = makeRepo(t, { files: { 'a.txt': 'x' } }), { env } = fakeHome(t)
  const name = Buffer.concat([Buffer.from(`100644 ${commitObject(r, 'a.txt')}\t`), Buffer.from([0x62, 0xff, 0x0a])])
  assert.equal(spawnSync('git', ['-C', r.dir, 'update-index', '--index-info'], { input: name, env: { PATH: process.env.PATH, HOME: '/var/empty' } }).status, 0)
  const scan = await scanIn(r.dir, env), names = async ctx => { const { tracked } = await ctx.files(); return { ...NOTHING, facts: { names: tracked.map(f => f.path) } } }
  const { notChecked, facts } = await runChecks(scan.ctx, [fakeCheck('one', names), fakeCheck('two', names)])
  assert.deepEqual(facts.names, ['a.txt'])
  assert.deepEqual(notChecked.map(x => [x.kind, x.reason]), [['needs-you', 'file-names']])
  assert.match(notChecked[0].text, /^1 file/)
})

// ---------------------------------------------------------------- texts

test('texts: a staged key behind a blanked working copy', async t => {
  const r = makeRepo(t, { files: { 'same.env': 'A=1\n', '.env': 'A=\n' } }), { env } = fakeHome(t)
  r.write('.env', 'KEY=staged\n'); r.git('add', '.env')
  r.write('.env', 'KEY=\n'); r.write('new.env', 'N=1\n')
  const { ctx } = await scanIn(r.dir, env)
  assert.deepEqual(await ctx.texts('.env'), { texts: [{ where: 'file', text: 'KEY=\n' }, { where: 'staged', oid: r.git('rev-parse', ':.env'), text: 'KEY=staged\n' }] })
  assert.deepEqual(await ctx.texts('same.env'), { texts: [{ where: 'file', text: 'A=1\n' }] })
  assert.deepEqual(await ctx.texts('new.env'), { texts: [{ where: 'file', text: 'N=1\n' }] })
  assert.deepEqual(await ctx.texts('none'), { texts: [], refused: 'missing' })
  assert.deepEqual(await ctx.texts('../x'), { texts: [], refused: 'outside' })
})

test('texts: a link, a removed file, a binary one, one that is too big, a submodule', async t => {
  const r = makeRepo(t, { files: { 'link.env': 'K=1\n', 'gone.env': 'G=1\n', 'bin.env': 'B=1\n', 'big.env': 'x'.repeat(1024 * 1024 + 1), 'was-bin': 'a\0b' } }), { env } = fakeHome(t)
  fs.symlinkSync('/etc/hosts', path.join(r.dir, 'always-link'))
  r.commit('link')
  r.git('update-index', '--add', '--cacheinfo', `160000,${r.git('rev-parse', 'HEAD')},sub`)
  fs.rmSync(path.join(r.dir, 'link.env')); fs.symlinkSync('/etc/hosts', path.join(r.dir, 'link.env'))
  fs.rmSync(path.join(r.dir, 'gone.env'))
  r.write('bin.env', 'a\0b'); r.write('big.env', 'small'); r.write('was-bin', 'text')
  const { ctx } = await scanIn(r.dir, env)
  const short = async file => { const { texts, refused } = await ctx.texts(file); return [texts.map(x => [x.where, x.text]), refused] }
  assert.deepEqual(await short('link.env'), [[['staged', 'K=1\n']], 'link'])
  assert.deepEqual(await short('gone.env'), [[['staged', 'G=1\n']], 'missing'])
  assert.deepEqual(await short('bin.env'), [[['staged', 'B=1\n']], 'binary'])
  // What was not read is said, also when it is the staged version.
  assert.deepEqual(await short('big.env'), [[['file', 'small']], 'too-big'])
  assert.deepEqual(await short('was-bin'), [[['file', 'text']], 'binary'])
  fs.rmSync(path.join(r.dir, 'big.env'))
  assert.deepEqual(await short('big.env'), [[], 'too-big'])
  // The staged version of a link is a path, not a text.
  assert.deepEqual(await short('always-link'), [[], 'link'])
  assert.deepEqual((await short('sub'))[0], [])
})

test('texts in a repository with SHA-256', async t => {
  const dir = path.join(tempDir(t), 'repo'), { env } = fakeHome(t)
  const git = (...args) => assert.equal(spawnSync('git', args, { env: { PATH: process.env.PATH, HOME: '/var/empty' } }).status, 0)
  git('init', '-q', '--object-format=sha256', dir)
  for (const text of ['one', 'two']) fs.writeFileSync(path.join(dir, `${text}.env`), text)
  git('-C', dir, 'add', '-A')
  fs.writeFileSync(path.join(dir, 'two.env'), 'three')
  const { ctx } = await scanIn(dir, env)
  assert.deepEqual((await ctx.texts('one.env')).texts.map(x => x.text), ['one'])
  assert.deepEqual((await ctx.texts('two.env')).texts.map(x => x.text), ['three', 'two'])
})

// ---------------------------------------------------------------- onRemotes

test('onRemotes: which remotes hold a version, as far as this clone knows', async t => {
  const r = makeRepo(t, { files: { 'old.txt': 'old\n' } }), { env } = fakeHome(t)
  const old = commitObject(r, 'old.txt')
  r.write('old.txt', 'new\n'); r.commit('second')
  const pushedOid = commitObject(r, 'old.txt'), pushedCommit = r.git('rev-parse', 'HEAD')
  r.write('old.txt', 'local\n'); r.commit('third')
  const local = commitObject(r, 'old.txt')
  const none = await scanIn(r.dir, env)
  assert.deepEqual(await none.ctx.onRemotes(old), { on: [], unsure: false })

  pushed(r, 'https://github.com/Me/App.git', { commit: pushedCommit })
  pushed(r, beside(r, 'backup'), { name: 'backup' }) // on this computer: it does not count
  const one = (await scanIn(r.dir, env)).ctx
  // Also a version that is no longer in the newest pushed commit.
  assert.deepEqual(await Promise.all([old, pushedOid, local].map(one.onRemotes)), [{ on: ['me/app'], unsure: false }, { on: ['me/app'], unsure: false }, { on: [], unsure: false }])

  pushed(r, 'https://git.example.com/me/app', { name: 'other', branch: 'deep/er' })
  const { on, unsure } = await (await scanIn(r.dir, env)).ctx.onRemotes(old)
  assert.equal(unsure, false)
  assert.equal(on.length, 2)
  assert.ok(on.includes('me/app') && /^[0-9a-f]{16}$/.test(on.find(x => x !== 'me/app')))
  assert.equal((await (await scanIn(r.dir, env)).ctx.onRemotes(local)).on.length, 1)
  await assert.rejects(one.onRemotes('HEAD'), TypeError)
})

test('onRemotes is unsure when a remote was never fetched, cannot be believed, or the clone is not whole', async t => {
  const { env } = fakeHome(t)
  const made = () => { const r = makeRepo(t, { files: { 'a.txt': 'a\n' } }); r.write('a.txt', 'b\n'); r.commit('second'); return r }
  const ask = async (r, oid = commitObject(r, 'a.txt')) => (await scanIn(r.dir, env)).ctx.onRemotes(oid)

  const never = made()
  never.git('remote', 'add', 'origin', 'https://github.com/me/app')
  assert.deepEqual(await ask(never), { on: [], unsure: true })

  const elsewhere = made()
  pushed(elsewhere, 'https://github.com/me/app')
  elsewhere.git('remote', 'set-url', '--push', 'origin', 'https://github.com/me/other')
  assert.deepEqual(await ask(elsewhere), { on: [], unsure: true })

  const shallow = made(), first = shallow.git('rev-parse', 'HEAD:a.txt')
  pushed(shallow, 'https://github.com/me/app')
  shallow.write('a.txt', 'c\n'); shallow.commit('third')
  fs.writeFileSync(path.join(shallow.dir, '.git/shallow'), `${shallow.git('rev-parse', 'HEAD~1')}\n`)
  assert.deepEqual(await ask(shallow, first), { on: ['me/app'], unsure: false })
  assert.deepEqual(await ask(shallow), { on: [], unsure: true })
})

test('onRemotes: git notes which commits were pushed, so also what is at a push address of its own is known', async t => {
  const { env } = fakeHome(t), r = makeRepo(t, { files: { 'a.txt': 'fetched\n' } }), byOid = [commitObject(r, 'a.txt')]
  const note = (commit, message) => r.git('update-ref', '--create-reflog', '-m', message, 'refs/remotes/origin/main', commit)
  r.git('remote', 'add', 'origin', 'https://github.com/me/app'); note('HEAD', 'fetch origin: storing head')
  for (const text of ['key', 'without', 'local']) {
    r.write('a.txt', `${text}\n`); r.commit(text); byOid.push(commitObject(r, 'a.txt'))
    if (text !== 'local') note('HEAD', 'update by push')
  }
  const ask = async () => { const { ctx } = await scanIn(r.dir, env); return Promise.all(byOid.map(ctx.onRemotes)) }
  const push = (...urls) => { try { r.git('config', '--unset-all', 'remote.origin.pushurl') } catch { /* none yet */ } for (const url of urls) r.git('config', '--add', 'remote.origin.pushurl', url) }
  const at = (...on) => ({ on, unsure: true })
  push('https://github.com/me/Mirror')
  assert.deepEqual(await ask(), [{ on: ['me/app', 'me/mirror'], unsure: false }, at('me/mirror'), at('me/mirror'), at()])
  // A push goes to all of them; a folder on this computer and a word that switches pushing off are no place outside.
  push('git@github.com:me/mirror.git', 'https://github.com/me/app', '/srv/copy', 'no_push')
  assert.deepEqual(await ask(), [{ on: ['me/app', 'me/mirror'], unsure: false }, { on: ['me/app', 'me/mirror'], unsure: false }, { on: ['me/app', 'me/mirror'], unsure: false }, at()])
  // Fetched from a folder on this computer.
  r.git('config', 'remote.origin.url', '/srv/copy'); push('https://github.com/me/mirror')
  assert.deepEqual(await ask(), [{ on: ['me/mirror'], unsure: false }, { on: ['me/mirror'], unsure: false }, { on: ['me/mirror'], unsure: false }, at()])
  // Refs that another remote writes too say nothing.
  r.git('config', '--add', 'remote.other.fetch', '+refs/heads/*:refs/remotes/origin/*'); r.git('config', 'remote.other.url', 'https://github.com/me/other')
  assert.deepEqual((await ask())[1].on, [])
})

// A key that was pushed inside a branch of two commits, and then replaced by a force-push.
function forcePushed(t, config = []) {
  const r = makeRepo(t, { files: { 'a.txt': 'first\n' } })
  for (const [key, value] of config) r.git('config', key, value)
  pushed(r, 'https://github.com/me/app')
  const first = r.git('rev-parse', 'HEAD')
  r.write('a.txt', 'key\n'); r.commit('with the key')
  const key = commitObject(r, 'a.txt'), commit = r.git('rev-parse', 'HEAD')
  r.write('a.txt', 'more\n'); r.commit('more')
  const push = () => r.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  push()
  r.git('reset', '-q', '--hard', first)
  r.write('a.txt', 'clean\n'); r.commit('without'); push()
  return { r, key, commit, clean: commitObject(r, 'a.txt') }
}

test('onRemotes: a version that was pushed and then replaced by a force-push was there', async t => {
  const { env } = fakeHome(t), { r, key, commit, clean } = forcePushed(t)
  r.write('a.txt', 'local\n'); r.commit('never pushed')
  const local = commitObject(r, 'a.txt')
  r.write('a.txt', 'amended\n'); r.git('add', '-A'); r.git('commit', '-q', '--amend', '-m', 'also never pushed')
  const { ctx } = await scanIn(r.dir, env)
  const there = { on: ['me/app'], unsure: false }, here = { on: [], unsure: false }
  assert.deepEqual(await Promise.all([key, commit, clean, local, commitObject(r, 'a.txt')].map(ctx.onRemotes)), [there, there, there, here, here])
  r.git('tag', 'old', commit) // that it was there is known, whatever else may be
  assert.deepEqual(await (await scanIn(r.dir, env)).ctx.onRemotes(key), there)
})

test('onRemotes without a reflog, or with one that cannot be read, says what the refs say', async t => {
  const { env } = fakeHome(t), off = forcePushed(t, [['core.logAllRefUpdates', 'false']])
  assert.equal(fs.existsSync(path.join(off.r.dir, '.git/logs/refs/remotes')), false)
  const ask = async ({ r, key, clean }) => { const { ctx } = await scanIn(r.dir, env); return [(await ctx.onRemotes(key)).on, (await ctx.onRemotes(clean)).on] }
  assert.deepEqual(await ask(off), [[], ['me/app']])
  const locked = forcePushed(t), log = path.join(locked.r.dir, '.git/logs/refs/remotes/origin/main')
  fs.writeFileSync(log, `no line of a reflog\n${'f'.repeat(40)}`)
  assert.deepEqual((await ask(locked))[1], ['me/app'])
  fs.chmodSync(log, 0)
  assert.deepEqual((await ask(locked))[1], ['me/app'])
})

test('onRemotes: what only a tag reaches may have been pushed with it', async t => {
  const { env } = fakeHome(t), r = makeRepo(t, { files: { 'a.txt': 'first\n' } }), first = commitObject(r, 'a.txt')
  r.git('checkout', '-q', '-b', 'side'); r.write('a.txt', 'side\n'); r.commit('side'); r.git('tag', '-a', 'v1', '-m', 'v1')
  const side = commitObject(r, 'a.txt')
  r.git('checkout', '-q', 'main'); r.git('branch', '-q', '-D', 'side'); r.write('a.txt', 'local\n'); r.commit('local')
  const local = commitObject(r, 'a.txt'), ask = async oid => (await scanIn(r.dir, env)).ctx.onRemotes(oid)
  assert.deepEqual(await ask(side), { on: [], unsure: false }) // there is no remote that could have it
  pushed(r, 'https://github.com/me/app', { commit: 'HEAD~1' })
  assert.deepEqual([await ask(side), await ask(first), await ask(local)], [{ on: [], unsure: true }, { on: ['me/app'], unsure: false }, { on: [], unsure: false }])
})

test('onRemotes: what only a branch reaches whose upstream is gone was pushed once', async t => {
  const { env } = fakeHome(t), r = makeRepo(t, { files: { 'a.txt': 'a\n' } })
  const key = deletedBranch(r, 'https://github.com/me/app'), merged = commitObject(r, 'feature.txt')
  const only = name => { r.write('a.txt', `${name}\n`); r.commit(name); return commitObject(r, 'a.txt') }
  // One whose upstream is there, one without, and one that followed a local branch.
  r.git('checkout', '-q', '-b', 'open', '--track', 'origin/main'); const open = only('open')
  r.git('checkout', '-q', '--no-track', '-b', 'plain', 'main'); const plain = only('plain')
  r.git('branch', '-q', 'base'); r.git('checkout', '-q', '-b', 'local', '--track', 'base'); const local = only('local')
  r.git('branch', '-q', '-D', 'base')
  const { ctx } = await scanIn(r.dir, env), here = { on: [], unsure: false }
  assert.deepEqual(await Promise.all([key, merged, open, plain, local].map(ctx.onRemotes)), [{ on: [], unsure: true }, { on: ['me/app'], unsure: false }, here, here, here])
})

test('onRemotes: a key that an amended push took out of a branch, which was then merged and deleted', async t => {
  const { env } = fakeHome(t), r = makeRepo(t, { files: { 'a.txt': 'a\n' } }), key = deletedBranch(r, 'https://github.com/me/app', { amended: true })
  // Which commits of such a branch were pushed, nothing says.
  r.git('checkout', '-q', 'feature'); r.write('a.txt', 'later\n'); r.commit('never pushed')
  const later = commitObject(r, 'a.txt')
  r.git('checkout', '-q', 'main'); r.write('a.txt', 'local\n'); r.commit('local')
  const ask = async oid => (await scanIn(r.dir, env)).ctx.onRemotes(oid)
  assert.deepEqual([await ask(key), await ask(later), await ask(commitObject(r, 'feature.txt')), await ask(commitObject(r, 'a.txt'))], [{ on: [], unsure: true }, { on: [], unsure: true }, { on: ['me/app'], unsure: false }, { on: [], unsure: false }])
})

test('onRemotes: a gone branch whose tip is damaged does not stop the answer for everything else', async t => {
  const { env } = fakeHome(t), r = makeRepo(t, { files: { 'a.txt': 'a\n' } }), key = deletedBranch(r, 'https://github.com/me/app', { amended: true })
  r.git('checkout', '-q', '--no-track', '-b', 'broken', 'main'); r.write('a.txt', 'lost\n')
  const tip = r.commit('lost'), merged = commitObject(r, 'feature.txt')
  r.git('config', 'branch.broken.remote', 'origin'); r.git('config', 'branch.broken.merge', 'refs/heads/broken')
  r.git('checkout', '-q', 'main')
  r.git('tag', 'broken-too', tip)
  fs.rmSync(path.join(r.dir, '.git/objects', tip.slice(0, 2), tip.slice(2)))
  const { ctx } = await scanIn(r.dir, env)
  assert.deepEqual(await Promise.all([key, merged].map(ctx.onRemotes)), [{ on: [], unsure: true }, { on: ['me/app'], unsure: false }])
})

test('onRemotes: a key that only a gone branch or a tag held whose tip cannot be read may have been pushed', async t => {
  const LOST = {
    'the tip of the branch is missing': file => fs.rmSync(file), 'it is empty': file => { fs.chmodSync(file, 0o644); fs.writeFileSync(file, '') },
    'it has other bytes': file => { fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'other') },
    'a commit that only its reflog has': (file, r) => { r.git('branch', '-q', '-f', 'feature', 'feature^'); fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'other') },
    'the tree below it is empty': (file, r, tip) => { const tree = r.git('rev-parse', `${tip}^^{tree}`), at = path.join(r.dir, '.git/objects', tree.slice(0, 2), tree.slice(2)); fs.chmodSync(at, 0o644); fs.writeFileSync(at, '') },
    'the branch itself is empty': (file, r) => fs.writeFileSync(path.join(r.dir, '.git/refs/heads/feature'), ''),
    'a tag': (file, r, tip) => { r.git('tag', 'v1', tip); r.git('branch', '-q', '-D', 'feature'); fs.rmSync(file) },
    'an annotated tag': (file, r, tip) => { r.git('tag', '-a', '-m', 'one', 'v1', tip); r.git('branch', '-q', '-D', 'feature'); fs.rmSync(file) },
    'a commit below the tip': (file, r) => { r.git('checkout', '-q', 'feature'); r.write('a.txt', 'later\n'); r.commit('later'); r.git('checkout', '-q', 'main'); fs.rmSync(file) },
  }
  for (const [what, lose] of Object.entries(LOST)) {
    const { env } = fakeHome(t), r = makeRepo(t, { files: { 'a.txt': 'a\n' } }), key = deletedBranch(r, 'https://github.com/me/app'), tip = r.git('rev-parse', 'feature')
    lose(path.join(r.dir, '.git/objects', tip.slice(0, 2), tip.slice(2)), r, tip)
    const { ctx } = await scanIn(r.dir, env)
    assert.deepEqual(await Promise.all([key, commitObject(r, 'feature.txt')].map(ctx.onRemotes)), [{ on: [], unsure: true }, { on: ['me/app'], unsure: false }], what)
  }
})

test('onRemotes: a damaged branch that follows nothing outside this computer makes nobody unsure', async t => {
  const { env } = fakeHome(t), r = makeRepo(t, { files: { 'a.txt': 'a\n' } })
  pushed(r, 'https://github.com/me/app')
  r.git('checkout', '-q', '-b', 'own'); r.write('a.txt', 'lost\n'); const tip = r.commit('lost')
  r.git('checkout', '-q', 'main'); r.write('a.txt', 'local\n'); r.commit('local')
  fs.rmSync(path.join(r.dir, '.git/objects', tip.slice(0, 2), tip.slice(2)))
  assert.deepEqual(await (await scanIn(r.dir, env)).ctx.onRemotes(commitObject(r, 'a.txt')), { on: [], unsure: false })
})

test('onRemotes asks git as often for forty deleted branches as for one, whatever their names are', async t => {
  const r = makeRepo(t), log = path.join(tempDir(t), 'log'), env = gitInFront(t, `echo x >> '${log}'`)
  pushed(r, 'https://github.com/me/app')
  const count = async names => {
    for (const name of names) {
      r.git('branch', '-q', name)
      fs.appendFileSync(path.join(r.dir, '.git/config'), `[branch "${name}"]\n\tremote = origin\n\tmerge = refs/heads/${name}\n`)
    }
    fs.writeFileSync(log, '')
    await (await scanIn(r.dir, env)).ctx.onRemotes('a'.repeat(40))
    return fs.readFileSync(log, 'utf8').length
  }
  await count([]) // the version of git is asked once
  assert.equal(await count(['one']), await count(Array.from({ length: 39 }, (_, i) => `Größe.${i}/a'b`)))
})

test('onRemotes: a branch from a pull request, or from an address without a name, counts as one whose upstream is gone', async t => {
  const { env } = fakeHome(t), r = makeRepo(t, { files: { 'a.txt': 'a\n' } })
  const branch = (name, remote, merge) => {
    r.git('checkout', '-q', '--no-track', '-b', name, 'main'); r.write('a.txt', `${name}\n`); r.commit(name)
    r.git('config', `branch.${name}.remote`, remote); r.git('config', `branch.${name}.merge`, merge)
    return commitObject(r, 'a.txt')
  }
  const url = branch('url', 'https://github.com/else/fork', 'refs/heads/x'), here = branch('here', '.', 'refs/heads/none'), folder = branch('folder', beside(r, 'other'), 'refs/heads/x')
  const ask = async (...oids) => { const { ctx } = await scanIn(r.dir, env); return (await Promise.all(oids.map(ctx.onRemotes))).map(x => x.unsure) }
  assert.deepEqual(await ask(url, here, folder), [true, false, false]) // also without any remote
  pushed(r, 'https://github.com/me/app', { commit: 'main' })
  const pull = branch('pull', 'origin', 'refs/pull/7/head')
  assert.deepEqual(await ask(pull, url, here, folder), [true, true, false, false])
  fs.rmSync(path.join(r.dir, '.git/logs'), { recursive: true }) // no reflog at all
  assert.deepEqual(await ask(pull, url, here, folder), [true, true, false, false])
})

test('onRemotes in a partial clone: what it knows of is there, of the rest it is not sure', async t => {
  const { env } = fakeHome(t), up = makeRepo(t, { files: { 'a.txt': 'a\n' } }), dir = beside(up, 'partial'), missing = commitObject(up, 'a.txt')
  up.write('a.txt', 'b\n'); up.commit('second')
  up.git('tag', 'v1', 'HEAD~1')
  up.git('config', 'uploadpack.allowFilter', 'true')
  up.git('clone', '-q', '--filter=blob:none', `file://${up.dir}`, dir)
  up.git('-C', dir, 'remote', 'set-url', 'origin', 'https://github.com/me/app')
  // Nothing is asked of a partial clone with an older git, which could fetch.
  if (!gitHas(2, 45)) return assert.rejects(scanIn(dir, env), { code: 'OLD_GIT' })
  const { ctx, repo } = await scanIn(dir, env)
  assert.equal(repo.partial, true)
  assert.deepEqual(await Promise.all([missing, commitObject(up, 'a.txt'), 'a'.repeat(40)].map(ctx.onRemotes)), [{ on: ['me/app'], unsure: false }, { on: ['me/app'], unsure: false }, { on: [], unsure: true }])
})

// ---------------------------------------------------------------- time and processes

test('chains of git calls that start together do not wait for each other, and one inside another fails at once', async t => {
  const r = makeRepo(t, { files: { 'a.txt': 'a\n' } }), { env } = fakeHome(t), scan = await scanIn(r.dir, env), begun = Date.now()
  const chain = async ctx => {
    const pipe = new PassThrough()
    const [, types] = await Promise.all([
      ctx.repo.git(['rev-list', '--objects', '--no-object-names', '--all'], { onStdout: piece => { pipe.write(piece) } }).then(() => pipe.end()),
      ctx.repo.git(['cat-file', '--batch-check=%(objecttype)'], { input: pipe }),
    ])
    ctx.facts.types = [...(ctx.facts.types ?? []), types]
    return NOTHING
  }
  const { facts, notChecked } = await runChecks(scan.ctx, ['a', 'b', 'c', 'd', 'e', 'f'].map(id => fakeCheck(id, chain)))
  assert.deepEqual([facts.types, notChecked], [Array(6).fill('commit\ntree\nblob'), []])

  for (const call of [ctx => ctx.repo.git(['remote']), ctx => ctx.repo.gitIn(r.dir, ['remote']), ctx => ctx.files(), ctx => ctx.texts('a.txt'), ctx => ctx.onRemotes('a'.repeat(40))]) {
    const codes = []
    const { error } = await inCheck(scan, async ctx => {
      await ctx.repo.git(['rev-parse', 'HEAD'], { onStdout: () => { codes.push(call(ctx).then(() => 'ran', e => e.constructor.name)) } })
      await ctx.repo.git(['cat-file', '--batch-check'], { input: (async function* () { await call(ctx); yield '' })() })
    })
    assert.deepEqual([await Promise.all(codes), error?.constructor.name], [['TypeError'], 'TypeError'], String(call))
    assert.match(error.message, /inside/)
    assert.equal((await inCheck(scan, call)).error, undefined, 'outside it works')
  }
  assert.ok(Date.now() - begun < 8000)
})

test('at most four git processes at once, and a waiting call gives up with its check', async t => {
  const r = makeRepo(t), dir = tempDir(t)
  const env = gitInFront(t, `case "$*" in *symbolic-ref*) mkdir '${dir}'/run-$$; ls '${dir}' | grep -c run- >> '${dir}/log'; sleep 0.2; rmdir '${dir}'/run-$$;; esac`)
  const scan = await scanIn(r.dir, env)
  const twelve = ctx => Promise.all(Array.from({ length: 6 }, () => ctx.repo.git(['symbolic-ref', 'HEAD'])))
  await runChecks(scan.ctx, [fakeCheck('one', async ctx => { await twelve(ctx); return NOTHING }), fakeCheck('two', async ctx => { await twelve(ctx); return NOTHING })])
  const counts = fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n').map(Number)
  assert.equal(counts.length, 12)
  assert.ok(Math.max(...counts) <= 4, `${counts}`)
  assert.ok(Math.max(...counts) >= 2, `${counts}`)
})

test('git and tools end when the time of their check is over, also when they ask for more', async t => {
  const r = makeRepo(t), dir = tempDir(t)
  const waits = `echo $$ >> '${dir}/pids'; exec sleep 60`
  const env = gitInFront(t, `case "$*" in *symbolic-ref*) ${waits};; esac`)
  script(path.join(dir, 'bin/gh'), waits)
  const scan = await scanIn(r.dir, { ...env, PATH: `${dir}/bin:${env.PATH}` })
  const begun = Date.now(), codes = []
  const note = async p => { try { const x = await p; codes.push(x.timedOut ? 'TIMEOUT' : x) } catch (e) { codes.push(e.code) } }
  const { error } = await inCheck(scan, async ctx => {
    await Promise.all([note(ctx.repo.git(['symbolic-ref', 'HEAD'], { timeoutMs: 50000 })), note(ctx.repo.gitIn(r.dir, ['symbolic-ref', 'HEAD'])), note(ctx.tool('gh', [], { timeoutMs: 50000 }))])
    await wait(5) // a timer can fire a moment early
    assert.equal(ctx.left(), 0)
    for (const late of [() => ctx.repo.git(['remote']), () => ctx.files(), () => ctx.texts('a'), () => ctx.tool('gh', []), () => ctx.onRemotes('a'.repeat(40))]) await assert.rejects(late, { code: 'TIMEOUT' })
  }, { timeoutMs: 1000 })
  assert.equal(error, undefined, error?.stack)
  assert.deepEqual(codes, ['TIMEOUT', 'TIMEOUT', 'TIMEOUT'])
  assert.ok(Date.now() - begun < 20000)
  await gone(pidsIn(path.join(dir, 'pids')))
})

test('a check that waits for the work of others is told in time that its own time is over', async t => {
  const r = makeRepo(t, { files: { 'a.txt': 'a' } })
  pushed(r, 'https://github.com/me/app')
  const env = gitInFront(t, `case "$*" in *ls-files*|*rev-list*) sleep 3;; esac`), scan = await scanIn(r.dir, env), begun = Date.now()
  const { facts, notChecked } = await runChecks(scan.ctx, [fakeCheck('waits', async ctx => {
    const codes = await Promise.all([ctx.files(), ctx.onRemotes('a'.repeat(40)), ctx.texts('a.txt')].map(p => p.then(() => 'done', e => e.code)))
    return { done: [], targets: null, facts: { codes } }
  }, { timeoutMs: 800 })])
  assert.deepEqual([facts.codes, notChecked], [['TIMEOUT', 'TIMEOUT', 'TIMEOUT'], []])
  assert.ok(Date.now() - begun < 2000)
})

test('the limit of the scan holds for saving too: what was not saved is shown and said', async t => {
  const r = makeRepo(t), { env } = fakeHome(t), at = name => ({ wt: null, name })
  const found = name => finding({ check: 'late', group: 'security', rule: 'x', path: name, target: at(name), evidence: ['aaaaaaaa'], count: 1, text: 'x', fix: 'package', cls: 'important' })
  const first = await scanIn(r.dir, env)
  await runChecks(first.ctx, [fakeCheck('late', async () => ({ done: [{ target: at('a'), findings: [found('a')] }], targets: [at('a')] }))])
  const { ctx } = await scanIn(r.dir, env, { now: Date.now() + 1000 })
  const { findings, notChecked } = await runChecks(ctx, [fakeCheck('late', async () => {
    insideOf(ctx).endAt = Date.now() - 5000 // everything took much longer than it may
    return { done: [{ target: at('b'), findings: [found('b')] }], targets: [at('b')] }
  })])
  assert.deepEqual(notChecked.map(n => [n.check, n.reason, n.kind]), [['late', 'not-saved', 'needs-you']])
  assert.match(notChecked[0].text, /1 result was not saved/)
  assert.deepEqual(findings.map(f => [f.path, Boolean(f.stale), Boolean(f.partial)]).sort(), [['a', true, false], ['b', false, true]])
  assert.deepEqual((await scanIn(r.dir, env)).store.list().map(f => f.path), ['a'])
})

test('a program that a check left behind ends with the scan', async t => {
  const r = makeRepo(t), dir = tempDir(t), { env } = fakeHome(t)
  script(path.join(dir, 'gh'), `echo $$ > '${dir}/pid'; exec sleep 60`)
  const scan = await scanIn(r.dir, { ...env, PATH: `${dir}:${env.PATH}` })
  const { notChecked } = await runChecks(scan.ctx, [fakeCheck('leaver', async ctx => {
    ctx.tool('gh', [])
    ctx.repo.git(['remote'], { timeoutMs: 1 }) // fails, and nobody looks: no crash
    while (!pidsIn(path.join(dir, 'pid')).length) await wait(10)
    throw new Error('early')
  })])
  assert.equal(notChecked[0].reason, 'error')
  await gone(pidsIn(path.join(dir, 'pid')))
})

test('work beside the checks that does not come to an end is ended a second after them', async t => {
  const r = makeRepo(t, { files: { 'a.txt': 'a' } }), { env } = fakeHome(t), { ctx } = await scanIn(r.dir, env)
  let code
  const endless = (async () => { for (;;) await ctx.texts('a.txt') })().catch(e => { code = e.code })
  const begun = Date.now()
  await runChecks(ctx, [fakeCheck('a', async () => NOTHING)], { alongside: endless })
  assert.ok(Date.now() - begun >= 900 && Date.now() - begun < 3000)
  await wait(50)
  assert.equal(code, 'TIMEOUT')
})

test('fetch: only for a check that says so, and it ends with the check', async t => {
  const r = makeRepo(t), { env } = fakeHome(t), real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  const signals = []
  globalThis.fetch = (url, { signal, method }) => new Promise((resolve, reject) => {
    signals.push([url, method, signal])
    signal.addEventListener('abort', () => reject(signal.reason))
  })
  const scan = await scanIn(r.dir, env), ask = ctx => ctx.fetch('https://example.com/', { method: 'POST' })
  assert.ok((await inCheck(scan, ask)).error instanceof TypeError)
  assert.equal(signals.length, 0)
  const begun = Date.now()
  assert.equal((await inCheck(scan, ask, { needsNetwork: true, timeoutMs: 400 })).error.code, 'TIMEOUT')
  assert.ok(Date.now() - begun < 2000)
  assert.deepEqual(signals[0].slice(0, 2), ['https://example.com/', 'POST'])
  // One that the check does not wait for.
  await runChecks(scan.ctx, [fakeCheck('leaver', async ctx => { ctx.fetch('https://example.com/2'); await wait(20); return NOTHING }, { needsNetwork: true })])
  assert.equal(signals[1][2].aborted, true)
  await runChecks(scan.ctx, [fakeCheck('leaver', async ctx => { ctx.fetch('https://example.com/3'); return NOTHING }, { needsNetwork: true })])
  await wait(20)
  assert.equal(signals.length, 2)
})

test('a check that begins after the end of the scan is not in time, and node has no negative timer to warn of', async t => {
  const scan = await scanIn(makeRepo(t).dir, fakeHome(t).env, { limitMs: 2000 }), warnings = [], onWarning = warning => warnings.push(warning.name)
  process.on('warning', onWarning)
  t.after(() => process.off('warning', onWarning))
  await wait(2100)
  const { notChecked } = await inCheck(scan, () => wait(1000))
  assert.deepEqual([notChecked.map(({ reason }) => reason), warnings], [['timeout'], []])
})

test('fetch: the time that ends while the answer is read is TIMEOUT too', async t => {
  const r = makeRepo(t), { env } = fakeHome(t)
  const server = http.createServer((_, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"a":') })
  t.after(() => { server.closeAllConnections(); server.close() })
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const url = `http://127.0.0.1:${server.address().port}/`, scan = await scanIn(r.dir, env)
  const reads = [res => res.json(), res => res.text(), async res => { for await (const _ of res.body); }]
  for (const read of reads) for (const options of [{}, { signal: AbortSignal.timeout(15000) }]) {
    // In time for the check to return what it has: the runner has nothing to say.
    const { error, notChecked } = await inCheck(scan, async ctx => read(await ctx.fetch(url, options)), { needsNetwork: true, timeoutMs: 500 })
    assert.deepEqual([error?.code, notChecked], ['TIMEOUT', []], `${read} ${error}`)
  }
  // A limit of the check's own keeps its own name.
  const { error } = await inCheck(scan, async ctx => (await ctx.fetch(url, { signal: AbortSignal.timeout(100) })).json(), { needsNetwork: true })
  assert.equal(error.name, 'TimeoutError')
})
