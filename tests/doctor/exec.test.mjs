// tests/doctor/exec.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { childEnv, cleanPath, isInside, stopTools, tool, withTempFolder } from '../../scripts/lib/doctor/exec.mjs'
import { listInside, readInside, statInside } from '../../scripts/lib/doctor/read.mjs'
import { findRoots, openRepo } from '../../scripts/lib/doctor/git-read.mjs'
import { fakeHome, gone, makeRepo, pidsIn, script, tempDir } from './fixture.mjs'

const MB = 1024 * 1024
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
// node as a tool: its folder is on PATH, and `code` runs in it.
const node = (code, options = {}) => tool('node', ['-e', code], {
  env: { PATH: path.dirname(process.execPath) }, roots: [], timeoutMs: 20000, ...options,
})

// ---------------------------------------------------------------- which program runs

// A repository with a linked worktree, and planted programs in both that would create `ran`.
function planted(t) {
  const r = makeRepo(t, { files: { 'a.txt': 'a\n' } })
  const out = path.dirname(r.dir), linked = path.join(out, 'linked'), good = path.join(out, 'good'), ran = path.join(out, 'ran')
  r.git('worktree', 'add', '-q', linked)
  for (const dir of [r.dir, linked]) {
    for (const name of ['git', 'gh']) {
      script(path.join(dir, 'node_modules/.bin', name), `touch '${ran}'`)
      script(path.join(dir, 'bin', name), `touch '${ran}'`)
    }
  }
  fs.mkdirSync(good)
  fs.symlinkSync(path.join(r.dir, 'bin/gh'), path.join(good, 'gh'))
  return { r, linked, good, ran, env: fakeHome(t).env }
}

test('a tool planted in the project is not run', async t => {
  const { r, linked, good, ran, env } = planted(t)
  for (const scanned of [r.dir, linked]) {
    for (const holder of [r.dir, linked]) {
      const bad = [path.join(holder, 'node_modules/.bin'), path.join(holder, 'bin'), '', '.', 'bin', good]
      const what = `${path.basename(scanned)} scanned, planted in ${path.basename(holder)}`
      const roots = findRoots(scanned)
      const alone = await tool('gh', [], { env: { PATH: bad.join(':') }, cwd: holder, roots, timeoutMs: 5000 })
      assert.equal(alone.missing, true, what)
      const repo = await openRepo(scanned, { env: { ...env, PATH: [...bad, env.PATH].join(':') } })
      assert.equal(repo.top, scanned, what)
      await assert.rejects(openRepo(scanned, { env: { ...env, PATH: bad.join(':') } }), { code: 'NO_GIT' }, what)
      assert.equal(fs.existsSync(ran), false, what)
    }
  }
})

test('the planted tools can run: with no roots the link in the good folder does', async t => {
  const { good, ran, env } = planted(t)
  await tool('gh', [], { env: { PATH: `${good}:${env.PATH}` }, roots: [], timeoutMs: 5000 })
  assert.equal(fs.existsSync(ran), true)
})

test('a good program behind a refused one is found', async t => {
  const dir = tempDir(t)
  script(path.join(dir, 'project/bin/x'), 'echo bad')
  script(path.join(dir, 'good/x'), 'echo good')
  const PATH = `${dir}/project/bin:${dir}/good`
  const r = await tool('x', [], { env: { PATH }, roots: [path.join(dir, 'project')], timeoutMs: 5000 })
  assert.equal(r.stdout, 'good\n')
})

test('cleanPath keeps only absolute folders outside the roots', t => {
  const dir = tempDir(t)
  for (const d of ['p/bin', 'other/node_modules/.bin', 'good']) fs.mkdirSync(path.join(dir, d), { recursive: true })
  fs.symlinkSync(path.join(dir, 'p/bin'), path.join(dir, 'link'))
  fs.symlinkSync(path.join(dir, 'other/node_modules/.bin'), path.join(dir, 'tools'))
  const PATH = ['', '.', 'good', `${dir}/p/bin`, `${dir}/link`, `${dir}/tools`, `${dir}/other/node_modules/.bin/`, `${dir}/gone`, `${dir}/good`, ''].join(':')
  assert.equal(cleanPath(PATH, [path.join(dir, 'p')]), `${dir}/good`)
  assert.equal(cleanPath(undefined, []), '')
})

test('a root is recognised under another spelling of its path', { skip: process.platform !== 'darwin' }, t => {
  const dir = tempDir(t)
  fs.mkdirSync(path.join(dir, 'Project/bin'), { recursive: true })
  const roots = [path.join(dir, 'Project')]
  assert.equal(isInside(path.join(dir, 'pROJECT/bin'), roots), true, 'letter case')
  assert.equal(isInside(path.join('/System/Volumes/Data', dir, 'Project/bin'), roots), true, 'data volume')
  assert.equal(isInside(dir, roots), false)
})

test('childEnv drops GIT_DIR, GIT_CONFIG_COUNT, GITLEAKS_CONFIG, GH_TOKEN and an unknown variable', () => {
  const kept = {
    HOME: '/h', USER: 'u', LOGNAME: 'u', LANG: 'C', LC_ALL: 'C', LC_CTYPE: 'UTF-8', TMPDIR: '/tmp', XDG_CONFIG_HOME: '/x',
    https_proxy: 'http://p', HTTPS_PROXY: 'http://p', NO_PROXY: 'x', SSL_CERT_FILE: '/c', NODE_EXTRA_CA_CERTS: '/e',
  }
  const dropped = { GIT_DIR: '/g', GIT_CONFIG_COUNT: '1', GITLEAKS_CONFIG: '/c', GH_TOKEN: 'x', NODE_OPTIONS: '-r x', DYLD_INSERT_LIBRARIES: 'x', SOMETHING: '1' }
  assert.deepEqual(childEnv({ ...kept, ...dropped, PATH: '/usr/bin::.' }, []), { ...kept, PATH: '/usr/bin' })
})

test('by default a child sees the cleaned environment, and "/" as its folder', async () => {
  process.env.TL_DOCTOR_PROBE = 'x'
  try {
    const r = await node('console.log(process.cwd(), process.env.TL_DOCTOR_PROBE)', { env: undefined })
    assert.equal(r.stdout, '/ undefined\n')
  } finally { delete process.env.TL_DOCTOR_PROBE }
})

// ---------------------------------------------------------------- running it

test('tool gives the exit code, both outputs, and missing', async () => {
  const r = await node('process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 3')
  assert.deepEqual(r, { code: 3, signal: null, stdout: 'out', stderr: 'err', missing: false, timedOut: false })
  assert.equal((await tool('no-such-tool-here', [], { roots: [], timeoutMs: 1000 })).missing, true)
  assert.deepEqual((await node('process.stdout.write(Buffer.from([255, 0]))', { buffer: true })).stdout, Buffer.from([255, 0]))
})

test('roots and a time limit cannot be forgotten, and a path is not a name', async () => {
  await assert.rejects(tool('node', [], { timeoutMs: 1 }), TypeError)
  await assert.rejects(tool('node', [], { roots: [] }), TypeError)
  await assert.rejects(tool('../node', [], { roots: [], timeoutMs: 1 }), TypeError)
})

test('at the timeout the whole group dies, also when only a grandchild is left', async t => {
  for (const [what, leave] of [['the child waits', 'setInterval(() => {}, 1000)'], ['the child has ended', 'c.unref(); process.exit(0)']]) {
    const file = path.join(tempDir(t), 'pid')
    const start = Date.now()
    const r = await node(`
      const c = require('node:child_process').spawn('/bin/sleep', ['30'], { stdio: 'inherit' })
      require('node:fs').writeFileSync(${JSON.stringify(file)}, String(c.pid))
      ${leave}`, { timeoutMs: 700 })
    assert.equal(r.timedOut, true, what)
    assert.ok(Date.now() - start < 5000, what)
    const pid = Number(fs.readFileSync(file, 'utf8'))
    await gone([pid], what)
  }
})

test('a time limit that has passed starts nothing', async t => {
  const ran = path.join(tempDir(t), 'ran')
  const r = await node(`require('node:fs').writeFileSync(${JSON.stringify(ran)}, '')`, { timeoutMs: 0 })
  assert.equal(r.timedOut, true)
  assert.equal(fs.existsSync(ran), false)
})

test('five processes take 20 MB each from async iterables; their output is there at the end', async () => {
  async function* source() { for (let i = 0; i < 320; i++) { if (i % 50 === 0) await wait(1); yield Buffer.alloc(65536, 97) } }
  // Each writes as much as it reads, so a stdout nobody drains would stop it.
  const all = await Promise.all(Array.from({ length: 5 }, () => node('process.stdin.pipe(process.stdout)', { input: source(), buffer: true })))
  for (const r of all) assert.equal(r.stdout.length, 20 * MB)
})

test('a slow reader holds the source back', async () => {
  let made = 0
  async function* source() { for (; made < 400; made++) yield Buffer.alloc(65536) }
  const r = await node('process.stdin.once("data", () => { process.stdin.pause(); setTimeout(() => process.exit(0), 600) })', { input: source() })
  assert.equal(r.code, 0)
  assert.ok(made < 100, `${made} pieces were taken`)
})

test('a child that does not read its input is no error, also when the source never answers', { timeout: 20000 }, async () => {
  async function* endless() { for (;;) yield Buffer.alloc(65536) }
  async function* silent() { yield 'x'; await new Promise(() => {}) }
  for (const [what, input] of [['string', 'x'.repeat(5 * MB)], ['endless', endless()], ['silent', silent()], ['list', ['a', 'b']]]) {
    assert.equal((await node('process.exit(4)', { input })).code, 4, what)
  }
})

test('an input or an onStdout that throws ends the child and rejects', { timeout: 20000 }, async () => {
  async function* broken() { yield 'x'; throw new Error('source') }
  await assert.rejects(node('setInterval(() => {}, 1000)', { input: broken() }), /source/)
  await assert.rejects(node('console.log(1); setInterval(() => {}, 1000)', { onStdout: () => { throw new Error('sink') } }), /sink/)
})

test('onStdout: 200 MB pass, one piece at a time', async () => {
  let size = 0, inside = 0, most = 0
  const r = await node(`
    const b = Buffer.alloc(1048576); let n = 200
    const go = () => { while (n-- > 0) if (!process.stdout.write(b)) return process.stdout.once('drain', go) }
    go()`, {
    async onStdout(piece) { most = Math.max(most, ++inside); size += piece.length; await null; inside-- },
  })
  assert.equal(r.code, 0)
  assert.equal(size, 200 * MB)
  assert.equal(most, 1)
  assert.equal(r.stdout, '')
})

test('more than 64 MB to keep is refused, and an onStdout that never ends stops at the timeout', { timeout: 30000 }, async () => {
  await assert.rejects(node('process.stdout.write(Buffer.alloc(65 * 1048576))'), { code: 'TOO_MUCH_OUTPUT' })
  const r = await node('console.log(1)', { onStdout: () => new Promise(() => {}), timeoutMs: 500 })
  assert.equal(r.timedOut, true)
})

test('withTempFolder: private, and gone afterwards, also on a throw', async () => {
  let seen
  assert.equal(await withTempFolder(async dir => {
    seen = dir
    fs.writeFileSync(path.join(dir, 'x'), 'x')
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    return 7
  }), 7)
  assert.equal(fs.existsSync(seen), false)
  await assert.rejects(withTempFolder(async dir => { seen = dir; throw new Error('inner') }), /inner/)
  assert.equal(fs.existsSync(seen), false)
})

test('withTempFolder: never in a folder of the project', async t => {
  const root = tempDir(t), before = process.env.TMPDIR
  process.env.TMPDIR = path.join(root, 'tmp'); fs.mkdirSync(process.env.TMPDIR)
  try {
    assert.ok((await withTempFolder(async dir => dir)).startsWith(`${root}/`), 'without roots the usual one')
    assert.ok(!(await withTempFolder(async dir => dir, { roots: [root] })).startsWith(`${root}/`))
    await assert.rejects(withTempFolder(async () => assert.fail('called'), { roots: ['/'] }), { code: 'NO_TEMP' })
  } finally { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before }
})

// ---------------------------------------------------------------- reading files

// A folder `project` with one of each thing, beside a folder with a file that is not its own.
function things(t) {
  const out = tempDir(t), root = path.join(out, 'project')
  fs.mkdirSync(path.join(root, 'dir'), { recursive: true })
  fs.mkdirSync(path.join(out, 'outside'))
  fs.writeFileSync(path.join(out, 'outside/x'), 'not yours')
  fs.writeFileSync(path.join(out, 'x'), 'not yours')
  fs.writeFileSync(path.join(root, 'dir/ok.txt'), 'gamarjoba ღ\n')
  fs.symlinkSync(path.join(out, 'outside/x'), path.join(root, 'link'))
  fs.symlinkSync(path.join(out, 'outside'), path.join(root, 'linked'))
  fs.symlinkSync('dir', path.join(root, 'inner'))
  fs.writeFileSync(path.join(root, 'big'), Buffer.alloc(2 * MB, 97))
  fs.writeFileSync(path.join(root, 'zero'), 'a\0b')
  fs.writeFileSync(path.join(root, 'locked'), 'x', { mode: 0 })
  assert.equal(spawnSync('mkfifo', [path.join(root, 'pipe')]).status, 0)
  return root
}

test('readInside refuses', { timeout: 10000 }, t => {
  const root = things(t)
  const WHERE = {
    'link to a file outside': 'link', 'file below a linked folder': 'linked/x', 'file below a link that stays inside': 'inner/ok.txt',
    'named pipe': 'pipe', 'a folder': 'dir', '../x': '../x', 'dir/../../x': 'dir/../../x', 'absolute path': path.join(root, 'dir/ok.txt'),
    '2 MB file': 'big', 'zero byte': 'zero', 'no such file': 'none', 'below a file': 'zero/x', 'zero byte in the name': 'a\0b',
  }
  const read = what => readInside(root, WHERE[what])
  for (const [what, why] of [
    ['link to a file outside', 'link'], ['file below a linked folder', 'link'], ['file below a link that stays inside', 'link'],
    ['named pipe', 'special'], ['a folder', 'special'], ['../x', 'outside'], ['dir/../../x', 'outside'], ['absolute path', 'outside'],
    ['2 MB file', 'too-big'], ['zero byte', 'binary'], ['no such file', 'missing'], ['below a file', 'missing'], ['zero byte in the name', 'missing'],
  ]) {
    assert.equal(read(what).ok, false, what)
    assert.equal(read(what).why, why, what)
  }
})

test('a file that may not be opened is not called missing', { skip: process.getuid?.() === 0 }, t => {
  const root = things(t)
  assert.equal(readInside(root, 'locked').why, 'special')
  // Nor what lies in a folder that may not be entered, or at a path the system finds too long.
  fs.chmodSync(path.join(root, 'dir'), 0o600)
  for (const rel of ['dir/ok.txt', 'dir/none', 'x/'.repeat(2000), 'x'.repeat(300)]) {
    if (rel.startsWith('x/')) fs.mkdirSync(path.join(root, 'x'), { recursive: true })
    const want = rel.startsWith('x/') ? 'missing' : 'special'
    assert.deepEqual([readInside(root, rel).why, statInside(root, rel)?.kind, listInside(root, rel).why], [want, want === 'missing' ? undefined : want, want], rel.slice(0, 20))
  }
})

test('text that is not valid UTF-8 is refused when it must be exact; names that are not are counted by kind', t => {
  const root = tempDir(t)
  fs.writeFileSync(path.join(root, 'a'), Buffer.from([0x61, 0xff]))
  assert.equal(readInside(root, 'a').text, 'a\ufffd')
  assert.equal(readInside(root, 'a', { exact: true }).why, 'binary')
  for (const [bytes, expected] of [['fffe41000a00', { ok: false, why: 'binary', utf16: true }], ['feff0041000a', { ok: false, why: 'binary', utf16: true }], ['0041000a', { ok: false, why: 'binary' }]]) {
    fs.writeFileSync(path.join(root, 'wide'), Buffer.from(bytes, 'hex'))
    assert.deepEqual(readInside(root, 'wide'), expected)
  }
  fs.rmSync(path.join(root, 'wide'))
  // macOS makes no such name, so the listing is changed.
  const { readdirSync } = fs
  for (const name of ['odd-dir', 'fine']) fs.mkdirSync(path.join(root, name))
  t.mock.method(fs, 'readdirSync', (file, options) => readdirSync(file, options).map(entry => (
    entry.name.toString() === 'odd-dir' ? Object.assign(Object.create(entry), { name: Buffer.from([0xff]) }) : entry)))
  assert.deepEqual(listInside(root), { names: ['a', 'fine'], illegible: ['dir'] })
})

test('a root that cannot be looked at hides every program, one that is gone hides none', { skip: process.getuid?.() === 0 }, t => {
  const dir = tempDir(t), closed = path.join(dir, 'closed')
  fs.mkdirSync(path.join(closed, 'project'), { recursive: true })
  assert.equal(isInside('/bin/sh', [path.join(dir, 'none')]), false)
  fs.chmodSync(closed, 0)
  assert.equal(isInside('/bin/sh', [path.join(closed, 'project')]), true)
})

test('readInside, statInside and listInside give what is there', t => {
  const root = things(t)
  const r = readInside(root, './dir//ok.txt')
  assert.deepEqual(r, { ok: true, text: 'gamarjoba ღ\n', mtimeMs: fs.statSync(path.join(root, 'dir/ok.txt')).mtimeMs })
  assert.equal(readInside(root, 'big', { max: 2 * MB }).text.length, 2 * MB)
  assert.equal(readInside(root, 'big', { max: 2 * MB - 1 }).why, 'too-big')

  for (const [rel, kind] of [['dir/ok.txt', 'file'], ['dir', 'dir'], ['link', 'link'], ['pipe', 'special']]) assert.equal(statInside(root, rel).kind, kind, rel)
  assert.equal(statInside(root, 'big').size, 2 * MB)
  assert.equal(statInside(root, 'none'), null)
  for (const [rel, kind] of [['linked/x', 'link'], ['../x', 'outside']]) assert.deepEqual(statInside(root, rel), { mtimeMs: null, size: null, kind }, rel)

  assert.deepEqual(listInside(root).names, ['big', 'dir', 'inner', 'link', 'linked', 'locked', 'pipe', 'zero'])
  for (const [rel, why] of [['linked', 'link'], ['linked/x', 'link'], ['big', 'special'], ['none', 'missing'], ['..', 'outside']]) assert.equal(listInside(root, rel).why, why, rel)
})

test('stopTools ends every program that still runs, with its children, and no later one', async t => {
  const dir = tempDir(t), pids = path.join(dir, 'pids')
  const bin = path.dirname(script(path.join(dir, 'bin/waits'), `sleep 60 & echo "$$ $!" >> '${pids}'; wait`))
  const env = { PATH: `${bin}:/usr/bin:/bin` }, start = () => tool('waits', [], { env, roots: [], timeoutMs: 20000 })
  const fed = tool('waits', [], { env, roots: [], timeoutMs: 20000, input: (async function* () { await new Promise(() => {}) })() })
  const running = [start(), fed]
  const lines = () => (fs.existsSync(pids) ? fs.readFileSync(pids, 'utf8').split('\n').filter(Boolean) : [])
  while (lines().length < 2) await wait(10)
  const begun = Date.now()
  stopTools()
  for (const r of await Promise.all(running)) assert.deepEqual([r.code, r.signal], [null, 'SIGKILL'])
  assert.ok(Date.now() - begun < 5000)
  await gone(pidsIn(pids))
  stopTools()
  assert.equal((await tool('true', [], { env, roots: [], timeoutMs: 20000 })).code, 0)
})
