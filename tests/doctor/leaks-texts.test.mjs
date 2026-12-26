// Which texts the check for leaks reads: the files of this checkout, and every version that git holds.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { currentTexts, savedTexts } from '../../scripts/lib/doctor/checks/leak-texts.mjs'
import { beside, fakeHome, makeRepo, plainGit } from './fixture.mjs'
import { scanIn } from './scan-fixture.mjs'

const soon = () => Date.now() + 60000
async function read(t, r, source, { deadline = soon() } = {}) {
  const { ctx } = await scanIn(r.dir, fakeHome(t).env, { limitMs: 90000 }), found = source(ctx, deadline), texts = []
  for await (const text of found.texts) texts.push(text)
  return { texts, state: found.state, found }
}
const shown = ({ texts }) => texts.map(({ path: file, text }) => `${file}: ${text.trim()}`).sort()
const wide = Buffer.from('\ufeffkey = 1\n', 'utf16le')

test('current files: as they are here, staged when that differs, untracked, and what is ignored below .claude', async t => {
  const r = makeRepo(t, { files: { '.gitignore': '.env\n.claude/\nlog\n', same: 'same', changed: 'one', gone: 'gone', 'ქ.txt': 'name' } })
  r.write('changed', 'two'); r.git('add', 'changed'); r.write('changed', 'three')
  fs.rmSync(path.join(r.dir, 'gone'))
  for (const file of ['new', '.env', 'app/.env.local', 'log', '.claude/settings.local.json', '.claude/x/deep', '.claude/.env', '.claude/worktrees/w/f']) r.write(file, 'text')
  const found = await read(t, r, currentTexts)
  assert.deepEqual(shown(found), ['.claude/settings.local.json: text', '.claude/x/deep: text', '.gitignore: .env\n.claude/\nlog', 'app/.env.local: text', 'changed: three', 'changed: two', 'gone: gone', 'new: text', 'same: same', 'ქ.txt: name'])
  assert.deepEqual(found.state, { big: 0, utf16: 0, gaps: [], unread: [], missing: 0 })
  // Where a text is exactly what git keeps, it has the id of that version.
  assert.deepEqual(['same', 'new'].map(file => typeof found.texts.find(text => text.path === file).oid), ['string', 'undefined'])
})

test('current files: links, a link that is a file now, folders, big, binary and UTF-16 files, and one that cannot be read', async t => {
  const r = makeRepo(t, { commit: false }), at = file => path.join(r.dir, file), big = 'x'.repeat(600 * 1024)
  for (const file of ['link', 'was-link']) fs.symlinkSync('/etc/hosts', at(file))
  for (const [file, text] of [['big', big], ['image', '\0PNG'], ['wide', wide], ['now-big', 'small'], ['now-image', 'text'], ['folder', 'was a file'], ['locked', 'x']]) r.write(file, text)
  r.commit('all')
  for (const file of ['was-link', 'folder']) fs.rmSync(at(file))
  for (const [file, text] of [['was-link', 'a file'], ['folder/inside', 'inside'], ['now-big', big], ['now-image', '\0'], ['wide-too', wide]]) r.write(file, text)
  fs.chmodSync(at('locked'), 0)
  const found = await read(t, r, currentTexts)
  assert.deepEqual(shown(found), ['folder/inside: inside', 'folder: was a file', 'locked: x', 'now-big: small', 'now-image: text', 'was-link: /etc/hosts', 'was-link: a file'])
  assert.deepEqual(found.state, { big: 2, utf16: 2, gaps: ['locked'], unread: ['big', 'image', 'now-big', 'now-image', 'wide', 'wide-too'], missing: 0 })
})

test('saved versions: deleted files, a merge made by hand, both parts of a stash, what was amended, and behind attributes', async t => {
  const r = makeRepo(t, { files: { a: 'base', '.gitattributes': '* -diff\nsecret* binary\n' } })
  r.write('secret.txt', 'deleted'); r.commit('with'); r.git('rm', '-q', 'secret.txt'); r.commit('without')
  r.git('checkout', '-q', '-b', 'side'); r.write('a', 'side'); r.commit('side')
  r.git('checkout', '-q', 'main'); r.write('a', 'main'); r.commit('main')
  assert.throws(() => r.git('merge', '-q', 'side'))
  r.write('a', 'by hand'); r.commit('merged')
  r.write('b', 'amended'); r.commit('b'); r.write('b', 'instead'); r.git('add', '-A'); r.git('commit', '-q', '--amend', '-m', 'b')
  for (const n of [1, 2]) { r.write('a', `stash ${n} index`); r.git('add', 'a'); r.write('a', `stash ${n} file`); r.write(`new${n}`, `stash ${n} untracked`); r.git('stash', 'push', '-q', '-u') }
  r.write('a', 'only staged'); r.git('add', 'a')
  const found = await read(t, r, savedTexts)
  assert.deepEqual(shown(found).filter(text => !text.startsWith('.git')), [
    ...['base', 'by hand', 'main', 'side', ...[1, 2].flatMap(n => [`stash ${n} file`, `stash ${n} index`])].map(text => `a: ${text}`), 'b: amended', 'b: instead', 'new1: stash 1 untracked', 'new2: stash 2 untracked', 'secret.txt: deleted',
  ])
  assert.deepEqual(found.state, { big: 0, utf16: 0, missing: 0, listed: 14, searched: 14, isWhole: true })
  assert.deepEqual(found.found.versionsOf(new Set(['b', 'secret.txt'])).map(version => version.path).sort(), ['b', 'b', 'secret.txt'])
})

test('saved versions: big and UTF-16 texts and those that this clone does not hold are counted', async t => {
  const r = makeRepo(t, { files: { big: 'x'.repeat(600 * 1024), image: '\0', wide, lost: 'lost', kept: 'kept', 'this is missing': 'named' } }), oid = r.git('rev-parse', 'HEAD:lost')
  fs.rmSync(path.join(r.dir, '.git/objects', oid.slice(0, 2), oid.slice(2)))
  const found = await read(t, r, savedTexts)
  assert.deepEqual([shown(found), found.state], [['kept: kept', 'this is missing: named'], { big: 1, utf16: 1, missing: 1, listed: 4, searched: 4, isWhole: true }])
})

// Before 2.45 git ends the list of all versions at the first tip that it does not hold.
test('saved versions: a damaged tip is counted, and all others are read, what its reflog knows too', async t => {
  const DAMAGE = {
    'a branch': file => fs.rmSync(file),
    'a branch, its commit is empty': file => { fs.chmodSync(file, 0o644); fs.writeFileSync(file, '') },
    'a branch, its commit has other bytes': file => { fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'other') },
    'a branch, itself empty': (file, r) => fs.writeFileSync(path.join(r.dir, '.git/refs/heads/bad'), ''),
    'a tag': (file, r) => { r.git('tag', 'v1', 'bad'); r.git('branch', '-q', '-D', 'bad'); fs.rmSync(file) },
    'an annotated tag': (file, r) => { r.git('tag', '-a', '-m', 'one', 'v1', 'bad'); r.git('branch', '-q', '-D', 'bad'); fs.rmSync(file) },
    'an annotated tag, its commit is empty': (file, r) => { r.git('tag', '-a', '-m', 'one', 'v1', 'bad'); r.git('tag', '-a', '-m', 'of a tag', 'v2', 'v1'); r.git('tag', '-d', 'v1'); r.git('branch', '-q', '-D', 'bad'); fs.chmodSync(file, 0o644); fs.writeFileSync(file, '') },
    'a worktree without a branch, its commit has other bytes': (file, r) => { r.git('worktree', 'add', '-q', '--detach', beside(r, 'other'), 'bad'); r.git('branch', '-q', '-D', 'bad'); fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'other') },
    'only in a reflog, its commit has other bytes': (file, r) => { r.git('branch', '-q', '-f', 'bad', 'bad^'); fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'other') },
    'a worktree without a branch': (file, r) => { r.git('worktree', 'add', '-q', '--detach', beside(r, 'other'), 'bad'); r.git('branch', '-q', '-D', 'bad'); fs.rmSync(file) },
    'a branch, and a commit that a whole one needs': (file, r) => { r.git('checkout', '-q', '-b', 'above', 'bad'); r.write('above', 'above'); r.commit('above'); r.git('checkout', '-q', 'main'); fs.rmSync(file) },
  }
  for (const [what, damage] of Object.entries(DAMAGE)) {
    const r = makeRepo(t, { files: { a: 'a' } })
    r.git('checkout', '-q', '-b', 'healthy'); r.write('healthy', 'healthy'); r.commit('healthy')
    r.git('checkout', '-q', '-b', 'bad', 'main'); r.write('earlier', 'earlier'); r.commit('earlier'); r.write('last', 'last'); const tip = r.commit('last')
    r.git('checkout', '-q', 'main')
    damage(path.join(r.dir, '.git/objects', tip.slice(0, 2), tip.slice(2)), r)
    const found = await read(t, r, savedTexts), texts = shown(found)
    for (const text of ['a: a', 'healthy: healthy', 'earlier: earlier']) assert.ok(texts.includes(text), `${what}: ${text}`)
    assert.deepEqual([found.state.missing, found.state.isWhole, found.state.why], [1, true, undefined], what)
  }
})

// git ends at what it cannot read, and which damage that is differs between its versions.
test('saved versions: damage below a tip is told, and every branch without it is read', async t => {
  for (const what of ['earlier', 'tip^{tree}', 'tip:last']) for (const bytes of ['', 'other']) {
    const r = makeRepo(t, { files: { a: 'a' } })
    for (const n of [1, 2, 3]) { r.git('checkout', '-q', '-b', `healthy${n}`, 'main'); r.write(`healthy${n}`, `healthy${n}`); r.commit('healthy') }
    r.git('checkout', '-q', '-b', 'bad', 'main'); r.write('earlier', 'earlier'); r.commit('earlier'); r.git('tag', 'earlier'); r.write('last', 'last'); r.commit('last'); r.git('tag', 'tip'); r.git('checkout', '-q', 'main')
    const oid = r.git('rev-parse', what), file = path.join(r.dir, '.git/objects', oid.slice(0, 2), oid.slice(2)), about = `${what}: '${bytes}'`
    r.git('tag', '-d', 'earlier')
    fs.chmodSync(file, 0o644); fs.writeFileSync(file, bytes)
    const found = await read(t, r, savedTexts), { state } = found, texts = shown(found)
    for (const text of ['a: a', 'healthy1: healthy1', 'healthy2: healthy2', 'healthy3: healthy3']) assert.equal(texts.filter(x => x === text).length, 1, `${about}: ${text}`)
    assert.ok(state.missing > 0 || (!state.isWhole && state.why === 'git'), `${about}: ${JSON.stringify(state)}`)
    assert.equal(state.listed, new Set(found.found.versionsOf(new Set(['a', 'earlier', 'last', 'healthy1', 'healthy2', 'healthy3'])).map(v => v.oid)).size, about)
  }
})

// A tip that is no file of this repository: it is read as if it were not there, so only git's refusal tells of it.
test('saved versions: when git refuses and nothing tells why, the list is not whole', async t => {
  const DAMAGE = {
    'in a pack': (r, tip) => {
      r.git('repack', '-adq')
      const dir = path.join(r.dir, '.git/objects/pack'), [pack] = fs.readdirSync(dir).filter(name => name.endsWith('.pack')), file = path.join(dir, pack)
      const at = Number(r.git('verify-pack', '-v', file).split('\n').find(line => line.startsWith(tip)).split(/\s+/)[4]), bytes = fs.readFileSync(file)
      bytes[at] = 0; fs.chmodSync(file, 0o644); fs.writeFileSync(file, bytes) // no type
    },
    'in alternates': (r, tip) => {
      const other = beside(r, 'store'), name = path.join(tip.slice(0, 2), tip.slice(2)), file = path.join(other, name)
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.renameSync(path.join(r.dir, '.git/objects', name), file)
      fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'other'); fs.writeFileSync(path.join(r.dir, '.git/objects/info/alternates'), `${other}\n`)
    },
  }
  for (const [what, damage] of Object.entries(DAMAGE)) {
    const r = makeRepo(t, { files: { a: 'a' } })
    r.git('checkout', '-q', '-b', 'bad'); r.write('last', 'last'); const tip = r.commit('last')
    r.git('checkout', '-q', '-b', 'healthy', 'main'); r.write('healthy', 'healthy'); r.commit('healthy'); r.git('branch', '-q', '-f', 'bad', 'main')
    damage(r, tip)
    assert.equal(plainGit(r.dir, ['rev-list', '--all', '--reflog']).status, 128, `git itself: ${what}`)
    const found = await read(t, r, savedTexts), texts = shown(found)
    for (const text of ['a: a', 'healthy: healthy']) assert.ok(texts.includes(text), `${what}: ${text}`)
    assert.deepEqual([found.state.isWhole, found.state.why], [false, 'git'], what)
  }
})

// git itself reads the reflogs only together with the commits, so here the files are read.
test('saved versions: with a damaged tip and reflogs that cannot be read, the branches are read and the list is not whole', async t => {
  const r = makeRepo(t, { files: { a: 'a' } })
  r.git('checkout', '-q', '-b', 'bad'); const tip = (r.write('last', 'last'), r.commit('last')); r.git('checkout', '-q', '-b', 'healthy', 'main'); r.write('healthy', 'healthy'); r.commit('healthy')
  const file = path.join(r.dir, '.git/objects', tip.slice(0, 2), tip.slice(2)), log = path.join(r.dir, '.git/logs/refs/heads/bad')
  fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'other')
  fs.writeFileSync(log, 'x'.repeat(17 * 1024 * 1024))
  const found = await read(t, r, savedTexts)
  assert.deepEqual([shown(found), found.state.missing, found.state.isWhole, found.state.why], [['a: a', 'healthy: healthy'], 1, false, 'git'])
})

test('saved versions: none in an empty repository, and after the deadline an end without an error', async t => {
  const empty = await read(t, makeRepo(t, { commit: false }), savedTexts)
  assert.deepEqual([empty.texts, empty.state.isWhole], [[], true])
  const late = await read(t, makeRepo(t, { files: { a: 'a' } }), savedTexts, { deadline: Date.now() - 1 })
  assert.deepEqual([late.texts, late.state.isWhole, late.state.why], [[], false, 'timeout'])
})

test('a long list that is read slowly leaves no listener behind', async t => {
  const { ctx } = await scanIn(makeRepo(t).dir, fakeHome(t).env), warnings = [], onWarning = warning => warnings.push(warning.name)
  process.on('warning', onWarning)
  t.after(() => process.off('warning', onWarning))
  // Each piece is more than the stream between the two takes at once, so each one waits.
  const piece = Buffer.from(`${'0'.repeat(40)} ${'x'.repeat(200)}\n`.repeat(1000))
  let read = 0
  const git = async ([command], { onStdout, input }) => {
    if (!onStdout) return ''
    if (command === 'rev-list') for (let i = 0; i < 30; i++) await onStdout(piece)
    else for await (const part of input) { read += part.length; await new Promise(setImmediate) }
  }
  const { texts } = savedTexts({ ...ctx, repo: { ...ctx.repo, git } }, soon())
  for await (const text of texts) assert.fail(text.path)
  await new Promise(setImmediate)
  assert.deepEqual([read, warnings], [30 * piece.length, []])
})
