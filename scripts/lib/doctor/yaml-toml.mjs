// scripts/lib/doctor/yaml-toml.mjs
// Reads the YAML that pnpm writes and people write into pnpm-workspace.yaml, and TOML. Not all of YAML: an
// anchor, a tag or a merge key is a line that the reader does not know, and it says so instead of
// guessing. A line is read a second time only after something in it did not end, or when a list begins inside another one
// there. A count of these characters ends the reading, so a hostile file of 20 MB costs no more than a few ordinary ones.
//
// readYaml(text, inTime?) -> {docs: [value], unknown: [line]}. Every plain value is a string, null when empty:
//   a version 1.10 stays one. A text over several lines (| and >) is given as ''
// readToml(text, inTime?) -> {data, unknown: [line]}. Numbers and dates are strings; true and false are not
// Objects have no prototype, because a package can be called `constructor`. A name that is there twice is a
//   line that the reader does not know. lineOf(object) -> the line on which a YAML map begins
// After MAX_UNKNOWN such lines it stops: that is no file of this kind. inTime() is called again and again, and may throw.
// withBreaks(yaml) -> the same text in which every line ends as YAML 1.2 says, at a lone carriage return too, by \n alone. The
//   signs that end a line only in YAML 1.1 (U+0085, U+2028, U+2029) are all ODD_BREAK there, which JavaScript takes for no white
//   space, so no trim() loses it. The readers of pnpm end no line there, so in a comment or quotes it is
//   nothing, and elsewhere an unknown line. checks/repo-yaml.mjs, whose files other readers take, names it wherever it is
const LINE = Symbol('line')
export const ODD_BREAK = '\x85'
export const withBreaks = yaml => yaml.replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, ODD_BREAK)
const MAX_DEPTH = 30
const MAX_UNKNOWN = 100
const MAX_AGAIN = 2 // times its length: how much of a text may be read again
const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07', e: '\x1b', 0: '\0', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029' }

export const lineOf = map => map[LINE]
const newMap = () => Object.create(null)

// The text between quotes that begin at `at`: {value, end}, or null when they do not end. A line break in it
// is a space, unless isOneLine, where there may be none. In single quotes nothing is escaped but, in
// YAML, the quote itself.
function quotedAt(text, at, { isOneLine = false, isDoubled = false } = {}) {
  const quote = text[at]
  let hasMore = false
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i]
    if (c === quote) {
      if (isDoubled && quote === "'" && text[i + 1] === "'") { i++; hasMore = true; continue }
      const raw = text.slice(at + 1, i)
      return { value: hasMore ? unescaped(raw, quote) : raw, end: i + 1 }
    }
    if (c === '\\' && quote === '"') { i++; hasMore = true }
    if (c === '\n') { if (isOneLine) return null; hasMore = true }
  }
  return null
}

function unescaped(raw, quote) {
  const joined = raw.replace(/\r?\n[ \t]*/g, ' ')
  if (quote === "'") return joined.replaceAll("''", "'")
  return joined.replace(/\\(?:x([\da-f]{2})|u([\da-f]{4})|U([\da-f]{8})|([\s\S]))/gi, (_, x, u, U, one) => {
    const code = x ?? u ?? U
    if (code === undefined) return ESCAPES[one] ?? one
    return parseInt(code, 16) <= 0x10ffff ? String.fromCodePoint(parseInt(code, 16)) : '\ufffd'
  })
}

// ---------------------------------------------------------------- YAML

const BREAK = /^(?:---|\.\.\.)$/
const NO_PLAIN = /^[&*!|>%@`"'{}[\],#]/

export function readYaml(source, inTime = () => {}) {
  const docs = [], unknown = [], text = withBreaks(source)
  // The current line: where it begins and ends, its number, and how far its text is moved in.
  let at = text.startsWith('\ufeff') ? 1 : 0, end = 0, line = 1, indent = 0, isOver = false
  // Characters that may be read again, and how far the flow that did not end was read.
  let spare = MAX_AGAIN * text.length + 1000, reached = 0

  const look = () => {
    for (; ; at = end + 1, line++) {
      inTime()
      if (at >= text.length || spare < 0 || unknown.length >= MAX_UNKNOWN) { isOver = true; indent = -1; return }
      end = text.indexOf('\n', at)
      if (end === -1) end = text.length
      let i = at
      while (text[i] === ' ') i++
      const c = text[i]
      if (i >= end || c === '#') continue
      indent = i - at
      return
    }
  }
  const next = () => { at = end + 1; line++; look() }
  const here = () => text.slice(at + indent, end).trimEnd()
  const isBreak = () => indent === 0 && BREAK.test(here())
  const isInside = outer => !isOver && indent > outer
  const give = () => { unknown.push(line) }
  const known = words => { if (words.includes(ODD_BREAK)) give(); return words }
  const again = length => {
    if (spare >= 0 && (spare -= length) < 0) give()
    return spare >= 0
  }
  const noEnd = i => { reached = i; return null }

  // To the end of a value that ends at `to`, perhaps some lines below; only a comment may follow it there.
  const closeAt = to => {
    while (end < to) {
      at = end + 1
      line++
      end = text.indexOf('\n', at)
      if (end === -1) end = text.length
    }
    const isClean = /^\s*(?:#.*)?$/.test(text.slice(to, end))
    if (!isClean) give()
    next()
    return isClean
  }

  // {a: b, c: [d]} from `from` on: {value, end} or null
  const flow = (from, depth) => {
    let i = from
    const skip = () => { while (i < text.length && /\s/.test(text[i])) i++ }
    skip()
    const open = text[i]
    if (depth > MAX_DEPTH) return noEnd(i)
    if (open === '"' || open === "'") return quotedAt(text, i, { isDoubled: true }) ?? noEnd(text.length)
    if (open !== '{' && open !== '[') {
      const start = i
      while (i < text.length && !/[,\]}[{\n]/.test(text[i])) i++
      return i === start ? noEnd(i) : { value: plain(known(text.slice(start, i)).trim()), end: i }
    }
    const isMap = open === '{', out = isMap ? newMap() : []
    for (i++; ;) {
      inTime()
      skip()
      if (text[i] === (isMap ? '}' : ']')) return { value: out, end: i + 1 }
      let key
      if (isMap) {
        const isQuoted = text[i] === '"' || text[i] === "'", quoted = isQuoted ? quotedAt(text, i, { isDoubled: true }) : null, start = i
        if (isQuoted && !quoted) return noEnd(text.length)
        if (quoted) i = quoted.end
        else while (i < text.length && !/[,\]}[{\n]/.test(text[i]) && !(text[i] === ':' && /\s/.test(text[i + 1] ?? ' '))) i++
        key = quoted ? quoted.value : known(text.slice(start, i)).trim()
        skip()
        if (text[i] !== ':' || Object.hasOwn(out, key)) return noEnd(i)
        i++
      }
      const item = flow(i, depth + 1)
      if (!item) return null
      if (isMap) out[key] = item.value
      else out.push(item.value)
      i = item.end
      skip()
      if (text[i] === ',') i++
      else if (text[i] !== (isMap ? '}' : ']')) return noEnd(i)
    }
  }

  // The value that begins at `from`, on the current line of a key or list item at `outer`.
  const value = (from, outer, depth) => {
    const rest = text.slice(from, end).trim()
    if (rest === '' || rest[0] === '#') {
      next()
      const isList = !isOver && indent === outer && /^-(?:\s|$)/.test(here())
      if (!(isInside(outer) || isList) || isBreak()) return null
      // Formatters put a long value on a line of its own.
      const isValue = !/^[-?](?:\s|$)/.test(here()) && !keyOf()
      return isValue ? value(at + indent, outer, depth + 1) : node(depth + 1)
    }
    const first = from + text.slice(from, end).search(/\S/)
    if (/^[|>][-+\d]*(?:\s+#.*)?$/.test(rest)) {
      const begun = end + 1
      for (next(); isInside(outer);) next()
      // Here a line with # in front is text. One further left is a comment behind it.
      const block = text.slice(begun, isOver ? text.length : at)
      if (block.includes(ODD_BREAK) && block.split('\n').some(own => own.includes(ODD_BREAK) && own.search(/[^ ]/) > outer)) give()
      return ''
    }
    if (/^["'{[]/.test(rest)) {
      const read = /["']/.test(rest[0]) ? quotedAt(text, first, { isDoubled: true }) ?? noEnd(text.length) : flow(first, depth)
      if (read) return closeAt(read.end) ? read.value : null
      give()
      again(reached - first)
      next()
      return null
    }
    const words = known(withoutComment(rest))
    if (NO_PLAIN.test(words) || /:(?:\s|$)/.test(words)) give()
    // A plain text can go on below; what looks like a key there is a mistake.
    for (next(); isInside(outer); next()) if (/:(?:\s|$)/.test(here()) || withoutComment(here()).includes(ODD_BREAK)) give()
    return plain(words)
  }

  // {key, from}: the key of the current line and where its value begins, or null
  const keyOf = () => {
    const start = at + indent
    if (text[start] === '"' || text[start] === "'") {
      const quoted = quotedAt(text.slice(start, end), 0, { isOneLine: true, isDoubled: true })
      const colon = quoted && /^\s*:(?=\s|$)/.exec(text.slice(start + quoted.end, end))
      return colon && { key: quoted.value, from: start + quoted.end + colon[0].length }
    }
    const words = text.slice(start, end), colon = words.search(/:(?=\s|$)/)
    if (colon <= 0 || NO_PLAIN.test(words) || /^[-?]\s/.test(words) || /^(?:<<|={3}|>>)/.test(words)) return null
    return { key: words.slice(0, colon).trimEnd(), from: start + colon + 1, isOdd: words.slice(0, colon).includes(ODD_BREAK) }
  }

  // A list or a map, whose first line is the current one.
  const node = depth => {
    const own = indent, isList = /^-(?:\s|$)/.test(here())
    if (depth > MAX_DEPTH) {
      give()
      for (next(); !isOver && indent >= own;) next()
      return null
    }
    const out = isList ? [] : newMap()
    if (!isList) out[LINE] = line
    while (!isOver && indent >= own && !isBreak()) {
      if (indent > own) { give(); next(); continue }
      if (/^-(?:\s|$)/.test(here()) !== isList) {
        // The list of a key can stand as far to the left as the key, so here it may just end.
        if (isList) break
        give(); next(); continue
      }
      if (isList) {
        out.push(inPlace(at + own + 1, own, depth))
        continue
      }
      const begun = keyOf(), first = line
      if (begun === null && !/^\?\s/.test(here())) { give(); next(); continue }
      if (begun?.isOdd) give()
      const key = begun ? begun.key : longKey(own)
      if (key === null) continue
      const read = begun ? value(begun.from, own, depth) : inPlace(at + own + 1, own, depth)
      if (Object.hasOwn(out, key)) unknown.push(first)
      else out[key] = read
    }
    return out
  }

  // What follows `- ` or `: `: there a map can begin on the same line.
  const inPlace = (from, own, depth) => {
    const moved = text.slice(from, end).search(/\S/)
    if (moved > 0 && again(end - from)) {
      indent = from - at + moved
      if (keyOf()) return node(depth + 1)
      indent = own
    }
    return value(from, own, depth)
  }

  // `? key` and `: value` on the line below, as a key of more than 1,024 characters is written. Then the
  // line with the value is the current one.
  const longKey = own => {
    const words = here().slice(1).trim(), quoted = /^["']/.test(words) ? quotedAt(words, 0, { isOneLine: true, isDoubled: true }) : { value: words, end: words.length }
    if (quoted?.end !== words.length || (!/^["']/.test(words) && words.includes(ODD_BREAK))) give()
    next()
    if (!isOver && indent === own && /^:(?:\s|$)/.test(here())) return quoted?.end === words.length ? quoted.value : ''
    unknown.push(line)
    return null
  }

  look()
  while (!isOver) {
    if (isBreak()) next()
    else docs.push(node(0))
  }
  return { docs, unknown }
}

const withoutComment = words => { const at = words.search(/\s#/); return (at === -1 ? words : words.slice(0, at)).trimEnd() }
const plain = words => (words === '' || words === '~' || words === 'null' ? null : words)

// ---------------------------------------------------------------- TOML

const BARE_KEY = /[\w-]+/y
const BARE_VALUE = /[^\s,\]}#]+/y
const mistake = () => { throw UNREADABLE }
const UNREADABLE = Symbol('unreadable')

export function readToml(text, inTime = () => {}) {
  const data = newMap(), unknown = []
  let i = text.startsWith('\ufeff') ? 1 : 0, line = 1, counted = 0, table = data, again = 0

  const lineHere = () => {
    for (let at = text.indexOf('\n', counted); at !== -1 && at < i; at = text.indexOf('\n', counted)) { line++; counted = at + 1 }
    return line
  }
  const toLineEnd = () => { i = text.indexOf('\n', i); if (i === -1) i = text.length }
  const blanks = () => { while (text[i] === ' ' || text[i] === '\t' || text[i] === '\r') i++ }
  const space = () => {
    for (blanks(); text[i] === '\n' || text[i] === '#'; blanks()) {
      if (text[i] === '#') toLineEnd()
      else i++
    }
  }
  const word = form => {
    form.lastIndex = i
    const found = form.exec(text)?.[0] ?? mistake()
    i += found.length
    return found
  }
  const string = () => {
    const triple = text[i].repeat(3)
    if (!text.startsWith(triple, i)) {
      const read = quotedAt(text, i, { isOneLine: true })
      if (!read) { toLineEnd(); mistake() }
      i = read.end
      return read.value
    }
    // The three quotes that end it are the first ones that are not escaped.
    let end = i + 3
    while (end < text.length && !text.startsWith(triple, end)) end += text[end] === '\\' && triple[0] === '"' ? 2 : 1
    if (end >= text.length) { i = text.length; mistake() }
    while (text[end + 3] === triple[0]) end++
    const raw = text.slice(i + 3, end).replace(/^\r?\n/, '')
    i = end + 3
    return triple[0] === '"' ? unescaped(raw.replace(/\\[ \t]*\r?\n\s*/g, ''), '"') : raw
  }
  const keys = () => {
    for (const out = []; ; i++) {
      blanks()
      out.push(text[i] === '"' || text[i] === "'" ? string() : word(BARE_KEY))
      blanks()
      if (text[i] !== '.') return out
    }
  }
  const value = depth => {
    const c = text[i]
    if (depth > MAX_DEPTH) mistake()
    if (c === '"' || c === "'") return string()
    if (c !== '[' && c !== '{') {
      const bare = word(BARE_VALUE)
      return bare === 'true' || (bare === 'false' ? false : bare)
    }
    const close = c === '[' ? ']' : '}', out = c === '[' ? [] : newMap()
    for (i++; ;) {
      inTime()
      space()
      if (text[i] === close) { i++; return out }
      if (c === '[') out.push(value(depth + 1))
      else setIn(out, depth + 1)
      space()
      if (text[i] === ',') i++
      else if (text[i] !== close) mistake()
    }
  }
  // The table at the end of these names; of a list of tables the last one.
  const walk = (from, names) => names.reduce((at, name) => {
    let to = Object.hasOwn(at, name) ? at[name] : (at[name] = newMap())
    if (Array.isArray(to)) to = to.at(-1)
    return to !== null && typeof to === 'object' && !Array.isArray(to) ? to : mistake()
  }, from)
  const setIn = (map, depth) => {
    const names = keys()
    if (text[i] !== '=') mistake()
    i++
    blanks()
    const read = value(depth), at = walk(map, names.slice(0, -1)), name = names.at(-1)
    if (Object.hasOwn(at, name)) mistake()
    at[name] = read
  }
  const header = () => {
    const isList = text.startsWith('[[', i)
    i += isList ? 2 : 1
    const names = keys()
    if (!text.startsWith(isList ? ']]' : ']', i)) mistake()
    i += isList ? 2 : 1
    if (!isList) { table = walk(data, names); return }
    const at = walk(data, names.slice(0, -1)), name = names.at(-1)
    if (!Object.hasOwn(at, name)) at[name] = []
    if (!Array.isArray(at[name])) mistake()
    table = newMap()
    at[name].push(table)
  }

  for (space(); i < text.length && unknown.length < MAX_UNKNOWN && again <= MAX_AGAIN * text.length; space()) {
    inTime()
    const start = i
    try {
      if (text[i] === '[') header()
      else setIn(table, 0)
      blanks()
      if (i < text.length && text[i] !== '\n' && text[i] !== '#') mistake()
    } catch (e) {
      if (e !== UNREADABLE) throw e
      again += i - start
      i = start
      unknown.push(lineHere())
      toLineEnd()
    }
  }
  return { data, unknown }
}
