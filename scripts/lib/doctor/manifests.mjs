// scripts/lib/doctor/manifests.mjs
// What stands beside a lockfile: manifests, to see if the lockfile was made from them, and the registry
// settings of npm and pnpm, to see where a package may come from. Pure. Nothing here is ever printed.
//
// olderThan(kind, lock, manifests) -> {names: [name], unread: [path], production: Set}
//   lock      {importers: Map of path -> table, and what the kind has besides: overrides, catalogs, settings, ignored, groups}. A
//             table is what the lockfile copied from a manifest: for npm the entry itself, for pnpm the importer, for
//             uv the metadata of the package
//   manifests(path) -> {ok: true, text} | {ok: false, why}, for a path relative to the lockfile. why 'outside': it
//             belongs to another project, and nothing is said about it
//   names     what the two do not have in common: a name that only one has, another version, or a move
//             between production and development. Both sides are first brought into one form
//   unread    manifests that could not be compared
//   production  'importer name' (with a zero byte between) for each name that a manifest wants in production now
// registriesOf({rc: [text], yaml: [text], isWhole}) -> {isOther, scopes: Set, isUnread}. rc: settings in the form of
//   .npmrc. yaml: pnpm-workspace.yaml and pnpm's config.yaml. isWhole: all that there are were read
//   isOther: a general registry that is not npmjs, in any of them. scopes: '@scope' with another registry in any
//   of them. Nothing lifts what another file says: a project cannot make the owner's private names public.
//   isUnread: something could not be read
// placesIn(text) -> [[key, value]]: the settings of an .npmrc or config.yaml that lead to more settings: prefix, globalconfig,
//   userconfig, npmrcauthfile
// NO_SETTINGS: that of a computer without any
import { readToml, readYaml } from './yaml-toml.mjs'

export const NO_SETTINGS = Object.freeze({ isOther: false, scopes: new Set(), isUnread: false })

export const isTable = x => x !== null && typeof x === 'object' && !Array.isArray(x)
export const own = (table, key) => (isTable(table) && Object.hasOwn(table, key) ? table[key] : undefined)
export const entriesOf = table => (isTable(table) ? Object.entries(table) : [])
const listOf = x => (Array.isArray(x) ? x : [])
const stringOf = x => (typeof x === 'string' ? x : '')

const tidy = spec => String(spec).trim().replace(/\s+/g, ' ') || '*'
const PRODUCTION = 'production ', DEVELOPMENT = 'development ', PEER = 'peer '
const nameIn = key => key.slice(key.indexOf(' ') + 1)

// Both sides are Maps of '<use> <name>' -> text. A wanted entry can also be {specs: [text], isOptional}.
function namesThatDiffer(locked, wanted) {
  const names = []
  for (const [key, want] of wanted) {
    const { specs, isOptional } = typeof want === 'string' ? { specs: [want] } : want
    if (locked.has(key) ? !specs.includes(locked.get(key)) : !isOptional) names.push(nameIn(key))
  }
  for (const key of locked.keys()) if (!wanted.has(key)) names.push(nameIn(key))
  return names
}

export function olderThan(kind, lock, manifests) {
  const names = new Set(), unread = [], production = new Set()
  const read = (path, parse, { isOptional = false } = {}) => {
    const { ok, text, why } = manifests(path)
    if (isOptional && why === 'missing') return {}
    const table = ok ? parse(text) : null
    if (!table && why !== 'outside') unread.push(path)
    return table
  }
  COMPARE[kind](lock, { read, add: list => list.forEach(name => names.add(name)), wants: (importer, name) => production.add(`${importer}\0${name}`) })
  return { names: [...names], unread, production }
}

const beside = (importer, file) => (importer === '.' ? file : `${importer}/${file}`)

function fromJson(text) {
  try {
    const table = JSON.parse(text.replace(/^\ufeff/, ''))
    return isTable(table) ? table : null
  } catch { return null }
}
function fromYaml(text) {
  const { docs, unknown } = readYaml(text)
  return unknown.length || docs.length > 1 || (docs[0] && !isTable(docs[0])) ? null : docs[0] ?? {}
}
function fromToml(text) {
  const { data, unknown } = readToml(text)
  return unknown.length ? null : data
}

// ---------------------------------------------------------------- npm

// A name in several sections has one version: that of the last one here.
function specsOf(table) {
  const specs = new Map()
  for (const [use, section] of [[DEVELOPMENT, 'devDependencies'], [PRODUCTION, 'dependencies'], [PRODUCTION, 'optionalDependencies']]) {
    for (const [name, spec] of entriesOf(own(table, section))) {
      if (use === PRODUCTION) specs.delete(DEVELOPMENT + name)
      specs.set(use + name, tidy(spec))
    }
  }
  return specs
}
const peersOf = table => entriesOf(own(table, 'peerDependencies')).map(([name, spec]) => [PEER + name, tidy(spec)])
const inProduction = specs => [...specs.keys()].filter(key => key.startsWith(PRODUCTION)).map(nameIn)

function compareNpm({ importers }, { read, add, wants }) {
  for (const [importer, table] of importers) {
    const manifest = read(beside(importer, 'package.json'), fromJson)
    if (!manifest) continue
    const wanted = specsOf(manifest)
    inProduction(wanted).forEach(name => wants(importer, name))
    add(namesThatDiffer(new Map([...specsOf(table), ...peersOf(table)]), new Map([...wanted, ...peersOf(manifest)])))
  }
}

// ---------------------------------------------------------------- pnpm

// 'a@^1>b@2' -> 'b'
function selected(selector) {
  const last = selector.slice(selector.search(/>(?=@?[A-Za-z][^>]*$)/) + 1), at = last.indexOf('@', 1)
  return at === -1 ? last : last.slice(0, at)
}

function comparePnpm(lock, { read, add, wants }) {
  const workspace = read('pnpm-workspace.yaml', fromYaml, { isOptional: true }), root = read('package.json', fromJson)
  if (!workspace || !root) return
  const catalogs = new Map(entriesOf(own(workspace, 'catalogs')))
  if (own(workspace, 'catalog')) catalogs.set('default', own(workspace, 'catalog'))
  const inCatalog = (catalog, name) => own(catalogs.get(catalog), name)
  for (const [catalog, table] of entriesOf(lock.catalogs)) {
    add(entriesOf(table).filter(([name, entry]) => tidy(own(entry, 'specifier')) !== tidy(inCatalog(catalog, name))).map(([name]) => name))
  }

  // $name is the version that the root has; catalog: that of the catalog.
  const rootSpecs = specsOf(root)
  const meant = ([selector, value]) => {
    const text = String(value)
    if (text.startsWith('$')) return [selector, rootSpecs.get(PRODUCTION + text.slice(1)) ?? rootSpecs.get(DEVELOPMENT + text.slice(1)) ?? text]
    return [selector, text.startsWith('catalog:') ? inCatalog(text.slice(8) || 'default', selected(selector)) ?? text : text]
  }
  const inManifest = [...entriesOf(own(root, 'resolutions')), ...entriesOf(own(own(root, 'pnpm'), 'overrides'))], inWorkspace = entriesOf(own(workspace, 'overrides'))
  // Which of the two counts depends on the version of pnpm.
  const lockedOverrides = new Map(entriesOf(lock.overrides).map(([selector, value]) => [`${PEER}${selector}`, tidy(value)]))
  const differing = [[...inManifest, ...inWorkspace], inManifest, inWorkspace].map(list => namesThatDiffer(lockedOverrides, new Map(list.map(meant).map(([selector, value]) => [`${PEER}${selector}`, tidy(value)]))))
  add(differing.sort((a, b) => a.length - b.length)[0].map(selected))
  const overrides = Map.groupBy([...entriesOf(lock.overrides), ...[...inManifest, ...inWorkspace].map(meant)], ([selector]) => selected(selector))

  const ignored = new Set(listOf(lock.ignored)), arePeersInstalled = own(lock.settings, 'autoInstallPeers') === 'true'
  for (const [importer, table] of lock.importers) {
    const manifest = importer === '.' ? root : read(beside(importer, 'package.json'), fromJson)
    if (!manifest) continue
    const locked = new Map(), wanted = new Map(), specs = specsOf(manifest), optional = new Set(Object.keys(own(manifest, 'optionalDependencies') ?? {}))
    inProduction(specs).forEach(name => wants(importer, name))
    for (const [use, section] of [[DEVELOPMENT, 'devDependencies'], [PRODUCTION, 'dependencies'], [PRODUCTION, 'optionalDependencies']]) {
      for (const [name, entry] of entriesOf(own(table, section))) locked.set(use + name, tidy(own(entry, 'specifier')))
    }
    const want = (key, spec, isOptional) => {
      const others = (overrides.get(nameIn(key)) ?? []).map(([, value]) => tidy(value))
      // `-` takes the package out.
      wanted.set(key, { specs: [spec, ...others], isOptional: isOptional || others.includes('-') })
    }
    for (const [key, spec] of specs) want(key, spec, optional.has(nameIn(key)) && ignored.has(nameIn(key)))
    for (const [key, spec] of peersOf(manifest)) {
      const name = nameIn(key), isOptional = own(own(own(manifest, 'peerDependenciesMeta'), name), 'optional') === true
      const [inUse, inDevelopment] = [PRODUCTION + name, DEVELOPMENT + name]
      if (wanted.has(inUse)) continue
      if (!wanted.has(inDevelopment)) {
        if (arePeersInstalled) want(inUse, spec, isOptional)
      } else if (locked.has(inUse)) {
        // For development, and a peer: pnpm may keep it as either.
        wanted.set(inUse, wanted.get(inDevelopment))
        wanted.delete(inDevelopment)
      }
    }
    add(namesThatDiffer(locked, wanted))
  }
}

// ---------------------------------------------------------------- uv

export const pythonName = name => name.toLowerCase().replace(/[-_.]+/g, '-')
const MAX_REQUIREMENT = 2000
const FROM_ELSEWHERE = 'elsewhere'
const partsOf = spec => spec.split(',').map(part => part.replace(/\s+/g, '')).filter(Boolean).sort().join(',')
const extrasOf = list => list.map(extra => pythonName(extra.trim())).filter(Boolean).sort().join(',')

// 'Name[b,a] >=1, <2 ; marker' or 'name @ url' -> {name, extras, spec}
function requirement(text) {
  const m = text.length <= MAX_REQUIREMENT ? /^\s*([A-Za-z0-9][\w.-]*)\s*(?:\[([^\]]*)\])?\s*([^;]*)/.exec(text) : null
  return m && { name: pythonName(m[1]), extras: extrasOf((m[2] ?? '').split(',')), spec: m[3].startsWith('@') ? FROM_ELSEWHERE : partsOf(m[3].replace(/[()]/g, '')) }
}

function compareUv({ importers, groups }, { read, add, wants }) {
  const root = read('pyproject.toml', fromToml)
  if (!root) return
  const sourcesIn = table => entriesOf(own(own(own(table, 'tool'), 'uv'), 'sources')).map(([name, source]) => [pythonName(name), source])
  const side = () => {
    const found = new Map() // a name can have several requirements, for different systems
    return { found, put: (use, name, text) => found.set(use + name, [...new Set([...(found.get(use + name)?.split(' and ') ?? []), text])].sort().join(' and ')) }
  }
  const compare = (importer, table, manifest) => {
    const locked = side(), wanted = side(), sources = new Map([...sourcesIn(root), ...sourcesIn(manifest)]), project = own(manifest, 'project')
    if (listOf(own(project, 'dynamic')).includes('dependencies')) return
    const putLocked = (use, entry) => {
      const isElsewhere = ['git', 'url', 'path', 'directory', 'editable', 'virtual'].some(key => own(entry, key) !== undefined)
      locked.put(use, pythonName(stringOf(own(entry, 'name'))), `${extrasOf(listOf(own(entry, 'extras')).map(String))}|${isElsewhere ? FROM_ELSEWHERE : partsOf(stringOf(own(entry, 'specifier')))}`)
    }
    listOf(own(table, 'requires-dist')).forEach(entry => putLocked(PRODUCTION, entry))
    for (const [, list] of entriesOf(own(table, 'requires-dev'))) listOf(list).forEach(entry => putLocked(DEVELOPMENT, entry))

    const want = (use, text) => {
      const parts = requirement(String(text))
      if (!parts) return
      if (use === PRODUCTION) wants(importer, parts.name)
      const source = sources.get(parts.name), isIndex = source === undefined || (Array.isArray(source) ? source : [source]).every(one => own(one, 'index') !== undefined)
      wanted.put(use, parts.name, `${parts.extras}|${isIndex ? parts.spec : FROM_ELSEWHERE}`)
    }
    listOf(own(project, 'dependencies')).forEach(text => want(PRODUCTION, text))
    for (const [, list] of entriesOf(own(project, 'optional-dependencies'))) listOf(list).forEach(text => want(PRODUCTION, text))
    for (const [, list] of entriesOf(own(manifest, 'dependency-groups'))) listOf(list).filter(item => typeof item === 'string').forEach(text => want(DEVELOPMENT, text)) // an included group is in the list itself
    listOf(own(own(own(manifest, 'tool'), 'uv'), 'dev-dependencies')).forEach(text => want(DEVELOPMENT, text))
    add(namesThatDiffer(locked.found, wanted.found))
  }
  if (groups) compare('.', { 'requires-dev': groups }, root)
  for (const [importer, table] of importers) {
    const manifest = importer === '.' ? root : read(beside(importer, 'pyproject.toml'), fromToml)
    if (manifest) compare(importer, table, manifest)
  }
}

const COMPARE = { npm: compareNpm, pnpm: comparePnpm, uv: compareUv }

// ---------------------------------------------------------------- registries

const SETTING = /^\s*["']?(?:(@[^:\s"']+):)?registry["']?\s*=(.*)$/
const PLACE = /^\s*["']?(prefix|globalconfig|userconfig|npmrc-?auth-?file)["']?\s*[=:](.*)$/i
const MAX_LINE = 5000
const bare = text => text.trim().replace(/^["']|["']$/g, '')
const isNpmjs = address => {
  try { const { protocol, host, pathname } = new URL(address); return /^https?:$/.test(protocol) && host === 'registry.npmjs.org' && pathname === '/' } catch { return false }
}

export const placesIn = text => text.split('\n').flatMap(line => {
  const [, key, value] = line.length > MAX_LINE ? [] : PLACE.exec(line) ?? []
  return key === undefined || bare(value) === '' ? [] : [[key.toLowerCase().replaceAll('-', ''), bare(value)]]
})

// Other lines are not looked at: some hold a token. An address that is a variable is another registry.
export function registriesOf({ rc, yaml, isWhole }) {
  const scopes = new Set(), tables = yaml.map(fromYaml)
  let isOther = false, isCut = false
  const take = (scope, address) => {
    if (isNpmjs(address)) return
    if (scope) scopes.add(scope.toLowerCase())
    else isOther = true
  }
  const takeLine = line => {
    if (line.length > MAX_LINE) { isCut = true; return }
    const [, scope, address] = SETTING.exec(line) ?? []
    if (address !== undefined) take(scope, bare(address))
  }
  for (const text of rc) text.split('\n').forEach(takeLine)
  for (const table of tables) {
    for (const [key, address] of entriesOf(own(table, 'registries'))) take(key === 'default' ? undefined : key, address)
    for (const [key, address] of entriesOf(table)) takeLine(`${key}=${stringOf(address)}`)
    // A package of a named registry looks in the lockfile like any other one.
    if (own(table, 'namedRegistries') !== undefined) isOther = true
  }
  return { scopes, isUnread: !isWhole || tables.includes(null) || isCut, isOther }
}
