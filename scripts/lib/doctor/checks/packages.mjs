// scripts/lib/doctor/checks/packages.mjs
// `packages`: packages with a known advisory, from the lockfiles of npm, pnpm and uv, asked at npm and OSV. No package
// tool runs. `other-lockfiles`: the lockfiles that nobody here reads, by name.
//
// PACKAGES: Check[], in the order of the report.
//
// What is sent: names and versions, by advisories.mjs, and only of packages that the lockfile says come from npmjs or PyPI.
// Of the others that it says nothing about the owner has to say yes first (--allow-npm-names).
// Findings of one importer: one for each vulnerable package that it names itself, one for each package that is malware, and ONE for
// all others together, because many direct dependencies bring the same few packages. The
// path is the lockfile, so its folderId is the folder of the lockfile, and its evidence is
// ctx.hash('<advisory id> <package>') for each advisory: GitHub's alerts are compared with both.
import path from 'node:path'
import { askNpm, askOsv, SEVERITIES } from '../advisories.mjs'
import { finding } from '../finding.mjs'
import { LOCKFILES, lockVersion, readLock } from '../lockfiles.mjs'
import { entriesOf, isTable, own } from '../manifests.mjs'
import { readInside, statInside } from '../read.mjs'
import { registriesOf } from '../registries.mjs'
import { cleanText } from '../secrets.mjs'
import { isTestPath } from '../test-paths.mjs'
import { NPM, PYTHON } from '../versions.mjs'
import { readToml } from '../yaml-toml.mjs'
import { hereTarget, pause, SECURITY } from './config-common.mjs'
import { count, fileNamed, named, some } from './work-common.mjs'

const MAX_LOCK = 32 * 1024 * 1024
const REST_MS = 1500 // for the findings, after the last answer
const MAX_ROUNDS = 5
const MAX_SEEN = 10
const MAX_LISTED = 200 // of the joined item
const MAX_WORST = 3
const MAX_IDS = 5
const PER_TURN = 200
const MAX_VERSION = 40 // shown
const MAX_TEXT = 480 // finding() takes 500
const YES = 'npm-names'

const { dirname, basename, join } = path.posix
const timeout = () => Object.assign(new Error('the time is over'), { code: 'TIMEOUT' })
const IN_PACKAGES = /(?:^|\/)node_modules\//
// family: any lockfile of the same family covers it. lock: only this one does; without both, none that the doctor knows.
// mayHave: whether a text can name dependencies
const MANIFESTS = {
  'package.json': { family: 'js', mayHave: text => /"(?:devD|optionalD|d)ependencies"\s*:\s*\{\s*"/.test(text) }, 'pyproject.toml': { family: 'python', mayHave: hasPythonDependencies },
  'setup.py': { family: 'python', mayHave: text => REQUIRES.test(text) }, 'setup.cfg': { family: 'python', mayHave: text => REQUIRES.test(text) }, Pipfile: { lock: 'Pipfile.lock', mayHave: text => /packages/.test(text) },
  'Cargo.toml': { lock: 'Cargo.lock', mayHave: text => /dependencies/.test(text) }, Gemfile: { lock: 'Gemfile.lock', mayHave: () => true }, 'composer.json': { lock: 'composer.lock', mayHave: text => /"require/.test(text) },
  'mix.exs': { lock: 'mix.lock', mayHave: () => true }, 'mix.lock': { mayHave: () => true }, 'pom.xml': { mayHave: text => /dependency|plugin|parent/.test(text) },
}
const REQUIRES = /(?:install|setup|tests|extras)_require/
const FAMILY = { npm: 'js', pnpm: 'js', uv: 'python' }
// With its dashes half of all these ids look like a secret, and cleaning masks them.
const idOf = ({ id }) => (id.startsWith('GHSA-') ? id.replaceAll('-', ' ') : id)
const keyOf = ({ name, version }) => `${name}\0${version}`
// A package that a finding is about and does not show.
const markOf = (ctx, p) => ctx.hash(`package ${keyOf(p)}`).slice(0, 8)
const worst = hits => hits.map(hit => hit.severity).sort((a, b) => SEVERITIES.indexOf(b) - SEVERITIES.indexOf(a))[0]
const plural = (n, one, more) => (n === 1 ? one : more)

// ---------------------------------------------------------------- files

// All files of the project outside node_modules, and lockfiles beside a manifest that git ignores.
async function filesOf(ctx) {
  const { tracked, untracked } = await ctx.files(), files = new Set([...tracked.map(f => f.path), ...untracked].filter(file => !IN_PACKAGES.test(file)))
  const folders = new Set([...files].filter(file => manifestAt(file)?.family).map(dirname))
  let n = 0
  for (const folder of folders) {
    if (n++ % PER_TURN === 0) await pause(ctx)
    for (const name of [...Object.keys(LOCKFILES), 'yarn.lock', 'bun.lock']) if (statInside(ctx.repo.top, join(folder, name))) files.add(join(folder, name))
  }
  return [...files].sort()
}
// A file that git tracks and that is gone is no lockfile any more.
const locksIn = (ctx, files) => files.filter(file => Object.hasOwn(LOCKFILES, basename(file)) && statInside(ctx.repo.top, file))

const upwards = folder => (folder === '.' ? ['.'] : [folder, ...upwards(dirname(folder))])

const manifestAt = file => (Object.hasOwn(MANIFESTS, basename(file)) ? MANIFESTS[basename(file)] : undefined)

// Manifests that name dependencies, without those of tests and examples. One that is there and cannot be read may name some.
function* withDependencies(ctx, files) {
  for (const file of files) {
    const manifest = manifestAt(file)
    if (!manifest || isTestPath(file)) continue
    const { ok, text, why } = readInside(ctx.repo.top, file)
    if (ok ? manifest.mayHave(text) : why !== 'missing') yield { file, folder: dirname(file), family: manifest.family, lock: manifest.lock }
  }
}

// In the project, its extras and groups, and what uv, PDM and Poetry have besides.
function hasPythonDependencies(text) {
  const { data, unknown } = readToml(text), project = own(data, 'project'), tool = name => own(own(data, 'tool'), name)
  if (unknown.length) return /dependenc/.test(text)
  const holds = x => (Array.isArray(x) ? x.length > 0 : isTable(x) && Object.keys(x).length > 0)
  const lists = [own(project, 'optional-dependencies'), own(data, 'dependency-groups'), own(tool('pdm'), 'dev-dependencies')].flatMap(table => entriesOf(table).map(([, list]) => list))
  const groups = entriesOf(own(tool('poetry'), 'group')).map(([, group]) => own(group, 'dependencies'))
  return [own(project, 'dependencies'), own(tool('uv'), 'dev-dependencies'), own(tool('poetry'), 'dependencies'), own(tool('poetry'), 'dev-dependencies'), ...lists, ...groups].some(holds)
}

// ---------------------------------------------------------------- one lockfile

// Every place where npm or pnpm of this owner may name a registry for this folder and the projects of its lockfile.
function registriesFor(ctx, folder, importers) {
  const { env, home } = ctx, config = [join(home, '.config'), join(home, 'Library/Preferences'), ...(env.XDG_CONFIG_HOME ? [path.resolve(home, env.XDG_CONFIG_HOME)] : [])]
  return registriesOf({
    env, home, beside: join(folder, '.npmrc'),
    project: [...upwards(folder).flatMap(at => [['rc', join(at, '.npmrc')], ['yaml', join(at, 'pnpm-workspace.yaml')]]), ...importers.map(at => ['rc', join(folder, at, '.npmrc')])],
    owner: [['rc', join(home, '.npmrc')], ...config.flatMap(at => [['rc', join(at, 'pnpm/rc')], ['yaml', join(at, 'pnpm/config.yaml')]])],
    // A link in the path of a folder of the owner is in order, one in the place of the file is not followed.
    read: (file, isOwners) => {
      if (ctx.left() <= 0) throw timeout()
      return isOwners ? readInside(dirname(file), basename(file)) : readInside(ctx.repo.top, file)
    },
  })
}

function readOne(ctx, file) {
  const kind = LOCKFILES[basename(file)], folder = dirname(file), lock = { file, kind, folder, target: hereTarget(ctx, ctx.hash(`file ${file}`)), asked: [], waiting: 0 }
  const { ok, text, why } = readInside(ctx.repo.top, file, { max: MAX_LOCK })
  if (!ok) return { ...lock, refused: why }
  let registries
  const read = readLock(kind, text, { left: ctx.left, ...(kind !== 'uv' && { registries: importers => (registries = registriesFor(ctx, folder, importers)) }), manifests: name => readInside(ctx.repo.top, join(folder, name)) })
  const isAllowed = registries && !registries.isUnread && ctx.allowed(YES), asked = read.packages.filter(p => !p.isUnsaid || isAllowed)
  return { ...lock, read, asked, waiting: read.packages.length - asked.length, isUnsure: Boolean(registries?.isUnread) }
}

// ---------------------------------------------------------------- the check

const packages = {
  ...SECURITY, id: 'packages', when: 'full', needsNetwork: true, timeoutMs: 40000,
  applies: async ctx => locksIn(ctx, await filesOf(ctx)).length > 0,
  async run(ctx) {
    const files = await filesOf(ctx), locks = []
    for (const file of locksIn(ctx, files)) {
      locks.push(await inTime(ctx, () => readOne(ctx, file)) ?? { file, target: hereTarget(ctx, ctx.hash(`file ${file}`)), asked: [], waiting: 0, isLate: true })
    }
    leaveOpen(ctx, locks)
    const services = await askAbout(ctx, locks)
    const results = []
    for (const lock of locks) results.push({ lock, ...await vulnerableIn(ctx, lock, services[FAMILY[lock.kind]]) })
    const advice = await adviceFor(results.flatMap(({ lock, items }) => items.flatMap(item => item.parts.filter(p => p.isItself && !p.hits.some(hit => hit.malware)).map(p => ({ ...p, family: FAMILY[lock.kind] })))), services)

    const done = [], partial = []
    for (const { lock, items, isLate } of results) {
      lock.isLate ||= isLate
      const looked = { target: lock.target, findings: items.map(item => findingOf(ctx, lock, item, advice)) }
      if (isWhole(lock, services[FAMILY[lock.kind]])) done.push(looked)
      else if (looked.findings.length) partial.push(looked)
    }
    const quiet = results.flatMap(result => result.quiet)
    return {
      done, partial, targets: locks.map(lock => lock.target), notChecked: [...gapsOf(locks, services), ...besideLocks(ctx, files, locks)],
      collapsed: quiet.length ? [{ text: `vulnerable ${plural(quiet.length, 'package', 'packages')} that only development uses, worst: ${worst(quiet.flatMap(({ hits }) => hits))}`, count: quiet.length }] : [],
    }
  },
}

// An open finding is not closed by leaving its package out: a line in .npmrc must not make a project look clean. Only while the
// lockfile holds a version that the finding is about; with another one the finding would say what is no longer true.
function leaveOpen(ctx, locks) {
  const saved = Map.groupBy(ctx.saved('packages'), f => f.target.name)
  for (const lock of locks) {
    const about = new Set((saved.get(lock.target.name) ?? []).flatMap(({ seen }) => [...seen.packages.map(({ package: name, version }) => keyOf({ name, version })), ...(seen.others ?? [])]))
    // The texts of a finding were cleaned.
    lock.staysOpen = (lock.read?.byRegistry ?? []).some(p => about.has(keyOf({ name: cleanText(p.name), version: cleanText(p.version) })) || about.has(markOf(ctx, p)))
  }
}

// null when the time of the check is over.
async function inTime(ctx, make) {
  try { await pause(ctx); return make() } catch (e) { if (e?.code === 'TIMEOUT') return null; throw e }
}

// {js, python}: {answer, ask(packages) -> Promise<Answer>, byKey: Map, versions}. Every package once, whichever lockfile holds it.
async function askAbout(ctx, locks) {
  const deadline = Date.now() + Math.max(0, ctx.left() - REST_MS)
  const one = async (family, askService, versions) => {
    const asked = new Map(locks.filter(lock => FAMILY[lock.kind] === family).flatMap(lock => lock.asked).map(({ name, version }) => [keyOf({ name, version }), { name, version }]))
    const ask = list => askService(list, { fetch: ctx.fetch, deadline }), answer = await ask([...asked.values()])
    const keys = list => new Set(list.map(keyOf))
    return { ask, versions, answer, byKey: hitsByKey(answer), unread: keys(answer.unread), partly: keys(answer.partly) }
  }
  const [js, python] = await Promise.all([one('js', askNpm, NPM), one('python', askOsv, PYTHON)])
  return { js, python }
}
const hitsByKey = ({ hits }) => Map.groupBy(hits, hit => keyOf({ name: hit.package, version: hit.version }))

// items: [{kind, importer, name?, parts: [{name, version, hits, isItself, through?}]}]. kind: 'own', a direct dependency called `name`;
// 'malware', a package called that which others bring; 'joined', all else. through: the direct dependency with the shortest
// way to it, absent when none leads there. quiet: packages that only development uses, in none of the items.
async function vulnerableIn(ctx, lock, service) {
  const items = new Map(), quiet = []
  for (const p of lock.asked) {
    const hits = service.byKey.get(keyOf(p))
    if (!hits) continue
    const direct = await inTime(ctx, () => p.direct)
    if (!direct) return { items: [...items.values()], quiet, isLate: true }
    const lines = direct.length ? direct : [{ importer: '.', dev: p.isDev }], malware = hits.filter(hit => hit.malware)
    let isShown = false
    for (const [importer, own] of Map.groupBy(lines, line => line.importer)) {
      const inUse = own.find(line => !line.dev), shown = inUse ? hits : malware
      if (!shown.length) continue
      const add = (kind, name, part) => {
        const key = `${importer}\0${kind}\0${name}`
        if (!items.has(key)) items.set(key, { kind, importer, name, parts: [] })
        items.get(key).parts.push({ name: p.name, version: p.version, hits: shown, ...part })
      }
      const itself = own.filter(line => line.isItself), through = (inUse ?? own[0]).name
      for (const { name } of itself) add('own', name, { isItself: true })
      if (!itself.length) add(...(malware.length ? ['malware', p.name] : ['joined', undefined]), { isItself: false, through })
      isShown = true
    }
    if (!isShown) quiet.push({ hits })
  }
  return { items: [...items.values()], quiet }
}

// ---------------------------------------------------------------- which version is safe

// Map of family, name and version -> {to} | {after} | {none} | {isUnknown}. A version is named only when the
// service has no advisory for it either.
async function adviceFor(parts, services) {
  const advice = new Map()
  for (const [family, list] of Map.groupBy(parts, p => p.family)) {
    const { ask, versions } = services[family]
    let open = [...new Map(list.map(p => [keyOf(p), { key: `${family}\0${keyOf(p)}`, name: p.name, at: p.version, hits: p.hits }])).values()]
    for (let round = 0; open.length; round++) {
      const next = []
      for (const one of open) {
        const step = round < MAX_ROUNDS ? stepFrom(one, versions) : { isUnknown: true }
        if (step.candidate) next.push({ ...one, at: step.candidate })
        else advice.set(one.key, step)
      }
      if (!next.length) break
      const answer = await ask(next.map(({ name, at }) => ({ name, version: at }))), found = hitsByKey(answer), unread = new Set(answer.unread.map(keyOf))
      open = []
      for (const one of next) {
        const key = keyOf({ name: one.name, version: one.at }), hits = found.get(key)
        if (!answer.ok || unread.has(key)) advice.set(one.key, { isUnknown: true })
        else if (hits) open.push({ ...one, hits })
        else advice.set(one.key, { to: one.at })
      }
    }
  }
  return advice
}

function stepFrom({ at, hits }, { compare }) {
  if (hits.some(hit => hit.isPossible)) return { isUnknown: true }
  const ends = hits.map(hit => hit.fixed ?? hit.lastBad)
  if (ends.includes(null)) return { none: true }
  const highest = [...ends].sort(compare).at(-1)
  if (hits.some(hit => hit.fixed === null && compare(hit.lastBad, highest) === 0)) return { after: highest }
  return compare(highest, at) > 0 ? { candidate: highest } : { none: true }
}

// ---------------------------------------------------------------- words

const inImporter = ({ importer }) => (importer === '.' ? '' : ` in ${fileNamed(importer)}`)
const short = version => (version.length > MAX_VERSION ? `${version.slice(0, MAX_VERSION)}…` : version)
const label = ({ name, version }) => `${named(name)} ${short(version)}`
// An alias has the name that the project gave it.
const itself = (item, p) => (p.name === item.name ? label(p) : `${named(item.name)}, which is ${label(p)},`)

const RULE = { own: item => item.name, malware: item => `malware ${item.name}`, joined: () => '(brought by others)' }
const isMild = ({ severity }) => severity === 'low' || severity === 'moderate'

function findingOf(ctx, lock, item, advice) {
  const order = (a, b) => SEVERITIES.indexOf(worst(b.hits)) - SEVERITIES.indexOf(worst(a.hits)) || (keyOf(a) < keyOf(b) ? -1 : 1)
  const parts = item.parts.sort(order), bad = parts.filter(p => p.hits.some(hit => hit.malware)), hits = parts.flatMap(p => p.hits)
  const evidence = [...new Set(hits.map(hit => ctx.hash(`${hit.id} ${hit.package}`)))]
  const text = bad.length ? textOfMalware(item, evidence.length, bad) : item.kind === 'own' ? textOfOwn(item, parts, evidence.length) : textOfJoined(item, parts, evidence.length)
  const steps = bad.length ? stepsOfMalware(item, bad) : item.kind === 'own' ? stepsOfOwn(item, parts, p => advice.get(`${FAMILY[lock.kind]}\0${keyOf(p)}`), lock.kind === 'uv' ? PYTHON : NPM) : stepsOfJoined(lock, parts)
  return finding({
    check: 'packages', group: 'security', family: 'package', fix: 'package', rule: `${item.importer} ${RULE[item.kind](item)}`, path: lock.file, target: lock.target,
    evidence, count: evidence.length, cls: bad.length ? 'urgent' : hits.every(isMild) ? 'convenient' : 'important', text, fixFacts: { steps },
    seen: item.kind === 'joined' ? seenOfJoined(ctx, item, parts) : {
      ...(item.kind === 'own' && { direct: item.name }), importer: item.importer,
      packages: parts.slice(0, MAX_SEEN).map(p => ({
        package: p.name, version: p.version, severity: worst(p.hits), advisories: idsOf(p).slice(0, MAX_IDS), malware: p.hits.some(hit => hit.malware), through: p.through,
      })),
      ...(parts.length > MAX_SEEN && { others: parts.slice(MAX_SEEN).map(p => markOf(ctx, p)) }),
    },
  })
}

const idsOf = p => [...new Set(p.hits.map(idOf))]

// The sentence names three of them. The next step cannot be followed without the names of the others.
const seenOfJoined = (ctx, { importer }, parts) => ({
  importer, packages: parts.slice(0, MAX_LISTED).map(p => ({ package: p.name, version: p.version, severity: worst(p.hits), advisories: idsOf(p), through: p.through })),
  ...(parts.length > MAX_LISTED && { others: parts.slice(MAX_LISTED).map(p => markOf(ctx, p)) }),
})

const known = n => `${count(n, 'known vulnerability', 'known vulnerabilities')}`

function have(parts, n) {
  const hits = parts.flatMap(p => p.hits), unsure = hits.filter(hit => hit.isPossible).length
  return `${plural(parts.length, 'has', 'have')} ${known(n)}, worst: ${worst(hits)}${unsure ? `; ${unsure} of them only perhaps, because the advisory gives its versions in another form` : ''}`
}

const textOfOwn = (item, parts, n) => `${itself(item, parts[0])}${inImporter(item)}${parts.length > 1 ? ` and ${count(parts.length - 1, 'other version')} of it` : ''} ${have(parts, n)}`

function textOfJoined(item, parts, n) {
  const [first] = parts
  if (parts.length === 1) return `${label(first)}${first.through === undefined ? ', which no direct dependency leads to' : bringer(item, first)}, ${have(parts, n)}`
  const names = parts.slice(0, MAX_WORST).map(p => `${label(p)} (${p.through === undefined ? 'no direct dependency leads to it' : `through ${named(p.through)}`})`)
  const unnamed = parts.length - MAX_LISTED, whose = `your dependencies${inImporter(item)} bring in`
  const rest = `; the rest are in the list of this item${unnamed > 0 ? `, ${unnamed} are not named` : ''}`
  const textWith = shown => `${count(parts.length, 'package')} that ${whose} ${have(parts, n)}; ${shown === parts.length ? 'they are' : shown > 1 ? 'the worst are' : 'the worst is'} ${some(names.slice(0, shown))}${shown < parts.length ? rest : ''}`
  // Fewer names when they are long, and none is cut.
  let shown = names.length
  while (shown > 1 && textWith(shown).length > MAX_TEXT) shown--
  return textWith(shown)
}

const bringer = (item, p) => (p.isItself ? inImporter(item) : p.through === undefined ? '' : `, brought by ${named(p.through)}${inImporter(item)}`)

function textOfMalware(item, n, bad) {
  const more = n - new Set(bad.flatMap(p => p.hits).filter(hit => hit.malware).map(hit => `${hit.id} ${hit.package}`)).size
  return `${some(bad.map(label), { max: 2 })}${bringer(item, bad[0])}, ${plural(bad.length, 'is', 'are')} known malware (${idOf(bad[0].hits.find(hit => hit.malware))})${more ? `; and ${known(more)}` : ''}`
}

const stepsOfMalware = (item, bad) =>
  `remove ${some(bad.map(label), { max: 2 })}${bringer(item, bad[0])}: known malware; then renew every login and key that was on this computer while it was installed`

const stepsOfOwn = (item, parts, adviceOf, { isNewMajor }) =>
  `${stepOf(item, parts[0], adviceOf(parts[0]) ?? { isUnknown: true }, isNewMajor)}${parts.length > 1 ? `; ${count(parts.length - 1, 'other version')} of it too` : ''}`

// Each takes the newest versions that the manifests and the packages allow, indirect ones too, and leaves the manifests as they are.
// docs.npmjs.com/cli/commands/npm-update, pnpm.io/cli/update, docs.astral.sh/uv/concepts/projects/sync
const UPDATE = {
  npm: () => '`npm update`',
  pnpm: ({ importers }) => `\`pnpm ${importers.some(at => at !== '.') ? '--recursive ' : ''}update --no-save\``,
  uv: () => '`uv lock --upgrade` and then `uv sync`', // the first changes the lockfile alone
}

function stepsOfJoined({ kind, folder, read }, parts) {
  const rest = parts.some(p => p.through !== undefined) ? 'what that does not fix needs a new version of the direct dependency that brings it' : 'find out what brings the rest, and update that'
  return `bring the lockfile up to date within the allowed versions: ${UPDATE[kind](read)}${folder === '.' ? '' : ` in ${fileNamed(folder)}`}; ${rest}; then scan again to see what is left`
}

function stepOf(item, p, { to, after, none }, isNewMajor) {
  const name = `${named(item.name)}${inImporter(item)}`
  if (none) return `${name} ${short(p.version)}: no fixed version yet; look for a replacement`
  const update = `update ${name} from ${short(p.version)}`
  if (after) return `${update} to a version after ${short(after)}`
  if (!to) return `${update}; which version is safe could not be asked, so scan again first`
  return `${update} to ${short(to)}${!isNewMajor(p.version, to) ? '' : /^0\./.test(p.version) && /^0\./.test(to) ? ', a new minor version, which below 1.0 can break things' : ', a new major version'}`
}

// ---------------------------------------------------------------- what was not checked

const WHY = { link: 'the scan does not follow a link', 'too-big': 'too big', binary: 'not a text' }
const isRefused = ({ read }) => !read || (!read.ok && read.reason !== undefined)
const isWhole = (lock, service) => !lock.isLate && !isRefused(lock) && !lock.waiting && !lock.staysOpen && !lock.read.missing && !lock.read.misplaced && service.answer.ok && !lock.asked.some(p => service.unread.has(keyOf(p)))

const NO_ANSWER = { timeout: 'not in time', 'no-network': 'no connection', answer: 'the answer was cut off or has another form', 'too-big': 'too many packages for one question' }

function gapsOf(locks, services) {
  const out = []
  // One line for all lockfiles with the same gap: say(names, how many in all).
  const add = (reason, list, say, { kind = 'needs-you', number = () => 0, ...more } = {}) => {
    if (list.length) out.push({ reason, kind, text: say(some(list.map(lock => fileNamed(lock.file))), list.reduce((sum, lock) => sum + number(lock), 0)), ...more })
  }
  const read = locks.filter(lock => lock.read)
  for (const [why, list] of Map.groupBy(locks.filter(lock => lock.refused), lock => WHY[lock.refused] ?? 'it cannot be opened')) add('not-read', list, names => `the packages in ${names} were not checked: ${why}`)
  add('timeout', locks.filter(lock => lock.isLate), names => `the packages in ${names} were not all checked: not in time`)
  for (const lock of read.filter(({ read: { ok, reason } }) => !ok && reason !== 'version')) {
    const { unknownLines: lines } = lock.read, at = lines.length ? ` (${plural(lines.length, 'line', 'lines')} ${some(lines.map(String), { max: 5 })})` : ''
    add('format', [lock], names => `${names} has parts that the doctor does not understand${at}, so its packages were not all checked; a merge conflict is one reason`)
  }
  add(YES, read.filter(lock => lock.waiting && !lock.isUnsure), (names, n) => `the lockfile does not say where ${count(n, 'package')} ${plural(n, 'comes', 'come')} from (${names}); \`scan --allow-npm-names\` asks npm about them by name`, { number: lock => lock.waiting })
  add('npm-settings', read.filter(lock => lock.waiting && lock.isUnsure), (names, n) => `${count(n, 'package')} in ${names} ${plural(n, 'was', 'were')} not checked: the lockfile does not say where they come from, and not all registry settings of npm and pnpm are known (a file could not be read, or a setting leads to one that the doctor does not open)`, { number: lock => lock.waiting })
  add('left-out', read.filter(lock => lock.staysOpen), names => `an open finding in ${names} may be about a package that was not checked now, because the lockfile or a registry setting says that it comes from another registry; so it stays open; if that is in order, dismiss the finding`)
  add('missing', read.filter(lock => lock.read.missing), (names, n) => `${names} ${plural(n, 'leads', 'lead')} to ${count(n, 'package')} that it does not hold; run the install, then scan again`, { number: lock => lock.read.missing })
  const isUv = lock => lock.kind === 'uv', misplaced = read.filter(lock => lock.read.misplaced), number = lock => lock.read.misplaced
  add('misplaced', misplaced.filter(lock => !isUv(lock)), (names, n) => `${count(n, 'package')} in ${names} ${plural(n, 'was', 'were')} not checked: the address at npm is not the one of the name and version, so nobody knows what is installed; look at \`resolved\` there`, { number })
  add('misplaced', misplaced.filter(isUv), (names, n) => `${count(n, 'package')} in ${names} ${plural(n, 'was', 'were')} not checked: an address does not lead to the file of this name and version at PyPI, so nobody knows what is installed; look at \`url\` there`, { number })
  add('older', read.filter(lock => lock.read.older.length), (names, n) => `the lockfile does not match ${manifestOf(read)} (${count(n, 'name')}, ${names}); run the install, then scan again`, { number: lock => lock.read.older.length })
  add('not-compared', read.filter(lock => lock.read.unread.length), (names, n) => `nobody knows if ${names} is up to date: ${count(n, 'manifest')} beside it could not be read`, { number: lock => lock.read.unread.length })

  for (const [family, service] of [['js', 'npm'], ['python', 'OSV']]) {
    const { answer, unread, partly } = services[family], own = read.filter(lock => FAMILY[lock.kind] === family)
    if (!answer.ok) add('no-answer', own.filter(lock => lock.asked.length), names => `${service} did not say which packages in ${names} are vulnerable: ${answer.status ? `it answered with status ${answer.status}` : NO_ANSWER[answer.reason]}; scan again`)
    add('odd-version', own.filter(lock => lock.asked.some(p => unread.has(keyOf(p)))), (names, n) => `${count(n, 'package')} in ${names} ${plural(n, 'was', 'were')} not checked: the name or version has a form that ${service} does not know`, { number: lock => lock.asked.filter(p => unread.has(keyOf(p))).length })
    add('prerelease', own.filter(lock => lock.asked.some(p => partly.has(keyOf(p)))), (names, n) => `${count(n, 'prerelease version was', 'prerelease versions were')} checked only in part (${names})`, { kind: 'not-available', number: lock => lock.asked.filter(p => partly.has(keyOf(p))).length })
  }
  add('other-place', read.filter(lock => lock.read.leftOut), (names, n) => `${count(n, 'package')} from other places ${plural(n, 'was', 'were')} not checked (${names})`, { kind: 'not-available', number: lock => lock.read.leftOut })
  return out
}
const manifestOf = read => [...new Set(read.filter(lock => lock.read.older.length).map(lock => (lock.kind === 'uv' ? '`pyproject.toml`' : '`package.json`')))].join(' and ')

// Manifests below a lockfile that it was not made for: a new workspace project, or one that was never installed.
function besideLocks(ctx, files, locks) {
  const known = new Set(locks.flatMap(({ read, folder, kind }) => (read?.importers ?? []).map(importer => `${FAMILY[kind]} ${join(folder, importer)}`)))
  const byFolder = locksByFolder(files), read = new Set(locks.filter(lock => lock.read?.ok).map(lock => lock.file))
  const left = [...withDependencies(ctx, files)].filter(({ folder, family }) => {
    const nearest = upwards(folder).map(at => byFolder.get(`${family} ${at}`)).find(Boolean)
    return !known.has(`${family} ${folder}`) && nearest?.some(file => read.has(file))
  })
  return left.length ? [{ reason: 'not-in-lockfile', kind: 'not-available', text: `the dependencies in ${some(left.map(({ file }) => fileNamed(file)))} are in no lockfile, so they were not checked` }] : []
}

// ---------------------------------------------------------------- lockfiles of others

// [word for `reason`, name, file names, family]
const OTHERS = [
  ['yarn', 'Yarn', /^yarn\.lock$/, 'js'], ['bun', 'Bun', /^bun\.lockb?$/, 'js'], ['deno', 'Deno', /^deno\.lock$/, 'js'],
  ['poetry', 'Poetry', /^poetry\.lock$/, 'python'], ['pdm', 'PDM', /^pdm\.lock$/, 'python'], ['pipenv', 'Pipenv', /^Pipfile\.lock$/, 'python'],
  ['requirements', 'pip', /^(?:requirements[\w.-]*\.txt|pylock\.toml)$/, 'python'], ['cargo', 'Cargo', /^Cargo\.lock$/], ['go', 'Go', /^go\.(?:mod|sum)$/], ['ruby', 'Bundler', /^Gemfile\.lock$/],
  ['composer', 'Composer', /^composer\.lock$/], ['cocoapods', 'CocoaPods', /^Podfile\.lock$/], ['swift', 'Swift', /^Package\.resolved$/], ['gradle', 'Gradle', /^(?:gradle\.lockfile|build\.gradle(?:\.kts)?)$/],
  ['dart', 'Dart', /^pubspec\.lock$/], ['nuget', 'NuGet', /^(?:packages\.lock\.json|packages\.config|.+\.csproj)$/],
]
const familyOf = file => FAMILY[Object.hasOwn(LOCKFILES, basename(file)) ? LOCKFILES[basename(file)] : ''] ?? OTHERS.find(([, , form, family]) => family && form.test(basename(file)))?.[3]

// '<family> <folder>' -> the lockfiles there, those of others too
const locksByFolder = files => Map.groupBy(files.filter(familyOf), file => `${familyOf(file)} ${dirname(file)}`)

const otherLockfiles = {
  ...SECURITY, id: 'other-lockfiles',
  async run(ctx) {
    const files = await filesOf(ctx), notChecked = []
    const add = (reason, text) => notChecked.push({ reason, kind: 'not-available', text })
    for (const [reason, tool, form] of OTHERS) {
      const own = files.filter(file => form.test(basename(file)))
      if (own.length) add(reason, `the packages of ${tool} were not checked for known vulnerabilities (${some(own.map(file => fileNamed(file)))}): the doctor reads npm, pnpm and uv lockfiles`)
    }
    for (const file of locksIn(ctx, files)) {
      await pause(ctx)
      const { ok, text } = readInside(ctx.repo.top, file, { max: MAX_LOCK }), kind = LOCKFILES[basename(file)]
      const { version, isRead } = ok ? lockVersion(kind, text) : {}
      if (version && !isRead) add(`${kind}-version`, `the packages in ${fileNamed(file)} were not checked for known vulnerabilities: the doctor does not read version ${version.slice(0, 10)} of this format`)
    }
    const covered = locksByFolder(files), all = new Set(files), isCovered = ({ folder, family, lock }) => upwards(folder).some(at => (family ? covered.has(`${family} ${at}`) : lock && all.has(join(at, lock))))
    const left = [...withDependencies(ctx, files)].filter(manifest => !isCovered(manifest))
    if (left.length) add('no-lockfile', `the dependencies in ${some(left.map(({ file }) => fileNamed(file)))} were not checked for known vulnerabilities: there is no lockfile that the doctor reads`)
    return { done: [], targets: [], notChecked }
  },
}

export const PACKAGES = [packages, otherLockfiles]
