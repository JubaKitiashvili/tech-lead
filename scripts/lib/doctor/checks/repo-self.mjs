// scripts/lib/doctor/checks/repo-self.mjs
// The check `self-running`: what the tracked files of the repository start on this computer as soon as Claude Code is
// opened in it. It counts and names the places. It does not judge what a command does, with one exception: a
// command that downloads a program and runs it at once.
//
// selfRunning: Check. One target. No command is ever shown: its kind, the file and the line are
import { finding } from '../finding.mjs'
import { hereTarget, jsonStrings, parsed, pause, SECURITY, shownName } from './config-common.mjs'
import { addTo, downloadsAndRuns, fetches, isSpent, newBudget } from './repo-download.mjs'
import { eachText, gapsTold, hereHash, proof, someOf, trackedFiles } from './repo-common.mjs'
import { ODD_LINE_END, plainOf, readYaml } from './repo-yaml.mjs'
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
    const files = all.filter(file => !IN_PLUGIN.test(file.path) || plugins.has(rootOf(file.path))), things = [], named = new Set(), budget = newBudget()
    const look = async (file, text) => {
      await pause(ctx)
      addTo(budget, text)
      const own = thingsIn(file.path, text, budget)
      for (const thing of own.things) things.push({ ...thing, file: file.path })
      if (own.why) gaps.push({ path: file.path, why: own.why })
      if (isSpent(budget)) gaps.push({ path: file.path, why: 'its commands are more nested than the scan reads' })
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
function thingsIn(file, text, budget) {
  if (/\.md$/i.test(file)) return inFrontMatter(text, budget)
  if (text.trim() === '') return { things: [] }
  const { ok, value } = parsed(text)
  if (!ok) return { things: [], why: 'not-json' }
  const withLines = things => ({ things: linesFor(things, () => jsonStrings(text), budget) })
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

function inFrontMatter(text, budget) {
  const [, own] = text.match(/^\ufeff?---[ \t]*\r?\n([^]*?)\r?\n---[ \t]*(?:\r?\n|$)/) ?? []
  // With lone carriage returns it can begin and end elsewhere.
  const [, other] = text.match(/^\ufeff?---[ \t]*(?:\r\n?|\n)([^]*?)(?:\r\n?|\n)---[ \t]*(?:\r\n?|\n|$)/) ?? []
  if (other !== own && [own, other].some(front => front !== undefined && NAMES_THEM.test(front))) return { things: [], why: UNKNOWN_FORM }
  // Begun and never closed: nobody can tell what is taken from it.
  if (own === undefined && /^\ufeff?---[ \t]*\r?\n(?!---)/.test(text) && NAMES_THEM.test(text)) return { things: [], why: UNKNOWN_FORM }
  if (!own || !/hooks|mcpServers|\\[xuU]/.test(own)) return { things: [] }
  const { root, gaps } = readYaml(own), strings = []
  // For a reader to whom such a sign ends a line, a description can hold a key.
  if (gaps.some(gap => gap.what === ODD_LINE_END) && NAMES_THEM.test(own.replace(/[\x85\u2028\u2029]/g, '\n'))) return { things: [], why: UNKNOWN_FORM }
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
  return { things: linesFor([...hooksIn(hooks), ...listOf(mcpServers).flatMap(serversIn)], () => strings, budget), ...(near.length && { why: UNKNOWN_FORM }) }
}
const NAMES_THEM = /^[ \t]*["']?(?:hooks|mcpServers)["']?[ \t]*:/m
// A line that the reader did not reach, with a key in another form: ? a, *a :, &a a:, !a a:, {a: b}, <<: a, "\x61": b.
const MAY_BE_KEY = /^[ \t]*(?:\?(?:[ \t]|$)|\*[^\s*]+[ \t]*:(?:[ \t]|$)|[&!][^\s]*[ \t].*:(?:[ \t]|$)|\{.*(?:hooks|mcpServers)|["']?<<["']?[ \t]*:|"[^"\\]*\\.*"[ \t]*:)/
const UNKNOWN_FORM = 'its beginning has a form that the scan does not know'

// The line of a command matters only when it is reported by itself.
function linesFor(things, strings, budget) {
  // An argument by itself too: bash -c 'curl ... | sh' has lost its quotes here.
  const loud = things.filter(({ parts }) => parts.length && [parts.join(' '), ...parts].some(part => downloadsAndRuns(part, budget)))
  if (!loud.length) return things
  const lines = new Map()
  for (const { value, line } of strings()) if (!lines.has(value)) lines.set(value, line)
  for (const thing of loud) Object.assign(thing, { isLoud: true, line: lines.get(thing.parts.find(fetches)) })
  return things
}

// ---------------------------------------------------------------- findings

const hashOf = (ctx, { kind, file, id }) => hereHash(ctx, 'runs', kind, file, id)

function summary(ctx, target, things) {
  if (!things.length) return []
  const running = things.filter(({ kind }) => kind !== 'variable'), names = [...new Set(things.map(({ name }) => name && shownName(name)).filter(Boolean))]
  const others = things.length - running.length, files = [...new Set(things.map(({ file }) => file))]
  const kinds = [...Map.groupBy(running, ({ kind }) => kind)].map(([kind, list]) => count(list.length, ...KINDS[kind])).join(', ')
  const text = running.length ? `This repository can run ${count(running.length, 'thing')} on this computer by itself when Claude Code is opened in it: ${kinds}` : 'This repository sets variables for Claude Code by itself'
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
      text: `${count(list.length, 'command')} in ${fileNamed(file)} ${list.length === 1 ? 'downloads a program and runs' : 'download a program and run'} it at once, so a server elsewhere decides what runs on this computer: ${placed}`,
      fixFacts: { steps: `after your yes, save that program in the repository, read it, and let ${fileNamed(file)} start this copy` },
    })
  })
}
