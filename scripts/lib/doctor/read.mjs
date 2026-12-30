// scripts/lib/doctor/read.mjs
// How the doctor opens a file of the scanned project. The project may hold a link to a file
// outside it, or a pipe that never answers, so every part of a path is looked at before
// anything is opened. root is trusted and absolute; rel comes from the project.
//
// readInside(root, rel, {max = 1 MB, exact = false, last}) -> {ok: true, text, mtimeMs} | {ok: false,
//   why, utf16?}. Bytes that are not valid UTF-8 become U+FFFD in text; with exact they are 'binary'.
//   last: read only that many bytes at the end of the file, whatever its size.
//   utf16: true beside 'binary' when it begins like a text in UTF-16. isUtf16(bytes) -> the same question
// readOwners(root, rel, {max, notIn}) -> the same for a file of the owner's own configuration, which may be a
//   link, or lie behind one: programs that manage such files make them. It is followed once, to its end, and
//   what is there is read with the same limits. notIn: the folders of the scanned project. More answers
//   for why: 'dangling', a link that leads nowhere, and 'into-project', a link into one of notIn.
// statInside(root, rel) -> {mtimeMs, size, kind: 'file'|'dir'|'link'|'special'} | null: null only
//   when there is nothing. When rel cannot be reached, mtimeMs and size are null and kind is the
//   why: 'link', 'special' or 'outside'.
// listInside(root, rel = '') -> {names: [string], illegible: [kind]} | {why}: the sorted names in a
//   folder, and the kind of each entry left out because its name is not valid UTF-8
//
// why: 'missing', 'link' (the file or a folder above it is a link), 'outside' (absolute or with
// '..'), 'too-big', 'binary' (a zero byte in the first 8,000), and 'special': a pipe, a socket, a
// device, a folder where a file is wanted or the other way round, or something the system will
// not let us reach or open. Only 'missing' means that there is nothing.
import { isUtf8 } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'

const MAX_BYTES = 1024 * 1024
const BINARY_LOOK = 8000
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
// The last one is a zero byte, which no name can have. A path that is too long for us may exist.
const ABSENT = new Set(['ENOENT', 'ENOTDIR', 'ERR_INVALID_ARG_VALUE'])
export const isUtf16 = bytes => /^(?:fffe|feff)/.test(bytes.toString('hex', 0, 2)) && bytes.subarray(0, BINARY_LOOK).includes(0)
const whyOf = e => (ABSENT.has(e.code) ? 'missing' : e.code === 'ELOOP' ? 'link' : 'special')

const kindOf = st => (st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'special')

// The file below root and its lstat, or why it cannot be reached without following a link. The
// last part may be a link; the caller decides.
function locate(root, rel) {
  if (!path.isAbsolute(root)) throw new TypeError('read: root must be absolute')
  const parts = rel.split('/').filter(part => part !== '' && part !== '.')
  if (path.isAbsolute(rel) || parts.includes('..')) return { why: 'outside' }
  let file = root
  try {
    let st = fs.statSync(root)
    for (const part of parts) {
      if (st.isSymbolicLink()) return { why: 'link' }
      if (!st.isDirectory()) return { why: 'missing' }
      file = path.join(file, part)
      st = fs.lstatSync(file)
    }
    return { file, st }
  } catch (e) {
    return { why: whyOf(e) }
  }
}

export function readInside(root, rel, { max = MAX_BYTES, exact = false, last } = {}) {
  const no = why => ({ ok: false, why })
  const at = locate(root, rel)
  if (at.why) return no(at.why)
  if (at.st.isSymbolicLink()) return no('link')
  if (!at.st.isFile()) return no('special')
  let fd
  try {
    // Between the look and the open the file may have been swapped: no link, and no waiting.
    fd = fs.openSync(at.file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return no('special')
    if (last === undefined && st.size > max) return no('too-big')
    const bytes = last === undefined ? readUpTo(fd, st.size, max) : readEnd(fd, st.size, last)
    if (bytes === null) return no('too-big')
    if (isUtf16(bytes)) return { ...no('binary'), utf16: true }
    if (bytes.subarray(0, BINARY_LOOK).includes(0) || (exact && !isUtf8(bytes))) return no('binary')
    return { ok: true, text: bytes.toString('utf8'), mtimeMs: st.mtimeMs }
  } catch (e) {
    return no(whyOf(e))
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export function readOwners(root, rel, { max, notIn = [] } = {}) {
  const no = why => ({ ok: false, why }), file = path.join(root, rel)
  let real, plain
  try {
    real = fs.realpathSync.native(file)
    // Where it would be without a link in the last two steps, the folder and the file.
    plain = path.join(fs.realpathSync.native(path.dirname(root)), path.basename(root), rel)
  } catch (e) {
    if (whyOf(e) !== 'missing') return no('special')
    return no(isLinkBelow(root, rel) ? 'dangling' : 'missing')
  }
  // Not a folder of the owner that is the project itself: only a link can lead out of what the owner chose.
  if (real !== plain && notIn.some(folder => real === folder || real.startsWith(`${folder}/`))) return no('into-project')
  return readInside(path.dirname(real), path.basename(real), { max })
}

// Something in the way to a file that is not there is a link.
function isLinkBelow(root, rel) {
  let file = path.dirname(root)
  for (const part of [path.basename(root), ...rel.split('/')]) {
    file = path.join(file, part)
    try { if (fs.lstatSync(file).isSymbolicLink() && !fs.existsSync(file)) return true } catch { return false }
  }
  return false
}

// To the end of the file, which may have grown since fstat; null when that is past max.
function readUpTo(fd, size, max) {
  const pieces = []
  let total = 0
  for (;;) {
    const piece = Buffer.allocUnsafe(Math.max(size + 1 - total, 4096))
    const n = fs.readSync(fd, piece, 0, piece.length, null)
    if (n === 0) return Buffer.concat(pieces, total)
    total += n
    if (total > max) return null
    pieces.push(piece.subarray(0, n))
  }
}

function readEnd(fd, size, last) {
  const piece = Buffer.alloc(Math.min(size, last))
  return piece.subarray(0, fs.readSync(fd, piece, 0, piece.length, size - piece.length))
}

export function statInside(root, rel) {
  const at = locate(root, rel)
  if (at.why === 'missing') return null
  return at.why ? { mtimeMs: null, size: null, kind: at.why } : { mtimeMs: at.st.mtimeMs, size: at.st.size, kind: kindOf(at.st) }
}

export function listInside(root, rel = '') {
  const at = locate(root, rel)
  if (at.why) return { why: at.why }
  if (at.st.isSymbolicLink()) return { why: 'link' }
  if (!at.st.isDirectory()) return { why: 'special' }
  let entries
  try { entries = fs.readdirSync(at.file, { withFileTypes: true, encoding: 'buffer' }) } catch (e) { return { why: whyOf(e) } }
  const [good, bad] = [true, false].map(valid => entries.filter(entry => isUtf8(entry.name) === valid))
  return { names: good.map(entry => entry.name.toString('utf8')).sort(), illegible: bad.map(kindOf) }
}
