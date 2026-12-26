// tests/doctor/work-prune.test.mjs
// The check `worktrees`: git worktree prune takes every dead record at once, so it is offered only when none of them holds
// anything. Each case has a record beside it that holds nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beside, makeRepo, plainGit } from './fixture.mjs'
import { cloned, clonedPlain, commitIn, look, losesNothing, names, next, one, save, worktree } from './work-fixture.mjs'
import { treeOfIndex } from '../../scripts/lib/doctor/checks/work-index.mjs'

const recordOf = (r, name) => path.join(r.dir, '.git/worktrees', name)
const stage = (r, dir, file = 'staged.txt') => { fs.writeFileSync(path.join(dir, file), 'only staged\n'); r.git('-C', dir, 'add', file) }
const isPruned = (r, name) => new RegExp(`Removing worktrees/${name}:`).test(plainGit(r.dir, ['worktree', 'prune', '-n', '-v']).stderr)
// A dead record that holds nothing, and one called `gone` in which make(r, dir, record) left something.
function twoDead(t, make, args = ['--detach']) {
  const r = clonedPlain(t).away()
  fs.rmSync(worktree(r, 'empty', 2), { recursive: true })
  const dir = worktree(r, 'gone', 2, { args })
  make(r, dir, recordOf(r, 'gone')); fs.rmSync(dir, { recursive: true })
  return r
}

const HELD = {
  'a commit on a detached HEAD': ['commits', (r, dir) => commitIn(r, dir, { 'x.js': 'x\n' })],
  'a staged file': ['staged files', (r, dir) => stage(r, dir)],
  'a staged file, on a branch without a commit': ['staged files', (r, dir) => { r.git('-C', dir, 'checkout', '-q', '--orphan', 'new'); r.git('-C', dir, 'rm', '-rfq', '.'); stage(r, dir) }],
  'an index that cannot be read': ['staged files', (r, dir, record) => fs.writeFileSync(path.join(record, 'index'), 'no index')],
  'a ref of its own': ['commits', (r, dir, record) => {
    commitIn(r, dir, { 'x.js': 'x\n' }); r.git('-C', dir, 'update-ref', 'refs/worktree/deep/rescue', 'HEAD')
    r.git('-C', dir, 'checkout', '-q', '--detach', 'main'); fs.rmSync(path.join(record, 'logs'), { recursive: true })
  }],
  'a commit, a staged file and a submodule': ['commits, staged files, submodule \'kit\'', (r, dir, record) => {
    commitIn(r, dir, { 'x.js': 'x\n' }); stage(r, dir); fs.mkdirSync(path.join(record, 'modules/kit'), { recursive: true }); fs.writeFileSync(path.join(record, 'modules/kit/HEAD'), 'ref: refs/heads/main\n')
  }],
}

test('worktrees: a dead record that holds something keeps the command away, and says what it may be', async t => {
  for (const [what, [kinds, make]] of Object.entries(HELD)) {
    await t.test(what, async t => {
      const r = twoDead(t, make)
      assert.ok(isPruned(r, 'gone'), 'git would take it away')
      const f = await one(t, r, 'worktrees'), { command, text } = next(f)
      assert.equal(command, undefined); assert.match(f.text, /^2 worktree records point to folders that are gone/)
      assert.ok(f.text.endsWith(`; 1 of them may still hold work that is nowhere else: '${beside(r, 'gone')}' (${kinds})`), f.text)
      assert.match(text, /; else first .*, because git worktree prune removes all of them$/); assert.match(text, /'worktrees\/gone/)
    })
  }
})

test('worktrees: a commit that a branch or a tag has, and an index like the commit, keep nothing away', async t => {
  const FINE = {
    'on a branch': (r, dir) => { commitIn(r, dir, { 'x.js': 'x\n' }); r.git('branch', 'kept', r.git('-C', dir, 'rev-parse', 'HEAD')) },
    'on a tag': (r, dir) => { commitIn(r, dir, { 'x.js': 'x\n' }); r.git('tag', 'kept', r.git('-C', dir, 'rev-parse', 'HEAD')) },
    'no index': (r, dir, record) => fs.rmSync(path.join(record, 'index')),
  }
  for (const [what, make] of Object.entries(FINE)) {
    await t.test(what, async t => { const r = twoDead(t, make), f = await one(t, r, 'worktrees'); assert.match(next(f).command, /worktree prune$/); losesNothing(r, f); assert.equal(fs.existsSync(recordOf(r, 'gone')), false) })
  }
})

test('worktrees: a record that the list of git leaves out is looked at too', async t => {
  const without = (r, dir, record) => fs.rmSync(path.join(record, 'gitdir'))
  const held = twoDead(t, (r, dir, record) => { stage(r, dir); without(r, dir, record) })
  assert.ok(!held.git('worktree', 'list').includes('gone')); assert.ok(isPruned(held, 'gone'))
  const f = await one(t, held, 'worktrees')
  assert.equal(next(f).command, undefined); assert.match(f.text, /1 worktree record names no folder: 'worktrees\/gone'; 1 of them may still hold work that is nowhere else: 'worktrees\/gone' \(staged files\)$/)
  const empty = await one(t, twoDead(t, without), 'worktrees')
  assert.equal(empty.count, 2); assert.match(next(empty).command, /worktree prune$/)
  // Alone, too.
  const r = clonedPlain(t).away(), dir = worktree(r, 'gone', 2); stage(r, dir); without(r, dir, recordOf(r, 'gone')); fs.rmSync(dir, { recursive: true })
  assert.equal(next(await one(t, r, 'worktrees')).command, undefined)
})

test('worktrees: a second record of a folder that is there', async t => {
  const r = clonedPlain(t).away(), live = worktree(r, 'live', 2)
  fs.rmSync(worktree(r, 'empty', 2), { recursive: true }); assert.match(next(await one(t, r, 'worktrees')).command, /prune$/)
  fs.cpSync(recordOf(r, 'live'), recordOf(r, 'again'), { recursive: true })
  assert.ok(isPruned(r, 'live') || isPruned(r, 'again'))
  const { findings: [f] } = await look(t, r, 'worktrees')
  assert.equal(next(f).command, undefined); assert.match(f.text, /\(the place of a worktree that is there\)/); assert.ok(fs.existsSync(live))
})

test('worktrees: each record that may hold work is counted, named and can be looked at', async t => {
  const r = cloned(t).away(), oids = []
  for (const name of ['one', 'two']) { const dir = worktree(r, name, 2, { args: ['--detach'] }); commitIn(r, dir, { [`${name}.js`]: 'x\n' }); oids.push(r.git('-C', dir, 'rev-parse', 'HEAD')); fs.rmSync(dir, { recursive: true }) }
  const dir = worktree(r, 'three', 2); stage(r, dir); fs.rmSync(dir, { recursive: true })
  const f = await one(t, r, 'worktrees'), { text } = next(f)
  assert.match(f.text, /; 3 of them may still hold work that is nowhere else: .*one' \(commits\), .*three' \(staged files\) and .*two' \(commits\)$/)
  const [, folders, log, staged] = text.match(/in the git folder look at (.+?): (git --git-dir=<folder> log -g HEAD --).*?(git --git-dir=<folder> diff --cached --name-status)/) ?? assert.fail(text)
  assert.equal(folders, "'worktrees/one', 'worktrees/three' and 'worktrees/two'")
  const run = (command, folder) => spawnSync('/bin/sh', ['-c', `cd '${r.dir}/.git' && ${command.replace('<folder>', `'worktrees/${folder}'`)}`], { encoding: 'utf8' }).stdout
  assert.ok(run(log, 'one').includes(oids[0])); assert.ok(run(log, 'two').includes(oids[1])); assert.equal(run(staged, 'three'), 'A\tstaged.txt\n')
})

test('worktrees: a record of a folder that was taken over is not to be deleted before somebody looked', async t => {
  const r = cloned(t).away(), dir = worktree(r, 'taken', 2)
  stage(r, dir); fs.rmSync(dir, { recursive: true }); r.git('init', '-q', dir)
  const f = await one(t, r, 'worktrees')
  names(f, dir); assert.match(f.text, /; it may still hold work that is nowhere else: staged files$/)
  assert.match(next(f).text, /^first in the git folder look at 'worktrees\/taken': .*; git worktree prune leaves these records: when nothing in them is needed, delete them by hand/)
})

test('worktrees: every disk that is not connected is named', async t => {
  const r = cloned(t).away()
  for (const name of ['a', 'b']) { fs.rmSync(worktree(r, name, 2), { recursive: true }); fs.writeFileSync(path.join(recordOf(r, name), 'gitdir'), `/Volumes/no such disk ${name}/w/.git\n`) }
  fs.rmSync(worktree(r, 'gone', 2), { recursive: true })
  assert.match(next(await one(t, r, 'worktrees')).text, /connect the disks 'no such disk a' and 'no such disk b', because/)
})

test('worktrees: more things to do first than there is room for', async t => {
  const r = cloned(t).away(), long = '-with-a-long-name'.repeat(5)
  for (const name of ['a', 'b', 'c', 'gone']) {
    const dir = worktree(r, name + long, 2, { args: ['--detach'] }), record = recordOf(r, name + long)
    if (name === 'gone') HELD['a commit, a staged file and a submodule'][1](r, dir, record); else fs.writeFileSync(path.join(record, 'gitdir'), `/Volumes/no such ${name}${long}/w/.git\n`)
    fs.rmSync(dir, { recursive: true })
  }
  const live = worktree(r, `live${long}`, 2); fs.writeFileSync(path.join(recordOf(r, `live${long}`), 'gitdir'), `${live}/.git \n`)
  const f = await one(t, r, 'worktrees')
  assert.equal(next(f).command, undefined); assert.match(next(f).text, /^do not run git worktree prune yet: first connect the disks /)
})

// macOS has no such names on its disk.
test('worktrees: a record whose own name is no valid text: such a repository is not scanned', { skip: process.platform !== 'linux' }, async t => {
  const r = twoDead(t, () => {}); r.shell("mv .git/worktrees/gone \"$(printf '.git/worktrees/g\\377')\"")
  await assert.rejects(look(t, r, 'worktrees'), /cannot be read/)
})

test('the tree for which an index stands, in every form of an index', t => {
  for (const format of ['sha1', 'sha256']) {
    const r = makeRepo(t, { commit: false }), index = path.join(r.dir, '.git/index'), idBytes = format === 'sha1' ? 20 : 32
    fs.rmSync(path.join(r.dir, '.git'), { recursive: true }); r.git('init', '-q', '-b', 'main', `--object-format=${format}`)
    save(r, 5, { 'a.txt': 'a\n', 'deep/er/b.txt': 'b\n', [`${'long-'.repeat(20)}/TREE\u0001.txt`]: 'c\n', 'deep/c.txt': 'c\n' })
    const tree = () => treeOfIndex(fs.readFileSync(index), idBytes), head = r.git('rev-parse', 'HEAD^{tree}')
    for (const how of [['--index-version', '2'], ['--skip-worktree', 'deep/c.txt'], ['--index-version', '4'], ['--index-version', '3']]) {
      r.git('update-index', ...how); r.git('read-tree', 'HEAD')
      assert.equal(tree(), head, `${format} ${how.join(' ')}`)
    }
    r.git('update-index', '--split-index'); assert.equal(tree(), null, 'a part of it is in another file')
    r.git('update-index', '--no-split-index'); r.git('read-tree', 'HEAD'); assert.equal(tree(), head)
    r.write('new.txt', 'x'); r.git('add', 'new.txt'); assert.equal(tree(), null)
    r.git('rm', '-rfq', '--cached', '.'); assert.equal(tree(), '')
    const whole = fs.readFileSync(index)
    for (const bytes of [Buffer.alloc(0), whole.subarray(0, 9), Buffer.from('DIRC\0\0\0\x02\0\0\0\x05'), Buffer.concat([Buffer.from('DIRC\0\0\0\x09'), whole.subarray(8)])]) assert.equal(treeOfIndex(bytes, idBytes), null)
  }
})
