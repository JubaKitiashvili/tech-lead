// scripts/lib/doctor/checks/repo-download.mjs
// Does a command line download a program and run it at once? The rule: what is downloaded and reaches a shell or an
// interpreter counts. The only excuses are in isData. Pure.
//
// downloadsAndRuns(command, budget?) -> boolean: curl or wget, whose output a shell or an interpreter takes as its
//   program. true also for the command at which the budget ran out; after that nothing more is read, and it is false
// newBudget() -> {left}, for all commands of a check together. addTo(budget, text): what this file brings with it
// isSpent(budget) -> true when a command was not read to its end since the last addTo
// fetches(command) -> boolean: it has curl or wget in it
//
// What bounds the time. The commands inside brackets and quotes are read again with each one around them, so the same
// characters are read many times. Each loop here takes from the budget what it reads, through take(), and take() ends
// everything when nothing is left. No pattern goes over the same characters again and again.
import path from 'node:path'

const FETCHES = /(?:^|[^\w.-])(?:curl|wget)(?![\w-]|\.\w)/
const FETCHED = '\\s{0,20}(?:sudo\\s{1,20})?(?:[\\w./~-]{0,100}/)?(?:curl|wget)(?![\\w-]|\\.\\w)'
const FETCHED_TEXT = new RegExp(`(?:^|[;&|\\n])\\s{0,20}(?:\\$\\(|\`)${FETCHED}`), FETCHED_FILE = new RegExp(`^<\\(${FETCHED}`)
const FETCHED_INPUT = new RegExp(`<\\s{1,20}<\\(${FETCHED}|<<<\\s{0,20}(?:\\$\\(|\`)${FETCHED}`)
const MARK = '\\\\{0,15}["\'`]' // a quote. One behind backslashes is another one: it belongs to a command inside a text
const PARTS = new RegExp(`${MARK}|\\\\[^]|[()]|&&|\\|\\||\\|&?|[;\\n]`, 'g')
const MAX_INSIDE = 50 // quotes and brackets around a command
const MAX_COMMAND = 4000 // characters

const PER_CHARACTER = 60 // ordinary commands, also with quotes in brackets in quotes, take 5 to 35
const PER_WORD = 10 // the names it is compared with
const AT_FIRST = 200000 // once, for short files with something unusual
const SPENT = Symbol('spent')

export const newBudget = () => ({ left: AT_FIRST, isSpent: false })
export function addTo(budget, text) {
  budget.left = Math.max(budget.left, 0) + text.length * PER_CHARACTER
  budget.isSpent = false
}
export const isSpent = budget => budget.isSpent
function take(budget, characters) {
  budget.left -= characters + 1
  if (budget.left > 0) return
  budget.isSpent = true
  throw SPENT
}

export const fetches = command => FETCHES.test(command)

export function downloadsAndRuns(command, budget) {
  if (!budget) addTo(budget = newBudget(), command)
  if (budget.isSpent || !fetches(command)) return false
  try { return anyRuns(command, budget) } catch (e) {
    if (e !== SPENT) throw e
    return true
  }
}

function anyRuns(command, budget) {
  take(budget, 4 * command.length) // the looks at the whole of it, here and in fetches
  const text = command.replace(/\\\r?\n/g, ' '), around = []
  let start = 0, hasFetched = false
  if (runsDownload(text, 0, around, false, budget)) return true
  for (const { 0: part, index } of text.matchAll(PARTS)) {
    take(budget, around.length)
    const next = index + part.length
    let isPiped = false
    if (part === ')') { if (around.at(-1) === '(') around.pop(); continue }
    if (/["'`]$/.test(part) || part === '(') {
      const open = part === '(' ? -1 : closes(part, around)
      if (open !== -1) { around.length = open; continue }
      const isText = part === '(' && around.length > 0 && around.at(-1) !== '(' && !/[$<]/.test(text[index - 1])
      if (isText || around.length >= MAX_INSIDE) continue
      around.push(part)
    } else if (part[0] === '\\') continue
    else {
      hasFetched ||= fetches(text.slice(start, index))
      start = next
      isPiped = part === '|' || part === '|&'
      if (!isPiped) hasFetched = false
    }
    if (runsDownload(text, next, around, isPiped && hasFetched, budget)) return true
  }
  return false
}

// The place in around of the quote that this one closes, or -1. In "$(a "b")" the inner ones begin anew.
function closes(mark, around) {
  const at = around.lastIndexOf(mark)
  return mark.endsWith('"') && at < around.lastIndexOf('(') ? -1 : at
}

// Does the command that begins here run what is downloaded: from its input, or as its text or file?
function runsDownload(text, from, around, isPiped, budget) {
  const { words, isCut } = wordsFrom(text, from, around, budget), whole = words.join(' '), firstEval = words.findIndex(word => nameOf(word) === 'eval')
  take(budget, 3 * whole.length) // joined twice and looked at
  const isFed = FETCHED_INPUT.test(whole), first = isPiped ? programAt(words, budget) : -1
  // The text of an eval is all that follows. It is joined for the first one; for the next ones only its beginning is new.
  const rest = firstEval === -1 ? '' : words.slice(firstEval + 1).join(' ')
  for (let at = 0; at < words.length; at++) {
    const program = nameOf(words[at]) === 'eval' ? { isShell: true, text: at === firstEval ? rest : words[at + 1] } : programOf(words, at, budget)
    take(budget, PER_WORD + words[at].length + (program?.text ?? program?.file ?? '').length)
    if (!program) continue
    if (FETCHED_TEXT.test(program.text ?? '') || FETCHED_FILE.test(program.file ?? '')) return true
    if ((isFed || at === first) && !isData(program, isCut, budget)) return true
  }
  return false
}

const here = re => (text, at) => { re.lastIndex = at; return re.exec(text)?.[0] }
const markAt = here(new RegExp(MARK, 'y')), spaceAt = here(/[ \t]{1,500}/y)
// Characters without a meaning of their own: in a quote, in brackets, elsewhere.
const plainAt = { quote: here(/[^\\"'`]{1,500}/y), brackets: here(/[^\\"'`()]{1,500}/y), open: here(/[^\\"'`()\s;|&#]{1,500}/y) }

// The words of one command, without their quotes. It ends at a separator, or where what stands around it ends.
function wordsFrom(text, from, around, budget) {
  const words = [], end = Math.min(text.length, from + MAX_COMMAND)
  let word = null, quote = null, depth = 0, at = from
  const put = more => { word = (word ?? '') + more }
  const close = () => { if (word !== null) words.push(word); word = null }
  for (; at < end; at++) {
    const plain = plainAt[quote !== null ? 'quote' : depth ? 'brackets' : 'open'](text, at), space = plain || quote !== null || depth ? undefined : spaceAt(text, at)
    if (plain || space) {
      const own = (plain ?? space).slice(0, end - at)
      take(budget, own.length)
      if (plain) put(own)
      else close()
      at += own.length - 1
      continue
    }
    const c = text[at], found = /["'`\\]/.test(c) ? markAt(text, at) : undefined
    take(budget, found ? around.length : 0)
    if (found) {
      if (closes(found, around) !== -1) break
      put(found.endsWith('`') ? '`' : quote === null || quote === found ? '' : found)
      quote = quote === null ? found : quote === found ? null : quote
      at += found.length - 1
    } else if (quote !== null) put(c)
    else if (c === '\\') put(text[++at] ?? '')
    else if (c === '(') { if (word !== null || words.length) { depth++; put(c) } }
    else if (c === ')') { if (!depth) break; depth--; put(c) }
    else if (depth) put(c)
    else if (/[\n;|]/.test(c) || (c === '&' && !/[<>]/.test(text[at - 1] ?? '') && text[at + 1] !== '>') || (c === '#' && word === null)) break
    else if (/\s/.test(c)) close()
    else put(c)
  }
  close()
  return { words, isCut: quote !== null || (at >= end && end < text.length) }
}

// Words in front of a command, and their options that take the next word.
const NOTHING = /^(?:\{|!|if|then|else|elif|do|while|until)$/
const WRAPPERS = {
  sudo: /^-(?:[ABbEeHiKknPSsVv]*[CDghpRrTtUu]|-(?:user|group|host|prompt|chdir|chroot|role|type|other-user|close-from|command-timeout))$/, exec: /^-[cl]*a$/, env: /^-(?:[CPu]|-(?:unset|chdir))$/, command: null, nohup: null, xargs: /^-[0rtpx]*[adEILnPRSs]$/, time: /^-[fo]$/,
  timeout: /^-(?:[ks]|-(?:signal|kill-after))$/, nice: /^-(?:n|-adjustment)$/, stdbuf: /^-(?:[ioe]|-(?:input|output|error))$/,
}
const nameOf = word => word?.slice(word.lastIndexOf('/') + 1) ?? ''

function programAt(words, budget) {
  let at = 0
  for (let options; at < words.length; at++) {
    const word = words[at], name = nameOf(word)
    take(budget, word.length)
    if (Object.hasOwn(WRAPPERS, name)) options = WRAPPERS[name]
    else if (options?.test(word)) at++
    else if (!word.startsWith('-') && !/^\w+=/.test(word) && !NOTHING.test(word) && !/^[\d.]+[smhd]?$/.test(word)) break
  }
  return at
}

// code: the program is what this option brings with it, or the next word. value: the next word belongs to the option.
const NEVER = /(?!)/
const SHELL = { isShell: true, code: /^-(?=[A-Za-z]*c)[A-Za-z]+()$/, value: /^(?:[-+][A-Za-z]*[oO]|--(?:rcfile|init-file))$/ }
const INTERPRETERS = [
  [/^(?:(?:ba|z|da|k|fi)?sh|\$\{?SHELL\}?)$/, SHELL], [/^(?:source|\.)$/, { isShell: true, code: NEVER, value: NEVER }],
  [/^python[\d.]*$/, { code: /^-[A-Za-z]*?[cm]([^]*)$/, module: /^-[ABbdEIiOPqSsuvx]*m/, value: /^-[A-Za-z]*[WX]$/ }],
  [/^(?:node|bun|deno)$/, { code: /^(?:-p?e|-p|--(?:eval|print))(?:=([^]*))?$/, value: /^(?:-[rC]|--(?:require|import|loader|experimental-loader|input-type|conditions|env-file))$/ }],
  [/^ruby$/, { code: /^-(?![CEIKrTWx])\w*?e([^]*)$/, value: /^-[CEIr]$/ }], [/^perl$/, { code: /^-(?![CDIMmx])\w*?[eE]([^]*)$/, value: /^-I$/ }],
  [/^php$/, { code: /^-[BEFRfr]([^]*)$/, value: /^-[cd]$/ }], [/^osascript$/, { code: /^-e([^]*)$/, value: /^-[ls]$/ }],
]
const INPUT = /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/

// What the interpreter at this place runs: {text}, {file}, or neither: its input. null when none stands there.
function programOf(words, at, budget) {
  const name = nameOf(words[at]), own = INTERPRETERS.find(([re]) => re.test(name))?.[1]
  if (!own) return null
  for (let i = at + 1; i < words.length; i++) {
    const word = words[i], code = own.code.exec(word)
    take(budget, word.length)
    if (code) {
      let next = i + 1
      while (!code[1] && next < words.length && /^[-+]/.test(words[next])) { take(budget, 0); next++ }
      return { isShell: own.isShell, isModule: own.module?.test(word), text: code[1] || words[next] }
    }
    if (INPUT.test(word) || (own.isShell && /^-[A-Za-z]*s/.test(word))) return {}
    if (/^(?:\d*|&)[<>](?!\()/.test(word)) { if (/^[\d&]*[<>]+$/.test(word)) i++ } // where its input or output goes, no argument
    else if (own.value.test(word)) i++
    else if (!/^[-+]/.test(word) && !(word === 'run' && /^(?:bun|deno)$/.test(name))) return { file: word }
  }
  return {}
}

// The excuses, a closed list: a script file, also in a folder that a command names, a text that does not run its input, and modules that only convert.
const ONLY_VARIABLE = /^\$(?:\w+|\{[^}]*\}|[@*])$/
// A command inside brackets has the same input: it could read the download, and then the server names the folder. So
// only these are excused, which name a folder and read nothing.
const NAMES_FOLDER = /^(?:CDPATH= +)?(?:git(?:\s+-C\s+(?:"[^"]*"|\S+))?\s+rev-parse|dirname|readlink|realpath|pwd|cd|npm\s+(?:root|prefix))(?![\w./=-])[^<>]*$/
const INNERMOST = /\$\(([^()`]*)\)|`([^()`\\]*)`/g
const TO_NOWHERE = /(?:\d|&)?>>?\s*(?:\/dev\/null|&\d)/g
const FOLDER = '\0' // stands for one that is excused
const IN_FOLDER = /\0\/[^()`*?[]*[^()`*?[/]$/ // $(dirname "$0")/a.sh
const LEADS_BACK = /(?:^|\/)(?:stdin|\d+)$/ // /dev/stdin, /dev/fd/0, /proc/self/fd/0, also when the command went to /dev
const UNCLEAR = /[{}]|(?:^|\/)(?:dev|proc|fd)\/[^/]*\$|\$[^/]*\/(?:dev|proc|fd)(?:\/|$)/ // once each ${name} is $name
const NAMES_INPUT = /(?:^|[\s"'=])\/+(?:\.{1,2}\/+)*(?:dev|proc)(?![\w.-])|(?<![\w.-])(?:stdin|fd)(?![\w.-])/
const TAKES_ONE = /^(?:dirname|readlink|realpath)\s/, WORD = /(?:"[^"]*"|'[^']*'|[^\s"'])+/g
const CONVERTS = /^(?:json|json\.tool|base64|gzip|zipfile|tarfile|quopri)$/
const RUNS_MORE = /\$\(|`|<\(|\{\}|\/dev\/stdin|\/dev\/fd\/0|(?:^|[^\w.-])(?:(?:ba|z|da|k|fi)?sh|\$\{?SHELL|python[\d.]*|node|bun|deno|ruby|perl|php|osascript|source|eval|\.)(?![\w./=-])/

const isExcused = command => NAMES_FOLDER.test(command) && !NAMES_INPUT.test(command)
  && (!TAKES_ONE.test(command) || command.match(WORD).slice(1).filter(word => !word.startsWith('-')).length < 2)

// A name that is no folder of its own, and no way back to the input.
function isScript(file, budget) {
  let rest = file, before, isFolder = true
  const reduced = (_, inside, quoted) => {
    isFolder &&= (inside ?? quoted).replace(TO_NOWHERE, '').split(/&&|\|\||[;&|\n]/).every(command => isExcused(command.trim()))
    return FOLDER
  }
  do {
    take(budget, 8 * rest.length)
    before = rest
    rest = rest.replace(INNERMOST, reduced)
  } while (isFolder && rest !== before)
  const level = path.posix.normalize(rest)
  if (!isFolder || LEADS_BACK.test(level)) return false
  return !/[\0`]|\$\(/.test(level) || (IN_FOLDER.test(level) && !UNCLEAR.test(level.replace(/\$\{(\w+)\}/g, '$$$1')))
}

function isData({ text, file, isShell, isModule }, isCut, budget) {
  if (file !== undefined) return !ONLY_VARIABLE.test(file) && !/<\(|\{\}/.test(file) && isScript(file, budget)
  if (!text || ONLY_VARIABLE.test(text)) return false
  if (isModule) return CONVERTS.test(text)
  return isShell ? !isCut && !RUNS_MORE.test(text) : !/^\s*(?:\$\(|`|\{\}$)|(?<![.\w])(?:eval|exec)\b/.test(text)
}
