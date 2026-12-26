// tests/doctor/github-fixture.mjs
// A gh on PATH that answers from a table, so that no test asks the real one or the network.
//
// SLUG, URL: made-up names. SECRET_TEXT: stands in every alert, header and stderr, and may come out nowhere
// fakeGh(t, answers) -> {bin, answer(table), calls()}: answers: {path: Answer}; path is what follows `repos/`. One without an
//   answer gets a 404. calls() -> [{args, cwd, inCwd, env}]
//   Answer = {status, body, headers?, exit?} of HTTP, or {exit, stdout?} without it, or {sleep: true}
// PATHS, at(name, slug?): the questions of the check, as keys for the table
// ok(body, headers?), no(status, message, headers?) -> Answer
// REPO(more?) -> the body for a repository. ALL_CLEAN(slug?, more?) -> a table in which nothing is found
// setUp(t, {answers, url, files, remotes: {name: url}}) -> {r, env, home, bin, calls, answer(table), run(ids, options?)}: a repository with
//   this gh in front; run -> the result of runChecks with those checks (and `checks`),
//   plus store, needs and missing (the two kinds of notChecked) and text: all of it as JSON. Each run is a second later
import fs from 'node:fs'
import path from 'node:path'
import { fakeHome, makeRepo, script, tempDir } from './fixture.mjs'
import { scanIn, unhurried } from './scan-fixture.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { runChecks } from '../../scripts/lib/doctor/run.mjs'

export const NOW = Date.parse('2026-12-24T10:00:00Z')
export const SLUG = 'example-org/demo'
export const URL = `https://github.com/${SLUG}.git`
export const SECRET_TEXT = 'words-of-an-alert'

const GH = `
import fs from 'node:fs'
const [, , here, ...args] = process.argv
fs.appendFileSync(here + '/calls', JSON.stringify({ args, cwd: process.cwd(), inCwd: fs.readdirSync('.'), env: process.env }) + '\\n')
process.stderr.write('gh: ${SECRET_TEXT} (HTTP 4xx)\\n')
const answer = JSON.parse(fs.readFileSync(here + '/answers.json', 'utf8'))[args.at(-1).replace(/^repos\\//, '')] ?? { status: 404, body: { message: 'Not Found' } }
if (answer.sleep) setInterval(() => {}, 1000)
else {
  const { status, headers = {}, body, stdout = '' } = answer
  const http = status && ['HTTP/2.0 ' + status + ' x', ...Object.entries({ 'X-Note': '${SECRET_TEXT}', ...headers }).map(([k, v]) => k + ': ' + v), '', typeof body === 'string' ? body : JSON.stringify(body)].join('\\r\\n')
  process.stdout.write(http || stdout)
  process.exitCode = answer.exit ?? (status === 200 ? 0 : 1)
}
`

export function fakeGh(t, answers = {}) {
  const bin = tempDir(t)
  fs.writeFileSync(path.join(bin, 'gh.mjs'), GH)
  script(path.join(bin, 'gh'), `exec '${process.execPath}' '${bin}/gh.mjs' '${bin}' "$@"`)
  const answer = table => fs.writeFileSync(path.join(bin, 'answers.json'), JSON.stringify(table))
  answer(answers)
  return { bin, answer, calls: () => (fs.existsSync(`${bin}/calls`) ? fs.readFileSync(`${bin}/calls`, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []) }
}

export const ok = (body, headers) => ({ status: 200, body, headers })
export const no = (status, message, headers) => ({ status, body: { message, documentation_url: SECRET_TEXT }, headers })
export const REPO = (more = {}) => ({ full_name: SLUG, private: false, visibility: 'public', default_branch: 'main', archived: false, fork: false, permissions: { admin: true }, description: SECRET_TEXT, ...more })
export const PATHS = {
  generic: 'secret-scanning/alerts?state=open&per_page=100&hide_secret=true&secret_type=ec_private_key,generic_private_key,http_basic_authentication_header,http_bearer_authentication_header,mongodb_connection_string,mysql_connection_url,openssh_private_key,password,pgp_private_key,postgres_connection_string,rsa_private_key',
  dependabot: 'dependabot/alerts?state=open&per_page=100', secrets: 'secret-scanning/alerts?state=open&per_page=100&hide_secret=true', code: 'code-scanning/alerts?state=open&per_page=100', branch: 'branches/main',
}
export const at = (name, slug = SLUG) => `${slug}/${PATHS[name] ?? name}`
export const ALL_CLEAN = (slug = SLUG, more = {}) => ({
  [slug]: ok(REPO({ full_name: slug, ...more })), [at('dependabot', slug)]: ok([]), [at('secrets', slug)]: ok([]), [at('generic', slug)]: ok([]), [at('code', slug)]: ok([]), [at('branch', slug)]: ok({ protected: true }),
})

export function setUp(t, { answers = ALL_CLEAN(), url = URL, files = { 'a.txt': 'a' }, remotes = {} } = {}) {
  const r = makeRepo(t, { files, remote: url }), home = fakeHome(t), gh = fakeGh(t, answers)
  for (const [name, address] of Object.entries(remotes)) r.git('remote', 'add', name, address)
  const env = { ...home.env, PATH: `${gh.bin}:${home.env.PATH}` }
  let now = NOW
  const run = async (ids, { checks = [], ...options } = {}) => {
    const wanted = [...CHECKS.filter(c => [ids].flat().includes(c.id)), ...checks]
    const { ctx, store } = await scanIn(r.dir, env, { now: now += 1000, order: [...checks, ...CHECKS].map(c => c.id), limitMs: 60000, ...options })
    const result = await runChecks(ctx, options.limitMs === undefined ? wanted.map(unhurried) : wanted)
    return { ...result, store, text: JSON.stringify(result), needs: result.notChecked.filter(n => n.kind === 'needs-you'), missing: result.notChecked.filter(n => n.kind === 'not-available') }
  }
  return { r, env, home, ...gh, run }
}
