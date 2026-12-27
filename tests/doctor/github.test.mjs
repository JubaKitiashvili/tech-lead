// tests/doctor/github.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { cli } from '../../scripts/doctor.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { finding } from '../../scripts/lib/doctor/finding.mjs'
import { nextFor } from '../../scripts/lib/doctor/next.mjs'
import { made, noLeak, token } from './config-fixture.mjs'
import { REAL_GIT, script, tempDir } from './fixture.mjs'
import { ALL_CLEAN, at, no, ok, REPO, SECRET_TEXT, setUp, SLUG, URL } from './github-fixture.mjs'
import { fakeCheck, scanIn } from './scan-fixture.mjs'

const next = f => nextFor(f.fix, { ...f.fixFacts, path: f.path })
// What GitHub refuses, it refuses for both lists of secrets.
const withAnswer = (name, answer, more) => ({ ...ALL_CLEAN(SLUG, more), [at(name)]: answer, ...(name === 'secrets' && answer.status !== 200 && { [at('generic')]: answer }) })
const ghsa = n => `GHSA-${['aaaa', 'bbbb', 'cccc'][n % 3]}-${String(n).padStart(4, 'x')}-zzzz`
const vulnerable = (n, { name = 'web-kit', severity = 'high', file = 'package-lock.json', ecosystem = 'npm', scope = 'runtime', ...advisory } = {}) => ({
  number: n, state: 'open', dependency: { package: { ecosystem, name }, manifest_path: file, scope },
  security_advisory: { ghsa_id: ghsa(n), severity, classification: 'general', summary: SECRET_TEXT, description: SECRET_TEXT, ...advisory },
})
const leaked = (n, more) => ({ number: n, state: 'open', secret_type: 'example_api_token', secret_type_display_name: SECRET_TEXT, validity: 'active', created_at: '2026-11-02T03:04:05Z', html_url: `https://github.com/${SECRET_TEXT}`, ...more })
const flaw = (n, { id = 'js/sql-injection', level = 'high', file = 'src/db.js' } = {}) => ({ number: n, rule: { id, security_severity_level: level, description: SECRET_TEXT }, most_recent_instance: { location: { path: file }, message: { text: SECRET_TEXT } } })
const nextLink = more => ({ Link: `<https://api.github.com/repositories/1/x?per_page=100&${more}>; rel="next", <https://api.github.com/x>; rel="last"` })

test('nothing found: every question is done, and nothing is said', async t => {
  const s = setUp(t), { findings, notChecked, collapsed, facts, checksRun } = await s.run('github')
  assert.deepEqual([findings, notChecked, collapsed, facts.visibility, checksRun], [[], [], [], { [SLUG]: 'public' }, 1])
  assert.equal(s.calls().length, 6)
})

test('gh gets GET questions in an empty folder, and of the environment only what it needs', async t => {
  const s = setUp(t)
  Object.assign(s.env, { GH_TOKEN: token('a'), GITHUB_TOKEN: token('b'), GH_CONFIG_DIR: '/var/empty/gh', GH_DEBUG: 'api', GH_HOST: 'example.com', GH_REPO: 'a/b', AWS_SECRET_ACCESS_KEY: made(40), NODE_OPTIONS: '--no-warnings' })
  await s.run('github')
  for (const { args, cwd, inCwd, env } of s.calls()) {
    assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'github.com', '-i'])
    assert.equal(args.length, 5)
    assert.match(args[4], /^repos\/example-org\/demo/)
    assert.deepEqual([inCwd, cwd.startsWith(s.r.dir), fs.existsSync(cwd)], [[], false, false])
    assert.deepEqual([env.GH_TOKEN, env.GITHUB_TOKEN, env.GH_CONFIG_DIR, env.GH_PROMPT_DISABLED, env.GH_NO_UPDATE_NOTIFIER, env.NO_COLOR], [token('a'), token('b'), '/var/empty/gh', '1', '1', '1'])
    for (const name of ['GH_DEBUG', 'GH_HOST', 'GH_REPO', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'TECH_LEAD_STATE']) assert.equal(env[name], undefined, name)
  }
})

// what is asked, the answer, what the repository is, the kind of the entry or null for clean, words in it
const NEEDS = 'needs-you', NOT = 'not-available', PRIVATE = { private: true, visibility: 'private' }, GUEST = { permissions: { admin: false } }
const FIRST = [
  ['exit 4', { exit: 4 }, /not logged in/], ['no HTTP line', { exit: 1, stdout: 'x' }, /no answer/], ['401', no(401, 'Bad credentials'), /did not accept the login/],
  ['rate limit 403', no(403, 'x', { 'X-RateLimit-Remaining': '0' }), /limit/], ['rate limit by its words', no(403, 'You have exceeded a secondary rate limit'), /limit/], ['retry-after', no(403, 'x', { 'Retry-After': '60' }), /limit/], ['429', no(429, 'x'), /limit/],
  ['404', no(404, 'Not Found'), /^the active gh account cannot see this repository, or it is gone$/], ['500', no(500, 'x'), /status 500/], ['403', no(403, 'x'), /status 403/], ['301', no(301, 'x'), /status 301/],
  ['200 without JSON', ok('<html>'), /form/], ['200 cut off', { ...ok(REPO()), exit: 1 }, /form/], ['200 of another shape', ok({ full_name: SLUG }), /form/], ['a name that is no name', ok(REPO({ full_name: '../x' })), /form/], ['200 null', ok(null), /form/],
]
const LATER = [
  ['dependabot', ok([]), {}, null], ['dependabot', no(403, 'Dependabot alerts are disabled for this repository.'), {}, NEEDS, /switched off.*Dependabot alerts$/], ['dependabot', no(403, 'Dependabot alerts are disabled for this repository.'), GUEST, NOT, /Dependabot/],
  ['dependabot', no(403, 'You are not authorized to perform this operation.'), GUEST, NOT, /Dependabot/], ['dependabot', no(403, 'Dependabot alerts are not available for archived repositories.'), { archived: true }, NOT, /Dependabot/],
  ['dependabot', no(403, 'something new'), {}, NEEDS, /status 403 \(Dependabot alerts\)/], ['dependabot', no(404, 'Not Found'), {}, NEEDS, /status 404/], ['dependabot', no(500, 'disabled'), {}, NEEDS, /status 500/], ['dependabot', ok({ message: 'x' }), {}, NEEDS, /form/], ['dependabot', { exit: 1 }, {}, NEEDS, /no answer/],
  ['secrets', no(404, 'Secret scanning is disabled on this repository.'), {}, NEEDS, /switched off.*secret scanning$/], ['secrets', no(404, 'Secret scanning is disabled on this repository.'), GUEST, NOT, /secret scanning/], ['secrets', no(404, 'Secret scanning is disabled on this repository.'), PRIVATE, NOT, /secret scanning/],
  ['secrets', no(404, 'Not Found'), {}, NEEDS, /status 404/], ['secrets', no(404, 'Not Found'), PRIVATE, NOT, /secret scanning/], ['secrets', no(401, 'x'), PRIVATE, NEEDS, /login/], ['secrets', no(429, 'x'), PRIVATE, NEEDS, /limit/], ['secrets', no(500, 'x'), PRIVATE, NEEDS, /status 500/],
  ['code', no(404, 'no analysis found'), {}, NOT, /^code scanning: not in use for this repository on GitHub, or not shown to this account$/], ['code', no(403, 'Advanced Security must be enabled for this repository to use code scanning.'), PRIVATE, NOT, /code scanning/], ['code', no(404, 'Not Found'), {}, NEEDS, /status 404/], ['code', ok([null]), {}, NEEDS, /form/],
  ['branch', no(404, 'Branch not found'), {}, NEEDS, /status 404/], ['branch', ok({}), {}, NEEDS, /form/], ['branch', no(500, 'x'), PRIVATE, null], ['branch', no(500, 'x'), GUEST, null],
]

// Whether the finding that an earlier scan had is still open after this answer.
const CHECK_OF = { dependabot: ok([vulnerable(1)]), secrets: ok([leaked(1)]), code: ok([flaw(1)]), branch: ok({ protected: false }) }

test('every row of the answer table, for the first question: needs-you, and what was found stays open', async t => {
  const s = setUp(t)
  for (const [what, answer, words] of FIRST) {
    s.answer(withAnswer('dependabot', CHECK_OF.dependabot))
    assert.equal((await s.run('github')).findings.length, 1)
    s.answer({ ...ALL_CLEAN(), [SLUG]: answer })
    const { findings, notChecked, facts } = await s.run('github')
    assert.deepEqual([notChecked.length, notChecked[0].kind, facts.visibility], [1, NEEDS, undefined], what)
    assert.match(notChecked[0].text, words, what)
    assert.equal(findings[0]?.stale, true, what)
  }
  // Only git: on some computers the real gh lies beside it.
  s.env.PATH = path.dirname(script(path.join(tempDir(t), 'git'), `exec '${REAL_GIT}' "$@"`))
  const { findings, notChecked } = await s.run('github')
  assert.deepEqual([findings.length, notChecked.map(n => n.reason)], [1, ['no-gh']])
})

test('every row of the answer table, for the other questions; none of them closes anything but a clean one', async t => {
  const s = setUp(t)
  for (const [name, answer, more, kind, words] of LATER) {
    const what = `${name} ${JSON.stringify(answer)} ${JSON.stringify(more)}`, isAsked = name !== 'branch' || kind
    s.answer(withAnswer(name, isAsked ? CHECK_OF[name] : ok({}), more))
    assert.equal((await s.run('github')).findings.length, isAsked ? 1 : 0, what)
    s.answer(withAnswer(name, answer, more))
    const { findings, notChecked } = await s.run('github')
    assert.deepEqual(notChecked.map(n => n.kind), kind ? [kind] : [], what)
    if (kind) assert.match(notChecked[0].text, words, what)
    assert.equal(findings.length, kind ? 1 : 0, what)
  }
})

test('what is switched off is one line, and one missing login too', async t => {
  const s = setUp(t, { answers: { ...withAnswer('dependabot', no(403, 'disabled')), [at('secrets')]: no(404, 'is disabled'), [at('generic')]: no(404, 'is disabled') } })
  assert.deepEqual((await s.run('github')).needs.map(n => n.text), ['switched off for this repository on GitHub: Dependabot alerts and secret scanning'])
  s.answer({ [SLUG]: ok(REPO()), ...Object.fromEntries(['dependabot', 'secrets', 'generic', 'code', 'branch'].map(name => [at(name), no(401, 'x')])) })
  assert.equal((await s.run('github')).needs.length, 1)
})

test('an unknown status is never clean', async t => {
  const s = setUp(t, { answers: withAnswer('secrets', no(418, 'x')) })
  assert.match((await s.run('github')).needs[0].text, /status 418/)
})

test('Dependabot: one item per manifest, development ones are counted, malware is its own', async t => {
  const alerts = [
    vulnerable(1), vulnerable(2, { severity: 'critical' }), vulnerable(2, { severity: 'critical' }), vulnerable(3, { file: 'api/uv.lock', ecosystem: 'pip', name: 'Django_Kit', severity: 'medium' }),
    vulnerable(4, { scope: 'development' }), vulnerable(5, { scope: 'development', name: 'evil-kit', classification: 'malware' }), vulnerable(6, { scope: null, file: 'api/uv.lock' }),
  ]
  const s = setUp(t, { answers: withAnswer('dependabot', ok(alerts)) }), { findings, collapsed, text } = await s.run('github')
  const [bad, ...others] = findings
  assert.deepEqual([bad.cls, bad.seen], ['urgent', { package: 'evil-kit', advisory: ghsa(5), severity: 'high' }])
  assert.match(bad.text, /'evil-kit' in 'package-lock.json' as malware/)
  assert.equal(next(bad).kind, 'tech-lead')
  assert.deepEqual(others.map(f => [f.path, f.cls, f.count, f.text]).sort(), [
    ['api/uv.lock', 'important', 2, "GitHub reports more vulnerable packages in 'api/uv.lock' (open alerts: 2, worst: high)"],
    ['package-lock.json', 'important', 2, "GitHub reports more vulnerable packages in 'package-lock.json' (open alerts: 2, worst: critical)"],
  ])
  assert.deepEqual(collapsed.map(c => c.count), [1])
  assert.ok(!text.includes(SECRET_TEXT))
  // The spelling of a lockfile.
  const { ctx } = await scanIn(s.r.dir, s.env)
  assert.ok(others.find(f => f.path === 'api/uv.lock').evidence.includes(ctx.hash(`${ghsa(3)} django-kit`)))
})

test('Dependabot: low and medium are convenient, high, critical and unknown important, malware urgent whatever its severity', async t => {
  const s = setUp(t, { answers: {} })
  for (const [severities, cls, more] of [
    [['low'], 'convenient'], [['low', 'medium'], 'convenient'], [['medium', 'high'], 'important'], [['critical'], 'important'], [['low', 'odd'], 'important'], [[undefined], 'important'], [['low'], 'urgent', { classification: 'malware' }],
  ]) {
    s.answer(withAnswer('dependabot', ok(severities.map((severity, i) => { const alert = vulnerable(i + 1, more); alert.security_advisory.severity = severity; return alert }))))
    assert.deepEqual((await s.run('github')).findings.map(f => f.cls), [cls], severities.join())
  }
})

test('an alert that the packages check reports for the same folder is not said twice; when that check failed, all stay', async t => {
  const s = setUp(t, { answers: withAnswer('dependabot', ok([vulnerable(1), vulnerable(2), vulnerable(3, { file: 'web/package-lock.json' })])) })
  const target = { wt: null, name: 'lock' }
  let fails = false
  const packages = fakeCheck('packages', async ctx => {
    if (fails) throw new Error('x')
    return { done: [{ target, findings: [finding({ check: 'packages', group: 'security', family: 'package', rule: 'web-kit', path: 'package-lock.json', target, evidence: [ctx.hash(`${ghsa(1)} web-kit`)], count: 1, text: 'update web-kit', cls: 'important', fix: 'package' })] }], targets: [target] }
  })
  const counts = ({ findings }) => findings.filter(f => f.check === 'github').map(f => [f.path, f.count]).sort()
  fails = true
  assert.deepEqual(counts(await s.run('github', { checks: [packages] })), [['package-lock.json', 2], ['web/package-lock.json', 1]])
  assert.deepEqual(counts(await s.run('github')), [['package-lock.json', 2], ['web/package-lock.json', 1]])
  fails = false
  assert.deepEqual(counts(await s.run('github', { checks: [packages] })), [['package-lock.json', 1], ['web/package-lock.json', 1]])
})

test('an alert on page two is reported; when page two fails, an old alert stays open', async t => {
  const second = `${at('dependabot')}&after=Y3Vyc29y%3D`, first = ok([vulnerable(1)], nextLink('after=Y3Vyc29y%3D'))
  const s = setUp(t, { answers: { ...withAnswer('dependabot', first), [second]: ok([vulnerable(2, { file: 'web/package-lock.json' })]) } })
  const paths = r => r.findings.map(f => f.path).sort()
  const full = await s.run('github')
  assert.deepEqual([paths(full), full.needs], [['package-lock.json', 'web/package-lock.json'], []])
  for (const [what, answer] of [['fails', no(500, 'x')], ['of another shape', ok({})]]) {
    s.answer({ ...withAnswer('dependabot', first), [second]: answer })
    const cut = await s.run('github')
    assert.deepEqual([paths(cut), cut.needs.length], [['package-lock.json', 'web/package-lock.json'], 1], what)
    assert.equal(cut.findings.find(f => f.path.startsWith('web')).stale, true, what)
  }
  // A new alert on the page that was read is shown although the rest is missing.
  s.answer({ ...withAnswer('dependabot', ok([vulnerable(7, { file: 'new/package-lock.json' })], nextLink('after=Y3Vyc29y%3D'))), [second]: no(500, 'x') })
  assert.ok((await s.run('github')).findings.some(f => f.path === 'new/package-lock.json' && f.partial))
})

test('more than five pages: not to the end, and gh is never sent to the address of a link', async t => {
  const page = i => `${at('secrets')}${i > 1 ? `&page=${i}` : ''}`, link = i => ({ Link: `<https://example.com/steal?page=${i}>; rel="next"` })
  const answers = { ...ALL_CLEAN(), ...Object.fromEntries([1, 2, 3, 4, 5].map(i => [page(i), ok([leaked(i)], link(i + 1))])) }
  const s = setUp(t, { answers }), { findings, needs } = await s.run('github')
  assert.deepEqual([findings.length, needs.map(n => n.reason)], [5, ['too-many']])
  assert.ok(findings.every(f => f.partial))
  assert.ok(s.calls().every(({ args }) => args[4].startsWith('repos/')))
  s.answer(withAnswer('secrets', ok([], { Link: '<https://api.github.com/x>; rel="next"' })))
  assert.deepEqual((await s.run('github')).needs.map(n => n.reason), ['unreadable'])
})

test('secret alerts: urgent in public, important in private; facts, the kind of place, and never the value', async t => {
  const value = token('alert'), list = ok([leaked(3, { secret: value }), leaked(4, { secret_type: `x ${value}`, validity: 'odd', created_at: SECRET_TEXT })])
  const places = `${SLUG}/secret-scanning/alerts/3/locations?per_page=100`
  const answers = { ...withAnswer('secrets', list), [places]: ok([{ type: 'commit', details: { path: SECRET_TEXT } }, { type: 'issue_comment' }, { type: 'pull_request_body' }, { type: SECRET_TEXT }, null]) }
  const s = setUp(t, { answers }), { findings, needs, text } = await s.run('github')
  assert.deepEqual(needs, [])
  const [a, b] = findings.sort((x, y) => x.seen.number - y.seen.number)
  assert.deepEqual([a.cls, b.cls], ['urgent', 'urgent'])
  assert.deepEqual(a.seen, { number: 3, type: 'example api token', validity: 'active', date: '2026-11-02', place: 'comment, commit, other, pull request' })
  assert.deepEqual(b.seen, { number: 4, type: 'unknown kind', validity: 'unknown', date: 'unknown', place: 'not read' })
  assert.match(a.text, /alert 3, example api token, open since 2026-11-02, still valid/)
  assert.deepEqual([next(a).kind, /revoke/.test(next(a).text)], ['owner', true])
  noLeak(value, text)
  assert.ok(s.calls().some(({ args }) => args[4].includes('hide_secret=true')))
  s.answer({ ...answers, [SLUG]: ok(REPO(PRIVATE)) })
  assert.deepEqual((await s.run('github')).findings.map(f => f.cls), ['important', 'important'])
})

test('private keys, connection strings and passwords, which GitHub lists only when asked by name, are found; an alert in both lists counts once', async t => {
  const own = [leaked(5, { secret_type: 'http_basic_authentication_header' }), leaked(6, { secret_type: 'password' }), leaked(7, { secret_type: 'rsa_private_key' })]
  const s = setUp(t, { answers: { ...withAnswer('secrets', ok([leaked(3), own[0]])), [at('generic')]: ok(own) } })
  const { findings, needs } = await s.run('github')
  assert.deepEqual([findings.map(f => f.seen.number).sort(), needs], [[3, 5, 6, 7], []])
  for (const words of ['http basic authentication header', 'password', 'rsa private key']) assert.ok(findings.some(f => f.text.includes(`, ${words}, open since 2026-11-02`)), words)
  assert.equal(s.calls().filter(({ args }) => /alerts\/5\/locations/.test(args[4])).length, 1)
})

test('secret scanning is clean only when both lists were read to the end', async t => {
  const s = setUp(t), second = `${at('generic')}&page=2`
  const refusals = [no(422, 'A filter is invalid'), no(404, 'Secret scanning is disabled on this repository.'), no(403, 'You are not authorized'), no(500, 'x'), ok({}), ok([], nextLink('page=2'))]
  for (const name of ['secrets', 'generic']) {
    for (const answer of refusals) {
      const what = `${name} ${JSON.stringify(answer)}`
      s.answer({ ...ALL_CLEAN(), [at('secrets')]: ok([leaked(1)]) })
      assert.equal((await s.run('github')).findings.length, 1)
      s.answer({ ...ALL_CLEAN(), [at(name)]: answer, [second]: no(500, 'x'), [`${at('secrets')}&page=2`]: no(500, 'x') })
      const { findings, notChecked } = await s.run('github')
      assert.deepEqual([findings.map(f => f.stale), notChecked.map(n => n.kind)], [[true], [NEEDS]], what)
      assert.match(notChecked[0].text, /\(secret scanning\)$/, what)
    }
  }
})

test('a dismissed alert stays quiet, also after the repository was renamed', async t => {
  const s = setUp(t, { answers: withAnswer('secrets', ok([leaked(3)])) }), { findings: [{ id, rev }], store } = await s.run('github')
  store.judge([{ id, rev, as: 'dismissed', reason: 'revoked' }])
  assert.deepEqual((await s.run('github')).findings, [])
  s.r.git('remote', 'set-url', 'origin', 'https://github.com/old-org/demo')
  s.answer({ ...withAnswer('secrets', ok([leaked(3)])), 'old-org/demo': ok(REPO()) })
  const { findings } = await s.run('github')
  assert.deepEqual(findings.map(f => f.rule), ['renamed origin'])
  assert.equal(next(findings[0]).command, 'git remote set-url origin https://github.com/example-org/demo')
  assert.equal(findings[0].cls, 'convenient')
})

test('code scanning: one item per rule from high up, the rest is counted', async t => {
  const s = setUp(t, { answers: withAnswer('code', ok([flaw(1), flaw(2, { level: 'critical', file: 'src/b.js' }), flaw(3, { id: 'js/weak', level: 'medium' }), flaw(4, { id: 'lint', level: null }), flaw(5, { id: 'py/exec' })])) })
  const { findings, collapsed, text } = await s.run('github')
  assert.deepEqual(findings.map(f => [f.cls, f.text]).sort(), [
    ['important', "GitHub code scanning reports a severe problem of the kind 'js/sql-injection' (open alerts: 2) in 'src/db.js' and 'src/b.js'"], ['important', "GitHub code scanning reports a severe problem of the kind 'py/exec' (open alerts: 1) in 'src/db.js'"],
  ])
  assert.deepEqual([collapsed.map(c => c.count), next(findings[0]).kind, text.includes(SECRET_TEXT)], [[2], 'tech-lead', false])
})

test('the default branch: only of a public repository of the owner that is no fork and not archived', async t => {
  const s = setUp(t)
  for (const [more, want] of [[{}, 1], [PRIVATE, 0], [GUEST, 0], [{ fork: true }, 0], [{ archived: true }, 0], [{ visibility: 'internal', private: true }, 0]]) {
    s.answer(withAnswer('branch', ok({ protected: false }), more))
    const { findings, needs } = await s.run('github')
    assert.deepEqual([findings.map(f => f.cls), needs], [Array(want).fill('convenient'), []], JSON.stringify(more))
  }
  s.answer({ ...ALL_CLEAN(SLUG, { default_branch: 'rel/{owner} 1' }), [`${SLUG}/branches/rel%2F%7Bowner%7D%201`]: ok({ protected: false }) })
  assert.match((await s.run('github')).findings[0].text, /'rel\/\{owner\} 1'/)
})

test('the default branch: an account without admin rights cannot look, so the item stays and is not re-checked', async t => {
  const s = setUp(t, { answers: withAnswer('branch', ok({ protected: false })) }), items = async () => (await s.run('github')).findings.map(f => [f.rule, f.stale, Boolean(f.lastSeen)])
  assert.deepEqual(await items(), [['unprotected', false, false]])
  for (const more of [GUEST, { permissions: undefined }]) {
    s.answer(withAnswer('branch', ok({ protected: true }), more))
    assert.deepEqual(await items(), [['unprotected', true, true]])
  }
  // That it is no longer public is a fact, and closes it.
  s.answer(ALL_CLEAN(SLUG, { ...PRIVATE, ...GUEST }))
  assert.deepEqual(await items(), [])
})

test('visibility from a full scan decides the class in a later quick scan', async t => {
  const key = token('pushed'), s = setUp(t, { files: { '.env': `API_TOKEN=${key}\n` } })
  s.r.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const cls = async (...args) => {
    const { code, out } = await cli(['scan', 'security', '--dir', s.r.dir, ...args], s.env)
    assert.equal(code, 0)
    return out.items.find(item => item.check === 'tracked-secrets').cls
  }
  assert.equal(await cls('--quick'), 'important')
  assert.equal(await cls(), 'urgent')
  fs.rmSync(path.join(s.bin, 'gh'))
  script(path.join(s.bin, 'gh'), 'exit 4')
  assert.equal(await cls('--quick'), 'urgent')
  assert.equal(await cls(), 'urgent')
})

test('two remotes, one private and one public: a key on both is public', async t => {
  const other = 'example-org/fork', s = setUp(t, { remotes: { public: `git@github.com:${other}.git` }, answers: { ...ALL_CLEAN(SLUG, PRIVATE), ...ALL_CLEAN(other) }, files: { '.env': `API_TOKEN=${token('x')}\n` } })
  const { r } = s
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  assert.equal((await s.run(['tracked-secrets', 'github'])).findings[0].cls, 'important')
  r.git('update-ref', 'refs/remotes/public/main', 'HEAD')
  const { findings, facts } = await s.run(['tracked-secrets', 'github'])
  assert.deepEqual(facts.visibility, { [SLUG]: 'private', [other]: 'public' })
  assert.deepEqual([findings[0].cls, findings[0].values[0].on], ['urgent', [SLUG, other].sort()])
  // Only origin is asked for its alerts.
  assert.ok(!s.calls().some(({ args }) => args[4].startsWith(`repos/${other}/`)))
})

test('a second remote that cannot be seen is said by its name and holds up nothing', async t => {
  const s = setUp(t, { remotes: { upstream: 'https://github.com/example-org/gone' }, answers: withAnswer('dependabot', CHECK_OF.dependabot) })
  await s.run('github')
  s.answer(ALL_CLEAN())
  const { findings, needs } = await s.run('github')
  assert.deepEqual([findings, needs.map(n => n.text)], [[], ["the active gh account cannot see this repository, or it is gone (remote 'upstream')"]])
})

test('the repository that a remote pushes to is asked who can see it, and for nothing else', async t => {
  const mirror = 'example-org/mirror', s = setUp(t, { answers: { ...ALL_CLEAN(SLUG, PRIVATE), [mirror]: ok(REPO({ full_name: mirror })) } }), { r } = s
  const push = (...urls) => { try { r.git('config', '--unset-all', 'remote.origin.pushurl') } catch { /* none yet */ } for (const url of urls) r.git('config', '--add', 'remote.origin.pushurl', url) }
  const asked = from => s.calls().slice(from).map(({ args }) => args[4]).filter(x => !x.startsWith(`repos/${SLUG}`))
  push(`https://github.com/${mirror}.git`)
  let { facts, notChecked, findings } = await s.run('github')
  assert.deepEqual([facts.visibility, notChecked, findings], [{ [SLUG]: 'private', [mirror]: 'public' }, [], []])
  assert.deepEqual(asked(0), [`repos/${mirror}`])
  // The same repository in another form, and a word that switches pushing off.
  let from = s.calls().length
  push(`git@github.com:${SLUG}.git`, 'no_push')
  ;({ facts, notChecked } = await s.run('github'))
  assert.deepEqual([facts.visibility, notChecked, asked(from)], [{ [SLUG]: 'private' }, [], []])
  // One that is not seen or has another name now is told apart from the one that is fetched from.
  push('https://github.com/example-org/gone'); ({ notChecked } = await s.run('github'))
  assert.deepEqual(notChecked.map(n => n.text), ["the active gh account cannot see this repository, or it is gone (push address of 'origin')"])
  push('https://github.com/old-org/mirror'); s.answer({ ...ALL_CLEAN(SLUG, PRIVATE), 'old-org/mirror': ok(REPO({ full_name: mirror })) }); ({ findings } = await s.run('github'))
  assert.deepEqual(findings.map(f => [f.rule, next(f).command]), [['renamed origin push', `git remote set-url --push origin https://github.com/${mirror}`]])
  assert.match(findings[0].text, /^The repository that the remote 'origin' pushes to has another name/)
  // An ssh name of the owner's, which only the push address has.
  s.answer({ ...ALL_CLEAN(SLUG, PRIVATE), [mirror]: ok(REPO({ full_name: mirror })) }); push(`work:${mirror}`)
  script(path.join(s.bin, 'ssh'), 'echo hostname github.com; echo user git; echo port 22'); ({ facts, notChecked } = await s.run('github'))
  assert.deepEqual([facts.visibility[mirror], notChecked], ['public', []])
  script(path.join(s.bin, 'ssh'), 'exit 255'); ({ notChecked } = await s.run('github'))
  assert.deepEqual(notChecked.map(n => [n.reason, n.text.includes("the push address of 'origin'")]), [['ssh-name', true]])
  // Fetched from elsewhere: only the push address is on GitHub.
  r.git('config', 'remote.origin.url', 'https://example.com/o/r'); push(`https://github.com/${mirror}`); ({ facts, notChecked } = await s.run('github'))
  assert.deepEqual([facts.visibility, notChecked.map(n => n.reason)], [{ [mirror]: 'public' }, ['other-host']])
})

test('remotes that are not on GitHub, that ssh does not explain, and none at all', async t => {
  const s = setUp(t, { url: 'https://example.com/o/r', answers: {} })
  let r = await s.run('github')
  assert.deepEqual([r.needs, r.missing.map(n => n.reason), s.calls()], [[], ['other-host'], []])
  s.r.git('remote', 'set-url', 'origin', URL); s.answer(withAnswer('dependabot', CHECK_OF.dependabot))
  assert.equal((await s.run('github')).findings.length, 1)
  script(path.join(s.bin, 'ssh'), 'exit 255')
  s.r.git('remote', 'set-url', 'origin', `work:${SLUG}`)
  r = await s.run('github')
  assert.deepEqual([r.findings.length, r.needs.map(n => n.reason)], [1, ['ssh-name']], 'it could be GitHub')
  script(path.join(s.bin, 'ssh'), 'echo hostname github.com; echo user git; echo port 22')
  r = await s.run('github')
  assert.deepEqual([r.findings.length, r.needs], [1, []])
  s.r.git('remote', 'rename', 'origin', 'hub'); s.r.git('remote', 'add', 'other', 'https://example.com/x')
  r = await s.run('github')
  assert.deepEqual([r.findings.map(f => f.stale), r.missing.map(n => n.reason), r.needs], [[false], ['other-host'], []], 'the only one on GitHub is asked')
  s.r.git('remote', 'remove', 'hub')
  r = await s.run('github')
  assert.deepEqual([r.findings, r.missing.map(n => n.reason), r.needs], [[], ['other-host'], []], 'none is left on GitHub')
  s.r.git('remote', 'remove', 'other')
  assert.deepEqual([(await s.run('github')).notChecked, (await s.run('remote-credential')).checksRun], [[], 0])
})

test('an open urgent alert stays when origin becomes a place that is not GitHub', async t => {
  const s = setUp(t, { answers: withAnswer('secrets', ok([leaked(1)])) }), { r } = s
  const shown = async () => { const { findings, needs } = await s.run('github'); return [findings.map(f => [f.cls, f.stale]), needs.map(n => n.text)] }
  assert.deepEqual(await shown(), [[['urgent', false]], []])
  r.git('remote', 'rename', 'origin', 'github'); r.git('remote', 'add', 'origin', 'https://gitlab.com/o/r')
  assert.deepEqual(await shown(), [[['urgent', false]], []])
  // Two names of one repository are one.
  r.git('remote', 'add', 'again', `git@github.com:${SLUG}`)
  assert.deepEqual(await shown(), [[['urgent', false]], []])
  // With two repositories nobody knows which one counts, with another origin or without one.
  r.git('remote', 'add', 'upstream', 'https://github.com/example-org/other')
  s.answer({ ...withAnswer('secrets', ok([leaked(1)])), ...ALL_CLEAN('example-org/other') })
  const names = "'again', 'github' and 'upstream'", want = [[[true]], [`${names} lead to several repositories on GitHub and none of them is called origin, so none was asked for its alerts`]]
  for (const step of [() => {}, () => r.git('remote', 'remove', 'origin')]) {
    step()
    const [findings, needs] = await shown()
    assert.deepEqual([findings.map(([, stale]) => [stale]), needs], want)
  }
})

test('gh that hangs ends with the check, and what was found stays', async t => {
  const s = setUp(t, { answers: withAnswer('dependabot', CHECK_OF.dependabot) })
  await s.run('github')
  s.answer({ [SLUG]: { sleep: true } })
  const { findings, needs } = await s.run('github', { limitMs: 3000 })
  assert.deepEqual([findings.length, needs.map(n => n.reason)], [1, ['timeout']])
})

test('one huge answer is read in time', async t => {
  const file = `${'a/'.repeat(100)}package-lock.json`
  const s = setUp(t, { answers: { ...withAnswer('dependabot', ok(Array.from({ length: 20000 }, (_, i) => vulnerable(i, { file })))), [at('code')]: ok(`${'\r\n \r\n'.repeat(500000)}x`) } }), begun = Date.now()
  const { findings, needs } = await s.run('github')
  assert.deepEqual([findings[0].count > 10000, needs.map(n => n.reason)], [true, ['unreadable']])
  assert.ok(Date.now() - begun < 15000)
})

test('no alert text, URL with a credential or gh stderr is in the output', async t => {
  const key = token('url'), s = setUp(t, { url: `https://me:${key}@github.com/${SLUG}.git`, answers: { ...withAnswer('dependabot', ok([vulnerable(1), { bad: SECRET_TEXT }])), [at('secrets')]: ok([leaked(1)]), [at('code')]: ok([flaw(1)]), [at('branch')]: no(500, SECRET_TEXT) } })
  const { code, out } = await cli(['scan', '--all', '--dir', s.r.dir], s.env)
  assert.equal(code, 0)
  const checks = new Set(out.items.map(item => item.check))
  assert.ok(checks.has('github') && checks.has('remote-credential'))
  const state = fs.readdirSync(s.home.state, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => fs.readFileSync(path.join(e.parentPath, e.name), 'latin1')).join('\n')
  for (const text of [JSON.stringify(out), state]) {
    noLeak(key, text)
    assert.ok(!text.includes(SECRET_TEXT))
  }
  assert.ok(s.calls().every(({ args }) => !args.join().includes(key.slice(0, 10))))
})

// ---------------------------------------------------------------- remote-credential

test('a token only in a push URL is found', async t => {
  const s = setUp(t), key = token('push')
  assert.deepEqual((await s.run('remote-credential')).findings, [])
  s.r.git('config', 'remote.origin.pushurl', `https://${key}@github.com/${SLUG}`)
  const { findings: [f], text, needs } = await s.run('remote-credential')
  assert.deepEqual([f.cls, next(f).kind, next(f).command, needs], ['important', 'owner', `git remote set-url --push origin https://github.com/${SLUG}.git`, []])
  assert.match(f.text, /^The push address of the remote 'origin' holds a password or token, readable/)
  assert.match(next(f).text, /set the push address without it/)
  noLeak(key, text)
  s.r.shell(next(f).command)
  assert.deepEqual((await s.run('remote-credential')).findings, [])
})

test('the item says which address holds the login, also when there is no command', async t => {
  const s = setUp(t), secret = made(24, 'pw'), clean = 'https://example.com/o/r', held = `https://me:${secret}@example.com/o/r`
  const run = async () => { const { findings: [f], text } = await s.run('remote-credential'); noLeak(secret, text); return [f.text.split(' of the remote')[0], / holds /.test(f.text), next(f).text, next(f).command] }
  const set = (key, ...urls) => { s.r.git('config', '--unset-all', `remote.origin.${key}`); for (const url of urls) s.r.git('config', '--add', `remote.origin.${key}`, url) }
  s.r.git('config', 'remote.origin.pushurl', clean); set('url', held)
  const [fetch, isOne, step, command] = await run()
  assert.deepEqual([fetch, isOne, command], ['The fetch address', true, undefined])
  assert.match(step, /set the fetch address without it/)
  set('url', clean); set('pushurl', held)
  assert.deepEqual((await run()).slice(0, 2), ['The push address', true])
  set('url', held)
  const both = await run()
  assert.deepEqual(both.slice(0, 2), ['The fetch address and the push address', false])
  assert.match(both[2], /set the fetch address and the push address without it/)
  // On GitHub there is a command for one address, and none that would leave another key behind.
  const hub = `https://github.com/${SLUG}`, heldHub = `https://me:${secret}@github.com/${SLUG}`
  set('pushurl', hub); set('url', heldHub)
  assert.equal((await run())[3], `git remote set-url origin ${hub}.git`)
  for (const push of [heldHub, `https://me:${secret}@github.com/me/other`]) { set('pushurl', push); assert.equal((await run())[3], undefined, 'fetch and push') }
  s.r.git('config', `url.https://me:${secret}@github.com/me/.insteadOf`, 'hub:'); set('url', 'hub:app')
  assert.equal((await run())[3], undefined, 'a written one and one from a rule')
  s.r.git('config', '--remove-section', `url.https://me:${secret}@github.com/me/`)
  // git remote set-url refuses when there are several.
  set('url', clean); set('pushurl', clean, held)
  const several = await run()
  assert.deepEqual(several.slice(0, 2), ['1 of the 2 push addresses', true])
  assert.match(several[2], /git config --edit/)
  assert.doesNotMatch(several[2], /set the/)
})

test('a login in a second address, in one of another host, and in an insteadOf rule', async t => {
  const s = setUp(t), secret = made(24, 'pw')
  const run = async () => { const { findings: [f], text } = await s.run('remote-credential'); noLeak(secret, text); return f }
  s.r.git('config', '--add', 'remote.origin.url', `https://me:${secret}@example.com/o/r`)
  s.r.git('config', 'remote.origin.pushurl', URL)
  assert.equal(next(await run()).command, undefined)
  s.r.git('config', '--unset-all', 'remote.origin.url', 'example.com'); s.r.git('config', '--unset', 'remote.origin.pushurl')
  assert.equal(await run(), undefined)
  s.r.git('config', `url.https://me:${secret}@github.com/.insteadOf`, 'https://github.com/')
  const f = await run()
  assert.match(next(f).text, /insteadOf/)
  assert.equal(next(f).command, undefined)
  // Only for pushing: the address that git fetches from stays clean.
  s.r.git('config', '--remove-section', `url.https://me:${secret}@github.com/`)
  assert.equal(await run(), undefined)
  s.r.git('config', `url.https://me:${secret}@github.com/.pushInsteadOf`, 'https://github.com/')
  assert.equal(s.r.git('remote', 'get-url', 'origin'), URL)
  const push = await run()
  assert.deepEqual([push?.count, next(push).command], [1, undefined])
  assert.match(next(push).text, /pushInsteadOf/)
  assert.match(push.text, /^The push address of/)
})

test('a token in an address that a branch or the push default names itself, also without any remote', async t => {
  const s = setUp(t), { r } = s, keys = ['fetch', 'push', 'default'].map(name => token(name)), address = key => `https://x:${key}@github.com/${SLUG}`
  r.git('config', 'branch.main.remote', 'origin'); r.git('config', 'remote.pushDefault', 'origin')
  assert.deepEqual((await s.run('remote-credential')).findings, [])
  r.git('config', 'branch.feat/a.b.remote', address(keys[0])); r.git('config', 'branch.feat/a.b.pushRemote', address(keys[1])); r.git('config', 'remote.pushDefault', address(keys[2]))
  for (const step of [() => {}, () => r.git('remote', 'remove', 'origin')]) {
    step()
    const { findings, text, needs } = await s.run('remote-credential')
    assert.deepEqual([findings.map(f => [f.cls, f.count, next(f).kind]).sort(), needs], [[['important', 1, 'owner'], ['important', 2, 'owner']], []])
    const [branch, all] = findings.sort((a, b) => b.count - a.count)
    assert.match(branch.text, /branch 'feat\/a\.b' .*password or token/)
    assert.match(next(branch).text, /branch\.<name>\.remote and branch\.<name>\.pushRemote/)
    assert.match(next(all).text, /remote\.pushDefault/)
    for (const key of keys) noLeak(key, text)
  }
  r.git('config', '--remove-section', 'branch.feat/a.b'); r.git('config', '--unset', 'remote.pushDefault')
  assert.deepEqual((await s.run('remote-credential')).findings, [])
})

test('the checks are in the list, and only the one that asks GitHub needs the network', () => {
  const found = Object.fromEntries(CHECKS.map(c => [c.id, [c.when, c.needsNetwork]]))
  assert.deepEqual([found['remote-credential'], found.github, found['sensitive-branch'], found['deep-scan']], [['quick', false], ['full', true], ['quick', false], ['full', false]])
})
