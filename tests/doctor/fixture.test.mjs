// tests/doctor/fixture.test.mjs
// The tests clean up after themselves, also when they fail or are stopped.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tempDir } from './fixture.mjs'

const FIXTURE = fileURLToPath(new URL('./fixture.mjs', import.meta.url))

test('no test folder is left behind: a test that fails, one that is stopped, a folder of the whole process', { timeout: 20000 }, async t => {
  const ends = { 'assert.fail()': null, "console.log('ready'); await new Promise(() => setInterval(() => {}, 1000))": 'SIGTERM' }
  for (const [end, signal] of Object.entries(ends)) {
    const dir = tempDir(t), file = path.join(dir, 'x.test.mjs'), tmp = path.join(dir, 'tmp')
    fs.mkdirSync(tmp)
    fs.writeFileSync(file, `import test from 'node:test'; import assert from 'node:assert'; import { makeRepo, tempDir } from ${JSON.stringify(FIXTURE)}\ntempDir()\ntest('x', async t => { makeRepo(t); ${end} })\n`)
    const child = spawn(process.execPath, [file], { env: { ...process.env, TMPDIR: tmp, NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'pipe', 'ignore'] })
    t.after(() => child.kill('SIGKILL'))
    child.stdout.on('data', piece => {
      if (!signal || !String(piece).includes('ready')) return
      assert.equal(fs.readdirSync(tmp).length, 2)
      child.kill(signal)
    })
    await new Promise(resolve => child.once('close', resolve))
    assert.equal(child.signalCode, signal)
    assert.deepEqual(fs.readdirSync(tmp), [], end)
  }
})
