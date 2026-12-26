// scripts/lib/doctor/advisories.mjs
// Asks npm and OSV about packages. The only place that decides what is sent: names and versions, nothing
// else, to these two addresses, and to no other one that they may redirect to.
//
// askNpm(packages, {fetch, deadline}) -> Promise<Answer>, askOsv the same for PyPI. packages: [{name, version}], more fields
//   are ignored. fetch: ctx.fetch. deadline: milliseconds of Date.now()
//   Answer = {
//     ok       every package was asked about and the whole answer was understood; never true because of an empty answer to
//              a question that was not sent
//     reason   'timeout', 'no-network', 'status', 'answer' (cut, or of another shape), 'too-big'; status: the number
//     hits     [{package: name, version, id, severity, fixed, lastBad, malware, isPossible?}], also when ok is false: what
//              is known by then. id: that of GitHub (GHSA) when there is one. severity: 'low', 'moderate', 'high',
//              'critical' or 'not rated'. fixed: the first version without this advisory, lastBad: the
//              last one with it, when only that is known; both null: none is known. isPossible: the range
//              of versions in the advisory could not be read
//     unread   [package]: not sent, because its name or version has another form than npm or PyPI know
//     partly   [package]: prereleases. npm says little about them, and what it does not say is not known
//   }
// SEVERITIES: from least to most. What is not rated may be high, so it stands above moderate. inRange is that of versions.mjs
import { own, pythonName } from './manifests.mjs'
import { endOf, inRange, isPrerelease, neighbours, NPM, PYTHON } from './versions.mjs'

export { inRange }
export const SEVERITIES = Object.freeze(['low', 'moderate', 'not rated', 'high', 'critical'])

const NPM_URL = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'
const OSV_URL = 'https://api.osv.dev/v1/'
const MAX_BODY = 10 * 1024 * 1024
const PER_CALL = 1000
const MAX_PAGES = 20
const AT_ONCE = 12
const NPM_NAME = /^(?:@[a-z0-9~_.-]+\/)?[a-z0-9~_.-]+$/i
const PYTHON_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MAX_NAME = 214
const GHSA = /^GHSA(?:-[a-z0-9]{4}){3}$/
const MALWARE = ['CWE-506', 'CWE-912']

const failed = (reason, more) => Object.assign(new Error(reason), { reason, ...more })
const need = ok => { if (!ok) throw failed('answer') }
const isText = x => typeof x === 'string'
const NOT_RATED = 'not rated'
const severityOf = x => (isText(x) && SEVERITIES.includes(x.toLowerCase()) ? x.toLowerCase() : NOT_RATED)

async function jsonFrom({ fetch, deadline = Infinity }, url, body) {
  const left = Math.min(deadline - Date.now(), 2 ** 31 - 1)
  if (left <= 0) throw failed('timeout')
  let status, text
  try {
    const response = await fetch(url, {
      redirect: 'error', signal: AbortSignal.timeout(Math.ceil(left)), ...(body !== undefined && { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
    })
    status = response.status
    text = await response.text()
  } catch (e) {
    throw failed(e?.code === 'TIMEOUT' || e?.name === 'TimeoutError' || Date.now() >= deadline ? 'timeout' : 'no-network')
  }
  if (status !== 200) throw failed('status', { status })
  try { return JSON.parse(text) } catch { throw failed('answer') }
}

// What `ask` puts into hits stays, also when it fails later.
async function answered(packages, isRight, ask) {
  const answer = { hits: [], unread: packages.filter(p => !isRight(p)) }, asked = packages.filter(isRight)
  try {
    if (asked.length) await ask(asked, answer.hits)
    return { ok: true, ...answer }
  } catch (e) {
    if (!e?.reason) throw e
    return { ok: false, reason: e.reason, ...(e.status && { status: e.status }), ...answer }
  }
}

// ---------------------------------------------------------------- npm

export async function askNpm(packages, options) {
  const isRight = ({ name, version }) => name.length <= MAX_NAME && NPM_NAME.test(name) && NPM.isVersion(version)
  const answer = await answered(packages, isRight, async (asked, hits) => {
    const question = Object.create(null)
    for (const [name, list] of Map.groupBy(asked, p => p.name)) question[name] = [...new Set(list.flatMap(p => neighbours(p.version.split('+')[0])))].sort()
    const body = JSON.stringify(question)
    if (Buffer.byteLength(body) > MAX_BODY) throw failed('too-big')
    const said = await jsonFrom(options, NPM_URL, body)
    need(said !== null && typeof said === 'object' && !Array.isArray(said))
    const lists = Object.entries(said), isGood = x => isText(x?.url) && isText(x.vulnerable_versions) && Array.isArray(x.cwe ?? []) && GHSA.test(idIn(x.url))
    need(lists.every(([name, list]) => Object.hasOwn(question, name) && Array.isArray(list)))
    for (const { name, version } of asked) hits.push(...hitsOf(name, version, (own(said, name) ?? []).filter(isGood)))
    need(lists.every(([, list]) => list.every(isGood)))
  })
  return { ...answer, partly: packages.filter(p => isRight(p) && isPrerelease(p.version)) }
}

const idIn = url => url.slice(url.lastIndexOf('/') + 1)

function hitsOf(name, version, advisories) {
  const byId = new Map()
  for (const { url, severity, vulnerable_versions: range, cwe } of advisories) {
    const isHit = inRange(version, range), id = idIn(url), known = byId.get(id)
    // One advisory can stand there once for each range.
    if (isHit === false || (known && (isHit === null || !known.isPossible))) continue
    byId.set(id, {
      package: name, version, id, severity: severityOf(severity), ...endOf(version, range), malware: (cwe ?? []).some(x => MALWARE.includes(x)), ...(isHit === null && { isPossible: true }),
    })
  }
  return [...byId.values()]
}

// ---------------------------------------------------------------- OSV

export async function askOsv(packages, options) {
  const isRight = ({ name, version }) => name.length <= MAX_NAME && PYTHON_NAME.test(name) && PYTHON.isVersion(version)
  const answer = await answered(packages, isRight, async (asked, hits) => {
    const ids = asked.map(() => new Set()), records = new Map()
    let problem
    try {
      await idsOf(asked, ids, options)
      await readRecords([...new Set(ids.flatMap(set => [...set]))], records, options)
    } catch (e) { problem = e }
    // Of a record that did not come only the id is known, and that the package has it.
    asked.forEach(({ name, version }, i) => hits.push(...joined([...ids[i]].map(id => records.get(id) ?? { id })).map(group => hitOf(name, version, group)).filter(Boolean)))
    if (problem) throw problem
  })
  return { ...answer, partly: [] }
}

async function idsOf(asked, ids, options) {
  let open = asked.map(({ name, version }, i) => ({ i, query: { package: { name, ecosystem: 'PyPI' }, version } }))
  for (let page = 0; open.length; page++) {
    need(page < MAX_PAGES)
    const more = []
    for (let at = 0; at < open.length; at += PER_CALL) {
      const part = open.slice(at, at + PER_CALL), said = await jsonFrom(options, `${OSV_URL}querybatch`, JSON.stringify({ queries: part.map(({ query }) => query) }))
      need(Array.isArray(said?.results) && said.results.length === part.length)
      said.results.forEach((result, n) => {
        const { vulns = [], next_page_token: token } = result ?? {}, { i, query } = part[n]
        need(Array.isArray(vulns) && vulns.every(v => isText(v?.id)) && (token === undefined || isText(token)))
        for (const { id } of vulns) ids[i].add(id)
        if (token) more.push({ i, query: { ...query, page_token: token } })
      })
    }
    open = more
  }
}

async function readRecords(ids, records, options) {
  const waiting = [...ids]
  const read = async () => {
    for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
      const record = await jsonFrom(options, `${OSV_URL}vulns/${encodeURIComponent(id)}`)
      need(record?.id === id && [record.aliases, record.affected].every(x => x === undefined || Array.isArray(x)))
      records.set(id, record)
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(AT_ONCE, ids.length) }, read))
  const bad = results.find(result => result.status === 'rejected')
  if (bad) throw bad.reason
}

// Records that share a name are one: [{names: Set, records}]
function joined(records) {
  let groups = []
  for (const record of records) {
    const names = new Set([record.id, ...(record.aliases ?? []).filter(isText)])
    const [same, others] = [true, false].map(isSame => groups.filter(group => [...names].some(name => group.names.has(name)) === isSame))
    groups = [...others, { names: new Set([...names, ...same.flatMap(group => [...group.names])]), records: [record, ...same.flatMap(group => group.records)] }]
  }
  return groups
}

function hitOf(name, version, { names, records }) {
  const valid = records.filter(record => !record.withdrawn).sort((a, b) => (a.id < b.id ? -1 : 1))
  if (!valid.length) return null
  const rated = valid.map(record => severityOf(record.database_specific?.severity)).filter(severity => severity !== NOT_RATED).sort((a, b) => SEVERITIES.indexOf(b) - SEVERITIES.indexOf(a))
  const ends = valid.map(record => endIn(record, name, version)), highest = key => ends.map(end => end[key]).filter(Boolean).sort(PYTHON.compare).at(-1) ?? null, fixed = highest('fixed')
  return {
    package: name, version, id: [...names].filter(id => GHSA.test(id)).sort()[0] ?? valid[0].id, severity: rated[0] ?? NOT_RATED, fixed, lastBad: fixed ? null : highest('lastBad'),
    malware: [...names].some(id => id.startsWith('MAL-')) || valid.some(record => [record.database_specific?.cwe_ids].flat().some(x => MALWARE.includes(x))),
  }
}

// The end of the range that holds the version. A record can also name single versions; then the next fix above it.
function endIn({ affected }, name, version) {
  const ranges = (affected ?? []).filter(x => isText(x?.package?.name) && pythonName(x.package.name) === name && Array.isArray(x.ranges)).flatMap(x => x.ranges)
    .filter(range => range?.type === 'ECOSYSTEM' && Array.isArray(range.events))
  const said = ({ events }, key) => events.map(event => event?.[key]).filter(v => isText(v) && PYTHON.isVersion(v)).sort(PYTHON.compare)
  const holds = range => {
    const from = said(range, 'introduced').findLast(v => PYTHON.compare(v, version) <= 0)
    return from !== undefined && !said(range, 'fixed').some(v => PYTHON.compare(v, from) > 0 && PYTHON.compare(v, version) <= 0)
  }
  const around = ranges.filter(holds), lowest = list => list.sort(PYTHON.compare)[0] ?? null
  const fixed = lowest((around.length ? around : ranges).flatMap(range => said(range, 'fixed')).filter(v => PYTHON.compare(v, version) > 0))
  return { fixed, lastBad: fixed ? null : lowest(around.flatMap(range => said(range, 'last_affected')).filter(v => PYTHON.compare(v, version) >= 0)) }
}
