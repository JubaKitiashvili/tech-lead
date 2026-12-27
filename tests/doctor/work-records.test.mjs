// tests/doctor/work-records.test.mjs
// The check `worktrees`: records of worktrees whose folder is gone, and submodules, whose git folder lies in the record.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beside, fakeHome, script, tempDir } from './fixture.mjs'
import { cloned, clonedPlain, commitIn, gitAt, lacks, look, losesNothing, names, next, none, one, pushMain, rest, save, worktree } from './work-fixture.mjs'

const recordOf = (r, name) => path.join(r.dir, '.git/worktrees', name)
// A worktree whose folder is gone. make(r, dir, record) leaves something in its record.
function gone(r, name, make = () => {}, args = ['--detach'], place = undefined) {
  const dir = worktree(r, name, 2, { args, dir: place })
  make(r, dir, recordOf(r, name)); fs.rmSync(dir, { recursive: true })
}
const loose = (r, dir) => commitIn(r, dir, { 'x.js': 'x\n' })
const kit = (r, dir, record) => { fs.mkdirSync(path.join(record, 'modules/kit'), { recursive: true }); fs.writeFileSync(path.join(record, 'modules/kit/HEAD'), 'ref: refs/heads/main\n') }

test('worktrees: dead records in one line, and nothing is to be done or removed', async t => {
  const r = clonedPlain(t).away()
  for (const name of ['one', 'two']) gone(r, name, undefined, [])
  const f = await one(t, r, 'worktrees'), { command, text, kind } = next(f)
  assert.equal(f.text, "2 records of worktrees that are not there any more: 'worktrees/one' and 'worktrees/two'")
  assert.deepEqual([command, kind, f.cls], [undefined, 'owner', 'convenient']); assert.ok(!/worktree prune|remove/.test(text), text)
  assert.match(text, /^nothing has to be done: git clears such records by itself; this scan does not look at staged files, so whoever misses some looks into the folder worktrees\/ of the git folder, at best now; /)
  // With each kind of thing in it, and those that hold something first.
  gone(r, 'zero', (...at) => { loose(...at); kit(...at) })
  const g = await one(t, r, 'worktrees')
  assert.equal(g.text, "3 records of worktrees that are not there any more, 1 of which may hold work that is nowhere else: 'worktrees/zero' (commits, submodule 'kit'), 'worktrees/one' and 'worktrees/two'")
  assert.match(next(g).text, /^git clears such records by itself, at times soon, so whoever wants what is in them looks into the folder worktrees\/ of the git folder now, also for staged files, which this scan does not look at; /)
  assert.ok(![text, next(g).text].some(x => /month/.test(x)))
})

test('worktrees: what a dead record may hold', async t => {
  const KINDS = {
    'a commit on a detached HEAD': ['commits', loose],
    'a commit that only its log names': ['commits', (r, dir) => { loose(r, dir); r.git('-C', dir, 'checkout', '-q', '--detach', 'main') }],
    'an edit put aside': ['commits', (r, dir, record) => { fs.writeFileSync(path.join(dir, 'old.txt'), 'edit\n'); fs.writeFileSync(path.join(record, 'MERGE_AUTOSTASH'), `${r.git('-C', dir, 'stash', 'create')}\n`) }],
    'a commit that only ORIG_HEAD names': ['commits', (r, dir, record) => { loose(r, dir); r.git('-C', dir, 'reset', '-q', '--hard', 'main'); fs.rmSync(path.join(record, 'logs'), { recursive: true }) }],
    'a ref of its own': ['commits, refs of its own', (r, dir, record) => { loose(r, dir); r.git('-C', dir, 'update-ref', 'refs/worktree/deep/rescue', 'HEAD'); r.git('-C', dir, 'checkout', '-q', '--detach', 'main'); fs.rmSync(path.join(record, 'logs'), { recursive: true }) }],
    'a HEAD that cannot be read, where the list of git leaves the record out': ['commits', (r, dir, record) => { fs.writeFileSync(path.join(record, 'HEAD'), 'x\n'); fs.rmSync(path.join(record, 'gitdir')) }],
    'a submodule': ["submodule 'kit'", kit],
    'a commit that a branch has': [null, (r, dir) => { loose(r, dir); r.git('branch', 'kept', r.git('-C', dir, 'rev-parse', 'HEAD')) }],
    'a commit that a tag has': [null, (r, dir) => { loose(r, dir); r.git('tag', 'kept', r.git('-C', dir, 'rev-parse', 'HEAD')) }],
  }
  for (const [what, [kinds, make]] of Object.entries(KINDS)) {
    await t.test(what, async t => {
      const r = cloned(t).away(); gone(r, 'gone', make)
      assert.equal((await one(t, r, 'worktrees')).text, `1 record of worktrees that are not there any more${kinds ? ', which may hold work that is nowhere else' : ''}: 'worktrees/gone'${kinds ? ` (${kinds})` : ''}`)
    })
  }
})

test('worktrees: a dead record is another one when its folder or the commits in it are others', async t => {
  const r = cloned(t).away(), { env } = fakeHome(t), seen = [], detach = (r, dir) => r.git('-C', dir, 'checkout', '-q', '--detach', 'main')
  const only = text => (r, dir) => commitIn(r, dir, { 'x.js': text }), ref = text => (r, dir, record) => { only(text)(r, dir); r.git('-C', dir, 'update-ref', 'refs/worktree/x', 'HEAD'); detach(r, dir); fs.rmSync(path.join(record, 'logs'), { recursive: true }) }
  const aside = text => (r, dir, record) => { fs.writeFileSync(path.join(dir, 'old.txt'), text); fs.writeFileSync(path.join(record, 'MERGE_AUTOSTASH'), `${r.git('-C', dir, 'stash', 'create')}\n`) }
  for (const [folder, make] of [['one', only('1')], ['two', only('1')], ['one', only('2')], ['one', ref('1')], ['one', ref('2')], ['one', aside('1')], ['one', aside('2')]]) {
    fs.mkdirSync(beside(r, folder), { recursive: true }); gone(r, 'topic', make, ['--detach'], beside(r, `${folder}/topic`))
    const f = await one(t, r, 'worktrees', { env }); assert.match(f.text, /'worktrees\/topic' \(commits/)
    assert.deepEqual((await one(t, r, 'worktrees', { env })).evidence, f.evidence); seen.push(...f.evidence)
    fs.rmSync(recordOf(r, 'topic'), { recursive: true })
  }
  assert.equal(new Set(seen).size, 7)
})

test('worktrees: a dead record that the list of git leaves out, and one whose name the git folder of the main one has', async t => {
  const r = cloned(t).away()
  gone(r, 'gone', (r, dir, record) => { loose(r, dir); fs.rmSync(path.join(record, 'gitdir')) })
  assert.match((await one(t, r, 'worktrees')).text, /'worktrees\/gone' \(commits\)$/)
  const apart = cloned(t).away(), metadata = beside(apart, 'metadata/worktrees/topic'); fs.mkdirSync(path.dirname(metadata), { recursive: true })
  apart.git('init', '-q', '--separate-git-dir', metadata); apart.git('config', 'core.worktree', apart.dir)
  const dir = worktree(apart, 'side', 2, { args: ['--detach'] }); loose(apart, dir); fs.renameSync(path.join(metadata, 'worktrees/side'), path.join(metadata, 'worktrees/topic')); fs.rmSync(dir, { recursive: true })
  assert.match((await one(t, apart, 'worktrees')).text, /'worktrees\/topic' \(commits\)$/)
})

test('worktrees: many dead records with long names still fit', async t => {
  const r = cloned(t).away(), long = 'with-a-long-name-'.repeat(6)
  for (let i = 0; i < 6; i++) gone(r, `${i}-${long}`, i < 4 ? (r, dir, record) => { loose(r, dir); r.git('-C', dir, 'update-ref', 'refs/worktree/x', 'HEAD'); for (const x of ['a', 'b', 'c']) { fs.mkdirSync(path.join(record, 'modules', x + long), { recursive: true }); fs.writeFileSync(path.join(record, 'modules', x + long, 'HEAD'), 'x') } } : undefined)
  const f = await one(t, r, 'worktrees')
  assert.match(f.text, /^6 records .*, 4 of which may hold .* and 3 more$/); assert.equal(f.count, 6)
})

test('worktrees: a folder that was moved is found again', async t => {
  const r = cloned(t).away(), dir = worktree(r, 'here', 2), moved = `${dir}-moved`
  fs.writeFileSync(path.join(dir, 'staged.txt'), 'x\n'); r.git('-C', dir, 'add', '-A'); fs.renameSync(dir, moved)
  assert.match(next(await one(t, r, 'worktrees')).text, /; only if you moved the folder, run git worktree repair <new path>$/)
  r.shell(`git worktree repair '${moved}'`)
  await none(t, r, 'worktrees')
  assert.equal(r.git('-C', moved, 'status', '--porcelain'), 'A  staged.txt')
})

test('worktrees: a dead record that is locked, or on a disk that is not connected, is left alone', async t => {
  const r = cloned(t).away(), locked = worktree(r, 'locked', 2)
  r.git('worktree', 'lock', locked); fs.rmSync(locked, { recursive: true })
  gone(r, 'away'); fs.writeFileSync(path.join(recordOf(r, 'away'), 'gitdir'), '/Volumes/no such disk of ours/away/.git\n')
  await none(t, r, 'worktrees')
})

test('worktrees: a dead record of a folder that another repository took over', async t => {
  const r = cloned(t).away(); gone(r, 'taken', loose); r.git('init', '-q', beside(r, 'taken'))
  assert.match((await one(t, r, 'worktrees')).text, /'worktrees\/taken' \(commits\)$/)
})

// macOS has no such names on its disk.
test('worktrees: a record whose own name is no valid text: such a repository is not scanned', { skip: process.platform !== 'linux' }, async t => {
  const r = clonedPlain(t).away(); gone(r, 'gone'); r.shell("mv .git/worktrees/gone \"$(printf '.git/worktrees/g\\377')\"")
  await assert.rejects(look(t, r, 'worktrees'), /cannot be read/)
})

test('worktrees: the command does not run in a folder from which git finds another repository', async t => {
  const r = clonedPlain(t).away(), other = beside(r, 'other'), apart = beside(r, 'apart'), here = worktree(r, 'here', 2), left = worktree(r, 'left', 31)
  r.git('init', '-q', '--separate-git-dir', apart); rest(r, left)
  r.git('init', '-q', other); fs.mkdirSync(path.join(other, 'work')); r.git('config', 'core.worktree', path.join(other, 'work'))
  const f = await one(t, r, 'worktrees', { dir: here })
  assert.equal(next(f).command, `git -C '${apart}' worktree remove '${left}'`)
  r.shell(next(f).command); assert.equal(fs.existsSync(path.join(apart, 'worktrees/left')), false)
})

// ---------------------------------------------------------------- submodules

// A repository whose left-over worktree has a submodule of each of these names, with a commit that is only there.
// 'kit/inner' after 'kit' is a submodule of kit. -> {r, dir, made: [{away, oid}]}, away: the remote of the submodule
const FILE = ['-c', 'protocol.file.allow=always']
function withSubmodules(t, all) {
  const r = clonedPlain(t), made = [], awayOf = name => beside(r, `${name.replaceAll('/', '-')}.git`), outer = name => all.find(x => name.startsWith(`${x}/`))
  // What `submodule add` leaves in a commit, without the clone that it makes here.
  const link = (dir, name, as) => {
    fs.appendFileSync(path.join(dir, '.gitmodules'), `[submodule "${as}"]\n\tpath = ${as}\n\turl = ${awayOf(name)}\n`)
    r.git('-C', dir, 'add', '.gitmodules'); r.git('-C', dir, 'update-index', '--add', '--cacheinfo', `160000,${r.git('-C', awayOf(name), 'rev-parse', 'main')},${as}`)
  }
  for (const name of all.toReversed()) {
    const from = beside(r, 'from'); fs.rmSync(from, { recursive: true, force: true }); r.git('init', '-q', '-b', 'main', from)
    for (const inner of all.filter(x => outer(x) === name)) link(from, inner, inner.slice(name.length + 1))
    r.git('-C', from, 'commit', '-q', '--allow-empty', '-m', name); r.git('clone', '-q', '--bare', from, awayOf(name))
  }
  for (const name of all.filter(x => !outer(x))) link(r.dir, name, name)
  gitAt(r, 60, 'commit', '-qm', 'submodules'); pushMain(r); r.away()
  const dir = worktree(r, 'side', 31); r.git('-C', dir, ...FILE, 'submodule', '--quiet', 'update', '--init', '--recursive')
  for (const name of all) r.git('-C', path.join(dir, name), 'commit', '-q', '--allow-empty', '-m', 'only here')
  // The commit of a submodule changes what stands around it, up to the worktree itself.
  for (const name of [...all.filter(x => outer(x)).map(outer), '']) { r.git('-C', path.join(dir, name), 'add', '-u'); gitAt(r, 40, '-C', path.join(dir, name), 'commit', '-qm', 'kit') }
  for (const name of all) made.push({ away: awayOf(name), oid: r.git('-C', path.join(dir, name), 'rev-parse', 'HEAD') })
  r.git('update-ref', 'refs/remotes/origin/side', 'side'); rest(r, dir)
  return { r, dir, made }
}
// Does what the step says, word for word, up to what takes the worktree away.
function follow(r, step) {
  const [, first, second, rest] = step.match(/in the git folder run (git --git-dir=\S+ --work-tree=\. branch .+? HEAD), then (git --git-dir=\S+ --work-tree=\. push origin (?:rescue|<new name>))(.*)/) ?? assert.fail(step)
  const named = [...rest.split('; ')[0].matchAll(/'([^']+)'/g)].map(m => m[1]), below = () => fs.globSync('worktrees/*/modules/**/HEAD', { cwd: path.join(r.dir, '.git') }).filter(file => !file.includes('/logs/') && !file.includes('/refs/')).map(path.dirname)
  if (first.includes('<folder>') && !named.length) assert.match(rest, /for each (?:folder with a )?HEAD below worktrees\/\*\/modules/)
  const folders = !first.includes('<folder>') ? [null] : named.length ? named : below()
  folders.forEach((folder, i) => { for (const command of [first, second]) r.shell(`cd '${r.dir}/.git' && ${command.replace('<folder>', `'${folder}'`).replace('<new name>', `rescue-${i}`)}`) })
}
const saved = (r, made) => { for (const { away, oid } of made) assert.match(r.git('-C', away, 'for-each-ref', '--format=%(objectname) %(refname)'), new RegExp(`${oid} refs/heads/rescue`)) }

test('worktrees: the step for the submodules of one that is left over saves their commits', async t => {
  for (const all of [['vendor/kit'], ['libs/deep/kit'], ['kit', 'kit/inner'], ['vendor/a', 'vendor/b']]) {
    await t.test(all.join(' and '), async t => {
      const { r, dir, made } = withSubmodules(t, all), refs = r.git('for-each-ref'), f = await one(t, r, 'worktrees')
      names(f, all[0]); assert.match(next(f).text, /look at changes in the submodule/)
      follow(r, next(f).text); saved(r, made); assert.equal(r.git('for-each-ref'), refs, 'nothing landed in the project itself')
      assert.throws(() => r.git('worktree', 'remove', dir), /containing submodules cannot be/)
      assert.equal(next(f).command, undefined); if (all.length === 1) onlyByForce(r, dir, f)
    })
  }
})

test('worktrees: a commit that only the log of a submodule names is named by the step', async t => {
  const { r, dir, made: [{ oid }] } = withSubmodules(t, ['vendor/kit'])
  const kit = path.join(dir, 'vendor/kit')
  r.git('-C', kit, 'checkout', '-q', '--detach', 'HEAD~1'); r.git('-C', kit, 'branch', '-q', '-f', 'main', 'HEAD')
  // One that was never checked out there.
  const other = r.git('-C', kit, 'commit-tree', 'HEAD^{tree}', '-m', 'other'); r.git('-C', kit, 'branch', 'other', other); r.git('-C', kit, 'branch', '-q', '-f', 'other', 'HEAD')
  r.git('-C', dir, 'add', '-u'); gitAt(r, 40, '-C', dir, 'commit', '-qm', 'back'); r.git('update-ref', 'refs/remotes/origin/side', 'side'); rest(r, dir)
  const { text } = next(await one(t, r, 'worktrees')), [command] = text.match(/git --git-dir=\S+ --work-tree=\. log -g --all/) ?? assert.fail(text)
  // Without the working folder, which is gone, git would stop.
  const out = spawnSync('/bin/sh', ['-c', `cd '${r.dir}/.git' && ${command.replace('<folder>', 'worktrees/side/modules/vendor/kit')} --format=%H`], { encoding: 'utf8' })
  for (const lost of [oid, other]) assert.ok(out.stdout.split('\n').includes(lost), `${command}: ${out.stderr}`)
})

test('worktrees: more submodules than can be named, and one without a git folder', async t => {
  const r = clonedPlain(t).away(); worktree(r, 'side', 31)
  const modules = path.join(recordOf(r, 'side'), 'modules'), step = async () => next(await one(t, r, 'worktrees')).text
  fs.mkdirSync(path.join(modules, 'vendor/kit'), { recursive: true })
  fs.chmodSync(modules, 0); assert.match((await one(t, r, 'worktrees')).text, /submodule 'modules'/); fs.chmodSync(modules, 0o755)
  assert.match(await step(), /look at what is in 'worktrees\/side\/modules' of the git folder/)
  // One that cannot be looked into may hold another.
  fs.writeFileSync(path.join(modules, 'vendor/kit/HEAD'), 'ref: refs/heads/main\n'); fs.mkdirSync(path.join(modules, 'closed'), { mode: 0 })
  assert.match(await step(), /for each folder with a HEAD below worktrees\/\*\/modules; /)
  fs.rmdirSync(path.join(modules, 'closed')); assert.match(await step(), /, for 'worktrees\/side\/modules\/vendor\/kit'; /)
  for (let i = 0; i < 40; i++) { fs.mkdirSync(path.join(modules, `vendor/kit-${i}`)); fs.writeFileSync(path.join(modules, `vendor/kit-${i}/HEAD`), 'ref: refs/heads/main\n') }
  assert.match(await step(), /for each folder with a HEAD below worktrees\/\*\/modules; /)
})

// git takes a worktree with a submodule only with --force, and the step says so.
function onlyByForce(r, dir, f) {
  assert.equal(next(f).command, undefined)
  assert.throws(() => r.git('worktree', 'remove', dir), /containing submodules cannot be/)
  assert.match(next(f).text, /with git worktree remove --force \(git asks for it when there is a submodule\)/)
  r.git('worktree', 'remove', '--force', dir)
}
// main gets a submodule vendor/kit, of which nothing is here yet. -> the repository that it comes from
function linkKit(r) {
  const inner = beside(r, 'inner')
  r.git('init', '-q', '-b', 'main', inner); r.git('-C', inner, 'commit', '-q', '--allow-empty', '-m', 'inner')
  r.git('update-index', '--add', '--cacheinfo', `160000,${r.git('-C', inner, 'rev-parse', 'HEAD')},vendor/kit`); gitAt(r, 60, 'commit', '-qm', 'kit'); pushMain(r)
  return inner
}
test('worktrees: git refuses to remove one with a submodule, wherever the git folder of that is', async t => {
  const linked = t => { const r = clonedPlain(t), inner = linkKit(r); return { r: r.away(), dir: worktree(r, 'left', 31), inner } }
  await t.test('in the worktree itself', async t => {
    const { r, dir, inner } = linked(t)
    r.git('clone', '-q', inner, path.join(dir, 'vendor/kit')); r.git('-C', path.join(dir, 'vendor/kit'), 'branch', 'only-here')
    const f = await one(t, r, 'worktrees')
    assert.match(f.text, /submodule 'vendor\/kit'/); assert.match(next(f).text, /^first look at commits and changes in the submodule; then, /); onlyByForce(r, dir, f)
  })
  await t.test('in another place', async t => {
    const { r, dir, inner } = linked(t)
    r.git('clone', '-q', '--separate-git-dir', beside(r, 'kit.git'), inner, path.join(dir, 'vendor/kit'))
    const f = await one(t, r, 'worktrees')
    assert.match(f.text, /submodule 'vendor\/kit'/); assert.match(next(f).text, /^first look at changes in the submodule; then, /); onlyByForce(r, dir, f)
  })
  await t.test('nowhere: an empty folder for them is enough for git', async t => {
    const { r, dir } = linked(t); fs.mkdirSync(path.join(r.dir, '.git/worktrees/left/modules'))
    onlyByForce(r, dir, await one(t, r, 'worktrees'))
  })
  await t.test('one that was never fetched is no hindrance', async t => {
    const { r, dir } = linked(t)
    const f = await one(t, r, 'worktrees')
    lacks(next(f), '--force'); losesNothing(r, f); assert.equal(fs.existsSync(dir), false)
  })
  await t.test('beside one without', async t => {
    const { r, dir, inner } = linked(t); r.git('clone', '-q', inner, path.join(dir, 'vendor/kit')); worktree(r, 'free', 40, { args: ['--detach'] })
    r.git('-C', beside(r, 'free'), 'checkout', '-q', '--detach', 'main'); rest(r, beside(r, 'free'))
    assert.match(next(await one(t, r, 'worktrees')).text, /remove the ones named here with git worktree remove, and with --force where a submodule is \(git asks for it\)$/)
  })
})

test('worktrees: a left-over one with everything in it, submodules that cannot be named and no list of what is in use', async t => {
  const r = cloned(t).away(), dir = worktree(r, 'left', 31, { args: ['--detach'] }); worktree(r, 'other', 40)
  const modules = path.join(r.dir, '.git/worktrees/left/modules')
  save(r, 90, { '.gitignore': '.env\n' }); const inner = linkKit(r); r.git('-C', dir, 'checkout', '-q', '--detach', 'main'); r.git('clone', '-q', inner, path.join(dir, 'vendor/kit')); commitIn(r, dir, { 'x.js': 'x\n' }, { 'x.js': null }); fs.writeFileSync(path.join(dir, '.env'), 'x')
  for (let i = 0; i < 40; i++) { fs.mkdirSync(path.join(modules, `vendor/kit-${i}`), { recursive: true }); fs.writeFileSync(path.join(modules, `vendor/kit-${i}/HEAD`), 'ref: refs/heads/main\n') }
  const { env } = fakeHome(t), bin = tempDir(t); script(path.join(bin, 'lsof'), 'exit 1')
  const f = await one(t, r, 'worktrees', { env: { ...env, PATH: `${bin}:${env.PATH}` } }), { text, command } = next(f)
  assert.equal(command, undefined); assert.match(text, /^first see if a program .*make a branch for .*worktrees\/\*\/modules; look at commits and changes in submodules; copy ignored files .*with git worktree remove, --force for a submodule \(git asks\)$/); assert.ok(text.length <= 500, String(text.length))
})
