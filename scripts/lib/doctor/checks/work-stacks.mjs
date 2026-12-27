// scripts/lib/doctor/checks/work-stacks.mjs
// A branch below one that was merged: did the upper branch build on its work, or did it drop a part?
//
// That the upper branch's version is on a remote tells nothing: its own merge put it there, whether it was made
// from the lower one's or taken from main. So each file is followed, commit by commit, from the lower branch
// to the upper one. Its work ends where
//   - the file is deleted, and no new file of the same commit has half of its lines, not counting those that
//     both have in the comment at the top
//   - a commit gives it a version that was there without this work: the one from before the lower branch, an earlier
//     one of its own, or one that a remote or another branch had by then
//   - a merge takes the side that does not have the work.
// A version that is new says more only by its content, because one commit can take main's version and edit
// it: at least as much of what only the lower branch had must be left as is gone, in lines, or, after a change of a few
// lines, half of the words that were new. In every case, unless all that only the lower branch had is still there, half
// as many lines as the file had must be left. What cannot be told counts as dropped, so that the lower branch is
// reported. Where no other version was ever there to be taken, a content that says nothing (binary, too big, not there,
// without a word) has a list of its own.
//
// droppedFiles(list, known, read) -> Promise<Map(tip -> {gone: [file], unread: [file]})>: gone: the files
//   whose work is not in every way there; unread: those of which nobody can say it, because a version could not be read
//   list   [{tip: {oid, outside}, lacking: [[file, {oid, mode}]], uppers: [oid]}]: a file counts as dropped when
//          all uppers dropped it
//   known  {graph, commits: Map(oid -> {oid, tree, at, files}), remote: {seen: Map(key -> ms), paths: Map(file ->
//          [{oid, at}])}}: the unpushed commits; since when a remote has a version, and what versions of
//          each file that a lower branch touched it had, the newest first
//   read   {versions(wants) as versionsAt, texts([oid], take) -> Promise: take(oid, Buffer | null) for each,
//          checkTime(): throws when the time is over}
// keyOf(file, {oid}) -> string, the key of remote.seen
import { GONE } from './work-common.mjs'

const MAX_ROUNDS = 40 // of reading what the last round found missing
const MAX_BASES = 20 // versions of a remote per file, the newest first
const MAX_NEW = 50 // new files of one commit that a deleted file may have become
const MAX_TEXT = 4 * 1024 * 1024
const FEW = 6 // lines of a change that its words can stand for
const SUBMODULE = '160000'
const NONE = '000000'

export const keyOf = (file, { oid }) => `${oid} ${file}`

export async function droppedFiles(list, { graph, commits, remote }, read) {
  if (!list.length) return new Map()
  const holders = new Map(), indexes = new Map()
  for (const commit of commits.values()) for (const { file, oid } of commit.files) if (!GONE(oid)) holders.set(keyOf(file, { oid }), [...(holders.get(keyOf(file, { oid })) ?? []), commit])
  // One commit can have as many files as there are to follow, so none of them goes through its list.
  const indexOf = commit => {
    if (!indexes.has(commit)) indexes.set(commit, { byFile: new Map(commit.files.map(x => [x.file, x])), byOid: Map.groupBy(commit.files, x => x.oid), added: commit.files.filter(x => !GONE(x.oid) && x.was.includes(NONE)), gone: commit.files.filter(x => GONE(x.oid)).slice(0, MAX_NEW) })
    return indexes.get(commit)
  }
  const treeOf = oid => commits.get(oid)?.tree ?? `${oid}^{tree}`

  // What is not read yet is asked for, and the file is followed again in the next round.
  const versions = new Map(), texts = new Map(), wantedVersions = new Map(), wantedTexts = new Set()
  const versionIn = (tree, file) => {
    if (!versions.has(`${tree} ${file}`)) { wantedVersions.set(tree, (wantedVersions.get(tree) ?? new Set()).add(file)); throw MISSING }
    return versions.get(`${tree} ${file}`)
  }
  const textsOf = oids => {
    const missing = oids.filter(oid => !texts.has(oid))
    for (const oid of missing) wantedTexts.add(oid)
    if (missing.length) throw MISSING
    return oids.map(oid => texts.get(oid))
  }
  const isUnder = new Map() // "<commit> <key>" -> did a commit below it have this version?
  const hadBefore = (commit, key) => {
    const name = `${commit.oid} ${key}`
    if (!isUnder.has(name)) {
      const below = graph.below([commit.oid])
      isUnder.set(name, (holders.get(key) ?? []).some(x => below.has(x.oid)))
    }
    return isUnder.get(name)
  }

  // 'kept', 'gone' or 'unread': one file, from the lower tip to one upper one. What is missing
  // to answer is asked for all the way up, with the work taken as kept, so that a long history needs few rounds.
  const fateOf = (tip, own, chain, file, work) => {
    let isMissing = false, isUnread = false
    const unread = () => { isUnread = true; return false }
    const ask = (what, otherwise) => { try { return what() } catch (e) { if (e !== MISSING) throw e; isMissing = true; return otherwise } }
    // The others may still have the file under the name from which the lower branch renamed it.
    const paths = [file]
    for (const [oid, parents] of own.commits) {
      const { byFile, gone } = indexOf(commits.get(oid)), added = byFile.get(paths.at(-1))
      if (added?.was[0] !== NONE || GONE(added.oid)) continue
      const earlier = gone.find(x => { const v = ask(() => versionIn(treeOf(parents[0]), x.file), null); return v && (v.oid === added.oid || ask(() => renamed(v.oid, [added]), null)) })
      if (earlier) paths.push(earlier.file)
    }
    const versionsIn = tree => paths.flatMap(name => ask(() => versionIn(tree, name), null)?.oid ?? [])
    const before = tip.outside.flatMap(oid => versionsIn(treeOf(oid))), key = keyOf(file, work)
    if (!isMissing && before.includes(work.oid)) return 'kept'
    const states = new Map([[tip.oid, new Map([[file, work.oid]])]]), made = new Map([[key, { path: file, version: work.oid }]]), bases = new Set(before)
    const onRemotes = commit => paths.flatMap(name => remote.paths.get(name) ?? []).filter(v => v.at <= commit.at && !GONE(v.oid)).map(v => v.oid)
    const wasThere = (path, oid, commit) => {
      const name = keyOf(path, { oid })
      return own.keys.has(name) || remote.seen.get(name) <= commit.at
        || (holders.get(name) ?? []).some(x => x.at <= commit.at && !hadBefore(x, key))
    }
    // Does a new version hold the work, against all that could have been taken in its place by then?
    const holds = (oid, commit, isMerge) => {
      if (work.mode === SUBMODULE) return true // the work is in the submodule
      const others = [...bases], remotes = onRemotes(commit).filter(v => !bases.has(v)).slice(0, MAX_BASES)
      // Nothing but this work was ever there to be taken, but it can be emptied.
      if (!others.length && !remotes.length) {
        const [mine, after] = textsOf([work.oid, oid])
        return !mine?.size || !after ? unread() : !isCutDown(mine, after)
      }
      if (others.includes(UNREADABLE.oid)) return false
      const [mine, after, ...rest] = textsOf([work.oid, oid, ...others, ...remotes, ...[...made.values()].map(x => x.version)])
      if (mine?.size === 0) return unread()
      if (rest.some(text => !text) || !mine || !after) return false
      // A remote's version that was made from this branch, when it was merged before, is none of the others.
      const known = rest.slice(0, others.length), ours = rest.slice(others.length + remotes.length)
      const isOurs = text => [...text.lines.keys()].some(line => ours.some(x => x.lines.has(line)) && !known.some(x => x.lines.has(line)))
      const theirs = [...known, ...rest.slice(others.length, others.length + remotes.length).filter(text => !isOurs(text))]
      // Only a merge brings lines of the others in beside the work. Any other commit that has some took the file.
      const isTaken = !isMerge && [...after.lines.keys()].some(line => !ours.some(x => x.lines.has(line)) && theirs.some(x => x.lines.has(line)))
      return holdsWork(mine, after, theirs, isTaken)
    }
    const isBuiltOn = (path, oid, commit, isMerge) => !wasThere(path, oid, commit) && ask(() => holds(oid, commit, isMerge), true)
    for (const [oid, parents] of chain) {
      const commit = commits.get(oid), state = new Map(), isMerge = parents.length > 1
      states.set(oid, state)
      const keep = (path, version) => { state.set(path, version); made.set(keyOf(path, { oid: version }), { path, version }) }
      // What the other side of a merge had is no work of this branch.
      if (isMerge) for (const parent of parents) if (!states.get(parent)?.size) for (const v of versionsIn(treeOf(parent))) bases.add(v)
      // Taken back once, and then not after all.
      const { byFile, byOid, added } = indexOf(commit)
      for (const { path, version } of [...made.values()]) if (byFile.get(path)?.oid === version) keep(path, version)
      parents.forEach((parent, i) => {
        for (const [path, version] of states.get(parent) ?? []) {
          for (const x of byOid.get(version) ?? []) keep(x.file, version)
          const change = byFile.get(path)
          let now = change && !GONE(change.oid) ? change.oid : null
          if (!change) now = isMerge ? ask(() => versionIn(commit.tree, path)?.oid ?? null, version) : version
          if (now === null) {
            const next = ask(() => renamed(version, added.length > MAX_NEW ? [] : added.filter(x => x.was[i] === NONE)), null)
            if (next && isBuiltOn(next.file, next.oid, commit, isMerge)) keep(next.file, next.oid)
          } else if (now === version || made.has(keyOf(path, { oid: now })) || (change && isBuiltOn(path, now, commit, isMerge))) keep(path, now)
        }
      })
    }
    if (isMissing) throw MISSING
    if (states.get([...chain.keys()].at(-1)).size > 0) return 'kept'
    return isUnread ? 'unread' : 'gone'
  }
  const renamed = (version, added) => {
    if (!added.length) return null
    const [text, ...others] = textsOf([version, ...added.map(x => x.oid)])
    const best = added.map((x, i) => ({ ...x, share: text && others[i] ? likeness(text, others[i]) : 0 })).sort((a, b) => b.share - a.share)[0]
    return best.share >= 0.5 ? best : null
  }

  const dropped = new Map(list.map(({ tip }) => [tip, { gone: [], unread: [] }]))
  let open = list.flatMap(x => {
    // What the lower branch did itself, the newest first, and the versions it had on the way.
    const keys = new Set(), own = { keys, commits: [...graph.between(null, x.tip.oid)].reverse() }
    for (const [oid] of own.commits) for (const v of commits.get(oid).files) keys.add(keyOf(v.file, v))
    for (const [file, version] of x.lacking) keys.delete(keyOf(file, version))
    const chains = x.uppers.map(upper => graph.between(x.tip.oid, upper))
    return x.lacking.map(([file, version]) => ({ ...x, own, chains, file, version }))
  })
  for (let round = 0; open.length; round++) {
    const later = []
    for (const x of open) {
      read.checkTime()
      try {
        const fates = round === MAX_ROUNDS ? ['gone'] : x.chains.map(chain => fateOf(x.tip, x.own, chain, x.file, x.version))
        if (!fates.includes('kept')) dropped.get(x.tip)[fates.includes('unread') ? 'unread' : 'gone'].push(x.file)
      } catch (e) { if (e !== MISSING) throw e; later.push(x) }
    }
    open = later
    if (wantedVersions.size) {
      const wants = [...wantedVersions].map(([tree, files]) => ({ tree, files: [...files] })), answers = await read.versions(wants)
      // A tree that cannot be read is no proof: a version that nothing equals.
      wants.forEach(({ tree, files }, i) => { for (const file of files) versions.set(`${tree} ${file}`, answers[i] ? answers[i].get(file) ?? null : UNREADABLE) })
      wantedVersions.clear()
    }
    if (wantedTexts.size) {
      await read.texts([...wantedTexts], (oid, bytes) => { texts.set(oid, bytes && bytes.length <= MAX_TEXT && !bytes.subarray(0, 8000).includes(0) ? contentOf(bytes) : null) })
      wantedTexts.clear()
    }
  }
  return dropped
}
const MISSING = new Error('not read yet')
const UNREADABLE = { oid: 'unreadable', mode: NONE }

// ---------------------------------------------------------------- content

// {lines: Map(line -> how often), size, words: Set, top: {lines, size}}. White space does not count, nor does a line
// without a word. top: the comment at the top, which many files can have in common, such as a licence.
function contentOf(bytes) {
  const text = bytes.toString('latin1').replace(/^\xef\xbb\xbf/, ''), all = text.split('\n')
  return { ...linesOf(all), words: new Set(text.match(WORD)), top: linesOf(all.slice(0, endOfTop(all)).filter(line => !IMPORT.test(line.trim()))) }
}
function linesOf(all) {
  const lines = new Map()
  let size = 0
  for (const raw of all) {
    if (raw.search(WORD) === -1) continue
    const line = raw.replace(/\s+/g, '')
    lines.set(line, (lines.get(line) ?? 0) + 1); size++
  }
  return { lines, size }
}
// The index of the first line that is no comment and nothing that has to stand in front of one. A text in three quotes
// is what Python has for a comment on the whole file. An import can stand in front of the first comment; it is no part of
// the top.
const FIRST = /^(?:<\?php|<\?xml\b[^>]*>|<!doctype\b[^>]*>|declare\(strict_types=1\);|(['"])use [a-z]+\1;?)$/i
const IMPORT = /^(?:import|package)\s/
const BEGINS = /^(?:\/\*|<!--|[ru]?(?:"{3}|'{3}))/i
function endOfTop(all) {
  let end = null, isBegun = false // the end of the block that is open; was there a comment?
  for (const [i, raw] of all.entries()) {
    let line = raw.trim()
    if (end === null) {
      if (line === '' || FIRST.test(line) || (!isBegun && IMPORT.test(line))) continue
      isBegun = true
      if (/^(?:\/\/|#|--|;|%)/.test(line)) continue
      const [begin] = line.match(BEGINS) ?? []
      if (!begin) return i
      end = begin === '/*' ? '*/' : begin === '<!--' ? '-->' : begin.slice(-3)
      line = line.slice(begin.length)
    }
    if (line.endsWith(end)) end = null
    else if (line.includes(end)) return i
  }
  return all.length
}
const WORD = /[\w\x80-\xff]+/g
const times = ({ lines }, line) => lines.get(line) ?? 0
const inBoth = (one, other) => { let same = 0; for (const [line, n] of one.lines) same += Math.min(n, times(other, line)); return same }
// How many lines say nothing about the two: those that one has at the top and the other has too, there or below a line
// that ended its top, such as an import. What only one of them has is work. A file that is nothing but such a comment is
// compared as a whole.
const sharedTop = (one, other) => (one.top.size === one.size ? 0 : Math.max(inBoth(one.top, other), inBoth(other.top, one)))

function likeness(one, other) {
  const shared = sharedTop(one, other)
  return (inBoth(one, other) - shared) / Math.max(one.size - shared, other.size - shared, 1)
}
// Is less than half of it left?
function isCutDown(mine, after) {
  const shared = sharedTop(mine, after)
  return 2 * (after.size - shared) < mine.size - shared
}

// Is what only `mine` has, against all others, for the greater part in `after` too? A line that it replaced and that is
// still away counts as well, because the owner may have written the new one again; not when the file was taken.
function holdsWork(mine, after, others, isTaken) {
  let kept = 0, gone = 0, own = 0
  const count = (all, still) => { const n = Math.min(all, Math.max(0, still)); kept += n; gone += all - n }
  for (const [line, n] of mine.lines) {
    const known = Math.max(0, ...others.map(x => times(x, line)))
    if (n > known) { own += n - known; count(n - known, times(after, line) - known) }
  }
  if (!gone) return true // whatever else is there, all its own lines are
  // Emptied or cut down, the file is also without the lines that this work took away, and that is no sign of it.
  if (isCutDown(mine, after)) return false
  if (!others.length) return false
  if (!isTaken) for (const line of others[0].lines.keys()) {
    const known = Math.min(...others.map(x => times(x, line)))
    if (known > times(mine, line)) count(known - times(mine, line), known - times(after, line))
  }
  if (kept >= gone) return true
  if (own > FEW) return false // one word can be in every line of a long change
  const words = [...mine.words].filter(word => !others.some(x => x.words.has(word)))
  return words.length > 0 && 2 * words.filter(word => after.words.has(word)).length >= words.length
}
