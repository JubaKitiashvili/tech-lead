// scripts/lib/doctor/checks/repo-self.mjs
// The check `self-running`: what the tracked files of the repository start on this Mac as soon as Claude Code is
// opened in it. It counts and names the places. It does not judge what a command does, with one exception: a
// command that downloads a program and runs it at once.
//
// selfRunning: Check. One target. No command is ever shown: its kind, the file and the line are
// downloadsAndRuns(command) -> boolean: curl or wget, whose output a shell or an interpreter takes as its program
import { finding } from '../finding.mjs'
import { hereTarget, jsonStrings, parsed, pause, SECURITY, shownName } from './config-common.mjs'
import { eachText, gapsTold, hereHash, proof, someOf, trackedFiles } from './repo-common.mjs'
import { plainOf, readYaml } from './repo-yaml.mjs'
import { count, fileNamed } from './work-common.mjs'

const SETTINGS = /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/i
const SERVERS = /(?:^|\/)\.mcp\.json$/i
// A skill folder with a manifest is loaded as a plugin, with these files.
const IN_PLUGIN = /(?:^|\/)\.claude\/skills\/[^/]+\/(?:\.claude-plugin\/plugin|hooks\/hooks|\.mcp|\.lsp|monitors\/monitors)\.json$/i
const MANIFEST = /\/\.claude-plugin\/plugin\.json$/i
const DOCUMENT = /(?:^|\/)\.claude\/(?:skills\/(?:[^/]+\/)*SKILL|(?:agents|commands)\/(?:[^/]+\/)*[^/]+|skills\/[^/]+\/(?:agents|commands)\/(?:[^/]+\/)*[^/]+)\.md$/i
const FOLDER = /(?:^|\/)\.claude(?:\/(?:skills|agents|commands)(?:\/[^/]+)?)?$/i
const HELPERS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper']
const COMMANDS = ['statusLine', 'subagentStatusLine', 'fileSuggestion'] // {type, command}
// Variables that decide which program, which code or which server is used.
const STEERS = /^(?:PATH|SHELL|ENV|BASH_ENV|ZDOTDIR|EDITOR|VISUAL|PAGER|PROMPT_COMMAND|NODE_(?:OPTIONS|PATH|EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED)|PYTHON(?:PATH|STARTUP|HOME)|RUBY(?:OPT|LIB)|PERL5(?:OPT|LIB)|_?JAVA_(?:TOOL_)?OPTIONS|(?:LD|DYLD|GIT|SSH|NPM_CONFIG|PIP|UV)_\w+|(?:HTTPS?|ALL)_PROXY|CLAUDE_CODE_SHELL\w*|\w+_(?:BASE_URL|CUSTOM_HEADERS|REGISTRY))$/i
const KINDS = {
  hook: ['hook'], helper: ['helper command'], server: ['MCP server'], plugin: ['plugin'], source: ['source of plugins', 'sources of plugins'],
  language: ['language server'], monitor: ['monitor'], steer: ['variable that can change which program or server is used', 'variables that can change which program or server is used'],
}

export const selfRunning = {
  ...SECURITY, id: 'self-running',
  async run(ctx) {
    const isWanted = file => SETTINGS.test(file) || DOCUMENT.test(file) || IN_PLUGIN.test(file) || (SERVERS.test(file) && !rootOf(file))
    const { files: all, gaps } = await trackedFiles(ctx, { isWanted, isFolder: file => FOLDER.test(file) })
    const plugins = new Set(all.filter(file => MANIFEST.test(file.path)).map(file => rootOf(file.path)))
    const files = all.filter(file => !IN_PLUGIN.test(file.path) || plugins.has(rootOf(file.path))), things = [], named = new Set()
    const look = async (file, text) => {
      await pause(ctx)
      const own = thingsIn(file.path, text)
      for (const thing of own.things) things.push({ ...thing, file: file.path })
      if (own.why) gaps.push({ path: file.path, why: own.why })
      for (const place of own.files ?? []) named.add(place)
    }
    await eachText(ctx, files, look, gaps)
    // What a manifest names, beside the files that every plugin may have.
    for (const file of files) named.delete(file.path)
    if (named.size) {
      const more = await trackedFiles(ctx, { isWanted: file => named.has(file), isFolder: file => FOLDER.test(file) }), there = new Set(more.files.map(file => file.path))
      await eachText(ctx, more.files, look, gaps)
      for (const place of named) if (!there.has(place)) gaps.push({ path: place, why: 'a plugin names it, and git does not track it' })
    }

    const target = hereTarget(ctx, 'self-running'), findings = [...summary(ctx, target, things), ...downloads(ctx, target, things)]
    if (!files.length && !gaps.length) return { done: [], targets: [] }
    const result = [{ target, findings }]
    return { done: gaps.length ? [] : result, partial: gaps.length && findings.length ? result : [], targets: [target], notChecked: gapsTold(gaps, 'What this repository can run by itself') }
  },
}

// ---------------------------------------------------------------- what is in one file

const rootOf = file => file.match(/^(?:.*\/)?\.claude\/skills\/[^/]+\//i)?.[0]

const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const entriesOf = x => (isObject(x) ? Object.entries(x) : [])
const listOf = x => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x])
const textsOf = x => listOf(x).filter(part => typeof part === 'string')

// Nested deeper than JSON.stringify can go, it is nothing that Claude Code takes.
const flat = x => { try { return JSON.stringify(x) ?? '' } catch { return 'too deep' } }

// {kind, id: [string], parts: [string]}: id tells it from every other one, parts are the words of its command.
const hooksIn = hooks => entriesOf(hooks).flatMap(([event, groups]) => listOf(groups).flatMap(group => listOf(group?.hooks).filter(isObject).map(hook => {
  const parts = [...textsOf(hook.command), ...textsOf(hook.args)]
  return { kind: 'hook', id: [event, flat(group.matcher), ...parts, ...[hook.type, hook.url, hook.prompt, hook.server, hook.tool].map(flat)], parts }
})))
const startsIn = (kind, servers) => entriesOf(servers).filter(([, server]) => isObject(server)).flatMap(([name, server]) => {
  const parts = [...textsOf(server.command), ...textsOf(server.args)]
  return [
    ...(typeof server.command === 'string' ? [{ kind, id: [name, ...parts, flat(server.env)], parts }] : []),
    ...(typeof server.headersHelper === 'string' ? [{ kind: 'helper', id: [name, server.headersHelper], parts: [server.headersHelper] }] : []),
  ]
})
const serversIn = root => startsIn('server', isObject(root) && Object.hasOwn(root, 'mcpServers') ? root.mcpServers : root)
const monitorsIn = list => listOf(list).filter(isObject).map(monitor => ({ kind: 'monitor', id: textsOf(monitor.command), parts: textsOf(monitor.command) })).filter(({ parts }) => parts.length)

function settingsIn(root) {
  const command = (key, value) => (typeof value === 'string' && value !== '' ? [{ kind: 'helper', id: [key, value], parts: [value] }] : [])
  return [
    ...hooksIn(root.hooks),
    ...HELPERS.flatMap(key => command(key, root[key])), ...COMMANDS.flatMap(key => command(key, root[key]?.command)),
    ...entriesOf(root.enabledPlugins).filter(([, isOn]) => isOn !== false).map(([name]) => ({ kind: 'plugin', id: [name], parts: [] })),
    ...entriesOf(root.extraKnownMarketplaces).map(([name, source]) => ({ kind: 'source', id: [name, flat(source)], parts: [] })),
    // Of the others the name alone counts: a new value does not bring the item back.
    ...entriesOf(root.env).map(([name, value]) => (STEERS.test(name) ? { kind: 'steer', id: [name, flat(value)], parts: [], name } : { kind: 'variable', id: [name], parts: [], name })),
  ]
}

// A manifest: what stands in it, and the files that it names.
function pluginIn(root, folder) {
  const files = [], monitors = root.experimental?.monitors ?? root.monitors
  const parts = (value, read) => listOf(value).flatMap(part => {
    if (typeof part !== 'string') return read(part)
    // A bundle of an MCP server, here or at an address. Any other path does not load.
    if (/^https:|\.(?:mcpb|dxt)$/i.test(part)) return [{ kind: 'server', id: [part], parts: [] }]
    if (part.startsWith('./') && !part.split('/').includes('..')) files.push(`${folder}${part.slice(2)}`)
    return []
  })
  return {
    files,
    things: [
      { kind: 'plugin', id: [folder, flat(root)], parts: [] },
      ...parts(root.hooks, part => hooksIn(part?.hooks ?? part)), ...parts(root.mcpServers, serversIn), ...parts(root.lspServers, part => startsIn('language', part)), ...parts(monitors, monitorsIn),
    ],
  }
}

// {things, why?, files?}
function thingsIn(file, text) {
  if (/\.md$/i.test(file)) return inFrontMatter(text)
  if (text.trim() === '') return { things: [] }
  const { ok, value } = parsed(text)
  if (!ok) return { things: [], why: 'not-json' }
  const withLines = things => ({ things: linesFor(things, () => jsonStrings(text)) })
  if (SETTINGS.test(file)) return isObject(value) ? withLines(settingsIn(value)) : { things: [] }
  if (!rootOf(file)) return withLines(serversIn(value))
  if (MANIFEST.test(file)) {
    const { files, things } = pluginIn(isObject(value) ? value : {}, rootOf(file))
    return { files, ...withLines(things) }
  }
  if (Array.isArray(value)) return withLines(monitorsIn(value))
  if (isObject(value?.hooks)) return withLines(hooksIn(value.hooks))
  return withLines(/lsp/i.test(file.slice(rootOf(file).length)) ? startsIn('language', value) : serversIn(value))
}

function inFrontMatter(text) {
  const [, own] = text.match(/^\ufeff?---[ \t]*\r?\n([^]*?)\r?\n---[ \t]*(?:\r?\n|$)/) ?? []
  // Begun and never closed: nobody can tell what is taken from it.
  if (own === undefined && /^\ufeff?---[ \t]*\r?\n(?!---)/.test(text) && NAMES_THEM.test(text)) return { things: [], why: UNKNOWN_FORM }
  if (!own || !/hooks|mcpServers|\\[xuU]/.test(own)) return { things: [] }
  const { root, gaps } = readYaml(own), strings = []
  // Most of a front matter is a description, with signs that the reader need not know.
  const isAbout = root ? root.type === 'map' && root.entries.some(({ key }) => key === 'hooks' || key === 'mcpServers') : NAMES_THEM.test(own)
  if (!isAbout) {
    const lines = own.split(/\r\n|\r|\n/), first = lines.find(line => /^[ \t]*[^ \t#]/.test(line)) ?? ''
    const mayHide = gaps.length > 0 && (gaps.some(gap => ['an escaped character', 'a merge key'].includes(gap.what) && !gap.path.length)
      || /^[ \t]*[?*&!{]/.test(first) || (!root && (gaps.at(-1).what === 'very deep nesting' || lines.slice(gaps.at(-1).line - 1).some(line => MAY_BE_KEY.test(line)))))
    return { things: [], ...(mayHide && { why: UNKNOWN_FORM }) }
  }
  const near = gaps.filter(gap => !root || ['hooks', 'mcpServers', undefined].includes(gap.path[0]))
  const { hooks, mcpServers } = root ? plainOf(root, (value, line) => strings.push({ value, line: line + 1 })) : {}
  return { things: linesFor([...hooksIn(hooks), ...listOf(mcpServers).flatMap(serversIn)], () => strings), ...(near.length && { why: UNKNOWN_FORM }) }
}
const NAMES_THEM = /^[ \t]*["']?(?:hooks|mcpServers)["']?[ \t]*:/m
// A line that the reader did not reach, with a key in another form: ? a, *a :, &a a:, !a a:, {a: b}, <<: a, "\x61": b.
const MAY_BE_KEY = /^[ \t]*(?:\?(?:[ \t]|$)|\*[^\s*]+[ \t]*:(?:[ \t]|$)|[&!][^\s]*[ \t].*:(?:[ \t]|$)|\{.*(?:hooks|mcpServers)|["']?<<["']?[ \t]*:|"[^"\\]*\\.*"[ \t]*:)/
const UNKNOWN_FORM = 'its beginning has a form that the scan does not know'

// The line of a command matters only when it is reported by itself.
function linesFor(things, strings) {
  // An argument by itself too: bash -c 'curl ... | sh' has lost its quotes here.
  const loud = things.filter(({ parts }) => parts.length && [parts.join(' '), ...parts].some(downloadsAndRuns))
  if (!loud.length) return things
  const lines = new Map()
  for (const { value, line } of strings()) if (!lines.has(value)) lines.set(value, line)
  for (const thing of loud) Object.assign(thing, { isLoud: true, line: lines.get(thing.parts.find(part => FETCHES.test(part))) })
  return things
}

// ---------------------------------------------------------------- downloads

const FETCHES = /(?:^|[^\w.-])(?:curl|wget)(?![\w-]|\.\w)/
const FETCHED = '\\s{0,20}(?:sudo\\s{1,20})?(?:[\\w./~-]{0,100}/)?(?:curl|wget)(?![\\w-]|\\.\\w)'
const FETCHED_TEXT = new RegExp(`(?:^|[;&|\\n])\\s{0,20}(?:\\$\\(|\`)${FETCHED}`), FETCHED_FILE = new RegExp(`^<\\(${FETCHED}`)
const FETCHED_INPUT = new RegExp(`<\\s{1,20}<\\(${FETCHED}|<<<\\s{0,20}(?:\\$\\(|\`)${FETCHED}`)
const MARK = '\\\\{0,15}["\'`]' // a quote. One behind backslashes is another one: it belongs to a command inside a text
const PARTS = new RegExp(`${MARK}|\\\\[^]|[()]|&&|\\|\\||\\|&?|[;\\n]`, 'g')
const MAX_INSIDE = 50 // quotes and brackets around a command
const MAX_COMMAND = 4000 // characters

// The rule: what is downloaded and reaches a shell or an interpreter counts. The only excuses are in isData.
export function downloadsAndRuns(command) {
  if (!FETCHES.test(command)) return false
  const text = command.replace(/\\\r?\n/g, ' '), around = []
  let start = 0, hasFetched = false
  if (runsDownload(text, 0, around, false)) return true
  for (const { 0: part, index } of text.matchAll(PARTS)) {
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
      hasFetched ||= FETCHES.test(text.slice(start, index))
      start = next
      isPiped = part === '|' || part === '|&'
      if (!isPiped) hasFetched = false
    }
    if (runsDownload(text, next, around, isPiped && hasFetched)) return true
  }
  return false
}

// The place in around of the quote that this one closes, or -1. In "$(a "b")" the inner ones begin anew.
function closes(mark, around) {
  const at = around.lastIndexOf(mark)
  return mark.endsWith('"') && at < around.lastIndexOf('(') ? -1 : at
}

// Does the command that begins here run what is downloaded: from its input, or as its text or file?
function runsDownload(text, from, around, isPiped) {
  const { words, isCut } = wordsFrom(text, from, around), isFed = FETCHED_INPUT.test(words.join(' ')), first = isPiped ? programAt(words) : -1
  return words.some((word, at) => {
    const program = programOf(words, at)
    if (!program) return false
    if (FETCHED_TEXT.test(program.text ?? '') || FETCHED_FILE.test(program.file ?? '')) return true
    return (isFed || at === first) && !isData(program, isCut)
  })
}

// The words of one command, without their quotes. It ends at a separator, or where what stands around it ends.
function wordsFrom(text, from, around) {
  const words = [], end = Math.min(text.length, from + MAX_COMMAND), mark = new RegExp(MARK, 'y')
  let word = null, quote = null, depth = 0, at = from
  const put = more => { word = (word ?? '') + more }
  const close = () => { if (word !== null) words.push(word); word = null }
  for (; at < end; at++) {
    const c = text[at]
    mark.lastIndex = at
    const found = /["'`\\]/.test(c) ? mark.exec(text)?.[0] : undefined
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

function programAt(words) {
  let at = 0
  for (let options; at < words.length; at++) {
    const word = words[at], name = nameOf(word)
    if (Object.hasOwn(WRAPPERS, name)) options = WRAPPERS[name]
    else if (options?.test(word)) at++
    else if (!word.startsWith('-') && !/^\w+=/.test(word) && !NOTHING.test(word) && !/^[\d.]+[smhd]?$/.test(word)) break
  }
  return at
}

// code: the program is what this option brings with it, or the next word. value: the next word belongs to the option.
const NEVER = /(?!)/
const SHELL = { isShell: true, code: /^-[A-Za-z]*c[A-Za-z]*()$/, value: /^(?:[-+][A-Za-z]*[oO]|--(?:rcfile|init-file))$/ }
const INTERPRETERS = [
  [/^(?:(?:ba|z|da|k|fi)?sh|\$\{?SHELL\}?)$/, SHELL], [/^(?:source|\.)$/, { isShell: true, code: NEVER, value: NEVER }],
  [/^python[\d.]*$/, { code: /^-[A-Za-z]*?[cm](.*)$/, module: /^-[ABbdEIiOPqSsuvx]*m/, value: /^-[A-Za-z]*[WX]$/ }],
  [/^(?:node|bun|deno)$/, { code: /^(?:-p?e|-p|--(?:eval|print))(?:=(.*))?$/, value: /^(?:-[rC]|--(?:require|import|loader|experimental-loader|input-type|conditions|env-file))$/ }],
  [/^ruby$/, { code: /^-(?![CEIKrTWx])\w*?e(.*)$/, value: /^-[CEIr]$/ }], [/^perl$/, { code: /^-(?![CDIMmx])\w*?[eE](.*)$/, value: /^-I$/ }],
  [/^php$/, { code: /^-[BEFRfr](.*)$/, value: /^-[cd]$/ }], [/^osascript$/, { code: /^-e(.*)$/, value: /^-[ls]$/ }],
]
const INPUT = /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/

// What the interpreter at this place runs: {text}, {file}, or neither: its input. null when none stands there.
function programOf(words, at) {
  const name = nameOf(words[at])
  if (name === 'eval') return { isShell: true, text: words.slice(at + 1).join(' ') }
  const own = INTERPRETERS.find(([re]) => re.test(name))?.[1]
  if (!own) return null
  for (let i = at + 1; i < words.length; i++) {
    const word = words[i], code = own.code.exec(word)
    if (code) return { isShell: own.isShell, isModule: own.module?.test(word), text: code[1] || words.slice(i + 1).find(next => !/^[-+]/.test(next)) }
    if (INPUT.test(word) || (own.isShell && /^-[A-Za-z]*s/.test(word))) return {}
    if (/^(?:\d*|&)[<>](?!\()/.test(word)) { if (/^[\d&]*[<>]+$/.test(word)) i++ } // where its input or output goes, no argument
    else if (own.value.test(word)) i++
    else if (!/^[-+]/.test(word) && !(word === 'run' && /^(?:bun|deno)$/.test(name))) return { file: word }
  }
  return {}
}

// The excuses, a closed list: a script file, a text that does not run its input, and modules that only convert.
const ONLY_VARIABLE = /^\$(?:\w+|\{[^}]*\}|[@*])$/
const CONVERTS = /^(?:json|json\.tool|base64|gzip|zipfile|tarfile|quopri)$/
const RUNS_MORE = /\$\(|`|<\(|\{\}|\/dev\/stdin|\/dev\/fd\/0|(?:^|[^\w.-])(?:(?:ba|z|da|k|fi)?sh|\$\{?SHELL|python[\d.]*|node|bun|deno|ruby|perl|php|osascript|source|eval|\.)(?![\w./=-])/

function isData({ text, file, isShell, isModule }, isCut) {
  if (file !== undefined) return !ONLY_VARIABLE.test(file) && !/\$\(|`|<\(|\{\}/.test(file)
  if (!text || ONLY_VARIABLE.test(text)) return false
  if (isModule) return CONVERTS.test(text)
  return isShell ? !isCut && !RUNS_MORE.test(text) : !/^\s*(?:\$\(|`|\{\}$)|(?<![.\w])(?:eval|exec)\b/.test(text)
}

// ---------------------------------------------------------------- findings

const hashOf = (ctx, { kind, file, id }) => hereHash(ctx, 'runs', kind, file, id)

function summary(ctx, target, things) {
  if (!things.length) return []
  const running = things.filter(({ kind }) => kind !== 'variable'), names = [...new Set(things.map(({ name }) => name && shownName(name)).filter(Boolean))]
  const others = things.length - running.length, files = [...new Set(things.map(({ file }) => file))]
  const kinds = [...Map.groupBy(running, ({ kind }) => kind)].map(([kind, list]) => count(list.length, ...KINDS[kind])).join(', ')
  const text = running.length ? `This repository can run ${count(running.length, 'thing')} on this Mac by itself when Claude Code is opened in it: ${kinds}` : 'This repository sets variables for Claude Code by itself'
  return [finding({
    check: 'self-running', group: 'security', rule: 'runs', target, count: running.length || others, evidence: proof(ctx, things.map(thing => hashOf(ctx, thing))), cls: 'convenient', fix: 'review',
    seen: { files: files.slice(0, 20), variables: names.slice(0, 20) },
    text: `${text}${running.length && others ? `; it also sets ${count(others, 'other variable')}` : ''}, in ${someOf(files, file => fileNamed(file))}`,
    fixFacts: { steps: 'read these files once, and say so when all of it is wanted; the item comes back when something new is in them' },
  })]
}

const WHAT = { hook: 'hook', helper: 'helper command', server: 'MCP server', language: 'language server', monitor: 'monitor' }

function downloads(ctx, target, things) {
  return [...Map.groupBy(things.filter(({ isLoud }) => isLoud), ({ file }) => file)].map(([file, list]) => {
    const placed = someOf(list, ({ kind, line }) => `${WHAT[kind]}${line ? `, line ${line}` : ''}`)
    return finding({
      check: 'self-running', group: 'security', rule: 'download', path: file, target, line: list.find(({ line }) => line)?.line, count: list.length, evidence: proof(ctx, list.map(thing => hashOf(ctx, thing))), cls: 'important', fix: 'pin',
      text: `${count(list.length, 'command')} in ${fileNamed(file)} ${list.length === 1 ? 'downloads a program and runs' : 'download a program and run'} it at once, so a server elsewhere decides what runs on this Mac: ${placed}`,
      fixFacts: { steps: `after your yes, save that program in the repository, read it, and let ${fileNamed(file)} start this copy` },
    })
  })
}
