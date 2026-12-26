// scripts/lib/doctor/checks/github.mjs
// What the remotes of the repository say: a password or token in an address, and what GitHub knows about the
// repository. GitHub is asked only through `gh api`, with GET, in an empty folder. Of an alert only the
// fields named here are looked at; its texts, and what gh prints on stderr, go nowhere.
//
// remoteCredential: Check, quick: a password or token inside a fetch or push address, of a remote or one that a
//   branch or remote.pushDefault names itself
// github: Check, full: who can see each GitHub repository (facts.visibility, by the owner/repo of the address,
//   in lower case), and for the main one its open alerts and its default branch. The main one is `origin`;
//   when that is not on GitHub, or there is none, it is the only repository on GitHub that the remotes are fetched from.
//   The one that a remote pushes to, when that is another one, is asked only who can see it.
//   Targets: repository:<hash of the address's owner/repo>, and dependabot, secret-scanning, code-scanning and
//   branch, each with :<hash of the name that GitHub gives>. One that was not read to the end is not done
//   A Dependabot finding has `parts`, whose hashes are those of the packages check: ctx.hash('<advisory> <package>').
//   What that check reports for the same folder is taken out later, by joinRepeats, so nothing is
//   lost when it did not run
// placesOf(ctx) -> [{remote, url, kind, slug, isUnsure}]: where each remote is fetched from. slug: owner/repo in lower case, or
//   null. isUnsure: ssh did not say where its name leads, so it could be GitHub too
import { childEnv, withTempFolder } from '../exec.mjs'
import { finding } from '../finding.mjs'
import { parseRemote, sshHosts } from '../remote.mjs'
import { SECURITY } from './config-common.mjs'
import { byNul, fileNamed, named, quoted, some, textOf } from './work-common.mjs'

const CALL_MS = 10000
const SSH_MS = 3000
const AT_ONCE = 5
const MAX_PAGES = 5
const MAX_PLACES = 20 // alerts whose locations are asked for, one call each
const SLUG = /^(?!\.{1,2}\/)[\w.-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/

export const placesOf = ({ repo, resolveSshHost }) => repo.remotes.map(remote => placeAt(remote, remote.url, resolveSshHost))

function placeAt(remote, url, resolveSshHost) {
  let isUnsure = false
  const { kind, owner, repo: name } = parseRemote(url, host => {
    const answer = resolveSshHost(host)
    isUnsure = Boolean(answer?.unsure)
    return answer
  })
  const isHub = kind === 'github'
  return { remote, url, kind, isUnsure: isUnsure && !isHub, slug: isHub ? `${owner}/${name}`.toLowerCase() : null }
}

// The push addresses that lead to one more repository on GitHub, or may do so, with isPush: true.
async function pushPlacesOf({ env, repo, left }, places) {
  const all = repo.remotes.flatMap(remote => remote.pushUrls.filter(url => url !== remote.url).map(url => [remote, url]))
  if (!all.length) return []
  // The scan has asked ssh only about the addresses that are fetched from.
  const resolve = await sshHosts(all.map(([, url]) => url), { env, roots: repo.roots, timeoutMs: Math.min(SSH_MS, left()) })
  const known = new Set(places.map(place => place.slug)), found = new Map()
  for (const [remote, url] of all) {
    const place = placeAt(remote, url, resolve)
    if (place.isUnsure || (place.slug && !known.has(place.slug))) found.set(`${remote.name}\n${place.slug ?? url}`, { ...place, isPush: true })
  }
  return [...found.values()]
}
const placeName = ({ remote, isPush }) => `${isPush ? 'the push address of ' : ''}${named(remote.name)}`

const hasRemotes = ({ repo }) => repo.remotes.length > 0
const wordFor = name => (/^[\w.][\w.-]*$/.test(name) ? name : /^[-+]/.test(name) ? null : quoted(name))

// ---------------------------------------------------------------- remote-credential

const REMOTES = Object.freeze({ wt: null, name: 'remotes' })

export const remoteCredential = {
  ...SECURITY, id: 'remote-credential',
  applies: async ctx => hasRemotes(ctx) || (await addressSettings(ctx.repo)).length > 0,
  async run(ctx) {
    const settings = await addressSettings(ctx.repo), ofRemotes = settings.filter(s => !DIRECT[s.key])
    const findings = [
      ...ctx.repo.remotes.flatMap(remote => credentialFinding(ctx, remote, ofRemotes.filter(s => s.name === remote.name))),
      ...directFindings(ctx, settings.filter(s => DIRECT[s.key])),
    ]
    return { done: [{ target: REMOTES, findings }], targets: [REMOTES] }
  },
}

// Settings that hold the name of a remote or an address; `git push -u <address>` writes the first one.
const DIRECT = { remote: 'branch.<name>.remote', pushremote: 'branch.<name>.pushRemote', pushdefault: 'remote.pushDefault' }

// [{name, key: 'url'|'pushurl', or one of DIRECT, url}] as they are written, before a rule such as insteadOf
// changes them. name: of the remote or the branch; undefined for pushdefault.
async function addressSettings({ git }) {
  const out = []
  const onStdout = byNul(entry => {
    const [, name, key, url] = textOf(entry).match(/^(?:remote|branch)\.(?:([^\n]*)\.)?(url|pushurl|remote|pushremote|pushdefault)\n([\s\S]*)$/) ?? []
    if (key) out.push({ name, key, url })
  })
  const keys = '^(remote[.].*[.](url|pushurl)|branch[.].*[.](remote|pushremote)|remote[.]pushdefault)$'
  try { await git(['config', '-z', '--get-regexp', keys], { onStdout }) } catch (e) { if (e.code !== 1) throw e } // 1: none
  return out
}

// One finding for each branch, and one for the push default.
function directFindings(ctx, settings) {
  const held = settings.filter(s => parseRemote(s.url, ctx.resolveSshHost).credential)
  return [...Map.groupBy(held, s => s.name).values()].map(list => {
    const [{ name }] = list, all = [...new Set(list.map(s => s.url))], keys = some([...new Set(list.map(s => DIRECT[s.key]))])
    const whose = name === undefined ? 'The address to push to by default' : `An address in the settings of the branch ${named(name)}`
    return finding({
      check: 'remote-credential', group: 'security', rule: name === undefined ? 'push default' : `branch ${name}`, target: REMOTES, count: all.length, cls: 'important', fix: 'revoke',
      evidence: all.map(address => ctx.hash(`remote ${address}`)),
      text: `${whose} holds a password or token, readable for every program that can read the git settings`,
      fixFacts: { steps: `revoke it at its provider, and put the name of a remote in place of the address in the git setting ${keys}${name === undefined ? '' : ` of the branch ${named(name)}`}` },
    })
  })
}

const ADDRESS = { url: 'fetch address', pushurl: 'push address' }

function credentialFinding(ctx, { name, url, pushUrls }, settings) {
  const holds = address => parseRemote(address, ctx.resolveSshHost).credential
  const written = settings.filter(s => holds(s.url)), all = [...new Set([url, ...pushUrls, ...written.map(s => s.url)])].filter(holds)
  if (!all.length) return []
  // Which address: as written, or, where only a rule puts it in, as git uses it.
  const isInUse = { url: holds(url), pushurl: pushUrls.some(address => address !== url && holds(address)) }, inKey = (list, key) => list.filter(s => s.key === key).length
  const keys = Object.keys(ADDRESS).filter(key => (written.length ? inKey(written, key) : isInUse[key])), isSeveral = key => inKey(written, key) > 0 && inKey(settings, key) > 1
  const which = keys.map(key => (isSeveral(key) ? `${inKey(written, key)} of the ${inKey(settings, key)} ${ADDRESS[key]}es` : `the ${ADDRESS[key]}`)).join(' and ')
  const isOne = keys.length === 1 && inKey(written, keys[0]) < 2
  const steps = keys.some(isSeveral) ? 'revoke it at its provider, open the settings with git config --edit, and take it out of the address there; git remote set-url cannot change one of several'
    : written.length ? `revoke it at its provider, set ${which} without it, and let gh or the key chain do the login`
    : 'revoke it at its provider, and take it out of the insteadOf or pushInsteadOf rule in your git settings that puts it into the address'
  return [finding({
    check: 'remote-credential', group: 'security', rule: `remote ${name}`, target: REMOTES, count: all.length, cls: 'important', fix: 'revoke',
    evidence: all.map(address => ctx.hash(`remote ${address}`)),
    text: `${which[0].toUpperCase()}${which.slice(1)} of the remote ${named(name)} ${isOne ? 'holds' : 'hold'} a password or token, readable for every program that can read the git settings`,
    fixFacts: { steps, ...(all.length === 1 && written.length === 1 && cleanAddress(ctx, name, settings, written[0])) },
  })]
}

// For the only address that holds a key, else the command would leave a key behind. And only when it stands there once: with
// two of them set-url needs to be told which.
function cleanAddress(ctx, name, settings, held) {
  const word = wordFor(name)
  if (!word || settings.filter(s => s.key === held.key).length !== 1) return {}
  const { kind, owner, repo } = parseRemote(held.url, ctx.resolveSshHost)
  return kind === 'github' ? { command: `git remote set-url ${held.key === 'pushurl' ? '--push ' : ''}${word} https://github.com/${owner}/${repo}.git` } : {}
}

// ---------------------------------------------------------------- asking

// One sentence for each way in which there is no answer. EVERYWHERE: it is not about one question.
const EVERYWHERE = {
  'no-gh': { text: 'GitHub was not asked: the program gh is not on PATH outside this project', fix: 'install gh (https://cli.github.com), then run gh auth login' },
  'no-login': { text: 'GitHub was not asked: gh is not logged in to github.com', fix: 'gh auth login' },
  'bad-login': { text: 'GitHub did not accept the login of gh', fix: 'gh auth login, or renew GH_TOKEN when you use it' },
  'rate-limit': { text: "GitHub's limit of questions is used up for now", fix: 'scan again in an hour' },
  'no-answer': { text: 'no answer from GitHub', fix: 'look at the network, then scan again' },
}
const ABOUT_ONE = {
  timeout: { text: 'GitHub did not answer in time', fix: 'scan again' },
  unreadable: { text: 'an answer of GitHub was not in the form that the scan knows' },
  'too-many': { text: `GitHub has more alerts than the ${MAX_PAGES * 100} that were read`, fix: 'close old alerts on GitHub, then scan again' },
  'not-seen': { text: 'the active gh account cannot see this repository, or it is gone', fix: 'gh auth switch, or gh auth login with an account that can see it' },
}

function problemEntry({ problem, status }, about = '') {
  if (EVERYWHERE[problem]) return { reason: problem, kind: 'needs-you', ...EVERYWHERE[problem] }
  const { text, fix } = ABOUT_ONE[problem] ?? { text: `GitHub answered with status ${status}` }
  return { reason: problem, kind: 'needs-you', text: about ? `${text} (${about})` : text, ...(fix && { fix }) }
}

// ask(path) -> {json, next?} of a 200, or {problem, status?, message?}. message only to compare, never to show.
function asker(ctx, cwd) {
  const own = Object.fromEntries(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR'].filter(name => ctx.env[name]).map(name => [name, ctx.env[name]]))
  const env = { ...childEnv(ctx.env, ctx.repo.roots), ...own, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' }
  return async path => {
    let r
    try { r = await ctx.tool('gh', ['api', '--hostname', 'github.com', '-i', path], { env, cwd, timeoutMs: CALL_MS }) } catch (e) {
      if (e instanceof TypeError || e instanceof ReferenceError) throw e
      return { problem: e?.code === 'TIMEOUT' ? 'timeout' : 'unreadable' }
    }
    if (r.missing) return { problem: 'no-gh' }
    if (r.timedOut) return { problem: 'timeout' }
    if (r.code === 4) return { problem: 'no-login' }
    return answerIn(r)
  }
}

function answerIn({ code, stdout }) {
  const end = stdout.search(/\r?\n\r?\n/), head = end < 0 ? stdout : stdout.slice(0, end)
  const status = Number(head.match(/^HTTP\/[\d.]+ (\d{3})\b/)?.[1])
  if (!status) return { problem: 'no-answer' }
  if (status === 401) return { problem: 'bad-login' }
  let json = null
  try { json = JSON.parse(end < 0 ? '' : stdout.slice(end)) } catch { /* null */ }
  const header = name => head.split(/\r?\n/).find(line => line.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim()
  // The exit code too: an answer that was cut off is none.
  if (status === 200) return code === 0 && json !== null ? { json, next: nextPage(header('link')) } : { problem: 'unreadable' }
  const message = typeof json?.message === 'string' ? json.message : ''
  const isLimit = status === 429 || (status === 403 && (header('x-ratelimit-remaining') === '0' || header('retry-after') !== undefined || /rate limit/i.test(message)))
  return isLimit ? { problem: 'rate-limit' } : { problem: 'status', status, message }
}

// The place of the next page, as parameters for our own path: gh would send the login to any address.
function nextPage(link) {
  const address = link?.split(',').find(part => /;\s*rel="?next"?/.test(part))?.match(/<([^<>]*)>/)?.[1]
  if (address === undefined) return undefined
  let given
  try { given = new URL(address).searchParams } catch { return '' }
  return ['page', 'after'].filter(name => given.get(name)).map(name => `&${name}=${encodeURIComponent(given.get(name))}`).join('')
}

// {alerts, problem?, ...}: what the pages that were read hold, and why these are not all.
async function askAll(ask, path) {
  const alerts = []
  let page = ''
  for (let i = 0; i < MAX_PAGES; i++) {
    const { json, next, ...problem } = await ask(`${path}${page}`)
    if (problem.problem) return { alerts, ...problem }
    if (!Array.isArray(json)) return { alerts, problem: 'unreadable' }
    alerts.push(...json)
    if (next === undefined) return { alerts }
    if (next === '') return { alerts, problem: 'unreadable' }
    page = next
  }
  return { alerts, problem: 'too-many' }
}

async function eachOf(list, fn) {
  const out = []
  for (let i = 0; i < list.length; i += AT_ONCE) out.push(...await Promise.all(list.slice(i, i + AT_ONCE).map(fn)))
  return out
}

// ---------------------------------------------------------------- github

export const github = {
  ...SECURITY, id: 'github', when: 'full', needsNetwork: true, timeoutMs: 45000, applies: hasRemotes,
  async run(ctx) {
    const places = placesOf(ctx), all = [...places, ...await pushPlacesOf(ctx, places)], notChecked = elsewhere(all)
    const isAllKnown = !all.some(place => place.isUnsure || place.kind === 'unparsed')
    if (!all.some(place => place.slug)) return { done: [], targets: isAllKnown ? [] : null, notChecked }
    const main = mainOf(places), isAmbiguous = !main && places.some(place => place.slug)
    if (isAmbiguous) {
      const names = some(places.filter(place => place.slug).map(place => named(place.remote.name)))
      notChecked.push({ reason: 'no-origin', kind: 'needs-you', text: `${names} lead to several repositories on GitHub and none of them is called origin, so none was asked for its alerts`, fix: 'give the one that you work with the name origin (git remote rename)' })
    }
    return withTempFolder(async cwd => {
      const ask = asker(ctx, cwd), bySlug = Map.groupBy(all.filter(place => place.slug), place => place.slug)
      const repositories = await eachOf([...bySlug], async ([slug, list]) => {
        const answer = repositoryIn(await ask(`repos/${slug}`))
        if (!answer.problem) ctx.facts.visibility = { ...ctx.facts.visibility, [slug]: answer.visibility }
        return { slug, target: { wt: null, name: `repository:${ctx.hash(slug)}` }, places: list, ...answer }
      })
      const isMain = repository => repository.slug === main?.slug, failed = repositories.filter(repository => repository.problem)
      for (const repository of failed) notChecked.push(problemEntry(repository, isMain(repository) ? '' : some(repository.places.map(place => `${place.isPush ? 'push address of' : 'remote'} ${named(place.remote.name)}`))))
      const done = repositories.filter(repository => !repository.problem).map(repository => ({ target: repository.target, findings: renamed(ctx, repository) }))
      const own = repositories.find(repository => isMain(repository) && !repository.problem)
      const looked = own ? await lookAt(ctx, ask, own) : { done: [], partial: [], targets: [], collapsed: [], notChecked: [] }
      // One that this account cannot see is a fact about that repository; the rest means that nobody looked.
      const isBlind = !isAllKnown || isAmbiguous || failed.some(repository => isMain(repository) || repository.problem !== 'not-seen')
      return {
        done: [...done, ...looked.done], partial: looked.partial, collapsed: looked.collapsed,
        targets: isBlind ? null : [...repositories.map(repository => repository.target), ...looked.targets],
        notChecked: [...new Map([...notChecked, ...looked.notChecked].map(entry => [entry.text, entry])).values()],
      }
    }, { roots: ctx.repo.roots })
  },
}

function mainOf(places) {
  const onHub = places.filter(place => place.slug)
  return onHub.find(place => place.remote.name === 'origin') ?? (new Set(onHub.map(place => place.slug)).size === 1 ? onHub[0] : null)
}

function elsewhere(places) {
  const out = [], names = test => some(places.filter(test).map(placeName))
  const add = (test, entry) => { if (places.some(test)) out.push({ ...entry, text: entry.text(names(test)) }) }
  add(place => place.isUnsure, { reason: 'ssh-name', kind: 'needs-you', text: list => `cannot tell whether ${list} leads to github.com: ssh did not say where its address goes` })
  add(place => place.kind === 'unparsed', { reason: 'address', kind: 'not-available', text: list => `the address of ${list} has a form that the scan does not know, so nobody was asked about it` })
  add(place => !place.isUnsure && ['other-host', 'local'].includes(place.kind), { reason: 'other-host', kind: 'not-available', text: list => `${list} is not on github.com, so nobody was asked about alerts there` })
  return out
}

function repositoryIn({ json, ...answer }) {
  if (answer.problem) return answer.status === 404 ? { problem: 'not-seen' } : answer
  const { full_name: name, visibility, private: isPrivate, default_branch: branch, archived, fork, permissions } = json
  if (typeof name !== 'string' || !SLUG.test(name) || typeof isPrivate !== 'boolean') return { problem: 'unreadable' }
  return {
    name, branch, isArchived: archived === true, isFork: fork === true, isAdmin: permissions?.admin === true,
    visibility: isPrivate || !['public', undefined].includes(visibility) ? 'private' : 'public', // 'internal' is not public
  }
}

function renamed(ctx, { slug, name, places, target }) {
  if (name.toLowerCase() === slug) return []
  return places.map(({ remote, url: old, isPush }) => {
    const word = wordFor(remote.name), at = old.toLowerCase().lastIndexOf(slug), url = `${old.slice(0, at)}${name}${old.slice(at + slug.length)}`
    // With two push addresses set-url needs to be told which.
    const isPlain = word && at >= 0 && !parseRemote(old, ctx.resolveSshHost).credential && !(isPush && remote.pushUrls.length > 1)
    return finding({
      check: 'github', group: 'security', rule: `renamed ${remote.name}${isPush ? ' push' : ''}`, target, evidence: [ctx.hash(`renamed ${slug} ${name.toLowerCase()}`)], count: 1, cls: 'convenient', fix: 'github-setting',
      text: `The repository ${isPush ? `that the remote ${named(remote.name)} pushes to` : `of the remote ${named(remote.name)}`} has another name on GitHub now; the old address works only until somebody else takes the old name`,
      fixFacts: { steps: `set the ${isPush ? 'push ' : ''}address of the remote ${named(remote.name)} to github.com/${name}`, ...(isPlain && { command: `git remote set-url ${isPush ? '--push ' : ''}${word} ${url}` }) },
    })
  })
}

// ---------------------------------------------------------------- the main repository

const NOT_FOR_US = /not authorized/i
// Without secret_type GitHub lists the alerts of providers only; these have to be asked for by name. All names of the
// tables "Supported generic patterns" and "Supported AI-detected patterns" (read on 2026-12-26) in
// https://docs.github.com/en/code-security/reference/secret-security/supported-secret-scanning-patterns
// The parameter: https://docs.github.com/en/rest/secret-scanning/secret-scanning
const GENERIC = [
  'ec_private_key', 'generic_private_key', 'http_basic_authentication_header', 'http_bearer_authentication_header', 'mongodb_connection_string',
  'mysql_connection_url', 'openssh_private_key', 'password', 'pgp_private_key', 'postgres_connection_string', 'rsa_private_key',
].join(',')
const SECRETS = 'secret-scanning/alerts?state=open&per_page=100&hide_secret=true'
// Why there are no alerts: 'off', what an admin can switch on; 'none', nothing that this account can change;
// or undefined, which is no known answer.
const LISTS = [
  {
    name: 'dependabot', what: 'Dependabot alerts', paths: ['dependabot/alerts?state=open&per_page=100'], read: dependabotFindings,
    why: ({ status, message }, { isAdmin, isArchived }) => {
      if (status !== 403) return undefined
      if (/disabled/i.test(message)) return isAdmin && !isArchived ? 'off' : 'none'
      return NOT_FOR_US.test(message) || (isArchived && /archived/i.test(message)) ? 'none' : undefined
    },
  },
  {
    name: 'secret-scanning', what: 'secret scanning', paths: [SECRETS, `${SECRETS}&secret_type=${GENERIC}`], read: secretFindings,
    why: ({ status, message }, { visibility, isAdmin, isArchived }) => {
      if (status === 403) return visibility !== 'public' || NOT_FOR_US.test(message) ? 'none' : undefined
      if (status !== 404) return undefined
      // To an account without rights GitHub says 404, whatever the reason.
      if (visibility !== 'public' || !isAdmin) return 'none'
      return /disabled/i.test(message) ? (isArchived ? 'none' : 'off') : undefined
    },
  },
  {
    name: 'code-scanning', what: 'code scanning', paths: ['code-scanning/alerts?state=open&per_page=100'], read: codeFindings,
    why: ({ status, message }) => {
      if (status === 404) return /no analysis found/i.test(message) ? 'none' : undefined
      // A private repository without the paid feature: not enabled, or must be enabled first.
      return status === 403 && (NOT_FOR_US.test(message) || /(?:not|must be) enabled/i.test(message)) ? 'none' : undefined
    },
  },
]

// Several lists as one; an alert that stands in two of them counts once.
function joined([first, ...others]) {
  const known = new Set(first.map(alert => alert?.number))
  return [...first, ...others.flat().filter(alert => !known.has(alert?.number))]
}

async function lookAt(ctx, ask, repository) {
  const id = ctx.hash(repository.name.toLowerCase()), out = { done: [], partial: [], targets: [], collapsed: [], notChecked: [] }, off = []
  const targetOf = name => {
    const target = { wt: null, name: `${name}:${id}` }
    out.targets.push(target)
    return target
  }
  const list = async ({ name, what, paths, read, why }) => {
    const target = targetOf(name), answers = await Promise.all(paths.map(path => askAll(ask, `repos/${repository.name}/${path}`)))
    const alerts = joined(answers.map(answer => answer.alerts)), problem = answers.find(answer => answer.problem)
    // It is why there are no alerts only when each question was answered like that.
    const reasons = new Set(answers.map(answer => (answer.problem === 'status' && !answer.alerts.length ? why(answer, repository) : undefined)))
    const reason = reasons.size === 1 ? [...reasons][0] : undefined
    if (reason === 'off') off.push(what)
    else if (reason === 'none') out.notChecked.push({ reason: name, kind: 'not-available', text: `${what}: not in use for this repository on GitHub, or not shown to this account` })
    if (reason) return
    const { findings, collapsed = [], odd } = await read(ctx, { alerts, repository, target, ask })
    const gap = problem ?? (odd ? { problem: 'unreadable' } : null)
    if (gap) out.notChecked.push(problemEntry(gap, what))
    if (!gap) out.done.push({ target, findings })
    else if (findings.length) out.partial.push({ target, findings })
    out.collapsed.push(...collapsed.filter(entry => entry.count > 0))
  }
  const { visibility, isFork, isArchived } = repository
  await Promise.all([
    ...LISTS.map(list),
    // In a private repository the only one whom it would stop is the owner.
    ...(visibility === 'public' && !isFork && !isArchived ? [defaultBranch(ctx, ask, repository, targetOf('branch'), out)] : []),
  ])
  if (off.length) {
    const names = LISTS.map(({ what }) => what).filter(what => off.includes(what))
    out.notChecked.push({ reason: 'switched-off', kind: 'needs-you', text: `switched off for this repository on GitHub: ${some(names)}`, fix: 'switch on in the settings of the repository, under Advanced Security' })
  }
  return out
}

async function defaultBranch(ctx, ask, { name, branch, isAdmin }, target, { done, notChecked }) {
  // Only an admin can add a rule. The target is there all the same: an item that an admin's account found stays open.
  if (!isAdmin) return
  const answer = typeof branch === 'string' && branch ? await ask(`repos/${name}/branches/${encodeURIComponent(branch)}`) : { problem: 'unreadable' }
  const isProtected = answer.json?.protected
  if (typeof isProtected !== 'boolean') {
    notChecked.push(problemEntry(answer.problem ? answer : { problem: 'unreadable' }, 'protection of the default branch'))
    return
  }
  done.push({
    target, findings: isProtected ? [] : [finding({
      check: 'github', group: 'security', rule: 'unprotected', target, evidence: [ctx.hash(`unprotected ${name.toLowerCase()} ${branch}`)], count: 1, cls: 'convenient', fix: 'github-setting',
      text: `The default branch ${named(branch)} of this public repository has no protection: nothing stops a force-push or its deletion`,
      fixFacts: { steps: 'add a rule for the default branch in the settings of the repository, under Rules, that blocks force-pushes and deletion' },
    })],
  })
}

const isText = x => typeof x === 'string' && x !== ''
const base = { check: 'github', group: 'security' }

// Names of Python packages have one spelling in a lockfile, and several on GitHub.
const packageName = ({ name, ecosystem }) => (/^pip$/i.test(ecosystem) ? name.toLowerCase().replace(/[-_.]+/g, '-') : name)
const isMalware = ({ classification, cwes }) => classification === 'malware' || (Array.isArray(cwes) && cwes.some(cwe => /^CWE-(?:506|912)$/.test(cwe?.cwe_id)))
// GitHub says medium, npm moderate. A severity that nobody here knows may be high.
const isMild = ({ severity }) => ['low', 'medium', 'moderate'].includes(severity)

function dependabotFindings(ctx, { alerts, target }) {
  const manifests = new Map(), malware = new Map(), onlyDevelopment = new Set()
  let odd = false
  for (const alert of alerts) {
    const { security_advisory: advisory, dependency } = alert ?? {}, file = dependency?.manifest_path, id = advisory?.ghsa_id
    if (![file, id, dependency?.package?.name].every(isText)) { odd = true; continue }
    const name = packageName(dependency.package), entry = { file, name, id, hash: ctx.hash(`${id} ${name}`), severity: advisory.severity }
    const add = (map, key) => { if (map.has(key)) map.get(key).push(entry); else map.set(key, [entry]) }
    if (isMalware(advisory)) add(malware, JSON.stringify([file, name])) // it runs at the installation, so also for development
    else if (dependency.scope === 'development') onlyDevelopment.add(`${file}\n${entry.hash}`)
    else add(manifests, file)
  }
  const common = list => ({ ...base, family: 'package', target, path: list[0].file, count: list.length, fix: 'package', parts: list.map(({ hash, severity }) => ({ hash, severity })) })
  return {
    odd,
    findings: [
      ...[...malware.values()].map(list => finding({
        ...common(list), rule: `malware ${list[0].name}`, cls: 'urgent', seen: { package: list[0].name, advisory: [...new Set(list.map(x => x.id))].slice(0, 3).join(', '), severity: list[0].severity },
        text: `GitHub reports the package ${named(list[0].name)} in ${fileNamed(list[0].file)} as malware`,
        fixFacts: { steps: 'remove the package at once, and change every key that was on a computer where it was installed' },
      })),
      ...[...manifests.values()].map(list => finding({
        ...common(list), rule: 'alerts', cls: list.every(isMild) ? 'convenient' : 'important',
        // Not "N packages": one package can have several alerts.
        text: `GitHub reports more vulnerable packages in ${fileNamed(list[0].file)} (open alerts: {count}, worst: {worst})`,
        fixFacts: { steps: `update the packages in ${fileNamed(list[0].file)} that are named on GitHub under Security, Dependabot` },
      })),
    ],
    collapsed: [{ text: 'vulnerable packages that GitHub reports and only development uses', count: onlyDevelopment.size }],
  }
}

const VALIDITY = { active: ', still valid', inactive: ', no longer valid' }

// clsPublic goes by origin, which may be another repository than this one: so cls says it too.
async function secretFindings(ctx, { alerts, repository: { name, visibility }, target, ask }) {
  const known = alerts.filter(alert => Number.isSafeInteger(alert?.number) && alert.number > 0)
  const places = new Map(await eachOf(known.slice(0, MAX_PLACES), async ({ number }) => [number, placeIn(await ask(`repos/${name}/secret-scanning/alerts/${number}/locations?per_page=100`))]))
  return {
    odd: known.length < alerts.length,
    findings: known.map(({ number, secret_type: given, validity: state, created_at: created }) => {
      const type = isText(given) && /^[\w-]{1,80}$/.test(given) ? given.replaceAll('_', ' ') : 'unknown kind', validity = Object.hasOwn(VALIDITY, state) ? state : 'unknown'
      const date = isText(created) && /^\d{4}-\d\d-\d\d(?:T|$)/.test(created) ? created.slice(0, 10) : 'unknown'
      return finding({
        ...base, rule: `secret-alert ${number}`, target, evidence: [ctx.hash(`alert:${name.toLowerCase()}#${number}`)], count: 1, cls: visibility === 'public' ? 'urgent' : 'important', clsPublic: 'urgent', fix: 'revoke',
        seen: { number, type, validity, date, place: places.get(number) ?? 'not asked' },
        text: `GitHub found a leaked key in this repository (alert ${number}, ${type}, open since ${date}${VALIDITY[validity] ?? ''})`,
        fixFacts: { steps: `open alert ${number} on GitHub under Security, Secret scanning, revoke the key at its provider, and close the alert` },
      })
    }),
  }
}

// Fixed words for the kinds of place: commit, wiki_commit, issue_body, pull_request_review_comment ...
function placeIn({ json }) {
  if (!Array.isArray(json)) return 'not read'
  const words = json.map(entry => entry?.type).map(type => (!isText(type) ? 'other' : /comment/.test(type) ? 'comment' : ['wiki', 'commit', 'issue', 'pull_request', 'discussion'].find(word => type.startsWith(word))?.replace('_', ' ') ?? 'other'))
  return [...new Set(words)].sort().join(', ') || 'not read'
}

function codeFindings(ctx, { alerts, repository: { name }, target }) {
  const known = alerts.filter(alert => Number.isSafeInteger(alert?.number) && alert.rule && typeof alert.rule === 'object')
  const isSevere = ({ rule }) => ['high', 'critical'].includes(rule.security_severity_level), severe = known.filter(isSevere)
  return {
    odd: known.length < alerts.length,
    findings: [...Map.groupBy(severe, ({ rule }) => (isText(rule.id) ? rule.id : 'without a name'))].map(([rule, list]) => {
      const files = [...new Set(list.map(alert => alert.most_recent_instance?.location?.path).filter(isText))]
      return finding({
        // The only key whose next step is a change of the code with high stakes; `steps` says which.
        ...base, rule: `code ${rule}`, target, evidence: list.map(({ number }) => ctx.hash(`code:${name.toLowerCase()}#${number}`)), count: list.length, cls: 'important', fix: 'workflow',
        text: `GitHub code scanning reports a severe problem of the kind ${named(rule)} (open alerts: {count})${files.length ? ` in ${some(files.map(file => fileNamed(file)))}` : ''}`,
        fixFacts: { steps: 'open the alerts on GitHub under Security, Code scanning, and correct the code that they point at' },
      })
    }),
    collapsed: [{ text: 'less severe or not rated alerts of GitHub code scanning', count: known.length - severe.length }],
  }
}

export const GITHUB = [remoteCredential, github]
