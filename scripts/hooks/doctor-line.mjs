#!/usr/bin/env node
// scripts/hooks/doctor-line.mjs
// The doctor's reminder at the start of a session: at most one line for the owner, never for Claude. The line comes from
// what earlier scans saved (scripts/lib/doctor/remind.mjs). When the last look at all projects is a day old, this starts
// the next one in the background and does not wait for it.
//
// As a SessionStart hook (hooks/hooks.json): the hook input JSON on stdin; stdout {"systemMessage": line}, or nothing.
// With --chat <folder>, from hooks/register.js: stdout is the line itself. An Orca chat hides what a hook says, so there the
// hook says nothing and does not count the line as said; it only starts the look. In any other session that a program
// started (`claude -p`, the Agent SDK) nobody reads the line, so there the hook does nothing at all.
//
// TECH_LEAD_DOCTOR=off switches both off; in an eval, EVAL_TECH_LEAD_DOCTOR=off. Always exits 0 and is silent about its own
// failures: a reminder must never get in the way of a session.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DOCTOR = fileURLToPath(new URL('../doctor.mjs', import.meta.url))

function lookAtAll(dir, env) {
  // Output left open would hold the session until the look is over.
  spawn(process.execPath, [DOCTOR, 'refresh', '--dir', dir], { cwd: '/', env, detached: true, stdio: 'ignore' }).on('error', () => {}).unref()
}

async function main([flag, folder], env) {
  if (env.TECH_LEAD_DOCTOR === 'off' || env.EVAL_TECH_LEAD_DOCTOR === 'off' || env.CLAUDE_CODE_EVAL_CONFINED) return
  const isOrcaChat = Boolean(env.ORCA_STRUCTURED_SESSION)
  if (!isOrcaChat && env.CLAUDE_CODE_ENTRYPOINT?.startsWith('sdk')) return
  const now = Date.parse(env.TECH_LEAD_NOW ?? '') || Date.now(), isChat = flag === '--chat'
  const dir = isChat ? folder : JSON.parse(fs.readFileSync(0, 'utf8'))?.cwd
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return
  // Loaded only now, so that a Node.js that is too old for them is no error at the start of a session.
  const { REFRESH_MS, reminder } = await import('../lib/doctor/remind.mjs')
  if (!isChat && isOrcaChat) {
    const [{ nearby }, { openMachine }] = await Promise.all([import('../lib/doctor/git-read.mjs'), import('../lib/doctor/state.mjs')])
    const machine = openMachine({ env, now, repo: nearby(dir) }), at = machine.note('refresh')
    if (!machine.isOff() && (!at || now - Date.parse(at) >= REFRESH_MS)) lookAtAll(dir, env)
    return
  }
  const { line, isStale } = reminder(dir, { env, now })
  if (line) process.stdout.write(isChat ? `${line}\n` : `${JSON.stringify({ systemMessage: line })}\n`)
  if (isStale) lookAtAll(dir, env)
}

process.stdout.on('error', () => {})
try { await main(process.argv.slice(2), process.env) } catch { /* see above */ }
