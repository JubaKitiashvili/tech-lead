// tests/doctor/joint.test.mjs
// What the checks say together, through the command line in this process: an advisory that two services report, a key at an
// address that a remote only pushes to, and a quick scan with every check.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { cli } from '../../scripts/doctor.mjs'
import { CHECKS } from '../../scripts/lib/doctor/checks/index.mjs'
import { json, token } from './config-fixture.mjs'
import { REAL_GIT, script, tempDir } from './fixture.mjs'
import { ALL_CLEAN, at, ok, REPO, setUp, SLUG } from './github-fixture.mjs'
import { advisory, entry, LOCK, MANIFESTS, npmLock, projectOf, service } from './packages-fixture.mjs'
import { noSlower, unhurried } from './scan-fixture.mjs'

const real = globalThis.fetch
test.afterEach(() => { globalThis.fetch = real })
const only = (...ids) => CHECKS.filter(check => ids.includes(check.id))
async function scan(s, checks, ...flags) {
  const { code, out } = await cli(['scan', '--all', ...flags, '--dir', s.r.dir], s.env, { checks: checks.map(unhurried), limitMs: 60000 })
  assert.equal(code, 0, JSON.stringify(out))
  return out
}

const ghsa = n => `GHSA-aaaa-bbbb-${String(n).padStart(4, 'x')}`
const alert = (n, name, file, more) => ({
  number: n, state: 'open', dependency: { package: { ecosystem: file === 'uv.lock' ? 'pip' : 'npm', name }, manifest_path: file, scope: 'runtime' },
  security_advisory: { ghsa_id: ghsa(n), severity: 'high', classification: 'general', ...more },
})

test('an advisory that both npm or OSV and Dependabot report is one item, and malware is urgent from each', async t => {
  const root = { dependencies: { 'web-kit': '1.0.0', 'evil-kit': '1.0.0' } }, malware = { classification: 'malware' }, answers = { ...ALL_CLEAN(), [at('dependabot')]: ok([
    alert(1, 'web-kit', 'package-lock.json'), alert(2, 'evil-kit', 'package-lock.json', malware), alert(3, 'h11', 'uv.lock'), alert(4, 'Typing_Extensions', 'uv.lock', malware),
    alert(5, 'web-kit', 'package-lock.json'), // only GitHub knows this one
    alert(6, 'deep', 'package-lock.json'), alert(7, 'deeper', 'package-lock.json'), // others bring these: one item of the lockfile holds both
  ]) }
  const s = setUp(t, { answers, files: { ...MANIFESTS.uv, 'uv.lock': LOCK.uv, 'package.json': JSON.stringify(root), 'package-lock.json': npmLock({ 'web-kit': entry('web-kit', '1.0.0', { dependencies: { deep: '1', deeper: '1' } }), 'evil-kit': '1.0.0', deep: '1.0.0', deeper: '1.0.0' }, { root }) } })
  const services = { npm: { 'web-kit': [advisory(ghsa(1), '<2.0.0')], 'evil-kit': [advisory(ghsa(2), '>=0', 'critical', ['CWE-506'])], deep: [advisory(ghsa(6), '<2.0.0')], deeper: [advisory(ghsa(7), '<2.0.0')] }, osv: {
    ids: { 'h11 0.16.0': ['PYSEC-1'], 'typing-extensions 4.16.0': ['MAL-1'] }, records: { 'PYSEC-1': { aliases: [ghsa(3)] }, 'MAL-1': { aliases: [ghsa(4)] } },
  } }
  const said = async (...ids) => { globalThis.fetch = service(services); const { items, needs_you: open } = await scan(s, only(...ids)); assert.deepEqual(open, []); return items }
  const brief = items => items.map(({ check, path, cls, count }) => [check, path, cls, count]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  const fromServices = [['packages', 'package-lock.json', 'important', 1], ['packages', 'package-lock.json', 'important', 2], ['packages', 'package-lock.json', 'urgent', 1], ['packages', 'uv.lock', 'important', 1], ['packages', 'uv.lock', 'urgent', 1]]
  assert.deepEqual(brief(await said('packages')), fromServices)
  // What packages has said is saved, so github is tried alone in a state of its own.
  const { TECH_LEAD_STATE } = s.env
  s.env.TECH_LEAD_STATE = tempDir(t)
  assert.deepEqual(brief(await said('github')), [['github', 'package-lock.json', 'important', 4], ['github', 'package-lock.json', 'urgent', 1], ['github', 'uv.lock', 'important', 1], ['github', 'uv.lock', 'urgent', 1]])
  s.env.TECH_LEAD_STATE = TECH_LEAD_STATE
  assert.deepEqual(brief(await said('packages', 'github')), [['github', 'package-lock.json', 'important', 1], ...fromServices])
})

test('npm and Dependabot give the same class to the same severity, and what only GitHub knows has its own', async t => {
  const files = { 'package.json': projectOf({ 'web-kit': '1.0.0' }), 'package-lock.json': npmLock({ 'web-kit': '1.0.0' }) }
  const cls = async (npm, ...alerts) => {
    const s = setUp(t, { answers: { ...ALL_CLEAN(), [at('dependabot')]: ok(alerts.map(([n, severity]) => alert(n, 'web-kit', 'package-lock.json', { severity }))) }, files })
    globalThis.fetch = service({ npm: { 'web-kit': [advisory(ghsa(1), '<2.0.0', npm)] } })
    return (await scan(s, only('packages', 'github'))).items.map(item => [item.check, item.cls]).sort()
  }
  assert.deepEqual(await cls('moderate', [1, 'medium']), [['packages', 'convenient']])
  assert.deepEqual(await cls('high', [1, 'medium'], [2, 'low']), [['github', 'convenient'], ['packages', 'important']])
  assert.deepEqual(await cls('low', [1, 'low'], [2, 'critical']), [['github', 'important'], ['packages', 'convenient']])
})

test('a key that was pushed to a public push address is urgent, also when the repository that is fetched from is private', async t => {
  const mirror = 'example-org/mirror', s = setUp(t, { answers: { ...ALL_CLEAN(SLUG, { private: true, visibility: 'private' }), [mirror]: ok(REPO({ full_name: mirror })) }, files: { '.env': `GH=${token()}\n` } }), { r } = s
  const cls = async () => (await scan(s, only('tracked-secrets', 'github'))).items.map(item => [item.check, item.cls])
  r.git('update-ref', '--create-reflog', '-m', 'update by push', 'refs/remotes/origin/main', 'HEAD')
  assert.deepEqual(await cls(), [['tracked-secrets', 'important']])
  r.git('config', 'remote.origin.pushurl', `https://github.com/${mirror}`)
  assert.deepEqual(await cls(), [['tracked-secrets', 'urgent']])
})

test('a quick scan with every check asks nobody, starts only git, comes to its end, and knows whether quick can work here', async t => {
  const files = { ...MANIFESTS.uv, 'uv.lock': LOCK.uv, 'package-lock.json': npmLock({ 'web-kit': '1.0.0' }), 'package.json': projectOf({ 'web-kit': '1.0.0' }), '.mcp.json': json({ mcpServers: { web: { command: 'npx', args: ['-y', 'web-tool'] } } }), 'src/a.js': 'a\n' }
  const s = setUp(t, { files }), { r } = s, log = path.join(tempDir(t), 'started'), asked = []
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD'); r.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  r.git('checkout', '-q', '-b', 'feat'); r.write('src/login.ts', 'a\n'); r.commit('work')
  // Nothing but these is on PATH, and each but git leaves a line.
  const bin = tempDir(t)
  script(path.join(bin, 'git'), `exec '${REAL_GIT}' "$@"`)
  for (const name of ['gh', 'gitleaks', 'ssh', 'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'uv', 'uvx', 'pip', 'python3', 'curl', 'docker', 'psql', 'supabase', 'claude']) script(path.join(bin, name), `echo ${name} >> '${log}'`)
  s.env.PATH = `${bin}:/usr/bin:/bin`
  const started = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [])
  globalThis.fetch = async url => { asked.push(String(url)); throw new TypeError('fetch failed') }
  const quick = CHECKS.filter(check => check.when === 'quick')
  let out
  await noSlower(CHECKS, only('mcp-config', 'sensitive-branch'), async checks => async () => { out = await scan(s, checks, '--quick') }, { times: 8, isWall: true })
  assert.deepEqual([asked, started(), out.needs_you], [[], [], []])
  assert.deepEqual(quick.filter(check => check.needsNetwork || check.runsProjectCode).map(check => check.id), [])
  assert.equal(out.items.find(item => item.check === 'mcp-config' && item.rule === 'unpinned')?.next.kind, 'quick')
  // The same scan sees it when a check of the full scan is among the quick ones.
  for (const [id, trace] of [['github', () => started().includes('gh')], ['leaks', () => started().includes('gitleaks')], ['packages', () => asked.length > 0]]) {
    await scan(s, CHECKS.map(check => (check.id === id ? { ...check, when: 'quick' } : check)), '--quick')
    assert.equal(trace(), true, id)
  }
})
