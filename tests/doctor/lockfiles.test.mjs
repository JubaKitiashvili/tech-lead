// tests/doctor/lockfiles.test.mjs
// Reading a lockfile and what stands beside it: which packages, from where, brought by what.
import test from 'node:test'
import assert from 'node:assert/strict'
import { LOCKFILES, lockVersion } from '../../scripts/lib/doctor/lockfiles.mjs'
import { registriesOf } from '../../scripts/lib/doctor/registries.mjs'
import { endOf, inRange, neighbours, NPM, PYTHON } from '../../scripts/lib/doctor/versions.mjs'
import { entry, FILE, leads, LOCK, MANIFESTS, npmLock, projectOf, read } from './packages-fixture.mjs'

const clean = lock => assert.deepEqual([lock.ok, lock.reason, lock.unknownLines, lock.missing, lock.older, lock.unread], [true, undefined, [], 0, [], []])
const namesIn = lock => lock.packages.map(p => `${p.name} ${p.version}`).sort()
// Files by path; those below /home are the owner's. A text that is no text is why it cannot be read.
const settings = (files = {}, env = {}) => {
  const list = isOwners => Object.keys(files).filter(file => file.startsWith('/home/') === isOwners && !file.includes('/more/')).map(file => [file.endsWith('.yaml') ? 'yaml' : 'rc', file]), asked = []
  const read = file => { asked.push(file); const text = files[file]; return typeof text === 'string' ? { ok: true, text } : { ok: false, why: text?.why ?? 'missing' } }
  return { ...registriesOf({ project: list(false), beside: '.npmrc', owner: list(true), env, home: '/home', read }), asked }
}

test('npm: nested versions, a workspace, a link, an alias (npm:other@1), the dev flag', () => {
  const lock = read('npm')
  clean(lock)
  assert.equal(lock.packages.length, 74) // counted in the file: different names and versions below node_modules, without links
  assert.deepEqual([...lock.importers].sort(), ['.', 'apps/api', 'apps/web', 'libs/local'])
  assert.ok(lock.packages.every(p => p.direct.length && !p.isUnsaid), 'something leads to each')
  // Two versions of one name, each to who gets it.
  assert.deepEqual(leads(lock, 'lodash', '4.17.15'), ['. lodash *'])
  assert.deepEqual(leads(lock, 'lodash', '4.17.20'), ['apps/web lodash *'])
  assert.deepEqual(leads(lock, 'minimist', '0.0.8'), ['. mkdirp dev'])
  assert.deepEqual(leads(lock, 'minimist', '1.2.0'), ['apps/web minimist dev *'])
  // apps/web needs demo-api: that one has its own manifest, and what it brings is told there.
  assert.deepEqual(leads(lock, 'express'), ['. express *', 'apps/api express *'])
  assert.deepEqual(leads(lock, 'ms', '2.0.0'), ['. express', 'apps/api express', 'libs/local ms *'])
  // The alias is asked about by its real name, and shown by the one in the manifest.
  assert.deepEqual(leads(lock, 'underscore'), ['. score *'])
  assert.deepEqual(namesIn(lock).filter(name => /demo|local|score /.test(name)), ['underscore 1.12.0'])
})

test('pnpm: two importers, one runtime and one dev, for the same package; peer suffixes (a@1.0.0(b@2.0.0)); braces over several lines; two documents', () => {
  const lock = read('pnpm')
  clean(lock)
  assert.deepEqual(namesIn(lock), ['js-tokens 4.0.0', 'lodash 4.17.15', 'loose-envify 1.4.0', 'minimist 0.0.8', 'minimist 1.2.0', 'mkdirp 0.5.1', 'pnpm 11.1.0', 'react 18.2.0', 'underscore 1.12.0', 'use-sync-external-store 1.2.0'])
  assert.ok(lock.packages.every(p => p.isUnsaid), 'pnpm never says where a package comes from')
  assert.deepEqual(leads(lock, 'minimist', '1.2.0'), ['. minimist *', 'apps/web minimist dev *'])
  assert.deepEqual(leads(lock, 'minimist', '0.0.8'), ['. mkdirp dev'])
  assert.deepEqual(leads(lock, 'underscore'), ['. score *'])
  assert.deepEqual(leads(lock, 'use-sync-external-store'), ['apps/web use-sync-external-store *'])
  assert.deepEqual(leads(lock, 'js-tokens'), ['apps/web react', 'apps/web use-sync-external-store'])
  assert.deepEqual(lock.importers, ['.', 'apps/web', 'libs/ui'])
})

test('pnpm: every document counts: config dependencies, the package manager for development, and one of another version or form is said', () => {
  const first = more => LOCK.pnpm.replace('    configDependencies: {}\n', '    configDependencies:\n      cfg:\n        specifier: 1.0.0\n        version: 1.0.0\n').replace("  pnpm@11.1.0:\n    resolution", "  cfg@1.0.0:\n    resolution: {integrity: sha512-xxx}\n\n  deep@1.0.0:\n    resolution: {integrity: sha512-xxx}\n\n  pnpm@11.1.0:\n    resolution")
    .replace('  pnpm@11.1.0: {}\n', `  cfg@1.0.0:\n    dependencies:\n      deep: ${more}\n\n  deep@1.0.0: {}\n\n  pnpm@11.1.0: {}\n`)
  const lock = read('pnpm', { lock: first('1.0.0') }), before = namesIn(read('pnpm'))
  clean(lock)
  assert.deepEqual(namesIn(lock), [...before, 'cfg 1.0.0', 'deep 1.0.0'].sort())
  assert.deepEqual([leads(lock, 'cfg'), leads(lock, 'deep'), leads(lock, 'pnpm'), lock.importers], [['. cfg *'], ['. cfg'], ['. pnpm dev *'], ['.', 'apps/web', 'libs/ui']])
  assert.deepEqual(['cfg', 'pnpm'].map(name => lock.packages.find(p => p.name === name).isDev), [false, true])
  assert.equal(read('pnpm', { lock: first('2.0.0') }).missing, 1, 'the second document does not help the first')
  // The project may come first too, and a third one counts like the others.
  const [tools, project] = LOCK.pnpm.split(/^---\n/m).filter(Boolean)
  for (const parts of [[project, tools], [tools, project, tools.replaceAll('pnpm', 'more')]]) assert.ok(namesIn(read('pnpm', { lock: parts.map(part => `---\n${part}`).join('') })).includes(parts.length === 3 ? 'more 11.1.0' : 'pnpm 11.1.0'))
  for (const [what, text, reason] of [['another version', tools.replace("'9.0'", "'10.0'"), 'version'], ['no version', tools.replace("lockfileVersion: '9.0'\n", ''), 'format'], ['a list', '- a\n', 'format'], ['another section', `${tools}morePackages: {}\n`, 'lines']]) {
    for (const parts of [[text, project], [project, text]]) assert.deepEqual([read('pnpm', { lock: parts.map(part => `---\n${part}`).join('') })].map(({ ok, reason: why }) => [ok, why]), [[false, reason]], what)
  }
})

test('pnpm: a tarball, a folder and a repository are other places; a package without a snapshot of its own is still read', () => {
  const other = `
  far@https://example.com/far.tgz:
    resolution: {tarball: https://example.com/far.tgz}
    version: 1.0.0

  near@file:vendor/near:
    resolution: {directory: vendor/near, type: directory}

  forked@https://codeload.github.com/example-org/forked/tar.gz/abc:
    resolution: {tarball: https://codeload.github.com/example-org/forked/tar.gz/abc}
    version: 2.0.0

  told@1.0.0:
    resolution: {integrity: sha512-xxx, tarball: https://registry.npmjs.org/told/-/told-1.0.0.tgz}

  lonely@3.0.0:
    resolution: {integrity: sha512-xxx}

snapshots:
`
  const lock = read('pnpm', { lock: LOCK.pnpm.replace(/\nsnapshots:\n(?![^]*\nsnapshots:)/, () => other) })
  assert.deepEqual([lock.ok, lock.leftOut], [true, 3])
  assert.deepEqual(lock.packages.filter(p => !p.isUnsaid).map(p => p.name), ['told'])
  assert.deepEqual(lock.packages.find(p => p.name === 'lonely').direct, [])
})

test('pnpm: what a formatter makes of it: a value on the line below its key', () => {
  const lock = LOCK.pnpm.replace("deprecated: Legacy", 'deprecated:\n      Legacy').replace("specifier: 'catalog:'", "specifier:\n          'catalog:'").replace('engines: { node:', 'cpu:\n      [\n        x64,\n        arm64,\n      ]\n    engines: { node:')
  clean(read('pnpm', { lock }))
  assert.equal(read('pnpm', { lock }).packages.length, 10)
  // A brace that does not end, or something behind it, is not guessed.
  assert.equal(read('pnpm', { lock: LOCK.pnpm.replace('      }\n    engines', '      } more\n    engines') }).reason, 'lines')
  assert.equal(read('pnpm', { lock: LOCK.pnpm.replace('      }\n    engines', '    engines') }).reason, 'lines')
})

// The lockfile of the report: pnpm installs evil, which stands behind a comment that ends at a lone carriage return.
const hidden = end => `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      top:
        specifier: 1.0.0
        version: 1.0.0
packages:
  top@1.0.0:
    resolution: {integrity: sha512-xxx}
  # next${end}  evil@1.0.0:${end}    resolution: {integrity: sha512-xxx}
snapshots:
  top@1.0.0:
    # next${end}    dependencies:${end}      evil: 1.0.0
  # next${end}  evil@1.0.0: {}
`
const ofTop = { 'package.json': projectOf({ top: '1.0.0' }) }

test('pnpm: a lone carriage return ends a line, and a comment with it', () => {
  for (const end of ['\n', '\r', '\r\n']) {
    const lock = read('pnpm', { lock: hidden(end), manifests: ofTop })
    clean(lock)
    assert.deepEqual([namesIn(lock), leads(lock, 'evil')], [['evil 1.0.0', 'top 1.0.0'], ['. top']], JSON.stringify(end))
  }
  // All of it, as an old Mac wrote it.
  clean(read('pnpm', { lock: LOCK.pnpm.replaceAll('\n', '\r') }))
  assert.equal(settings({ 'pnpm-workspace.yaml': '# mine\rregistries:\r  default: https://npm.example.com/\n' }).isOther, true)
})

test('pnpm: U+0085, U+2028 and U+2029 end no line; outside a comment or quotes such a file is not understood', () => {
  for (const odd of ['\x85', '\u2028', '\u2029']) {
    const plain = hidden('\n'), says = lock => { const { ok, reason } = read('pnpm', { lock, manifests: ofTop }); return [ok, reason] }, name = `U+${odd.charCodeAt(0).toString(16)}`
    for (const text of [plain.replace('# next', `# next${odd}more`), plain.replace('sha512-xxx}', `"sha512${odd}xxx"}`), plain.replace('specifier: 1.0.0', `specifier: 1.0.0 # a${odd}b`)]) assert.deepEqual(says(text), [true, undefined], `${name}: ${text}`)
    for (const [from, to] of [
      ['  top@1.0.0:\n    res', `  top@1.0.0:\n    deprecated: old${odd}  evil@2.0.0:\n    res`], ['  top@1.0.0:\n    res', `  top@1.0.0:\n    deprecated: ${odd}old\n    res`], ['  top@1.0.0:\n    res', `  top@1.0.0:\n    deprecated: old\n      and${odd}older\n    res`],
      ['  top@1.0.0:\n    res', `  top@1.0.0:\n    deprecated: |\n      old\n      # and${odd}older\n    res`], ['integrity: sha512-xxx', `integrity: sha512${odd}xxx`], ['{integrity: sha512-xxx', `{integrity${odd}: sha512-xxx`], ['  evil@1.0.0: {}', `  evil@1.0.0${odd}: {}`], ['  evil@1.0.0: {}', `  evil@1.0.0: {}${odd}`],
      ['importers:', `${odd}importers:`], ['snapshots:', `${odd}\nsnapshots:`],
    ]) {
      assert.ok(plain.includes(from))
      assert.deepEqual(says(plain.replace(from, () => to)), [false, 'lines'], `${name}: ${JSON.stringify(to)}`)
    }
  }
})

test('the version of a lockfile is not taken from a comment', () => {
  for (const odd of ['\u2028', '\u2029']) {
    assert.deepEqual(lockVersion('pnpm', `${LOCK.pnpm}# x${odd}lockfileVersion: '6.0'\n`), { version: '9.0', isRead: true })
    assert.deepEqual(lockVersion('uv', `# x${odd}version = 2\n${LOCK.uv}`), { version: '1', isRead: true })
  }
  assert.deepEqual(lockVersion('uv', `# x\rversion = 2\n${LOCK.uv}`), { version: '1', isRead: true })
})

test('uv: extras, dependency groups as dev, a git source, a workspace member', () => {
  const lock = read('uv')
  clean(lock)
  assert.deepEqual(lock.importers.sort(), ['.', 'member'])
  assert.deepEqual(namesIn(lock), ['anyio 4.16.0', 'cachetools 7.2.0', 'certifi 2026.11.20', 'click 8.5.1', 'colorama 0.4.6', 'h11 0.16.0', 'httpcore 1.0.9', 'idna 3.22', 'typing-extensions 4.16.0'])
  assert.deepEqual(leads(lock, 'anyio'), ['. httpcore'], 'only the extra brings it')
  assert.deepEqual(leads(lock, 'colorama'), ['. colorama dev *'])
  assert.deepEqual(leads(lock, 'h11'), ['. h11 dev *', '. httpcore'])
  assert.deepEqual(leads(lock, 'cachetools'), ['member cachetools *'])
  // Python names have one spelling, which GitHub's alerts are compared with.
  const spelled = read('uv', { lock: LOCK.uv.replaceAll('"typing-extensions"', '"Typing_Extensions"') })
  assert.deepEqual([namesIn(spelled).at(-1), leads(spelled, 'typing-extensions')], ['typing-extensions 4.16.0', leads(lock, 'typing-extensions')])
  // Another place, and what a package from there brings.
  const elsewhere = read('uv', { lock: LOCK.uv.replace(/(name = "httpcore"\nversion = "1\.0\.9"\nsource = )\{.*\}/, '$1{ git = "https://github.com/encode/httpcore?rev=1.0.9#abc" }').replace(/(name = "click"\nversion = "8\.5\.1"\nsource = )\{.*\}/, '$1{ registry = "https://pypi.example.com/simple" }') })
  assert.deepEqual([elsewhere.ok, elsewhere.leftOut], [true, 2])
  assert.ok(!elsewhere.packages.some(p => ['httpcore', 'click'].includes(p.name)))
  assert.deepEqual(leads(elsewhere, 'certifi'), ['. httpcore'])
})

test('uv: a name among the members is a member only when it is a folder here', () => {
  const lock = read('uv', { lock: LOCK.uv.replace(/members = \[/, 'members = [\n    "click",') })
  assert.deepEqual(leads(lock, 'click'), leads(read('uv'), 'click'))
  assert.deepEqual(namesIn(lock), namesIn(read('uv')))
  // uv takes a source with a registry as that, whatever else it holds.
  for (const members of ['["demo", "x"]', '[]']) {
    const odd = `version = 1\n[manifest]\nmembers = ${members}\n${['demo', 'x'].map((name, i) => `[[package]]\nname = "${name}"\nversion = "1.0"\nsource = { ${i ? 'registry = "https://pypi.org/simple", ' : ''}virtual = "." }\n${i ? '' : 'dependencies = [{ name = "x" }]\n'}`).join('')}`
    const { ok, packages, importers } = read('uv', { lock: odd, manifests: {} })
    assert.deepEqual([ok, packages.map(p => `${p.name} ${p.direct.map(d => d.name)}`), importers], [true, ['x x'], ['.']], members)
  }
})

test('uv: a wheel or sdist that is not the file of this name and version at files.pythonhosted.org is misplaced', () => {
  const files = 'https://files.pythonhosted.org/packages/a1/b2/c3', lockWith = (rest, { name = 'good-lib', version = '1.0.0', registry = 'https://pypi.org/simple' } = {}) => `version = 1\n[[package]]\nname = "${name}"\nversion = "${version}"\nsource = { registry = "${registry}" }\n${rest}\n[[package]]\nname = "demo"\nversion = "0.1.0"\nsource = { virtual = "." }\ndependencies = [{ name = "${name}" }]\n`
  const from = (...args) => { const { ok, packages, misplaced, leftOut } = read('uv', { lock: lockWith(...args), manifests: {} }); return ok ? (packages.length ? 'pypi' : misplaced ? 'misplaced' : leftOut ? 'elsewhere' : 'lost') : 'not read' }
  const wheel = (...urls) => `wheels = [${urls.map(url => `{ url = "${url}", hash = "sha256:00" }`).join(', ')}]`, sdist = url => `sdist = { url = "${url}", hash = "sha256:00" }`, good = `${files}/good_lib-1.0.0-py3-none-any.whl`
  for (const [rest, more] of [
    [''], [wheel(good)], [`${sdist(`${files}/good_lib-1.0.0.tar.gz`)}\n${wheel(good, `${files}/good_lib-1.0.0-2-cp312-cp312-macosx_11_0_arm64.whl`)}`], [sdist(`${files}/Good.Lib-1.0.zip`)], [sdist(`${files}/good__lib-1.0.0.tar.gz`)], [sdist(`${files}/good-lib-1.0.0.tar.bz2`)],
    [sdist(`${files}/lib2-3-1.0.0-beta.2.tar.gz`), { name: 'lib2-3', version: '1.0.0b2' }], [wheel(`${files}/good_lib-1%212.0-py3-none-any.whl`), { version: '1!2.0' }],
  ]) assert.equal(from(rest, more), 'pypi', rest)
  for (const rest of [
    wheel('http://127.0.0.1:8931/good_lib-1.0.0-py3-none-any.whl'), wheel(good, good.replace('files.pythonhosted.org', 'files.example.com')), sdist('https://files.example.com/good_lib-1.0.0.tar.gz'), `${sdist('https://files.example.com/good_lib-1.0.0.tar.gz')}\n${wheel(good)}`,
    wheel(good.replace('https:', 'http:')), wheel(good.replace('.org/', '.org:8443/')), wheel(good.replace('.org/', '.org.example.com/')), wheel(good.replace('https://', 'https://me:pw@')), wheel(good.replace('https://', 'https://files.pythonhosted.org@example.com/')), wheel('git+https://files.pythonhosted.org/good_lib-1.0.0-py3-none-any.whl'),
    wheel(`${files}/evil-1.0.0-py3-none-any.whl`), wheel(`${files}/good_lib-0.9.0-py3-none-any.whl`), wheel(`${files}/good_lib-1.0.0.whl`), sdist(`${files}/good-lib-extra-1.0.0.tar.gz`), sdist(`${files}/good_lib-1.0.1.tar.gz`), wheel(`${files}/good_lib-1.0.0-py3-none-any.whl%2f..%2fevil-1.0.0-py3-none-any.whl`), wheel(`${files}/%zz`),
    'wheels = [{ path = "good_lib-1.0.0-py3-none-any.whl" }]', 'sdist = { path = "good_lib-1.0.0.tar.gz" }', 'wheels = [{ filename = "good_lib-1.0.0-py3-none-any.whl" }]',
  ]) assert.equal(from(rest), 'misplaced', rest)
  assert.deepEqual([from('wheels = "x"'), from('sdist = "x"'), from('wheels = ["x"]')], ['not read', 'not read', 'not read'])
  assert.equal(from(wheel('https://pypi.example.com/good_lib-1.0.0-py3-none-any.whl'), { registry: 'https://pypi.example.com/simple' }), 'elsewhere')
})

test('npm: a bundled package comes from where the package that holds it comes from', () => {
  const holder = 'node_modules/holder', bundled = { version: '1.0.0', inBundle: true }, more = { [`${holder}/node_modules/one`]: bundled, [`${holder}/node_modules/one/node_modules/two`]: bundled, [`${holder}/node_modules/@demo/three`]: bundled }
  const from = (resolved, registries) => { const { packages, leftOut, misplaced } = read('npm', { lock: npmLock({ holder: { version: '1.0.0', resolved } }, { more }), manifests: {}, registries }); return [packages.map(p => `${p.name}${p.isUnsaid ? '?' : ''}`), leftOut, misplaced] }
  assert.deepEqual(from(entry('holder', '1.0.0').resolved), [['holder', 'one', 'two', '@demo/three'], 0, 0])
  assert.deepEqual(from(entry('holder', '1.0.0').resolved, settings({ '.npmrc': '@demo:registry=https://npm.example.com/' })), [['holder', 'one', 'two'], 1, 0])
  assert.deepEqual([from(undefined), from('git+ssh://git@github.com/example-org/holder.git#abc'), from(entry('holder', '2.0.0').resolved)], [[['holder?', 'one?', 'two?', '@demo/three?'], 0, 0], [[], 4, 0], [[], 0, 4]])
  // One that the project itself bundles, and one that says so without a holder.
  assert.deepEqual(read('npm', { lock: npmLock({ alone: bundled }), manifests: {} }).packages.map(p => p.isUnsaid), [true])
})

test('npm: a bundled package without an address is sent only when every package that holds it is', () => {
  const ui = 'node_modules/@acme/ui', one = `${ui}/node_modules/one`, two = `${one}/node_modules/two`, inBundle = { version: '1.0.0', inBundle: true }, told = name => entry(name, '1.0.0', { inBundle: true })
  const from = (more, files, holder = '1.0.0') => { const { packages, leftOut, byRegistry } = read('npm', { lock: npmLock({ '@acme/ui': holder }, { more }), manifests: {}, registries: settings(files) }); return [packages.map(p => `${p.name}${p.isUnsaid ? '?' : ''}`), leftOut, byRegistry.map(p => p.name).sort()] }
  const acme = { '.npmrc': '@acme:registry=https://npm.example.com/' }, out = [[], 3, ['@acme/ui', 'one', 'two']]
  assert.deepEqual(from({ [one]: inBundle, [two]: inBundle }, {}), [['@acme/ui', 'one', 'two'], 0, []])
  assert.deepEqual(from({ [one]: inBundle, [two]: inBundle }, acme), out)
  assert.deepEqual(from({ [two]: inBundle }, acme), [[], 2, ['@acme/ui', 'two']], 'one in the middle is missing')
  // npm writes the address of what the project itself bundles: then that counts, and the scope of its own name.
  assert.deepEqual(from({ [one]: told('one'), [two]: inBundle }, acme), [['one', 'two'], 1, ['@acme/ui']])
  assert.deepEqual(from({ [one]: told('one') }, {}, { version: '1.0.0' }), [['@acme/ui?', 'one'], 0, []])
  assert.deepEqual(from({ [`${ui}/node_modules/@acme/b`]: told('@acme/b') }, acme), [[], 2, ['@acme/b', '@acme/ui']])
  assert.deepEqual(from({ [one]: { ...inBundle, resolved: 'git+ssh://git@github.com/example-org/one.git#abc' } }, {}, { version: '1.0.0' }), [['@acme/ui?'], 1, []])
  // In the middle of the chain.
  const middle = `${ui}/node_modules/@demo/b`
  assert.deepEqual(from({ [middle]: inBundle, [`${middle}/node_modules/two`]: inBundle }, { '.npmrc': '@demo:registry=https://npm.example.com/' }), [['@acme/ui'], 2, ['@demo/b', 'two']])
})

test('what a registry leaves out is told by name, git and file dependencies are not', () => {
  const packages = { a: '1.0.0', '@demo/b': '1.0.0', mirror: { version: '1.0.0', resolved: 'https://npm.example.com/mirror/-/mirror-1.0.0.tgz' }, git: { version: '1.0.0', resolved: 'git+ssh://git@github.com/example-org/git.git#abc' }, file: { version: '1.0.0', resolved: 'file:file.tgz' }, unsaid: { version: '1.0.0' } }
  const names = files => read('npm', { lock: npmLock(packages), manifests: {}, registries: settings(files) }).byRegistry.map(p => `${p.name} ${p.version}`).sort()
  assert.deepEqual([names({}), names({ '.npmrc': '@demo:registry=https://npm.example.com/' }), names({ '.npmrc': 'registry=https://npm.example.com/' }), names({ '.npmrc': 'registry=https://npm.example.com/\nreplace-registry-host=never' })],
    [['mirror 1.0.0'], ['@demo/b 1.0.0', 'mirror 1.0.0'], ['@demo/b 1.0.0', 'a 1.0.0', 'mirror 1.0.0', 'unsaid 1.0.0'], ['mirror 1.0.0', 'unsaid 1.0.0']])
  assert.deepEqual(read('uv', { lock: LOCK.uv.replace(/(name = "click"\nversion = "8\.5\.1"\nsource = )\{.*\}/, '$1{ registry = "https://pypi.example.com/simple" }') }).byRegistry, [{ name: 'click', version: '8.5.1' }])
})

test('a package called constructor; conflict markers; a line of another form; broken JSON: never ok and never quoted', () => {
  const odd = read('npm', { lock: npmLock({ constructor: '1.0.0', '__proto__x': '1.0.0' }), manifests: { 'package.json': projectOf({ constructor: '1.0.0', '__proto__x': '1.0.0' }) } })
  clean(odd)
  assert.deepEqual(leads(odd, 'constructor'), ['. constructor *'])
  const pnpm = LOCK.pnpm.replaceAll('js-tokens', 'constructor')
  assert.deepEqual(leads(read('pnpm', { lock: pnpm }), 'constructor'), ['apps/web react', 'apps/web use-sync-external-store'])

  const marked = text => text.replace(/(\n[^\n]*lodash[^\n]*\n|\n\[\[package\]\]\n)/, '\n<<<<<<< HEAD$1=======$1>>>>>>> quoted-branch\n')
  for (const kind of ['npm', 'pnpm', 'uv']) {
    const lock = read(kind, { lock: marked(LOCK[kind]) })
    assert.deepEqual([lock.ok, ['format', 'lines'].includes(lock.reason)], [false, true], kind)
    assert.ok(!JSON.stringify(lock).includes('quoted'), `${kind}: nothing of the file`)
    if (kind !== 'npm') assert.ok(lock.unknownLines.length, `${kind}: the lines`)
  }
  // One line that nobody knows, at a place that is told, and all the others are still read.
  const at = LOCK.pnpm.split('\n').indexOf('  apps/web:') + 1
  const strange = read('pnpm', { lock: LOCK.pnpm.replace('\n  apps/web:\n', '\n  apps/web: &anchor\n') })
  assert.deepEqual([strange.ok, strange.reason, strange.unknownLines.includes(at)], [false, 'lines', true])
  // A name that is there twice, as a merge can leave it.
  assert.equal(read('pnpm', { lock: LOCK.pnpm.replace('  lodash@4.17.15: {}\n', '  lodash@4.17.15: {}\n\n  lodash@4.17.15: {}\n') }).reason, 'lines')
  assert.equal(read('uv', { lock: LOCK.uv.replace('name = "certifi"\n', 'name = "certifi"\nname = "other"\n') }).reason, 'lines')
  // A section of a later format can lead to packages.
  assert.equal(read('pnpm', { lock: `${LOCK.pnpm}\nmorePackages:\n  a@1.0.0: {}\n` }).ok, false)
  assert.equal(read('uv', { lock: `${LOCK.uv}\n[[extra-package]]\nname = "x"\n` }).ok, false)
  for (const [kind, lock] of [['npm', '{"lockfileVersion": 3, "packages": {"quoted": '], ['npm', '[]'], ['npm', '{"lockfileVersion": 3}'], ['npm', ''], ['pnpm', ''], ['uv', ''], ['npm', npmLock({ a: { version: ['1'] } })], ['npm', npmLock({}, { more: { 'node_modules/a': 'x' } })]]) {
    assert.equal(read(kind, { lock }).ok, false, `${kind}: ${lock.slice(0, 40)}`)
  }
})

test('a value of another form costs nothing but itself', () => {
  const says = (kind, options) => { const { ok, reason, older, packages } = read(kind, options); return [ok, reason, older.length > 0, packages.length > 0] }
  const manifests = (kind, file, text) => ({ manifests: { ...MANIFESTS[kind], [file]: text } })
  assert.deepEqual(says('pnpm', manifests('pnpm', 'pnpm-workspace.yaml', `${MANIFESTS.pnpm['pnpm-workspace.yaml']}  foo:\n    bar: 1.0.0\n`)), [true, undefined, true, true])
  assert.deepEqual(says('npm', manifests('npm', 'package.json', '{"dependencies":{"b":{"toString":1,"valueOf":1}}}')), [true, undefined, true, true])
  assert.deepEqual(says('uv', manifests('uv', 'pyproject.toml', '[project]\nname = "x"\ndependencies = [{ a = "b" }]\n')), [true, undefined, true, true])
  assert.deepEqual(says('pnpm', { lock: 'lockfileVersion:\n  a: 1\n' }), [false, 'format', false, false])
  assert.deepEqual(lockVersion('npm', '{"config":{"lockfileVersion":1},"lockfileVersion":3}'), { version: '3', isRead: true })
  assert.deepEqual(says('npm', { lock: '{"lockfileVersion":{"toString":1},"packages":{}}' }), [false, 'format', false, false])
  assert.equal(says('uv', { lock: LOCK.uv.replace('version = 1\n', 'version = { a = "b" }\n') })[1], 'format')
  assert.equal(says('uv', { lock: `${LOCK.uv}\n[manifest]\ndependency-groups = { dev = [{ name = { a = "b" }, extras = [{ a = "b" }] }] }\n` })[0], false)
  // What cannot be handled at all, here lists in lists without an end, is this file and no error.
  assert.deepEqual(says('npm', manifests('npm', 'package.json', `{"dependencies":{"b":${'['.repeat(2e5)}${']'.repeat(2e5)}}}`))[0], false)
})

test('a dependency that the lockfile does not hold is counted, an optional one is not', () => {
  const root = { dependencies: { a: '1.0.0', gone: '1.0.0' }, optionalDependencies: { 'only-linux': '1.0.0' } }
  const lock = read('npm', { lock: npmLock({ a: entry('a', '1.0.0', { dependencies: { 'also-gone': '1' }, peerDependencies: { peer: '1' } }) }, { root }), manifests: { 'package.json': JSON.stringify(root) } })
  assert.deepEqual([lock.ok, lock.missing], [true, 2])
  assert.equal(read('pnpm', { lock: LOCK.pnpm.replace('      js-tokens: 4.0.0', '      js-tokens: 4.0.1') }).missing, 1)
  assert.equal(read('uv', { lock: LOCK.uv.replace('    { name = "idna" },\n', '    { name = "idna2" },\n') }).missing, 1)
})

test('an optional peer does not bring a package when something else does', () => {
  const root = { dependencies: { a: '1.0.0', b: '1.0.0' } }, peer = { peerDependencies: { c: '*' }, peerDependenciesMeta: { c: { optional: true } } }
  const withB = more => read('npm', { lock: npmLock({ a: entry('a', '1.0.0', peer), b: entry('b', '1.0.0', more), c: '1.0.0' }, { root }), manifests: { 'package.json': JSON.stringify(root) } })
  assert.deepEqual(leads(withB({ dependencies: { c: '1' } }), 'c'), ['. b'])
  assert.deepEqual(leads(withB({}), 'c'), ['. a'])
})

test('the direct dependencies of a package come in the order of their way to it, the shortest first', () => {
  const needs = (name, on) => [name, entry(name, '1.0.0', { dependencies: { [on]: '1' } })], root = { dependencies: { a: '1.0.0', b: '1.0.0', c: '1.0.0', deep: '1.0.0' } }
  const lock = npmLock({ ...Object.fromEntries([needs('a', 'x'), needs('x', 'y'), needs('y', 'deep'), needs('b', 'y'), needs('c', 'deep')]), deep: '1.0.0' }, { root })
  const { packages } = read('npm', { lock, manifests: { 'package.json': JSON.stringify(root) } })
  assert.deepEqual(packages.find(p => p.name === 'deep').direct.map(d => d.name), ['deep', 'c', 'b', 'a'])
})

test('versions of the formats: npm 2 and 3, pnpm 9, uv 1', () => {
  assert.deepEqual(Object.values(FILE).map(name => LOCKFILES[name]), Object.keys(FILE))
  for (const [kind, version, isRead] of [['npm', 1, false], ['npm', 2, true], ['npm', 3, true], ['npm', 4, false], ['pnpm', '6.0', false], ['pnpm', '9.0', true], ['pnpm', '10.0', false], ['uv', 1, true], ['uv', 2, false]]) {
    const lock = { npm: LOCK.npm.replace('"lockfileVersion": 3', `"lockfileVersion": ${version}`), pnpm: LOCK.pnpm.replaceAll("'9.0'", `'${version}'`), uv: LOCK.uv.replace('version = 1', `version = ${version}`) }[kind]
    assert.deepEqual(lockVersion(kind, lock), { version: `${version}`, isRead }, `${kind} ${version}`)
    const { ok, reason, packages } = read(kind, { lock })
    assert.deepEqual([ok, reason, packages.length > 0], isRead ? [true, undefined, true] : [false, 'version', false], `${kind} ${version}`)
  }
})

// ---------------------------------------------------------------- the manifest beside it

const older = (kind, file, change, more) => {
  const manifests = { ...MANIFESTS[kind], [file]: change(MANIFESTS[kind][file]) }
  assert.notEqual(manifests[file], MANIFESTS[kind][file], 'the test changed something')
  return read(kind, { manifests, ...more })
}
const json = change => text => { const table = JSON.parse(text); change(table); return JSON.stringify(table) }

test('older: a new name, ^1 changed to ^2, a package moved from development to production, a removed one', () => {
  for (const kind of ['npm', 'pnpm']) {
    assert.deepEqual(older(kind, 'package.json', json(m => { m.dependencies.fresh = '1' })).older, ['fresh'], kind)
    assert.deepEqual(older(kind, 'apps/web/package.json', json(m => { m.devDependencies.minimist = '^2.0.0' })).older, ['minimist'], kind)
    assert.deepEqual(older(kind, 'package.json', json(m => { delete m.dependencies.lodash })).older, ['lodash'], kind)
    const moved = older(kind, 'package.json', json(m => { m.dependencies.mkdirp = '0.5.1'; delete m.devDependencies }))
    assert.ok(moved.older.includes('mkdirp'), kind)
    // The lockfile still says development, for it and for what it brings.
    assert.deepEqual([leads(moved, 'mkdirp'), leads(moved, 'minimist', '0.0.8')], [['. mkdirp *'], ['. mkdirp']], kind)
  }
  assert.deepEqual(older('uv', 'pyproject.toml', text => text.replace('"Click"', '"click", "fresh>=2"')).older, ['fresh'])
  assert.deepEqual(older('uv', 'pyproject.toml', text => text.replace('"httpcore>=1"', '"httpcore>=2"')).older, ['httpcore'])
  assert.ok(older('uv', 'pyproject.toml', text => text.replace('"Click"', '"click", "colorama>=0.4"')).older.includes('colorama'))
})

test('not older: a name in two sections, a pnpm override, uv spelling, a manifest that is dynamic', () => {
  const twice = { dependencies: { a: '1.0.0' }, devDependencies: { a: '1.0.0', b: '1.0.0' } }
  assert.deepEqual(read('npm', { lock: npmLock({ a: '1.0.0', b: '1.0.0' }, { root: { dependencies: { a: '1.0.0' }, devDependencies: { b: '1.0.0' } } }), manifests: { 'package.json': JSON.stringify(twice) } }).older, [])
  // pnpm writes the version of the override for the dependency itself.
  const overridden = json(m => { m.dependencies.lodash = '^4.0.0' })
  const lock = LOCK.pnpm.replace('  loose-envify: 1.4.0\n', '  loose-envify: 1.4.0\n  lodash: 4.17.15\n'), workspace = `${MANIFESTS.pnpm['pnpm-workspace.yaml']}  lodash: 4.17.15\n`
  assert.deepEqual(older('pnpm', 'package.json', overridden, { lock, manifests: { ...MANIFESTS.pnpm, 'package.json': overridden(MANIFESTS.pnpm['package.json']), 'pnpm-workspace.yaml': workspace } }).older, [])
  assert.deepEqual(older('pnpm', 'pnpm-workspace.yaml', text => text.replace('loose-envify: 1.4.0', 'loose-envify: 1.5.0')).older, ['loose-envify'])
  assert.deepEqual(older('pnpm', 'pnpm-workspace.yaml', text => text.replace('react: ^18.2.0', 'react: ^19.0.0')).older, ['react'])
  assert.deepEqual(older('uv', 'pyproject.toml', text => text.replace('httpcore[asyncio] <2, >=1', 'HTTPcore[ASYNCIO]>=1,<2 ; python_version > "3"').replace('"Click"', '"CLICK"')).older, [])
  assert.deepEqual(older('uv', 'pyproject.toml', text => text.replace('dependencies = ["httpcore>=1", "Click", "demo-member"]', 'dynamic = ["dependencies"]')).older, [])
})

test('a manifest that cannot be read is said, one that belongs to nobody here is not', () => {
  assert.deepEqual(older('npm', 'apps/web/package.json', () => '{ "name": ').unread, ['apps/web/package.json'])
  assert.deepEqual(older('uv', 'pyproject.toml', text => `<<<<<<< HEAD\n${text}`).unread, ['pyproject.toml'])
  assert.deepEqual(read('pnpm', { manifests: {} }).unread, ['package.json'])
})

// ---------------------------------------------------------------- where a package comes from

test('registries: another one in any file or variable counts, and none lifts it; scopes; token lines are skipped', () => {
  const token = ['//registry.npmjs.org/:_auth', 'Token=x'].join(''), other = 'registry=https://npm.example.com/', npmjs = 'registry=https://registry.npmjs.org/', mine = '/home/.npmrc', yaml = 'pnpm-workspace.yaml'
  for (const [files, isOther, scopes = [], env] of [
    [{}, false], [{ '.npmrc': `${token}\n; ${other}\n#${other}\n\nsave-exact=true\nregistry-supports-time-field=true\n${npmjs}`, [mine]: `${token.replace('=x', '=${TOKEN}')}\r\n${npmjs}\r\n`, [yaml]: 'packages:\n  - libs/*\n' }, false],
    [{ '.npmrc': 'registry = "https://npm.example.com/"' }, true], [{ '.npmrc': 'registry=${NPM_REGISTRY}' }, true], [{ '.npmrc': 'registry=https://registry.npmjs.org.example.com/' }, true], [{ '.npmrc': 'registry=https://registry.npmjs.org/company/' }, true],
    [{ '.npmrc': `${npmjs} ; mine` }, true], [{ '.npmrc': 'registry=' }, true], [{ '.npmrc': 'registry' }, true],
    // The project names npmjs, the owner a private one, and the other way round.
    [{ '.npmrc': npmjs, [mine]: other }, true], [{ '.npmrc': other, [mine]: npmjs }, true], [{ '.npmrc': `${other}\n${npmjs}` }, true], [{ [mine]: other }, true, [], { npm_config_registry: 'https://registry.npmjs.org/' }],
    [{ [mine]: '@Demo:registry=https://npm.example.com/', '.npmrc': `@demo:${npmjs}` }, false, ['@demo']], [{ '.npmrc': `@demo:${npmjs}` }, false],
    [{ [yaml]: 'registries:\n  default: https://npm.example.com/\n  "@demo": https://npm.example.com/\n' }, true, ['@demo']], [{ [yaml]: 'registry: https://npm.example.com/\n', '.npmrc': npmjs }, true], [{ [yaml]: 'registry:\n  url: https://registry.npmjs.org/\n' }, true],
    [{ '/home/.config/pnpm/config.yaml': '"registry": https://npm.example.com/\n' }, true], [{ [yaml]: 'namedRegistries:\n  work: https://npm.example.com/\n' }, true],
    [{}, true, [], { NPM_CONFIG_REGISTRY: 'https://npm.example.com/' }], [{}, true, [], { pnpm_config_registry: 'https://npm.example.com/' }], [{}, false, ['@demo'], { 'npm_config_@demo:registry': 'https://npm.example.com/' }],
    // A place that the owner names is read.
    [{ [mine]: 'prefix=~/more', '/home/more/etc/npmrc': other }, true], [{ [mine]: 'prefix = "${HOME}/more"', '/home/more/etc/npmrc': other }, true], [{ '/home/more/npmrc': other }, true, [], { npm_config_userconfig: '/home/more/npmrc' }], [{ '/home/more/npmrc': other }, true, [], { NPM_CONFIG_GLOBALCONFIG: '/home/more/npmrc' }],
    [{ '/home/more/etc/npmrc': other }, true, [], { PATH: '/usr/bin:/home/more/bin/' }], [{ '/home/more/etc/npmrc': other }, true, [], { PREFIX: '/home/more' }], [{ '/home/.config/pnpm/config.yaml': 'npmrcAuthFile:\n  ~/more/npmrc # mine\n', '/home/more/npmrc': other }, true],
    [{ [mine]: 'prefix=/home/more' }, false],
  ]) {
    const got = settings(files, env)
    assert.deepEqual([got.isOther, [...got.scopes], got.isUnread], [isOther, scopes, false], JSON.stringify([files, env]))
  }
})

test('registries: npm replaces the host of npmjs by another general registry of its own settings, unless every one says never', () => {
  const other = 'registry=https://npm.example.com/', never = 'replace-registry-host=never', mine = '/home/.npmrc'
  for (const [files, isReplaced, env] of [
    [{}, false], [{ '.npmrc': 'registry=https://registry.npmjs.org/' }, false], [{ '.npmrc': '@demo:registry=https://npm.example.com/' }, false], [{ '.npmrc': other }, true], [{ 'libs/.npmrc': other }, true], [{ [mine]: other }, true], [{}, true, { NPM_CONFIG_REGISTRY: 'https://npm.example.com/' }],
    // What only pnpm reads does not steer npm.
    [{ 'pnpm-workspace.yaml': 'registry: https://npm.example.com/\n' }, false], [{ '/home/.config/pnpm/rc': other }, false], [{}, false, { pnpm_config_registry: 'https://npm.example.com/' }],
    [{ '.npmrc': `${other}\n${never}` }, false], [{ '.npmrc': `${never}\n${other}` }, false], [{ '.npmrc': `${other}\n replace-registry-host = "never" ` }, false], [{ [mine]: `${other}\n${never}` }, false], [{ [mine]: other, '.npmrc': never }, false], [{ '.npmrc': other }, false, { npm_config_replace_registry_host: 'never' }], [{ '.npmrc': other }, false, { 'NPM_CONFIG_REPLACE-REGISTRY-HOST': 'never' }],
    // Another word, or a place or a form that npm does not take it from.
    ...['npmjs', 'always', 'registry.npmjs.org', '', 'Never', 'never ; mine', '${HOW}'].map(value => [{ '.npmrc': `${other}\nreplace-registry-host=${value}` }, true]),
    [{ '.npmrc': `${other}\nreplace_registry_host=never` }, true], [{ '.npmrc': `${other}\nreplaceRegistryHost=never` }, true], [{ '.npmrc': `${other}\n[more]\n${never}` }, true], [{ '.npmrc': `${other}\n#${never}` }, true], [{ '.npmrc': other, 'libs/.npmrc': never }, true], [{ '.npmrc': other, '/home/.config/pnpm/rc': never }, true],
    [{ '.npmrc': other, 'pnpm-workspace.yaml': 'replace-registry-host: never\n' }, true], [{ '.npmrc': other }, true, { pnpm_config_replace_registry_host: 'never' }],
    // Two places that do not agree.
    [{ '.npmrc': `${other}\n${never}`, [mine]: 'replace-registry-host=npmjs' }, true], [{ '.npmrc': `${other}\n${never}\nreplace-registry-host=always` }, true], [{ '.npmrc': `${other}\n${never}` }, true, { npm_config_replace_registry_host: 'npmjs' }],
  ]) assert.equal(settings(files, env).isReplaced, isReplaced, JSON.stringify([files, env]))
  // pnpm takes an address as it stands.
  const told = 'told@1.0.0:\n    resolution: {integrity: sha512-xxx, tarball: https://registry.npmjs.org/told/-/told-1.0.0.tgz}\n\n'
  assert.deepEqual(read('pnpm', { lock: LOCK.pnpm.replace('underscore@1.12.0:\n    res', () => `${told}  underscore@1.12.0:\n    res`), registries: settings({ '.npmrc': other }) }).packages.map(p => p.name), ['told'])
})

test('registries: every doubt says that not all settings are known', () => {
  const mine = '/home/.npmrc', config = '/home/.config/pnpm/config.yaml', yaml = 'pnpm-workspace.yaml', there = { '/home/more/npmrc': '', '/home/more/etc/npmrc': '' }
  for (const [files, env] of [
    // A file that cannot be read, or not all of it.
    [{ [mine]: { why: 'link' } }], [{ '.npmrc': { why: 'too-big' } }], [{ [yaml]: { why: 'special' } }], [{ [mine]: 'prefix=/home/more', '/home/more/etc/npmrc': { why: 'link' } }], [{ '.npmrc': `registry=${'x'.repeat(6000)}` }],
    [{ [yaml]: '<<<<<<< HEAD\n' }], [{ [config]: 'registries: &all\n  default: https://registry.npmjs.org/\n' }], [{ [config]: 'registries: https://registry.npmjs.org/\n' }],
    // A place that is more or less than a path.
    ...['globalconfig=~/more/npmrc ; mine', 'globalconfig = ~/more/npmrc # mine', 'prefix=~/more ; mine', 'prefix="~/more" ; mine', 'prefix=', 'prefix', 'globalconfig=""', 'prefix=${SOMEWHERE}', 'globalconfig=more/npmrc', 'prefix[]=/home/more', 'npmrc-auth-file=~other/npmrc'].map(text => [{ ...there, [mine]: text }]),
    ...['npmrcAuthFile:', 'npmrcAuthFile: >-\n  ~/more/npmrc', 'npmrcAuthFile: [~/more/npmrc]', 'globalconfig: more/npmrc'].map(text => [{ ...there, [config]: `${text}\n` }]),
    [{}, { npm_config_userconfig: 'more/npmrc' }], [{}, { npm_config_prefix: '' }],
    // A named file that is missing, also when it was looked for before.
    [{ [mine]: 'globalconfig=~/more/npmrc' }], [{ [mine]: 'userconfig=~/more/npmrc' }], [{ [config]: 'npmrcAuthFile: ~/more/npmrc\n' }], [{ [mine]: undefined }, { npm_config_userconfig: mine }],
    // Keys in another form.
    [{ [mine]: '${KEY}=https://registry.npmjs.org/' }], [{ [mine]: 'registry[]=https://registry.npmjs.org/' }],
  ]) assert.equal(settings(files, env).isUnread, true, JSON.stringify([files, env]))
  // What a project names is not opened, whatever it is.
  for (const files of [{ '.npmrc': 'globalconfig=/home/more/npmrc' }, { 'libs/.npmrc': 'prefix=/home/more' }, { [yaml]: 'npmrcAuthFile: /home/more/npmrc\n' }, { [yaml]: 'userconfig: more/npmrc\n' }]) {
    const { isUnread, asked } = settings({ ...there, ...files })
    assert.deepEqual([isUnread, asked], [true, Object.keys(files)])
  }
})

test('left out and counted: another registry, a scope with one, git, a file, and an address that only looks like npmjs', () => {
  const packages = {
    a: '1.0.0', '@demo/b': '1.0.0', mirror: { version: '1.0.0', resolved: 'https://npm.example.com/mirror/-/mirror-1.0.0.tgz' }, git: { version: '1.0.0', resolved: 'git+ssh://git@github.com/example-org/git.git#abc' },
    file: { version: '1.0.0', resolved: 'file:file.tgz' }, near: { version: '1.0.0', resolved: 'https://registry.npmjs.org.example.com/near/-/near-1.0.0.tgz' }, unsaid: { version: '1.0.0' },
  }
  const names = registries => { const lock = read('npm', { lock: npmLock(packages), manifests: {}, registries }); return [lock.packages.map(p => `${p.name}${p.isUnsaid ? '?' : ''}`), lock.leftOut, lock.misplaced] }
  assert.deepEqual(names(), [['a', '@demo/b', 'unsaid?'], 4, 0])
  assert.deepEqual(names(settings({ '.npmrc': '@demo:registry=https://npm.example.com/' })), [['a', 'unsaid?'], 5, 0])
  // npm takes what has an address at npmjs from the registry that is set, unless it is told not to.
  assert.deepEqual(names(settings({ '.npmrc': 'registry=https://npm.example.com/' })), [[], 7, 0])
  assert.deepEqual(names(settings({ '.npmrc': 'registry=https://npm.example.com/\nreplace-registry-host=never' })), [['a', '@demo/b'], 5, 0])
})

test('an address at npmjs counts only when it is that of this name and version; any other one there is counted by itself', () => {
  const at = 'https://registry.npmjs.org', isFrom = (name, version, resolved) => {
    const { packages, leftOut, misplaced } = read('npm', { lock: npmLock({ [name]: { version, resolved } }), manifests: {} })
    return packages.length ? 'npmjs' : misplaced ? 'misplaced' : leftOut ? 'elsewhere' : 'lost'
  }
  for (const [name, version, resolved, want] of [
    ['a', '1.0.0', `${at}/a/-/a-1.0.0.tgz`, 'npmjs'], ['@demo/b', '1.0.0', `${at}/@demo/b/-/b-1.0.0.tgz`, 'npmjs'], ['@demo/b', '1.0.0', `${at}/@demo%2fb/-/b-1.0.0.tgz`, 'npmjs'], ['a', '1.0.0-rc.1', `${at}/a/-/a-1.0.0-rc.1.tgz`, 'npmjs'],
    ['a', '1.0.0', `${at}/a/-/../../evil/-/evil-1.0.0.tgz`, 'misplaced'], ['a', '1.0.0', `${at}/a/-/%2e%2e/%2e%2e/evil/-/evil-1.0.0.tgz`, 'misplaced'], ['a', '1.0.0', `${at}/a/-/..%2f..%2fevil/-/evil-1.0.0.tgz`, 'misplaced'],
    ['a', '9.0.0', `${at}/a/-/a-1.0.0.tgz`, 'misplaced'], ['a', '1.0.0', `${at}/other/-/other-1.0.0.tgz`, 'misplaced'], ['a', '1.0.0', `${at}/a/-/a-1.0.0.tgz?from=x`, 'misplaced'], ['a', '1.0.0', 'https://me:pw@registry.npmjs.org/a/-/a-1.0.0.tgz', 'misplaced'],
    // Older lockfiles have http:, and npm takes both for its registry.
    ['a', '1.0.0', 'http://registry.npmjs.org/a/-/a-1.0.0.tgz', 'npmjs'], ['a', '1.0.0', 'http://registry.npmjs.org/a/-/a-2.0.0.tgz', 'misplaced'], ['a', '1.0.0', 'http://registry.npmjs.org:8080/a/-/a-1.0.0.tgz', 'misplaced'], ['a', '1.0.0', 'https://registry.npmjs.org:8443/a/-/a-1.0.0.tgz', 'misplaced'], ['a', '1.0.0', `${at}/a/-/a-%zz.tgz`, 'misplaced'],
    ['a', '1.0.0', 'https://registry.npmjs.org@npm.example.com/a/-/a-1.0.0.tgz', 'elsewhere'], ['a', '1.0.0', 'https://', 'elsewhere'],
  ]) assert.equal(isFrom(name, version, resolved), want, `${name} ${version} ${resolved}`)
  const told = 'told@1.0.0:\n    resolution: {integrity: sha512-xxx, tarball: https://registry.npmjs.org/told/-/told-2.0.0.tgz}\n\n'
  assert.equal(read('pnpm', { lock: LOCK.pnpm.replace('underscore@1.12.0:\n    res', () => `${told}  underscore@1.12.0:\n    res`) }).misplaced, 1)
})

// ---------------------------------------------------------------- versions

const RANGES = [
  ['1.2.3', '<1.2.4', true], ['1.2.4', '<1.2.4', false], ['1.2.4', '<=1.2.4', true], ['1.2.4', '=1.2.4', true], ['1.2.4', '1.2.4', true], ['1.2.5', '1.2.4', false],
  ['1.2.3', '>=1.0.0 <1.2.3', false], ['1.2.2', '>= 1.0.0 < 1.2.3', true], ['0.9.0', '>1.0.0', false], ['10.0.0', '<9.0.0', false], ['10.0.0', '>9.0.0', true],
  ['2.5.0', '<1.0.0 || >=2.0.0 <3.0.0', true], ['1.5.0', '<1.0.0 || >=2.0.0 <3.0.0', false], ['1.0.0', '*', true], ['1.0.0-beta.1', '*', true], ['5.0.0', '>=0', true],
  ['2.0.0-beta.1', '<2.0.0', true], ['2.0.0', '<2.0.0-beta.1', false], ['2.0.0-beta.2', '<2.0.0-beta.10', true], ['2.0.0-beta', '<2.0.0-beta.1', true], ['2.0.0-1', '<2.0.0-alpha', true], ['2.0.0-rc.1', '>=2.0.0-beta.1 <2.0.1', true],
  ['1.0.0+build', '<=1.0.0', true], ['2.9.0', '<=2', true], ['3.0.0', '>2', true], ['2.9.0', '>2', false], ['1.2.9', '1.2', true],
  ['1.0.0', '^1.0.0', null], ['1.0.0', '~1.0.0', null], ['1.0.0', '1.x', null], ['1.0.0', '1.0.0 - 2.0.0', null], ['1.0.0', '', null], ['1.0.0', '<latest', null], ['1.0', '<2.0.0', null],
  // One part that is known decides, one that is not leaves the rest open.
  ['1.0.0', '^9.0.0 || <2.0.0', true], ['3.0.0', '^9.0.0 || <2.0.0', null],
]
test('inRange', () => { for (const [v, r, want] of RANGES) assert.equal(inRange(v, r), want, `${v} ${r}`) })

test('the end of a range: the next version that it leaves out, or the last one that it has', () => {
  for (const [version, range, fixed, lastBad] of [
    ['1.0.0', '<1.2.6', '1.2.6', null], ['1.0.0', '<=1.13.7', null, '1.13.7'], ['0.0.8', '<0.2.4 || >=1.0.0 <1.2.6', '0.2.4', null], ['1.1.0', '<0.2.4 || >=1.0.0 <1.2.6', '1.2.6', null],
    ['1.0.0', '<2.0.0 || >=2.0.0 <3.0.1', '3.0.1', null], ['1.0.0', '>=0', null, null], ['0.1.1', '=0.1.1', null, '0.1.1'], ['1.0.0', '^1', null, null],
  ]) assert.deepEqual(endOf(version, range), { fixed, lastBad }, `${version} ${range}`)
  assert.deepEqual([neighbours('1.2.3'), neighbours('3.0.0-rc1'), neighbours('1.2.3-a'), neighbours('0.0.0-a')], [['1.2.3'], ['3.0.0-rc1', '3.0.0', '2.99999.99999'], ['1.2.3-a', '1.2.3', '1.2.2'], ['0.0.0-a', '0.0.0']])
})

test('the order of Python versions, and what is a new major version', () => {
  const order = ['1.0.dev1', '1.0a1.dev1', '1.0a1', '1.0b2', '1.0rc1', '1.0', '1.0+local', '1.0.post1', '1.0.1', '1.10', '2.0', '1!0.1']
  order.forEach((a, i) => order.forEach((b, j) => assert.equal(Math.sign(PYTHON.compare(a, b)), Math.sign(i - j), `${a} ${b}`)))
  assert.deepEqual([PYTHON.compare('1.0', '1.0.0'), PYTHON.compare('V1.0-ALPHA1', '1.0a1'), PYTHON.compare('1.x', '1'), PYTHON.isVersion('1.0-1')], [0, 0, null, true])
  assert.deepEqual([['1.2.0', '1.9.0'], ['1.2.0', '2.0.0'], ['0.2.0', '0.2.9'], ['0.2.0', '0.3.0']].map(([a, b]) => NPM.isNewMajor(a, b)), [false, true, false, true])
})

// ---------------------------------------------------------------- big files

test('a hostile file of 20 MB in each format is read in a moment, and is not ok', () => {
  const big = (line, max = 20e6) => line.repeat(Math.ceil(max / line.length))
  const files = {
    npm: `{"lockfileVersion": 3, "packages": {${Array.from({ length: 60000 }, (_, i) => `"${'node_modules/a/'.repeat(20)}node_modules/x${i}": {"dependencies": {"none": "1"}}`).join(',')}}}`,
    pnpm: `lockfileVersion: '9.0'\n\nimporters:\n  .:\n    dependencies: ${big('{a: ')}`,
    uv: `version = 1\n${big('[[package]]\nname = "a"\nversion = "1"\nsource = { registry = "https://pypi.org/simple" }\ndependencies = [{ name = "a" }]\n')}`,
  }
  for (const [kind, lock] of Object.entries(files)) {
    const start = process.cpuUsage(), got = read(kind, { lock, manifests: {} })
    for (const p of got.packages.slice(0, 3)) p.direct
    const { user, system } = process.cpuUsage(start), seconds = (user + system) / 1e6
    assert.ok(!got.ok || got.missing > 0, `${kind}: not called whole`)
    assert.ok(seconds < 20, `${kind}: ${seconds.toFixed(1)} s`)
  }
})

// Processor seconds of the quicker of two runs: others work on this computer.
const secondsOf = work => Math.min(...[1, 2].map(() => { const start = process.cpuUsage(); work(); const { user, system } = process.cpuUsage(start); return (user + system) / 1e6 }))

test('braces, brackets and quotes that never end cost about as much as a harmless text of the same size', () => {
  const size = 4e6, pnpm = "lockfileVersion: '9.0'\n", uv = 'version = 1\n', lines = make => Array.from({ length: 28 }, (_, i) => make(i)).join('')
  const list = (head, item, tail = '') => head + item.repeat(size / item.length) + tail
  const harmless = { pnpm: list(`${pnpm}z: [`, 'a,', ']\n'), uv: list(`${uv}z = [`, '1,', ']\n') }
  const hostile = [
    ['pnpm', 'braces', list(`${pnpm}${lines(i => `k${i}: {\n`)}z: [`, 'a,')], ['pnpm', 'braces below their keys', list(`${pnpm}${lines(i => `k${i}:\n  {\n`)}z: [`, 'a,\n')],
    ['pnpm', 'quotes', list(`${pnpm}${lines(i => `k${i}: '''\n`)}z: x`, 'ab')], ['pnpm', 'quotes in braces', list(`${pnpm}${lines(i => `k${i}: {'''\n`)}z: x`, 'ab')],
    ['pnpm', 'lists on one line', list(`${pnpm}z:\n${lines(() => '- ')}`, 'ab')],
    ['uv', 'brackets', list(`${uv}${lines(i => `k${i} = {\n`)}z = [`, '1,')], ['uv', 'long quotes', list(`${uv}${lines(i => `k${i} = {\n`)}z = '''`, 'a ')], ['uv', 'a quote', list(`${uv}${lines(i => `k${i} = {\n`)}"`, 'a ')],
  ]
  const base = Object.fromEntries(Object.entries(harmless).map(([kind, lock]) => [kind, secondsOf(() => read(kind, { lock, manifests: {} }))])), slow = []
  for (const [kind, what, lock] of hostile) {
    let got
    const seconds = secondsOf(() => { got = read(kind, { lock, manifests: {} }) })
    assert.equal(got.ok, false, `${kind}, ${what}`)
    if (seconds > 12 * base[kind]) slow.push(`${kind}, ${what}: ${(seconds / base[kind]).toFixed(1)} times`)
  }
  assert.deepEqual(slow, [])
})

test('uv: a long source is not made into text again for each package that names it', () => {
  const lock = (length, times) => {
    const source = c => `{ registry = "https://${c.repeat(length)}" }`, two = ['a', 'b'].map(c => `[[package]]\nname = "x"\nversion = "1"\nsource = ${source(c)}\n`).join('')
    return `version = 1\n${two}[[package]]\nname = "y"\nversion = "1"\nsource = { virtual = "." }\ndependencies = [${'{ name = "x", source = { registry = "z" } },\n'.repeat(times)}]\n`
  }
  const short = secondsOf(() => read('uv', { lock: lock(10, 20000), manifests: {} })), long = secondsOf(() => read('uv', { lock: lock(5e5, 20000), manifests: {} }))
  assert.ok(long < 12 * short, `${(long / short).toFixed(1)} times`)
})

test('the time of the scan holds inside one file', () => {
  const long = { npm: npmLock(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`a${i}`, '1.0.0']))), pnpm: `lockfileVersion: '9.0'\npackages:\n${Array.from({ length: 9000 }, (_, i) => `  a@${i}.0.0: {}\n`).join('')}`, uv: `version = 1\n${'[[package]]\nname = "a"\nversion = "1"\nsource = { registry = "https://pypi.org/simple" }\n'.repeat(5000)}` }
  for (const [kind, lock] of Object.entries(long)) assert.throws(() => read(kind, { lock, manifests: {}, left: () => 0 }), { code: 'TIMEOUT' }, kind)
  assert.throws(() => read('pnpm', { lock: `lockfileVersion: '9.0'\nz: [${'a,'.repeat(9000)}]\n`, manifests: {}, left: () => 0 }), { code: 'TIMEOUT' }, 'one line')
  assert.throws(() => read('uv', { lock: `version = 1\nz = [${'1,'.repeat(9000)}]\n`, manifests: {}, left: () => 0 }), { code: 'TIMEOUT' }, 'one line')
})
