#!/usr/bin/env node
// scripts/hooks/resume.mjs
// SessionStart hook (matcher: compact|resume), registered in hooks/hooks.json. It speaks only in
// a session where /tech-lead was started (scripts/lib/skill-used.mjs); it is not in the skill's
// frontmatter, because those hooks do not come back when a session is resumed. After a compaction
// the lead has only a summary of the run, and after a resume the run may be days old. If the
// project has an unfinished plan file (scripts/plan-graph.mjs) of this session, this prints a
// short notice that Claude Code adds to the lead's context: where the plan is, how far it got, and
// the command that restores it. The plan file is the record; the summary is not.
//
// One session owns a run: the plan's `session_id` is the session that changed it last, and
// another session's plan is not announced. A plan that names no session (from before 1.1.0) is.
//
// The project is the first of these with such a plan: the git top level of cwd (when cwd
// is in a working tree), cwd itself, then each ancestor of cwd, at most MAX_UP levels up and
// never the home directory or the filesystem root or above them. A plan can sit at a workspace
// folder holding several repositories, so a session started in one of them finds it. A
// candidate the CLI refuses (a folder below a repository's top level is not-toplevel) is
// skipped; after one whose plans cannot be read, only a plan that names this session counts, since
// the unreadable one may be the run meant. Every child has a timeout and the whole search a deadline (BUDGET_MS).
//
// stdin: the hook input JSON (cwd, transcript_path, session_id). stdout: the notice, or nothing
// when no candidate has such a plan, or anything fails. Always exits 0: a hook that fails here must never get in
// the way of the session.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { leadUsed } from '../lib/skill-used.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(HERE, '..', 'plan-graph.mjs')

const MAX_UP = 6
const BUDGET_MS = 20000

const toplevel = (cwd, timeout) => {
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout })
  return r.status === 0 ? r.stdout.trim() : null
}

// The folders to try, in order, without repeats (see the header).
const candidates = (cwd, top, home) => {
  const out = [top, cwd]
  const stops = new Set([home, path.parse(cwd).root].filter(Boolean).map(p => path.resolve(p)))
  let dir = cwd
  for (let i = 0; i < MAX_UP; i++) {
    const up = path.dirname(dir)
    if (up === dir || stops.has(up)) break
    out.push(up)
    dir = up
  }
  return [...new Set(out.filter(Boolean))]
}

// This session's open run of the project for cwd, as `plan-graph.mjs status` reports it; null when
// none. `status` itself prefers the plan of the session in CLAUDE_CODE_SESSION_ID.
export const openRun = (cwd, session, env = process.env) => {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null
  const deadline = Date.now() + BUDGET_MS
  const left = cap => Math.min(cap, deadline - Date.now())
  const top = toplevel(cwd, left(5000))
  let unread = false
  for (const P of candidates(path.resolve(cwd), top, env.HOME || os.homedir())) {
    const timeout = left(10000)
    if (timeout <= 0) return null
    const r = spawnSync(process.execPath, [CLI, 'status', P], { encoding: 'utf8', timeout, env: { ...env, CLAUDE_CODE_SESSION_ID: session || '' } })
    let out
    try { out = JSON.parse(r.stdout) } catch { out = null }
    if (out && out.state === 'ok' && out.finished === false) {
      if (out.session_id ? out.session_id === session : !unread) return { P, ...out }
    } else if (!out || (out.state === 'error' && out.error !== 'not-toplevel')) {
      unread = true
    }
  }
  return null
}

const one = s => String(s).replace(/\s+/g, ' ').trim().slice(0, 200)

export const notice = run => {
  if (!run) return ''
  const c = run.counts || {}
  const left = (run.tasks || []).filter(t => t.status !== 'done' && t.status !== 'skipped')
  const lines = [
    `[tech-lead] This project has an unfinished /tech-lead plan: "${one(run.goal)}" (run ${run.run_id}).`,
    `Progress: ${c.done ?? 0} of ${run.total} done, ${c.running ?? 0} running, ${c.failed ?? 0} failed, ${c.pending ?? 0} pending.`,
  ]
  if (left.length) lines.push(`Not finished: ${left.slice(0, 12).map(t => `${t.id} (${t.status})`).join(', ')}${left.length > 12 ? ', …' : ''}.`)
  lines.push(
    'The plan file is the record of this run; the conversation summary is not. Before you dispatch or mark anything, restore it:',
    `node "${CLI}" status "${run.P}" --run ${run.run_id}`,
    `Pass --run ${run.run_id} to every later plan-graph command of this run too.`,
    'A task marked running may have finished or died since: check its result before you mark it.',
  )
  return lines.join('\n')
}

const main = async () => {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let input
  try { input = JSON.parse(raw) } catch { return }
  if (!input || !await leadUsed(input.transcript_path)) return
  const text = notice(openRun(input.cwd, typeof input.session_id === 'string' ? input.session_id : ''))
  if (text) process.stdout.write(text + '\n')
}

const isScript = () => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (isScript()) main().catch(() => {}).finally(() => { process.exitCode = 0 })
