#!/usr/bin/env node
// scripts/hooks/model-switch.mjs
// PostModelSwitch hook, registered in hooks/hooks.json. It speaks only in a session where
// /tech-lead was started (scripts/lib/skill-used.mjs); it is not in the skill's frontmatter,
// because those hooks do not come back when a session is resumed. Claude Code delivers this script's stdout to the lead with its next
// request, so the lead learns that the session model changed: without it a fallback (for
// example Opus 5.6 to Opus 4.8 after a flagged request) is invisible to the model, and the lead
// keeps applying the rules of a model it no longer runs on.
//
// stdin: the hook input JSON (from_model, to_model, source, transcript_path). stdout: one short notice, or
// nothing when the input cannot be read or the model did not change. Always exits 0: a hook
// that fails here must never get in the way of the session.

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { leadUsed } from '../lib/skill-used.mjs'

const family = id => {
  const m = /(fable|mythos|opus|sonnet|haiku)/i.exec(String(id || ''))
  return m ? m[1].toLowerCase() : null
}

const HOW = {
  command: 'the user switched it',
  picker: 'the user switched it',
  sdk: 'the client switched it',
  auto: 'Claude Code switched it by itself: a fallback, or a setting such as opusplan',
  resume: 'restored when the session resumed',
}

export const notice = input => {
  const from = input && input.from_model
  const to = input && input.to_model
  if (!to || from === to) return ''
  const how = HOW[input.source] || 'source unknown'
  const lines = [
    `[tech-lead] The session model changed: ${from || 'unknown'} -> ${to} (${how}).`,
    'You are the lead on the new model now. Before the next dispatch, re-read "Core principle" in the tech-lead skill and apply the row for this session model. Delegate pins (model and effort on every Agent and agent() call) stay as they are.',
    // Which model reads which thinking changes with every release, so the line is true for any pair.
    'The earlier turns\' thinking may not be readable from here; rely on what is written in the plan and in the messages.',
  ]
  const [a, b] = [family(from), family(to)]
  if (a === 'fable' && b && b !== 'fable') {
    lines.push('The Fable rules no longer apply to you: the lead is not on Fable.')
  } else if (b === 'fable' && a !== 'fable') {
    lines.push('The Fable rules apply from now on: Fable decides, Opus writes, and no delegate runs on Fable.')
  }
  if (b === 'sonnet' || b === 'haiku') {
    lines.push('This model is below the tier the lead role is written for. Tell the user, and keep judgment calls for a fresh-context Opus seat (deep-reasoner) or for the user.')
  }
  if (input.source === 'auto') {
    lines.push('Tell the user about the switch in your next message, in one line.')
    // An alias on a delegate follows the lead's version within the same family.
    if (b === 'opus') lines.push('`opus` delegates run on this Opus version too. If it is older than the one before, ask the user to return with `/model` before a panel, a high-stakes review or another Opus delegate.')
    if (b === 'sonnet' && a === 'sonnet') lines.push('`sonnet` delegates, `fast-worker` included, run on this Sonnet version too.')
  }
  return lines.join('\n')
}

const main = async () => {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let input
  try { input = JSON.parse(raw) } catch { return }
  const text = notice(input)
  if (text && await leadUsed(input.transcript_path)) process.stdout.write(text + '\n')
}

// Run only as a script, not when a test imports notice(). realpath on both sides: the plugin
// may sit under a path with spaces or behind a symlink.
const isScript = () => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (isScript()) main().catch(() => {}).finally(() => { process.exitCode = 0 })
