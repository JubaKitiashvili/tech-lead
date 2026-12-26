// scripts/lib/doctor/checks/repo-tables.mjs
// The check `supabase-rls`: tables that the migrations of a Supabase project make in the schema `public`, where
// anybody with the public key can ask for them, and for which no migration switches row-level security on. The
// database itself is not asked, and the text says so.
//
// supabaseRls: Check. One target and at most one finding for each folder supabase/migrations
// readTables(files) -> {open, unsure, gaps}: files: [{path, text}] in the order in which they are applied. Pure.
//   open    ["table"]: tables in public whose row-level security is off after the last file
//   unsure  [{path, line}]: commands that are put together only when they run, about row-level security
//   gaps    [{path, line, what}]: files with a form that the reader does not know
import { finding } from '../finding.mjs'
import { pause, SECURITY, shownName } from './config-common.mjs'
import { eachText, fileTarget, gapsTold, hereHash, proof, someOf, trackedFiles } from './repo-common.mjs'
import { count, fileNamed } from './work-common.mjs'

// Supabase applies only files named <timestamp>_name.sql and skips the others.
const FILE = /(?:^|\/)supabase\/migrations\/[^/]+$/i, APPLIED = /\/\d+_[^/]*\.sql$/
const isMigration = file => FILE.test(file) && APPLIED.test(file)
const MAX_NAMED = 5

export const supabaseRls = {
  ...SECURITY, id: 'supabase-rls',
  async run(ctx) {
    const { files, gaps, isWhole } = await trackedFiles(ctx, { isWanted: isMigration, isFolder: file => /(?:^|\/)supabase(?:\/migrations)?$/i.test(file) })
    const folderOf = file => file.slice(0, file.lastIndexOf('/')), folders = new Map()
    for (const { path } of [...files, ...gaps.filter(gap => isMigration(gap.path))]) folders.set(folderOf(path), tables())
    await eachText(ctx, files, async (file, text) => {
      await pause(ctx)
      folders.get(folderOf(file.path)).take(file.path, text)
    }, gaps)

    const done = [], notChecked = []
    for (const [folder, { result }] of folders) {
      const { open, unsure, isUnsure, gaps: own } = result()
      gaps.push(...own.map(({ path, line, what }) => ({ path, line, why: `it has a form that the scan does not know, ${what}` })))
      const isRead = !gaps.some(gap => folderOf(gap.path) === folder), target = fileTarget(ctx, 'migrations', folder)
      if (isRead && isUnsure) notChecked.push(cannotTell(folder, open, unsure))
      if (isRead && !isUnsure) done.push({ target, findings: open.length ? [found(ctx, folder, target, open)] : [] })
    }
    const targets = [...folders.keys()].map(folder => fileTarget(ctx, 'migrations', folder))
    return { done, targets: isWhole ? targets : null, notChecked: [...gapsTold(gaps, 'Row-level security in the migrations'), ...notChecked] }
  },
}

const shown = names => someOf(names, name => (shownName(name) ? `'${shownName(name)}'` : 'one whose name is not shown'), MAX_NAMED)

const found = (ctx, folder, target, open) => finding({
  check: 'supabase-rls', group: 'security', rule: 'no-row-level-security', path: folder, target, count: open.length, evidence: proof(ctx, open.map(name => hereHash(ctx, 'table', name))),
  cls: 'important', fix: 'table-security',
  text: `${count(open.length, 'table')} without row-level security, from the files, not confirmed on the database: ${shown(open)}`,
})

const cannotTell = (folder, open, unsure) => ({
  reason: 'not-certain', kind: 'needs-you',
  text: `The files in ${fileNamed(folder)} cannot tell whether all tables have row-level security${open.length ? ` (${count(open.length, 'table')} without a plain command for it)` : ''}: a command that is put together only when it runs decides, in ${someOf(unsure, ({ path, line }) => `${fileNamed(path)}, line ${line}`)}; ask the database`,
})

export function readTables(files) {
  const all = tables()
  for (const { path, text } of files) all.take(path, text)
  const { open, unsure, gaps } = all.result()
  return { open, unsure, gaps }
}

// ---------------------------------------------------------------- the state of the tables

const isWord = (token, ...words) => token?.type === 'word' && words.includes(token.text)
const isSign = (token, sign) => token?.type === 'sign' && token.text === sign
const areWords = (tokens, at, ...words) => words.every((word, i) => isWord(tokens[at + i], word))
const NAMES_IT = /\brow\s+level\s+security\b/i

function tables() {
  const states = new Map(), unsure = [], gaps = [] // states: key -> {schema, name, isOn}
  let mayBeOff = false

  return {
    take(path, text) {
      let schema = 'public'
      try {
        for (const tokens of statementsOf(text)) schema = statement(tokens, schema, line => unsure.push({ path, line })) ?? schema
      } catch (e) {
        if (!e?.isSql) throw e
        gaps.push({ path, line: e.line, what: e.message })
      }
    },
    result() {
      const open = [...states.values()].filter(t => t.schema === 'public' && !t.isOn).map(t => t.name).sort()
      return { open, unsure, gaps, isUnsure: unsure.length > 0 && (open.length > 0 || mayBeOff) }
    },
  }

  // Gives the schema for names without one, when the statement sets it.
  function statement(tokens, schema, doubt) {
    const first = tokens[0]
    const nameAt = at => {
      const parts = []
      for (;; at += 2) {
        if (!['word', 'name'].includes(tokens[at]?.type)) return null
        parts.push(tokens[at].text)
        if (!isSign(tokens[at + 1], '.')) break
      }
      const [name, own = schema] = parts.reverse()
      return { schema: own, name, key: JSON.stringify([own, name]), next: at + 1 }
    }
    const afterIfExists = at => at + (areWords(tokens, at, 'if', 'exists') ? 2 : 0)

    if (isWord(first, 'do')) {
      const body = bodyOf(tokens), makesTables = /\bcreate\s+(?:unlogged\s+)?table\b/i.test(body)
      if (NAMES_IT.test(body) || makesTables) doubt(first.line)
      if (makesTables || (NAMES_IT.test(body) && /\bdisable\b/i.test(body))) mayBeOff = true
    } else if (isWord(first, 'create')) {
      const at = areWords(tokens, 1, 'or', 'replace') ? 3 : 1
      if (isWord(tokens[at], 'function', 'procedure')) {
        const body = bodyOf(tokens)
        if (NAMES_IT.test(body) && /\bexecute\b/i.test(body)) {
          doubt(first.line)
          if (/\bdisable\b/i.test(body)) mayBeOff = true
        }
      } else create(tokens, nameAt, at)
    } else if (areWords(tokens, 0, 'alter', 'table')) alter(tokens, nameAt, afterIfExists(2))
    else if (isWord(first, 'drop') && isWord(tokens[1], 'table', 'schema')) {
      const gone = new Set()
      for (let at = afterIfExists(2); ;) {
        const dropped = nameAt(at)
        if (!dropped) break
        if (isWord(tokens[1], 'table')) states.delete(dropped.key)
        else gone.add(dropped.name)
        if (!isSign(tokens[dropped.next], ',')) break
        at = dropped.next + 1
      }
      if (gone.size) for (const [key, t] of states) if (gone.has(t.schema)) states.delete(key)
    } else if (isWord(first, 'select', 'with')) selectInto(tokens, nameAt)
    else if (isWord(first, 'set')) {
      const at = isWord(tokens[1], 'session', 'local') ? 2 : 1
      if (!isWord(tokens[at], 'search_path')) return undefined
      const own = tokens.slice(at + 2).find(t => t.type !== 'sign' && t.text !== '$user')
      return !own || own.text === '' || isWord(own, 'default') ? 'public' : own.text
    } else if (isWord(first, 'reset')) return 'public'
    else if (isWord(first, 'copy') && tokens.some((t, i) => isWord(t, 'from') && isWord(tokens[i + 1], 'stdin'))) fail('data between the commands', first.line)
    return undefined
  }

  function create(tokens, nameAt, from) {
    let at = from
    while (isWord(tokens[at], 'global', 'local', 'unlogged')) at++
    if (!isWord(tokens[at], 'table')) return // of a temporary one too
    const mayExist = areWords(tokens, at + 1, 'if', 'not', 'exists'), table = nameAt(at + (mayExist ? 4 : 1))
    if (!table) fail('a table without a name', tokens[0].line)
    if (!mayExist || !states.has(table.key)) states.set(table.key, { ...table, isOn: false })
  }

  // select ... into new_table from ...
  function selectInto(tokens, nameAt) {
    let depth = 0
    for (let i = 0; i < tokens.length; i++) {
      if (isSign(tokens[i], '(')) depth++
      else if (isSign(tokens[i], ')')) depth--
      else if (depth === 0 && isWord(tokens[i], 'into') && !isWord(tokens[i - 1], 'insert', 'merge')) {
        let at = i + 1
        if (isWord(tokens[at], 'temp', 'temporary')) return
        while (isWord(tokens[at], 'unlogged', 'table')) at++
        const table = nameAt(at)
        if (table) states.set(table.key, { ...table, isOn: false })
        return
      }
    }
  }

  function alter(tokens, nameAt, from) {
    let table = nameAt(isWord(tokens[from], 'only') ? from + 1 : from)
    if (!table) return
    const rename = to => {
      const was = states.get(table.key)
      states.delete(table.key)
      table = { ...table, ...to, key: JSON.stringify([to.schema ?? table.schema, to.name ?? table.name]) }
      if (was) states.set(table.key, { ...table, isOn: was.isOn })
    }
    let depth = 0
    for (let at = table.next, isStart = true; at < tokens.length; at++) {
      if (isStart && isSign(tokens[at], '*')) continue
      if (isStart && isWord(tokens[at], 'enable', 'disable') && areWords(tokens, at + 1, 'row', 'level', 'security')) states.set(table.key, { ...table, isOn: tokens[at].text === 'enable' })
      else if (isStart && areWords(tokens, at, 'rename', 'to') && tokens[at + 2]) rename({ name: tokens[at + 2].text })
      else if (isStart && areWords(tokens, at, 'set', 'schema') && tokens[at + 2]) rename({ schema: tokens[at + 2].text })
      if (isSign(tokens[at], '(')) depth++
      else if (isSign(tokens[at], ')')) depth--
      isStart = depth === 0 && isSign(tokens[at], ',')
    }
  }
}

// The code in a do block or a function: its strings stay, because a command is made of them; its comments go.
function bodyOf(tokens) {
  return tokens.filter(t => t.type === 'string').map(({ text }) => {
    try { return [...tokensOf(text)].map(t => t.text).join(' ') } catch (e) {
      if (!e?.isSql) throw e
      return text
    }
  }).join(' ')
}

// ---------------------------------------------------------------- SQL

function fail(what, line) { throw Object.assign(new Error(what), { isSql: true, line }) }

function* statementsOf(text) {
  let tokens = []
  for (const token of tokensOf(text)) {
    if (token.type === 'sign' && token.text === ';') {
      if (tokens.length) yield tokens
      tokens = []
    } else tokens.push(token)
  }
  if (tokens.length) yield tokens
}

// {type: 'word'|'name'|'string'|'sign', text, line}. A word is in lower case, a name stood in double quotes.
// Comments are left out. Reads forward only.
function* tokensOf(text) {
  let at = 0, line = 1, nextBreak = text.indexOf('\n'), isBegin = true
  const match = re => { re.lastIndex = at; return re.exec(text)?.[0] }
  const lines = to => { for (; nextBreak !== -1 && nextBreak < to; nextBreak = text.indexOf('\n', nextBreak + 1)) line++; at = to }
  // The end of what this quote begins. A doubled quote is one in the text.
  const closed = (quote, from, hasEscapes) => {
    const re = hasEscapes ? /['\\]/g : quote === '"' ? /"/g : /'/g
    re.lastIndex = from
    for (let m; (m = re.exec(text)); ) {
      if (m[0] !== '\\' && text[m.index + 1] !== quote) return m.index
      re.lastIndex = m.index + 2
    }
    return fail('an open quote', line)
  }
  while (at < text.length) {
    const c = text[at], from = line
    const space = match(/\s+/y)
    if (space) { lines(at + space.length); continue }
    if (text.startsWith('--', at)) { const end = text.indexOf('\n', at); at = end === -1 ? text.length : end; continue }
    if (text.startsWith('/*', at)) {
      const re = /\/\*|\*\//g
      let depth = 0, end = -1
      re.lastIndex = at
      for (let m; end === -1 && (m = re.exec(text)); ) {
        depth += m[0] === '/*' ? 1 : -1
        if (depth === 0) end = re.lastIndex
      }
      if (end === -1) fail('an open comment', line)
      lines(end)
      continue
    }
    if (c === '\\' && isBegin) { const end = text.indexOf('\n', at); at = end === -1 ? text.length : end; continue } // for psql
    isBegin = c === ';'
    if (c === "'" || c === '"') {
      const end = closed(c, at + 1)
      const token = { type: c === '"' ? 'name' : 'string', text: text.slice(at + 1, end).replaceAll(c + c, c), line: from }
      lines(end + 1)
      yield token
      continue
    }
    const tag = c === '$' ? match(/\$(?:[A-Za-z_\x80-\uffff][\w\x80-\uffff]*)?\$/y) : undefined
    if (tag) {
      const end = text.indexOf(tag, at + tag.length)
      if (end === -1) fail('an open quote', line)
      const token = { type: 'string', text: text.slice(at + tag.length, end), line: from }
      lines(end + tag.length)
      yield token
      continue
    }
    const word = match(/[A-Za-z_\x80-\uffff][\w$\x80-\uffff]*|\d[\w.]*/y)
    if (word && /^e$/i.test(word) && text[at + 1] === "'") {
      const end = closed("'", at + 2, true), token = { type: 'string', text: text.slice(at + 2, end), line: from }
      lines(end + 1)
      yield token
      continue
    }
    if (word && /^u$/i.test(word) && text.startsWith('&"', at + 1)) fail('a name with escapes', line)
    at += word?.length ?? 1
    yield { type: word ? 'word' : 'sign', text: word?.toLowerCase() ?? c, line: from }
  }
}
