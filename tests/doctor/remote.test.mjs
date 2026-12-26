// tests/doctor/remote.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { areElsewhere, isOffsite, parseRemote, sshHosts } from '../../scripts/lib/doctor/remote.mjs'
import { openRepo } from '../../scripts/lib/doctor/git-read.mjs'
import { fakeHome, makeRepo, script, tempDir } from './fixture.mjs'

// Addresses of this computer.
const HERE = ['ssh://git@localhost/r.git', 'git@localhost:r.git', 'localhost:r', 'ssh://git@LOCALHOST:22/r.git', 'https://localhost/o/r', 'http://127.0.0.1:3000/o/r', 'git@127.0.0.1:r', 'ssh://127.1.2.3/r', 'ssh://[::1]/r', 'ssh://git@[::1]:2222/r', 'git@[::1]:r', 'git@[localhost:2222]:r',
  'git://dev.localhost/r', 'http://0.0.0.0/r', `ssh://${os.hostname()}/r`, ...Object.values(os.networkInterfaces()).flat().filter(x => x.family === 'IPv4').map(x => `http://${x.address}/r`)]

test('refs: null for another push host and for two push URLs; kept for https to fetch and ssh to push of one repository', async t => {
  const URL_ = 'https://github.com/o/r.git', RULE = '+refs/heads/*:refs/remotes/origin/*'
  for (const [what, change, want] of [
    ['one URL', [], true],
    ['ssh to push', [['remote.origin.pushurl', 'git@github.com:O/r']], true],
    ['ssh on port 443', [['remote.origin.pushurl', 'ssh://git@ssh.github.com:443/o/r.git']], true],
    ['insteadOf leads to the same place', [['url.git@github.com:.pushInsteadOf', 'https://github.com/']], true],
    ['another push host', [['remote.origin.pushurl', 'https://example.com/o/r.git']], false],
    ['another push path', [['remote.origin.pushurl', 'https://github.com/o/r2.git']], false],
    ['a push folder on this computer', [['remote.origin.pushurl', '../r']], false],
    ['two push URLs', [['remote.origin.pushurl', URL_], ['remote.origin.pushurl', 'https://example.com/o/r.git']], false],
    ['two URLs', [['remote.origin.url', 'https://example.com/o/r.git']], false],
    ['pushInsteadOf leads elsewhere', [['url./backup/.pushInsteadOf', 'https://github.com/']], false],
    ['a second fetch rule', [['remote.origin.fetch', '+refs/tags/*:refs/tags/*']], false],
    ['another remote writes there', [['remote.b.url', '../b'], ['remote.b.fetch', RULE]], false],
    ['a remote with a name below it', [['remote.origin/b.url', '../b'], ['remote.origin/b.fetch', '+refs/heads/*:refs/remotes/origin/b/*']], false],
    ['another remote writes there, in short form', [['remote.b.url', '../b'], ['remote.b.fetch', '+refs/heads/main:remotes/origin/main']], false],
    ['another remote writes everywhere below remotes/', [['remote.b.url', '../b'], ['remote.b.fetch', '+refs/heads/*:remotes/*']], false],
    ['another remote writes a local branch', [['remote.b.url', '../b'], ['remote.b.fetch', '+refs/heads/main:origin/main']], true],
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
  assert.deepEqual(remotes.origin, { url: 'https://github.com/o/r', pushUrls: ['https://github.com/o/r'], offsite: true, refs: 'refs/remotes/origin/', holds: 'refs/remotes/origin/', ownRefs: 'refs/remotes/origin/' })
  assert.deepEqual(remotes.backup, { url: '../backup.git', pushUrls: ['../backup.git'], offsite: false, refs: null, holds: null, ownRefs: null })
  assert.deepEqual(remotes['-dash'], { url: 'https://example.com/a', pushUrls: ['https://example.com/a'], offsite: true, refs: null, holds: null, ownRefs: null })
  assert.deepEqual([remotes.none.offsite, remotes.none.refs], [false, null])
})

test('remotes: what a tracking ref holds is outside this computer, unless a push can lead to a folder here', async t => {
  const r = makeRepo(t, { remote: 'https://github.com/o/r' })
  const holds = async (...push) => {
    r.git('config', '--unset-all', 'remote.origin.pushurl'); for (const url of push) r.git('config', '--add', 'remote.origin.pushurl', url)
    const [origin] = (await openRepo(r.dir)).remotes
    assert.equal(origin.refs, null)
    return origin.holds === 'refs/remotes/origin/'
  }
  r.git('config', 'remote.origin.pushurl', 'x')
  for (const push of [['no_push'], ['DISABLED'], ['/dev/null'], ['https://github.com/fork/r'], ['no_push', 'git@github.com:fork/r']]) assert.equal(await holds(...push), true, push.join())
  for (const push of [['../backup.git'], ['https://github.com/fork/r', '/backup/r.git'], ['file:///backup']]) assert.equal(await holds(...push), false, push.join())
  for (const push of [...HERE, 'ext::git-receive-pack /backup/r.git', 'ssh://']) assert.equal(await holds('https://github.com/fork/r', push), false, push)
  for (const name of ['no_push', 'copy.git']) { r.git('init', '-q', '--bare', `${r.dir}/${name}`); assert.equal(await holds(name.replace('.git', '')), false, 'a folder of this name') }
  r.git('config', '--add', 'remote.origin.fetch', '+refs/pull/*:refs/remotes/origin/pr/*')
  assert.equal(await holds('https://github.com/fork/r'), false)
})

test('an ssh name that the settings lead back to this computer is not elsewhere', async t => {
  const dir = tempDir(t), env = { PATH: `${dir}:${process.env.PATH}` }
  script(path.join(dir, 'ssh'), '[ "$3" = broken ] && exit 1\necho user git; echo port 22; [ "$3" = backup ] && echo hostname 127.0.0.1 || echo "hostname $3"')
  for (const [url, want] of [['git@backup:r.git', false], ['ssh://broken/r', false], ['git@example.com:r.git', true], ['https://example.com/r', true], ['git@github.com:o/r', true], ['../r', false]]) assert.equal(await areElsewhere([url], { env, roots: [], timeoutMs: 3000 }), want, url)
})

test('offsite', () => {
  for (const [url, want] of [
    ['git@host:a/b', true], ['https://h/a', true], ['backup.git', false], ['../b', false], ['file:///b', false], ['C:/b', false],
    ['host:b', true], ['ssh://h/a', true], ['FILE:///b', false], ['C:\\b', false], ['./a:b', false], ['/a:b/c', false], ['[2001:db8::1]:a', true], ['', false],
    ['ext::sh -c x', true], ['ssh://', true], ['https://a b/o/r', true], ['git@localhost.example.com:r', true], ['ssh://localhost@example.com/r', true], ['https://example.com/localhost', true], ['https://10.127.0.1/r', true],
  ]) assert.equal(isOffsite(url), want, url)
  for (const url of HERE) assert.equal(isOffsite(url), false, url)
})

test('a remote at the address of this computer is like one in a folder here, and keeps its host', async t => {
  for (const url of HERE) {
    const r = makeRepo(t, { remote: url }), [origin] = (await openRepo(r.dir)).remotes
    assert.deepEqual([origin.url, origin.offsite, origin.holds], [url, false, null], url)
  }
  assert.deepEqual(parseRemote('ssh://git@localhost:2222/srv/r.git'), other('localhost:2222', '/srv/r'))
  assert.deepEqual(parseRemote('git@localhost:r.git'), other('localhost', 'r'))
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
  [`https://x:${'pw'}@example.com/o/r`, other('example.com', '/o/r', true)],
  ['https://example.com/r?private_token=x', other('example.com', '/r', true)],
  // An alias counts for ssh only.
  ['https://work/o/r', other('work', '/o/r')], ['git@example.com:group/sub/r.git', other('example.com', 'group/sub/r')],
  ['https://example.com:443/r', other('example.com', '/r')], ['ssh://git@example.com:2222/r', other('example.com:2222', '/r')],
  // Below the home folder and absolute are two places, except on a forge.
  ['example.com:srv/r.git', other('example.com', 'srv/r')], ['example.com:/srv/r.git', other('example.com', '/srv/r')], ['git@gitlab.com:/g/r.git', other('gitlab.com', 'g/r')], ['https://gitlab.com/g/r', other('gitlab.com', 'g/r')],
  ['port:r', other('example.com:2222', 'r')], ['ssh://port:22/r', other('example.com', '/r')], ['[::1]:r', other('::1', 'r')],
  ['https://github.com/o', { kind: 'unparsed', credential: false }], ['https://github.com/o/r/tree/x', { kind: 'unparsed', credential: false }],
  ['https://github.com/o/..', { kind: 'unparsed', credential: false }], ['ext::sh -c x', { kind: 'unparsed', credential: false }],
  ['git@-oProxyCommand=x:o/r', { kind: 'unparsed', credential: false }], ['ssh://-oProxyCommand=x/o/r', { kind: 'unparsed', credential: false }],
  ['https://a b/o/r', { kind: 'unparsed', credential: false }], ['https://github.com/o/r\nx', { kind: 'unparsed', credential: false }],
  ['/srv/r.git', { kind: 'local', path: '/srv/r.git', credential: false }], ['../r/', { kind: 'local', path: '../r', credential: false }],
  ['file:///srv/a%20b', { kind: 'local', path: '/srv/a b', credential: false }], ['C:\\r', { kind: 'local', path: 'C:\\r', credential: false }],
]

test('remote forms', () => {
  const asked = []
  const fakeSsh = host => { asked.push(host); return { work: 'github.com', port: { host: 'example.com', port: '2222' } }[host] ?? host }
  for (const [url, want] of URLS) assert.deepEqual(parseRemote(url, fakeSsh), want, url)
  assert.ok(asked.length && asked.every(host => /^[a-z]/i.test(host)), String(asked))
})

test('sshHosts asks ssh -G once per host, and never for github.com or something like an option', async t => {
  const dir = tempDir(t), log = path.join(dir, 'log')
  script(path.join(dir, 'bin/ssh'), `echo "$@" >> '${log}'\n[ "$3" = broken ] && exit 1\necho user x; echo hostname github.com`)
  const lookup = await sshHosts(['work:o/r', 'git@work:o/r2', 'git@github.com:o/r', 'broken:o/r', '-oProxyCommand=x:o/r', 'https://example.com/r', '../r'], {
    env: { PATH: `${dir}/bin:${process.env.PATH}` }, roots: [],
  })
  assert.deepEqual(['work', 'broken', 'never-asked'].map(name => parseRemote(`${name}:o/r`, lookup).host), ['github.com', 'broken', 'never-asked'])
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['-G -- work', '-G -- broken'])
  assert.deepEqual([lookup('never-asked'), lookup('github.com')], [{ host: 'never-asked', unsure: true }, 'github.com'])
  const without = await sshHosts(['work:o/r'], { env: { PATH: `${dir}/bin` }, roots: [dir] })
  assert.equal(parseRemote('work:o/r', without).host, 'work')
})

test('an ssh alias counts when fetch and push are compared', async t => {
  const r = makeRepo(t, { remote: 'https://github.com/o/r' }), bin = tempDir(t), { env } = fakeHome(t)
  script(path.join(bin, 'ssh'), 'echo hostname github.com')
  r.git('config', 'remote.origin.pushurl', 'work:o/r')
  const open = PATH => openRepo(r.dir, { env: { ...env, PATH } })
  assert.equal((await open(`${bin}:${env.PATH}`)).remotes[0].refs, 'refs/remotes/origin/')
})

test('refs are null when fetch and push may lead to two places on one host', async t => {
  const bin = tempDir(t), { env } = fakeHome(t)
  // What `ssh -G` prints for each alias; all have the same HostName.
  script(path.join(bin, 'ssh'), `echo hostname example.com
case "$3" in
  other-port) echo port 2222; echo user git;;
  other-user) echo port 22; echo user me;;
  other-way) echo port 22; echo user git; echo proxyjump gate;;
  *) echo port 22; echo user git;;
esac`)
  // An unknown answer is no proof: the name may lead elsewhere.
  const failing = tempDir(t), hanging = tempDir(t)
  script(path.join(failing, 'ssh'), 'exit 255')
  script(path.join(hanging, 'ssh'), 'exec sleep 30')
  const partly = tempDir(t), odd = tempDir(t)
  script(path.join(partly, 'ssh'), 'echo hostname example.com')
  script(path.join(odd, 'ssh'), "printf 'hostname example.com\\nport 22\\nuser \\377\\n'")
  for (const [what, bin2] of [['ssh fails', failing], ['ssh hangs', hanging], ['ssh names no port and no user', partly], ['ssh gives a name that is not text', odd]]) {
    const r = makeRepo(t, { remote: 'https://example.com/srv/r' })
    r.git('config', 'remote.origin.pushurl', 'example.com:/srv/r')
    const options = { env: { ...env, PATH: `${bin2}:${env.PATH}` } }
    assert.equal((await openRepo(r.dir, options)).remotes[0].refs, null, what)
  }
  for (const [fetch, push, want] of [
    ['one:o/r.git', 'same:o/r.git', true], ['one:o/r.git', 'ssh://git@same:22/~/x', false],
    ['one:o/r.git', 'other-port:o/r.git', false], ['other-port:/o/r', 'ssh://one:2222/o/r', true],
    ['one:o/r.git', 'other-way:o/r.git', false], ['one:o/r.git', 'other-user:o/r.git', false], ['one:/o/r.git', 'other-user:/o/r.git', true], ['one:r', 'me@one:r', false],
    ['one:srv/r.git', 'one:/srv/r.git', false], ['https://example.com/srv/r', 'one:/srv/r.git', true],
    ['https://example.com/git?repo=a', 'https://example.com/git?repo=b', false], ['https://example.com/git#a', 'https://example.com/git#b', false],
    ['https://example.com/git?repo=a', 'https://example.com/git?repo=a', true], ['https://example.com/a%2Fb', 'https://example.com/a/b', false],
    ['https://gitlab.com/g/r.git', 'git@gitlab.com:/g/r', true],
  ]) {
    const r = makeRepo(t, { remote: fetch })
    r.git('config', 'remote.origin.pushurl', push)
    const { remotes } = await openRepo(r.dir, { env: { ...env, PATH: `${bin}:${env.PATH}` } })
    assert.equal(remotes[0].refs, want ? 'refs/remotes/origin/' : null, `${fetch} ${push}`)
  }
})
