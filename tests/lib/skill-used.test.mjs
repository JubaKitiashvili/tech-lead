// tests/lib/skill-used.test.mjs
// skill-used.mjs: which transcripts show that /tech-lead was started in the session.
import test from 'node:test'
import assert from 'node:assert/strict'
import { leadRuns, leadUsed } from '../../scripts/lib/skill-used.mjs'
import { transcript } from '../hooks/transcript-fixture.mjs'

test('the command and the Skill call count, plain or with the plugin name', async t => {
  for (const kind of ['command', 'qualified', 'tool', 'tool-qualified', 'tool-retried']) assert.equal(await leadUsed(transcript(t, kind)), true, kind)
})

test('a mention, a sub-skill, a tool result, a refused Skill call and quoted arguments do not count; no file is false', async t => {
  for (const kind of ['other', 'refused', 'quoted', 'empty']) assert.equal(await leadUsed(transcript(t, kind)), false, kind)
  for (const file of ['/nonexistent.jsonl', '', null, undefined, 7, '/']) assert.equal(await leadUsed(file), false, String(file))
})

test('leadRuns: the run ids the transcript names, and null where /tech-lead was not started', async t => {
  const ids = ['20261224T100000Z-00aa', '20261224T110000Z-00bb']
  assert.deepEqual([...await leadRuns(transcript(t, 'command', ids))], ids)
  assert.deepEqual([...await leadRuns(transcript(t, 'tool'))], [])
  for (const file of [transcript(t, 'other', ids), '/nonexistent.jsonl', null]) assert.equal(await leadRuns(file), null)
})
