// scripts/lib/doctor/gitleaks.mjs
// gitleaks as a filter: it gets texts on its stdin and answers with rule, line and value. It never sees the
// project, because it would obey a .gitleaksignore, a .gitleaks.toml, a comment and the settings of git there. It also
// gives up without a word on some input, so it is believed only when it has proved that it read everything.
//
// searchTexts(source, {run, processes, deadline, roots, endMs, generic}) -> Promise<{hits, healthy, finished}>
//   source     a sync or async iterable of {path, text}; more fields are the caller's. Its errors are passed on
//   run(args, {input, cwd, vars, timeoutMs}) -> what `tool` (exec.mjs) gives; vars: more variables for the child
//   processes  how many may run at once
//   deadline   milliseconds as Date.now() gives: after it nothing more is read, and gitleaks has endMs to answer
//   generic    also the rule generic-api-key, which takes any long value beside a word such as key or token
//   hits       [{source, rule, line, value, match, allowComment}], in order of line. A value is there once for each
//              place and rule that found it. source: what the source gave, without the text, one object for each
//              text. match: what the rule took, value included; value: the whole secret, also where the first group of a rule
//              is only a part; allowComment: gitleaks:allow is on one of its lines. Private keys are not among them: see private-keys.mjs
//   healthy    false when a process did not prove that it read everything. What it did say is in hits all the same
//   finished   false when the source was not read to its end
// gitleaksConfig({word, generic}) -> TOML: the rules of gitleaks, some changed, some added. word: the proof of life
// OWN_FORMAT   the rule of a hit in a format of TOKEN_FORMATS; what stands in front of it and behind it was not looked at
// OLDEST, isRecent(version) -> boolean: the first version of gitleaks that all of this was tried with
import { randomBytes } from 'node:crypto'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { withTempFolder } from './exec.mjs'
import { lineMap, lineTable, piecesOf } from './pieces.mjs'
import { TOKEN_FORMATS } from './secrets.mjs'

export const OLDEST = '8.30.1'
export function isRecent(version) {
  const parts = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/)?.slice(1).map(Number)
  if (!parts) return false
  const oldest = OLDEST.split('.').map(Number), i = parts.findIndex((n, k) => n !== oldest[k])
  return i === -1 || parts[i] > oldest[i]
}

const ARGS = ['stdin', '--ignore-gitleaks-allow', '-f', 'json', '-r', '-', '--no-banner', '--no-color', '-l', 'warn', '--exit-code', '9', '-i', '/var/empty']
// It takes input that looks like a PDF, an archive or a disk image for one, and looks for that as far as byte 32,774.
const HEAD = `${'#'.repeat(63)}\n`.repeat(520), HEAD_LINES = 522, FIRST_WORD = 521
const CHUNK = 64 * 1024
const TURN_MS = 20
const LATE = Symbol('late')

// ---------------------------------------------------------------- rules

// sourcegraph-access-token takes any 40 hex digits; private keys are ours.
const OFF = ['sourcegraph-access-token', 'private-key'], GENERIC = 'generic-api-key'
// They look only into files of a certain name, and stdin has none. The caller knows the name.
const NEED_A_PATH = ['kubernetes-secret-yaml', 'nuget-config-password']
// The same for these two, but they also take what generic-api-key takes, and gitleaks throws away a hit of that one when another
// rule has the value too, unless `generic` is in its id. In a file of another name nobody would have it any more. So they are
// ours, word for word those of 8.30.1.
const GENERIC_TOO = 'tl-generic-', OVER_GENERIC = {
  'freemius-secret-key': { regex: `(?i)["']secret_key["']\\s*=>\\s*["'](sk_[\\S]{29})["']`, words: ['secret_key'] },
  'hashicorp-tf-password': {
    regex: `(?i)[\\w.-]{0,50}?(?:administrator_login_password|password)(?:[ \\t\\w.-]{0,20})[\\s'"]{0,3}(?:=|>|:{1,3}=|\\|\\||:|=>|\\?=|,)[\\x60'"\\s=]{0,5}("[a-z0-9=_\\-]{8,20}")(?:[\\x60'"\\s;]|\\\\[nr]|$)`,
    words: ['administrator_login_password', 'password'], entropy: 2,
  },
}
// The first group of these is only a part, for some the same one in every token.
const IS_ALL = new Set(['jwt-base64', 'microsoft-teams-webhook'])
export const OWN_FORMAT = 'tl-provider-token'
// The words of a format: gitleaks tries a rule only on a text that holds one of them. Each way of the first choice in the
// prefix has its own; of what is left the longest literal part counts. A format without a prefix has to name its word.
const NO_PREFIX = { 'telegram-bot-token': [':aa'] }
const wordsOf = prefix => {
  const choice = prefix.match(/\(\?:([\w|-]+)\)(?!\?)/)
  if (choice) return choice[1].split('|').flatMap(way => wordsOf(prefix.replace(choice[0], way)))
  return [prefix.replace(/\(\?:[^)]*\)\??|(?:\[[^\]]*\]|\\d)(?:[?*+]|\{[\d,]+\})?/g, '\0').replace(/\\(.)/g, '$1').split('\0').sort((a, b) => b.length - a.length)[0].toLowerCase()]
}
// Its regular expressions repeat a thousand times at most and cannot look ahead.
const forGo = text => text.replace(/\{(\d+),\d{4,}\}/g, '{$1,}').replace(/\(\?![^)]*\)$/, '')

const rule = (id, regex, words, entropy) => `[[rules]]\nid = "${id}"\ndescription = "${id}"\nregex = '''${regex}'''\nkeywords = ${JSON.stringify(words)}\n${entropy ? `entropy = ${entropy}\n` : ''}`
// A group is the value of a hit. Without one that is all of the match, and gitleaks throws away a value that holds `false`
// or ends in `null`. Slashes can be escaped, as in JSON of PHP.
const ADDRESS = `:\\\\{0,8}/\\\\{0,8}/([^\\s:/@"'\\x60<>]{0,128}:[^\\s"'\\x60<>]{4,200}?@)[^\\s"'\\x60<>]{1,200}`
// Behind the name of a secret access key: an end of quotes and brackets, then a sign, a space, or a type and its sign.
const SPACE = `[ \\t"'\\x60\\\\\\])]{0,20}`, SIGN = `(?:=>|:-|:=|\\|\\|=|[:=,>]|[ \\t]|:?[ \\t]{0,4}(?:&(?:'[a-z]{1,20} )?)?[A-Za-z][\\w.<>\\[\\] |&]{0,40}=)`
const AWS = `(?i:(?:aws[_-]?)?secret[_-]?access[_-]?key)${SPACE}${SIGN}${SPACE}@?["]?([A-Za-z0-9/+=]{40,200})`
// The name of a variable in one entry and what it is set to in the next, on one line or two, or in two attributes. These words
// are in every name that secretName (secrets.mjs) takes for that of a secret.
const NAMED = `[\\w.-]{0,80}(?:secret|token|bearer|pw|pass|key|credential|auth)[\\w.-]{0,80}`, IS = `[ \\t]{0,8}[:=][ \\t]{0,8}`
const PAIR = `(?i:\\b(?:name|key)["']?${IS}(?:["']?${NAMED}["']?[ \\t]{0,8}(?:,|\\r?\\n)|["']${NAMED}["'][ \\t])\\s{0,80}["']?value["']?${IS})(?:"([^"\\n]{4,500})"|'([^'\\n]{4,500})'|([^\\s"',{}]{4,500}))`
// An app password of Google: 16 small letters behind a name for a password, shown in four groups. Behind the groups the value
// ends: words that go on are a sentence. A colon can have a type and its sign behind it, as in TypeScript.
const END = `[ \\t]{0,8}(?:["'\\x60\\\\,;)}<#\\r\\n]|$)`, TYPED = `(?:=>|:=|:[ \\t]{0,4}[A-Za-z]{1,20}[ \\t]{0,4}=|[:=>])`
const APP = `(?i:[\\w.-]{0,80}(?:pass|pwd)[\\w.-]{0,40})${SPACE}${TYPED}${SPACE}(?:([a-z]{16})(?:[ \\t]|${END})|([a-z]{4}(?: [a-z]{4}){3})${END})`

export const gitleaksConfig = ({ word, generic = false }) => [
  `[extend]\nuseDefault = true\ndisabledRules = ${JSON.stringify([...OFF, ...Object.keys(OVER_GENERIC), ...(generic ? [] : [GENERIC])])}\n`,
  ...NEED_A_PATH.map(id => `[[rules]]\nid = "${id}"\npath = '''.*'''\n`),
  ...Object.entries(OVER_GENERIC).map(([id, { regex, words, entropy }]) => rule(`${GENERIC_TOO}${id}`, regex, words, entropy)),
  // Every kind, also those that gitleaks knows: its own rules want a quote, a space or the end behind a value. Beginning with
  // the literal makes them cheap.
  ...TOKEN_FORMATS.map(({ kind, prefix, rest }, i) => rule(`${OWN_FORMAT}-${i}`, `${prefix}${forGo(rest)}`, prefix ? wordsOf(prefix) : NO_PREFIX[kind])),
  rule('tl-password-in-url', ADDRESS, ['://', ':\\']),
  rule('tl-aws-secret-key', AWS, ['secret_access_key', 'secretaccesskey', 'secret-access-key']),
  rule('tl-named-value', PAIR, ['value']),
  rule('tl-app-password', APP, ['pass', 'pwd']),
  rule('alive', word, [word]),
].join('')

// ---------------------------------------------------------------- processes

export async function searchTexts(source, { run, processes, deadline, roots, endMs = 2000, generic = false }) {
  const word = `alive${randomBytes(12).toString('hex')}`, vars = { GITLEAKS_CONFIG_TOML: gitleaksConfig({ word, generic }) }
  return withTempFolder(async cwd => {
    const workers = [], waiting = [], queue = []
    let isClosed = false, room = () => {}, stop = () => {}
    async function* feed(worker) {
      yield `${HEAD}${word}\n\n`
      for (;;) {
        while (!queue.length && !isClosed) await new Promise(resolve => { waiting.push(resolve) })
        if (worker.hasEnded) { waiting.shift()?.(); return } // its place in the queue is for another one
        const chunk = queue.shift()
        if (!chunk) break
        room()
        for (const { piece, from } of chunk.pieces) worker.map.add(piece, from)
        yield chunk.pieces.map(({ piece }) => piece.text).join('')
      }
      yield `${word}\n`
    }
    const start = () => {
      const worker = { map: lineMap(HEAD_LINES), hasEnded: false }
      const over = result => { worker.hasEnded = true; room(); return result }
      worker.result = run(ARGS, { cwd, vars, input: feed(worker), timeoutMs: deadline - Date.now() + endMs }).then(over, () => over(null))
      workers.push(worker)
    }
    const put = chunk => {
      queue.push(chunk)
      if (waiting.length) waiting.shift()()
      else if (workers.length < processes) start()
    }
    // Only one at a time waits here. Not Promise.race: `late` would keep every text that it was ever raced with.
    const orLate = promise => new Promise((resolve, reject) => { stop = () => resolve(LATE); promise.then(resolve, reject) })
    const timer = setTimeout(() => stop(), Math.max(0, deadline - Date.now()))
    // Until a process has taken the chunk; false when there is no time or no process for it.
    const isTaken = async () => {
      while (queue.length) {
        if (workers.every(worker => worker.hasEnded)) {
          if (workers.length >= processes) return false
          start()
        }
        if (Date.now() >= deadline || await orLate(new Promise(resolve => { room = resolve })) === LATE) return false
      }
      return true
    }

    const texts = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator](), table = lineTable()
    let chunk = { pieces: [], size: 0 }, finished = false, turn = Date.now()
    // Everything but the text is kept until the answers are here.
    const send = async ({ text, ...from }) => {
      for (const piece of piecesOf(table, from.path, text)) {
        chunk.pieces.push({ piece, from })
        chunk.size += piece.text.length
        if (chunk.size < CHUNK) continue
        put(chunk)
        chunk = { pieces: [], size: 0 }
        if (!await isTaken()) return false
      }
      return true
    }
    try {
      while (Date.now() < deadline) {
        const next = await orLate(Promise.resolve(texts.next()))
        if (next === LATE) break
        if (next.done) { finished = true; break }
        if (!await send(next.value)) break
        // Texts that are there at once would keep every timer from firing.
        if (Date.now() - turn > TURN_MS) { await nextTurn(); turn = Date.now() }
      }
    } finally {
      clearTimeout(timer)
      if (!finished) Promise.resolve(texts.return?.()).catch(() => {}) // not awaited: it may wait for something itself
      if (chunk.size) put(chunk)
      isClosed = true
      for (const wake of waiting.splice(0)) wake()
      await Promise.all(workers.map(worker => worker.result))
    }
    const answers = await Promise.all(workers.map(async worker => answerOf(worker, await worker.result)))
    return { hits: onceEach(answers.flatMap(answer => answer.hits)), healthy: !queue.length && answers.every(answer => answer.healthy), finished }
  }, { roots })
}

// Exit code 9 is only given when something was found, and the two words always are.
function answerOf({ map }, result) {
  let found = null
  try { found = JSON.parse(result.stdout) } catch { /* nothing, or not to the end */ }
  if (!Array.isArray(found)) return { hits: [], healthy: false }
  const words = found.filter(f => f.RuleID === 'alive').map(f => f.StartLine).sort((a, b) => a - b)
  const hits = found.filter(f => f.RuleID !== 'alive').flatMap(({ RuleID, StartLine, EndLine, Match, Secret, Tags }) => {
    // Of what it decoded the end is one line too far when the rule also takes the end of a line. Without that line no hit goes
    // over the end of its text.
    const at = map.at(StartLine, Tags?.some(tag => tag.startsWith('decoded:')) ? Math.max(StartLine, EndLine - 1) : EndLine)
    if (!at) return []
    // StartLine is where the rule begins: of a command its first line.
    const value = IS_ALL.has(RuleID) ? Match : Secret, before = Match.slice(0, Math.max(0, Match.lastIndexOf(value))).split('\n').length - 1
    return [{ source: at.source, rule: RuleID.startsWith(OWN_FORMAT) ? OWN_FORMAT : RuleID.startsWith(GENERIC_TOO) ? RuleID.slice(GENERIC_TOO.length) : RuleID, line: at.line + before, value, match: Match, allowComment: at.allowComment }]
  })
  return { hits, healthy: result.code === 9 && words[0] === FIRST_WORD && words[1] === map.height() + 1 }
}

// Two windows of a long line, or two pieces, can give the same hit. The same value in another place is another hit: what
// stands around it can make one harmless and the other not, and that is for the caller to say.
function onceEach(hits) {
  const seen = new Map()
  // The rule that knows more about a value comes first.
  return hits.sort((a, b) => a.line - b.line || Number(a.rule === GENERIC) - Number(b.rule === GENERIC)).filter(({ source, rule, line, value, match }) => {
    if (!seen.has(source)) seen.set(source, new Set())
    const own = seen.get(source), key = JSON.stringify([rule, line, value, match])
    return !own.has(key) && own.add(key)
  })
}
