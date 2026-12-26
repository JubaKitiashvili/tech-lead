// tests/doctor/next.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { made, noLeak, token } from './config-fixture.mjs'
import { fakeHome, makeRepo } from './fixture.mjs'
import { sha256Hex } from '../../scripts/lib/canonical.mjs'
import { finding, FIXES } from '../../scripts/lib/doctor/finding.mjs'
import { openRepo } from '../../scripts/lib/doctor/git-read.mjs'
import { nextFor } from '../../scripts/lib/doctor/next.mjs'
import { openState } from '../../scripts/lib/doctor/state.mjs'

// fix, kind and skill with quickReady, the same without it, words that must be in the text
const EDIT = ['edit'], LEAD = ['tech-lead', 'tech-lead'], OWNER = ['owner']
const ROWS = [
  ['drop-rule', EDIT, EDIT, /\.claude\/settings\.local\.json.*revoke/],
  ['ignore-file', EDIT, EDIT, /\.gitignore/],
  ['prune-worktrees', EDIT, EDIT, /worktree/],
  ['pin', ['quick', 'tech-lead:quick'], EDIT, /exact version or commit/],
  ['key-in-code', LEAD, LEAD, /revoke.*stakes high/],
  ['workflow', LEAD, LEAD, /stakes high/],
  ['table-security', LEAD, LEAD, /stakes high/],
  ['package', LEAD, LEAD, /stakes high/],
  ['review', ['skill', 'security-review'], ['skill', 'security-review'], /\/security-review/],
  ['revoke', OWNER, OWNER, /revoke/],
  ['github-setting', OWNER, OWNER, /GitHub/],
  ['keep-work', OWNER, OWNER, /push/],
]

test('nextFor: every row, both columns, from a finding read back from the state', async t => {
  const { env } = fakeHome(t), repo = await openRepo(makeRepo(t).dir, { env })
  const store = openState(repo, { env }), wt = repo.worktrees[0].id, target = { wt, name: 'files' }
  assert.deepEqual(ROWS.map(([fix]) => fix).sort(), [...FIXES].sort())
  store.saveTarget('x', target, ROWS.map(([fix]) => finding({
    check: 'x', group: 'security', rule: fix, path: '.claude/settings.local.json', target, evidence: ['abcdef0123456789'], count: 1, text: 't', fix, cls: 'convenient', fixFacts: { rules: '3, 7' },
  })))
  const saved = new Map(store.list().map(f => [f.fix, f]))
  for (const [fix, ready, otherwise, words] of ROWS) {
    const f = saved.get(fix)
    for (const [quickReady, [kind, skill]] of [[true, ready], [false, otherwise]]) {
      const next = nextFor(f.fix, { ...f.fixFacts, path: f.path }, { quickReady })
      assert.deepEqual([next.kind, next.skill], [kind, skill], fix)
      assert.match(next.text, words)
      assert.doesNotMatch(next.text, /undefined|null|\{/)
    }
  }
  assert.match(nextFor('drop-rule', { path: 'a.json', rules: '3, 7' }, {}).text, /rules? 3, 7 .*a\.json/)
})

test('nextFor works without any fact, and refuses a fix it does not know', () => {
  for (const fix of FIXES) {
    for (const facts of [undefined, {}, { path: '' }]) assert.doesNotMatch(nextFor(fix, facts).text, /undefined|null| {2}|\bin \W/, fix)
  }
  for (const fix of ['other', '', undefined, 'constructor']) assert.throws(() => nextFor(fix, {}, {}), TypeError)
})

test('steps of the check replace the general sentence, but never who acts', () => {
  assert.deepEqual(nextFor('package', { steps: 'update web-kit to 2.0.0, a new major version' }, {}), {
    kind: 'tech-lead', skill: 'tech-lead', text: 'update web-kit to 2.0.0, a new major version: /tech-lead, stakes high',
  })
  assert.deepEqual(nextFor('keep-work', { steps: 'push branch feat/a' }, { quickReady: true }), { kind: 'owner', text: 'push branch feat/a' })
})

test('a command is given only when a shell would run exactly what is written', () => {
  const command = text => nextFor('github-setting', { command: text }, {}).command
  for (const good of ['git remote set-url origin https://github.com/me/app.git', "git worktree remove '/Users/me/my work (old)'", 'git push -u origin feat/a']) assert.equal(command(good), good)
  for (const bad of ['git push origin a;reboot', 'git push origin $(reboot)', 'git push `x`', 'a && b', 'a | b', 'a > b', 'a\nb', "git push 'a' b'", 'git push "a$(b)"', 'ls *', 'ls ~root', 'a # b', '', 3, 'git push <secret 40 chars lower>']) {
    assert.equal(command(bad), undefined, String(bad))
  }
})

test('finding: a command that cleaning would change is left out, rules and steps are never cut', () => {
  const made = fixFacts => finding({ check: 'x', group: 'work', rule: 'r', target: { wt: null, name: 'x' }, evidence: ['abcdef0123456789'], count: 1, text: 't', fix: 'keep-work', cls: 'convenient', fixFacts }).fixFacts
  const good = { command: "git worktree remove '/Users/me/my work'", steps: 'remove it', rules: '3, 7' }
  assert.deepEqual(made(good), good)
  // Two spaces, a character nobody sees, a commit id, one that is too long.
  for (const name of ['a  b', 'a\u200bb', 'a\nb', sha256Hex('x').slice(0, 40), 'long/'.repeat(200)]) assert.deepEqual(made({ ...good, command: `git worktree remove '${name}'` }), { steps: good.steps, rules: good.rules }, name)
  for (const facts of [{ steps: 'step '.repeat(200) }, { rules: '3, '.repeat(400) }]) assert.throws(() => made(facts), TypeError)
  const long = `${'step '.repeat(60)}end`
  assert.equal(made({ steps: long }).steps, long)
})

test('a file of the owner outside the repository is an edit, whatever quick could do in the repository', () => {
  for (const path of ['~/.claude.json', '/opt/claude/.claude.json', '~/.claude/settings.json']) assert.equal(nextFor('pin', { path }, { quickReady: true }).kind, 'edit', path)
  assert.match(nextFor('pin', { path: '~/.claude.json' }, { quickReady: true }).text, /^after your yes, pin it .* in ~\/\.claude\.json$/)
  for (const path of ['.mcp.json', 'a/~/.mcp.json', '']) assert.equal(nextFor('pin', { path }, { quickReady: true }).kind, 'quick', path)
})

test('the path of a file on this computer is shown as it is, and a secret in one is not', () => {
  const step = path => {
    const f = finding({ check: 'x', group: 'security', rule: 'r', path, target: { wt: null, name: 'x' }, evidence: ['abcdef0123456789'], count: 1, text: 't', fix: 'pin', cls: 'convenient' })
    return nextFor(f.fix, { path: f.path }).text
  }
  const id = [8, 4, 4, 4, 12].map((n, i) => made(n, `id ${i}`, '0123456789abcdef')).join('-')
  for (const folder of [`~/Library/Application Support/tool/profiles/${id}/home`, '/Users/sam2/Work2026/K8sTools/v2Beta7x', '~/.config/claude-work-2']) assert.ok(step(`${folder}/.claude.json`).endsWith(` in ${folder}/.claude.json`), folder)
  for (const root of ['~/', '/Users/sam/', 'docs/']) {
    const value = token(), text = step(`${root}tools/${value}/.claude.json`)
    assert.ok(text.includes(`${root}tools/<secret `) && text.endsWith('/.claude.json'), text)
    noLeak(value, text)
  }
  // Length and mixed letters alone say nothing, in the project neither.
  for (const name of [id, made(40, 'path'), 'AcmeThing.WebProject.Release.v2.1.Settings-Prod2x']) assert.ok(step(`docs/${name}/.mcp.json`).endsWith(` in docs/${name}/.mcp.json`), name)
  for (const root of ['~/x/', 'docs/']) noLeak('hunter2x9', step(`${root}db_password=hunter2x9/.claude.json`))
})
