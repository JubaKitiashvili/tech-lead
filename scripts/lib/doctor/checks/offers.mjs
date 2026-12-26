// scripts/lib/doctor/checks/offers.mjs
// What the report can hand over to a review: the sensitive files that the branch changes, and the last deep
// scan by the plugin Claude Security, whose reports lie in the project and are read as data.
//
// sensitiveBranch: Check, quick. It also sets facts.quickReady, which nextFor (../next.mjs) needs in every scan
// deepScan: Check, full. facts.deepScan = {state, text, date?, commits?, dirty?, changed?, unread?}:
//   state     'never'; 'scanned': the newest scan of the whole repository whose commit HEAD holds; 'other-branch'
//   date      yyyy-mm-dd. commits: how many HEAD has since. dirty: true when files were not committed then, null when
//             the scan did not know. changed: of a clean scan of HEAD, true when files are not as committed now,
//             null when git did not say
//   unread    reports that could not be read
// isSensitive(path) -> boolean: its name says that it has to do with logins, rights, money or secrets
import { createHash } from 'node:crypto'
import path from 'node:path'
import { childEnv, findTool } from '../exec.mjs'
import { finding } from '../finding.mjs'
import { listInside, readInside, statInside } from '../read.mjs'
import { isTestPath } from '../test-paths.mjs'
import { hereTarget, parsed, pause, SECURITY } from './config-common.mjs'
import { placesOf } from './github.mjs'
import { hereHash } from './repo-common.mjs'
import { byNul, count, DAY, fileNamed, shared, some, textOf } from './work-common.mjs'

// What is not as committed in the working folder: [path], latin1. The records of the plugin's own loop do not count.
const changesHere = ctx => shared(ctx, 'changes here', async () => {
  const files = []
  const onStdout = byNul(entry => { const file = entry.slice(3); if (!file.startsWith('.tech-lead/')) files.push(file) })
  await ctx.repo.git(['status', '--porcelain', '-z', '--untracked-files=normal', '--no-renames'], { onStdout, timeoutMs: ctx.left() / 2 })
  return files
})
// The same, or null when git does not say it in time.
const changesIfKnown = ctx => changesHere(ctx).catch(e => { if (e instanceof TypeError) throw e; return null })

// ---------------------------------------------------------------- sensitive-branch

// Whole words, or the beginnings of words that nothing harmless has.
const SENSITIVE = /^(?:auth(?!ors?$|ored$|oring$|orship$|entic$)|oauth|login|logout|signin|signup|sessions?$|permission|roles?$|rbac$|acls?$|rls$|polic(?:y|ies)$|payment|billing|checkout|webhook|secrets?$|tokens?$|crypto|encrypt|decrypt|password|passwd$|credential|jwts?$|csrf$|saml$|oidc$|sso$|[mt]fa$|totp$)|auth$/
const DESIGN = /^(?:design|themes?|styles?|colou?rs?|typography|spacing|palette)$/
const STYLES = /\.(?:css|scss|sass|less|styl)$|(?:^|\/)[^/]+\.tokens\.json$/i
const wordsOf = text => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean)

// Does each part of the path that says token also say design, or the one above or below it? One further away says nothing
// about the file: src/design/api/tokens.ts. Below tokens of a design are more of them: src/theme/tokens/token-types.ts.
function areDesign(file) {
  const parts = file.split('/').filter(part => !/^(?:src|lib)$/.test(part)).map(wordsOf)
  const isDesign = words => words?.some(word => DESIGN.test(word)), isToken = words => words?.some(word => /^tokens?$/.test(word))
  const known = i => [i - 1, i, i + 1].some(n => isDesign(parts[n])) || (isToken(parts[i - 1]) && known(i - 1))
  return parts.every((words, i) => !isToken(words) || known(i))
}

export function isSensitive(file) {
  if (isTestPath(file)) return false
  const words = wordsOf(file), found = words.filter(word => SENSITIVE.test(word))
  // Design tokens are colours and sizes.
  if (found.every(word => /^tokens?$/.test(word)) && (STYLES.test(file) || areDesign(file))) return false
  return found.length > 0
}

const ORIGIN = 'refs/remotes/origin/'
const MAX_BASES = 3

export const sensitiveBranch = {
  ...SECURITY, id: 'sensitive-branch', applies: ({ repo }) => repo.remotes.some(remote => remote.name === 'origin'),
  async run(ctx) {
    const [result] = await Promise.all([changesOnBranch(ctx), learnQuickReady(ctx)])
    return result
  },
}

async function changesOnBranch(ctx) {
  const { repo } = ctx, target = hereTarget(ctx, 'branch'), done = findings => ({ done: [{ target, findings }], targets: [target] })
  const open = (reason, text, fix) => ({ done: [], targets: null, notChecked: [{ reason, kind: 'needs-you', text, ...(fix && { fix }) }] })
  if (!repo.head) return done([]) // no commit yet
  const there = await commitAt(repo, `${ORIGIN}HEAD`)
  if (!there) {
    let main
    for (const name of ['main', 'master']) if (!main && await commitAt(repo, `${ORIGIN}${name}`)) main = name
    return open('no-default-branch', 'this clone does not know the default branch of origin, so the sensitive changes on this branch were not looked for',
      main ? `run \`git remote set-head origin ${main}\`` : 'run `git fetch origin`, then `git remote set-head origin --auto`')
  }
  const bases = await mergeBases(repo, there)
  if (!bases.length) return open('no-merge-base', 'this branch and the default branch of origin have no common commit in this clone, so its sensitive changes were not looked for', repo.shallow ? 'run `git fetch --unshallow origin`' : undefined)
  const versions = await changedSince(repo, bases), files = [...versions.keys()].filter(file => isSensitive(textOf(file))).sort()
  if (!files.length) return done([])
  const changes = await changesIfKnown(ctx), isChanged = new Set(changes), evidence = []
  for (const file of files) {
    if (isChanged.has(file)) await pause(ctx)
    // With the content: what was reviewed says nothing about what came later.
    evidence.push(hereHash(ctx, 'changed', file, isChanged.has(file) ? versionHere(repo, textOf(file)) : versions.get(file)))
  }
  const findings = [finding({
    // The branch is in the rule: what was reviewed on one says nothing about the next.
    check: 'sensitive-branch', group: 'security', rule: `branch ${repo.branch ?? ''}`, target, evidence, count: files.length, cls: 'important', fix: 'review',
    text: `${count(files.length, 'file')} for logins, rights, money or secrets changed on this branch since the default branch: ${some(files.map(file => fileNamed(textOf(file))))}; only committed changes were looked at`,
  })]
  if (changes) return done(findings)
  return { done: [], partial: [{ target, findings }], targets: [target], notChecked: [{ reason: 'not-listed', kind: 'needs-you', text: 'git could not list the uncommitted changes, so it is not known whether the sensitive files of this branch have changed since they were reviewed' }] }
}

// The id that git gives the file as it is now, so that committing it changes nothing. What is no text, or too big, is
// known by its size and date.
function versionHere({ top, head }, file) {
  const { ok, text, why } = readInside(top, file, { exact: true })
  if (why === 'missing') return GONE_HERE
  if (!ok) { const { size, mtimeMs } = statInside(top, file) ?? {}; return `${why} ${size} ${mtimeMs}` }
  return createHash(head.length === 40 ? 'sha1' : 'sha256').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex')
}
const GONE_HERE = 'gone'

async function commitAt({ git }, ref) {
  // 1: no such ref, or one that leads to no commit.
  try { return (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() } catch (e) { if (e.code === 1) return null; throw e }
}

async function mergeBases({ git }, there) {
  try { return (await git(['merge-base', '--all', there, 'HEAD'])).split('\n').filter(Boolean).slice(0, MAX_BASES) } catch (e) { if (e.code === 1) return []; throw e }
}

// Map of path (latin1) -> id: the files whose version at HEAD none of the bases has, and as 'gone' those that HEAD no longer
// has. What is as in one of the bases is on the default branch already.
async function changedSince({ git, head }, bases) {
  if (bases.includes(head)) return new Map()
  const now = await filesOf(git, head)
  let changed
  for (const base of bases) {
    const was = await filesOf(git, base), isChanged = file => now.get(file) !== was.get(file)
    changed = (changed ?? [...new Set([...now.keys(), ...was.keys()])]).filter(isChanged)
  }
  return new Map(changed.map(file => [file, now.get(file)?.split(' ')[2] ?? GONE_HERE]))
}

async function filesOf(git, commit) {
  const files = new Map()
  await git(['ls-tree', '-r', '-z', '--full-tree', commit], { onStdout: byNul(entry => { const tab = entry.indexOf('\t'); files.set(entry.slice(tab + 1), entry.slice(0, tab)) }) })
  return files
}

// What /tech-lead:quick asks for before it begins. When git does not say in time, it is not ready.
async function learnQuickReady(ctx) {
  const { repo, env } = ctx
  if (!placesOf(ctx).some(place => place.remote.name === 'origin' && place.kind === 'github')) return
  if (!findTool('gh', childEnv(env, repo.roots).PATH, repo.roots)) return
  const changes = await changesIfKnown(ctx)
  if (changes) ctx.facts.quickReady = !changes.length
}

// ---------------------------------------------------------------- deep-scan

const PLUGIN = 'claude-security@claude-plugins-official'
const SKILL = 'claude-security:claude-security'
const DEEP = Object.freeze({ wt: null, name: 'deep-scan' })
const REPORT = /^CLAUDE-SECURITY-\d{8}-\d{6}$/
const MAX_REPORTS = 100
const MAX_ASKED = 50 // commits that git is asked about
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export const deepScan = {
  ...SECURITY, id: 'deep-scan', when: 'full', timeoutMs: 15000,
  async run(ctx) {
    const { scans, unread } = await wholeScans(ctx), last = { ...await lastOf(ctx, scans), ...(unread && { unread }) }
    ctx.facts.deepScan = last
    const isInstalled = pluginIsInstalled(ctx), notChecked = []
    if (unread) notChecked.push({ reason: 'not-read', kind: 'not-available', text: `${count(unread, 'report')} of earlier deep scans could not be read` })
    if (isInstalled === false) notChecked.push({ reason: 'not-installed', kind: 'not-available', text: 'a deep security scan needs the plugin Claude Security, which is not installed', fix: `claude plugin install ${PLUGIN}` })
    let isFresh = last.state === 'scanned' && last.commits === 0 && last.dirty === undefined
    if (isFresh) {
      // Its own reports are new files.
      const changes = (await changesIfKnown(ctx))?.filter(file => !REPORT.test(file.split('/', 1)[0]))
      isFresh = changes?.length === 0
      if (!isFresh) Object.assign(last, changes ? { changed: true, text: `${last.text}, and files have changed since` } : { changed: null, text: `${last.text}; whether files have changed since is not known` })
    }
    const offers = isFresh || isInstalled === false ? [] : [{
      skill: SKILL, mode: 'ask', text: `${last.text}. A new one takes a while and runs many agents${isInstalled ? '' : '; whether the plugin is installed could not be read'}`,
    }]
    return { done: [{ target: DEEP, findings: [] }], targets: [DEEP], notChecked, offers }
  },
}

// Those of the whole repository, in every worktree, the newest first: {commit, at, dirty}.
async function wholeScans(ctx) {
  const reports = [], scans = []
  let unread = 0
  for (const { path: root, prunable } of ctx.repo.worktrees) {
    if (prunable) continue
    await pause(ctx)
    const { names, why } = listInside(root)
    if (why && why !== 'missing') unread++
    for (const name of names ?? []) if (REPORT.test(name)) reports.push({ root, name })
  }
  for (const { root, name } of reports.sort((a, b) => (a.name < b.name ? 1 : -1)).slice(0, MAX_REPORTS)) {
    await pause(ctx)
    const { names } = listInside(root, name)
    if (!names) { unread++; continue }
    for (const file of names.filter(n => /^CLAUDE-SECURITY-REVISION-.*\.json$/s.test(n))) {
      const { ok, text } = readInside(root, `${name}/${file}`), stamp = ok ? parsed(text).value : undefined
      if (stamp === null || typeof stamp !== 'object') unread++
      else scans.push(...wholeScan(stamp, ctx.now))
    }
  }
  return { unread, scans: scans.sort((a, b) => b.at - a.at) }
}

function wholeScan({ mode, scope, scan_prefix: prefix, generated_at: made, revision }, now) {
  const at = typeof made === 'string' ? Date.parse(made) : NaN
  const isWhole = mode === 'scan.full' && Array.isArray(scope) && !scope.length && prefix === '' && revision && !revision.sparse
  // It is null when the plugin could not ask git.
  const dirty = typeof revision?.dirty === 'boolean' ? revision.dirty : null
  // A report from the future says nothing about when.
  return isWhole && typeof revision.commit === 'string' && COMMIT.test(revision.commit) && at < now + DAY ? [{ commit: revision.commit, at, dirty }] : []
}

async function lastOf({ repo }, scans) {
  if (!scans.length) return { state: 'never', text: 'No deep security scan of the whole repository is on record here' }
  const day = at => new Date(at).toISOString().slice(0, 10)
  for (const { commit, at, dirty } of repo.head ? scans.slice(0, MAX_ASKED) : []) {
    if (!(await isInHead(repo, commit))) continue
    const commits = Number(await repo.git(['rev-list', '--count', `${commit}..HEAD`])), date = day(at)
    return { state: 'scanned', date, commits, ...(dirty !== false && { dirty }), text: `The last deep security scan was on ${date}, ${count(commits, 'commit')} ago${dirty ? ', with uncommitted changes' : dirty === null ? '; whether files were not committed then is not known' : ''}` }
  }
  const date = day(scans[0].at)
  return { state: 'other-branch', date, text: `The last deep security scan was on another branch on ${date}` }
}

async function isInHead({ git }, commit) {
  // 1: no ancestor. 128: this clone does not have the commit.
  try { await git(['merge-base', '--is-ancestor', commit, 'HEAD']); return true } catch (e) { if (e.code === 1 || e.code === 128) return false; throw e }
}

// undefined: the list could not be read.
function pluginIsInstalled({ configDir, repo }) {
  // The folder may be a link of the owner's own.
  const { ok, text, why } = readInside(path.join(configDir, 'plugins'), 'installed_plugins.json')
  if (!ok) return why === 'missing' ? false : undefined
  const { value } = parsed(text)
  if (value?.plugins === null || typeof value?.plugins !== 'object') return undefined
  const entries = Object.hasOwn(value.plugins, PLUGIN) ? [value.plugins[PLUGIN]].flat() : [], here = repo.worktrees.map(w => w.path)
  // For one project only: is it this one?
  return entries.some(entry => entry?.projectPath === undefined || here.includes(entry.projectPath))
}

export const OFFERS = [sensitiveBranch, deepScan]
