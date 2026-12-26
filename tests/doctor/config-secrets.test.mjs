// tests/doctor/config-secrets.test.mjs
// permission-rules: Claude settings of the project and of the owner.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { cli } from '../../scripts/doctor.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { configFiles, jsonStrings, pathOf } from '../../scripts/lib/doctor/checks/config-common.mjs'
import { installedIn, isTestPath } from '../../scripts/lib/doctor/test-paths.mjs'
import { anthropic, certainties, home, json, kinds, made, MARK, noLeak, password, privateKey, token } from './config-fixture.mjs'
import { makeRepo, pushed, tempDir } from './fixture.mjs'
import { doctor, noSlower, scanIn, unhurried } from './scan-fixture.mjs'
import { eachPlace, look as lookFor, next, none, one, URL } from './work-fixture.mjs'

const ID = 'permission-rules', LOCAL = '.claude/settings.local.json'
const look = (t, r, options) => lookFor(t, r, ID, options)
const allow = (...rules) => json({ permissions: { allow: rules } })
const bearer = value => `Bash(curl -H "Authorization: Bearer ${value}" https://api.example.com/v1)`

test('a key in a permission rule is found in an ignored settings.local.json, with the rule number', async t => {
  const r = makeRepo(t, { files: { '.gitignore': '.claude/\n', a: 'a\n' } }), key = token()
  r.write(LOCAL, json({ permissions: { allow: ['Bash(ls:*)', bearer(key), 'WebSearch', bearer(key)], deny: [bearer(anthropic())] } }))
  const f = await one(t, r, ID)
  assert.deepEqual([f.path, f.line, f.cls, f.count, kinds(f), certainties(f)], [LOCAL, 5, 'convenient', 2, ['anthropic-key', 'github-token'], ['certain', 'certain']])
  assert.match(f.text, /^Permission rules 2, 4 \(allow\), 1 \(deny\) in '\.claude\/settings\.local\.json' hold 2 secrets \(/)
  assert.match(next(f).text, /delete permission rule 2, 4 \(allow\), 1 \(deny\) in \.claude\/settings\.local\.json; revoke the key/)
  assert.equal(next(f).kind, 'edit')
  noLeak(key, JSON.stringify(f))
})

test('a private key split over several permission rules is found, once', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), lines = privateKey().trim().split('\n')
  r.write(LOCAL, allow('Bash(ls:*)', ...lines.map((line, i) => `Bash(${line}${i % 2 ? ':*' : ''})`), 'WebSearch'))
  const f = await one(t, r, ID)
  assert.deepEqual([kinds(f), f.count], [['private-key'], 1])
  assert.ok(f.text.includes(`allow 2 to ${lines.length + 1}`), f.text)
  noLeak(lines[3], JSON.stringify(f))
  // The first piece alone looks like a key that was cut off.
  r.write(LOCAL, allow(lines.slice(0, 12).join('\n'), lines.slice(12).join('\n')))
  assert.equal((await one(t, r, ID)).count, 1)
})

test('hooks, env, statusLine and a key that is there twice are read too; names alone and references are not', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } })
  r.write('app/.claude/settings.json', json({
    env: { MY_API_KEY: password('a'), OTHER: token('b'), FROM_SHELL_TOKEN: '${MY_TOKEN}', DEBUG: 'true', OPTIONS: `--api-key=${password('o')}` }, apiKeyHelper: '~/bin/get-key.sh',
    statusLine: { type: 'command', command: `STATUS=1 curl -u me:${password('c')} https://api.example.dev` }, hooks: { Stop: [{ hooks: [{ type: 'command', command: `notify ${anthropic('d')}` }] }] },
  }))
  const f = await one(t, r, ID)
  assert.deepEqual(kinds(f), ['anthropic-key', 'basic-auth', 'github-token', 'named-secret', 'named-secret'])
  assert.deepEqual([f.rule, f.path], ['setting', 'app/.claude/settings.json'])
  assert.equal(next(f).kind, 'owner')

  r.write('app/.claude/settings.json', `{"env": {"A": "${token('first')}"}, "env": {"A": "x"}}`)
  assert.deepEqual(kinds(await one(t, r, ID)), ['github-token'])
  r.write('app/.claude/settings.json', json({ permissions: { allow: ['Bash(npm run test:*)', 'Read(~/.ssh/**)', bearer('$API_TOKEN'), 'Bash(export API_KEY=your-key-here)'] }, env: { API_KEY: '$KEY' } }))
  await none(t, r, ID)
})

test('a variable has one hash, in an env file as in the env of the settings', async t => {
  const value = `abc=${password()}&API_KEY=${password('k')}`, r = makeRepo(t, { files: { '.env': `MY_TOKEN='${value}'\n`, '.claude/settings.json': json({ env: { MY_TOKEN: value } }) } })
  const found = (await lookFor(t, r, [ID, 'tracked-secrets'])).findings, findings = eachPlace(found)
  assert.equal(found.length, 1)
  assert.deepEqual([findings.length, new Set(findings.map(f => f.values[0].hash)).size], [2, 1])
})

test('one value in a rule and in env: both places are named', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } })
  r.write(LOCAL, json({ permissions: { allow: [bearer(token())] }, env: { GH: token() } }))
  const [item, ...more] = (await look(t, r)).findings
  assert.deepEqual([more, eachPlace([item]).map(f => f.rule).sort()], [[], ['rule', 'setting']])
  assert.match(item.text, / holds 1 secret .*; it is also in another place of this file \(line \d+\); no copy found/)
})

test('a settings file that is not JSON is needs-you, not clean, and a certain key in it is shown', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), at = home(t), text = allow(bearer(token()))
  r.write(LOCAL, text)
  await one(t, r, ID, { env: at.env })
  r.write(LOCAL, text.replace('"\n    ]', '",\n    ]'))
  const broken = await look(t, r, { env: at.env })
  assert.ok(eachPlace(broken.findings).some(f => f.partial && kinds(f)[0] === 'github-token'))
  assert.match(broken.notChecked[0].text, /'\.claude\/settings\.local\.json': not valid JSON/)
  // Nothing found in it: the earlier finding stays, because nobody knows.
  r.write(LOCAL, '{ // nothing\n}')
  const { findings, notChecked } = await look(t, r, { env: at.env })
  assert.deepEqual([findings.length, findings[0].stale, notChecked.length], [1, true, 1])
  r.write(LOCAL, '{}')
  await none(t, r, ID, { env: at.env })
  // The pieces of a private key, and one comma too many.
  for (const wrap of [line => line, line => `Bash(${line})`]) {
    r.write(LOCAL, allow(...privateKey().trim().split('\n').map(wrap)).replace('"\n    ]', '",\n    ]'))
    assert.deepEqual(kinds((await look(t, r)).findings[0]), ['private-key'])
  }
  // An empty file holds nothing, and Claude Code reads one with a byte order mark.
  for (const text of ['', `\ufeff${allow('WebSearch')}`]) {
    r.write(LOCAL, text)
    await none(t, r, ID)
  }
})

test('a link, a folder with its name and a file that is too big are needs-you, by name; the others are still read', async t => {
  const r = makeRepo(t, { files: { 'b/.claude/settings.json': allow(bearer(token())), a: 'a\n' } }), out = path.join(tempDir(t), 'x.json')
  fs.writeFileSync(out, allow(bearer(anthropic())))
  fs.mkdirSync(path.join(r.dir, '.claude/settings.json'), { recursive: true })
  fs.symlinkSync(out, path.join(r.dir, LOCAL))
  r.write('c d/.claude/settings.json', `{"a": "${'x'.repeat(1100000)}"}`)
  const { findings, notChecked } = await look(t, r)
  assert.deepEqual(findings.map(f => [f.path, f.partial]), [['b/.claude/settings.json', undefined]])
  const said = notChecked.map(n => n.text).join('\n')
  for (const part of [`'${LOCAL}': the scan does not follow a link`, `'.claude/settings.json': it cannot be opened`, `'c d/.claude/settings.json': too big`]) assert.ok(said.includes(part), said)
})

test('a pipe is not opened, which would wait for ever', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } })
  fs.mkdirSync(path.join(r.dir, '.claude'))
  execFileSync('mkfifo', [path.join(r.dir, LOCAL)])
  assert.match((await look(t, r)).notChecked[0].text, /settings\.local\.json': it cannot be opened/)
})

test('.claude as a link is needs-you', async t => {
  const r = makeRepo(t, { files: { 'agents/settings.json': '{}' } })
  fs.symlinkSync('agents', path.join(r.dir, '.claude'))
  assert.match((await look(t, r)).notChecked[0].text, /does not follow a link/)
})

test('a folder of the project named ~ is not shown like the home folder', async t => {
  const file = '~/.claude/settings.json', at = home(t, { settings: allow('WebSearch', bearer(token('u'))) })
  const r = makeRepo(t, { files: { [file]: json({ permissions: { allow: [bearer(token())] }, env: { A_TOKEN: password('l') } }) } })
  const found = eachPlace((await look(t, r, { env: at.env })).findings), theirs = found.filter(f => f.scope === 'repo')
  assert.deepEqual(found.map(f => [f.scope, f.path]).sort(), [['machine', file], ['repo', `./${file}`], ['repo', `./${file}`]])
  for (const f of theirs) { assert.ok(f.text.includes(`'./${file}'`), f.text); assert.ok(next(f).text.includes(`./${file}`), next(f).text) }
})

test('the settings of the owner are scope machine, and appear once for two repositories', async t => {
  const at = home(t, { settings: allow('WebSearch', bearer(token('u'))), local: { env: { A_TOKEN: password('l') } } })
  for (const r of [makeRepo(t, { files: { a: 'a\n' } }), makeRepo(t, { files: { b: 'b\n' } })]) {
    const { findings } = await look(t, r, { env: at.env })
    assert.deepEqual(findings.map(f => [f.path, f.scope]).sort(), [['~/.claude/settings.json', 'machine'], ['~/.claude/settings.local.json', 'machine']])
  }
  assert.equal(fs.readdirSync(path.join(at.state, 'tech-lead/doctor/machine/checks')).filter(name => name.startsWith(ID)).length, 1)
  for (const name of ['settings.json', 'settings.local.json']) fs.rmSync(path.join(at.home, '.claude', name))
  const other = path.join(tempDir(t), 'config')
  fs.mkdirSync(other)
  await none(t, makeRepo(t, { files: { a: 'a\n' } }), ID, { env: { ...at.env, CLAUDE_CONFIG_DIR: other } })
})

test('exposure: pushed, also when only an older version of the file was pushed', async t => {
  const r = makeRepo(t, { files: { '.claude/settings.json': allow(bearer(token())) } })
  pushed(r, URL)
  assert.equal((await one(t, r, ID)).values[0].on.length, 1)
  r.write('.claude/settings.json', allow('WebSearch', bearer(token()), bearer(anthropic())))
  r.commit('more')
  const f = await one(t, r, ID), on = Object.fromEntries(f.values.map(v => [v.seen.kind, [v.on.length, v.unsure]]))
  assert.deepEqual(on, { 'github-token': [1, false], 'anthropic-key': [0, false] })
  assert.equal(f.cls, 'important')
})

test('settings are in use wherever they are: a password in docs/ or examples/ is an item', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), files = ['docs/.claude/settings.local.json', 'examples/web/.claude/settings.json']
  for (const file of files) r.write(file, json({ env: { MY_SECRET: password(file) } }))
  const { findings, collapsed } = await look(t, r)
  assert.deepEqual([findings.map(f => f.path).sort(), collapsed], [files, []])
})

test('with CLAUDE_CONFIG_DIR elsewhere, what Claude Code wrote in the home folder is still read', async t => {
  const at = home(t, { local: { env: { A_TOKEN: password('l') } } }), other = path.join(tempDir(t), 'config')
  fs.mkdirSync(other)
  assert.equal((await one(t, makeRepo(t, { files: { a: 'a\n' } }), ID, { env: { ...at.env, CLAUDE_CONFIG_DIR: other } })).path, '~/.claude/settings.local.json')
})

test('many rules with one key, and a key over 28 rules: the step names all of them, as ranges', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), lines = privateKey().trim().split('\n')
  assert.equal(lines.length, 28)
  r.write(LOCAL, allow('WebSearch', ...lines.map(line => `Bash(${line})`), 'Bash(ls)', bearer(token())))
  assert.match(next(await one(t, r, ID)).text, /delete permission rule 2 to 29, 31 \(allow\) in /)
  // More places than a step can name: it says that there are more.
  r.write(LOCAL, allow(...Array.from({ length: 900 }, (_, i) => (i % 2 ? bearer(token()) : 'WebSearch'))))
  assert.match(next(await one(t, r, ID)).text, /delete permission rule 2, 4, 6, .* \(allow\) and \d+ more, which the next scan will name, in /)
})

test("the owner's own settings may be a link, as dotfile managers make them", async t => {
  const dots = tempDir(t), at = home(t), r = makeRepo(t, { files: { 'claude/settings.json': allow(bearer(token('in'))) } }), at2 = path.join(at.home, '.claude/settings.json')
  const linkTo = to => { fs.rmSync(at2, { force: true }); fs.symlinkSync(to, at2) }
  fs.writeFileSync(path.join(dots, 'settings.json'), allow(bearer(token('dots'))))
  linkTo(path.join(dots, 'settings.json'))
  const f = await one(t, r, ID, { env: at.env })
  assert.deepEqual([f.path, f.scope], ['~/.claude/settings.json', 'machine'])
  // A folder of links, and a link to a link.
  fs.symlinkSync(path.join(dots, 'settings.json'), path.join(dots, 'again.json'))
  linkTo(path.join(dots, 'again.json'))
  await one(t, r, ID, { env: at.env })
  execFileSync('mkfifo', [path.join(dots, 'pipe')])
  for (const [to, words] of [[path.join(dots, 'none'), /a link that leads nowhere/], [dots, /it cannot be opened/], [path.join(dots, 'pipe'), /it cannot be opened/], [path.join(r.dir, 'claude/settings.json'), /a link into this project/]]) {
    linkTo(to)
    const { notChecked } = await look(t, r, { env: at.env })
    assert.equal(notChecked.length, 1, to)
    assert.match(notChecked[0].text, words)
  }
  // The whole folder as a link.
  fs.rmSync(path.join(at.home, '.claude'), { recursive: true })
  fs.symlinkSync(dots, path.join(at.home, '.claude'))
  await one(t, r, ID, { env: at.env })
})

test('a home folder that is a repository too: a link into it is not one into the scanned project', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), HOME = path.dirname(r.dir), { env } = home(t)
  execFileSync('git', ['init', '-q', HOME])
  for (const dir of ['.claude', 'dots']) fs.mkdirSync(path.join(HOME, dir))
  fs.writeFileSync(path.join(HOME, 'dots/settings.json'), allow(bearer(token())))
  fs.symlinkSync('../dots/settings.json', path.join(HOME, '.claude/settings.json'))
  await one(t, r, ID, { env: { ...env, HOME } })
  // The folder of the configuration is the scanned project itself: nothing in it is a link.
  r.write('settings.json', allow(bearer(token('own'))))
  await one(t, r, ID, { env: { ...env, CLAUDE_CONFIG_DIR: r.dir } })
})

test('a file with thousands of values: what is printed stays short, and the finding is known again', async t => {
  const r = makeRepo(t, { files: { '.env': Array.from({ length: 15000 }, (_, i) => `K${i}=${['gh', 'p_', made(36, `n${i}`)].join('')}\n`).join('') } }), at = home(t)
  const run = async (...args) => { const { code, out } = await cli([...args, '--dir', r.dir], at.env, { checks: CHECKS.map(unhurried), limitMs: 60000 }); assert.equal(code, 0, JSON.stringify(out).slice(0, 500)); return out }
  const scan = () => run('scan', 'security', '--quick')
  const first = await scan(), item = first.items.find(x => x.check === 'tracked-secrets'), { length } = JSON.stringify(first)
  assert.ok(length < 20000, `${length} characters`)
  assert.deepEqual([item.count, item.seen.values.length, item.seen.more], [15000, 20, 14980])
  await run('judge', '--json', JSON.stringify([{ id: item.id, rev: item.rev, as: 'dismissed', reason: 'test-data' }]))
  assert.deepEqual((await scan()).items, [])
  // One value more, which is not among the printed ones: the finding is open again.
  fs.appendFileSync(path.join(r.dir, '.env'), `NEW=${token('new')}\n`)
  assert.equal((await scan()).items.length, 1)
})

test('paths with spaces, quotes, a line break and other letters', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), folders = ["it's", 'a b', 'x\ny', 'კი', '-n']
  for (const [i, folder] of folders.entries()) r.write(`${folder}/${LOCAL}`, allow(bearer(token(i))))
  assert.equal((await look(t, r)).findings.length, folders.length)
  // node_modules is not the owner's.
  r.write('node_modules/x/.claude/settings.json', allow(bearer(token('n'))))
  assert.equal((await look(t, r)).findings.length, folders.length)
})

test('large and hostile settings are read in time', async t => {
  const n = 1000000
  const texts = [`${'['.repeat(n / 2)}${']'.repeat(n / 2)}`, `[${'"aaaaaaaaaaaa",'.repeat(n / 16)}"b"]`, `{"a":"${'\\\\'.repeat(n / 2 - 10)}"}`, `["${MARK('BEGIN')}",${'"AAAA",'.repeat(n / 8)}"b"]`]
  await noSlower(texts, texts.map(text => json({ a: 'a b '.repeat(text.length / 4) })), async all => {
    const r = makeRepo(t, { files: { a: 'a\n' } })
    for (const [i, text] of all.entries()) r.write(`${i}/.claude/settings.json`, text)
    return () => none(t, r, ID)
  })
})

test('without time nothing is called done', async t => {
  const r = makeRepo(t, { files: { '.claude/settings.json': allow(bearer(token())) } }), at = home(t)
  await one(t, r, ID, { env: at.env })
  r.write('.claude/settings.json', '{}')
  const { ctx } = await scanIn(r.dir, at.env, { limitMs: 20000 }), { CHECKS } = await import('../../scripts/lib/doctor/checks/index.mjs')
  let isLate = false
  const late = { ...ctx, left: () => (isLate ? 0 : 1000), texts: async file => { isLate = true; return ctx.texts(file) } }
  const result = await CHECKS.find(c => c.id === ID).run(late)
  assert.ok(!result.done.some(({ target }) => target.wt !== null))
  assert.equal(result.notChecked[0].reason, 'timeout')
  assert.ok(result.targets.some(target => target.wt !== null), 'the file still exists')
})

test('ignored files that cannot be listed: nothing is removed', async t => {
  const r = makeRepo(t, { files: { '.gitignore': '.claude/\n' } }), at = home(t)
  r.write(`a/${LOCAL}`, allow(bearer(token())))
  await one(t, r, ID, { env: at.env })
  const { ctx } = await scanIn(r.dir, at.env, {}), { CHECKS } = await import('../../scripts/lib/doctor/checks/index.mjs')
  const git = async (args, options) => { if (args.includes('--ignored')) throw Object.assign(new Error(), { code: 'TIMEOUT' }); return ctx.repo.git(args, options) }
  const result = await CHECKS.find(c => c.id === ID).run({ ...ctx, repo: { ...ctx.repo, git } })
  assert.deepEqual([result.targets, result.notChecked.map(n => n.reason)], [null, ['not-listed']])
})

test('no planted value is in stdout, stderr or any state file', t => {
  const at = home(t, { settings: allow(bearer(token('u'))), claude: { mcpServers: { [`s${token('name')}`]: { command: 'npx', args: ['-y', 'x', '--api-key', password('arg')], env: { KEY: anthropic('m') } } } } })
  const publicOne = ['EXPO', 'PUBLIC', 'OPENAI', 'API', 'KEY'].join('_'), values = [token('u'), token('name'), password('arg'), anthropic('m'), token('r'), password('env'), anthropic('pub'), token('mcp'), token('folder'), token('broken'), privateKey().split('\n')[4]]
  const r = makeRepo(t, { files: {
    [LOCAL]: allow(bearer(token('r'))), [`${token('folder')}/.claude/settings.json`]: allow(bearer(token('r'))), 'b/.claude/settings.json': `{,${allow(bearer(token('broken')))}`,
    '.env': `DB_PASSWORD=${password('env')}\n`, 'package.json': '{}', 'a.js': `f(process.env.${publicOne})\n`, 'deploy.pem': privateKey(),
    '.mcp.json': json({ mcpServers: { a: { type: 'http', url: `https://mcp.example.dev/x?api_key=${token('mcp')}` } } }),
  } })
  r.write('.env.local', `${publicOne}=${anthropic('pub')}\n`)
  const out = doctor(at.env, ['scan', 'security', '--all', '--dir', r.dir])
  assert.equal(out.status, 0, out.stdout + out.stderr)
  // `leaks` finds the key in the file that is no JSON, when gitleaks is there: the same place, so the item is that of the first check.
  assert.deepEqual(new Set(out.json.items.map(item => item.check)), new Set(['permission-rules', 'mcp-config', 'tracked-secrets', 'public-names']))
  const state = fs.readdirSync(at.state, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name !== 'key').map(e => `${e.name}\n${fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')}`)
  assert.ok(state.length > 5)
  for (const value of values) noLeak(value.replace(/^(?:gh.{2}|sk-ant-api03-)/, ''), out.stdout, out.stderr, ...state)
})

test('the list of files is begun again when the check that began it has ended', async t => {
  const r = makeRepo(t, { files: { '.gitignore': '.env\n' } }), { ctx } = await scanIn(r.dir, home(t).env)
  r.write('.env', 'A=1\n')
  const git = async (args, options) => { if (args.includes('--ignored')) throw Object.assign(new Error(), { code: 'TIMEOUT' }); return ctx.repo.git(args, options) }
  const ended = { ...ctx, left: () => 0, repo: { ...ctx.repo, git } }, isEnv = file => file === '.env'
  await assert.rejects(configFiles(ended, isEnv), { code: 'TIMEOUT' })
  const { files, isWhole } = await configFiles(ctx, isEnv)
  assert.deepEqual([files.map(f => f.path), isWhole], [['.env'], true])
})

test('jsonStrings: every string with its line and place', () => {
  const text = '{"a": ["x", {"b\\"": "y"}, 1, "z"],\n "a": {"c": "\\u0041"}, "d": {}, "e": "f"}'
  assert.deepEqual([...jsonStrings(text)].filter(s => !s.isKey).map(s => [s.value, s.line, pathOf(s).join('/')]), [['x', 1, 'a/0'], ['y', 1, 'a/1/b"'], ['z', 1, 'a/3'], ['A', 2, 'a/c'], ['f', 2, 'e']])
})

test('a folder of docs or examples above an app says nothing about the files of the app', () => {
  for (const [file, app] of [['apps/docs/.env', 'apps/docs'], ['examples/web/src/a.ts', 'examples/web']]) assert.deepEqual([isTestPath(file), isTestPath(file, app)], [true, false], file)
  for (const [file, app] of [['apps/docs/tests/a.ts', 'apps/docs'], ['tests/app/a.ts', 'tests/app'], ['apps/docs/.env.example', 'apps/docs'], ['docs/a.ts', '']]) assert.ok(isTestPath(file, app), file)
})

test('test data by its path', () => {
  for (const file of ['tests/a.pem', 'app/__tests__/x.ts', 'test/fixtures/id_rsa', 'src/a.test.ts', 'a_test.go', 'test_a.py', 'docs/x.env', 'README.md', '.env.example', 'app/.env.local.sample', '.env.test', 'example.env', 'examples/a/.env', 'e2e/.env']) assert.ok(isTestPath(file), file)
  for (const file of ['.env', '.env.production', 'src/latest.ts', 'contest/a.ts', 'attestation.pem', 'src/testimonials.ts', 'app/doctor/a.ts', 'my-samples.ts', 'tests.ts', 'src/protest/x', '.env.local', 'template.ts/x']) assert.ok(!isTestPath(file), file)
})

test('the folder of a tool on the way to a file; an env file in one is the owner\'s, unless a package brought it', () => {
  for (const [file, folder] of [['a/venv/x.py', 'a/venv'], ['.vs/a/b.json', '.vs'], ['venv/lib/site-packages/a/b.py', 'venv'], ['web/bower_components/a.js', 'web/bower_components']]) assert.equal(installedIn(file, { isNamed: true }), folder, file)
  for (const file of ['venv', 'src/venv.py', 'my-venv/a', 'node_modules.js', 'PubTmp/a', 'a.js']) assert.equal(installedIn(file), '', file)
  for (const [file, folder] of [['venv/.env', ''], ['node_modules/.env', ''], ['.vs/x/.env', ''], ['node_modules/a/.env', 'node_modules'], ['venv/lib/site-packages/a/.env', 'venv']]) assert.equal(installedIn(file, { isEnv: true, isNamed: true }), folder, file)
  // What is known by its form is the owner's in a folder that no package brought.
  for (const [file, folder] of [['.vs/a/b.json', ''], ['venv/x.py', ''], ['venv/lib/site-packages/a/b.py', 'venv'], ['node_modules/a.js', 'node_modules']]) assert.equal(installedIn(file), folder, file)
})
