// tests/doctor/config-many.test.mjs
// Thousands of settings, MCP and env files: the scan keeps its limit, asks git a few times and saves in one go.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { cli } from '../../scripts/doctor.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { home, json, token } from './config-fixture.mjs'
import { gitInFront, makeRepo, pushed, tempDir } from './fixture.mjs'
import { noSlower, unhurried } from './scan-fixture.mjs'
import { URL } from './work-fixture.mjs'

const N = 3000, TIMES = 10
const saved = state => fs.readdirSync(state, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.parentPath.endsWith('/checks')).length
// Here a limit of 9 s would only say how busy this computer is, so it is wide, and the time is compared with that of as many
// files that nobody has to read.
async function scan(r, env) {
  const { code, out } = await cli(['scan', 'security', '--quick', '--dir', r.dir], env, { checks: CHECKS.map(unhurried), limitMs: 60000 })
  assert.equal(code, 0, JSON.stringify(out).slice(0, 500))
  return out
}

for (const [what, file, text, tracked] of [
  ['tracked env files', '.env', () => 'PORT=3000\n', true], ['MCP files', '.mcp.json', () => json({ mcpServers: { a: { command: 'npx', args: ['x@1.0.0'] } } }), true],
  ['ignored .env.local', '.env.local', () => 'PORT=3000\n', false],
]) test(`${N} clean files, ${what}: hardly slower than other files, and no file in the state for each`, async t => {
  const wanted = what === 'MCP files' ? [['self-running', 'runs', N]] : [] // told once for all files together
  await noSlower(file, 'other.txt', async name => {
    const files = Object.fromEntries(Array.from({ length: N }, (_, i) => [`a/p${i}/${name}`, text(i)])), at = home(t)
    const r = makeRepo(t, { files: { 'package.json': '{}', '.gitignore': '.env.local\nother.txt\n', ...(tracked && files) } })
    if (!tracked) for (const [i, [path, content]] of Object.entries(files).entries()) { r.write(path, content); if (i < 500) r.write(`a/p${i}/package.json`, '{}') }
    return async () => {
      const { items, needs_you: open } = await scan(r, at.env)
      assert.deepEqual([items.map(item => [item.check, item.rule, item.count]), open], [name === file ? wanted : [], []])
      assert.ok(saved(at.state) < 10, `${saved(at.state)} files`)
    }
  }, { times: TIMES, isWall: true })
})

test('2000 pushed env files with a key each: git is asked a few times, all are saved, and all are closed again', async t => {
  const names = Array.from({ length: 2000 }, (_, i) => `a/p${i}/.env`), measured = work => noSlower(true, false, work, { times: TIMES, isWall: true })
  const made = hasKeys => {
    const at = home(t), log = path.join(tempDir(t), 'calls'), { PATH } = gitInFront(t, `echo x >> '${log}'`)
    const r = makeRepo(t, { files: Object.fromEntries(names.map((name, i) => [name, hasKeys ? `KEY=${token(i)}\n` : `PORT=${i}\n`])) })
    pushed(r, URL)
    r.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main') // as a clone has it: without it `sensitive-branch` has nothing to compare with
    return { r, log, env: { ...at.env, PATH } }
  }
  const repos = new Map([true, false].map(hasKeys => [hasKeys, made(hasKeys)]))
  await measured(async hasKeys => async () => {
    const { r, env, log } = repos.get(hasKeys), first = await scan(r, env), calls = fs.readFileSync(log, 'utf8').length / 2
    assert.deepEqual([first.needs_you, first.more.important + first.items.length, first.items[0]?.partial], [[], hasKeys ? 2000 : 0, undefined])
    assert.ok(calls < 60, `${calls} calls of git`)
  })
  for (const { r } of repos.values()) {
    for (const name of names) r.write(name, 'KEY=\n')
    r.commit('without')
  }
  await measured(async hasKeys => async () => {
    const { r, env } = repos.get(hasKeys), second = await scan(r, env)
    assert.deepEqual([second.items, second.needs_you], [[], []])
  })
})
