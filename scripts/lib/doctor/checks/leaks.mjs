// scripts/lib/doctor/checks/leaks.mjs
// Secrets in the files of this checkout and in every version that git still holds, found with gitleaks.
//
// LEAKS: Check. Two targets: `files`, what is in this checkout now, and `history` without a worktree, every value that a
// saved version holds, also when the checkout still has it: that one must not depend on which worktree was scanned, and
// joinRepeats (../finding.mjs) hides the double.
//
// The steps: all texts go through gitleaks and through what we look for ourselves; each hit is judged; then all
// versions of the files with a hit are read once more, to learn how many hold the value and where they were pushed.
import os from 'node:os'
import { sha256Hex } from '../../canonical.mjs'
import { childEnv } from '../exec.mjs'
import { finding } from '../finding.mjs'
import { isRecent, OLDEST, searchTexts } from '../gitleaks.mjs'
import { readInside, statInside } from '../read.mjs'
import { facts } from '../secrets.mjs'
import { appOf, installedIn, isTestPath, packagesIn } from '../test-paths.mjs'
import { envHits } from './config-secrets.mjs'
import { ENV_FILE, hereTarget, isNamed, pause, SECURITY, shownName, told } from './config-common.mjs'
import { budgetOf, fitsPath, judgeHit, NEEDS_TEXT, oldKeyFile, ownHits } from './leak-judge.mjs'
import * as texts from './leak-texts.mjs'
import { count, fileNamed, some } from './work-common.mjs'

const HISTORY = Object.freeze({ wt: null, name: 'history' })
const VERSION_MS = 5000
const ANSWER_MS = 2000 // the hits so far always came within 0.4 s
const REST_MS = 2000 // for the findings
const LOOK_MS = 8000 // for judging and the second look, or a quarter of the time; half of it is for judging
// A list of a thousand passwords says all there is to say, and each one costs time in every step that comes after.
const MAX_IN_TEXT = 1000, MAX_IN_ALL = 20000
const ENV_LINE = 'env-line' // judged where it was found
const AT_ONCE = 50 // hits between two looks at the clock
// Made to be public. Google limits what its keys may be used for by the app; the licence of JW Player stands in every page that plays.
const FIREBASE = /(?:^|\/)(?:google-services\.json|GoogleService-Info\.plist|firebase_options\.dart)$/i
const PUBLIC = [
  { isOne: (path, { kind, value }) => FIREBASE.test(path) && kind === 'google-key' && value.startsWith('AIza'), told: n => `${count(n, 'Google key')} in files of a Firebase client, which are made to be public` },
  // Only what was judged by this name: a value that has the form of another key is that one.
  { isOne: (_, hit) => isNamed(hit) && /\bjwplayer\.key$/i.test(hit.name ?? ''), told: n => `${count(n, 'licence key')} of JW Player, which ${n === 1 ? 'is' : 'are'} made for the browser` },
]

export const LEAKS = {
  ...SECURITY, id: 'leaks', when: 'full', timeoutMs: 45000,
  async run(ctx, { savedTexts = texts.savedTexts, judge = judgeHit, envJudge = envHits } = {}) {
    const refusal = await gitleaksIsMissing(ctx)
    if (refusal) return { done: [], targets: null, notChecked: [refusal] }
    const lookMs = Math.min(LOOK_MS, ctx.left() / 4), deadline = Date.now() + ctx.left() - lookMs - ANSWER_MS
    const files = await searched(ctx, texts.currentTexts(ctx, deadline), { deadline, isCurrent: true })
    const history = await searched(ctx, savedTexts(ctx, deadline), { deadline, envJudge })
    await judgeAll(ctx, { judge, endMs: lookMs / 2 }, files, history)
    await placeAll(ctx, files, history)
    return resultOf(ctx, files, history)
  },
}

async function gitleaksIsMissing(ctx) {
  const needsYou = (text, how) => ({ reason: 'no-gitleaks', kind: 'needs-you', text: `${text}, so files and old versions were not searched for secrets`, fix: process.platform === 'darwin' ? `brew ${how} gitleaks` : `${how} gitleaks from https://github.com/gitleaks/gitleaks/releases` })
  const { missing, stdout } = await ctx.tool('gitleaks', ['version'], { timeoutMs: VERSION_MS })
  if (missing) return needsYou('gitleaks is not installed', 'install')
  return isRecent(stdout) ? null : needsYou(`the version of gitleaks is not known or older than ${OLDEST}`, 'upgrade')
}

// ---------------------------------------------------------------- searching

// {state, hits, healthy, isWhole, isCurrent, oids: Set of the versions that were read,
// cut: Set of the paths of env files with more hits in one version than are looked at, versionsOf, isListed}
async function searched(ctx, from, { deadline, isCurrent = false, envJudge }) {
  const own = new Map(), seen = new Map(), oids = new Set(), cut = new Set(), cores = os.availableParallelism(), inTime = { ...ctx, left: () => deadline - Date.now() }
  // A password without a known form is only told by its name. In an env file every name counts, as in one of now, which
  // `tracked-secrets` reads.
  const envLinesOf = async (path, text) => {
    if (!envJudge || !ENV_FILE.test(path)) return []
    const { hits } = await envJudge(inTime, text, seen), lines = hits.length ? text.split('\n') : []
    // Known ones count too: which values of this version are left out is not known.
    if (hits.length > MAX_IN_TEXT) cut.add(path)
    return hits.slice(0, MAX_IN_TEXT).map(hit => ({ ...hit, rule: ENV_LINE, allowComment: Boolean(lines[hit.line - 1]?.includes('gitleaks:allow')) }))
  }
  async function* all() {
    for await (const { text, size, ...source } of from.texts) {
      let ofEnv
      // The files of now with such a name are for `tracked-secrets`.
      const keyFile = isCurrent ? null : oldKeyFile(ctx, { ...source, text, size })
      // Out of time: this version and all later ones were not searched.
      try { ofEnv = await envLinesOf(source.path, text ?? '') } catch (e) { if (e?.code !== 'TIMEOUT') throw e; Object.assign(from.state, { isWhole: false, why: 'timeout' }); return }
      if (source.oid) oids.add(source.oid)
      for (const hit of [...ownHits(text ?? ''), ...ofEnv, ...(keyFile ? [keyFile] : [])]) {
        // A key is in many versions of its file. One hit is enough, but each version counts: it can be the one that was pushed.
        const key = `${hit.hash ?? ctx.hash(hit.value)} ${source.path}`
        if (!own.has(key) && own.size > 2 * MAX_IN_ALL) continue // more than anybody judges, which is told
        if (!own.has(key)) own.set(key, { ...hit, source, oids: [] })
        if (source.oid) own.get(key).oids.push(source.oid)
      }
      if (text !== undefined) yield { ...source, text }
    }
  }
  const run = (args, { vars, ...options }) => ctx.tool('gitleaks', args, { ...options, env: { ...childEnv(ctx.env, ctx.repo.roots), ...vars } })
  const { hits, healthy, finished } = await searchTexts(all(), { run, processes: cores < 7 ? Math.max(1, cores - 2) : 5, deadline, roots: ctx.repo.roots, endMs: ANSWER_MS, generic: isCurrent })
  return { ...from, isCurrent, oids, cut, healthy, isWhole: finished && from.state.isWhole !== false, hits: [...own.values(), ...hits] }
}

// ---------------------------------------------------------------- judging

// Gives both searches `found`, a Map of path -> Map of hash -> Found, and `unclear`, the same for values whose rule wants
// another file name. Also what was not judged: `crowded`, the paths with too many hits, `odd`, those with a hit at which the
// judge failed, and `unjudged`: {why, sources, of}, or nothing. Found = {hash, hit, line, oid?, needle, allowComment, oids: Set}
async function judgeAll(ctx, { judge, endMs }, ...searches) {
  for (const search of searches) {
    Object.assign(search, { found: new Map(), unclear: new Map(), crowded: new Set(search.cut), odd: new Set() })
    const bySource = Map.groupBy(search.hits, hit => hit.source)
    let judgedSoFar = 0, isJudged = 0
    const lines = await linesOf(ctx, [...bySource].filter(([, hits]) => hits.some(hit => NEEDS_TEXT.has(hit.rule))).map(([source]) => source))
    for (const [source, all] of bySource) {
      await pause(ctx)
      const fits = [], others = [], budget = budgetOf(), hits = all.slice(0, MAX_IN_TEXT)
      let why
      for (const [i, hit] of hits.entries()) {
        if (i % AT_ONCE === 0) why = ctx.left() < endMs ? 'timeout' : judgedSoFar > MAX_IN_ALL ? 'too-many' : null
        if (why) break
        judgedSoFar++
        const isFit = fitsPath(hit.rule, source.path)
        // The name of a current file is known. One old version can have had several.
        if (!isFit && search.isCurrent) continue
        let judged
        // Anything can be in a text. One hit must not cost all others.
        try { judged = hit.certainty ? [{ ...hit, needle: hit.value }] : judge(hit, { lines: lines.get(source), now: ctx.now, budget }) } catch { search.odd.add(source.path); continue }
        for (const one of judged) (isFit ? fits : others).push({ hash: one.hash ?? ctx.hash(one.value), hit: { ...one, line: hit.line }, needle: one.needle, line: hit.line, oid: source.oid, allowComment: Boolean(hit.allowComment), oids: new Set(hit.oids ?? (source.oid ? [source.oid] : [])), isCounted: hit.rule === ENV_LINE && !search.cut.has(source.path) })
      }
      for (const one of withoutParts(fits)) add(search.found, source.path, one)
      for (const one of others) add(search.unclear, source.path, one)
      if (why) { search.unjudged = { why, sources: bySource.size - isJudged, of: bySource.size }; break }
      if (all.length > hits.length) search.crowded.add(source.path)
      isJudged++
    }
    for (const [path, values] of search.unclear) for (const hash of values.keys()) if (search.found.get(path)?.has(hash)) values.delete(hash)
  }
}

function add(map, path, one) {
  if (!map.has(path)) map.set(path, new Map())
  const values = map.get(path), known = values.get(one.hash)
  if (!known) { values.set(one.hash, one); return }
  known.allowComment ||= one.allowComment
  known.isCounted ||= one.isCounted
  for (const oid of one.oids) known.oids.add(oid)
  if (known.hit.certainty !== 'certain' && one.hit.certainty === 'certain') known.hit = one.hit
}

// Two rules can take more and less of one secret.
const withoutParts = list => {
  const byLine = Map.groupBy(list, one => one.line), isSure = one => one.hit.certainty === 'certain'
  return list.filter(one => !byLine.get(one.line).some(other => other.hit.value.length > one.hit.value.length && (isSure(other) || !isSure(one)) && other.hit.value.includes(one.hit.value)))
}

// Map of source -> the lines of its text, read again: nobody keeps the texts. What cannot be read now is not in it.
async function linesOf(ctx, sources) {
  const found = new Map(), saved = sources.filter(source => source.oid)
  for (const source of sources) {
    if (source.oid) continue
    const { ok, text } = readInside(ctx.repo.top, source.path, { max: texts.MAX_TEXT })
    if (ok) found.set(source, text.split('\n'))
  }
  await inTime(ctx, async deadline => {
    for await (const { oid, source, bytes } of texts.blobs(ctx, saved.map(source => ({ oid: source.oid, source })), deadline)) if (bytes) found.set(source, bytes.toString('utf8').split('\n'))
  })
  return found
}

const late = () => Object.assign(new Error('late'), { code: 'TIMEOUT' })

// work(deadline), which may be cut off by the end of the time or by git; then false.
async function inTime(ctx, work) {
  const deadline = Date.now() + ctx.left() - REST_MS
  try {
    if (ctx.left() > REST_MS) { await work(deadline); return true }
  } catch (e) { if (e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError) throw e }
  return false
}

// ---------------------------------------------------------------- the second look

// Gives each value `on`, `unsure`, in old versions `older`: not only the version of now holds it, and all versions of its file that hold it.
async function placeAll(ctx, files, history) {
  const byPath = new Map()
  for (const { found } of [files, history]) for (const [path, values] of found) byPath.set(path, [...(byPath.get(path) ?? []), ...values.values()])
  const wanted = history.versionsOf(new Set(byPath.keys()))
  let isWhole = await inTime(ctx, async deadline => {
    for await (const { oid, path, bytes } of texts.blobs(ctx, wanted, deadline)) {
      const text = bytes?.toString('utf8') ?? ''
      let keys
      for (const one of byPath.get(path)) {
        if (Date.now() > deadline) throw late()
        // A key can have other line breaks or escapes in each version.
        // Of a key store only the version itself is known.
        const isThere = (one.needle === '' ? one.oids.has(oid) : text.includes(one.needle)) || (one.hit.kind === 'private-key' && (keys ??= new Set(ownHits(text).map(hit => ctx.hash(hit.value)))).has(one.hash))
        // Not found where it came from (in base64, or escaped): then nobody can say which other versions hold it.
        // In an env file each version was judged, so that this is known.
        if (!isThere && one.oids.has(oid) && !one.isCounted) one.isHidden = true
        if (isThere) one.oids.add(oid)
      }
    }
  })
  for (const values of history.found.values()) for (const one of values.values()) one.older = [...one.oids].some(oid => !files.oids.has(oid))
  const places = new Map()
  isWhole = await inTime(ctx, async deadline => {
    if (!ctx.repo.remotes.length) return
    for (const values of byPath.values()) for (const { oids } of values) for (const oid of oids) {
      if (Date.now() > deadline) throw late()
      if (!places.has(oid)) places.set(oid, await ctx.onRemotes(oid))
    }
  }) && isWhole && history.isListed()
  for (const values of byPath.values()) for (const one of values) {
    const own = [...one.oids].map(oid => places.get(oid)).filter(Boolean), on = [...new Set(own.flatMap(place => place.on))]
    Object.assign(one, { on, unsure: own.some(place => place.unsure) || (ctx.repo.remotes.length > 0 && (Boolean(one.isHidden) || (!isWhole && !on.length))) })
  }
}

// ---------------------------------------------------------------- the result

// As finding() writes it.
const pathIdOf = path => sha256Hex(path).slice(0, 16)

async function resultOf(ctx, files, history) {
  const { tracked, untracked } = await ctx.files(), packages = packagesIn([...tracked.map(entry => entry.path), ...untracked])
  const here = hereTarget(ctx, 'files'), known = takePublic([files, history])
  // What was found earlier in a file that could not be searched now stays open. In one line without an id it is nothing to ask for.
  const unread = files.state.unread.map(pathIdOf), asked = new Set(ctx.saved('leaks').filter(f => f.target.wt !== null && f.cls !== 'collapsed').map(f => f.pathId))
  // The same goes for a text with too many hits: what the rest of it holds is not known, and says nothing about other files.
  const isTracked = new Set(tracked.map(entry => entry.path)), isInGit = (path, search) => search === history || isTracked.has(path)
  const results = [[here, files], [HISTORY, history]].map(([target, search]) => ({
    target, isDone: search.healthy && search.isWhole && !search.odd.size && !search.unjudged && !search.state.missing && !search.state.gaps?.length, unread: [...(search === files ? unread : []), ...[...search.crowded].map(pathIdOf)],
    findings: [...search.found].flatMap(([path, values]) => findingsOf(target, path, { test: isTestPath(path, appOf(packages, path)), isInGit: isInGit(path, search) }, [...values.values()])),
  }))
  const given = isDone => results.filter(result => result.isDone === isDone).map(({ isDone: _, ...result }) => result)
  return {
    done: given(true), partial: given(false).filter(({ findings }) => findings.length), targets: [here, HISTORY],
    collapsed: [...known, ...unclearLines(files, history), ...hiddenLines(ctx, [files, history]), ...unreadLines(files.state, history.state)],
    notChecked: gapsOf(ctx, files, history, files.state.unread.filter(path => asked.has(pathIdOf(path)))),
  }
}

// One line for each kind of key that is made to be public.
function takePublic(searches) {
  return PUBLIC.flatMap(({ isOne, told: words }) => {
    const hashes = new Set(), paths = new Set()
    for (const { found } of searches) for (const [path, values] of found) {
      for (const { hash, hit } of values.values()) if (isOne(path, hit)) { hashes.add(hash); paths.add(path); values.delete(hash) }
    }
    return hashes.size ? [{ text: `${words(hashes.size)} (${some([...paths].sort().map(path => fileNamed(path)))})`, count: hashes.size }] : []
  })
}

const WORDS = { 'named-secret': 'value under a secret name', 'raw-key': 'long random text', jwt: 'login token (JWT)' }

// One for each file and kind.
function findingsOf(target, path, { test, isInGit }, values) {
  return [...Map.groupBy(values, one => one.hit.kind)].map(([kind, list]) => {
    const isOld = target === HISTORY, isSure = list.some(one => one.hit.certainty === 'certain')
    const secrets = list.sort((a, b) => a.line - b.line).map(one => ({ hit: one.hit, value: valueOf(one, isOld) }))
    const installed = isInGit ? installedIn(path, { isEnv: ENV_FILE.test(path), isNamed: list.every(one => isNamed(one.hit)) }) : ''
    return finding({
      check: 'leaks', group: 'security', family: 'secret', rule: kind, path, target, test, installed, line: list[0].line, count: list.length, values: secrets.map(({ value }) => value), fix: isOld ? 'revoke' : 'key-in-code',
      // {count}: values can be taken out later. No colon after `secret`: cleaning takes what follows for one.
      text: isOld && kind === 'key-file' ? `Old versions of ${fileNamed(path)} look like a file with a private key; what is in them was not read ({count} in all)` : isOld ? `Old versions of ${fileNamed(path)} hold ${isSure ? 'a secret' : 'what looks like a secret'}, ${WORDS[kind] ?? kind.replaceAll('-', ' ')} ({count} in all)` : `${fileNamed(path)} holds ${told(secrets)}`,
    })
  })
}

function valueOf({ hash, hit, on, unsure, line, oid, oids, older }, isOld) {
  const { kind, name, length } = facts({ kind: hit.kind, name: hit.name, value: hit.value }), shown = shownName(name)
  const where = isOld ? `version ${oid.slice(0, 10)}` : 'this checkout'
  return { hash, certainty: hit.certainty, on, unsure, older, seen: { kind, ...(shown && { name: shown }), ...(length && { length }), line, where, versions: oids.size } }
}

// ---------------------------------------------------------------- one line each

// Not those that a file of this checkout has: its name is known.
function unclearLines(files, { unclear }) {
  const known = new Set([...files.found.values()].flatMap(values => [...values.keys()])), left = [...unclear].map(([path, values]) => [path, [...values.keys()].filter(hash => !known.has(hash))]).filter(([, hashes]) => hashes.length)
  const paths = left.map(([path]) => path), n = new Set(left.flatMap(([, hashes]) => hashes)).size
  return n ? [{ text: `${count(n, 'possible password')} in old versions, file name not certain (${some(paths.map(path => fileNamed(path)))})`, count: n }] : []
}

function hiddenLines(ctx, searches) {
  const n = new Set(searches.flatMap(({ found }) => [...found.values()].flatMap(values => [...values.values()].filter(one => one.allowComment).map(one => one.hash)))).size
  const own = [['.gitleaksignore', 'a `.gitleaksignore`'], ['.gitleaks.toml', 'its own `.gitleaks.toml`']].filter(([file]) => statInside(ctx.repo.top, file)).map(([, words]) => words).join(' and ')
  if (!n) return own ? [{ text: `This project has ${own}. None of this was used.`, count: 1 }] : []
  return [{ text: `This project hides ${n} of these with a comment${own && `; it also has ${own}`}. None of this was used.`, count: n }]
}

function unreadLines(files, history) {
  // A file of this checkout is mostly an old version too, so the larger number is nearer to the truth than the sum.
  const [big, utf16] = ['big', 'utf16'].map(what => Math.max(files[what], history[what]))
  if (!big && !utf16) return []
  const words = [big && `${count(big, 'text')} over 512 KB`, utf16 && `${big ? utf16 : count(utf16, 'text')} in UTF-16`].filter(Boolean).join(' and ')
  return [{ text: `${words} ${big + utf16 === 1 ? 'was' : 'were'} not searched for secrets`, count: big + utf16 }]
}

function gapsOf(ctx, files, history, unread) {
  const needsYou = (reason, text) => ({ reason, kind: 'needs-you', text }), { gaps, missing } = files.state, { listed, searched, why } = history.state, entries = []
  if (!files.healthy || !history.healthy) entries.push(needsYou('gitleaks-failed', 'gitleaks did not prove that it read everything, so there may be more secrets than those shown'))
  if (gaps.length) entries.push(needsYou('not-read', `not looked for secrets in ${some(gaps.map(path => fileNamed(path)))}: it cannot be opened`))
  if (unread.length) entries.push(needsYou('not-read', `${some([...new Set(unread)].map(path => fileNamed(path)))} held a secret and ${new Set(unread).size === 1 ? 'is' : 'are'} now over 512 KB or no plain text, so nobody looked whether it still does`))
  if (missing) entries.push(needsYou('not-held', `this clone does not hold the staged version of ${count(missing, 'file')}, so it was not searched for secrets`))
  if (history.state.missing) entries.push(needsYou('not-held', `this clone does not hold ${count(history.state.missing, 'old version')}, so ${history.state.missing === 1 ? 'it was' : 'they were'} not searched for secrets; nothing was fetched`))
  if (why === 'git') entries.push(needsYou('not-read', 'git could not read all old versions, so not all were searched for secrets'))
  else if (files.healthy && history.healthy && !(files.isWhole && history.isWhole)) {
    entries.push(needsYou('timeout', `${files.isWhole ? '' : 'not all files were searched for secrets in time; '}searched ${searched.toLocaleString('en-US')} ${history.isListed() ? `of ${listed.toLocaleString('en-US')} ` : ''}old versions in time`))
  }
  const crowded = [...new Set([...files.crowded, ...history.crowded])], left = [files, history].map(search => search.unjudged), max = MAX_IN_TEXT.toLocaleString('en-US')
  if (crowded.length) entries.push(needsYou('too-many', `${some(crowded.map(path => fileNamed(path)))} ${crowded.length === 1 ? 'has' : 'have'} more than ${max} places that look like a secret; only the first ${max} of a text were looked at`))
  const odd = [...new Set([...files.odd, ...history.odd])]
  if (odd.length) entries.push(needsYou('not-judged', `gitleaks found something in ${some(odd.map(path => fileNamed(path)))} that the doctor could not judge`))
  if (left.some(Boolean)) {
    const why = left.some(x => x?.why === 'timeout') ? 'timeout' : 'too-many', places = left.flatMap((x, i) => (x ? [`${x.sources.toLocaleString('en-US')} of ${count(x.of, i ? 'old version' : 'file')}`] : []))
    entries.push(needsYou(why, `${why === 'timeout' ? 'there was no time to look at all' : 'nobody looked at all'} that gitleaks found: what it found in ${places.join(' and ')} was left out`))
  }
  if (ctx.repo.shallow) entries.push({ reason: 'shallow', kind: 'not-available', text: 'only the downloaded history was searched for secrets, because this clone is shallow' })
  return entries
}
