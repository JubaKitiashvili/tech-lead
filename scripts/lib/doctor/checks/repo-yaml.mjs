// scripts/lib/doctor/checks/repo-yaml.mjs
// A reader for the YAML that people write in workflows and in front matter. It takes maps, lists, plain,
// quoted and block text, lists in brackets, and braces on one line with nothing but plain or quoted values. What
// it does not take it names, so that nobody calls a file clean that was not understood. Pure, and linear: each line
// is taken once, and nesting has a limit.
//
// readYaml(text) -> {root, gaps: [{line, what, path}]}
//   root   a node, or null for an empty text or when the reader had to stop
//   gaps   the forms that it does not know: what is a fixed phrase, path the keys above it. With a gap and a
//          root the rest of the file was read, and only the value there is missing. Without a root the last gap is
//          where the reader stopped. After MAX_GAPS only those with an empty path follow, and the first of them
//          says that the list was cut. ODD_LINE_END is the first of all when U+0085, U+2028 or U+2029 is anywhere, also in a
//          comment: GitHub's reader ends a line there, as YAML 1.1 does, and others do not. Such signs hardly ever stand in real files
// node = {type: 'map', line, entries: [{key, line, value: node}]} | {type: 'list', line, items: [node]}
//      | {type: 'text', line, text, isFolded, isExact}
//   text      with a line break wherever the file has one. isFolded: YAML makes spaces of them. isExact:
//             the first line of text is `line`, and each break is one line more
// valueOf(node, key) -> the node below this key of a map, or undefined
// plainOf(node, onText?) -> the same as objects without a prototype, arrays and strings. onText(text, line)
import { ODD_BREAK, withBreaks } from '../yaml-toml.mjs'

const MAX_DEPTH = 40
const MAX_GAPS = 500

export const valueOf = (node, key) => (node?.type === 'map' ? node.entries.find(e => e.key === key)?.value : undefined)

export function plainOf(node, onText = () => {}) {
  if (!node) return ''
  if (node.type === 'list') return node.items.map(item => plainOf(item, onText))
  if (node.type === 'text') {
    const text = node.isFolded ? node.text.replaceAll('\n', ' ') : node.text
    onText(text, node.line)
    return text
  }
  const out = Object.create(null)
  for (const { key, value } of node.entries) out[key] = plainOf(value, onText)
  return out
}

const isItem = text => text === '-' || /^-[ \t]/.test(text)

// The place of the quote that ends a text, on this line, or -1.
function closing(line, from, quote) {
  for (let i = from; i < line.length; i++) {
    if (quote === '"' && line[i] === '\\') i++
    else if (line[i] === quote) {
      if (quote === "'" && line[i + 1] === "'") i++
      else return i
    }
  }
  return -1
}

function withoutComment(text) {
  const at = text.search(/[ \t]#/)
  return at === -1 ? text : text.slice(0, at).trimEnd()
}

export function readYaml(text) {
  const lines = withBreaks(text.replace(/^\ufeff/, '')).split('\n'), gaps = [], path = []
  let at = 0, depth = 0, isBegun = false
  const odd = lines.findIndex(line => line.includes(ODD_BREAK))
  if (odd !== -1) gaps.push({ line: odd + 1, what: ODD_LINE_END, path: [] })
  const add = what => gaps.push({ line: Math.min(at + 1, lines.length), what, path: [...path] })
  const gap = what => {
    if (gaps.length === MAX_GAPS) gaps.push({ line: at + 1, what: 'more of them than the scan lists', path: [] })
    if (gaps.length < MAX_GAPS || !path.length) add(what)
  }
  const stop = what => { add(what); throw STOP }
  const textNode = (value, line, more) => ({ type: 'text', line, text: value, isFolded: false, isExact: true, ...more })

  function unquoted(inner, quote) {
    if (quote === "'") return inner.replaceAll("''", "'")
    if (/\\[^"\\/nrt \n]/.test(inner)) gap('an escaped character')
    return inner.replace(/\\([^])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c)
  }

  // The next line that is neither empty nor a comment.
  function peek() {
    for (; at < lines.length; at++) {
      const line = lines[at], indent = line.search(/[^ ]/)
      if (indent === -1 || line[indent] === '#') continue
      const rest = line.slice(indent).trimEnd()
      if (line[indent] === '\t') {
        if (/^(?:#|$)/.test(rest.trimStart())) continue
        stop('a tab in front of a line')
      }
      if (isBegun && indent === 0 && /^(?:---|\.\.\.)(?:[ \t]|$)/.test(rest)) stop('more than one document')
      return { indent, text: rest }
    }
    return null
  }

  function keyOf(line) {
    if (line[0] === '"' || line[0] === "'") {
      const end = closing(line, 1, line[0]), after = end === -1 ? '' : line.slice(end + 1).trimStart()
      return /^:(?:[ \t]|$)/.test(after) ? { key: unquoted(line.slice(1, end), line[0]), rest: after.slice(1) } : null
    }
    if (/^\?(?:[ \t]|$)/.test(line)) stop('a key on a line of its own')
    if (/^[[{|>&*!%@`#]/.test(line)) return null
    const end = line.search(/:(?:[ \t]|$)/), comment = line.search(/[ \t]#/)
    return end < 1 || (comment !== -1 && comment < end) ? null : { key: line.slice(0, end).trimEnd(), rest: line.slice(end + 1) }
  }

  function node(parent) {
    if (++depth > MAX_DEPTH) stop('very deep nesting')
    const next = peek()
    const made = isItem(next.text) ? list(next.indent) : keyOf(next.text) ? map(next.indent) : value(next.text, parent)
    depth--
    return made
  }

  function map(indent) {
    const out = { type: 'map', line: at + 1, entries: [] }
    for (let next = peek(); next && next.indent >= indent; next = peek()) {
      const found = next.indent === indent && !isItem(next.text) ? keyOf(next.text) : null
      if (!found) stop('a line that does not fit in')
      if (found.key === '<<') gap('a merge key')
      path.push(found.key)
      out.entries.push({ key: found.key, line: at + 1, value: value(found.rest, indent, true) })
      path.pop()
    }
    return out
  }

  function list(indent) {
    const out = { type: 'list', line: at + 1, items: [] }
    for (let next = peek(); next && next.indent >= indent; next = peek()) {
      if (next.indent > indent) stop('a line that does not fit in')
      if (!isItem(next.text)) break // the next key of the map around it
      const rest = next.text.slice(1), space = rest.search(/[^ ]/), inner = space === -1 ? '' : rest.slice(space)
      if (inner !== '' && (isItem(inner) || keyOf(inner))) {
        lines[at] = ' '.repeat(indent + 1 + space) + inner
        out.items.push(node(indent))
      } else out.items.push(value(rest, indent))
    }
    return out
  }

  // What stands behind a key or a dash. parent: how far the line of that key or dash is indented.
  function value(rest, parent, isInMap = false) {
    const line = at + 1
    let own = rest.trim()
    if (/^ *\t/.test(rest) && own !== '' && own[0] !== '#') gap('a tab in front of a value')
    while (/^[&!]/.test(own)) {
      gap(own[0] === '&' ? 'an anchor' : 'a tag')
      const end = own.search(/[ \t]/)
      own = end === -1 ? '' : own.slice(end).trimStart()
    }
    if (own === '' || own[0] === '#') {
      at++
      const next = peek()
      return next && (next.indent > parent || (isInMap && next.indent === parent && isItem(next.text))) ? node(parent) : textNode('', line)
    }
    if (own[0] === '|' || own[0] === '>') return block(own, parent)
    if (own[0] === '[' || own[0] === '{') return flow(own)
    if (own[0] === '"' || own[0] === "'") return quoted(own)
    if (own[0] === '*') { gap('an alias'); at++; return textNode('', line) }
    if (/^[%@`]/.test(own)) stop('a line that does not fit in')
    return plain(own, parent)
  }

  function plain(own, parent) {
    const line = at + 1, parts = [withoutComment(own)]
    let isOver = parts[0] !== own
    at++
    for (; !isOver && at < lines.length; at++) {
      const more = lines[at].trim()
      if (more !== '' && (lines[at].search(/[^ ]/) <= parent || more[0] === '#')) break
      parts.push(withoutComment(more))
      isOver = parts.at(-1) !== more
    }
    return textNode(parts.join('\n').trimEnd(), line, { isFolded: true })
  }

  function block(header, parent) {
    const [, before, after] = header.match(/^[|>](?:([1-9])[+-]?|[+-]([1-9])?)?(?:[ \t]+#.*)?$/) ?? stop('a block with an unknown beginning')
    const parts = [], digit = before ?? after
    let indent = digit ? Math.max(parent, 0) + Number(digit) : 0
    at++
    const line = at + 1
    for (; at < lines.length; at++) {
      if (lines[at].trim() === '') { parts.push(''); continue }
      const own = lines[at].search(/[^ ]/)
      indent ||= Math.max(own, parent + 1)
      if (own < indent) break
      parts.push(lines[at].slice(indent))
    }
    return textNode(parts.join('\n').trimEnd(), line, { isFolded: header[0] === '>' })
  }

  function endOfLine(rest) {
    const own = rest.trim()
    if (own !== '' && own[0] !== '#') stop('text behind a value')
    at++
  }

  function quoted(own) {
    const line = at + 1, quote = own[0], parts = []
    let text = own, from = 1, end
    while ((end = closing(text, from, quote)) === -1) {
      parts.push(text.slice(from))
      if (++at >= lines.length) stop('an open quote')
      text = lines[at].trim()
      from = 0
    }
    parts.push(text.slice(from, end))
    endOfLine(text.slice(end + 1))
    return textNode(unquoted(parts.join('\n'), quote), line, { isFolded: parts.length > 1, isExact: quote === "'" })
  }

  // One `key: value` in braces, or null when it is anything else than two plain or quoted texts.
  function pairOf(word) {
    const found = /^[?-](?:\s|$)/.test(word) ? null : keyOf(word), text = found?.rest.trim()
    if (!found || found.key === '<<' || /^(?:[&*!|>%@`#]|[?-](?:\s|$))/.test(text)) return null
    const quote = /^["']/.exec(text)?.[0]
    if (quote ? closing(text, 1, quote) !== text.length - 1 : /:(?:\s|$)/.test(text)) return null
    return { key: found.key, line: at + 1, value: textNode(quote ? unquoted(text.slice(1, -1), quote) : text, at + 1, { isExact: quote !== '"' }) }
  }

  // [a, 'b'], and {a: b} on one line. Of other braces and of lists in a list only the end is found.
  function flow(own) {
    const line = at + 1, items = [], pairs = [], isMap = own[0] === '{'
    let text = own, open = 0, item = '', isBlank = true, isKnown = true, i = 0
    const take = () => {
      const word = item.trim()
      item = ''
      isBlank = true
      if (isMap) { pairs.push(word); return }
      if (/^[&*!]/.test(word)) gap(word[0] === '*' ? 'an alias' : word[0] === '&' ? 'an anchor' : 'a tag')
      if (/^[^"'].*:(?:\s|$)/.test(word)) isKnown = false
      if (word !== '') items.push(textNode(/^["']/.test(word) ? unquoted(word.slice(1, -1), word[0]) : word, at + 1))
    }
    for (;;) {
      if (i >= text.length || (text[i] === '#' && (i === 0 || /[ \t]/.test(text[i - 1])))) {
        if (++at >= lines.length) stop('an open bracket')
        text = lines[at].trim()
        i = 0
        item += ' '
        continue
      }
      const c = text[i]
      if ((c === '"' || c === "'") && isBlank) {
        const end = closing(text, i + 1, c)
        if (end === -1) stop('an open quote')
        item += text.slice(i, end + 1)
        i = end
        isBlank = false
      } else if (c === '[' || c === '{') {
        if (open++) isKnown = false
      } else if (c === ']' || c === '}') {
        if (--open === 0) break
      } else if (c === ',' && open === 1) take()
      else {
        item += c
        if (c !== ' ' && c !== '\t') isBlank = false
        if (c === ':' && /^[ \t]?$/.test(text[i + 1] ?? '')) isBlank = true // a quote after it begins a value
      }
      i++
    }
    if (isKnown) take()
    if (isMap && pairs.at(-1) === '') pairs.pop() // {}, or a comma at the end
    const entries = isMap && isKnown && at + 1 === line ? pairs.map(pairOf) : []
    const isRead = isMap ? isKnown && entries.length === pairs.length && !entries.includes(null) : isKnown
    if (!isRead) gap('braces')
    endOfLine(text.slice(i + 1))
    return isMap ? { type: 'map', line, entries: isRead ? entries : [] } : { type: 'list', line, items }
  }

  try {
    const first = peek()
    if (first?.text[0] === '%') stop('a directive')
    if (first && withoutComment(first.text) === '---') at++
    isBegun = true
    const root = peek() ? node(-1) : null
    if (peek()) stop('a line that does not fit in')
    return { root, gaps }
  } catch (e) {
    if (e !== STOP) throw e
    return { root: null, gaps }
  }
}
const STOP = Symbol('stop')
export const ODD_LINE_END = 'a sign that ends a line only for some readers'
