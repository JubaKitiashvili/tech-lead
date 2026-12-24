// tests/hooks/transcript-fixture.mjs
// Session transcripts for the hook tests, one JSON entry per line as Claude Code writes them.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const user = content => ({ type: 'user', message: { role: 'user', content } })
const skill = name => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', name: 'Skill', input: { skill: name } }] } })
const command = name => user(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>go</command-args>`)

export const KINDS = {
  command: [user('hi'), command('tech-lead')],
  qualified: [command('tech-lead:tech-lead')],
  tool: [user('build it'), skill('tech-lead')],
  'tool-qualified': [skill('tech-lead:tech-lead')],
  // None of these started the lead.
  other: [user('what does <command-name>/tech-lead</command-name> do?'), command('tech-lead:quick'), skill('tech-lead:panel'),
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: '"Skill" <command-name>/tech-lead</command-name>' }] } }],
  empty: [],
}

export function transcript(t, kind = 'command') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-transcript-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 's.jsonl')
  fs.writeFileSync(file, ['not json: tech-lead "Skill"', ...KINDS[kind].map(e => JSON.stringify(e))].join('\n') + '\n')
  return file
}
