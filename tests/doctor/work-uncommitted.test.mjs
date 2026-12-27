// tests/doctor/work-uncommitted.test.mjs
// The check `uncommitted`.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { beside, fakeHome } from './fixture.mjs'
import { branch, cloned, gitAt, lacks, look, names, next, none, one, save, touch } from './work-fixture.mjs'
import { noSlower } from './scan-fixture.mjs'
import { cleanPath } from '../../scripts/lib/doctor/secrets.mjs'

// ---------------------------------------------------------------- uncommitted

test('uncommitted: tracked files changed 7 days ago or more, and the clean twin', async t => {
  const r = cloned(t)
  await none(t, r, 'uncommitted')
  r.write('base.txt', 'changed\n'); touch(r, 'base.txt', 6)
  await none(t, r, 'uncommitted')
  touch(r, 'base.txt', 40)
  r.write('old.txt', 'also\n'); touch(r, 'old.txt', 12)
  r.write('new.txt', 'never added\n'); touch(r, 'new.txt', 50)
  const f = await one(t, r, 'uncommitted')
  assert.deepEqual([f.cls, f.path, f.target.wt], ['important', cleanPath(r.dir), null])
  names(f, 'base.txt', 'old.txt')
  assert.match(f.text, /2 changed files/); assert.match(f.text, /40 days/); assert.match(f.text, /12 days/); assert.match(f.text, /1 file was never added/)
  touch(r, 'base.txt', 200); touch(r, 'old.txt', 91)
  assert.equal((await one(t, r, 'uncommitted')).cls, 'convenient')
})

test('uncommitted: only untracked files, tool folders left out', async t => {
  const r = cloned(t)
  for (const file of ['node_modules/a/index.js', '.claude/settings.local.json', '.claude/worktrees/x/a.js', 'app/.codex/sessions/a.txt', '.agents/cache/x', 'coverage/index.html', 'deep/__pycache__/a.pyc', 'run.log', '.DS_Store', 'deep/.DS_Store']) { r.write(file, 'x'); touch(r, file, 40) }
  await none(t, r, 'uncommitted')
  fs.symlinkSync('/nowhere', path.join(r.dir, 'deep/node_modules')); touch(r, 'deep/node_modules', 40)
  const { findings, collapsed } = await look(t, r, 'uncommitted')
  assert.deepEqual([findings, collapsed.map(c => c.count)], [[], [11]])
  assert.match(collapsed[0].text, /^11 files that git does not know were left out, because tools write such files: in '\.DS_Store', '\.agents', '\.claude' and \d more$/)
  r.write('notes/idea.md', 'x'); touch(r, 'notes/idea.md', 6)
  await none(t, r, 'uncommitted')
  touch(r, 'notes/idea.md', 30)
  const f = await one(t, r, 'uncommitted')
  assert.equal(f.cls, 'convenient')
  names(f, 'notes/idea.md'); assert.match(f.text, /^1 file\b/); assert.match(f.text, /30 days/)
  // Skills, agents, prompts and commands are the owner's own work, and so is a folder named coverage further down.
  fs.rmSync(path.join(r.dir, 'notes'), { recursive: true })
  for (const file of ['.claude/skills/mine/SKILL.md', '.codex/prompts/x.md', '.agents/skills/a/SKILL.md', '.claude/commands/go.md', 'src/coverage/report.js']) {
    r.write(file, 'x'); touch(r, file, 30)
    names(await one(t, r, 'uncommitted'), file)
    fs.rmSync(path.join(r.dir, file))
  }
})

test('uncommitted: a .DS_Store that git tracks is no work, changed, staged or in conflict, and a file beside it still is', async t => {
  const r = cloned(t), files = ['.DS_Store', 'deep/.DS_Store', 'staged/.DS_Store', 'gone/.DS_Store']
  r.write('.DS_Store', 'one'); r.write('deep/.DS_Store', 'one'); r.commit('tracked')
  r.git('checkout', '-q', '-b', 'other'); r.write('.DS_Store', 'theirs'); r.commit('theirs'); r.git('checkout', '-q', 'main'); r.write('.DS_Store', 'ours'); r.commit('ours')
  for (const file of files.slice(1)) r.write(file, 'two')
  r.git('add', ...files.slice(2)); fs.rmSync(path.join(r.dir, files[3]))
  for (const file of [...files.slice(0, 3), '.git/index']) touch(r, file, 40)
  await none(t, r, 'uncommitted')
  r.git('reset', '-q'); r.git('checkout', '-q', '.'); fs.rmSync(path.join(r.dir, 'staged'), { recursive: true })
  assert.throws(() => r.git('merge', '-q', 'other'))
  for (const file of ['.DS_Store', '.git/index']) touch(r, file, 40)
  await none(t, r, 'uncommitted')
  for (const file of ['base.txt', 'my.DS_Store']) { r.write(file, 'mine\n'); touch(r, file, 30) }
  const f = await one(t, r, 'uncommitted')
  names(f, 'base.txt'); lacks(f, 'DS_Store'); assert.match(f.text, /1 changed file\b/); assert.match(f.text, /1 file was never added/); lacks(f, '40 days')
})

test('uncommitted: a file that only got another name', async t => {
  const r = cloned(t); touch(r, 'old.txt', 100)
  r.git('mv', 'old.txt', 'new.txt'); touch(r, '.git/index', 3)
  await none(t, r, 'uncommitted')
  touch(r, '.git/index', 20)
  const f = await one(t, r, 'uncommitted')
  names(f, 'new.txt'); assert.match(f.text, /changed 20 days ago/); lacks(f, '100')
  // A new file is no other name of one: its own date counts.
  const other = cloned(t); other.write('new.txt', 'new\n'); other.git('add', 'new.txt'); touch(other, 'new.txt', 100); touch(other, '.git/index', 3)
  assert.match((await one(t, other, 'uncommitted')).text, /changed 100 days ago/)
})

test('uncommitted: an edit that a rebase or a merge put aside', async t => {
  for (const [what, args] of [['rebase', ['-c', 'rebase.autostash=true', 'rebase', 'main']], ['merge', ['merge', '--autostash', 'main']]]) {
    await t.test(what, async t => {
      const r = branch(cloned(t), 'work', [[30, { 'old.txt': 'work\n' }]]); save(r, 29, { 'old.txt': 'main\n' })
      r.git('checkout', '-q', 'work'); r.write('base.txt', 'an edit\n'); assert.throws(() => r.git(...args))
      const file = ['rebase-merge/autostash', 'MERGE_AUTOSTASH'].find(name => fs.existsSync(path.join(r.dir, '.git', name)))
      touch(r, `.git/${file}`, 6); touch(r, 'old.txt', 1)
      await none(t, r, 'uncommitted')
      touch(r, `.git/${file}`, 12)
      const f = await one(t, r, 'uncommitted')
      assert.equal(f.cls, 'convenient'); assert.match(f.text, new RegExp(`is in the middle of a ${what}, with an edit put aside 12 days ago$`)); assert.match(next(f).text, new RegExp(`git ${what} --abort`))
    })
  }
})

test('uncommitted: deletions are no work, but a staged version whose file was deleted is', async t => {
  const r = cloned(t)
  fs.rmSync(path.join(r.dir, 'base.txt')); r.git('rm', '-q', 'old.txt'); touch(r, '.git/index', 20)
  await none(t, r, 'uncommitted')
  r.write('staged.txt', 'only in the index\n'); r.git('add', 'staged.txt'); fs.rmSync(path.join(r.dir, 'staged.txt'))
  // Its date is that of the object, for as long as that is a file of its own.
  const oid = r.git('rev-parse', ':staged.txt'), object = `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`
  touch(r, object, 15); touch(r, '.git/index', 1)
  const f = await one(t, r, 'uncommitted')
  names(f, 'staged.txt'); assert.match(f.text, /changed 15 days ago/)
  r.git('commit', '-q', '-m', 'x'); r.git('repack', '-adq'); r.git('reset', '-q', '--soft', 'HEAD~')
  assert.equal(fs.existsSync(path.join(r.dir, object)), false); touch(r, '.git/index', 20)
  assert.match((await one(t, r, 'uncommitted')).text, /changed 20 days ago/)
})

test('an LFS-style file with a new mtime is not uncommitted work; a file marked assume-unchanged is counted', async t => {
  const r = cloned(t, { 'big.bin': 'big\n', 'local.cfg': 'cfg\n', 'other.cfg': 'cfg\n', 'plain.txt': 'x\n', '.gitattributes': '*.bin filter=big\n' })
  // What the filter gives to git differs from the file, as with a pointer of LFS.
  r.git('config', 'filter.big.clean', 'tr a-z A-Z'); r.git('config', 'filter.big.smudge', 'tr A-Z a-z')
  r.git('add', '--renormalize', '.'); gitAt(r, 90, 'commit', '-qm', 'filtered')
  fs.writeFileSync(path.join(r.dir, 'big.bin'), 'big\n'); touch(r, 'big.bin', 20)
  r.git('update-index', '--assume-unchanged', 'local.cfg'); r.write('local.cfg', 'mine\n')
  r.git('update-index', '--skip-worktree', 'other.cfg', 'plain.txt'); r.write('other.cfg', 'mine\n'); fs.rmSync(path.join(r.dir, 'plain.txt'))
  const { findings, notChecked, collapsed } = await look(t, r, 'uncommitted')
  assert.deepEqual(findings, [])
  assert.deepEqual(notChecked.map(n => [n.reason, n.kind]), [['not-compared', 'needs-you']])
  assert.match(notChecked[0].text, /'big\.bin'/)
  assert.deepEqual(collapsed.map(c => c.count), [2], 'a file that a sparse checkout left out is not hidden work')
  assert.match(collapsed[0].text, /2 files are hidden from git status/)
})

test('uncommitted: a file that comes under a filter does not close what was found', async t => {
  const r = cloned(t), { env } = fakeHome(t)
  r.write('base.txt', 'changed\n'); touch(r, 'base.txt', 30)
  await one(t, r, 'uncommitted', { env })
  r.write('.git/info/attributes', '*.txt filter=big\n')
  const { findings, notChecked } = await look(t, r, 'uncommitted', { env })
  assert.equal(findings.length, 1); assert.ok(findings[0].lastSeen); assert.deepEqual(notChecked.map(n => n.reason), ['not-compared'])
})

test('uncommitted: every worktree is looked at, each on its own', async t => {
  const r = cloned(t), wt = beside(r, 'side'), { env } = fakeHome(t)
  r.git('worktree', 'add', '-q', wt, '-b', 'side')
  fs.writeFileSync(path.join(wt, 'old.txt'), 'side\n'); touch(r, '../side/old.txt', 30)
  const f = await one(t, r, 'uncommitted', { env })
  assert.equal(f.path, cleanPath(wt))
  // One that cannot be read does not cost the others, and its finding stays.
  r.write('base.txt', 'changed\n'); touch(r, 'base.txt', 30)
  fs.writeFileSync(path.join(r.dir, '.git/worktrees/side/index'), 'broken')
  const { findings, notChecked } = await look(t, r, 'uncommitted', { env })
  assert.deepEqual(findings.map(f => [f.path, Boolean(f.stale)]).sort(), [[cleanPath(r.dir), false], [cleanPath(wt), true]].sort())
  assert.equal(notChecked.length, 1); assert.match(notChecked[0].text, /side/)
  // A folder that is gone may be on a disk that is not connected: nothing to read, nothing to forget.
  fs.rmSync(wt, { recursive: true })
  const later = await look(t, r, 'uncommitted', { env })
  assert.deepEqual([later.findings.length, later.notChecked], [2, []])
})

test('uncommitted: a folder that is a repository of its own is named as not looked into, in every scan', async t => {
  const r = cloned(t), { env } = fakeHome(t)
  r.git('init', '-q', path.join(r.dir, 'inner')); r.git('-C', path.join(r.dir, 'inner'), 'commit', '-q', '--allow-empty', '-m', 'x')
  r.git('worktree', 'add', '-q', path.join(r.dir, 'linked'), '-b', 'linked')
  for (let i = 0; i < 2; i++) {
    const { findings, notChecked, collapsed } = await look(t, r, 'uncommitted', { env })
    assert.deepEqual([findings, notChecked, collapsed.map(c => c.count)], [[], [], [1]])
    assert.match(collapsed[0].text, /^'inner' is a repository of its own/); assert.doesNotMatch(collapsed[0].text, /linked/)
  }
})

test('uncommitted: a large folder is counted in time, and one with more files than are looked at is not called clean', { timeout: 60000 }, async t => {
  const r = cloned(t)
  fs.mkdirSync(path.join(r.dir, 'data/deep/er'), { recursive: true })
  for (let i = 0; i < 30000; i++) fs.closeSync(fs.openSync(path.join(r.dir, 'data/deep/er', `f${i}`), 'w'))
  touch(r, 'data/deep/er/f1', 60)
  const { env } = fakeHome(t)
  let f
  // Compared with the same folder when git leaves it out.
  await noSlower('', 'data/\n', async text => {
    r.write('.git/info/exclude', text)
    return text ? () => none(t, r, 'uncommitted', { env }) : async () => { f = await one(t, r, 'uncommitted', { env }) }
  }, { isWall: true })
  assert.match(f.text, /^30,000 files .* 29,999 more$/)
  assert.ok(f.evidence.length <= 200)
  // More than are looked at, and those that were young.
  fs.rmSync(path.join(r.dir, 'data/deep/er/f1'))
  for (let i = 30000; i < 40002; i++) fs.closeSync(fs.openSync(path.join(r.dir, 'data/deep/er', `f${i}`), 'w'))
  const { findings, notChecked } = await look(t, r, 'uncommitted', { now: Date.now() })
  assert.deepEqual([findings, notChecked.map(n => [n.reason, n.kind])], [[], [['too-many', 'needs-you']]])
  assert.match(notChecked[0].text, /40,001 files/)
})
