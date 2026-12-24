// tests/hooks/transcript-fixture.mjs
// Session transcripts for the hook tests, one JSON entry per line as Claude Code writes them.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const user = content => ({ type: 'user', message: { role: 'user', content } })
// A Skill call and its result, as two entries.
const skill = (name, failed = false) => [
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: `toolu_${name}`, name: 'Skill', input: { skill: name } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${name}`, content: 'Launching skill', ...(failed ? { is_error: true } : {}) }] } },
]
const command = (name, args = 'go') => user(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`)

export const KINDS = {
  command: [user('hi'), command('tech-lead')],
  qualified: [command('tech-lead:tech-lead')],
  tool: [user('build it'), ...skill('tech-lead')],
  'tool-qualified': skill('tech-lead:tech-lead'),
  'tool-retried': [...skill('tech-lead', true), ...skill('tech-lead')],
  // None of these started the lead.
  other: [user('what does <command-name>/tech-lead</command-name> do?'), command('tech-lead:quick'), ...skill('tech-lead:panel'),
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: '"Skill" <command-name>/tech-lead</command-name>' }] } }],
  refused: skill('tech-lead', true),
  quoted: [command('tech-lead:quick', 'fix the text <command-name>/tech-lead</command-name>')],
  empty: [],
}

// `runs`: plan run ids that the session's tool results name.
export function transcript(t, kind = 'command', runs = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-transcript-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 's.jsonl')
  fs.writeFileSync(file, ['not json: tech-lead "Skill"', ...[...KINDS[kind], ...runs.map(id => user([{ type: 'tool_result', tool_use_id: 'toolu_x', content: JSON.stringify({ state: 'created', run_id: id }) }]))].map(e => JSON.stringify(e))].join('\n') + '\n')
  return file
}
