// scripts/lib/doctor/gitleaks.mjs
// gitleaks as a filter: it gets texts on its stdin and answers with rule, line and value. It never sees the
// project, because it would obey a .gitleaksignore, a .gitleaks.toml, a comment and the settings of git there. It also
// gives up without a word on some input, so it is believed only when it has proved that it read everything.
//
// searchTexts(source, {run, processes, deadline, endMs, generic}) -> Promise<{hits, healthy, finished}>
//   source     a sync or async iterable of {path, text}; more fields are the caller's. Its errors are passed on
//   run(args, {input, cwd, vars, timeoutMs}) -> what `tool` (exec.mjs) gives; vars: more variables for the child
//   processes  how many may run at once
//   deadline   milliseconds as Date.now() gives: after it nothing more is read, and gitleaks has endMs to answer
//   generic    also the rule generic-api-key, which takes any long value beside a word such as key or token
//   hits       [{source, rule, line, value, match, allowComment}], each value once for a text and a rule. source: what
//              the source gave, without the text, one object for each text. match: what the rule took, value included; allowComment: gitleaks:allow
//              is on one of its lines. Private keys are not among them: see private-keys.mjs
//   healthy    false when a process did not prove that it read everything. What it did say is in hits all the same
//   finished   false when the source was not read to its end
// gitleaksConfig({word, generic}) -> TOML: the rules of gitleaks, some changed, some added. word: the proof of life
// OWN_FORMAT   the rule of a hit in a format of TOKEN_FORMATS; what stands in front of it was not looked at
// NOT_ASKED    those of TOKEN_FORMATS that have no word by which gitleaks could find them quickly: not looked for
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
const NEED_A_PATH = ['freemius-secret-key', 'hashicorp-tf-password', 'kubernetes-secret-yaml', 'nuget-config-password']
export const OWN_FORMAT = 'tl-provider-token'
// The kinds of which gitleaks knows every usual form.
const LEFT_TO_GITLEAKS = new Set('openai-key gitlab-token slack-webhook stripe-live npm-token perplexity-key sendgrid-key notion-token digitalocean-token fly-token sentry-token stripe-test-key'.split(' '))
// The longest literal part of a prefix: gitleaks tries a rule only on a text that holds its word.
const wordOf = prefix => prefix.replace(/\(\?:[^)]*\)\??|(?:\[[^\]]*\]|\\d)(?:[?*+]|\{[\d,]+\})?/g, '\0').replace(/\\(.)/g, '$1').split('\0').sort((a, b) => b.length - a.length)[0].toLowerCase()
export const NOT_ASKED = TOKEN_FORMATS.filter(({ prefix }) => wordOf(prefix).length < 2)
const ASKED = TOKEN_FORMATS.filter(format => !LEFT_TO_GITLEAKS.has(format.kind) && !NOT_ASKED.includes(format))

const rule = (id, regex, word) => `[[rules]]\nid = "${id}"\ndescription = "${id}"\nregex = '''${regex}'''\nkeywords = [${JSON.stringify(word)}]\n`

export const gitleaksConfig = ({ word, generic = false }) => [
  `[extend]\nuseDefault = true\ndisabledRules = ${JSON.stringify([...OFF, ...(generic ? [] : [GENERIC])])}\n`,
  ...NEED_A_PATH.map(id => `[[rules]]\nid = "${id}"\npath = '''.*'''\n`),
  // Its regular expressions repeat a thousand times at most. Beginning with the literal makes them cheap.
  ...ASKED.map(({ prefix, rest }, i) => rule(`${OWN_FORMAT}-${i}`, `${prefix}${rest.replace(/\{(\d+),\d{4,}\}/g, '{$1,}')}`, wordOf(prefix))),
  rule('tl-password-in-url', '://[^\\s:/@"\'\\x60<>]{0,128}:[^\\s"\'\\x60<>]{4,200}?@[^\\s"\'\\x60<>]{1,200}', '://'),
  rule('alive', word, word),
].join('')

// ---------------------------------------------------------------- processes

export async function searchTexts(source, { run, processes, deadline, endMs = 2000, generic = false }) {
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
  })
}

// Exit code 9 is only given when something was found, and the two words always are.
function answerOf({ map }, result) {
  let found = null
  try { found = JSON.parse(result.stdout) } catch { /* nothing, or not to the end */ }
  if (!Array.isArray(found)) return { hits: [], healthy: false }
  const words = found.filter(f => f.RuleID === 'alive').map(f => f.StartLine).sort((a, b) => a - b)
  const hits = found.filter(f => f.RuleID !== 'alive').flatMap(({ RuleID, StartLine, EndLine, Match, Secret }) => {
    const at = map.at(StartLine, EndLine)
    if (!at) return []
    // StartLine is where the rule begins: of a command its first line.
    const before = Match.slice(0, Math.max(0, Match.lastIndexOf(Secret))).split('\n').length - 1
    return [{ source: at.source, rule: RuleID.startsWith(OWN_FORMAT) ? OWN_FORMAT : RuleID, line: at.line + before, value: Secret, match: Match, allowComment: at.allowComment }]
  })
  return { hits, healthy: result.code === 9 && words.length === 2 && words[0] === FIRST_WORD && words[1] === map.height() + 1 }
}

function onceEach(hits) {
  const seen = new Map()
  for (const hit of hits.sort((a, b) => a.line - b.line)) {
    if (!seen.has(hit.source)) seen.set(hit.source, new Map())
    const own = seen.get(hit.source), key = `${hit.rule} ${hit.value}`
    if (!own.has(key)) own.set(key, hit)
  }
  // Of a value in a format that gitleaks knows as well, its own rule says it.
  return [...seen.values()].flatMap(own => {
    const all = [...own.values()], known = new Set(all.filter(hit => hit.rule !== OWN_FORMAT).map(hit => hit.value))
    return all.filter(hit => hit.rule !== OWN_FORMAT || !known.has(hit.value))
  })
}
