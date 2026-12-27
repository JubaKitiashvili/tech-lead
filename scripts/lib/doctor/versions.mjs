// scripts/lib/doctor/versions.mjs
// Version numbers of npm and of Python: which one is higher, and whether an advisory is about one. Pure.
//
// inRange(version, range) -> true | false | null, for the ranges of npm advisories: < <= > >= =, spaces, ||
//   and *, a version of one or two numbers too. By order alone, so 2.0.0-beta.1 is in <2.0.0. null: the
//   range or the version has another form, and nobody knows
// endOf(version, range) -> {fixed, lastBad}: the first version after the one given that the range leaves
//   out (`<X`), or the last one that it names (`<=X`). Both null: the range has no end, or another form
// neighbours(version) -> [version]: npm's service says little about a prerelease, so it is asked about
//   these too: the release itself and a version just below it. Without a prerelease only the version
// NPM, PYTHON = {isVersion(text), compare(a, b) -> number, null when one has another form, isNewMajor(from, to)}
//   isNewMajor: another first number, or below 1.0 another second one
// isPrerelease(version) -> boolean, of an npm version
const MAX_VERSION = 256
const MAX_RANGE = 10000
const FULL = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const SHORT = /^(\d+)(?:\.(\d+))?$/
const HIGHEST = 99999

// Numbers in a version can be longer than what a double holds.
function byNumber(a, b) {
  const [x, y] = [a, b].map(digits => digits.replace(/^0+(?=\d)/, ''))
  return x.length - y.length || (x < y ? -1 : x > y ? 1 : 0)
}
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function parsed(version) {
  const m = version.length <= MAX_VERSION ? FULL.exec(version) : null
  return m && { numbers: m.slice(1, 4), pre: m[4]?.split('.') ?? [] }
}

function compareParsed(a, b) {
  for (let i = 0; i < 3; i++) {
    const order = byNumber(a.numbers[i], b.numbers[i])
    if (order) return order
  }
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const [isX, isY] = [x, y].map(part => /^\d+$/.test(part))
    const order = isX && isY ? byNumber(x, y) : isX !== isY ? (isX ? -1 : 1) : byText(x, y)
    if (order) return order
  }
  return 0
}

// ---------------------------------------------------------------- ranges

// [[{op, version, text}] | null]: one list for each part between ||, null for a part of another form.
function clausesOf(range) {
  if (range.length > MAX_RANGE) return [null]
  return range.split('||').map(part => {
    const words = part.trim().replace(/([<>=])\s+/g, '$1').split(/\s+/)
    const tests = words.map(testsOf)
    return tests.includes(null) ? null : tests.flat()
  })
}

function testsOf(word) {
  if (word === '*') return []
  const [, op = '=', text] = /^(<=|>=|<|>|=)?(.+)$/.exec(word) ?? []
  if (text === undefined) return null
  const test = (sign, full) => ({ op: sign, version: parsed(full), text: full })
  if (parsed(text)) return [test(op, text)]
  // <=2 is all of 2.x, >2 begins with 3.0.0
  const [, major, minor] = SHORT.exec(text) ?? []
  if (major === undefined || text.length > 15) return null
  const first = `${major}.${minor ?? 0}.0`, next = minor === undefined ? `${Number(major) + 1}.0.0` : `${major}.${Number(minor) + 1}.0`
  if (op === '=') return [test('>=', first), test('<', next)]
  return [{ '<': test('<', first), '>=': test('>=', first), '<=': test('<', next), '>': test('>=', next) }[op]]
}

const HOLDS = { '<': n => n < 0, '<=': n => n <= 0, '>': n => n > 0, '>=': n => n >= 0, '=': n => n === 0 }
const isIn = (version, clause) => clause !== null && clause.every(({ op, version: other }) => HOLDS[op](compareParsed(version, other)))

export function inRange(version, range) {
  const wanted = parsed(version), clauses = clausesOf(range)
  if (wanted && clauses.some(clause => isIn(wanted, clause))) return true
  return !wanted || clauses.includes(null) ? null : false
}

export function endOf(version, range) {
  const clauses = clausesOf(range)
  let at = parsed(version), fixed = null
  // What one part leaves out can be in the next one. Each part ends once.
  for (let turn = 0; at && turn <= clauses.length; turn++) {
    const clause = clauses.find(part => isIn(at, part))
    if (!clause) return { fixed, lastBad: null }
    const lowest = op => clause.filter(test => test.op === op).sort((a, b) => compareParsed(a.version, b.version))[0]
    const end = lowest('<')
    if (!end) return { fixed: null, lastBad: (lowest('<=') ?? lowest('='))?.text ?? null }
    fixed = end.text
    at = end.version
  }
  return { fixed: null, lastBad: null }
}

export const isPrerelease = version => Boolean(parsed(version)?.pre.length)

export function neighbours(version) {
  if (!isPrerelease(version)) return [version]
  const [major, minor, patch] = parsed(version).numbers.map(Number)
  const below = patch ? [major, minor, patch - 1] : minor ? [major, minor - 1, HIGHEST] : major ? [major - 1, HIGHEST, HIGHEST] : null
  return [version, [major, minor, patch].join('.'), ...(below ? [below.join('.')] : [])]
}

const isOtherMajor = ([a, b = '0'], [c, d = '0']) => byNumber(a, c) !== 0 || (byNumber(a, '0') === 0 && byNumber(b, d) !== 0)

export const NPM = Object.freeze({
  isVersion: text => parsed(text) !== null,
  compare(a, b) {
    const [x, y] = [a, b].map(parsed)
    return x && y ? compareParsed(x, y) : null
  },
  isNewMajor: (from, to) => isOtherMajor(parsed(from).numbers, parsed(to).numbers),
})

// ---------------------------------------------------------------- Python, PEP 440

const PEP440 = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(alpha|a|beta|b|preview|pre|c|rc)[-_.]?(\d*))?(?:-(\d+)|[-_.]?(?:post|rev|r)[-_.]?(\d*))?(?:[-_.]?(dev)[-_.]?(\d*))?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/
const STAGE = { a: '1', alpha: '1', b: '2', beta: '2', c: '3', rc: '3', pre: '3', preview: '3' }

// Lists of digits that compare from left to right.
function python(version) {
  const m = version.length <= MAX_VERSION ? PEP440.exec(version.trim().toLowerCase()) : null
  if (!m) return null
  const [, epoch = '0', numbers, stage, stageNumber, post, postNumber, dev, devNumber, local] = m
  const after = post ?? postNumber
  // 1.0.dev1 comes before 1.0a1, that before 1.0, and that before 1.0.post1.
  const rank = stage ? [STAGE[stage], stageNumber || '0'] : dev && after === undefined ? ['0', '0'] : ['4', '0']
  return {
    release: numbers.split('.'),
    rest: [...rank, ...(after === undefined ? ['0', '0'] : ['1', after || '0']), ...(dev ? ['0', devNumber || '0'] : ['1', '0']), local ? '1' : '0'],
    epoch,
  }
}

export const PYTHON = Object.freeze({
  isVersion: text => python(text) !== null,
  compare(a, b) {
    const [x, y] = [a, b].map(python)
    if (!x || !y) return null
    const length = Math.max(x.release.length, y.release.length)
    const list = v => [v.epoch, ...v.release, ...Array(length - v.release.length).fill('0'), ...v.rest], other = list(y)
    return list(x).map((part, i) => byNumber(part, other[i])).find(order => order !== 0) ?? 0
  },
  isNewMajor: (from, to) => isOtherMajor(python(from).release, python(to).release),
})
