#!/usr/bin/env node
// scripts/hooks/agent-pin.mjs
// PreToolUse hook on Agent, registered by the tech-lead skill's frontmatter once the skill has
// been invoked in a session. It refuses an Agent call that would inherit the session's model:
// one with no `model`, for an agent type whose definition pins none. On a Fable session such a
// call runs a helper at the lead's price, and the written rule alone did not stop it
// (evals/README.md, 2026-11-23).
//
// A GATE: the refusal costs the lead one retry, and its reason says
// what to send. It refuses only what it is sure of:
//   - the lead's own calls (a call inside a subagent carries agent_id and is left alone);
//   - the built-in types that take the session's model: general-purpose (also the default when
//     subagent_type is missing), Explore, Plan and claude. A plugin's or the user's own agent
//     type may pin a model in its definition, which the hook cannot see, so it passes; so does
//     a fork, which ignores `model`.
//   - CLAUDE_CODE_SUBAGENT_MODEL, when set to anything but Fable, already gives general-purpose
//     and claude a model of their own, so they pass; Explore and Plan are still refused.
//   - with CLAUDE_CODE_SUBAGENT_MODEL_FORCE on, the lead cannot pass a model at all, so nothing
//     is refused: the retry the reason asks for could not succeed.
// It cannot see an organization's model allowlist: a model blocked there falls back to the
// session's, whether it came from the call or from the variable.
//
// stdin: the hook input JSON (tool_name, tool_input, agent_id). stdout: the deny decision, or
// nothing. Always exits 0, and prints nothing on input it cannot read: a hook that fails here
// must never get in the way of the session.

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

export const INHERITING = Object.freeze(['general-purpose', 'Explore', 'Plan', 'claude'])

export const REASON = [
  '[tech-lead] This Agent call has no `model`, so nobody chose its model: the session would, and on a Fable session that is an expensive one.',
  'Send it again with `model` and `effort`: `sonnet` for running commands or reading files, `haiku` for a lookup, `opus` for work that needs judgment. Never `fable`.',
  '`tech-lead:` agents need no `model`, their files pin it; to run commands, use `subagent_type: "tech-lead:fast-worker"`.',
].join(' ')

// The reason to refuse this call, or null to let it through.
export const refusal = (input, env = process.env) => {
  if (!input || input.tool_name !== 'Agent' || input.agent_id) return null
  const ti = input.tool_input
  if (!ti || typeof ti !== 'object') return null
  if (typeof ti.model === 'string' && ti.model.trim()) return null
  const type = ti.subagent_type == null || ti.subagent_type === '' ? 'general-purpose' : ti.subagent_type
  if (/^(1|true|yes|on)$/i.test(String(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE || '').trim())) return null
  const preset = String(env.CLAUDE_CODE_SUBAGENT_MODEL || '').trim()
  if (preset && !/fable|mythos|best|inherit/i.test(preset) && ['general-purpose', 'claude'].includes(type)) return null
  return INHERITING.includes(type) ? REASON : null
}

const main = async () => {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let input
  try { input = JSON.parse(raw) } catch { return }
  const reason = refusal(input)
  if (!reason) return
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }) + '\n')
}

// Run only as a script, not when a test imports refusal(). realpath on both sides: the plugin
// may sit under a path with spaces or behind a symlink.
const isScript = () => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (isScript()) main().catch(() => {}).finally(() => { process.exitCode = 0 })
