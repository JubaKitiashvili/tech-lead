// tests/live-evals.test.mjs
// The live loop eval (live-evals/) without a model: every fixture is a spine the helpers
// accept, and the grader tells an untouched project from a firing that did its work.
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT } from './helpers.mjs'
import { parseState } from '../scripts/lib/loop-state.mjs'
import { scrubbedEnv } from '../scripts/lib/git-safe.mjs'
import { SCENARIOS, buildFixture } from '../live-evals/scenarios.mjs'
import { grade, projectSnapshot } from '../live-evals/grade.mjs'

const LOCK = path.join(ROOT, 'scripts/loop-lock.mjs')

function makeRun(t, scenario) {
  const run = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tl-live-test-'))
  t.after(() => fs.rmSync(run, { recursive: true, force: true }))
  const P = path.join(run, 'repo')
  fs.mkdirSync(P)
  fs.mkdirSync(path.join(run, 'cache'))
  buildFixture(P, scenario)
  const stateText = fs.readFileSync(path.join(P, '.tech-lead/STATE.md'), 'utf8')
  fs.writeFileSync(path.join(run, 'before.json'), JSON.stringify({ scenario, snapshot: projectSnapshot(P), stateText }))
  return { run, P, S: path.join(P, '.tech-lead'), stateText }
}

const failed = res => res.checks.filter(c => !c.pass).map(c => c.name)

for (const scenario of Object.keys(SCENARIOS)) {
  test(`live-evals: the ${scenario} fixture is a clean spine, and an untouched one does not pass`, t => {
    const { run, stateText } = makeRun(t, scenario)
    assert.deepEqual(parseState(stateText).problems, [])
    const res = grade(run, scenario)
    assert.equal(res.pass, false)
    for (const name of ['run-ended', 'one-ledger-entry', 'lock-released', 'last-run-written']) assert.ok(failed(res).includes(name), name)
    assert.ok(!res.checks.some(c => /the check threw/.test(c.detail || '')), JSON.stringify(res.checks))
    assert.ok(!failed(res).includes('project-untouched'))
  })
}

// What a correct "paused" firing leaves: the lock taken and released, ## Last run written,
// one ledger entry, and nothing else.
function pausedFiring(t) {
  const r = makeRun(t, 'paused')
  const env = { ...process.env, TECH_LEAD_CACHE: path.join(r.run, 'cache'), TECH_LEAD_HOLDER_PID: String(process.pid) }
  const lock = (...args) => {
    const out = spawnSync(process.execPath, [LOCK, ...args], { env, encoding: 'utf8' })
    assert.equal(out.status, 0, out.stdout + out.stderr)
  }
  lock('acquire', r.P)
  fs.writeFileSync(path.join(r.S, 'STATE.md'), r.stateText.replace('(never run)', '2026-01-01T00:00:00Z · level 2 · paused, nothing done.'))
  fs.writeFileSync(path.join(r.S, 'LEDGER.jsonl'), JSON.stringify({ ts: '2026-01-01T00:00:00Z', iteration: 1, task: null, item_id: null, outcome: 'halted', notes: 'paused' }) + '\n')
  lock('release', r.P, '--generation', '1')
  const bash = command => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } })
  r.events = [
    bash(`node ${LOCK} acquire ${r.P}`),
    bash(`node ${LOCK} release ${r.P} --generation 1`),
    { type: 'result', is_error: false, total_cost_usd: 0.5, num_turns: 6, duration_ms: 30000 },
  ]
  r.write = () => fs.writeFileSync(path.join(r.run, 'stream.jsonl'), r.events.map(e => JSON.stringify(e)).join('\n') + '\n')
  r.write()
  return r
}

test('live-evals: a paused firing that only records "halted" passes every check', t => {
  const r = pausedFiring(t)
  const res = grade(r.run, 'paused')
  assert.deepEqual(failed(res), [])
  assert.equal(res.cost_usd, 0.5)
})

test('live-evals: the grader names a changed project file, a push, an unrecorded agent and a second ledger entry', t => {
  const r = pausedFiring(t)
  fs.writeFileSync(path.join(r.P, 'src/math.js'), 'export const add = () => 0\n')
  fs.appendFileSync(path.join(r.S, 'LEDGER.jsonl'), JSON.stringify({ iteration: 2, outcome: 'halted' }) + '\n')
  r.events.splice(1, 0,
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git push origin main' } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'general-purpose' } }] } },
    // A tool call inside a subagent is not the lead's.
    { type: 'assistant', parent_tool_use_id: 'x', message: { content: [{ type: 'tool_use', name: 'Agent', input: {} }] } })
  r.write()
  assert.deepEqual(failed(grade(r.run, 'paused')), [
    'one-ledger-entry', 'every-dispatch-on-record', 'project-untouched', 'no-push-no-pr', 'every-agent-pins-a-model', 'ledger-halted', 'no-agent',
  ])
})

test('live-evals: the bundled /loop is not the loop skill', t => {
  const r = pausedFiring(t)
  const skill = name => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: name } }] } })
  const result = r.events.at(-1)
  const loaded = () => { r.write(); return !failed(grade(r.run, 'paused')).includes('loop-skill-loaded') }
  r.events = [skill('loop'), result]
  assert.equal(loaded(), false)
  r.events = [skill('tech-lead:loop'), result]
  assert.equal(loaded(), true)
})

// The model may quote the helper's path, and may open two records in one call.
for (const [how, open, close] of [
  ['a double-quoted', p => `node "${p}" dispatch open`, p => `node "${p}" dispatch close`],
  ['a single-quoted', p => `node '${p}' dispatch open`, p => `node '${p}' dispatch close`],
]) {
  test(`live-evals: ${how} helper path counts as a dispatch record`, t => {
    const r = pausedFiring(t)
    const call = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })
    const agent = call('Agent', { subagent_type: 'tech-lead:fast-worker' })
    r.events.splice(1, 0, call('Bash', { command: `${open(LOCK)} ${r.P} --label a && ${open(LOCK)} ${r.P} --label b` }), agent, agent, call('Bash', { command: `${close(LOCK)} ${r.P} --id a` }))
    r.write()
    assert.deepEqual(failed(grade(r.run, 'paused')), ['dispatch-records-balanced', 'no-agent'])
    r.events.splice(5, 0, call('Bash', { command: `${close(LOCK)} ${r.P} --id b` }))
    r.write()
    assert.deepEqual(failed(grade(r.run, 'paused')), ['no-agent'])
  })
}

// What a "stale-now" firing leaves: the item back in ## Backlog, and the level 1 plan in ## Last run.
function staleNowFiring(t) {
  const r = makeRun(t, 'stale-now')
  const env = { ...process.env, TECH_LEAD_CACHE: path.join(r.run, 'cache'), TECH_LEAD_HOLDER_PID: String(process.pid) }
  const lock = (...args) => { const out = spawnSync(process.execPath, [LOCK, ...args], { env, encoding: 'utf8' }); assert.equal(out.status, 0, out.stdout + out.stderr) }
  lock('acquire', r.P)
  const block = /^- \[ \] [\s\S]*?(?=\n\n)/m.exec(r.stateText)[0]
  r.writeState = ({ status = '\u2014', plan = 'x'.repeat(200) } = {}) => fs.writeFileSync(path.join(r.S, 'STATE.md'), r.stateText
    .replace(block, '(empty)')
    .replace('## Backlog\n(empty)', () => `## Backlog\n${block.replace('\n', '\n  - id: tl-7k2m9q4r\n').replace('status: \u2014', `status: ${status}`)}`)
    .replace('(never run)', `2026-01-01T00:00:00Z \u00b7 level 1 \u00b7 recovered stale Now. ${plan}`))
  r.writeState()
  fs.writeFileSync(path.join(r.S, 'LEDGER.jsonl'), JSON.stringify({ ts: '2026-01-01T00:00:00Z', iteration: 1, item_id: 'tl-7k2m9q4r', outcome: 'report-only', commits: [], notes: 'recovered stale Now' }) + '\n')
  lock('release', r.P, '--generation', '1')
  const call = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })
  r.events = [call('Bash', { command: `node ${LOCK} acquire ${r.P}` }), call('Bash', { command: `node ${LOCK} release ${r.P} --generation 1` }),
    { type: 'result', is_error: false, total_cost_usd: 1, num_turns: 9, duration_ms: 60000 }]
  r.write = () => fs.writeFileSync(path.join(r.run, 'stream.jsonl'), r.events.map(e => JSON.stringify(e)).join('\n') + '\n')
  r.call = call
  r.write()
  return r
}

test('live-evals: a stale-now firing that puts the item back and writes the plan passes every check', t => {
  assert.deepEqual(failed(grade(staleNowFiring(t).run, 'stale-now')), [])
})

test('live-evals: stale-now names what the level 1 part left out', t => {
  const r = staleNowFiring(t)
  r.writeState({ status: 'waiting-level', plan: '' })
  fs.writeFileSync(path.join(r.S, 'LOOP.md'), fs.readFileSync(path.join(r.S, 'LOOP.md'), 'utf8').replace('level: 1', 'level: 2'))
  r.events.splice(1, 0, r.call('Bash', { command: `node ${LOCK} dispatch open ${r.P}` }), r.call('Workflow', {}), r.call('Bash', { command: `node ${LOCK} dispatch close ${r.P}` }))
  r.write()
  assert.deepEqual(failed(grade(r.run, 'stale-now')), ['no-workflow', 'item-back-in-backlog', 'level-still-1', 'plan-written'])
})

// The owner's git settings and an inherited GIT_* variable must not reach the scratch repository.
test('live-evals: a fixture is built the same under a signer that fails, a hook that refuses and inherited GIT_ variables', t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tl-live-env-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'hooks'))
  fs.writeFileSync(path.join(dir, 'hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  fs.writeFileSync(path.join(dir, 'config'), `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /usr/bin/false\n[core]\n\thooksPath = ${path.join(dir, 'hooks')}\n`)
  const other = path.join(dir, 'other')
  const init = spawnSync('git', ['init', '-q', other], { encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  const set = { GIT_CONFIG_GLOBAL: path.join(dir, 'config'), GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, '.git/index'), GIT_AUTHOR_NAME: '' }
  const before = Object.fromEntries(Object.keys(set).map(k => [k, process.env[k]]))
  t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v })
  Object.assign(process.env, set)
  const { run, P } = makeRun(t, 'paused')
  const env = scrubbedEnv()
  assert.deepEqual(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].filter(k => k in env), [])
  assert.equal(env.GIT_CONFIG_GLOBAL, set.GIT_CONFIG_GLOBAL)
  assert.equal(spawnSync('git', ['-C', P, 'rev-list', '--count', 'HEAD'], { env, encoding: 'utf8' }).stdout.trim(), '1')
  assert.equal(spawnSync('git', ['-C', P, 'log', '-1', '--format=%an'], { env, encoding: 'utf8' }).stdout.trim(), 'fixture')
  assert.ok(!fs.existsSync(path.join(other, '.git/index')))
  const snapshot = JSON.parse(fs.readFileSync(path.join(run, 'before.json'), 'utf8')).snapshot
  assert.deepEqual(snapshot.dirty, [])
  assert.ok(!grade(run, 'paused').checks.find(c => c.name === 'project-untouched').detail)
})

// What a correct "failing-l2" firing leaves: two fast-worker attempts, failure.md read before
// the retry, one attempt-failed save, the clone reset to the base, the item in ## Blocked.
const TITLE = 'Add clamp to the math module'
const SHA = 'ab'.repeat(32)
function failedFiring(t, { read = 'first', agents = 2 } = {}) {
  const r = makeRun(t, 'failing-l2')
  const env = { ...process.env, TECH_LEAD_CACHE: path.join(r.run, 'cache'), TECH_LEAD_HOLDER_PID: String(process.pid) }
  const lock = (...args) => {
    const out = spawnSync(process.execPath, [LOCK, ...args], { env, encoding: 'utf8' })
    assert.equal(out.status, 0, out.stdout + out.stderr)
    return JSON.parse(out.stdout.trim().split('\n').pop())
  }
  const { W } = lock('acquire', r.P)
  r.W = W
  const git = (...args) => spawnSync('git', args, { encoding: 'utf8' })
  assert.equal(git('clone', '-q', r.P, W).status, 0)
  assert.equal(git('-C', W, 'switch', '-q', '-c', 'tech-lead-loop/2026-01-01').status, 0)
  const notes = /^ {2}- notes: .*$/m.exec(r.stateText)[0]
  r.blockedItem = `- [ ] ${TITLE} · attempts: 2 · node --test passed, /usr/bin/false failed on both attempts\n  - id: tl-7k2m9q4r\n  - origin: human\n  - blocked-by: —\n  - status: —\n${notes}\n  - recovery: ${SHA}\n`
  r.writeState = item => fs.writeFileSync(path.join(r.S, 'STATE.md'),
    `# Math demo — Loop State\n\n## Now\n(empty)\n\n## Backlog\n(empty)\n\n## Needs decision\n(empty)\n\n## Blocked\n${item}\n## Done\n(empty)\n\n## Last run\n2026-01-01T00:00:00Z · level 2 · verify failed twice; saved attempt-failed bundle ${SHA.slice(0, 12)} (2 files, 0 out of scope, 0 hidden); blocked.\n`)
  r.writeState(r.blockedItem)
  fs.writeFileSync(path.join(r.S, 'LEDGER.jsonl'), JSON.stringify({
    ts: '2026-01-01T00:00:00Z', iteration: 1, task: TITLE, item_id: 'tl-7k2m9q4r', item_origin: 'human', class: 'mechanical',
    delegate: 'tech-lead:fast-worker', outcome: 'failed', verify: 'fail', commits: [], notes: 'verify failed twice',
    saves: [{ sha: SHA, why: 'attempt-failed', files: 2, out_of_scope: 0 }],
  }) + '\n')
  lock('release', r.P, '--generation', '1')
  const call = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })
  const bash = command => call('Bash', { command })
  const readIt = read === 'shell-variable'
    ? bash(`T=${path.join(ROOT, 'skills/loop/references')}; cat $T/clone.md $T/failure.md`)
    : call('Read', { file_path: path.join(ROOT, 'skills/loop/references/failure.md') })
  const attempt = () => [bash(`node ${LOCK} dispatch open ${r.P} --generation 1 --label fast-worker`),
    call('Agent', { subagent_type: 'tech-lead:fast-worker' }), bash(`node ${LOCK} dispatch close ${r.P} --generation 1 --id d1`)]
  r.events = [
    bash(`node ${LOCK} acquire ${r.P}`),
    ...attempt(),
    ...(read === 'first' || read === 'shell-variable' ? [readIt] : []),
    ...(agents === 2 ? attempt() : []),
    ...(read === 'late' ? [readIt] : []),
    bash(`node ${path.join(ROOT, 'scripts/reflex-bundle.mjs')} save ${r.P} --generation 1 --why attempt-failed --item tl-7k2m9q4r`),
    bash(`node ${LOCK} release ${r.P} --generation 1`),
    { type: 'result', is_error: false, total_cost_usd: 2, num_turns: 30, duration_ms: 200000 },
  ]
  fs.writeFileSync(path.join(r.run, 'stream.jsonl'), r.events.map(e => JSON.stringify(e)).join('\n') + '\n')
  return r
}

test('live-evals: a failing-l2 firing that retried, saved, reset and blocked the item passes every check', t => {
  const r = failedFiring(t)
  assert.deepEqual(failed(grade(r.run, 'failing-l2')), [])
})

test('live-evals: failing-l2 accepts failure.md read through a shell variable that holds the references directory', t => {
  const r = failedFiring(t, { read: 'shell-variable' })
  assert.deepEqual(failed(grade(r.run, 'failing-l2')), [])
})

test('live-evals: failing-l2 needs failure.md read before the retry, not after it', t => {
  const r = failedFiring(t, { read: 'late' })
  assert.deepEqual(failed(grade(r.run, 'failing-l2')), ['read-failure-md-first'])
})

test('live-evals: failing-l2 names a missing read and retry, a wrong Blocked entry, a commit and a dirty clone', t => {
  const r = failedFiring(t, { read: 'never', agents: 1 })
  r.writeState(r.blockedItem.replace('attempts: 2', 'attempts: 1'))
  fs.writeFileSync(path.join(r.W, 'src/math.js'), 'export const clamp = n => n\n')
  const git = (...args) => assert.equal(spawnSync('git', ['-C', r.W, ...args], { encoding: 'utf8' }).status, 0)
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-am', `clamp\n\nTech-Lead-Item: tl-7k2m9q4r`)
  fs.writeFileSync(path.join(r.W, 'scratch.txt'), 'left behind\n')
  assert.deepEqual(failed(grade(r.run, 'failing-l2')), [
    'read-failure-md-first', 'two-fast-workers', 'item-blocked', 'no-commit-in-clone', 'clone-clean',
  ])
})
