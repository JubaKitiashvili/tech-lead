// tests/hooks/model-switch.test.mjs
// The PostModelSwitch hook script: what it prints for each kind of switch, that it stays silent
// on input it cannot use, and that the skill's frontmatter registers it by a path that exists.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT } from '../helpers.mjs'
import { transcript } from './transcript-fixture.mjs'
import { notice } from '../../scripts/hooks/model-switch.mjs'

const SCRIPT = path.join(ROOT, 'scripts', 'hooks', 'model-switch.mjs')
const run = stdin => spawnSync(process.execPath, [SCRIPT], { input: stdin, encoding: 'utf8' })

test('an automatic switch from Fable names both models, drops the Fable rules and asks to tell the user', () => {
  const out = notice({ from_model: 'claude-fable-5-2', to_model: 'claude-opus-5-5', source: 'auto' })
  assert.match(out, /claude-fable-5-2 -> claude-opus-5-5/)
  assert.match(out, /Claude Code switched it by itself/)
  assert.match(out, /Fable rules no longer apply/)
  assert.match(out, /Tell the user about the switch/)
})

test('an automatic switch to an older Opus says the opus delegates follow, and how to return', () => {
  const out = notice({ from_model: 'claude-opus-5-6', to_model: 'claude-opus-4-8', source: 'auto' })
  assert.match(out, /`opus` delegates run on this Opus version too/)
  assert.match(out, /`\/model` before a panel/)
  // A switch the user made needs no advice to undo it, and a Sonnet lead has no Opus version to pass on.
  assert.doesNotMatch(notice({ from_model: 'claude-opus-5-6', to_model: 'claude-opus-4-8', source: 'command' }), /delegates run on this/)
  assert.doesNotMatch(notice({ from_model: 'claude-opus-5-6', to_model: 'claude-sonnet-5-6', source: 'auto' }), /delegates run on this/)
})

test('every switch says once that the earlier thinking may be unreadable, and claims no more', () => {
  for (const [from_model, to_model] of [
    ['claude-fable-5-2', 'claude-opus-5-6'], ['claude-opus-5-6', 'claude-fable-5-2'], ['claude-opus-5-5', 'claude-opus-5-6'],
    ['claude-opus-5-6', 'claude-sonnet-5-6[1m]'], ['some-custom-id', 'another-id'],
  ]) {
    for (const source of ['command', 'picker', 'auto', 'resume', 'sdk', undefined]) {
      const out = notice({ from_model, to_model, source })
      assert.equal(out.match(/thinking/g).length, 1, `${to_model} ${source}`)
      assert.match(out, /thinking may not be readable/)
    }
  }
})

test('a switch to Fable turns the Fable rules on and does not mention a fallback', () => {
  const out = notice({ from_model: 'claude-opus-5-5', to_model: 'claude-fable-5-2', source: 'command' })
  assert.match(out, /Fable rules apply from now on/)
  assert.doesNotMatch(out, /fallback/)
})

test('a switch to Sonnet or Haiku says the lead is below its tier, from Fable too', () => {
  for (const from_model of ['claude-opus-5-5', 'claude-fable-5-2']) {
    for (const to of ['claude-sonnet-5-5', 'claude-haiku-5-5']) {
      assert.match(notice({ from_model, to_model: to, source: 'picker' }), /below the tier/)
    }
  }
  assert.match(notice({ from_model: 'claude-fable-5-2', to_model: 'claude-sonnet-5-6', source: 'picker' }), /Fable rules no longer apply/)
})

test('an automatic switch between Sonnet versions says the sonnet delegates follow', () => {
  assert.match(notice({ from_model: 'claude-sonnet-5-6', to_model: 'claude-sonnet-5', source: 'auto' }), /`sonnet` delegates, `fast-worker` included/)
  assert.doesNotMatch(notice({ from_model: 'claude-opus-5-6', to_model: 'claude-sonnet-5-6', source: 'auto' }), /`sonnet` delegates/)
})

test('every notice keeps the delegate pins and points at Core principle', () => {
  const out = notice({ from_model: 'claude-opus-5-5', to_model: 'claude-opus-5', source: 'resume' })
  assert.match(out, /Core principle/)
  assert.match(out, /Delegate pins/)
  assert.match(out, /restored when the session resumed/)
})

test('no notice when the model did not change or the input has no target model', () => {
  assert.equal(notice({ from_model: 'claude-opus-5-5', to_model: 'claude-opus-5-5', source: 'resume' }), '')
  assert.equal(notice({ from_model: 'claude-opus-5-5' }), '')
  assert.equal(notice(null), '')
})

test('as a process: prints the notice for valid input, prints nothing for garbage or in a session without /tech-lead, exits 0 each time', t => {
  const input = { hook_event_name: 'PostModelSwitch', from_model: 'claude-fable-5-2', to_model: 'claude-opus-5-5', source: 'auto' }
  const ok = run(JSON.stringify({ ...input, transcript_path: transcript(t) }))
  assert.equal(run(JSON.stringify({ ...input, transcript_path: transcript(t, 'other') })).stdout, '', 'a session without /tech-lead')
  assert.equal(run(JSON.stringify(input)).stdout, '', 'no transcript')
  assert.equal(ok.status, 0)
  assert.match(ok.stdout, /^\[tech-lead\] The session model changed/)
  for (const bad of ['', 'not json', '[]']) {
    const r = run(bad)
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  }
})

test('as a process: works from a path with a space and through a symlink', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl hook '))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'hooks')); fs.mkdirSync(path.join(dir, 'lib'))
  const copy = path.join(dir, 'hooks', 'model-switch.mjs')
  fs.copyFileSync(SCRIPT, copy)
  fs.copyFileSync(path.join(ROOT, 'scripts', 'lib', 'skill-used.mjs'), path.join(dir, 'lib', 'skill-used.mjs'))
  const link = path.join(dir, 'link.mjs')
  fs.symlinkSync(copy, link)
  const input = JSON.stringify({ from_model: 'claude-opus-5-5', to_model: 'claude-sonnet-5-5', source: 'command', transcript_path: transcript(t) })
  for (const p of [copy, link]) {
    const r = spawnSync(process.execPath, [p], { input, encoding: 'utf8' })
    assert.equal(r.status, 0)
    assert.match(r.stdout, /claude-opus-5-5 -> claude-sonnet-5-5/)
  }
})

test('hooks.json registers the hook, and the registered path exists in the plugin', () => {
  const [entry] = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks.PostModelSwitch
  assert.equal(entry.matcher, undefined, 'every model')
  assert.equal(entry.hooks[0].command, 'command -v node >/dev/null 2>&1 || exit 0; node "${CLAUDE_PLUGIN_ROOT}/scripts/hooks/model-switch.mjs"')
  assert.ok(fs.existsSync(SCRIPT))
})
