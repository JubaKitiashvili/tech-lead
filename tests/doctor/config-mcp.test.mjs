// tests/doctor/config-mcp.test.mjs
// mcp-config: secrets and versions in the settings of MCP servers.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { addressHits, isPinned, packageOf } from '../../scripts/lib/doctor/checks/config-mcp.mjs'
import { shownName } from '../../scripts/lib/doctor/checks/config-common.mjs'
import { anthropic, certainties, home, json, kinds, made, noLeak, password, token } from './config-fixture.mjs'
import { beside, makeRepo, pushed, tempDir } from './fixture.mjs'
import { doctor, scanIn } from './scan-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { look as lookFor, next, none, one, URL } from './work-fixture.mjs'

const ID = 'mcp-config'
const look = (t, r, options) => lookFor(t, r, ID, options)
const servers = mcpServers => json({ mcpServers })
const start = t => makeRepo(t, { files: { a: 'a\n' } })
const http = (url, more = {}) => ({ s: { type: 'http', url, ...more } })
const COMMIT = made(40, 'commit', '0123456789abcdef')

test('mcp literal: env, header, --api-key value, url query, url password, long path part; ${VAR} in each place is clean', async t => {
  const r = start(t), P = password('p')
  const places = value => ({
    env: { s: { command: 'node', args: ['x.js'], env: { MY_API_KEY: value } } }, bearer: http('https://mcp.example.dev/mcp', { headers: { Authorization: `Bearer ${value}` } }),
    header: http('https://mcp.example.dev/mcp', { headers: { 'X-Api-Key': value } }), flag: { s: { command: 'node', args: ['x.js', '--api-key', value] } }, 'flag=': { s: { command: 'node', args: [`--api-key=${value}`] } },
    setting: { s: { command: 'docker', args: ['run', '-e', `SERVICE_TOKEN=${value}`, 'img:1'] } }, argument: { s: { command: 'npx', args: ['mcp-remote@1.2.3', 'https://mcp.example.dev/mcp', '--header', `Authorization: Bearer ${value}`] } },
    query: http(`https://mcp.example.dev/mcp?a=1&apiKey=${value}`), key: http(`https://mcp.example.dev/mcp?key=${value}`), password: http(`https://me:${value}@mcp.example.dev/mcp`), part: http(`https://mcp.example.dev/s/${value}/mcp`),
  })
  for (const [place, server] of Object.entries(places(P))) {
    r.write('.mcp.json', servers(server))
    const f = await one(t, r, ID)
    assert.deepEqual([f.rule, f.count, certainties(f)], ['literal', 1, ['look']], place)
    noLeak(P, JSON.stringify(f), JSON.stringify(next(f)))
  }
  for (const reference of ['${MY_KEY}', '${MY_KEY:-}', '$MY_KEY']) {
    r.write('.mcp.json', servers(Object.fromEntries(Object.entries(places(reference)).map(([place, { s }]) => [place, s]))))
    await none(t, r, ID)
  }
  r.write('.mcp.json', servers({ s: { command: 'node', env: { ANY: token() } } }))
  assert.deepEqual(certainties(await one(t, r, ID)), ['certain'])
  r.write('.mcp.json', servers({ s: { command: 'node', env: { MY_API_KEY: '${MY_KEY:-' + P + '}' } } })) // the default is a real one
  await one(t, r, ID)
  // A server is named, by its number when its name could hold a secret itself.
  r.write('.mcp.json', servers({ github: { command: 'node', env: { GH: token() } }, [token('name')]: { command: 'node', env: { OPTIONS: `--api-key=${P}` } } }))
  const { text } = await one(t, r, ID)
  for (const part of ["github token GH, env of 'github', line ", 'github token, name of a server, line 9', 'env of a server, line 12']) assert.ok(text.includes(part), text)
  // A plugin may leave the outer name out.
  r.write('.mcp.json', json({ s: { command: 'node', args: ['--api-key', P] } }))
  await one(t, r, ID)
})

test('ordinary servers make no noise', async t => {
  const r = start(t)
  r.write('.mcp.json', servers({
    a: http('https://mcp.example.dev/v1/projects/my-long-project-name/modelcontextprotocol-server-2025/mcp?project_ref=abcdefghijklmnopqrst&read_only=true&features=database%2Cdocs').s,
    b: { command: 'node', args: ['./dist/server.js', '--port', '8080', '--token-file', '/run/secrets/token'], env: { LOG_LEVEL: 'debug', DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/dev', API_KEY: 'your-api-key' } },
    c: { command: 'uvx', args: ['--from', `git+https://github.com/example-org/tool@${COMMIT}`, 'tool'] },
    d: { command: 'node', args: ['x.js', '--token', '--Aq7-Zx9-Kw3-Rt5', `https://github.com/example-org/tool/archive/${COMMIT}.zip`, `https://github.com/example-org/tool/tree/${COMMIT}`] },
    e: http('https://mcp.example.dev/s/%E1%83%A5%E1%83%90%E1%83%A0%E1%83%97%E1%83%A3%E1%83%9A%E1%83%98/mcp?key=%24%7BMY_LONG_SERVER_KEY_2%7D').s,
  }))
  await none(t, r, ID)
})

const PACKAGES = [ // [command, args, pinned]
  ['npx', ['-y', 'pkg'], false], ['npx', ['pkg@latest'], false], ['npx', ['-y', '@scope/pkg'], false], ['npx', ['@scope/pkg@^1.2.3'], false], ['npx', ['pkg@1.2'], false], ['npx', ['pkg@1'], false], ['npx', ['pkg@1.x'], false],
  ['npx', ['-y', '-p', 'pkg', 'cmd@1.2.3'], false], ['npx', ['--package=pkg@latest', 'cmd'], false], ['npx', ['--registry', 'https://r.example.dev', 'pkg'], false], ['npx', ['github:org/repo'], false], ['npx', ['org/repo#main'], false],
  ['npx', ['git+https://github.com/org/repo.git#v1.2.3'], false], ['npx', ['alias@npm:pkg@latest'], false], ['bunx', ['pkg'], false], ['bun', ['x', 'pkg'], false], ['pnpm', ['dlx', 'pkg'], false], ['npm', ['exec', '--', 'pkg'], false],
  ['uvx', ['pkg'], false], ['uvx', ['--from', 'pkg', 'cmd'], false], ['uvx', ['pkg@latest'], false], ['uvx', ['pkg>=1.2.3'], false], ['uvx', ['pkg==1.2.*'], false], ['uvx', ['--from', 'git+https://github.com/org/repo', 'cmd'], false],
  ['uvx', ['--from', 'git+https://github.com/org/repo@main', 'cmd'], false], ['uvx', ['--from', 'git+https://github.com/org/repo@v1.2.3', 'cmd'], false], ['uv', ['tool', 'run', 'pkg'], false], ['cmd', ['/c', 'npx', '-y', 'pkg'], false],
  ['pnpx', ['pkg'], false], ['npm', ['x', 'pkg'], false], ['npm', ['--silent', 'exec', 'pkg'], false], ['pnpm', ['--silent', 'dlx', 'pkg'], false], ['pnpm', ['--dir', 'x', 'dlx', 'pkg'], false], ['cmd', ['/c', 'npx -y pkg'], false], ['cmd.exe', ['/d', '/s', '/c', 'npx -y pkg'], false],
  ['bash', ['-c', 'A=x npx pkg'], false], ['bash', ['-lc', 'export A=x; npx pkg'], false], ['env', ['A=1', 'npx', 'pkg'], false], ['/usr/bin/env', ['-u', 'B', 'A=1', 'npx', 'pkg'], false], ['npx', ['-p', 'pkg@1.2.3', '-p', 'other', 'cmd'], false], ['npx', ['${PKG:-pkg}'], false], ['npx', ['${PKG:-pkg@1.2.3}'], true],
  ['npx', ['-p', 'pkg@1.2.3', '-p', 'other@1.0.0', 'cmd'], true], ['npx', ['${PKG}'], true], ['env', ['A=1', 'npx', 'pkg@1.2.3'], true],
  ['/opt/homebrew/bin/npx', ['pkg'], false], ['npx.cmd', ['pkg'], false], ['sh', ['-c', 'cd x && exec npx -y pkg'], false], ['npx -y pkg', undefined, false],
  ['npx', ['pkg@1.2.3'], true], ['npx', ['-y', '@scope/pkg@1.2.3-beta.1'], true], ['npx', ['-y', '-p', 'pkg@1.2.3', 'cmd'], true], ['npx', ['alias@npm:@s/pkg@1.2.3'], true], ['npx', [`github:org/repo#${COMMIT}`], true], ['npx', [`org/repo#${COMMIT.slice(0, 8)}`], true],
  ['npx', ['./tools/server'], true], ['npx', ['file:../x'], true], ['npx', ['${CLAUDE_PLUGIN_ROOT}/server'], true], ['uvx', ['pkg==1.2.3'], true], ['uvx', ['pkg@1.2.3'], true], ['uvx', ['--python', '3.12', 'pkg[cli]==1.2.3'], true],
  ['uvx', ['--from', `git+https://github.com/org/repo@${COMMIT}#subdirectory=x`, 'cmd'], true], ['uvx', ['--from', `pkg @ git+https://github.com/org/repo@${COMMIT}`, 'cmd'], true], ['uvx', ['--from', '.', 'cmd'], true],
]
test('mcp unpinned: which package a server starts, and whether its version is exact', () => {
  for (const [command, args, pinned] of PACKAGES) {
    const found = packageOf(command, args)
    assert.ok(found, `${command} ${args}`)
    assert.equal(found.specs.every(spec => isPinned(spec, found.kind)), pinned, `${command} ${args}`)
  }
  for (const [command, args] of [['node', ['npx']], ['docker', ['run', 'x']], ['pnpm', ['start']], ['npx', []], ['npx', ['-c', 'pkg']], [undefined, undefined], ['', []], ['npx', [1, null]], ['npx', ['--no-install', 'pkg']], ['npx', ['--no', 'pkg']], ['env', ['A=1', 'node', 'npx']], ['env', []], ['bash', ['-c', 'echo npx']], ['npm', ['run', 'x']], ['pnpm', ['add', 'dlx']]]) assert.equal(packageOf(command, args), null)
  for (const spec of [`git+https://x/y${'@aaaaaaa#'.repeat(1e5)}\nx`, 'a@'.repeat(5e5), `${'a.'.repeat(5e5)}==`, '1.'.repeat(5e5)]) for (const kind of ['npm', 'python']) {
    const begun = performance.now()
    assert.equal(isPinned(spec, kind), false)
    assert.ok(performance.now() - begun < 200)
  }
})

test('unpinned is one convenient line per file; a package that the project installs is not counted', async t => {
  const r = start(t)
  r.write('.mcp.json', servers({ one: { command: 'npx', args: ['-y', 'some-mcp'] }, two: { command: 'uvx', args: ['other-mcp'] }, three: { command: 'npx', args: ['some-mcp@1.2.3'] }, four: { command: 'npx', args: ['tsx', 'server.ts'] } }))
  r.write('package.json', json({ devDependencies: { tsx: '^4.0.0' } }))
  const f = await one(t, r, ID)
  assert.deepEqual([f.rule, f.cls, f.count, f.fix], ['unpinned', 'convenient', 2, 'pin'])
  assert.ok(f.text.includes("'one' and 'two'"), f.text)
  assert.match(next(f).text, /pin it to an exact version or commit in \.mcp\.json/)
})

test('names that differ only by a sign that hashing levels out, a header without a readable name', async t => {
  const r = start(t), odd = 'X-aB3+xY9/kLm2=Qw8.Zr5~Tn7Vb'
  r.write('.mcp.json', servers({ 'a/b': { command: 'npx', args: ['x'] }, 'a\\/b': { command: 'npx', args: ['x'] }, h: { url: 'https://mcp.example.dev/', headers: { [odd]: token() } } }))
  const { findings } = await look(t, r)
  assert.deepEqual([findings.find(f => f.rule === 'unpinned').count, findings.find(f => f.rule === 'unpinned').evidence.length], [2, 2])
  assert.match(findings.find(f => f.rule === 'literal').text, /github token, headers of 'h', line \d+\)/)
})

const LOWER = 'abcdefghijklmnopqrstuvwxyz', UPPER = LOWER.toUpperCase(), DIGITS = '0123456789', SIGNS = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'
// shape -> n characters of it, and how many of 200 may be shown: some random text does look like a name.
const SHAPES = {
  'mostly signs': [(n, seed) => made(n, seed, SIGNS.repeat(6) + LOWER + UPPER), 0],
  'letters, digits and signs': [(n, seed) => made(n, seed, LOWER + UPPER + DIGITS + SIGNS), 4],
  'small letters, digits and signs': [(n, seed) => made(n, seed, LOWER + DIGITS + SIGNS), 4],
  'as many signs as others': [(n, seed) => made(n, seed, LOWER + DIGITS.repeat(2) + SIGNS.repeat(2)), 4],
  'groups of four': [(n, seed) => made(n, seed, UPPER + DIGITS).match(/.{1,4}/g).join('-'), 8],
  'groups of four small letters': [(n, seed) => made(n, seed, LOWER).match(/.{1,4}/g).join(' '), 8],
}

test('a generated name is not shown, whatever its shape and length; a name that a person gave is', () => {
  for (const [shape, [make, most]] of Object.entries(SHAPES)) for (const n of [12, 16, 20, 28, 40, 64]) {
    const shown = Array.from({ length: 200 }, (_, i) => make(n, `${shape} ${i}`)).filter(shownName)
    assert.ok(shown.length <= most, `${shape}, ${n} characters: ${shown.length} of 200 shown`)
  }
  for (const name of ['brave-search', 'Sentry (EU)', 'mcp_server_2', 'claude.ai Docs', 'claude.ai Google Drive', 'plugin_claude-platform_docs', '@example/server-github', 'io.github.example/server', 'k8s-prod-eu-1',
    'Postgres (prod, read only)', 'My DB #2', 'Slack - Team A', 'R&D tools', '[dev] api', 'n8n', 'e2b', 'a/b', '21st-dev-magic', 'claude-3-5-sonnet', 'gpt-4o', 'api-2024-01-15', 'localhost:3000', 'ძებნა (ახალი)', 'Büro-Suche',
    'X-API-Key', 'CF-Access-Client-Id', 'DD-API-KEY', 'OPENAI_API_KEY', 'CF_R2_S3_API_KEY_ID', 'K8S_SA_JWT', 'NEXT_PUBLIC_AI_KEY', 'mcp__github__search', '$schema']) assert.equal(shownName(name), name)
})

test('a generated name of a server, a header or a variable is in no text and in nothing that is saved', async t => {
  const odd = i => SHAPES['mostly signs'][0](28, `place ${i}`), r = start(t)
  r.write('.mcp.json', servers({ [odd(1)]: { command: 'npx', args: ['x'], env: { A: token('a') } }, h: { url: 'https://mcp.example.dev/', headers: { [odd(2)]: token('b') } } }))
  r.write('.claude/settings.json', json({ env: { [odd(3)]: token('c') } }))
  const { findings } = await lookFor(t, r, [ID, 'permission-rules'])
  assert.deepEqual(findings.map(f => f.rule).sort(), ['literal', 'setting', 'unpinned'])
  for (const i of [1, 2, 3]) noLeak(odd(i), JSON.stringify(findings.map(f => [f, next(f)])))
})

test('a key that is percent-encoded in an address is one value', async t => {
  const r = start(t), value = `${made(24, 'enc')}+/9`
  r.write('.mcp.json', servers(http(`https://mcp.example.dev/mcp?api_key=${encodeURIComponent(value)}`)))
  assert.equal((await one(t, r, ID)).count, 1)
})

test('an .mcp.json is in use wherever it is', async t => {
  const r = makeRepo(t, { files: { 'apps/docs/.mcp.json': servers({ s: { command: 'node', env: { MY_PASSWORD: password() } } }) } })
  assert.deepEqual([(await one(t, r, ID)).rule], ['literal'])
})

test('ignored files that cannot be listed: it is said, and nothing is removed', async t => {
  for (const id of [ID, 'public-names']) {
    const { ctx } = await scanIn(start(t).dir, home(t).env, {})
    const git = async (args, options) => { if (args.includes('--ignored')) throw Object.assign(new Error(), { code: 1 }); return ctx.repo.git(args, options) }
    const result = await CHECKS.find(c => c.id === id).run({ ...ctx, repo: { ...ctx.repo, git } })
    assert.deepEqual([result.targets, result.notChecked.map(n => n.reason)], [null, ['not-listed']], id)
  }
})

test('a folder that cannot be opened: it is said, and what was found in it stays open; one in node_modules is nothing', { skip: process.getuid?.() === 0 }, async t => {
  for (const ignored of ['secret/\n', '']) {
    const r = makeRepo(t, { files: { '.gitignore': `node_modules/\n${ignored}` } }), at = home(t), folder = path.join(r.dir, 'secret')
    r.write('secret/.mcp.json', servers({ s: { command: 'node', env: { MY_PASSWORD: password() } } }))
    r.write('node_modules/x/a', 'a\n')
    fs.chmodSync(path.join(r.dir, 'node_modules/x'), 0)
    const scan = () => { const { status, json: out } = doctor(at.env, ['scan', 'security', '--quick', '--all', '--dir', r.dir]); assert.equal(status, 0); return [out.items.map(item => item.path), out.needs_you.map(n => n.reason)] }
    assert.deepEqual(scan(), [['secret/.mcp.json'], []])
    fs.chmodSync(folder, 0)
    const [items, open] = scan()
    assert.deepEqual([items, [...new Set(open)]], [['secret/.mcp.json'], ['not-listed']])
    fs.chmodSync(folder, 0o755)
    fs.rmSync(folder, { recursive: true })
    assert.deepEqual(scan(), [[], []])
  }
})

test('servers of the main worktree and of a subfolder belong to a linked worktree too; those of a neighbour do not', async t => {
  const r = start(t), linked = beside(r, 'linked')
  r.git('worktree', 'add', '-q', '-b', 'side', linked)
  const entry = seed => ({ mcpServers: { s: { command: 'node', env: { KEY: token(seed) } } } })
  for (const [folder, dir, count] of [[r.dir, linked, 1], [path.join(r.dir, 'apps/web'), r.dir, 1], [`${r.dir}-other`, r.dir, 0], [linked, r.dir, 0]]) {
    const { findings } = await look(t, r, { env: home(t, { claude: { projects: { [folder]: entry('w') } } }).env, dir })
    assert.deepEqual(findings.map(f => f.rule), Array(count).fill('project-literal'), folder.slice(r.dir.length))
  }
})

test('a linked .claude.json is read', async t => {
  const at = home(t), to = path.join(tempDir(t), 'claude.json')
  fs.writeFileSync(to, servers({ s: { command: 'node', env: { KEY: token() } } }))
  fs.symlinkSync(to, path.join(at.home, '.claude.json'))
  assert.equal((await one(t, start(t), ID, { env: at.env })).scope, 'machine')
})

test('user-level servers are scope machine and appear once for two repositories; those of a project belong to it', async t => {
  const repos = [start(t), makeRepo(t, { files: { b: 'b\n' } })]
  const at = home(t, { claude: { history: [token('typed')], mcpServers: { u: { command: 'npx', args: ['x'], env: { KEY: token('u') } } }, projects: { [repos[0].dir]: { mcpServers: { p: { command: 'npx', args: ['y'], env: { KEY: anthropic('p') } } } }, '/somewhere/else': { mcpServers: { z: { command: 'uvx', args: ['z'], env: { KEY: token('z') } } } } } } })
  const seen = []
  for (const r of repos) {
    const { findings, notChecked } = await look(t, r, { env: at.env })
    assert.deepEqual(notChecked, [])
    seen.push(findings.map(f => [f.scope, f.rule]).sort())
    assert.ok(findings.every(f => f.path === '~/.claude.json' && !f.inexact))
  }
  const machine = [['machine', 'literal'], ['machine', 'unpinned']]
  assert.deepEqual(seen, [[...machine, ['repo', 'project-literal'], ['repo', 'project-unpinned']], machine])
  assert.equal(fs.readdirSync(path.join(at.state, 'tech-lead/doctor/machine/checks')).length, 1)
})

test('a file of the user of several MB is read, and only its servers', async t => {
  const r = start(t), at = home(t, { claude: { projects: { x: { history: Array(4000).fill(`${token('typed')} ${'x'.repeat(1500)}`) } }, mcpServers: { u: { command: 'node', env: { KEY: token('u') } } } } })
  const f = await one(t, r, ID, { env: at.env })
  assert.deepEqual([f.count, f.scope], [1, 'machine'])
})

test('the file of the user: in CLAUDE_CONFIG_DIR when that is set, and needs-you when it is not JSON', async t => {
  const r = start(t), at = home(t, { claude: { mcpServers: { u: { command: 'node', env: { KEY: token('u') } } } } }), env = { ...at.env, CLAUDE_CONFIG_DIR: path.join(at.home, '.claude') }
  await none(t, r, ID, { env })
  fs.writeFileSync(path.join(at.home, '.claude/.claude.json'), servers({ v: { command: 'node', env: { KEY: token('v') } } }))
  assert.equal((await one(t, r, ID, { env })).path, '~/.claude/.claude.json')
  fs.writeFileSync(path.join(at.home, '.claude/.claude.json'), '{"mcpServers": ')
  const { findings, notChecked } = await look(t, r, { env })
  assert.deepEqual([findings.map(f => f.stale), notChecked.length], [[true], 1])
  assert.match(notChecked[0].text, /not valid JSON/)
})

test('an untracked and an ignored .mcp.json, one of a plugin without the outer name, and the staged version', async t => {
  const r = makeRepo(t, { files: { '.gitignore': 'b/\n', 'c/.mcp.json': json({ s: { command: 'node', env: { KEY: token('c') } } }), 'd/.mcp.json': servers({ s: { command: 'node', env: { KEY: token('d') } } }), 'node_modules/x/.mcp.json': servers({ s: { command: 'npx', args: ['x'], env: { KEY: token('n') } } }) } })
  r.write('.mcp.json', servers({ s: { command: 'node', env: { KEY: token('a') } } }))
  r.write('b/.mcp.json', servers({ s: { command: 'node', env: { KEY: token('b') } } }))
  r.write('d/.mcp.json', servers({ s: { command: 'npx', args: ['x@1.0.0'] } }))
  assert.deepEqual((await look(t, r)).findings.map(f => [f.path, f.rule]).sort(), ['.mcp.json', 'b/.mcp.json', 'c/.mcp.json', 'd/.mcp.json'].map(file => [file, 'literal']))
  pushed(r, URL)
  assert.deepEqual((await look(t, r)).findings.filter(f => f.values[0].on.length).map(f => f.path).sort(), ['c/.mcp.json', 'd/.mcp.json'])
  // What starts is what the file says now.
  r.write('d/.mcp.json', servers({ s: { command: 'npx', args: ['x'] } }))
  r.git('add', '-f', 'd/.mcp.json')
  r.write('d/.mcp.json', servers({ s: { command: 'npx', args: ['x@1.0.0'] } }))
  assert.ok(!(await look(t, r)).findings.some(f => f.rule === 'unpinned'))
})

test('a broken .mcp.json is needs-you, with its certain keys; a huge address is read in time', async t => {
  const r = start(t)
  r.write('.mcp.json', servers({ s: { command: 'node', env: { KEY: token() } } }).replace(/}\s*$/, ',}'))
  const { findings, notChecked } = await look(t, r)
  assert.deepEqual([kinds(findings[0]), findings[0].partial, notChecked.length], [['github-token'], true, 1])
  const begun = Date.now()
  r.write('deep/.mcp.json', `${'['.repeat(2e5)}"b"${',"b"'.repeat(1e5)}${']'.repeat(2e5)}`)
  r.write('.mcp.json', servers({ a: http(`https://x.example.dev/${'aB3/'.repeat(5e4)}?${'k=v&'.repeat(5e4)}`).s, b: { command: 'npx', args: Array(2e4).fill('--x') } }))
  await none(t, r, ID)
  assert.ok(Date.now() - begun < 6000)
  for (const url of [`https://x.example.dev/?${'k=aB3xY9kL&'.repeat(2e5)}`, `https://x.example.dev/${`${made(30)}/`.repeat(6e4)}`]) {
    const start = performance.now()
    addressHits(url, start)
    assert.ok(performance.now() - start < 1500, `${performance.now() - start}`)
  }
})
