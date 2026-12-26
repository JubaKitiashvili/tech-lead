// scripts/lib/doctor/checks/config-names.mjs
// The check `public-names`: a framework puts the value of a variable with a certain prefix into what it
// ships, so a secret in such a variable is public as soon as the app is.
//
// publicNames: Check
// nameKind           from key-names.mjs, where the lists are
// readsOf(text) -> {names: Map of name -> line, shipped: Set}: of a source file without its comments, the names with
//   a prefix, and those that it reads in the form that the framework of that prefix replaces with the value
import { finding } from '../finding.mjs'
import { envLines } from '../secrets.mjs'
import { appOf, isSamplePath, isTestPath } from '../test-paths.mjs'
import { common, configFiles, ENV_FILE, findIn, hereTarget, judged, lookAt, NOT_LISTED, pause, resultOf, SECURITY, shownName, told } from './config-common.mjs'
import { nameKind, PREFIX, PREFIXES } from './key-names.mjs'
import { count, fileNamed, some, textOf } from './work-common.mjs'
import { statusOf } from './work-files.mjs'

export { nameKind }

// ---------------------------------------------------------------- what the code reads

const NAME = `(?:${Object.keys(PREFIXES).join('|')})_[A-Za-z0-9_]{1,100}`
const NAMES = new RegExp(`(?<![A-Za-z0-9_])${NAME}(?![A-Za-z0-9_])`, 'g')
const READ = new RegExp(`(?<![\\w$.])(?:(process)|import\\s*\\.\\s*(meta))\\s*\\.\\s*env\\s*\\.\\s*(${NAME})(?![\\w$])(?!\\s*=[^=])`, 'g')
const IMPORTED = /(?<![\w$.])import\s*\{([^{}]{0,5000})\}\s*from\s*["']\$env\/static\/public["']/g

export function readsOf(text) {
  const { code, plain } = withoutComments(text), names = new Map(), shipped = new Set()
  let line = 1, next = code.indexOf('\n')
  for (const { 0: name, index } of code.matchAll(NAMES)) {
    for (; next !== -1 && next < index; next = code.indexOf('\n', next + 1)) line++
    if (!names.has(name)) names.set(name, line)
  }
  for (const [, inProcess, , name] of plain.matchAll(READ)) if (PREFIXES[name.match(PREFIX)[1]] === (inProcess ?? 'meta')) shipped.add(name)
  for (const [, list] of code.matchAll(IMPORTED)) for (const part of list.split(',')) {
    const [name] = part.trim().split(/\s/, 1)
    if (/^PUBLIC_/.test(name)) shipped.add(name)
  }
  return { names, shipped }
}

// code: without comments, on the same lines; plain: also without what is in strings. A sign can stand in a string, in the text of a
// template (whose ${...} is code) or in a regular expression, so all of them are read. One pass.
const NEXT_SIGN = /\/\/|\/\*|<!--|["'`/{}\n]/g
// In the text of a page `https://x.dev` begins no comment, and an apostrophe or the sign for inches behind a letter or a
// number no string. In code a word stands before a quote only when it is one of these.
const IN_ADDRESS = /(?:^|[^A-Za-z])[A-Za-z][A-Za-z0-9+.-]*:$/, BEFORE_STRING = /(?:^|[^\w$.])(?:return|case|typeof|in|of|from|import|default|else|await|yield|new|extends|as)$/
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};+\-*%<>~]|\b(?:return|typeof|case|in|of))\s*$/
function withoutComments(text) {
  const code = [], plain = [], templates = [] // for each open template, how many { are open in its ${...}
  // Up to where a search for the end of one was in vain: it is not begun again at each sign on the way.
  const inVain = { '/': 0, '"': 0, "'": 0 }
  let at = 0, i = 0
  const take = to => { const piece = text.slice(at, to); code.push(piece); plain.push(piece); at = to }
  const skip = to => { code.push(' ', text.slice(at, to).replace(/[^\n]+/g, '')); plain.push(' '); at = i = to }
  const quote = to => { code.push(text.slice(at, to)); plain.push(' '); at = i = to }
  const end = (sign, from) => { const found = text.indexOf(sign, from); return found === -1 ? text.length : found + sign.length }
  const template = from => {
    const re = /\\[^]|`|\$\{/g
    re.lastIndex = from
    for (let m; (m = re.exec(text));) {
      if (m[0] === '`') return quote(re.lastIndex)
      if (m[0] === '${') { templates.push(0); return quote(re.lastIndex) }
    }
    return quote(text.length)
  }
  while (i < text.length) {
    NEXT_SIGN.lastIndex = i
    const m = NEXT_SIGN.exec(text)
    if (!m) break
    const [sign] = m, start = m.index
    i = start + sign.length
    const before = text.slice(Math.max(0, start - 20), start)
    if (sign === '//' && IN_ADDRESS.test(before)) continue
    if (sign === '//') { take(start); const eol = text.indexOf('\n', i); skip(eol === -1 ? text.length : eol) }
    else if (sign === '/*') { take(start); skip(end('*/', i)) }
    else if (sign === '<!--') { take(start); skip(end('-->', i)) }
    else if (sign === '`') { take(start); template(i) }
    else if (sign === '"' || sign === "'") {
      if (/[A-Za-z0-9]$/.test(before) && !BEFORE_STRING.test(before)) continue
      // An apostrophe in the text of a page is closed nowhere on its line.
      if (start < inVain[sign]) continue
      const close = sign === '"' ? /(?:[^\\\n"]|\\[^])*/y : /(?:[^\\\n']|\\[^])*/y
      close.lastIndex = i
      const to = close.exec(text) ? close.lastIndex : i
      if (text[to] === sign) { take(start); quote(to + 1) }
      else inVain[sign] = to
    } else if (sign === '/') {
      if (start < inVain[sign] || !BEFORE_REGEX.test(before)) continue
      const re = /(?:[^\\\n/[]|\\.|\[(?:[^\\\n\]]|\\.)*\])+\//y
      re.lastIndex = i
      if (re.test(text)) { take(start); quote(re.lastIndex) }
      else inVain[sign] = end('\n', i)
    } else if (templates.length && sign === '{') templates[templates.length - 1]++
    else if (templates.length && sign === '}' && templates[templates.length - 1]-- === 0) {
      templates.pop()
      take(i)
      template(i)
    }
  }
  take(text.length)
  return { code: code.join(''), plain: plain.join('') }
}

// ---------------------------------------------------------------- the check

const ENDINGS = ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts', 'vue', 'svelte', 'astro', 'html']
const isCode = file => new RegExp(`\\.(?:${ENDINGS.join('|')})$`, 'i').test(file) && !/(?:^|\/)node_modules\/|\.d\.[cm]?ts$/i.test(file)
// Only staged versions, so no file is opened. The endings are ours: no path of the project is given to git.
const GREP = ['grep', '--cached', '--no-textconv', '-zonawE', NAME.replace('(?:', '('), '--', ...ENDINGS.map(ending => `:(icase)*.${ending}`)]
const PER_TURN = 200
const MAX_NAMES = 30

export const publicNames = {
  ...SECURITY, id: 'public-names',
  async run(ctx) {
    const { files: envs, isWhole, packages } = await configFiles(ctx, file => /(?:^|\/)\.env(?:\.[^/]*)?$/.test(file) && !isSamplePath(file))
    const files = envs.filter(file => packages.has(file.path.replace(/\/?[^/]*$/, ''))), secretsIn = new Map()
    const { done, gaps } = await lookAt(ctx, files, (file, texts) => findIn(ctx, file, texts, text => valueHits(ctx, text)), (file, secrets) => {
      secretsIn.set(file, secrets)
      return []
    })
    const code = await codeOf(ctx, packages, new Set([...secretsIn.values()].flat().flatMap(({ hits }) => hits.map(hit => hit.name))))
    const partial = [], read = new Set(done.map(({ target }) => target)), shippedNames = new Set(), out = []
    for (const file of files) {
      const app = appOf(packages, file.path)
      const secrets = (secretsIn.get(file) ?? []).map(secret => {
        const names = secret.hits.map(hit => hit.name).filter(name => code.shipped.get(name)?.has(app))
        for (const name of names) shippedNames.add(name)
        return { ...secret, value: { ...secret.value, shipped: names.length > 0 } }
      })
      const findings = secrets.length ? [valueFinding(file, secrets)] : []
      // Without all of the code nobody knows that a value does not ship.
      const isSure = read.has(file.target) && (code.isWhole || secrets.every(({ value }) => value.shipped))
      if (isSure) out.push({ target: file.target, findings })
      else if (findings.length) partial.push({ target: file.target, findings })
    }
    const target = hereTarget(ctx, 'names'), hard = [...code.uses.keys()].filter(name => nameKind(name) === 'hard' && !shippedNames.has(name)).sort()
    const findings = hard.slice(0, MAX_NAMES).map(name => nameFinding(ctx, target, name, code.uses.get(name), code.shipped.has(name)))
    if (code.isWhole) out.push({ target, findings })
    else if (findings.length) partial.push({ target, findings })
    // tracked-secrets says the same of a file that both read; .env.json and .env.yml are none for it.
    const isSaid = ({ path: file, isRefused }) => isRefused && ENV_FILE.test(file) && files.some(x => x.path === file && x.entry)
    return resultOf({ done: out, partial, gaps: [...gaps.filter(gap => !isSaid(gap)), ...code.gaps] }, isWhole ? [target, ...files.map(file => file.target)] : null, {
      collapsed: namesInOneLine(hard.slice(MAX_NAMES), code), notChecked: isWhole ? [] : [NOT_LISTED],
    })
  },
}

function namesInOneLine(more, code) {
  return [
    [more, 'more named like a secret'],
    [[...code.soft].sort(), 'named like a token; make sure that each value may be public'],
    [[...code.inTests].sort(), 'named like a secret, only in tests, examples or documentation'],
  ].filter(([names]) => names.length).map(([names, words]) => {
    const shown = names.filter(shownName).map(name => `'${shownName(name)}'`)
    return { count: names.length, text: `${count(names.length, 'public variable name')} ${words}: ${some(shown, { of: names.length })}` }
  })
}

// The variables with a public prefix whose value may not be public.
async function valueHits(ctx, text) {
  const { now } = ctx, all = envLines(text), values = new Map(all.map(({ name, value }) => [name, value])), hits = []
  for (const [i, { name, value, line }] of all.entries()) {
    if (i % PER_TURN === 0) await pause(ctx)
    if (!PREFIX.test(name)) continue
    // NEXT_PUBLIC_KEY=$KEY ships the value of KEY.
    const [, other] = value.match(/^\$\{?([A-Za-z_]\w{0,200})\}?$/) ?? [], isHard = nameKind(name) === 'hard'
    const found = judged(values.get(other) ?? value, { name, now, rule: isHard ? 'named-secret' : undefined })
    // The password of a database is one behind any name.
    for (const hit of found) if (isHard || hit.certainty === 'certain' || hit.kind === 'password-in-url') hits.push({ ...hit, line })
  }
  return { hits }
}

// {uses: Map of name -> Map of path -> line, shipped: Map of name -> Set of the apps whose code reads it, soft: Set, inTests: Set,
// gaps, isWhole}: what the code of the checkout says of the hard and soft names, and of `wanted`. isWhole: false when a use may
// be missing. App: the folder of the nearest package.json. A package that others take in is one of its own.
async function codeOf(ctx, packages, wanted) {
  const uses = new Map(), shipped = new Map(), soft = new Set(), inTests = new Set(), gaps = [], staged = new Map(), tests = new Map()
  let isWhole = true
  const isTest = file => {
    if (!tests.has(file)) tests.set(file, isTestPath(file, appOf(packages, file)))
    return tests.get(file)
  }
  const isWanted = name => wanted.has(name) || nameKind(name) === 'hard'
  const failed = (e, file) => {
    if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError) throw e
    gaps.push({ path: file, why: e?.code === 'TIMEOUT' ? 'timeout' : 'special' })
    isWhole = false
  }
  const see = (file, name) => {
    const kind = nameKind(name)
    if (!wanted.has(name) && !kind) return
    if (isTest(file)) { if (kind) inTests.add(name) } else if (kind === 'soft') soft.add(name)
  }
  const use = (name, file, line) => {
    if (!uses.has(name)) uses.set(name, new Map())
    if (!uses.get(name).has(file)) uses.get(name).set(file, line)
  }
  const ships = (name, file) => { shipped.set(name, (shipped.get(name) ?? new Set()).add(appOf(packages, file))) }
  try { await grepNames(ctx, (file, line, name) => {
    see(file, name)
    if (isTest(file) || !isWanted(name)) return
    if (!staged.has(file)) staged.set(file, new Map())
    if (!staged.get(file).has(name)) staged.get(file).set(name, line)
  }) } catch (e) { failed(e, 'the code') }

  // What git does not have in this form is read here: changed files and new ones.
  const { untracked } = await ctx.files(), fresh = new Set(untracked.filter(isCode))
  const worktree = ctx.repo.worktrees.find(w => w.path === ctx.repo.top)
  try { if (worktree) for (const { path: file } of (await statusOf(ctx, worktree)).changed) if (isCode(textOf(file))) fresh.add(textOf(file)) } catch (e) { failed(e, 'the changed files') }
  for (const file of new Set([...staged.keys(), ...fresh])) {
    let read
    try { read = await ctx.texts(file) } catch (e) {
      failed(e, file)
      if (e?.code === 'TIMEOUT') break
      continue
    }
    const { texts, refused } = read
    for (const { text } of texts) {
      const { names, shipped: here } = readsOf(text)
      for (const [name, line] of names) {
        see(file, name)
        if (isTest(file) || !isWanted(name)) continue
        use(name, file, line)
        if (here.has(name)) ships(name, file)
      }
    }
    if (!refused || refused === 'missing' || (refused === 'link' && !staged.has(file))) continue
    gaps.push({ path: file, why: refused })
    if (staged.has(file)) for (const [name, line] of staged.get(file)) use(name, file, line)
    else isWhole = false
  }
  // Not read in time: the name stands there all the same.
  if (!isWhole) for (const [file, names] of staged) for (const [name, line] of names) if (!uses.has(name)) use(name, file, line)
  for (const name of [...uses.keys(), ...soft]) inTests.delete(name)
  return { uses, shipped, soft, inTests, gaps, isWhole }
}

// Calls take(path, line, name) for each name in the staged code. git prints path NUL line NUL name LF.
async function grepNames(ctx, take) {
  let rest = '', fields = []
  const onStdout = piece => {
    const parts = (rest + piece.toString('latin1')).split(/([\0\n])/)
    rest = parts.pop()
    // A path may hold a line break; a name and a number do not.
    for (let i = 0; i < parts.length; i += 2) {
      const [text, sign] = [parts[i], parts[i + 1]]
      if (fields.length === 0 || (fields.length === 1 && fields[0].isOpen)) {
        const before = fields[0]?.text ?? ''
        fields = [{ text: before + text + (sign === '\n' ? '\n' : ''), isOpen: sign === '\n' }]
      } else if (sign === '\0') fields.push({ text })
      else {
        const file = textOf(fields[0].text)
        if (isCode(file)) take(file, Number(fields[1].text), text)
        fields = []
      }
    }
  }
  try { await ctx.repo.git(GREP, { onStdout }) } catch (e) { if (e?.code !== 1) throw e } // 1: none
}

const shippedText = (all, ships) => {
  if (!ships) return `${all === 1 ? 'it' : 'they'} would ship if the code reads ${all === 1 ? 'it' : 'them'}`
  return `the code reads ${ships === all ? (all === 1 ? 'it' : 'them') : `${ships} of them`}, so everybody who has the app has ${ships === 1 ? 'it' : 'them'}`
}

function valueFinding(file, secrets) {
  const ships = secrets.filter(({ value }) => value.shipped), named = fileNamed(file.path)
  return finding({
    ...common('public-names', file, secrets), rule: 'value', fix: 'key-in-code',
    text: `${secrets.length === 1 ? 'A variable' : 'Variables'} in ${named} with a public prefix ${secrets.length === 1 ? 'holds' : 'hold'} ${told(secrets)}; ${shippedText(secrets.length, ships.length)}`,
    fixFacts: { steps: `revoke the key, take it out of ${named}, give the new one a name without the public prefix and use it only on a server` },
  })
}

function nameFinding(ctx, target, name, uses, isShipped) {
  const shown = shownName(name), places = [...uses].sort(([a], [b]) => (a < b ? -1 : 1)), [[first, line]] = places
  const where = `${fileNamed(first)} (line ${line})${places.length > 1 ? ` and ${count(places.length - 1, 'more file')}` : ''}`
  const how = isShipped ? 'the code reads it, so whatever is set in it ships with the app' : 'its value would ship if the code reads it'
  return finding({
    check: 'public-names', group: 'security', rule: `name ${shown || ctx.hash(`name:${name}`)}`, target, evidence: [ctx.hash(`name:${name}`)], count: places.length, cls: 'important', fix: 'key-in-code',
    text: `${shown ? `'${shown}'` : 'A variable'} is public by its prefix and named like a secret, in ${where}; ${how}`,
    fixFacts: { steps: 'use the key only on a server, under a name without the public prefix; if a real key was ever set in this one, revoke it' },
  })
}
