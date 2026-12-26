// scripts/lib/doctor/lockfiles.mjs
// Which packages a lockfile holds, where they come from and which direct dependency brings them. Read from
// its text alone: no package tool runs. Pure.
//
// LOCKFILES: {file name: kind}, kind = 'npm' | 'pnpm' | 'uv'
// lockVersion(kind, text) -> {version: string | null, isRead}: the version of the format, and if this reader knows it:
//   npm 2 and 3, pnpm 9, uv 1
// readLock(kind, text, {manifests, registries, left}?) -> Lock. manifests: see manifests.mjs. registries(importers) -> what
//   registriesOf (registries.mjs) says for them. left() -> milliseconds: at 0 it throws an error with the code TIMEOUT
//   Lock = {
//     ok            every line was understood. false: something in it may be missing below
//     reason        'version' (then nothing is read), 'format' (not JSON, or something here or in a manifest has a shape that
//                   cannot be read), 'lines'
//     packages      [{name, version, isUnsaid, direct}], one for each name and version. isUnsaid: the lockfile does
//                   not say where it comes from. direct: the direct dependencies that lead to it,
//                   [{name, importer, dev, isItself?}], the one with the shortest way first; made when it is first read. importer: '.' or a
//                   folder. isItself: the direct dependency is this package. Empty: nothing in the lockfile leads to it, and dev is in isDev
//     isDev         on a package: only development needs it
//     leftOut       how many packages come from another place than npmjs or PyPI
//     byRegistry    [{name, version}] of those that another registry may have: by their address, or by the settings. Not from git or a file
//     misplaced     how many have an address at npmjs, or in uv.lock any address, that is not the one of their name and
//                   version: nobody knows what they are
//     missing       how many dependencies lead to a package that the lockfile does not hold
//     unknownLines  [number]
//     older, unread from olderThan: names in which the manifests differ, and manifests that could not be compared
//     importers     [path]
//   }
// Dependencies that are another project of the same workspace, or a link, end there: that one has its own manifest.
import { entriesOf, isTable, olderThan, own, pythonName, textOf } from './manifests.mjs'
import { NO_SETTINGS } from './registries.mjs'
import { PYTHON } from './versions.mjs'
import { lineOf, readToml, readYaml } from './yaml-toml.mjs'

export const LOCKFILES = Object.freeze({ 'package-lock.json': 'npm', 'npm-shrinkwrap.json': 'npm', 'pnpm-lock.yaml': 'pnpm', 'uv.lock': 'uv' })

const NPMJS = 'registry.npmjs.org'
const PYPI = /^https:\/\/pypi\.org\/simple\/?$/
const PYPI_FILES = 'https://files.pythonhosted.org' // where the files of pypi.org are
const MAX_FILE_NAME = 500
// Steps of one text; an ordinary file of 20 MB needs a twentieth.
const MAX_STEPS = 5e8
const PER_LOOK = 1000 // steps between two looks at the time
const VERSIONS = {
  npm: { isRead: v => v === '2' || v === '3' },
  // ^ would find a line behind U+2028 too, which ends none here, so a comment could name another version.
  pnpm: { form: /(?<![^\r\n])lockfileVersion:[ \t]*['"]?([\d.]+)/g, isRead: v => v.startsWith('9.') },
  uv: { form: /(?<![^\n])version[ \t]*=[ \t]*(\d+)/g, isRead: v => v === '1' },
}

export function lockVersion(kind, text) {
  if (kind === 'npm') {
    const version = versionIn(jsonOf(text))
    return { version, isRead: version !== null && VERSIONS.npm.isRead(version) }
  }
  const { form, isRead } = VERSIONS[kind], found = []
  for (const [, version] of text.matchAll(form)) {
    found.push(version)
    if (kind !== 'pnpm') break // it is at the top; in pnpm each document has its own
  }
  const version = found.find(one => !isRead(one)) ?? found.at(-1) ?? null
  return { version, isRead: version !== null && isRead(version) }
}

// The message of the error quotes the file.
function jsonOf(text) {
  try { return JSON.parse(text.replace(/^\ufeff/, '')) } catch { return null }
}
const versionIn = json => { const text = textOf(own(json, 'lockfileVersion')); return /^\d+$/.test(text) ? text : null }

const timeout = () => Object.assign(new Error('the time is over'), { code: 'TIMEOUT' })

export function readLock(kind, text, options = {}) {
  try { return readWith(kind, text, options) } catch (e) {
    if (e?.code === 'TIMEOUT') throw e
    return { ...NOTHING, reason: 'format' } // a file nobody thought of costs itself, not the others
  }
}

const NOTHING = Object.freeze({ ok: false, packages: [], leftOut: 0, byRegistry: [], misplaced: 0, missing: 0, unknownLines: [], older: [], unread: [], importers: [] })

function readWith(kind, text, { manifests = () => ({ ok: false, why: 'outside' }), registries = () => NO_SETTINGS, left = () => Infinity }) {
  let steps = 0
  const now = () => { if (left() <= 0) throw timeout() }, inTime = () => { if (++steps % PER_LOOK === 0) now() }
  const { version, isRead } = lockVersion(kind, text)
  if (version !== null && !isRead) return { ...NOTHING, reason: 'version' }
  const graph = new Graph(inTime), read = READERS[kind](text, graph)
  if (!read) return { ...NOTHING, reason: 'format', unknownLines: graph.unknown }
  const { names, unread, production } = olderThan(kind, read, file => { now(); return manifests(file) })
  const { packages, leftOut, byRegistry, misplaced } = graph.packages(registries(graph.importers), production)
  const reason = graph.unknown.length ? 'lines' : graph.isOdd ? 'format' : undefined
  return { ok: !reason, ...(reason && { reason }), packages, leftOut, byRegistry, misplaced, missing: graph.missing, unknownLines: [...new Set(graph.unknown)].sort((a, b) => a - b), older: names, unread, importers: graph.importers }
}

// ---------------------------------------------------------------- what leads to what

// from: 'registry' (npmjs or PyPI, says the lockfile), 'unsaid', 'mirror' (another registry, or any other address), 'elsewhere' (git, a
// file), 'misplaced', 'workspace'
class Graph {
  nodes = [] // {name, version, from, isDev, holder?: node, hard: [index], soft: [index]}. soft: an optional peer, which installs nothing by itself.
  // holder: the package in whose archive it came
  directs = [] // {name, importer, isDev, to: index}
  importers = []
  unknown = []
  missing = 0
  isOdd = false
  isOfNpm = false // written and read by npm, which can replace the host of npmjs in an address
  steps = 0

  constructor(inTime) { this.inTime = inTime }

  // Another shape than the format has: nothing is read from it, and it is said.
  table(x) {
    if (x === undefined || x === null) return {}
    if (isTable(x)) return x
    this.isOdd = true
    return {}
  }
  text(x) {
    if (typeof x === 'string') return x
    if (x !== undefined && x !== null) this.isOdd = true
    return ''
  }
  spend(steps) {
    this.inTime()
    this.steps += steps
    if (this.steps > MAX_STEPS) this.isOdd = true
    return this.steps <= MAX_STEPS
  }
  // Fields that nobody here knows may lead to packages. line: where the entry begins.
  knows(table, fields, line = lineOf(table)) {
    this.inTime()
    for (const key in table) if (!fields.has(key)) { if (line) this.unknown.push(line); else this.isOdd = true }
  }

  packages({ isOther, isReplaced, scopes }, production) {
    const byVersion = new Map(), elsewhere = new Set(), byRegistry = new Map(), misplaced = new Set()
    const isOfOther = ({ name, from }) => from === 'mirror' || (from !== 'elsewhere' && ((name.startsWith('@') && scopes.has(name.split('/')[0].toLowerCase())) || (from === 'unsaid' && isOther) || (from === 'registry' && this.isOfNpm && isReplaced)))
    this.nodes.forEach((node, i) => {
      const { name, version, from } = node, key = `${name}\0${version}`
      if (from === 'workspace') return
      if (from === 'misplaced') { misplaced.add(key); return }
      // What came in the archive of a private package may be private too.
      let isByRegistry = false
      for (let at = node; at && !isByRegistry; at = at.holder) isByRegistry = isOfOther(at)
      if (isByRegistry) byRegistry.set(key, { name, version })
      if (isByRegistry || from === 'elsewhere') { elsewhere.add(key); return }
      if (!byVersion.has(key)) byVersion.set(key, [])
      byVersion.get(key).push(i)
    })
    const lines = new Lines(this, production)
    const packages = [...byVersion.values()].map(ids => {
      const { name, version } = this.nodes[ids[0]], isUnsaid = ids.every(i => this.nodes[i].from === 'unsaid')
      let direct
      return { name, version, isUnsaid, get isDev() { return lines.isDev(ids) }, get direct() { return (direct ??= lines.directOf(ids)) } }
    })
    return { packages, leftOut: elsewhere.size, byRegistry: [...byRegistry.values()], misplaced: misplaced.size }
  }
}

// From a package back to the direct dependencies. Made only when somebody asks, because only few packages
// have an advisory.
class Lines {
  constructor(graph, production) { Object.assign(this, { graph, production }) }

  get back() {
    if (this.made) return this.made
    const { nodes, directs } = this.graph, turned = kind => {
      const lists = nodes.map(() => [])
      nodes.forEach((node, i) => { for (const to of node[kind]) lists[to].push(i) })
      return lists
    }
    const directsAt = nodes.map(() => [])
    for (const direct of directs) directsAt[direct.to].push(direct)
    // What an install without development needs. npm has written that down itself.
    const inUse = new Set(directs.filter(d => !d.isDev).map(d => d.to))
    for (const i of inUse) for (const to of [...nodes[i].hard, ...nodes[i].soft]) inUse.add(to)
    return (this.made = { hard: turned('hard'), soft: turned('soft'), directsAt, inUse })
  }

  isDev(ids) { return ids.every(i => this.graph.nodes[i].isDev ?? !this.back.inUse.has(i)) }

  directOf(ids) {
    const { hard, soft, directsAt } = this.back
    let found = []
    const itself = new Set(ids)
    for (const kinds of [[hard], [hard, soft]]) {
      const seen = new Set(ids)
      for (const i of seen) for (const lists of kinds) for (const from of lists[i]) seen.add(from)
      found = [...seen].flatMap(i => directsAt[i])
      if (found.length) break
    }
    const isDev = this.isDev(ids), isAlsoInUse = found.some(d => !d.isDev), out = new Map()
    for (const { name, importer, isDev: isForDev, to } of found) {
      const key = `${importer}\0${name}`, was = out.get(key)
      const dev = !this.production.has(key) && (isDev || (isForDev && isAlsoInUse)) && (was?.dev ?? true), isItself = itself.has(to) || was?.isItself
      out.set(key, { name, importer, dev, ...(isItself && { isItself }) })
    }
    return [...out.values()]
  }
}

// 'registry' only for the one address that npmjs has for this name and version. A lockfile can name one package and lead
// to another; then the answer about the name would say nothing about what is installed.
function placeOfTarball(address, name, version) {
  let url, path
  try { url = new URL(address) } catch { return 'elsewhere' }
  if (url.hostname !== NPMJS) return /^https?:$/.test(url.protocol) ? 'mirror' : 'elsewhere'
  try { path = decodeURIComponent(url.pathname) } catch { return 'misplaced' }
  // Older lockfiles have http:, and npm takes both.
  const isPlain = [`https://${NPMJS}`, `http://${NPMJS}`].includes(url.origin) && !url.username && !url.password && !url.search
  return isPlain && path === `/${name}/-/${name.split('/').at(-1)}-${version}.tgz` ? 'registry' : 'misplaced'
}

// ---------------------------------------------------------------- npm

const IN_MODULES = /(?:^|\/)node_modules\//
const MAX_PATH = 4096

function readNpm(text, graph) {
  const json = jsonOf(text)
  if (!isTable(json) || !isTable(json.packages) || versionIn(json) === null) return null
  graph.isOfNpm = true
  const entries = new Map(Object.entries(json.packages)), at = new Map(), importers = new Map(), bundled = []
  for (const [place, entry] of entries) {
    graph.inTime()
    if (!isTable(entry) || place.length > MAX_PATH) { graph.isOdd = true; entries.delete(place); continue }
    if (!IN_MODULES.test(place)) { importers.set(place || '.', entry); continue }
    if (entry.link === true) continue
    const name = graph.text(entry.name) || place.slice(place.lastIndexOf('node_modules/') + 13), version = graph.text(entry.version), resolved = graph.text(entry.resolved)
    at.set(place, graph.nodes.length)
    if (entry.inBundle === true && resolved === '') bundled.push(place)
    graph.nodes.push({ name, version, from: resolved === '' ? 'unsaid' : placeOfTarball(resolved, name, version), isDev: entry.dev === true, hard: [], soft: [] })
  }

  // A bundled package without an address came in the archive of the package that holds it. That one has the shorter place, so it is known by then.
  for (const place of bundled.sort((a, b) => a.length - b.length)) {
    let above = place
    do above = above.slice(0, Math.max(0, above.lastIndexOf('/node_modules/'))); while (above && !at.has(above))
    if (!above) continue
    const node = graph.nodes[at.get(place)], holder = node.holder = graph.nodes[at.get(above)]
    node.from = holder.from
  }

  // As node looks: from the folder of the package upwards.
  const find = (from, name) => {
    for (let folder = from; graph.spend(folder.length + 20);) {
      const place = `${folder && folder + '/'}node_modules/${name}`
      if (entries.has(place)) return place
      if (folder === '') return null
      const up = folder.slice(0, Math.max(0, folder.lastIndexOf('/')))
      folder = up === 'node_modules' ? '' : up.endsWith('/node_modules') ? up.slice(0, -13) : up
    }
    return null
  }
  // The index of a node, 'link' for another project, or null.
  const follow = (from, name) => {
    const place = find(from, name)
    return place === null ? null : at.get(place) ?? 'link'
  }
  for (const [place, entry] of entries) {
    const isImporter = !IN_MODULES.test(place), node = graph.nodes[at.get(place)]
    if (!isImporter && !node) continue
    const optional = graph.table(entry.optionalDependencies), dependencies = graph.table(entry.dependencies), development = isImporter ? graph.table(entry.devDependencies) : {}
    const lead = (names, { isDev = false, mayMiss = false, isSoft = () => false } = {}) => {
      for (const name of names) {
        const to = follow(place, name)
        if (to === null) { if (!mayMiss && entry.inBundle !== true) graph.missing++ } else if (to === 'link') continue
        else if (isImporter) graph.directs.push({ name, importer: place || '.', isDev, to })
        else node[isSoft(name) ? 'soft' : 'hard'].push(to)
      }
    }
    lead(Object.keys(dependencies).filter(name => !Object.hasOwn(optional, name)))
    lead(Object.keys(optional), { mayMiss: true }) // it can be for another system
    lead(Object.keys(development).filter(name => !Object.hasOwn(dependencies, name)), { isDev: true })
    const meta = own(entry, 'peerDependenciesMeta')
    lead(Object.keys(graph.table(entry.peerDependencies)).filter(name => !isImporter || ![dependencies, optional, development].some(table => Object.hasOwn(table, name))), {
      mayMiss: true, isSoft: name => own(own(meta, name), 'optional') === true,
    })
  }
  graph.importers = [...importers.keys()]
  return { importers }
}

// ---------------------------------------------------------------- pnpm

const PNPM = Object.fromEntries(Object.entries({
  top: 'lockfileVersion settings catalogs overrides packageExtensionsChecksum pnpmfileChecksum patchedDependencies ignoredOptionalDependencies importers packages snapshots time',
  importer: 'dependencies devDependencies optionalDependencies dependenciesMeta publishDirectory specifiers configDependencies packageManagerDependencies skippedOptionalDependencies',
  package: 'resolution engines cpu os libc deprecated hasBin peerDependencies peerDependenciesMeta bundledDependencies bundleDependencies version name id requiresBuild prepare',
  snapshot: 'dependencies optionalDependencies transitivePeerDependencies optional patched id bundledDependencies dev',
}).map(([what, names]) => [what, new Set(names.split(' '))]))
const withoutPeers = key => (key.includes('(') ? key.slice(0, key.indexOf('(')) : key)

// 'name' and '1.0.0(peer@2.0.0)', 'other@1.0.0' or 'link:../x' -> the key of a snapshot, or null for a link
function snapshotOf(name, reference) {
  if (reference.startsWith('link:')) return null
  const base = withoutPeers(reference), at = base.indexOf('@', 1), colon = base.indexOf(':')
  return at > 0 && (colon === -1 || at < colon) ? reference : `${name}@${reference}`
}

// pnpm 11 and later put the config dependencies and the package manager itself into a first document. Every document counts;
// the one of the project, which is compared with the manifests, is the last one with importers.
function readPnpm(text, graph) {
  const { docs, unknown } = readYaml(text, graph.inTime)
  graph.unknown = unknown
  const read = docs.filter(doc => isTable(doc) && VERSIONS.pnpm.isRead(textOf(own(doc, 'lockfileVersion'))))
  if (!read.length) return null
  if (read.length < docs.length) graph.isOdd = true
  for (const doc of read) readDocument(doc, graph)
  const doc = read.findLast(one => isTable(own(one, 'importers'))) ?? read.at(-1)
  graph.importers = [...new Set(read.flatMap(one => Object.keys(graph.table(one.importers))))]
  return { importers: new Map(Object.entries(graph.table(doc.importers))), overrides: doc.overrides, catalogs: doc.catalogs, settings: doc.settings, ignored: doc.ignoredOptionalDependencies }
}

const DIRECT = ['dependencies', 'devDependencies', 'optionalDependencies', 'configDependencies', 'packageManagerDependencies']
const FOR_DEVELOPMENT = new Set(['devDependencies', 'packageManagerDependencies'])

function readDocument(doc, graph) {
  graph.knows(doc, PNPM.top)
  const snapshots = graph.table(doc.snapshots), packages = graph.table(doc.packages), importers = graph.table(doc.importers), at = new Map()
  // A package with peers has a snapshot for each set of them, and none under its own key.
  const hasSnapshot = new Set(Object.keys(snapshots).map(withoutPeers))
  for (const key of [...Object.keys(snapshots), ...Object.keys(packages).filter(key => !hasSnapshot.has(key))]) {
    const base = withoutPeers(key), entry = graph.table(own(packages, base)), split = base.indexOf('@', 1)
    if (split < 1 || !Object.hasOwn(packages, base)) graph.isOdd = true
    const name = base.slice(0, split), said = base.slice(split + 1), resolution = graph.table(entry.resolution)
    graph.knows(entry, PNPM.package)
    at.set(key, graph.nodes.length)
    graph.nodes.push({ name, version: /^\d/.test(said) ? said : graph.text(entry.version), from: pnpmSource(name, said, resolution, importers, graph), hard: [], soft: [] })
  }

  const follow = (name, reference, take) => {
    const key = snapshotOf(name, graph.text(reference))
    if (key === null) return
    if (at.has(key)) take(at.get(key))
    else graph.missing++
  }
  for (const [key, snapshot] of Object.entries(snapshots)) {
    const node = graph.nodes[at.get(key)], meta = own(own(packages, withoutPeers(key)), 'peerDependenciesMeta')
    graph.knows(graph.table(snapshot), PNPM.snapshot)
    for (const section of ['dependencies', 'optionalDependencies']) {
      for (const [name, reference] of entriesOf(graph.table(own(snapshot, section)))) follow(name, reference, to => node[own(own(meta, name), 'optional') === 'true' ? 'soft' : 'hard'].push(to))
    }
  }
  for (const [importer, entry] of Object.entries(importers)) {
    graph.knows(graph.table(entry), PNPM.importer)
    for (const section of DIRECT) {
      for (const [name, dependency] of entriesOf(graph.table(own(entry, section)))) follow(name, own(graph.table(dependency), 'version'), to => graph.directs.push({ name, importer, isDev: FOR_DEVELOPMENT.has(section), to }))
    }
  }
}

function pnpmSource(name, said, resolution, importers, graph) {
  const { directory, repo, type, tarball } = resolution
  if (directory !== undefined) return Object.hasOwn(importers, graph.text(directory)) ? 'workspace' : 'elsewhere'
  if (repo !== undefined || type !== undefined || !/^\d/.test(said)) return 'elsewhere'
  if (tarball === undefined) return 'unsaid'
  return placeOfTarball(graph.text(tarball), name, said)
}

// ---------------------------------------------------------------- uv

const UV_TOP = new Set('version revision requires-python resolution-markers supported-markers required-markers conflicts options manifest package'.split(' '))
const UV_PACKAGE = new Set('name version source resolution-markers dependencies optional-dependencies dev-dependencies metadata sdist wheels'.split(' '))

function readUv(text, graph) {
  const { data, unknown } = readToml(text, graph.inTime)
  graph.unknown = unknown
  const listed = data.package ?? []
  if (!VERSIONS.uv.isRead(textOf(data.version)) || !Array.isArray(listed)) return null
  graph.knows(data, UV_TOP)
  const list = x => {
    if (x === undefined || Array.isArray(x)) return x ?? []
    graph.isOdd = true
    return []
  }
  const manifest = graph.table(data.manifest), members = new Set(list(manifest.members)), byName = new Map(), importers = new Map(), at = new Map()
  const placeOf = ({ source }) => (own(source, 'registry') !== undefined ? undefined : own(source, 'virtual') ?? own(source, 'editable') ?? own(source, 'directory'))
  // A package from a registry can have the name of a member, and then it is none.
  const isMember = p => (members.size ? members.has(p.name) && placeOf(p) !== undefined : placeOf(p) === '.')
  const packages = listed.filter(p => isTable(p) && typeof p.name === 'string' && isTable(p.source))
  if (packages.length !== listed.length) graph.isOdd = true

  const node = (key, p, from) => {
    at.set(key, graph.nodes.length)
    graph.nodes.push({ name: pythonName(p.name), version: graph.text(p.version), from, hard: [], soft: [] })
  }
  packages.forEach((p, i) => {
    graph.knows(p, UV_PACKAGE)
    if (!byName.has(p.name)) byName.set(p.name, [])
    byName.get(p.name).push(i)
    if (isMember(p)) return
    const { registry } = p.source, files = [...(p.sdist === undefined ? [] : [p.sdist]), ...list(p.wheels)].map(file => graph.table(file))
    const isPlaced = file => { graph.inTime(); return isOfPypi(graph.text(file.url), p.name, graph.text(p.version)) }
    node(`${i}`, p, registry === undefined ? 'elsewhere' : !PYPI.test(graph.text(registry)) ? 'mirror' : files.every(isPlaced) ? 'registry' : 'misplaced')
    // An extra is a package of its own that needs the package.
    for (const extra of Object.keys(graph.table(p['optional-dependencies']))) {
      node(`${i} ${extra}`, p, graph.nodes[at.get(`${i}`)].from)
      graph.nodes.at(-1).hard.push(at.get(`${i}`))
    }
  })

  const sources = packages.map(p => JSON.stringify(p.source))
  // {name, version?, source?, extra?} -> take(index), once for each package and extra that it means
  const follow = (dependencies, take) => {
    for (const wanted of list(dependencies)) {
      const { name, version, source, extra } = graph.table(wanted), known = byName.get(name) ?? []
      const said = source === undefined ? undefined : JSON.stringify(source)
      const isThis = i => (version === undefined || packages[i].version === version) && (said === undefined || sources[i] === said)
      const found = known.length < 2 ? known : graph.spend(known.length * 100) ? known.filter(isThis) : []
      if (!found.length) graph.missing++
      for (const i of found) for (const key of [`${i}`, ...list(extra).map(one => `${i} ${graph.text(one)}`)]) if (at.has(key)) take(at.get(key), pythonName(name))
    }
  }
  packages.forEach((p, i) => {
    const extras = Object.entries(graph.table(p['optional-dependencies']))
    if (!isMember(p)) {
      for (const [key, dependencies] of [[`${i}`, p.dependencies], ...extras.map(([extra, more]) => [`${i} ${extra}`, more])]) follow(dependencies, to => graph.nodes[at.get(key)].hard.push(to))
      return
    }
    const importer = graph.text(placeOf(p)) || '.'
    importers.set(importer, graph.table(p.metadata))
    const lead = isDev => (to, name) => graph.directs.push({ name, importer, isDev, to })
    for (const dependencies of [p.dependencies, ...extras.map(([, more]) => more)]) follow(dependencies, lead(false))
    for (const dependencies of Object.values(graph.table(p['dev-dependencies']))) follow(dependencies, lead(true))
  })
  // A workspace whose top is no project itself can have groups for development.
  const groups = manifest['dependency-groups']
  for (const dependencies of Object.values(graph.table(groups))) {
    follow(list(dependencies).map(entry => ({ name: pythonName(graph.text(own(entry, 'name'))), extra: own(entry, 'extras') })), (to, name) => graph.directs.push({ name, importer: '.', isDev: true, to }))
  }
  graph.importers = [...new Set([...importers.keys(), ...(groups ? ['.'] : [])])]
  return { importers, groups }
}

// uv takes the file from this address, whatever the registry in `source` is.
function isOfPypi(address, name, version) {
  let url, file
  try { url = new URL(address); file = decodeURIComponent(url.pathname.split('/').at(-1)) } catch { return false }
  if (url.origin !== PYPI_FILES || url.username || url.password || file.length > MAX_FILE_NAME) return false
  // name-version-(build-)python-abi-platform.whl, or name-version.tar.gz, where the name can have dashes and digits too.
  const [, wheel, wheelVersion] = /^([^-/]+)-([^-/]+)(?:-[^-/]+){3,4}\.whl$/.exec(file) ?? [], [, source] = /^([^/]+)\.(?:zip|tgz|tar(?:\.\w+)?)$/.exec(file) ?? []
  if (wheel !== undefined) return pythonName(wheel) === pythonName(name) && PYTHON.compare(wheelVersion, version) === 0
  return source !== undefined && [...source.matchAll(/-/g)].some(({ index }) => pythonName(source.slice(0, index)) === pythonName(name) && PYTHON.compare(source.slice(index + 1), version) === 0)
}

const READERS = { npm: readNpm, pnpm: readPnpm, uv: readUv }
