// tests/doctor/config-secrets.test.mjs
// permission-rules: Claude settings of the project and of the owner.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { jsonStrings, pathOf } from '../../scripts/lib/doctor/checks/config-common.mjs'
import { isTestPath } from '../../scripts/lib/doctor/test-paths.mjs'
import { anthropic, certainties, home, json, kinds, MARK, noLeak, password, privateKey, token } from './config-fixture.mjs'
import { makeRepo, pushed, tempDir } from './fixture.mjs'
import { doctor, scanIn } from './scan-fixture.mjs'
import { look as lookFor, next, none, one, URL } from './work-fixture.mjs'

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
  const { findings } = await lookFor(t, r, [ID, 'tracked-secrets'])
  assert.deepEqual([findings.length, new Set(findings.map(f => f.values[0].hash)).size], [2, 1])
})

test('one value in a rule and in env: both places are named', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } })
  r.write(LOCAL, json({ permissions: { allow: [bearer(token())] }, env: { GH: token() } }))
  assert.deepEqual((await look(t, r)).findings.map(f => f.rule).sort(), ['rule', 'setting'])
})

test('a settings file that is not JSON is needs-you, not clean, and a certain key in it is shown', async t => {
  const r = makeRepo(t, { files: { a: 'a\n' } }), at = home(t), text = allow(bearer(token()))
  r.write(LOCAL, text)
  await one(t, r, ID, { env: at.env })
  r.write(LOCAL, text.replace('"\n    ]', '",\n    ]'))
  const broken = await look(t, r, { env: at.env })
  assert.ok(broken.findings.some(f => f.partial && kinds(f)[0] === 'github-token'))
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

test('the settings of the owner are scope machine, and appear once for two repositories', async t => {
  const at = home(t, { settings: allow('WebSearch', bearer(token('u'))), local: { env: { A_TOKEN: password('l') } } })
  for (const r of [makeRepo(t, { files: { a: 'a\n' } }), makeRepo(t, { files: { b: 'b\n' } })]) {
    const { findings } = await look(t, r, { env: at.env })
    assert.deepEqual(findings.map(f => [f.path, f.scope]).sort(), [['~/.claude/settings.json', 'machine'], ['~/.claude/settings.local.json', 'machine']])
  }
  assert.equal(fs.readdirSync(path.join(at.state, 'tech-lead/doctor/machine/checks')).filter(name => name.startsWith(ID)).length, 2)
  fs.rmSync(path.join(at.home, '.claude/settings.json'))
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

test('test data lowers how loud a finding is; a token of a provider stays an item', async t => {
  const r = makeRepo(t, { files: { 'tests/fixtures/.claude/settings.json': json({ permissions: { allow: [bearer(token())] }, env: { MY_SECRET: password() } }) } })
  const { findings, collapsed } = await look(t, r)
  assert.deepEqual([findings.map(kinds), collapsed.length], [[['github-token']], 1])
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
  const r = makeRepo(t, { files: { a: 'a\n' } }), begun = Date.now(), n = 1000000
  const texts = [`${'['.repeat(n / 2)}${']'.repeat(n / 2)}`, `[${'"aaaaaaaaaaaa",'.repeat(n / 16)}"b"]`, `{"a":"${'\\\\'.repeat(n / 2 - 10)}"}`, `["${MARK('BEGIN')}",${'"AAAA",'.repeat(n / 8)}"b"]`]
  for (const [i, text] of texts.entries()) r.write(`${i}/.claude/settings.json`, text)
  await none(t, r, ID)
  assert.ok(Date.now() - begun < 8000)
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
    '.env': `DB_PASSWORD=${password('env')}\n${publicOne}=${anthropic('pub')}\n`, 'package.json': '{}', 'a.js': `f(process.env.${publicOne})\n`, 'deploy.pem': privateKey(),
    '.mcp.json': json({ mcpServers: { a: { type: 'http', url: `https://mcp.example.dev/x?api_key=${token('mcp')}` } } }),
  } })
  const out = doctor(at.env, ['scan', 'security', '--all', '--dir', r.dir])
  assert.equal(out.status, 0, out.stdout + out.stderr)
  assert.deepEqual(new Set(out.json.items.map(item => item.check)), new Set(['permission-rules', 'mcp-config', 'tracked-secrets', 'public-names']))
  const state = fs.readdirSync(at.state, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name !== 'key').map(e => `${e.name}\n${fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')}`)
  assert.ok(state.length > 5)
  for (const value of values) noLeak(value.replace(/^(?:gh.{2}|sk-ant-api03-)/, ''), out.stdout, out.stderr, ...state)
})

test('jsonStrings: every string with its line and place', () => {
  const text = '{"a": ["x", {"b\\"": "y"}, 1, "z"],\n "a": {"c": "\\u0041"}, "d": {}, "e": "f"}'
  assert.deepEqual([...jsonStrings(text)].filter(s => !s.isKey).map(s => [s.value, s.line, pathOf(s).join('/')]), [['x', 1, 'a/0'], ['y', 1, 'a/1/b"'], ['z', 1, 'a/3'], ['A', 2, 'a/c'], ['f', 2, 'e']])
})

test('test data by its path', () => {
  for (const file of ['tests/a.pem', 'app/__tests__/x.ts', 'test/fixtures/id_rsa', 'src/a.test.ts', 'a_test.go', 'test_a.py', 'docs/x.env', 'README.md', '.env.example', 'app/.env.local.sample', '.env.test', 'example.env', 'examples/a/.env', 'e2e/.env']) assert.ok(isTestPath(file), file)
  for (const file of ['.env', '.env.production', 'src/latest.ts', 'contest/a.ts', 'attestation.pem', 'src/testimonials.ts', 'app/doctor/a.ts', 'my-samples.ts', 'tests.ts', 'src/protest/x', '.env.local', 'template.ts/x']) assert.ok(!isTestPath(file), file)
})
