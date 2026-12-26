// tests/doctor/config-many.test.mjs
// Thousands of settings, MCP and env files: the scan keeps its limit, asks git a few times and saves in one go.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { home, json, token } from './config-fixture.mjs'
import { gitInFront, makeRepo, pushed, tempDir } from './fixture.mjs'
import { doctor } from './scan-fixture.mjs'
import { URL } from './work-fixture.mjs'

const N = 3000, QUICK_MS = 9000
const saved = state => fs.readdirSync(state, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.parentPath.endsWith('/checks')).length
function scan(r, env) {
  const begun = Date.now(), out = doctor(env, ['scan', 'security', '--quick', '--dir', r.dir])
  assert.equal(out.status, 0, out.stdout.slice(0, 500) + out.stderr)
  return { ...out.json, ms: Date.now() - begun }
}

for (const [what, file, text, tracked] of [
  ['tracked env files', '.env', () => 'PORT=3000\n', true], ['MCP files', '.mcp.json', () => json({ mcpServers: { a: { command: 'npx', args: ['x@1.0.0'] } } }), true],
  ['ignored .env.local', '.env.local', () => 'PORT=3000\n', false],
]) test(`${N} clean files, ${what}: within the limit, and no file in the state for each`, t => {
  const files = Object.fromEntries(Array.from({ length: N }, (_, i) => [`a/p${i}/${file}`, text(i)])), at = home(t)
  const r = makeRepo(t, { files: { 'package.json': '{}', '.gitignore': '.env.local\n', ...(tracked && files) } })
  if (!tracked) for (const [name, content] of Object.entries(files)) { r.write(name, content); if (Number(name.match(/\d+/)[0]) < 500) r.write(name.replace('.env.local', 'package.json'), '{}') }
  const { ms, items, needs_you: open } = scan(r, at.env)
  // An MCP server starts on its own, which is told once for all files together.
  assert.deepEqual([items.map(item => [item.check, item.rule, item.count]), open], [what === 'MCP files' ? [['self-running', 'runs', N]] : [], []])
  assert.ok(ms < QUICK_MS, `${ms} ms`)
  assert.ok(saved(at.state) < 10, `${saved(at.state)} files`)
})

test('2000 pushed env files with a key each: git is asked a few times, all are saved, and all are closed again', t => {
  const at = home(t), log = path.join(tempDir(t), 'calls'), { PATH } = gitInFront(t, `echo x >> '${log}'`)
  const names = Array.from({ length: 2000 }, (_, i) => `a/p${i}/.env`), r = makeRepo(t, { files: Object.fromEntries(names.map((name, i) => [name, `KEY=${token(i)}\n`])) })
  pushed(r, URL)
  r.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main') // as a clone has it: without it `sensitive-branch` has nothing to compare with
  const first = scan(r, { ...at.env, PATH })
  assert.deepEqual([first.needs_you, first.more.important + first.items.length, first.items[0].partial], [[], 2000, undefined])
  assert.ok(first.ms < QUICK_MS, `${first.ms} ms`)
  assert.ok(fs.readFileSync(log, 'utf8').length / 2 < 60, `${fs.readFileSync(log, 'utf8').length / 2} calls of git`)
  for (const name of names) r.write(name, 'KEY=\n')
  r.commit('without')
  const second = scan(r, { ...at.env, PATH })
  assert.deepEqual([second.items, second.needs_you], [[], []])
  assert.ok(second.ms < QUICK_MS, `${second.ms} ms`)
})
