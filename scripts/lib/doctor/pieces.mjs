// scripts/lib/doctor/pieces.mjs
// Which parts of the texts of a repository are sent to gitleaks, and which line of which text a hit is in.
// Versions of one file are mostly the same, so only lines that are new for a path are sent. gitleaks reads one
// long stream and cuts it where it likes, after some 100 KB at the next empty line: so no piece is longer than
// what it reads on to find one. Pure.
//
// lineTable() -> what has been sent so far, for piecesOf
// piecesOf(table, path, text) -> [{text, line, lines, height, allow}]: the parts of this text that hold a new
//   line. line: the number of its first line; lines: how many are of the text; height: with those that keep it apart
//   from the next piece; allow: which of its lines have the comment gitleaks:allow
// lineMap(height) -> {add(piece, source), at(from, to), height()}: for one stream that has `height` lines so far.
//   at -> {source, line, allowComment}, or null when these lines are not of one piece
import { randomBytes } from 'node:crypto'

const MAX_PIECE = 24000 // bytes; gitleaks reads on for 25,000
const MAX_LINE = 8000 // so that a piece can begin with the last two lines of the one before
const SHARED_LINES = 2
const SHARED = 4000 // characters that two windows of a long line share
const APART = '\x1e\n\n'
// Rules for `curl` go over five line ends, those for Kubernetes over 200 characters.
const FAR_APART = `${'\x1e'.repeat(210)}${'\n'.repeat(12)}`, REACHES_FAR = /curl|data:/i
const ESCAPED = /(?<!\\)\\+(["'`nrt])/g // begins only where a run begins, else a long run is read again from each of its signs

export function lineTable() {
  const seeds = new Uint32Array(randomBytes(8).buffer.slice(0, 8))
  let size = 1 << 16, used = 0, first = new Uint32Array(size), second = new Uint32Array(size)
  // Two lanes of 32 bits; 0, 0 is an empty place.
  const put = (a, b) => {
    for (let i = a & (size - 1); ; i = (i + 1) & (size - 1)) {
      if (first[i] === a && second[i] === b) return false
      if (first[i] === 0 && second[i] === 0) { first[i] = a; second[i] = b; return true }
    }
  }
  const grow = () => {
    const [a, b] = [first, second]
    size *= 2
    first = new Uint32Array(size)
    second = new Uint32Array(size)
    for (let i = 0; i < a.length; i++) if (a[i] || b[i]) put(a[i], b[i])
  }
  const hash = (text, end, a, b) => {
    for (let i = 0; i < end; i++) {
      const c = text.charCodeAt(i)
      a = Math.imul(a ^ c, 0x01000193)
      b = Math.imul(b ^ c, 0x5bd1e995)
      b ^= b >>> 15
    }
    a = Math.imul(a ^ (a >>> 16), 0x85ebca6b)
    return [(a ^ (a >>> 13)) >>> 0, b >>> 0]
  }
  // isNew(line), which also remembers it, for the lines of one path
  return path => {
    const [a, b] = hash(path, path.length, ...seeds)
    return line => {
      const [x, y] = hash(line, line.endsWith('\r') ? line.length - 1 : line.length, a, b), isNew = put(x, y || 1)
      if (isNew && ++used * 2 > size) grow()
      return isNew
    }
  }
}

export function piecesOf(table, path, text) {
  const lines = text.split('\n'), isNew = table(path)
  if (lines.at(-1) === '') lines.pop()
  const wanted = Uint8Array.from(lines, line => Number(isNew(line)))
  if (!wanted.includes(1)) return []
  if (/\.ya?ml$/i.test(path) && text.includes('Secret')) wanted.fill(1)
  markCommands(lines, wanted)
  const pieces = []
  for (let i = 0; i < lines.length; i++) {
    if (!isKept(wanted, i)) continue
    const from = i
    while (i < lines.length && isKept(wanted, i)) i++
    cut(lines, from, i, pieces)
  }
  return pieces
}

// The line itself, or a neighbour of it.
const isKept = (wanted, i) => Boolean(wanted[i - 1] || wanted[i] || wanted[i + 1])

function markCommands(lines, wanted) {
  for (let i = 0; i < lines.length; i++) {
    const from = i
    while (i < lines.length - 1 && /\\\r?$/.test(lines[i])) i++
    if (i > from && wanted.subarray(from, i + 1).includes(1)) wanted.fill(1, from, i + 1)
  }
}

// Into pieces: the lines from..to, which are neighbours.
function cut(lines, from, to, pieces) {
  let start = from, size = 0
  const end = i => { if (i > start) pieces.push(pieceOf(lines.slice(start, i), start + 1)) }
  for (let i = from; i < to; i++) {
    const bytes = Buffer.byteLength(lines[i]) + 1
    if (bytes > MAX_LINE) {
      end(i)
      for (const part of windows(lines[i], bytes)) pieces.push(pieceOf([part], i + 1))
      start = i + 1
      size = 0
      continue
    }
    if (size + bytes > MAX_PIECE) {
      end(i)
      start = Math.max(start + 1, i - SHARED_LINES)
      size = lines.slice(start, i).reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)
    }
    size += bytes
  }
  end(to)
}

function* windows(line, bytes) {
  const width = bytes === line.length + 1 ? MAX_PIECE : MAX_PIECE / 3 // a character has up to three bytes
  for (let at = 0; ; at += width - SHARED) {
    yield line.slice(at, at + width)
    if (at + width >= line.length) return
  }
}

function pieceOf(lines, line) {
  const allow = []
  // Most rules want a quote, a space or the end behind a value, and none knows a quote with a backslash.
  const body = lines.map((text, i) => {
    if (text.includes('gitleaks:allow')) allow.push(i)
    return text.includes('\\') ? text.replace(ESCAPED, (all, sign) => (/[nrt]/.test(sign) ? ' ' : sign).padStart(all.length)) : text
  }).join('\n')
  const isFar = REACHES_FAR.test(body)
  return { text: `${body}\n${isFar ? FAR_APART : APART}`, line, lines: lines.length, height: lines.length + (isFar ? 12 : 2), allow }
}

export function lineMap(height = 0) {
  const starts = [], pieces = []
  return {
    height: () => height,
    add(piece, source) {
      const { line, lines, allow } = piece
      starts.push(height + 1)
      pieces.push({ source, line, lines, allow })
      height += piece.height
    },
    at(from, to) {
      let low = 0, high = starts.length
      while (low < high) {
        const middle = (low + high) >>> 1
        if (starts[middle] <= from) low = middle + 1
        else high = middle
      }
      const piece = pieces[low - 1], first = from - starts[low - 1], last = to - starts[low - 1]
      if (!piece || last >= piece.lines) return null
      return { source: piece.source, line: piece.line + first, allowComment: piece.allow.some(i => i >= first && i <= last) }
    },
  }
}
