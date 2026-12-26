// tests/doctor/packages.test.mjs
// The checks `packages` and `other-lockfiles`: what is sent and to whom, what is said about the answer, and that
// nothing unread is called clean. No test reaches the network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { askNpm, askOsv } from '../../scripts/lib/doctor/advisories.mjs'
import { PACKAGES } from '../../scripts/lib/doctor/checks/packages.mjs'
import { secretHash } from '../../scripts/lib/doctor/secrets.mjs'
import { FAKE_FETCH } from './fake-fetch.mjs'
import { fakeHome, makeRepo } from './fixture.mjs'
import { advisory, entry, FILE, LOCK, MANIFESTS, npmLock, projectOf, service } from './packages-fixture.mjs'
import { doctor, scanIn } from './scan-fixture.mjs'
import { look as lookWith, lacks, next } from './work-fixture.mjs'

const NPM = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', OSV = 'https://api.osv.dev/v1/'
const ID = ['GHSA-2222-3333-4444', 'GHSA-3333-4444-5555', 'GHSA-4444-5555-6666'], YES = 'npm-names'
const real = globalThis.fetch
test.afterEach(() => { globalThis.fetch = real })

// Runs both checks with this fake of the services: what they say, and `sent`.
async function look(t, r, { answers = {}, ids = ['packages', 'other-lockfiles'], ...options } = {}) {
  globalThis.fetch = service(answers)
  const said = await lookWith(t, r, ids, options)
  return { ...said, sent: globalThis.fetch.sent, open: said.notChecked.filter(n => n.kind === 'needs-you'), quiet: said.notChecked.filter(n => n.kind === 'not-available') }
}
const allow = async (r, env) => (await scanIn(r.dir, env)).store.allow(YES)
const reasons = list => list.map(n => n.reason).sort()
const texts = list => list.map(f => f.text).sort()
const namesSent = sent => [...new Set(sent.filter(s => s.url === NPM).flatMap(s => Object.keys(JSON.parse(s.body))))].sort()
const project = (t, packages, { files = {}, manifest = projectOf(Object.fromEntries(Object.entries(packages).map(([name, x]) => [name, x.version ?? x]))), ...more } = {}) =>
  makeRepo(t, { files: { 'package-lock.json': npmLock(packages, more), 'package.json': manifest, ...files } })
const shop = (t, kind, files = {}) => makeRepo(t, { files: { [FILE[kind]]: LOCK[kind], ...MANIFESTS[kind], ...files } })
const lockOf = (root, entries, more) => npmLock(entries, { root, more })

// ---------------------------------------------------------------- what is sent

test('sent names: npm and pnpm only to npmjs, uv only pypi.org ones to OSV; no other registry, scope with a registry, git, link or workspace package; the count of those left out', async t => {
  const packages = {
    'plain-one': '1.0.0', '@demo/scoped': '1.0.0', mirrored: { version: '1.0.0', resolved: 'https://npm.example.com/mirrored/-/mirrored-1.0.0.tgz' },
    'from-git': { version: '1.0.0', resolved: 'git+ssh://git@github.com/example-org/from-git.git#abc' }, linked: { resolved: 'libs/linked', link: true },
  }
  const uv = LOCK.uv.replace(/(name = "click"\nversion = "8\.5\.1"\nsource = )\{.*\}/, '$1{ registry = "https://pypi.example.com/simple" }')
  const files = { '.npmrc': '@demo:registry=https://npm.example.com/\n', 'api/uv.lock': uv, 'web/pnpm-lock.yaml': LOCK.pnpm, 'web/package.json': MANIFESTS.pnpm['package.json'] }
  for (const [file, text] of Object.entries(MANIFESTS.uv)) files[`api/${file}`] = text
  const { sent, quiet } = await look(t, project(t, packages, { manifest: projectOf({}), more: { 'libs/linked': { version: '1.0.0' } }, files }))
  assert.deepEqual(namesSent(sent), ['plain-one'])
  assert.deepEqual([...new Set(sent.map(s => s.url))].sort(), [`${OSV}querybatch`, NPM].sort())
  const python = sent.filter(s => s.url !== NPM).flatMap(s => JSON.parse(s.body).queries)
  assert.deepEqual(python.map(q => q.package.name).sort(), ['anyio', 'cachetools', 'certifi', 'colorama', 'h11', 'httpcore', 'idna', 'typing-extensions'])
  assert.ok(python.every(q => q.package.ecosystem === 'PyPI'))
  assert.match(quiet.find(n => n.reason === 'other-place').text, /^4 packages from other places were not checked/)
})

test('no name of unknown origin is sent before the yes, npm without resolved and pnpm; after it, only this repository sends them', async t => {
  const { env } = fakeHome(t), files = { 'web/pnpm-lock.yaml': LOCK.pnpm, ...Object.fromEntries(Object.entries(MANIFESTS.pnpm).map(([file, text]) => [`web/${file}`, text])) }
  const make = () => project(t, { told: '1.0.0', untold: { version: '1.0.0' } }, { files }), r = make()
  const before = await look(t, r, { env })
  assert.deepEqual(namesSent(before.sent), ['told'])
  const { text } = before.open.find(n => n.reason === YES)
  assert.match(text, /does not say where 11 packages come from .*`scan --allow-npm-names` asks npm about them by name/)
  before.store.allow(YES)
  const after = await look(t, r, { env })
  assert.deepEqual([namesSent(after.sent).length, reasons(after.open)], [11, []])
  assert.deepEqual(namesSent((await look(t, make(), { env })).sent), ['told'], 'another repository of the same owner')
})

// The forms of these settings are in lockfiles.test.mjs; here is where the check looks for them.
// `told` has an address at npmjs. npm replaces that host by the general registry that is set, so with another one in npm's own
// settings the package comes from there and its name stays here too. What only pnpm reads does not steer npm, and neither does a
// setting that could not be read: then the address counts as it stands.
test('after the yes: another registry in any setting of the owner or the project still keeps names here: those of unknown origin, and with one of npm those at npmjs', async t => {
  const other = 'registry=https://npm.example.com/\n', packages = { untold: { version: '1.0.0' }, '@demo/untold': { version: '1.0.0' }, told: '1.0.0' }
  const r = project(t, packages), both = ['@demo/untold', 'told', 'untold'], none = [], put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
  const cases = [
    ['nothing is set', () => {}, both],
    ['a scope', at => put(`${at.home}/.npmrc`, '@demo:registry=https://npm.example.com/'), ['told', 'untold']],
    ['~/.npmrc', at => put(`${at.home}/.npmrc`, other), none],
    ['~/.npmrc, and npm keeps the host', at => put(`${at.home}/.npmrc`, `${other}replace-registry-host=never\n`)],
    ['~/.npmrc is a link', at => { put(`${at.home}/dotfiles/npmrc`, ''); fs.symlinkSync('dotfiles/npmrc', `${at.home}/.npmrc`) }],
    ['a named file that is missing', at => put(`${at.home}/.npmrc`, 'globalconfig=~/gone/npmrc\n')],
    ['pnpm config.yaml names one that can be read', at => { put(`${at.home}/.config/pnpm/config.yaml`, 'npmrcAuthFile:\n  ~/work/npmrc # mine\n'); put(`${at.home}/work/npmrc`, other) }, none],
    ['a variable', () => ({ npm_config_registry: 'https://npm.example.com/' }), none],
    ['a variable for the global settings', at => { put(`${at.home}/work/npmrc`, other); return { NPM_CONFIG_GLOBALCONFIG: `${at.home}/work/npmrc` } }, none],
    ['the global settings beside npm on the PATH', at => { put(`${at.home}/node/etc/npmrc`, other); return { PATH: `${process.env.PATH}:${at.home}/node/bin` } }, none],
    ['XDG_CONFIG_HOME', at => { put(`${at.home}/xdg/pnpm/rc`, other); return { XDG_CONFIG_HOME: `${at.home}/xdg` } }],
    ['pnpm config.yaml', at => put(`${at.home}/.config/pnpm/config.yaml`, 'registry: https://npm.example.com/\n')],
    ['pnpm on a Mac', at => put(`${at.home}/Library/Preferences/pnpm/rc`, other)],
  ]
  const wrong = []
  for (const [what, set, want = ['told']] of cases) {
    const at = fakeHome(t), env = { ...at.env, ...set(at) }
    await allow(r, env)
    const { sent, open, quiet } = await look(t, r, { env })
    if (namesSent(sent).join() !== want.join()) wrong.push(`${what}: ${namesSent(sent)}`)
    else if (want.length < 3) assert.ok([...open, ...quiet].some(n => ['npm-settings', 'other-place'].includes(n.reason)), `${what}: it is said`)
  }
  // In the project: every folder from the lockfile upwards counts, and a place that it names is not opened.
  const inside = 'libs/shop/', deep = files => makeRepo(t, { files: { [`${inside}package-lock.json`]: npmLock(packages, { more: { 'apps/web': {} } }), [`${inside}package.json`]: projectOf({ untold: '1.0.0', '@demo/untold': '1.0.0', told: '1.0.0' }), [`${inside}apps/web/package.json`]: '{}', ...files } })
  for (const [what, files, want = ['told']] of [
    ['nothing is set', {}, both],
    ['.npmrc further up', { 'libs/.npmrc': other }, none], ['.npmrc beside the lockfile', { 'libs/shop/.npmrc': other }, none], ['the same, and npm keeps the host', { 'libs/shop/.npmrc': `${other}replace-registry-host=never\n` }], ['never, further up', { 'libs/shop/.npmrc': other, 'libs/.npmrc': 'replace-registry-host=never\n' }, none], ['pnpm-workspace.yaml further up', { 'pnpm-workspace.yaml': 'registry: https://npm.example.com/\n' }],
    ['a scope in pnpm-workspace.yaml further up', { 'pnpm-workspace.yaml': 'registries:\n  "@demo": https://npm.example.com/\n' }, ['told', 'untold']],
    ['.npmrc of a workspace project', { 'libs/shop/apps/web/.npmrc': other }, none], ['a scope there', { 'libs/shop/apps/web/.npmrc': '@demo:registry=https://npm.example.com/\n' }, ['told', 'untold']], ['npmjs there', { 'libs/shop/apps/web/.npmrc': 'registry=https://registry.npmjs.org/\n' }, both], ['npmjs there, another one at the top', { 'libs/shop/apps/web/.npmrc': 'registry=https://registry.npmjs.org/\n', '.npmrc': other }, none],
    ['.npmrc names a place', { '.npmrc': 'globalconfig=/tmp/none/npmrc\n' }], ['.npmrc names one in the project', { '.npmrc': 'userconfig=./more\n', more: '' }], ['pnpm-workspace.yaml names a place', { 'pnpm-workspace.yaml': 'npmrcAuthFile: ./more\n', more: '' }],
  ]) {
    const { env } = fakeHome(t), r = deep(files)
    await allow(r, env)
    const { sent } = await look(t, r, { env })
    if (namesSent(sent).join() !== want.join()) wrong.push(`project, ${what}: ${namesSent(sent)}`)
  }
  assert.deepEqual(wrong, [], 'what was sent')
  // The project says npmjs, the owner another one: the project lifts nothing.
  const at = fakeHome(t), mine = project(t, packages, { files: { '.npmrc': 'registry=https://registry.npmjs.org/\n@demo:registry=https://registry.npmjs.org/\n' } })
  put(`${at.home}/.npmrc`, `${other}@demo:${other}`)
  await allow(mine, at.env)
  assert.deepEqual(namesSent((await look(t, mine, { env: at.env })).sent), [])
})

test('what a package of another registry bundles is not sent either', async t => {
  const inner = 'node_modules/@acme/ui/node_modules/inner', inBundle = { version: '1.0.0', inBundle: true }
  for (const [what, holder, more] of [['npmjs, says the holder', '1.0.0', {}], ['the holder says nothing', { version: '1.0.0' }, {}], ['two levels', { version: '1.0.0' }, { [`${inner}/node_modules/deeper`]: inBundle }]]) {
    const r = project(t, { '@acme/ui': holder, told: '1.0.0' }, { more: { [inner]: inBundle, ...more }, files: { '.npmrc': '@acme:registry=https://npm.example.com/\n' } }), { env } = fakeHome(t)
    await allow(r, env)
    assert.deepEqual(namesSent((await look(t, r, { env })).sent), ['told'], what)
  }
})

test('what the project itself bundles is checked by its own address, also below a git dependency', async t => {
  const g = { version: '1.0.0', resolved: 'git+ssh://git@github.com/example-org/g.git#abc', inBundle: true, dependencies: { a: '1.0.0' } }
  const r = project(t, { g }, { root: { dependencies: { g: '1.0.0' }, bundleDependencies: ['g'] }, more: { 'node_modules/g/node_modules/a': entry('a', '1.0.0', { inBundle: true }) } })
  const { sent, findings } = await look(t, r, { answers: { npm: { a: BAD } } })
  assert.deepEqual([namesSent(sent), findings.map(f => f.seen.packages.map(p => p.package))], [['a'], [['a']]])
})

test('sent requests hold no project name, path or header of ours, and follow no redirect', async t => {
  for (const kind of ['npm', 'uv']) {
    const r = shop(t, kind), { sent } = await look(t, r, { answers: { osv: { ids: { 'h11 0.16.0': ['PYSEC-1'] }, records: { 'PYSEC-1': {} } } } }), all = JSON.stringify(sent)
    assert.ok(sent.length >= 2)
    for (const word of ['demo', 'local-lib', '"score', 'apps/', r.dir, path.basename(path.dirname(r.dir)), 'example-org']) assert.ok(!all.includes(word), `${kind}: ${word}`)
    for (const { method, headers, redirect } of sent) assert.deepEqual([headers, redirect], [method === 'POST' ? { 'content-type': 'application/json' } : {}, 'error'])
  }
})

test('npm is asked for full versions only, once per package, and Python in one spelling', async () => {
  const fetch = service({ npm: {} }), odd = [{ name: 'a', version: '1.0' }, { name: 'b', version: 'latest' }, { name: 'bad name', version: '1.0.0' }, { name: 'x'.repeat(300), version: '1.0.0' }]
  const answer = await askNpm([{ name: 'a', version: '1.0.0+build' }, { name: 'a', version: '1.0.0' }, { name: 'constructor', version: '2.0.0' }, ...odd], { fetch })
  assert.deepEqual([answer.ok, answer.unread, JSON.parse(fetch.sent[0].body)], [true, odd, { a: ['1.0.0'], constructor: ['2.0.0'] }])
  const none = service()
  assert.deepEqual([(await askNpm(odd, { fetch: none })).unread.length, (await askOsv([{ name: 'a', version: 'x' }, { name: 'A_b', version: '1' }], { fetch: none })).unread.length, none.sent.length], [4, 2, 0])
})

test('a prerelease is asked with its two neighbours, judged here and counted as checked in part', async t => {
  const answers = { npm: { a: [advisory(ID[0], '<3.0.0'), advisory(ID[1], '>=3.0.0 <3.1.0'), advisory(ID[2], '<2.0.0')] } }
  const { sent, findings, quiet, open } = await look(t, project(t, { a: '3.0.0-rc1' }), { answers })
  assert.deepEqual(JSON.parse(sent[0].body), { a: ['2.99999.99999', '3.0.0', '3.0.0-rc1'] })
  assert.deepEqual(findings.map(f => f.seen.packages[0].advisories), [[ID[0].replaceAll('-', ' ')]])
  assert.match(quiet.find(n => n.reason === 'prerelease').text, /^1 prerelease version was checked only in part/)
  assert.deepEqual(open, [])
})

// ---------------------------------------------------------------- what is said

test('advice: <X, <=X, a fix that has an advisory itself, no fix, a new major version', async t => {
  const packages = { patch: '1.0.0', last: '1.0.0', again: '1.0.0', never: '1.0.0', major: '1.9.0', minor: '0.1.0', several: '1.0.0', odd: '1.0.0' }
  const answers = { npm: {
    patch: [advisory(ID[0], '<1.0.2')], last: [advisory(ID[0], '<=1.4.0')], again: [advisory(ID[0], '<1.1.0'), advisory(ID[1], '>=1.1.0 <1.2.0')], never: [advisory(ID[0], '>=0')],
    major: [advisory(ID[0], '<2.0.0')], minor: [advisory(ID[0], '<0.2.0')], several: [advisory(ID[0], '<1.0.5'), advisory(ID[1], '<1.0.10')], odd: [advisory(ID[0], '^1.0.0')],
  } }
  const { findings, open, sent } = await look(t, project(t, packages), { answers })
  const step = name => next(findings.find(f => f.seen.direct === name)).text.replace(': /tech-lead, stakes high', '')
  assert.deepEqual(Object.keys(packages).map(step), [
    "update 'patch' from 1.0.0 to 1.0.2", "update 'last' from 1.0.0 to a version after 1.4.0", "update 'again' from 1.0.0 to 1.2.0", "'never' 1.0.0: no fixed version yet; look for a replacement",
    "update 'major' from 1.9.0 to 2.0.0, a new major version", "update 'minor' from 0.1.0 to 0.2.0, a new minor version, which below 1.0 can break things", "update 'several' from 1.0.0 to 1.0.10",
    "update 'odd' from 1.0.0; which version is safe could not be asked, so scan again first",
  ])
  assert.match(findings.find(f => f.seen.direct === 'odd').text, /only perhaps/)
  assert.deepEqual([open, sent.length], [[], 3])
  // When the second question fails, no version is named that nobody asked about.
  const failing = await look(t, project(t, { patch: '1.0.0' }), { answers: { ...answers, fail: (_, n) => n > 1 && { status: 500 } } })
  assert.match(next(failing.findings[0]).text, /which version is safe could not be asked/)
  assert.ok(!next(failing.findings[0]).text.includes('1.0.2'))
})

// A project whose direct dependencies all need the same packages. named: those of them that it names itself.
function crowd(t, { directs, deep, named = [], severity = () => 'high', files = {} }) {
  const tops = Array.from({ length: directs }, (_, i) => `top-${i}`), root = { dependencies: Object.fromEntries([...tops, ...named].map(name => [name, '1.0.0'])) }
  const packages = { ...Object.fromEntries(tops.map(name => [name, entry(name, '1.0.0', { dependencies: Object.fromEntries(deep.map(one => [one, '1'])) })])), ...Object.fromEntries(deep.map(name => [name, '1.0.0'])) }
  return { r: project(t, packages, { root, manifest: JSON.stringify(root), files }), answers: { npm: Object.fromEntries(deep.map(name => [name, [advisory(ID[0], '<1.0.1', severity(name))]])) } }
}
const FIVE = Array.from({ length: 5 }, (_, i) => `deep-${i}`)

test('40 direct dependencies that all lead to the same 5 vulnerable packages are 1 item; with 2 of the 5 named directly as well, 3', async t => {
  const severity = name => ({ 'deep-3': 'critical', 'deep-4': 'low' })[name] ?? 'high'
  const all = crowd(t, { directs: 40, deep: FIVE, severity }), { findings } = await look(t, all.r, { answers: all.answers })
  assert.deepEqual(texts(findings), ["5 packages that your dependencies bring in have 5 known vulnerabilities, worst: critical; the worst are 'deep-3' 1.0.0 (through 'top-0'), 'deep-0' 1.0.0 (through 'top-0') and 'deep-1' 1.0.0 (through 'top-0'); the rest are in the list of this item"])
  assert.deepEqual([findings[0].cls, findings[0].count, findings[0].evidence.length, findings[0].path], ['important', 5, 5, 'package-lock.json'])
  const some = crowd(t, { directs: 40, deep: FIVE, named: ['deep-0', 'deep-3'], severity })
  assert.deepEqual(texts((await look(t, some.r, { answers: some.answers })).findings), [
    "'deep-0' 1.0.0 has 1 known vulnerability, worst: high", "'deep-3' 1.0.0 has 1 known vulnerability, worst: critical",
    "3 packages that your dependencies bring in have 3 known vulnerabilities, worst: high; they are 'deep-1' 1.0.0 (through 'top-0'), 'deep-2' 1.0.0 (through 'top-0') and 'deep-4' 1.0.0 (through 'top-0')",
  ])
})

test('each importer has its own items: what it names itself, and one for all that others bring', async t => {
  const root = { dependencies: { a: '1.0.0', b: '1.0.0' }, workspaces: ['apps/*'] }, web = { name: 'demo-web', dependencies: { a: '1.0.0' } }
  const packages = { a: entry('a', '1.0.0', { dependencies: { deep: '1' } }), b: entry('b', '1.0.0', { dependencies: { other: '1' } }), deep: '1.0.0', other: '1.0.0' }
  const r = makeRepo(t, { files: { 'package-lock.json': lockOf(root, packages, { 'apps/web': web }), 'package.json': JSON.stringify(root), 'apps/web/package.json': JSON.stringify(web) } })
  const { findings } = await look(t, r, { answers: { npm: Object.fromEntries(Object.keys(packages).map(name => [name, [advisory(ID[0], '<2.0.0')]])) } })
  assert.deepEqual(texts(findings), [
    "'a' 1.0.0 has 1 known vulnerability, worst: high", "'a' 1.0.0 in 'apps/web' has 1 known vulnerability, worst: high", "'b' 1.0.0 has 1 known vulnerability, worst: high",
    "'deep' 1.0.0, brought by 'a' in 'apps/web', has 1 known vulnerability, worst: high",
    "2 packages that your dependencies bring in have 2 known vulnerabilities, worst: high; they are 'deep' 1.0.0 (through 'a') and 'other' 1.0.0 (through 'b')",
  ].sort())
  assert.equal(new Set(findings.map(f => f.id)).size, 5)
  assert.ok(findings.every(f => f.cls === 'important' && f.fix === 'package' && f.path === 'package-lock.json'))
})

test('the direct dependency with the shortest way is named, and none that only development needs when another one brings it', async t => {
  const needs = name => ({ dependencies: { [name]: '1' } }), root = { dependencies: { far: '1.0.0', near: '1.0.0' }, devDependencies: { tool: '1.0.0' } }
  const packages = { far: entry('far', '1.0.0', needs('middle')), middle: entry('middle', '1.0.0', needs('step')), step: entry('step', '1.0.0', needs('deep')), near: entry('near', '1.0.0', needs('step')), tool: entry('tool', '1.0.0', { dev: true, ...needs('deep') }), deep: '1.0.0' }
  const { findings: [f] } = await look(t, project(t, packages, { root, manifest: JSON.stringify(root) }), { answers: { npm: { deep: BAD } } })
  assert.equal(f.text, "'deep' 1.0.0, brought by 'near', has 1 known vulnerability, worst: high")
  assert.deepEqual([f.seen.direct, f.seen.packages[0].through], [undefined, 'near'])
})

test('a package that is named for development and that production needs too is an item of its own', async t => {
  const root = { dependencies: { top: '1.0.0' }, devDependencies: { deep: '1.0.0' } }, packages = { top: entry('top', '1.0.0', { dependencies: { deep: '1' } }), deep: '1.0.0' }
  const { findings, collapsed } = await look(t, project(t, packages, { root, manifest: JSON.stringify(root) }), { answers: { npm: { deep: BAD } } })
  assert.deepEqual([texts(findings), collapsed], [["'deep' 1.0.0 has 1 known vulnerability, worst: high"], []])
})

test('the class: low and moderate are convenient, high, critical and unknown important, for a package of its own and for the joined ones', async t => {
  for (const [severities, cls, worst] of [
    [['low'], 'convenient', 'low'], [['low', 'moderate'], 'convenient', 'moderate'], [['moderate', 'high'], 'important', 'high'], [['critical', 'odd'], 'important', 'critical'], [['odd'], 'important', 'not rated'], [['moderate', 'odd'], 'important', 'not rated'],
  ]) {
    const deep = severities.map((_, i) => `deep-${i}`), { r, answers } = crowd(t, { directs: 2, deep, severity: name => severities[deep.indexOf(name)] })
    const own = await look(t, project(t, { a: '1.0.0' }), { answers: { npm: { a: severities.map((severity, i) => advisory(ID[i], '<1.0.1', severity)) } } })
    for (const { findings } of [await look(t, r, { answers }), own]) {
      assert.deepEqual(findings.map(f => f.cls), [cls], severities.join())
      assert.ok(findings[0].text.includes(`worst: ${worst}`), findings[0].text)
    }
  }
})

test('the next step of what others bring: the lockfile first, with the command of its package manager, then the direct dependency', async t => {
  const osv = { ids: { 'idna 3.18': ['PYSEC-1'] }, records: { 'PYSEC-1': {} } }, { env } = fakeHome(t)
  const at = (folder, kind) => Object.fromEntries(Object.entries({ [FILE[kind]]: LOCK[kind], ...MANIFESTS[kind] }).map(([file, text]) => [`${folder}${file}`, text]))
  const step = async (r, answers) => { await allow(r, env); const { findings } = await look(t, r, { env, answers }); return findings.filter(f => f.seen.direct === undefined).map(f => next(f).text) }
  const rest = '; what that does not fix needs a new version of the direct dependency that brings it; then scan again to see what is left: /tech-lead, stakes high', js = { npm: { 'js-tokens': [advisory(ID[0], '>=0')] } }
  const { r, answers } = crowd(t, { directs: 2, deep: FIVE })
  assert.deepEqual(await step(r, answers), [`bring the lockfile up to date within the allowed versions: \`npm update\`${rest}`])
  assert.deepEqual(await step(makeRepo(t, { files: at('shop/', 'pnpm') }), js), [`bring the lockfile up to date within the allowed versions: \`pnpm --recursive update --no-save\` in 'shop'${rest}`])
  const [version] = LOCK.uv.match(/(?<=name = "idna"\nversion = ")[^"]+/)
  osv.ids = { [`idna ${version}`]: ['PYSEC-1'] }
  assert.deepEqual(await step(makeRepo(t, { files: at('', 'uv') }), { osv }), [`bring the lockfile up to date within the allowed versions: \`uv lock --upgrade\` and then \`uv sync\`${rest}`])
  const alone = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      top:\n        specifier: 1.0.0\n        version: 1.0.0\npackages:\n  top@1.0.0:\n    resolution: {integrity: x}\n  js-tokens@4.0.0:\n    resolution: {integrity: x}\nsnapshots:\n  top@1.0.0:\n    dependencies:\n      js-tokens: 4.0.0\n  js-tokens@4.0.0: {}\n"
  assert.deepEqual(await step(makeRepo(t, { files: { 'pnpm-lock.yaml': alone, 'package.json': projectOf({ top: '1.0.0' }) } }), js), [`bring the lockfile up to date within the allowed versions: \`pnpm update --no-save\`${rest}`])
})

test('a package that nothing leads to is among the joined ones, and no direct dependency is made up for it', async t => {
  const { findings: [f, ...more] } = await look(t, project(t, { a: '1.0.0', lost: '1.0.0' }, { root: { dependencies: { a: '1.0.0' } }, manifest: projectOf({ a: '1.0.0' }) }), { answers: { npm: { lost: BAD } } })
  assert.deepEqual([more, f.text], [[], "'lost' 1.0.0, which no direct dependency leads to, has 1 known vulnerability, worst: high"])
  assert.match(next(f).text, /`npm update`; find out what brings the rest, and update that; then scan again to see what is left: /)
})

test('a dismissed joined item comes back with a new advisory, also on a package that is not shown, and not with one fewer', async t => {
  const deep = Array.from({ length: 204 }, (_, i) => `deep-${i}`), { r, answers } = crowd(t, { directs: 3, deep, severity: () => 'low' }), { env } = fakeHome(t), again = npm => look(t, r, { env, answers: { npm } })
  const { findings: [f], store } = await again(answers.npm)
  assert.deepEqual([f.cls, f.evidence.length, f.seen.packages.length, f.seen.others.length], ['convenient', 204, 200, 4])
  assert.match(f.text, /; the rest are in the list of this item, 4 are not named$/)
  store.judge([{ id: f.id, rev: f.rev, as: 'dismissed', reason: 'accepted-risk' }])
  const fewer = { ...answers.npm }
  delete fewer['deep-99']
  assert.deepEqual([(await again(answers.npm)).findings, (await again(fewer)).findings], [[], []])
  const more = await again({ ...answers.npm, 'deep-99': [...answers.npm['deep-99'], advisory(ID[1], '<1.0.1', 'low')] })
  assert.deepEqual(more.findings.map(({ id, count }) => [id, count]), [[f.id, 205]])
})

test('evidence is a hash of the id and the package, in the spelling that GitHub is compared with', async t => {
  const osv = { ids: { 'typing-extensions 4.16.0': ['PYSEC-1'] }, records: { 'PYSEC-1': { aliases: [ID[0]] } } }
  const { findings: [f], store } = await look(t, shop(t, 'uv', { 'uv.lock': LOCK.uv.replaceAll('"typing-extensions"', '"Typing_Extensions"') }), { answers: { osv } })
  assert.equal(f.path, 'uv.lock')
  assert.deepEqual(f.evidence, [secretHash(store.key, `${ID[0]} typing-extensions`)])
})

test('malware in a dev dependency is urgent; other dev ones are one collapsed count; a PYSEC record without a GHSA alias', async t => {
  const root = { dependencies: { top: '1.0.0' }, devDependencies: { tool: '1.0.0', lint: '1.0.0', build: '1.0.0' } }, dev = name => entry(name, '1.0.0', { dev: true })
  const packages = { top: '1.0.0', tool: { ...dev('tool'), dependencies: { evil: '1' } }, evil: dev('evil'), lint: dev('lint'), build: dev('build') }
  const answers = { npm: { evil: [advisory(ID[0], '>=0', 'low', ['CWE-506'])], lint: [advisory(ID[1], '<2.0.0', 'critical')], build: [advisory(ID[1], '<2.0.0', 'low')] } }
  const { findings, collapsed } = await look(t, project(t, packages, { root, manifest: JSON.stringify(root) }), { answers })
  assert.equal(findings.length, 1)
  const [f] = findings
  assert.deepEqual([f.cls, f.text], ['urgent', "'evil' 1.0.0, brought by 'tool', is known malware (GHSA 2222 3333 4444)"])
  assert.match(next(f).text, /^remove 'evil' 1\.0\.0, brought by 'tool': known malware; then renew every login/)
  assert.deepEqual(f.seen, { importer: '.', packages: [{ package: 'evil', version: '1.0.0', severity: 'low', advisories: ['GHSA 2222 3333 4444'], malware: true, through: 'tool' }] })
  assert.deepEqual(collapsed, [{ text: 'vulnerable packages that only development uses, worst: critical', count: 2 }])

  const osv = { ids: { 'h11 0.16.0': ['PYSEC-2026-1'], 'certifi 2026.11.20': ['MAL-2026-1'], 'colorama 0.4.6': [ID[2]] }, records: { 'PYSEC-2026-1': { aliases: ['CVE-2026-1'] }, 'MAL-2026-1': {}, [ID[2]]: { database_specific: { severity: 'HIGH' } } } }
  const python = await look(t, shop(t, 'uv'), { answers: { osv } })
  // The project names h11 for development, and httpcore needs it too.
  assert.deepEqual(python.findings.map(f => [f.cls, f.text]).sort(), [["important", "'h11' 0.16.0 has 1 known vulnerability, worst: not rated"], ['urgent', "'certifi' 2026.11.20, brought by 'httpcore', is known malware (MAL-2026-1)"]])
  assert.deepEqual(python.collapsed, [{ text: 'vulnerable package that only development uses, worst: high', count: 1 }])
})

test('malware is an item of its own for each package and importer, however many bring it, and its other advisories stay with it', async t => {
  const { r, answers: { npm } } = crowd(t, { directs: 20, deep: ['deep', 'evil', 'worse'] }), bad = advisory(ID[1], '>=0', 'critical', ['CWE-506'])
  const { findings } = await look(t, r, { answers: { npm: { ...npm, evil: [...npm.evil, bad], worse: [bad] } } })
  assert.deepEqual(findings.map(f => [f.cls, f.text]).sort(), [
    ['important', "'deep' 1.0.0, brought by 'top-0', has 1 known vulnerability, worst: high"],
    ['urgent', "'evil' 1.0.0, brought by 'top-0', is known malware (GHSA 3333 4444 5555); and 1 known vulnerability"], ['urgent', "'worse' 1.0.0, brought by 'top-0', is known malware (GHSA 3333 4444 5555)"],
  ])
  assert.equal(new Set(findings.map(f => f.id)).size, 3)
})

test('OSV: records that share an alias are one, a withdrawn one is none, severity from the one that has it, the fix of the right range', async () => {
  const range = (...events) => ({ affected: [{ package: { name: 'Demo_Lib', ecosystem: 'PyPI' }, ranges: [{ type: 'ECOSYSTEM', events }] }] })
  const osv = {
    ids: { 'demo-lib 2.1': ['PYSEC-1', ID[0], 'PYSEC-2', 'PYSEC-3', 'PYSEC-4'] },
    records: {
      'PYSEC-1': { aliases: ['CVE-1', ID[0]], ...range({ introduced: '0' }, { fixed: '1.5' }, { introduced: '2.0' }, { fixed: '2.10' }) }, [ID[0]]: { aliases: ['CVE-1'], database_specific: { severity: 'MODERATE' } },
      'PYSEC-2': { withdrawn: '2026-01-01T00:00:00Z' }, 'PYSEC-3': range({ introduced: '0' }), 'PYSEC-4': range({ introduced: '0' }, { last_affected: '2.4' }),
    },
  }
  const { ok, hits } = await askOsv([{ name: 'demo-lib', version: '2.1' }], { fetch: service({ osv }) })
  const base = { package: 'demo-lib', version: '2.1', malware: false }
  assert.equal(ok, true)
  assert.deepEqual(hits.sort((a, b) => (a.id < b.id ? -1 : 1)), [
    { ...base, id: ID[0], severity: 'moderate', fixed: '2.10', lastBad: null }, { ...base, id: 'PYSEC-3', severity: 'not rated', fixed: null, lastBad: null }, { ...base, id: 'PYSEC-4', severity: 'not rated', fixed: null, lastBad: '2.4' },
  ])
})

test('older: a changed manifest is said beside the findings, and a package moved to production is an item', async t => {
  const locked = { devDependencies: { tool: '1.0.0' } }, moved = JSON.stringify({ dependencies: { tool: '1.0.0', fresh: '^2.0.0' } }), answers = { npm: { tool: [advisory(ID[0], '<1.0.1')] } }
  const packages = { tool: entry('tool', '1.0.0', { dev: true }) }
  const { findings, open } = await look(t, project(t, packages, { root: locked, manifest: moved }), { answers })
  assert.deepEqual(texts(findings), ["'tool' 1.0.0 has 1 known vulnerability, worst: high"])
  assert.deepEqual(reasons(open), ['older'])
  assert.match(open[0].text, /^the lockfile does not match `package\.json` \(2 names, 'package-lock\.json'\); run the install, then scan again$/)
  const same = await look(t, project(t, packages, { root: locked, manifest: JSON.stringify(locked) }), { answers })
  assert.deepEqual([same.findings, same.open, same.collapsed.length], [[], [], 1])
})

test('every package of the joined item is in the output of the scan, with its version, its advisories and what brings it', t => {
  const { env, home } = fakeHome(t), all = Array.from({ length: 30 }, (_, i) => i), file = path.join(home, 'answers.json'), root = { dependencies: Object.fromEntries(all.map(i => [`top-${i}`, '1.0.0'])) }
  const packages = Object.fromEntries(all.flatMap(i => [[`top-${i}`, entry(`top-${i}`, '1.0.0', { dependencies: { [`deep-${i}`]: '1' } })], [`deep-${i}`, `1.0.${i}`]])), ids = Array.from({ length: 7 }, (_, i) => `GHSA-2222-3333-444${i + 2}`)
  fs.writeFileSync(file, JSON.stringify({ [`POST ${NPM}`]: { body: Object.fromEntries(all.map(i => [`deep-${i}`, ids.map(id => advisory(id, '<2.0.0'))])) } }))
  const { status, json, stdout, stderr } = doctor({ ...env, DOCTOR_FAKE_FETCH: file }, ['scan', '--dir', project(t, packages, { root, manifest: JSON.stringify(root) }).dir], { node: FAKE_FETCH })
  assert.equal(status, 0, stdout + stderr)
  const [item, ...more] = json.items.filter(x => x.check === 'packages')
  assert.deepEqual(more, [])
  assert.match(item.text, /^30 packages .*; the worst are 'deep-0' 1\.0\.0 \(through 'top-0'\), .*; the rest are in the list of this item$/)
  const shown = ids.map(id => id.replaceAll('-', ' '))
  assert.deepEqual(item.seen.packages.sort((a, b) => a.package.localeCompare(b.package, 'en', { numeric: true })), all.map(i => ({ package: `deep-${i}`, version: `1.0.${i}`, severity: 'high', advisories: shown, through: `top-${i}` })))
})

test('long names stay within what a finding takes', async t => {
  const long = i => `${'wide-name-'.repeat(19)}${i}`, rest = `${'rc.'.repeat(60)}1`, version = `0.1.0-${rest}`, direct = `${'top-name-'.repeat(20)}x`, root = { dependencies: { [direct]: version } }
  const deep = [0, 1, 2, 3].map(long), web = 'apps/one-more-word-one-more-word-one-more-word-one-more-worx'
  const packages = { [direct]: entry(direct, version, { dependencies: Object.fromEntries(deep.map(name => [name, '1'])) }), ...Object.fromEntries(deep.map(name => [name, version])) }
  const r = makeRepo(t, { files: { 'package-lock.json': lockOf({}, packages, { [web]: root }), 'package.json': '{}', [`${web}/package.json`]: JSON.stringify(root) } })
  for (const [cwe, items] of [['CWE-506', 5], ['CWE-79', 2]]) {
    const { findings, notChecked } = await look(t, r, { answers: { npm: Object.fromEntries([direct, ...deep].map(name => [name, [advisory(ID[0], `<0.2.0-${rest}`, 'high', [cwe])]])) } })
    assert.deepEqual([findings.length, notChecked.filter(n => n.reason === 'error')], [items, []], cwe)
    // What does not fit is left out whole: the text is not cut.
    for (const f of findings) assert.match(f.text, /(?:\)|worst: high|in the list of this item)$/)
  }
})

// ---------------------------------------------------------------- what is not clean

const BAD = [advisory(ID[0], '<1.0.1')]
// First a scan that finds something, then one that cannot tell: the finding stays open, and something is said.
async function staysOpen(t, what, { change = () => {}, reason, ...then }) {
  const { env } = fakeHome(t), r = project(t, { a: '1.0.0' })
  assert.equal((await look(t, r, { env, answers: { npm: { a: BAD } } })).findings.length, 1)
  change(r)
  const { findings, open } = await look(t, r, { env, ...then })
  assert.deepEqual([reasons(open), findings.filter(f => f.seen.direct === 'a').length], [[reason].flat(), 1], what)
}

test('not clean: 400, 500, a cut answer, one of another shape, no network, not in time', async t => {
  const answering = answer => ({ answers: { npm: {}, fail: () => answer } }), { env } = fakeHome(t), r = project(t, { a: '1.0.0' })
  assert.equal((await look(t, r, { env, answers: { npm: { a: BAD } } })).findings.length, 1)
  for (const [what, answer] of [
    ['400', { status: 400 }], ['500', { status: 500 }], ['another good status', { status: 201, body: {} }], ['cut', { body: '{"a": [' }], ['a list', { body: [] }], ['null', { body: 'null' }], ['an advisory without a range', { body: { a: [{ url: BAD[0].url }] } }],
    ['about something else', { body: { other: BAD } }], ['an address without an id', { body: { a: [{ ...BAD[0], url: 'https://example.com/' }] } }], ['no network', 'fails'],
  ]) {
    const { findings, open } = await look(t, r, { env, ...answering(answer) })
    assert.deepEqual([findings.length, reasons(open)], [1, ['no-answer']], what)
  }
  assert.equal((await look(t, r, { env, answers: { npm: {} } })).findings.length, 0, 'a whole answer closes it')
  const said = await look(t, project(t, { a: '1.0.0' }), answering({ status: 503 }))
  assert.match(said.open[0].text, /^npm did not say which packages in 'package-lock\.json' are vulnerable: it answered with status 503; scan again$/)
  // What is well said counts, also beside something that is not.
  const half = await askNpm([{ name: 'a', version: '1.0.0' }], { fetch: service({ npm: { a: [{ ...BAD[0], url: 'https://example.com/' }, ...BAD] } }) })
  assert.deepEqual([half.ok, half.reason, half.hits.map(hit => hit.id)], [false, 'answer', [ID[0]]])
  for (const ask of [askNpm, askOsv]) {
    const late = await ask([{ name: 'a', version: '1.0.0' }], { fetch: service({ fail: () => 'never' }), deadline: Date.now() + 100 })
    assert.deepEqual([late.ok, late.reason, late.hits], [false, 'timeout', []])
  }
})

test('OSV is not clean: fewer results than questions, a second page that fails, a record that does not come', async t => {
  const packages = [{ name: 'a', version: '1.0' }, { name: 'b', version: '1.0' }], ask = async fail => { const { ok, reason, hits } = await askOsv(packages, { fetch: service({ fail }) }); return [ok, reason, hits.map(hit => hit.id)] }
  const page = results => ({ body: { results } }), isQuery = s => s.url.endsWith('querybatch')
  assert.deepEqual(await ask(() => page([{}])), [false, 'answer', []])
  assert.deepEqual(await ask(() => page([{ vulns: 'x' }, {}])), [false, 'answer', []])
  assert.deepEqual(await ask((s, n) => (n === 1 ? page([{ vulns: [{ id: ID[0] }], next_page_token: 'two' }, {}]) : { status: 500 })), [false, 'status', [ID[0]]])
  assert.deepEqual(await ask(s => (isQuery(s) ? page([{ vulns: [{ id: ID[0] }] }, {}]) : { status: 404 })), [false, 'status', [ID[0]]])
  assert.deepEqual(await ask(s => (isQuery(s) ? page([{ vulns: [{ id: ID[0] }] }, {}]) : { body: { id: ID[1] } })), [false, 'answer', [ID[0]]])
  // Both pages, and the token goes back with its own question.
  const both = service({ fail: (s, n) => (n === 1 ? page([{}, { vulns: [{ id: ID[0] }], next_page_token: 'two' }]) : n === 2 ? page([{ vulns: [{ id: ID[1] }] }]) : { body: { id: s.url.split('/').at(-1) } }) })
  assert.deepEqual((await askOsv(packages, { fetch: both })).hits.map(hit => `${hit.package} ${hit.id}`).sort(), [`b ${ID[0]}`, `b ${ID[1]}`])
  assert.deepEqual(JSON.parse(both.sent[1].body).queries, [{ package: { name: 'b', ecosystem: 'PyPI' }, version: '1.0', page_token: 'two' }])
  assert.deepEqual(await ask(s => page(JSON.parse(s.body).queries.map(() => ({ next_page_token: 'more' })))), [false, 'answer', []], 'pages without an end')
  // More than a thousand go in several calls, and at most twelve records are read at once.
  let now = 0, most = 0
  const many = Array.from({ length: 1500 }, (_, i) => ({ name: `p${i}`, version: '1' })), inner = service({ osv: { ids: Object.fromEntries(many.slice(0, 40).map((p, i) => [`${p.name} 1`, [`PYSEC-${i}`]])), records: Object.fromEntries(many.slice(0, 40).map((_, i) => [`PYSEC-${i}`, {}])) } })
  const counted = async (...args) => { most = Math.max(most, ++now); try { await new Promise(resolve => { setImmediate(resolve) }); return await inner(...args) } finally { now-- } }
  const { ok, hits } = await askOsv(many, { fetch: counted })
  assert.deepEqual([ok, hits.length, inner.sent.filter(isQuery).map(s => JSON.parse(s.body).queries.length), most], [true, 40, [1000, 500], 12])
})

test('not clean: what the lockfile does not let us read', async t => {
  const write = (text, file = 'package-lock.json') => r => r.write(file, text), none = { answers: { npm: {} } }
  const lock = (packages, more) => write(npmLock(packages, more)), manifest = names => r => r.write('package.json', projectOf(names))
  const both = (...all) => r => all.forEach(one => one(r))
  await staysOpen(t, 'conflict markers', { ...none, change: write(`<<<<<<< HEAD\n${npmLock({ a: '1.0.0' })}`), reason: 'format' })
  await staysOpen(t, 'over 32 MB', { ...none, change: write(`${npmLock({ a: '1.0.0' })}${' '.repeat(33 * 1024 * 1024)}`), reason: 'not-read' })
  await staysOpen(t, 'a link', { ...none, change: r => { fs.renameSync(`${r.dir}/package-lock.json`, `${r.dir}/real.json`); fs.symlinkSync('real.json', `${r.dir}/package-lock.json`) }, reason: 'not-read' })
  await staysOpen(t, 'a version that is not x.y.z', { ...none, change: both(lock({ a: entry('a', '1.0') }), manifest({ a: '1.0' })), reason: 'odd-version' })
  await staysOpen(t, 'an address of another version', { ...none, change: lock({ a: { ...entry('a', '1.0.0'), version: '1.0.0', resolved: entry('a', '0.9.0').resolved } }), reason: 'misplaced' })
  await staysOpen(t, 'a dependency that is not there', { ...none, change: lock({ a: entry('a', '1.0.0', { dependencies: { gone: '1' } }) }), reason: 'missing' })
  await staysOpen(t, 'a package without an address', { ...none, change: lock({ a: { version: '1.0.0' } }), reason: YES })
  // A format of another version is named once, and what was found stays.
  await staysOpen(t, 'version 1', { ...none, change: write(JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0' } } })), reason: [] })
})

test('uv: a wheel from another server is said, and the package is not asked about', async t => {
  const lock = LOCK.uv.replace(/https:\/\/files\.pythonhosted\.org(?=\S*\/click-8)/g, 'https://files.example.com')
  assert.notEqual(lock, LOCK.uv)
  const { sent, open } = await look(t, shop(t, 'uv', { 'uv.lock': lock }))
  assert.ok(sent.length > 0 && !JSON.stringify(sent).includes('"click"'))
  assert.deepEqual(open.map(n => [n.reason, n.text]), [['misplaced', "1 package in 'uv.lock' was not checked: an address does not lead to the file of this name and version at PyPI, so nobody knows what is installed; look at `url` there"]])
})

test('pnpm: malware among the config dependencies, which stand in a document of their own, is urgent', async t => {
  const { env } = fakeHome(t), doc = (section, name) => `---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    ${section}:\n      ${name}:\n        specifier: 1.0.0\n        version: 1.0.0\npackages:\n  ${name}@1.0.0:\n    resolution: {integrity: sha512-xxx}\nsnapshots:\n  ${name}@1.0.0: {}\n`
  const r = makeRepo(t, { files: { 'pnpm-lock.yaml': `${doc('configDependencies', 'cfg')}\n${doc('dependencies', 'top')}`, 'package.json': projectOf({ top: '1.0.0' }) } })
  await allow(r, env)
  const { findings, open } = await look(t, r, { env, answers: { npm: { cfg: [advisory(ID[0], '>=0', 'critical', ['CWE-506'])] } } })
  assert.deepEqual([findings.map(f => [f.cls, f.text]), open], [[['urgent', "'cfg' 1.0.0, is known malware (GHSA 2222 3333 4444)"]], []])
})

test('the time runs out: said, and what was found stays', async t => {
  const { env } = fakeHome(t), r = project(t, { a: '1.0.0' })
  await look(t, r, { env, answers: { npm: { a: BAD } } })
  const { findings, open } = await look(t, r, { env, limitMs: 5000, answers: { fail: () => 'never' } })
  assert.equal(findings.length, 1)
  assert.ok(open.some(n => ['no-answer', 'timeout'].includes(n.reason)))
})

test('the time runs out between the answer and the findings: the file is not called whole', async t => {
  const { ctx } = await scanIn(project(t, { a: '1.0.0' }).dir, fakeHome(t).env), fetch = service({ npm: { a: BAD } })
  let isAnswered = false
  globalThis.fetch = async (...args) => { const answer = await fetch(...args); isAnswered = true; return answer }
  const { done, targets, notChecked } = await PACKAGES[0].run({ ...ctx, left: () => (isAnswered ? 0 : ctx.left()) })
  assert.deepEqual([done, targets.length, reasons(notChecked)], [[], 1, ['timeout']])
})

test('one lockfile fails, the other succeeds: only the second closes its old findings', async t => {
  const { env } = fakeHome(t), files = Object.fromEntries(Object.entries(MANIFESTS.uv).map(([file, text]) => [`api/${file}`, text])), osv = { ids: { 'click 8.5.1': ['PYSEC-1'] }, records: { 'PYSEC-1': {} } }
  const r = project(t, { a: '1.0.0' }, { files: { ...files, 'api/uv.lock': LOCK.uv, 'web/package-lock.json': npmLock({ b: '1.0.0' }), 'web/package.json': projectOf({ b: '1.0.0' }) } }), directs = said => said.findings.map(f => f.seen.direct).sort()
  assert.deepEqual(directs(await look(t, r, { env, answers: { npm: { a: BAD, b: BAD }, osv } })), ['a', 'b', 'click'])
  // One service fails.
  const service = await look(t, r, { env, answers: { npm: {}, fail: s => s.url === NPM && { status: 500 } } })
  assert.deepEqual([directs(service), reasons(service.open)], [['a', 'b'], ['no-answer']])
  // One file fails; the other one of the same kind does not.
  r.write('web/package-lock.json', '{')
  const file = await look(t, r, { env, answers: { npm: {} } })
  assert.deepEqual([directs(file), reasons(file.open)], [['b'], ['format']])
  // A lockfile that is gone takes its findings along.
  fs.rmSync(`${r.dir}/web/package-lock.json`)
  assert.deepEqual(directs(await look(t, r, { env, answers: { npm: {} } })), [])
})

test('leaving a package out closes no open finding', async t => {
  const other = 'registry=https://npm.example.com/\n', mirror = 'https://npm.example.com/a/-/a-1.0.0.tgz'
  const start = async (packages, answers = { npm: { a: BAD, '@demo/a': BAD, b: BAD } }) => {
    const { env } = fakeHome(t), r = project(t, packages)
    await allow(r, env)
    const { findings } = await look(t, r, { env, answers })
    return { r, env, answers, before: findings.length, again: more => look(t, r, { env, answers, ...more }) }
  }
  const untold = { version: '1.0.0' }
  for (const [what, packages, change] of [
    ['the general registry', { a: untold }, r => r.write('.npmrc', other)], ['the general registry, for one at npmjs', { a: '1.0.0' }, r => r.write('.npmrc', other)], ['a scope', { '@demo/a': '1.0.0' }, r => r.write('.npmrc', `@demo:${other}`)], ['a mirror', { a: '1.0.0' }, r => r.write('package-lock.json', npmLock({ a: { version: '1.0.0', resolved: mirror } }))],
  ]) {
    const { r, before, again } = await start(packages)
    change(r)
    for (const { findings, open } of [await again(), await again()]) {
      assert.deepEqual([before, findings.length, reasons(open)], [1, 1, ['left-out']], what)
      assert.match(open[0].text, /open finding.*'package-lock.json'.*not checked.*dismiss/)
    }
  }
  // As the text says: once it is dismissed, nothing is said any more.
  const judged = await start({ a: '1.0.0' })
  judged.r.write('.npmrc', other)
  judged.r.write('package-lock.json', npmLock({ a: { version: '1.0.0', resolved: mirror } }))
  const { findings: [{ id, rev }], store } = await judged.again()
  store.judge([{ id, rev, as: 'dismissed', reason: 'accepted-risk' }])
  const quiet = await judged.again()
  assert.deepEqual([quiet.findings, quiet.open], [[], []])
  // What it does close: a package that is gone, a git dependency in its place, and one that nothing was found in.
  for (const [what, packages] of [['gone', { b: '1.0.0' }], ['git', { a: { version: '1.0.0', resolved: 'git+ssh://git@github.com/example-org/a.git#abc' } }]]) {
    const { r, again } = await start({ a: '1.0.0' })
    r.write('package-lock.json', npmLock(packages))
    r.write('package.json', projectOf(Object.fromEntries(Object.keys(packages).map(name => [name, '1.0.0']))))
    const { findings, open } = await again()
    assert.ok(!findings.some(f => f.seen.direct === 'a') && !reasons(open).includes('left-out'), what)
  }
  const { r, again } = await start({ a: '1.0.0', c: untold })
  r.write('.npmrc', `${other}replace-registry-host=never\n`)
  assert.equal((await again({ answers: { npm: {} } })).findings.length, 0, 'c had no finding, so a is closed')
  // Another version from the mirror: the finding is about none that is there, and that the new one was not checked is said.
  const moved = await start({ a: '1.0.0', b: '1.0.0' }), fixed = { a: { version: '1.0.2', resolved: mirror.replaceAll('1.0.0', '1.0.2') }, b: '1.0.2' }
  moved.r.write('package-lock.json', npmLock(fixed))
  moved.r.write('package.json', projectOf({ a: '1.0.2', b: '1.0.2' }))
  const after = await moved.again({ answers: { npm: {} } })
  assert.deepEqual([moved.before, after.findings.map(f => f.text), after.open], [2, [], []])
  assert.match(after.quiet.find(n => n.reason === 'other-place').text, /^1 package from other places was not checked/)
  // The old one beside it, further down.
  const both = await start({ a: '1.0.0' })
  both.r.write('package-lock.json', npmLock({ a: fixed.a, c: '1.0.0' }, { root: { dependencies: { a: '1.0.2', c: '1.0.0' } }, more: { 'node_modules/c/node_modules/a': { version: '1.0.0', resolved: mirror } } }))
  assert.deepEqual([reasons((await both.again()).open).includes('left-out')], [true])
  // More packages in one finding than are shown with it.
  const root = { dependencies: { top: '1.0.0' } }, deep = Array.from({ length: 204 }, (_, i) => `deep-${i}`), of = (name, x) => npmLock({ top: entry('top', '1.0.0', { dependencies: Object.fromEntries(deep.map(one => [one, '1'])) }), ...Object.fromEntries(deep.map(one => [one, one === name ? x : '1.0.0'])) }, { root })
  const { env } = fakeHome(t), wide = makeRepo(t, { files: { 'package-lock.json': of(), 'package.json': JSON.stringify(root) } }), answers = { npm: Object.fromEntries(deep.map(one => [one, BAD])) }
  assert.equal((await look(t, wide, { env, answers })).findings.length, 1)
  wide.write('package-lock.json', of('deep-99', { version: '1.0.0', resolved: 'https://npm.example.com/deep-99/-/deep-99-1.0.0.tgz' }))
  assert.deepEqual(reasons((await look(t, wide, { env, answers: { npm: {} } })).open), ['left-out'])
  wide.write('package-lock.json', of('deep-99', { version: '1.0.2', resolved: 'https://npm.example.com/deep-99/-/deep-99-1.0.2.tgz' }))
  const { findings, open } = await look(t, wide, { env, answers: { npm: {} } })
  assert.deepEqual([findings.length, reasons(open)], [0, []])
})

test('one odd file does not stop the others', async t => {
  const lock = { 'web/pnpm-lock.yaml': LOCK.pnpm, 'web/package.json': MANIFESTS.pnpm['package.json'] }, api = { 'api/uv.lock': LOCK.uv, 'api/member/pyproject.toml': MANIFESTS.uv['member/pyproject.toml'] }
  for (const [what, files] of [
    ['overrides', { ...lock, 'web/pnpm-workspace.yaml': 'overrides:\n  foo:\n    bar: 1.0.0\n' }], ['the version', { 'web/pnpm-lock.yaml': 'lockfileVersion:\n  a: 1\n' }], ['a requirement', { ...api, 'api/pyproject.toml': '[project]\nname = "x"\ndependencies = [{ a = "b" }]\n' }],
    ['a dependency', { 'web/package-lock.json': npmLock({ b: '1.0.0' }), 'web/package.json': '{"dependencies":{"b":{"toString":1,"valueOf":1}}}' }], ['lists without an end', { 'web/package-lock.json': npmLock({ b: '1.0.0' }), 'web/package.json': `{"dependencies":{"b":${'['.repeat(2e5)}${']'.repeat(2e5)}}}` }],
  ]) {
    const { findings, open } = await look(t, project(t, { a: '1.0.0' }, { files }), { answers: { npm: { a: BAD } } })
    assert.deepEqual([findings.map(f => f.seen.direct), open.some(n => n.reason === 'error')], [['a'], false], what)
    assert.ok(open.some(n => ['older', 'format', 'not-compared', YES].includes(n.reason)), `${what}: it is said`)
  }
})

test('a file that takes too long is said, and the time holds inside it', async t => {
  const { ctx } = await scanIn(project(t, Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`a${i}`, '1.0.0']))).dir, fakeHome(t).env)
  globalThis.fetch = service({ npm: {} })
  // The time is over as soon as the reader asks.
  const { done, notChecked } = await PACKAGES[0].run({ ...ctx, left: () => (new Error().stack.includes('readLock') ? 0 : ctx.left()) })
  assert.deepEqual([done, reasons(notChecked)], [[], ['timeout']])
})

// ---------------------------------------------------------------- which files there are

test('yarn.lock is named as not available', async t => {
  const others = ['yarn.lock', 'bun.lock', 'deno.lock', 'poetry.lock', 'pdm.lock', 'Pipfile.lock', 'requirements-dev.txt', 'Cargo.lock', 'go.sum', 'Gemfile.lock', 'composer.lock', 'ios/Podfile.lock', 'Package.resolved', 'build.gradle.kts', 'pubspec.lock', 'packages.lock.json']
  const all = await look(t, makeRepo(t, { files: Object.fromEntries(others.map(file => [file, 'x\n'])) }))
  assert.deepEqual([all.findings, all.open, all.sent, all.quiet.length], [[], [], [], others.length])
  for (const file of others) assert.ok(all.quiet.some(n => n.check === 'other-lockfiles' && n.text.includes(`'${file}'`)), file)
  for (const [file, text] of [['package-lock.json', '{"lockfileVersion": 1}'], ['pnpm-lock.yaml', "lockfileVersion: '6.0'\n"], ['uv.lock', 'version = 2\n']]) {
    const { open, quiet, sent } = await look(t, makeRepo(t, { files: { [file]: text } }))
    assert.deepEqual([open, sent, quiet.length], [[], [], 1], file)
    assert.match(quiet[0].text, /does not read version/)
  }
})

test('a lockfile that git ignores is read; a manifest without a lockfile, or outside it, is named; packages and an empty project are not', async t => {
  const answers = { npm: { a: BAD } }
  const ignored = await look(t, project(t, { a: '1.0.0' }, { files: { '.gitignore': 'package-lock.json\n' } }), { answers })
  assert.equal(ignored.findings.length, 1)
  const without = await look(t, makeRepo(t, { files: { 'package.json': projectOf({ a: '1.0.0' }), 'tests/demo/package.json': projectOf({ b: '1.0.0' }) } }))
  assert.deepEqual([without.sent.length, reasons(without.quiet)], [0, ['no-lockfile']])
  lacks(without.quiet[0], 'tests/demo')
  const beside = await look(t, project(t, { a: '1.0.0' }, { files: { 'tools/package.json': projectOf({ b: '1.0.0' }) } }), { answers })
  assert.ok(beside.quiet.some(n => n.reason === 'not-in-lockfile' && n.text.includes("'tools/package.json'")))
  const inside = await look(t, makeRepo(t, { files: { 'package.json': '{ "name": "demo" }', 'node_modules/a/package-lock.json': npmLock({ b: '1.0.0' }) } }), { answers })
  assert.deepEqual([inside.findings, inside.notChecked, inside.sent], [[], [], []])
})

test('dependencies of tools without a lockfile that the doctor reads are named, all of them in one line, and only while no lockfile of theirs is there', async t => {
  const quiet = async files => { const { findings, open, sent, quiet: said } = await look(t, makeRepo(t, { files })); assert.deepEqual([findings, open, sent], [[], [], []]); return said }
  const manifests = {
    'pom.xml': '<project><dependencies><dependency><artifactId>a</artifactId></dependency></dependencies></project>', 'mix.lock': '%{}\n', 'mix.exs': 'defp deps do\n', 'setup.py': "setup(install_requires=['a'])\n", 'setup.cfg': '[options]\ninstall_requires =\n  a\n',
    Pipfile: '[packages]\na = "*"\n', 'Cargo.toml': '[dependencies]\na = "1"\n', Gemfile: "gem 'a'\n", 'composer.json': '{"require":{"a/b":"1"}}',
  }
  const line = names => `the dependencies in ${names} were not checked for known vulnerabilities: there is no lockfile that the doctor reads`
  for (const [file, text] of Object.entries(manifests)) assert.deepEqual((await quiet({ [`api/${file}`]: text })).map(n => [n.reason, n.text]), [['no-lockfile', line(`'api/${file}'`)]], file)
  const all = await quiet({ ...manifests, 'package.json': projectOf({ a: '1.0.0' }) })
  assert.deepEqual(all.map(n => n.reason), ['no-lockfile'])
  assert.match(all[0].text, /^the dependencies in .* and \d+ more were not checked/)
  assert.deepEqual((await quiet({ 'build.gradle': 'x\n' })).map(n => n.reason), ['gradle'])
  // With the lockfile of the tool, here or further up, that one is named and the manifest is not.
  for (const [file, lock, reason] of [['Pipfile', 'Pipfile.lock', 'pipenv'], ['Cargo.toml', 'Cargo.lock', 'cargo'], ['Gemfile', 'Gemfile.lock', 'ruby'], ['composer.json', 'composer.lock', 'composer']]) {
    assert.deepEqual((await quiet({ [`api/${file}`]: manifests[file], [lock]: 'x\n' })).map(n => n.reason), [reason], file)
    assert.deepEqual((await quiet({ [file]: manifests[file], [`other/${lock}`]: 'x\n' })).map(n => n.reason).sort(), [reason, 'no-lockfile'].sort(), file)
  }
  const { quiet: beside } = await look(t, shop(t, 'uv', { Pipfile: manifests.Pipfile }))
  assert.ok(beside.some(n => n.text === line("'Pipfile'")), 'uv.lock says nothing about a Pipfile')
  assert.deepEqual((await quiet({ 'mix.exs': manifests['mix.exs'], 'mix.lock': '%{}\n' })).map(n => n.text), [line("'mix.lock'")])
  // What names no dependency, and what is a test.
  assert.deepEqual(await quiet({ 'setup.cfg': '[flake8]\nmax-line-length = 100\n', 'setup.py': 'from setuptools import setup\nsetup()\n', 'Cargo.toml': '[package]\nname = "a"\n', 'composer.json': '{"name":"a/b"}', 'pom.xml': '<project/>', 'tests/a/pom.xml': manifests['pom.xml'], 'node_modules/a/Gemfile': 'x\n' }), [])
})

test('pyproject.toml: every place that can hold dependencies counts, and a file that is not understood too', async t => {
  const head = '[build-system]\nrequires = ["hatchling"]\n[project]\nname = "x"\n', named = async text => (await look(t, makeRepo(t, { files: { 'pyproject.toml': text } }))).quiet.map(n => n.reason)
  for (const text of [
    `${head}dependencies = ["a"]\n`, `${head}dependencies = [ # why\n  "a",\n]\n`, `${head}dependencies = [\n  # why\n  'a'\n]\n`, `${head}[project.optional-dependencies]\nweb = ["a"]\n`, `${head}[dependency-groups]\ndev = ["a"]\n`, 'dependency-groups = { dev = ["a"] }\n', 'project.dependencies = ["a"]\n',
    '[tool.uv]\ndev-dependencies = ["a"]\n', '[tool.pdm.dev-dependencies]\ntest = ["a"]\n', '[tool.poetry.dependencies]\na = "1"\n', '[tool.poetry.group.dev.dependencies]\na = "1"\n', '[tool.poetry.dev-dependencies]\na = "1"\n', `<<<<<<< HEAD\n${head}dependencies = ["a"]\n`,
  ]) assert.deepEqual(await named(text), ['no-lockfile'], text)
  for (const text of [head, `${head}dependencies = []\n`, `${head}dependencies = [ # none\n]\n[project.optional-dependencies]\nweb = []\n[dependency-groups]\n`, `${head}description = "dependencies = ['a']"\n`, `${head}# dependencies = ["a"]\n`, '[tool.ruff]\nline-length = 100\n']) assert.deepEqual(await named(text), [], text)
})

// ---------------------------------------------------------------- the whole command

test('the whole command: all checks together, --allow-npm-names, --offline', t => {
  const { env, home } = fakeHome(t), r = makeRepo(t, { files: { 'package-lock.json': npmLock({ a: '1.0.0', untold: { version: '1.0.0' } }), 'package.json': projectOf({ a: '1.0.0', untold: '1.0.0' }) } })
  const file = path.join(home, 'answers.json'), run = (...args) => doctor({ ...env, DOCTOR_FAKE_FETCH: file }, ['scan', '--dir', r.dir, ...args], { node: FAKE_FETCH })
  const sent = () => (fs.existsSync(`${file}.sent`) ? fs.readFileSync(`${file}.sent`, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [])
  fs.writeFileSync(file, JSON.stringify({ [`POST ${NPM}`]: { body: { a: [BAD[0]] } } }))
  const items = json => (json.items ?? json.findings).filter(f => f.check === 'packages')
  const offline = run('--offline')
  assert.equal(offline.status, 0, offline.stdout + offline.stderr)
  assert.deepEqual([sent(), JSON.stringify(offline.json).includes('packages needs the network')], [[], true])
  const quick = run('--quick')
  assert.deepEqual([quick.status, sent()], [0, []])
  const first = run()
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.ok(JSON.stringify(items(first.json)).includes("'a' 1.0.0 has 1 known vulnerability"), first.stdout)
  assert.deepEqual(namesSent(sent()), ['a'])
  assert.equal(run('--allow-npm-names').status, 0)
  assert.deepEqual(namesSent(sent()), ['a', 'untold'])
})
