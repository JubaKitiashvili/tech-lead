// tests/doctor/work-records.test.mjs
// The check `worktrees`: records of worktrees whose folder is gone, and submodules, whose git folder lies in the record.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { beside, fakeHome, gitHas, plainGit, script, tempDir } from './fixture.mjs'
import { cloned, clonedPlain, commitIn, gitAt, lacks, losesNothing, names, next, none, one, pushMain, rest, save, worktree } from './work-fixture.mjs'

test('worktrees: dead records in one line, and what pruning would lose', async t => {
  const r = clonedPlain(t).away()
  for (const name of ['one', 'two']) fs.rmSync(worktree(r, name, 2), { recursive: true })
  const f = await one(t, r, 'worktrees')
  assert.match(f.text, /2 worktree records/); assert.match(f.text, /one'/)
  assert.equal(next(f).command, `git -C '${r.dir}' worktree prune`)
  assert.match(next(f).text, /^if you moved the folder, run git worktree repair <new path> instead; .* none of them holds a commit or a staged file that is nowhere else$/)
  losesNothing(r, f)
  for (const name of ['three', 'four']) fs.rmSync(worktree(r, name, 2), { recursive: true })
  // A commit that only such a record holds would be lost with it.
  const loose = worktree(r, 'loose', 2, { args: ['--detach'] })
  fs.writeFileSync(path.join(loose, 'n.txt'), 'n\n'); r.git('-C', loose, 'add', '-A'); gitAt(r, 3, '-C', loose, 'commit', '-qm', 'loose'); fs.rmSync(loose, { recursive: true })
  const g = await one(t, r, 'worktrees')
  assert.equal(next(g).command, undefined); assert.match(next(g).text, /branch/); assert.match(next(g).text, /loose'/)
})

test('worktrees: a dead record with a submodule, with an edit put aside, with a commit that only its log names', async t => {
  const kinds = {
    submodule: (r, dir, record) => fs.mkdirSync(path.join(record, 'modules/kit'), { recursive: true }),
    'commits on no branch': (r, dir, record) => { fs.writeFileSync(path.join(dir, 'old.txt'), 'edit\n'); fs.writeFileSync(path.join(record, 'MERGE_AUTOSTASH'), `${r.git('-C', dir, 'stash', 'create')}\n`) },
    'commits in the log': (r, dir) => { commitIn(r, dir, { 'x.js': 'x\n' }); r.git('-C', dir, 'checkout', '-q', '--detach', 'main') },
  }
  for (const [what, make] of Object.entries(kinds)) {
    await t.test(what, async t => {
      const r = cloned(t).away(), dir = worktree(r, 'gone', 2, { args: ['--detach'] })
      make(r, dir, path.join(r.dir, '.git/worktrees/gone')); fs.rmSync(dir, { recursive: true })
      const f = await one(t, r, 'worktrees')
      assert.equal(next(f).command, undefined); assert.match(next(f).text, /repair <new path> instead; else first /)
      assert.match(f.text, what === 'submodule' ? /it may still hold work that is nowhere else: submodule 'kit'$/ : /it may still hold work that is nowhere else: commits/)
      if (what === 'submodule') assert.match(next(f).text, /first look at what is in 'worktrees\/gone\/modules' of the git folder, because/)
    })
  }
})

test('worktrees: every kind of record at once, with long names, still fits', async t => {
  const long = name => `${name}-${'with-a-long-name-'.repeat(6)}`, r = cloned(t).away(), record = name => path.join(r.dir, '.git/worktrees', name)
  for (const what of ['plain', 'split', 'away', 'taken']) worktree(r, long(what), 2)
  commitIn(r, worktree(r, long('loose'), 2, { args: ['--detach'] }), { 'x.js': 'x\n' })
  fs.mkdirSync(path.join(record(long('split')), 'modules', long('kit')), { recursive: true }); fs.writeFileSync(path.join(record(long('split')), 'modules', long('kit'), 'HEAD'), 'ref: refs/heads/main\n')
  fs.writeFileSync(path.join(record(long('away')), 'gitdir'), `/Volumes/${long('disk')}/away/.git\n`)
  for (const what of ['plain', 'split', 'away', 'taken', 'loose']) fs.rmSync(path.join(path.dirname(r.dir), long(what)), { recursive: true })
  r.git('init', '-q', path.join(path.dirname(r.dir), long('taken')))
  const f = await one(t, r, 'worktrees')
  assert.equal(next(f).command, undefined); assert.match(next(f).text, /connect the disk .*look at .*log -g HEAD --.*for each HEAD below worktrees\/\*\/modules, because git worktree prune removes all of them/)
})

// Two that git takes for gone although they are there: before 2.48 one with a relative record, and with every git one
// with white space at the end of it.
test('worktrees: pruning is not offered while it would take the record of a worktree that is there', async t => {
  const RECORDS = { relative: name => `../../../../${name}/.git`, 'white space': (name, r) => `${beside(r, name)}/.git ` }
  for (const [what, recordOf] of Object.entries(RECORDS)) {
    const r = clonedPlain(t).away(), live = worktree(r, 'live', 2), dead = worktree(r, 'dead', 2), record = path.join(r.dir, '.git/worktrees/live')
    fs.writeFileSync(path.join(live, 'staged.txt'), 'x\n'); r.git('-C', live, 'add', '-A')
    fs.writeFileSync(path.join(record, 'gitdir'), `${recordOf('live', r)}\n`); fs.rmSync(dead, { recursive: true })
    const isAtRisk = /Removing worktrees.live/.test(r.git('worktree', 'prune', '-n', '-v') + plainGit(r.dir, ['worktree', 'prune', '-n', '-v']).stderr)
    assert.equal(isAtRisk, what === 'white space' || !gitHas(2, 48), what)
    const f = await one(t, r, 'worktrees')
    assert.match(f.text, /^1 worktree record points to a folder that is gone: .*dead'$/)
    if (isAtRisk) {
      assert.equal(next(f).command, undefined)
      const [, first] = next(f).text.match(/else first run (git -C '[^']+' worktree (?:repair|lock) '[^']+'), because git worktree prune removes all of them/) ?? []
      assert.ok(first, next(f).text)
      r.shell(first)
    }
    const again = await one(t, r, 'worktrees')
    assert.equal(next(again).command, `git -C '${r.dir}' worktree prune`, `${what}: afterwards it is offered`)
    r.shell(next(again).command)
    assert.deepEqual(fs.readdirSync(path.dirname(record)), ['live'])
    assert.equal(r.git('-C', live, 'status', '--porcelain'), 'A  staged.txt')
  }
})

test('worktrees: more worktrees at risk than have room are saved by a general step', async t => {
  const r = cloned(t).away()
  for (let i = 0; i < 6; i++) { const name = `live-${i}-${'long-'.repeat(12)}`, dir = worktree(r, name, 2); fs.writeFileSync(path.join(r.dir, '.git/worktrees', name, 'gitdir'), `${dir}/.git \n`) }
  fs.rmSync(worktree(r, 'dead', 2), { recursive: true })
  const f = await one(t, r, 'worktrees')
  assert.equal(next(f).command, undefined)
  assert.match(next(f).text, /else first save each worktree that is there and that git worktree list calls prunable .*, because git worktree prune removes all of them$/)
})

test('worktrees: a folder that was moved is found again with the step that comes first', async t => {
  const r = cloned(t).away(), dir = worktree(r, 'here', 2), moved = `${dir}-moved`
  fs.writeFileSync(path.join(dir, 'staged.txt'), 'x\n'); r.git('-C', dir, 'add', '-A'); fs.renameSync(dir, moved)
  assert.match(next(await one(t, r, 'worktrees')).text, /^if you moved the folder, run git worktree repair <new path> instead/)
  r.shell(`git worktree repair '${moved}'`)
  await none(t, r, 'worktrees')
  assert.equal(r.git('-C', moved, 'status', '--porcelain'), 'A  staged.txt')
})

test('worktrees: a dead record on a disk that is not connected', async t => {
  const r = cloned(t).away(), away = worktree(r, 'away', 2)
  fs.writeFileSync(path.join(r.dir, '.git/worktrees/away/gitdir'), '/Volumes/no such disk of ours/away/.git\n'); fs.rmSync(away, { recursive: true })
  await none(t, r, 'worktrees')
  fs.rmSync(worktree(r, 'gone', 2), { recursive: true })
  const f = await one(t, r, 'worktrees')
  lacks(f, 'no such disk'); assert.equal(next(f).command, undefined); assert.match(next(f).text, /connect the disk/)
})

test('worktrees: a dead record that is locked is left alone; a folder that another repository took over is not pruned', async t => {
  const r = cloned(t).away(), locked = worktree(r, 'locked', 2)
  r.git('worktree', 'lock', locked); fs.rmSync(locked, { recursive: true })
  await none(t, r, 'worktrees')
  const taken = worktree(r, 'taken', 2)
  fs.rmSync(taken, { recursive: true }); r.git('init', '-q', taken)
  const f = await one(t, r, 'worktrees')
  assert.match(f.text, /another repository/)
  assert.equal(next(f).command, undefined, 'git worktree prune would not remove it')
  assert.match(next(f).text, /^git worktree prune leaves these records: delete them by hand/)
  // Together with one that prune does remove.
  fs.rmSync(worktree(r, 'gone', 2), { recursive: true })
  const both = await one(t, r, 'worktrees')
  assert.match(both.text, /gone'; 1 worktree record names .*taken'$/); assert.match(next(both).text, /with git worktree prune: .*; prune leaves the records of folders that another repository uses: delete them by hand/)
})

test('worktrees: the command does not run in a folder from which git finds another repository', async t => {
  const r = clonedPlain(t).away(), other = beside(r, 'other'), apart = beside(r, 'apart'), left = worktree(r, 'left', 2)
  r.git('init', '-q', '--separate-git-dir', apart); fs.rmSync(worktree(r, 'gone', 2), { recursive: true })
  r.git('init', '-q', other); fs.mkdirSync(path.join(other, 'work')); r.git('config', 'core.worktree', path.join(other, 'work'))
  const f = await one(t, r, 'worktrees', { dir: left })
  assert.equal(next(f).command, `git -C '${apart}' worktree prune`)
  r.shell(next(f).command); assert.equal(fs.existsSync(path.join(apart, 'worktrees/gone')), false)
})

// ---------------------------------------------------------------- submodules

// A repository whose worktree has a submodule of each of these names, with a commit that is only there. 'kit/inner'
// after 'kit' is a submodule of kit. -> {r, dir, made: [{away, oid}]}, away: the remote of the submodule
const FILE = ['-c', 'protocol.file.allow=always']
function withSubmodules(t, all, days = 2) {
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
  const dir = worktree(r, 'side', days); r.git('-C', dir, ...FILE, 'submodule', '--quiet', 'update', '--init', '--recursive')
  for (const name of all) {
    r.git('-C', path.join(dir, name), 'commit', '-q', '--allow-empty', '-m', 'only here')
    made.push({ away: awayOf(name), oid: r.git('-C', path.join(dir, name), 'rev-parse', 'HEAD') })
  }
  return { r, dir, made }
}
// Does what the step says, word for word, up to what takes the worktree away.
function follow(r, step) {
  const [, first, second, rest] = step.match(/in the git folder run (git --git-dir=\S+ --work-tree=\. branch .+? HEAD), then (git --git-dir=\S+ --work-tree=\. push origin (?:rescue|<new name>))(.*)/) ?? assert.fail(step)
  const folders = first.includes('<folder>') ? [...rest.split(', because')[0].matchAll(/'([^']+)'/g)].map(m => m[1]) : [null]
  folders.forEach((folder, i) => { for (const command of [first, second]) r.shell(`cd '${r.dir}/.git' && ${command.replace('<folder>', `'${folder}'`).replace('<new name>', `rescue-${i}`)}`) })
}
const saved = (r, made) => { for (const { away, oid } of made) assert.match(r.git('-C', away, 'for-each-ref', '--format=%(objectname) %(refname)'), new RegExp(`${oid} refs/heads/rescue`)) }

test('worktrees: the step for the submodules of a dead record saves their commits', async t => {
  for (const all of [['vendor/kit'], ['libs/deep/kit'], ['kit', 'kit/inner'], ['vendor/a', 'vendor/b']]) {
    await t.test(all.join(' and '), async t => {
      const { r, dir, made } = withSubmodules(t, all), refs = r.git('for-each-ref')
      fs.rmSync(dir, { recursive: true })
      const f = await one(t, r, 'worktrees')
      assert.equal(next(f).command, undefined); names(f, all[0])
      follow(r, next(f).text); assert.match(next(f).text, /git worktree prune/); r.shell('git worktree prune')
      saved(r, made); assert.equal(r.git('for-each-ref'), refs, 'nothing landed in the project itself')
      await none(t, r, 'worktrees')
    })
  }
})

test('worktrees: a commit that only the log of a submodule names is named by the step', async t => {
  const { r, dir, made: [{ oid }] } = withSubmodules(t, ['vendor/kit'])
  const kit = path.join(dir, 'vendor/kit')
  r.git('-C', kit, 'checkout', '-q', '--detach', 'HEAD~1'); r.git('-C', kit, 'branch', '-q', '-f', 'main', 'HEAD')
  // One that was never checked out there.
  const other = r.git('-C', kit, 'commit-tree', 'HEAD^{tree}', '-m', 'other'); r.git('-C', kit, 'branch', 'other', other); r.git('-C', kit, 'branch', '-q', '-f', 'other', 'HEAD')
  fs.rmSync(dir, { recursive: true })
  const { text } = next(await one(t, r, 'worktrees')), [command] = text.match(/git --git-dir=\S+ --work-tree=\. log -g --all/) ?? assert.fail(text)
  // Without the working folder, which is gone, git would stop.
  const out = spawnSync('/bin/sh', ['-c', `cd '${r.dir}/.git' && ${command} --format=%H`], { encoding: 'utf8' })
  for (const lost of [oid, other]) assert.ok(out.stdout.split('\n').includes(lost), `${command}: ${out.stderr}`)
})

test('worktrees: more submodules than can be named, and one without a git folder', async t => {
  const r = clonedPlain(t).away(), modules = path.join(r.dir, '.git/worktrees/side/modules')
  fs.rmSync(worktree(r, 'side', 2), { recursive: true }); fs.mkdirSync(path.join(modules, 'vendor/kit'), { recursive: true })
  fs.chmodSync(modules, 0); assert.match((await one(t, r, 'worktrees')).text, /nowhere else: submodule 'modules'$/); fs.chmodSync(modules, 0o755)
  assert.match(next(await one(t, r, 'worktrees')).text, /look at what is in 'worktrees\/side\/modules' of the git folder/)
  // One that cannot be looked into may hold another.
  fs.writeFileSync(path.join(modules, 'vendor/kit/HEAD'), 'ref: refs/heads/main\n'); fs.mkdirSync(path.join(modules, 'closed'), { mode: 0 })
  assert.match(next(await one(t, r, 'worktrees')).text, /for each folder with a HEAD below worktrees\/\*\/modules, because/)
  fs.rmdirSync(path.join(modules, 'closed')); assert.match(next(await one(t, r, 'worktrees')).text, /--git-dir='worktrees\/side\/modules\/vendor\/kit'/)
  for (let i = 0; i < 40; i++) { fs.mkdirSync(path.join(modules, `vendor/kit-${i}`)); fs.writeFileSync(path.join(modules, `vendor/kit-${i}/HEAD`), 'ref: refs/heads/main\n') }
  const { text } = next(await one(t, r, 'worktrees'))
  assert.match(text, /for each folder with a HEAD below worktrees\/\*\/modules, because git worktree prune/)
})

test('worktrees: the step for a submodule of one that is left over saves its commit', async t => {
  const { r, dir, made } = withSubmodules(t, ['vendor/kit'], 31)
  r.git('-C', dir, 'add', 'vendor/kit'); gitAt(r, 40, '-C', dir, 'commit', '-qm', 'kit'); r.git('-C', r.dir, 'update-ref', 'refs/remotes/origin/side', 'side'); rest(r, dir)
  const f = await one(t, r, 'worktrees')
  assert.equal(next(f).command, undefined); assert.match(f.text, /submodule 'vendor\/kit'/)
  follow(r, next(f).text); saved(r, made)
  assert.match(next(f).text, /look at changes in the submodule/); onlyByForce(r, dir, f)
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
