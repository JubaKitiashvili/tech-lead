// scripts/lib/doctor/checks/config-secrets.mjs
// The four checks for secrets in Claude settings, MCP files, env files and public variable names, and two of them:
// `permission-rules` and `tracked-secrets`. The others are in config-mcp.mjs and config-names.mjs, what they share
// in config-common.mjs.
//
// CONFIG: Check[], in the order of the report.
// envHits(ctx, text, seen?) -> Promise<{hits}>: the secrets in the text of an env file, also in lines with a sign for a comment.
//   seen: one Map for many versions of such files, so that each name with its value, and each line, is judged only once
//   Stops with the code TIMEOUT when ctx.left() is over
import path from 'node:path'
import { finding } from '../finding.mjs'
import { statInside } from '../read.mjs'
import { envLines, joinedKeys } from '../secrets.mjs'
import { appOf, installedIn, isSamplePath, isTestPath, packagesIn } from '../test-paths.mjs'
import {
  certainIn, common, configFiles, ENV_FILE, fileOf, findIn, hitsIn, jsonStrings, lookAt, NOT_LISTED, parsed, pathOf, pause, resultOf, SECURITY, told, userFile, variableHits,
} from './config-common.mjs'
import { mcpConfig } from './config-mcp.mjs'
import { publicNames } from './config-names.mjs'
import { isRandom, nameKind, PREFIX } from './key-names.mjs'
import { fileNamed } from './work-common.mjs'

const PER_TURN = 200

// ---------------------------------------------------------------- permission-rules

const SETTINGS = /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/
const LISTS = ['allow', 'ask', 'deny']
// Characters for the numbers of rules: in the step, where each one that is left out stays, and in the text.
const RULES_IN_STEP = 350, RULES_IN_TEXT = 100

const permissionRules = {
  ...SECURITY, id: 'permission-rules',
  async run(ctx) {
    const { files, isWhole } = await configFiles(ctx, file => SETTINGS.test(file)), all = [...files, ...ownSettings(ctx)]
    const looked = await lookAt(ctx, all, (file, texts) => findIn(ctx, file, texts, text => settingsHits(ctx, text)), (file, secrets) => {
      // One value can be in a rule and elsewhere: two things to do.
      const placed = test => secrets.filter(({ hits }) => hits.some(test)).map(secret => ({ ...secret, hit: test(secret.hit) ? secret.hit : secret.hits.find(test) }))
      const inRules = placed(hit => hit.rules), others = placed(hit => !hit.rules)
      return [...(inRules.length ? [ruleFinding(file, inRules)] : []), ...(others.length ? [settingFinding(file, others)] : [])]
    })
    return resultOf(looked, isWhole ? targetsOf(all) : null, { notChecked: isWhole ? [] : [NOT_LISTED] })
  },
}

function ownSettings(ctx) {
  const usual = path.join(ctx.home, '.claude')
  const files = [userFile(ctx, 'user-settings', ctx.configDir, 'settings.json'), userFile(ctx, 'user-settings-local', ctx.configDir, 'settings.local.json')]
  // Claude Code writes this one when it is started in the home folder, wherever CLAUDE_CONFIG_DIR is.
  if (path.resolve(ctx.configDir) !== path.resolve(usual)) files.push(userFile(ctx, 'home-settings-local', usual, 'settings.local.json'))
  return files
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

// {shown, count}: '2 to 29, 31 (allow), 2 (deny)'. more: what to say of those that are too many for `max` characters.
function rulesOf(secrets, max, more) {
  const numbersIn = list => [...new Set(secrets.flatMap(({ hits }) => hits.filter(hit => hit.rules?.list === list).flatMap(hit => hit.rules.numbers)))].sort((a, b) => a - b)
  let count = 0, left = 0, length = 0
  const shown = LISTS.flatMap(list => {
    const words = []
    for (const [from, to] of rangesOf(numbersIn(list))) {
      const pieces = to > from + 1 ? [`${from} to ${to}`] : from === to ? [`${from}`] : [`${from}`, `${to}`], size = to - from + 1
      count += size
      length += pieces.join(', ').length + 2
      if (length > max) left += size
      else words.push(...pieces)
    }
    return words.length ? [`${words.join(', ')} (${list})`] : []
  }).join(', ')
  return { shown: left ? `${shown} and ${left} more${more}` : shown, count }
}

function rangesOf(numbers) {
  const ranges = []
  for (const n of numbers) {
    if (ranges.at(-1)?.[1] === n - 1) ranges.at(-1)[1] = n
    else ranges.push([n, n])
  }
  return ranges
}

// ~/ stands for the home folder in a path that is shown. A folder of the project with that name must not be taken for it.
const shownPath = ({ path: file, isUsers }) => (!isUsers && file.startsWith('~/') ? `./${file}` : file)

function ruleFinding(file, secrets) {
  const { shown, count } = rulesOf(secrets, RULES_IN_TEXT, '')
  return finding({
    ...common('permission-rules', file, secrets), path: shownPath(file), rule: 'rule', fix: 'drop-rule', fixFacts: { rules: rulesOf(secrets, RULES_IN_STEP, ', which the next scan will name,').shown },
    text: `Permission ${count === 1 ? 'rule' : 'rules'} ${shown} in ${fileNamed(shownPath(file))} ${count === 1 ? 'holds' : 'hold'} ${told(secrets)}`,
  })
}

const settingFinding = (file, secrets) => finding({
  ...common('permission-rules', file, secrets), path: shownPath(file), rule: 'setting', fix: 'revoke',
  fixFacts: { steps: `take the value out of ${fileNamed(shownPath(file))}, revoke it at its provider if it still works, and keep a new one outside the file, for example in the environment of your shell` },
  text: `${fileNamed(shownPath(file))} holds ${told(secrets)}`,
})

// ---------------------------------------------------------------- tracked-secrets

const KEY_FILE = /(?:^|\/)(?:id_[\w-]+|[^/]+\.(?:pem|key|p8|ppk))$/i
// These are locked with a password, so what is in them is not known.
const KEY_STORE = /(?:^|\/)[^/]+\.(?:p12|pfx|jks|keystore)$/i
// The key of debug builds is the same everywhere; a trust store holds certificates.
const HARMLESS_STORE = /(?:^|\/)(?:debug\.(?:keystore|jks)|cacerts[^/]*|[^/]*trust[-_]?store[^/]*)$/i
const LARGEST_KEY = 64 * 1024 // a larger binary file with the ending .key is a presentation
const LONGEST_RAW = 200
const PUTTY = /^PuTTY-User-Key-File-\d+:/, PUTTY_OPEN = /^Encryption: none\s*$/m

const trackedSecrets = {
  ...SECURITY, id: 'tracked-secrets',
  async run(ctx) {
    const { tracked } = await ctx.files(), packages = packagesIn(tracked.map(({ path: file }) => file))
    const isWanted = file => !(file.includes('node_modules/') && installedIn(file, { isEnv: ENV_FILE.test(file) })) && (ENV_FILE.test(file) || KEY_FILE.test(file) || (KEY_STORE.test(file) && !HARMLESS_STORE.test(file)))
    const files = tracked.filter(entry => isWanted(entry.path)).map(entry => ({ ...fileOf(ctx, entry.path, entry), kind: kindOf(entry.path), isTest: isTestData(packages, entry.path) }))
    // What is in a key store is not read.
    const read = files.map(file => (file.kind === 'store' ? { ...file, read: async () => ({ texts: [] }) } : file))
    const looked = await lookAt(ctx, read, (file, texts, refused) => findTracked(ctx, file, texts, refused), (file, secrets) => trackedFindings(file, secrets))
    return resultOf(looked, targetsOf(files))
  },
}

const kindOf = file => (ENV_FILE.test(file) ? 'env' : KEY_STORE.test(file) ? 'store' : 'key')
// A file with this ending is in use wherever it is; the name of a sample says that it is one.
const isTestData = (packages, file) => (/\.local$/i.test(file) ? isSamplePath(file) : isTestPath(file, appOf(packages, file)))

function findTracked(ctx, file, texts, refused) {
  if (file.kind === 'store') return findStore(ctx, file)
  if (file.kind === 'key' && ['binary', 'too-big'].includes(refused)) {
    const size = statInside(ctx.repo.top, file.path)?.size ?? 0
    if (size > LARGEST_KEY && /\.key$/i.test(file.path)) return { isSettled: true }
    if (size > 0 && size <= LARGEST_KEY) return findStore(ctx, file)
  }
  return findIn(ctx, file, texts, text => (file.kind === 'env' ? envHits(ctx, text) : keyHits(ctx, file.path, text)))
}

// What a framework ships, and what is made to be public, is no secret because of its look alone.
const isMeant = ({ certainty, kind, name = '' }) => certainty !== 'certain' && kind !== 'password-in-url' && PREFIX.test(name) && nameKind(name) === null

const MOST_SEEN = 50000, LONGEST_SEEN = 1000 // what is kept in `seen`: lines, and characters of one

export async function envHits(ctx, text, seen = new Map()) {
  const { now } = ctx, hits = []
  // The hash is taken once, too.
  const once = (key, judge) => {
    const known = seen.get(key)
    if (known) return known
    const found = judge().map(hit => ({ ...hit, hash: ctx.hash(hit.value) }))
    if (key.length <= LONGEST_SEEN && seen.size < MOST_SEEN) seen.set(key, found)
    return found
  }
  for (const [i, { name, value, line }] of [...envLines(text), ...commentedOut(text)].entries()) {
    if (i % PER_TURN === 0) await pause(ctx)
    for (const hit of once(`${name}=${value}`, () => variableHits(value, { name, now }).filter(hit => !isMeant(hit)))) hits.push({ ...hit, line })
  }
  await pause(ctx)
  // A key in a sentence, or over several lines without quotes, is no assignment.
  const known = new Set(hits.map(hit => hit.hash)), others = []
  // Of what is certain only a private key goes over several lines.
  if (text.includes('PRIVATE KEY')) others.push(...once(`\n${text}`, () => certainIn(text, now)))
  else for (const [i, line] of text.split('\n').entries()) {
    if (i % PER_TURN === PER_TURN - 1) await pause(ctx)
    for (const hit of once(`\n${line}`, () => certainIn(line, now))) others.push({ ...hit, line: i + 1 })
  }
  return { hits: [...hits, ...others.filter(hit => !known.has(hit.hash))] }
}

// `# DB_PASSWORD=...`: a sign in front of it hides nothing from whoever reads the file.
function commentedOut(text) {
  if (!text.includes('#')) return []
  return text.split('\n').flatMap((line, i) => {
    const [, rest] = line.match(/^[ \t]*#[# \t]*((?:export[ \t]+)?[A-Za-z_][\w.-]*[ \t]*=.*)$/) ?? []
    return rest ? envLines(rest).map(found => ({ ...found, line: i + 1 })) : []
  })
}

function keyHits(ctx, file, text) {
  if (PUTTY.test(text)) return { hits: PUTTY_OPEN.test(text) ? [{ kind: 'private-key', certainty: 'certain', value: text }] : [] }
  const hits = certainIn(text, ctx.now), value = text.trim()
  // config/master.key of Rails: one line, and nothing says what it is.
  if (!hits.length && /\.key$/i.test(file) && value.length <= LONGEST_RAW && isRandom(value)) hits.push({ kind: 'raw-key', certainty: 'look', value, line: 1 })
  return { hits }
}

async function findStore(ctx, file) {
  if (!file.entry.mode.startsWith('100')) return { isSettled: true }
  const hit = { kind: 'key-file', certainty: 'look', hash: ctx.hash(`file ${file.entry.oid}`) }
  return { ...await findIn(ctx, file, [{ where: 'staged', oid: file.entry.oid, text: '' }], async () => ({ hits: [hit] })), isSettled: true }
}

// Of test data only the token of a provider is loud.
function trackedFindings(file, secrets) {
  const isLoud = ({ hit }) => !file.isTest || (hit.certainty === 'certain' && hit.kind !== 'private-key')
  return [[true, secrets.filter(isLoud)], [false, secrets.filter(secret => !isLoud(secret))]].filter(([, list]) => list.length).map(([loud, list]) => trackedFinding(file, loud, list))
}

function trackedFinding(file, isLoud, secrets) {
  const named = fileNamed(file.path), isStore = secrets[0].hit.kind === 'key-file', isEnv = file.kind === 'env'
  const steps = `put a placeholder in place of the value in ${named}, and revoke the key at its provider`
  return finding({
    ...common('tracked-secrets', file, secrets), test: file.isTest, rule: !isLoud ? 'test-data' : isEnv ? 'env-file' : 'key-file',
    ...(isEnv && file.isTest ? { fix: 'revoke', fixFacts: { steps } } : { fix: 'ignore-file' }),
    text: isStore ? `${named} is in git and looks like a file with a private key; what is in it was not read` : `${named} is in git and holds ${told(secrets)}`,
  })
}

export const CONFIG = [permissionRules, mcpConfig, trackedSecrets, publicNames]
