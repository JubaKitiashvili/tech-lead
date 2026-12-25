// scripts/lib/doctor/checks/config-secrets.mjs
// The four checks for secrets in Claude settings, MCP files, env files and public variable names, and two of them:
// `permission-rules` and `tracked-secrets`. The others are in config-mcp.mjs and config-names.mjs, what they share
// in config-common.mjs.
//
// CONFIG: Check[], in the order of the report.
import { finding } from '../finding.mjs'
import { statInside } from '../read.mjs'
import { envLines, joinedKeys } from '../secrets.mjs'
import {
  certainIn, configFiles, ENV_FILE, fileOf, hitsIn, isTestData, jsonStrings, lookAt, loudAndQuiet, NOT_LISTED, parsed, pathOf, pause, resultOf, SECURITY, secretsOf, told, userFile, variableHits,
} from './config-common.mjs'
import { mcpConfig } from './config-mcp.mjs'
import { publicNames } from './config-names.mjs'
import { fileNamed } from './work-common.mjs'

const PER_TURN = 200

// ---------------------------------------------------------------- permission-rules

const SETTINGS = /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/
const LISTS = ['allow', 'ask', 'deny']
const MAX_RULES = 20

const permissionRules = {
  ...SECURITY, id: 'permission-rules',
  async run(ctx) {
    const { files, isWhole } = await configFiles(ctx)
    // Claude Code writes the second one when it is started in the home folder.
    const users = [['user-settings', 'settings.json'], ['user-settings-local', 'settings.local.json']].map(([name, file]) => userFile(ctx, name, ctx.configDir, file))
    const looked = await lookAt(ctx, [...files.filter(file => SETTINGS.test(file.path)), ...users], async (file, texts) => {
      const { secrets, why } = await secretsOf(ctx, file, texts, text => settingsHits(ctx, text))
      // One value can be in a rule and elsewhere: two things to do.
      const placed = test => secrets.filter(({ hits }) => hits.some(test)).map(secret => ({ ...secret, hit: test(secret.hit) ? secret.hit : secret.hits.find(test) }))
      return { why, findings: [...ruleFindings(file, placed(hit => hit.rules)), ...settingFindings(file, placed(hit => !hit.rules))] }
    })
    return resultOf(looked, isWhole ? targetsOf([...files.filter(file => SETTINGS.test(file.path)), ...users]) : null, { notChecked: isWhole ? [] : [NOT_LISTED] })
  },
}

const targetsOf = files => files.map(file => file.target)

async function settingsHits(ctx, text) {
  const { now } = ctx
  if (text.trim() === '') return { hits: [] }
  if (!parsed(text).ok) return { hits: certainIn(text, now), why: 'not-json' }
  const strings = [...jsonStrings(text)], hits = [], cut = new Set()
  if (text.includes('PRIVATE KEY')) {
    for (const list of Map.groupBy(strings.filter(s => s.list?.isArray), s => s.list).values()) {
      for (const { from, to, value } of joinedKeys(list.map(s => s.value))) {
        const pieces = list.slice(from, to + 1)
        pieces.forEach(s => cut.add(s))
        hits.push({ kind: 'private-key', certainty: 'certain', value, line: pieces[0].line, ...placeOf(pieces[0], pieces.at(-1)) })
      }
    }
  }
  for (const [i, s] of strings.entries()) {
    if (i % PER_TURN === 0) await pause(ctx)
    if (cut.has(s)) continue
    const isMember = !s.isKey && s.list && !s.list.isArray, name = isMember ? s.key : ''
    const found = isMember && s.list.key === 'env' ? variableHits(s.value, { name, now }) : hitsIn(s.value, { name, now })
    for (const hit of found) hits.push({ ...hit, line: s.line, ...placeOf(s) })
  }
  return { hits }
}

// {rules: {list, numbers}, place} for a permission rule; numbers start at 1.
function placeOf(first, last = first) {
  const [top, list, index, ...rest] = pathOf(first)
  if (top !== 'permissions' || !LISTS.includes(list) || typeof index !== 'number' || rest.length) return {}
  const numbers = Array.from({ length: last.key - first.key + 1 }, (_, i) => first.key + 1 + i)
  return { rules: { list, numbers }, place: `${list} ${numbers.length > 1 ? `${numbers[0]} to ${numbers.at(-1)}` : numbers[0]}` }
}

// '3, 7 (allow), 2 (deny)'
function rulesOf(secrets) {
  const all = LISTS.flatMap(list => [...new Set(secrets.flatMap(({ hits }) => hits.filter(hit => hit.rules?.list === list).flatMap(hit => hit.rules.numbers)))].sort((a, b) => a - b).map(n => [list, n]))
  const shown = [...Map.groupBy(all.slice(0, MAX_RULES), ([list]) => list)].map(([list, rules]) => `${rules.map(([, n]) => n).join(', ')} (${list})`).join(', ')
  return { shown: all.length > MAX_RULES ? `${shown} and ${all.length - MAX_RULES} more` : shown, count: all.length }
}

const common = (check, file, secrets) => ({
  check, group: 'security', family: 'secret', path: file.path, target: file.target, line: secrets.find(({ hit }) => hit.line)?.hit.line,
  count: secrets.length, values: secrets.map(({ value }) => value), test: isTestData(file),
})

const ruleFindings = (file, all) => loudAndQuiet(file, all).map(([isLoud, secrets]) => {
  const rules = rulesOf(secrets)
  return finding({
    ...common('permission-rules', file, secrets), rule: isLoud ? 'rule' : 'rule-in-test-data', fix: 'drop-rule', fixFacts: { rules: rules.shown },
    text: `Permission ${rules.count === 1 ? 'rule' : 'rules'} ${rules.shown} in ${fileNamed(file.path)} ${rules.count === 1 ? 'holds' : 'hold'} ${told(secrets)}`,
  })
})

const settingFindings = (file, all) => loudAndQuiet(file, all).map(([isLoud, secrets]) => finding({
  ...common('permission-rules', file, secrets), rule: isLoud ? 'setting' : 'setting-in-test-data', fix: 'revoke',
  fixFacts: { steps: `take the value out of ${fileNamed(file.path)}, revoke it at its provider if it still works, and keep a new one outside the file, for example in the environment of your shell` },
  text: `${fileNamed(file.path)} holds ${told(secrets)}`,
}))

// ---------------------------------------------------------------- tracked-secrets

const KEY_FILE = /(?:^|\/)(?:id_[\w-]+|[^/]+\.(?:pem|key|p8|ppk))$/i
// These are locked with a password, so what is in them is not known.
const KEY_STORE = /(?:^|\/)[^/]+\.(?:p12|pfx|jks|keystore)$/i
// The key of debug builds is the same everywhere; a trust store holds certificates.
const HARMLESS_STORE = /(?:^|\/)(?:debug\.(?:keystore|jks)|cacerts[^/]*|[^/]*trust[-_]?store[^/]*)$/i
const LARGEST_KEY = 64 * 1024 // a larger binary file with the ending .key is a presentation
const PUTTY = /^PuTTY-User-Key-File-\d+:/, PUTTY_OPEN = /^Encryption: none\s*$/m

const trackedSecrets = {
  ...SECURITY, id: 'tracked-secrets',
  async run(ctx) {
    const { tracked } = await ctx.files()
    const files = tracked.filter(({ path }) => !/(?:^|\/)node_modules\//.test(path) && (ENV_FILE.test(path) || KEY_FILE.test(path) || (KEY_STORE.test(path) && !HARMLESS_STORE.test(path)))).map(entry => fileOf(ctx, entry.path, entry))
    return resultOf(await lookAt(ctx, files.map(file => (KEY_STORE.test(file.path) ? { ...file, read: async () => ({ texts: [] }) } : file)), async (file, texts, refused) => {
      if (KEY_STORE.test(file.path)) return storeFinding(ctx, file)
      const isEnv = ENV_FILE.test(file.path)
      if (!isEnv && ['binary', 'too-big'].includes(refused)) {
        const size = statInside(ctx.repo.top, file.path)?.size ?? 0
        if (size > LARGEST_KEY && /\.key$/i.test(file.path)) return { findings: [], isSettled: true }
        if (size > 0 && size <= LARGEST_KEY) return { ...await storeFinding(ctx, file), isSettled: true }
      }
      const { secrets, why } = await secretsOf(ctx, file, texts, text => (isEnv ? envHits(ctx, text) : keyHits(ctx, text)))
      return { why, findings: trackedFindings(file, secrets, isEnv) }
    }), targetsOf(files))
  },
}

async function envHits(ctx, text) {
  const { now } = ctx, hits = []
  for (const [i, { name, value, line }] of envLines(text).entries()) {
    if (i % PER_TURN === 0) await pause(ctx)
    for (const hit of variableHits(value, { name, now })) hits.push({ ...hit, line })
  }
  await pause(ctx)
  // A line that is commented out, and a key over several lines without quotes, are no assignment.
  const known = new Set(hits.map(hit => ctx.hash(hit.value)))
  return { hits: [...hits, ...certainIn(text, now).filter(hit => !known.has(ctx.hash(hit.value)))] }
}

const keyHits = async (ctx, text) => ({
  hits: PUTTY.test(text) ? (PUTTY_OPEN.test(text) ? [{ kind: 'private-key', certainty: 'certain', value: text }] : []) : certainIn(text, ctx.now),
})

async function storeFinding(ctx, file) {
  if (!file.entry.mode.startsWith('100')) return { findings: [] }
  const hit = { kind: 'key-file', certainty: 'look', hash: ctx.hash(`file ${file.entry.oid}`) }
  const { secrets, why } = await secretsOf(ctx, file, [{ where: 'staged', oid: file.entry.oid, text: '' }], async () => ({ hits: [hit] }))
  return { why, findings: trackedFindings(file, secrets, false) }
}

const trackedFindings = (file, all, isEnv) => loudAndQuiet(file, all).map(([isLoud, secrets]) => {
  const named = fileNamed(file.path), isStore = secrets[0].hit.kind === 'key-file', isSample = isEnv && isTestData(file)
  return finding({
    ...common('tracked-secrets', file, secrets), rule: isLoud ? (isEnv ? 'env-file' : 'key-file') : 'test-data',
    ...(isSample ? { fix: 'revoke', fixFacts: { steps: `put a placeholder in place of the value in ${named}, and revoke the key at its provider` } } : { fix: 'ignore-file' }),
    text: isStore ? `${named} is in git and looks like a file with a private key; what is in it was not read` : `${named} is in git and holds ${told(secrets)}`,
  })
})

export const CONFIG = [permissionRules, mcpConfig, trackedSecrets, publicNames]
