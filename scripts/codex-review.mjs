#!/usr/bin/env node
// One read-only Codex review, with a hard time limit (references/codex-review.md).
//   node codex-review.mjs --cwd <checkout> --brief <file> --out <file> [--limit-seconds 900]
// Prints the report. Exit: 0 report written, 1 the review failed, 2 bad call, 124 time limit, 127 no codex.
// The whole process group is ended, not only the process started here: the npm launcher of Codex
// can leave its worker behind. A command that Codex itself put in another group is not reached.
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const KILL_AFTER_MS = 3000
const done = (code, text) => { process.stderr.write(`codex-review: ${text}\n`); process.exit(code) }

const opts = { 'limit-seconds': '900' }
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i += 2) {
  const key = argv[i].replace(/^--/, '')
  if (!['cwd', 'brief', 'out', 'limit-seconds'].includes(key) || argv[i + 1] === undefined) done(2, `bad argument: ${argv[i]}`)
  opts[key] = argv[i + 1]
}
for (const key of ['cwd', 'brief', 'out']) if (!opts[key]) done(2, `--${key} is missing`)
const limit = Number(opts['limit-seconds'])
if (!(limit >= 1 && limit <= 7200)) done(2, 'the time limit must be 1 to 7200 seconds')
const cwd = path.resolve(opts.cwd)
const out = path.resolve(opts.out)
if (!existsSync(cwd) || !statSync(cwd).isDirectory()) done(2, `not a folder: ${cwd}`)
// Where Codex will start (see below): a temporary folder that is not itself inside a repository.
const inRepo = dir => existsSync(path.join(dir, '.git')) || (path.dirname(dir) !== dir && inRepo(path.dirname(dir)))
const temp = [os.tmpdir(), '/tmp'].filter(d => existsSync(d)).map(d => realpathSync(d)).find(d => !inRepo(d))
if (!temp) done(2, `the temporary folder is inside a repository: ${os.tmpdir()}`)
let brief
try { brief = readFileSync(opts.brief, 'utf8') } catch (e) { done(2, `cannot read the brief: ${e.message}`) }
if (!brief.trim()) done(2, 'the brief is empty')
// Taken for this run alone: an older report, or one of a second review, must not pass for this one.
// It is never deleted here; after a failure the next try takes a new path.
try { closeSync(openSync(out, 'wx')) } catch (e) {
  done(2, e.code === 'EEXIST' ? `the report file already exists: ${out}` : `cannot write the report file: ${e.message}`)
}

// The checkout holds the change under review, so it may not steer the reviewer. Codex takes AGENTS.md,
// .codex/ settings and skills from the folder it starts in: it starts in an empty one, and the brief
// says where the checkout is. Marking the checkout untrusted instead makes Codex refuse even
// `git diff` (codex-cli 0.180.0). The user's own settings and global AGENTS.md still count.
const empty = mkdtempSync(path.join(temp, 'codex-review-'))
process.on('exit', () => { try { rmdirSync(empty) } catch { /* not empty, or gone */ } })
brief = `The folder to review in is ${JSON.stringify(cwd)}.
Your own working directory is empty on purpose: run every command in that folder.

${brief}`

const group = process.platform !== 'win32'
// Nobody can approve anything here, so a command either runs in the read-only sandbox or fails.
// No `cwd` here: with a relative folder in PATH the checkout could then supply its own `codex`.
const child = spawn('codex', ['exec', '-s', 'read-only', '--skip-git-repo-check', '-c', 'approval_policy="never"', '-C', empty, '-o', out, '-'],
  { detached: group, stdio: ['pipe', 'ignore', 'pipe'] })
let tail = ''
child.stderr.on('data', d => { tail = (tail + d).slice(-1500) })
child.stdin.on('error', () => {}) // Codex ended before it read the brief: its exit code says why
child.stdin.end(brief)

const signal = s => { try { group ? process.kill(-child.pid, s) : child.kill(s) } catch { /* already gone */ } }
let ending = false
function end(code, text) {
  if (ending) return
  ending = true
  signal('SIGTERM')
  setTimeout(() => { signal('SIGKILL'); done(code, text) }, KILL_AFTER_MS)
}
const timer = setTimeout(() => end(124, `stopped after ${limit} seconds`), limit * 1000)
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => end(1, `stopped by ${s}`))

child.on('error', e => {
  clearTimeout(timer)
  done(e.code === 'ENOENT' ? 127 : 1, e.code === 'ENOENT' ? 'codex is not on PATH' : e.message)
})
child.on('exit', (code, sig) => {
  if (ending) return
  clearTimeout(timer)
  signal('SIGKILL') // a worker that outlived its launcher
  if (code !== 0) return done(1, `codex ended with ${sig ?? `exit code ${code}`}\n${tail}`)
  const report = existsSync(out) ? readFileSync(out, 'utf8') : ''
  if (!report.trim()) return done(1, `codex wrote no report\n${tail}`)
  process.stdout.write(report.endsWith('\n') ? report : `${report}\n`, () => process.exit(0))
})
