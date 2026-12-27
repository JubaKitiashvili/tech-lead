// scripts/lib/doctor/checks/repo-common.mjs
// What the checks for the files of the repository itself share: which tracked files there are, links inside
// the repository followed, and how one that was not read is named.
//
// trackedFiles(ctx, {isWanted, isFolder}) -> Promise<{files: [{path, read()}], gaps: [Gap], isWhole}>, in order of
//   path. isWanted(path): this file is to be read. isFolder(path): a folder of this name can hold such files, so
//   a link or a submodule there matters. A link to what git tracks is followed by what git says of it, never
//   through the file system. read() -> Promise<{text} | {why}>: the file as it is now, or its staged version
//   when it is not there. isWhole: false when files may exist whose names are not known
// Gap = {path, why, line?}: why is a key of WHY, or a phrase of its own
// eachText(ctx, files, look, gaps) -> Promise: look(file, text) for each; what cannot be read goes to gaps
// gapsTold(gaps, what) -> entries for notChecked, one for each reason, with the names of the files
// hereHash(ctx, kind, ...parts) -> a keyed hash of exactly these strings. Not ctx.hash of them, which levels
//   white space and quotes, so that two names could get one hash
// someOf(list, nameOf, max?) -> like some(), but names only what is shown: cleaning a name takes time
// proof(ctx, hashes) -> evidence: the hashes, or one of all of them when there are very many
import path from 'node:path'
import { sha256Hex } from '../../canonical.mjs'
import { hereTarget } from './config-common.mjs'
import { fileNamed, some } from './work-common.mjs'

const MAX_LINKS = 200
const MAX_CHAIN = 5
const MAX_FILES = 20000 // reached through links; each link can lead to a whole folder
const MAX_PROOF = 200
const MAX_NAMED = 8

export const hereHash = (ctx, kind, ...parts) => ctx.hash(`${kind} ${sha256Hex(JSON.stringify(parts))}`)
export const fileTarget = (ctx, kind, file) => hereTarget(ctx, hereHash(ctx, kind, file))

export function proof(ctx, hashes) {
  const all = [...new Set(hashes)].sort()
  return all.length > MAX_PROOF ? [hereHash(ctx, 'all', all)] : all
}

export const someOf = (list, nameOf, max = 3) => some(list.slice(0, max).map(nameOf), { max, of: list.length })

const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

export async function trackedFiles(ctx, { isWanted, isFolder }) {
  const { tracked } = await ctx.files(), sorted = [...tracked].sort(byPath)
  const files = new Map(), gaps = []
  let isWhole = true
  const open = (file, why) => {
    gaps.push({ path: file, why })
    if (!isWanted(file)) isWhole = false
  }
  const add = (file, source) => { if (!files.has(file)) files.set(file, { path: file, read: () => read(ctx, file, source) }) }

  // The first entry that is not before this path.
  const placeOf = wanted => {
    let low = 0, high = sorted.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (sorted[middle].path < wanted) low = middle + 1
      else high = middle
    }
    return low
  }

  let links = 0, reached = 0
  async function take(entry, file, chain) {
    if (entry.mode === '160000') { if (isFolder(file)) open(file, 'submodule'); return }
    if (entry.mode !== '120000') { if (isWanted(file)) add(file, entry.path); return }
    if (!isWanted(file) && !isFolder(file)) return
    if (chain > MAX_CHAIN || ++links > MAX_LINKS) { open(file, 'link'); return }
    const to = await ctx.repo.git(['cat-file', 'blob', entry.oid], { exact: true }).catch(e => { if (e?.code === 'TIMEOUT' || e instanceof TypeError) throw e; return '/' })
    const place = path.posix.join(path.posix.dirname(entry.path), to).replace(/\/$/, '')
    if (to === '' || to.startsWith('/') || place === '..' || place.startsWith('../')) { open(file, 'link'); return }
    const at = placeOf(place)
    if (sorted[at]?.path === place) { await take(sorted[at], file, chain + 1); return }
    const isAll = place === '.', from = isAll ? 0 : placeOf(`${place}/`)
    let isFound = false
    for (let i = from; i < sorted.length && (isAll || sorted[i].path.startsWith(`${place}/`)); i++) {
      isFound = true
      if (++reached > MAX_FILES) { open(file, 'link'); return }
      const below = isAll ? sorted[i].path : sorted[i].path.slice(place.length + 1)
      await take(sorted[i], `${file}/${below}`, chain + 1)
    }
    // Ignored, or behind a second link.
    if (!isFound) open(file, 'link')
  }
  for (const entry of sorted) if (entry.mode === '120000' || entry.mode === '160000' || isWanted(entry.path)) await take(entry, entry.path, 0)
  return { files: [...files.values()].sort(byPath), gaps, isWhole }
}

async function read(ctx, file, source) {
  let last
  for (const place of new Set([file, source])) {
    const { texts, refused } = await ctx.texts(place)
    if (texts[0]?.where === 'file' || (texts.length && refused === 'missing')) return { text: texts[0].text }
    last = refused ?? 'special'
  }
  return { why: last }
}

export async function eachText(ctx, files, look, gaps) {
  for (const file of files) {
    let answer
    try { answer = await file.read() } catch (e) {
      if (e?.code === 'TIMEOUT' || e instanceof TypeError || e instanceof ReferenceError) throw e
      answer = { why: 'special' }
    }
    if (answer.why) gaps.push({ path: file.path, why: answer.why })
    else await look(file, answer.text)
  }
}

const WHY = {
  link: 'a link that leads out of what git tracks', submodule: 'a repository of its own', 'too-big': 'too big', binary: 'not a text',
  missing: 'it cannot be opened', special: 'it cannot be opened', outside: 'it cannot be opened', 'not-json': 'not valid JSON',
}

export function gapsTold(gaps, what) {
  return [...Map.groupBy(gaps, gap => WHY[gap.why] ?? gap.why)].map(([reason, list]) => {
    const places = new Map()
    for (const { path: file, line } of list) if (!places.has(file)) places.set(file, line)
    const names = someOf([...places], ([file, line]) => `${fileNamed(file)}${line ? ` (line ${line})` : ''}`, MAX_NAMED)
    return { reason: 'not-read', kind: 'needs-you', text: `${what} not fully checked: ${names}: ${reason}` }
  })
}
