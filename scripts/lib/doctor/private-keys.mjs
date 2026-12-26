// scripts/lib/doctor/private-keys.mjs
// Private keys in a text: PEM (PKCS#1, PKCS#8, SEC 1), OpenSSH and OpenPGP, also escaped, quoted,
// indented or cut into pieces, and the files of PuTTY. For secrets.mjs, which re-exports pemKind and joinedKeys: import those
// two from there. Pure, and linear in the length of the text.
//
// pemBlocks(text) -> {start, end, kind, bodyAt, bodyEnd} of each key; kind as in pemKind, never 'none'
// compactKeys(text) -> text with each private key in one line without white space, to compare keys
// puttyKind(text) -> 'real'|'encrypted'|'none': whether text is a key file of PuTTY
// isKeyFile(path), isKeyStore(path) -> boolean: named like a file with a private key; like one that is locked with a password
// LARGEST_KEY  bytes of a binary file with a key; LONGEST_RAW: characters of a key that is one line of random text
// pemKind(text) -> 'real'|'encrypted'|'not-a-key'|'none': the worst private key in text
// joinedKeys(strings) -> [{from, to, value}]: private keys cut into neighbouring strings, from and
//   to included

const MARKER = /-----(BEGIN|END) ((?:[A-Z0-9]{1,20} ){0,4})PRIVATE KEY( BLOCK)?-----/g
const BREAK = '(?:\\\\{1,8}[nrt]|[\\s"\'`,])'
// The lines of a key whose END is missing: full lines, then one shorter one.
const CUT_OFF = new RegExp(`${BREAK}*[A-Za-z0-9+/=]{40,}(?:${BREAK}+[A-Za-z0-9+/=]{40,})*(?:${BREAK}+[A-Za-z0-9+/=]{4,39}(?![\\w+/=]))?`, 'y')

// PKCS#1, PKCS#8 and SEC 1 all start with a sequence whose first member is version 0 or 1.
function isDer(bytes) {
  const at = bytes[1] < 0x80 ? 2 : 2 + (bytes[1] & 0x7f)
  return bytes[0] === 0x30 && at <= 6 && bytes[at] === 2 && bytes[at + 1] === 1 && bytes[at + 2] <= 1
}

// The byte that says how a secret OpenPGP key is locked: 0 is not at all. It comes after the public
// numbers, whose lengths depend on the algorithm. What cannot be read counts as locked.
function pgpKind(bytes) {
  const mpi = at => at + 2 + Math.ceil(bytes.readUInt16BE(at) / 8), counted = at => at + 1 + bytes[at]
  try {
    const isNew = (bytes[0] & 0x40) !== 0, size = bytes[1]
    if ((isNew ? bytes[0] & 0x3f : bytes[0] >> 2 & 0xf) !== 5) return 'encrypted'
    let at = isNew ? (size < 192 ? 2 : size < 224 ? 3 : 6) : [2, 3, 5][bytes[0] & 3]
    const version = bytes[at]
    if (!(version >= 3 && version <= 6)) return 'encrypted'
    at += version === 3 ? 7 : 5
    const algo = bytes[at++], fixed = { 25: 32, 26: 56, 27: 32, 28: 57 }[algo], numbers = { 1: 2, 2: 2, 3: 2, 16: 3, 17: 4, 20: 3 }[algo]
    if (version > 4) at += 4 + bytes.readUInt32BE(at)
    else if (fixed) at += fixed
    else if (numbers) for (let i = 0; i < numbers; i++) at = mpi(at)
    else if (algo === 19 || algo === 22) at = mpi(counted(at))
    else if (algo === 18) at = counted(mpi(counted(at)))
    else return 'encrypted'
    return bytes[at] === 0 ? 'real' : 'encrypted'
  } catch { return 'encrypted' }
}

const LOCKED = 'Proc-Type: 4,ENCRYPTED'
// The key in it without headers, comment signs, quotes, `" + "` and white space.
const bodyOf = text => text.replace(/(?<!\\)\\+[nrt]/g, '\n').replace(/^[ \t]*[#>*]/gm, '').replace(/^[ \t]*[\w-]{1,40}: .*$/gm, '')
  .replace(/["'`][\s,;+\\]*["'`]/g, '').replace(/["'`,;\s]+/g, '')

function bodyKind(label, block, text) {
  if (label.includes('ENCRYPTED') || text.includes(LOCKED)) return 'encrypted'
  const body = bodyOf(text), lead = body.match(/^[A-Za-z0-9+/]*={0,2}/)[0]
  if (lead.length < 64 || lead.length < body.length * 0.95 || /([A-Za-z0-9+/])\1{23}/.test(lead)) return 'not-a-key'
  if (block) return /^[lx]/.test(lead) ? pgpKind(Buffer.from(lead.slice(0, 16384), 'base64')) : 'not-a-key'
  const bytes = Buffer.from(lead.slice(0, 88), 'base64'), magic = 'openssh-key-v1\0'
  if (bytes.toString('latin1', 0, magic.length) === magic) {
    const start = magic.length + 4
    if (bytes.length < start) return 'not-a-key'
    return bytes.toString('latin1', start, start + bytes.readUInt32BE(magic.length)) === 'none' ? 'real' : 'encrypted'
  }
  return isDer(bytes) ? 'real' : 'not-a-key'
}

// Every BEGIN with its own END, or, when that is no key, with the key lines right after it.
export function* pemBlocks(text) {
  const markers = text.includes('PRIVATE KEY') ? [...text.matchAll(MARKER)] : []
  for (const [i, m] of markers.entries()) {
    if (m[1] !== 'BEGIN') continue
    const next = markers[i + 1], start = m.index, bodyAt = start + m[0].length
    if (next?.[1] === 'END') {
      const kind = bodyKind(m[2], m[3], text.slice(bodyAt, next.index))
      if (kind !== 'not-a-key') { yield { start, end: next.index + next[0].length, kind, bodyAt, bodyEnd: next.index }; continue }
    }
    CUT_OFF.lastIndex = bodyAt
    const end = CUT_OFF.test(text) ? CUT_OFF.lastIndex : bodyAt
    yield { start, end, kind: end > bodyAt ? bodyKind(m[2], m[3], text.slice(bodyAt, end)) : 'not-a-key', bodyAt, bodyEnd: end }
  }
}

// Each private key in one line, however it was wrapped, indented or quoted.
export function compactKeys(text) {
  let out = '', at = 0
  for (const { start, end, kind, bodyAt, bodyEnd } of pemBlocks(text)) {
    if (kind === 'not-a-key') continue
    const body = text.slice(bodyAt, bodyEnd)
    out += text.slice(at, bodyAt) + (body.includes(LOCKED) ? LOCKED + '\n' : '') + bodyOf(body) + text.slice(bodyEnd, end)
    at = end
  }
  return at === 0 ? text : out + text.slice(at)
}

export function pemKind(text) {
  const kinds = new Set([...pemBlocks(String(text))].map(block => block.kind))
  return ['real', 'encrypted', 'not-a-key'].find(kind => kinds.has(kind)) ?? 'none'
}

export const puttyKind = text => (!/^PuTTY-User-Key-File-\d+:/.test(text) ? 'none' : /^Encryption: none\s*$/m.test(text) ? 'real' : 'encrypted')

// The key of debug builds is the same everywhere; a trust store holds certificates.
const HARMLESS_STORE = /(?:^|\/)(?:debug\.(?:keystore|jks)|cacerts[^/]*|[^/]*trust[-_]?store[^/]*)$/i
export const LARGEST_KEY = 64 * 1024 // a larger binary file with the ending .key is a presentation
export const LONGEST_RAW = 200
export const isKeyFile = file => /(?:^|\/)(?:id_[\w-]+|[^/]+\.(?:pem|key|p8|ppk))$/i.test(file)
export const isKeyStore = file => /(?:^|\/)[^/]+\.(?:p12|pfx|jks|keystore)$/i.test(file) && !HARMLESS_STORE.test(file)

const MAX_JOINED = 80
export function joinedKeys(strings) {
  const found = []
  const markersOf = i => (typeof strings[i] === 'string' ? [...strings[i].matchAll(MARKER)] : [])
  const tail = s => s.replace(/(?::\*)?\)$/, '') // the end of a permission rule, `Bash(...:*)`
  for (let from = 0; from < strings.length; from++) {
    const begin = markersOf(from).at(-1)
    if (begin?.[1] !== 'BEGIN') continue
    const parts = [tail(strings[from].slice(begin.index))]
    for (let to = from + 1; to < strings.length && to < from + MAX_JOINED; to++) {
      const s = typeof strings[to] === 'string' ? strings[to] : '', marker = markersOf(to)[0]
      if (marker?.[1] === 'BEGIN') break
      if (!marker) { parts.push(s.match(/^\w{1,40}\(([A-Za-z0-9+/=\r\n]*)(?::\*)?\)$/)?.[1] ?? s); continue }
      parts.push(s.slice(0, marker.index + marker[0].length).replace(/^\w{1,40}\(/, ''))
      const value = parts.join('\n')
      const [block] = pemBlocks(value)
      if (block.kind === 'real' && block.end === value.length) found.push({ from, to, value })
      break
    }
  }
  return found
}
