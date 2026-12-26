// tests/doctor/config-names.test.mjs
// public-names: variables that a framework ships by their prefix.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { nameKind, publicNames, readsOf } from '../../scripts/lib/doctor/checks/config-names.mjs'
import { anthropic, certainties, home, made, noLeak, password, token } from './config-fixture.mjs'
import { makeRepo, pushed } from './fixture.mjs'
import { scanIn } from './scan-fixture.mjs'
import { look as lookFor, next, none, one, URL } from './work-fixture.mjs'

const ID = 'public-names'
const look = (t, r, options) => lookFor(t, r, ID, options)
// The names are put together here, so that a scan of this repository does not take them for its own.
const [NEXT, EXPO, NUXT, CRA] = [['NEXT', 'PUBLIC'], ['EXPO', 'PUBLIC'], ['NUXT', 'PUBLIC'], ['REACT', 'APP']].map(words => `${words.join('_')}_`), VITE = ['VI', 'TE_'].join(''), GATSBY = ['GATS', 'BY_'].join(''), PUBLIC = ['PUB', 'LIC_'].join('')
const AI = 'OPENAI_API_KEY', PACKAGE = { 'package.json': '{}' }

const NAME_TABLE = [
  [`${NEXT}SUPABASE_ANON_KEY`, null], [`${NEXT}SUPABASE_SERVICE_ROLE_KEY`, 'hard'], [EXPO + AI, 'hard'], [`${EXPO}FIREBASE_API_KEY`, null], [`${NEXT}STRIPE_SECRET_KEY`, 'hard'], [`${VITE}MAPBOX_TOKEN`, null],
  [`${VITE}API_TOKEN`, 'soft'], [`${NEXT}PASSWORD_RESET_URL`, null], [`${EXPO}DATABASE_URL`, 'hard'], [`${VITE}VAPID_PUBLIC_KEY`, null], [`${VITE}VAPID_PRIVATE_KEY`, 'hard'], [`${NEXT}RECAPTCHA_SITE_KEY`, null],
  [`${NEXT}RECAPTCHA_SECRET_KEY`, 'hard'], [`${NEXT}STRIPE_PUBLISHABLE_KEY`, null], [`${NEXT}SUPABASE_URL`, null], [`${EXPO}FIREBASE_DATABASE_URL`, null], [`${NEXT}SENTRY_DSN`, null], [`${NEXT}POSTHOG_KEY`, null], [`${VITE}GOOGLE_MAPS_API_KEY`, null],
  [`${CRA}AWS_SECRET_ACCESS_KEY`, 'hard'], [`${CRA}API_SECRET`, 'soft'], [`${VITE}CREDENTIALS`, 'soft'], [`${VITE}FILES_ACCESS_KEY`, 'soft'], [`${VITE}openaiApiKey`, 'hard'], [`${VITE}OPENAI_APIKEY`, 'hard'], [`${NEXT}RESEND_API_KEY`, 'hard'],
  [`${VITE}SHOW_PASSWORD`, null], [`${VITE}PASSWORD_MIN_LENGTH`, null], [`${VITE}OPENAI_MODEL`, null], [`${VITE}OPENAI_MAX_TOKENS`, null], [`${NUXT}ADMIN_PASSWORD`, 'hard'], [`${GATSBY}CLIENT_SECRET`, 'hard'], [`${PUBLIC}KEY`, null],
  [`${NEXT}AUTH0_CLIENT_ID`, null], [`${NEXT}STRIPE_SECRET_KEY_TEST`, 'hard'], [`${NEXT}USE_AI`, null], ['OPENAI_API_KEY', null], [`MY_${VITE}SECRET`, null], [`${VITE}KEYBOARD`, null], [`${VITE}TOKEN_NAME`, null],
]
test('public names', () => { for (const [name, want] of NAME_TABLE) assert.equal(nameKind(name), want, name) })

test("shipped: the dot form of each framework; not brackets, not another framework's form, not a comment", () => {
  const shipped = text => [...readsOf(text).shipped]
  for (const prefix of [EXPO, NEXT, CRA, GATSBY]) {
    assert.deepEqual(shipped(`f(process.env.${prefix}X)`), [`${prefix}X`])
    assert.deepEqual(shipped(`f(import.meta.env.${prefix}X)`), [])
  }
  for (const prefix of [VITE, PUBLIC]) {
    assert.deepEqual(shipped(`f(import.meta.env.${prefix}X)`), [`${prefix}X`])
    assert.deepEqual(shipped(`f(process.env.${prefix}X)`), [])
  }
  const name = `${EXPO}X`, read = `process.env.${name}`
  assert.deepEqual(shipped(`import { ${PUBLIC}A, ${PUBLIC}B as b } from '$env/static/public'`), [`${PUBLIC}A`, `${PUBLIC}B`])
  for (const text of [`process.env['${name}']`, `const { ${name} } = process.env`, `// ${read}`, `/* a\n${read} */`, `<!-- ${read} -->`, `f('${read}')`, `\`${read}\``, `${read} = 1`, `my.${read}`, `f(process.env.${NUXT}X)`, `useRuntimeConfig().public.x`, `import { ${PUBLIC}A } from './env'`, `x = 1;// ${read}`, `return'${read}'`]) {
    assert.deepEqual(shipped(text), [], text)
  }
  for (const text of [`f('https://x.dev', ${read})`, `\`https://x.dev?k=\${${read}}\``, `<p>Don't</p>\n<A k={${read}} />`, `s.replace(/["'\`/]/g, ${read})`, `a / b; /* x */ ${read}`, `if (${read} === '') x()`, `\`\${f({ a: \`//\` })}\` + ${read}`, `process\n  .env\n  .${name}`,
    `<p>See https://x.dev/{${read}}</p>`, `<p>Don't use {${read}}, it's old</p>`, `<p>5" and {${read}} 6"</p>`, `const a = b?'x':'y'; f(${read}); return'z'`]) {
    assert.deepEqual(shipped(text), [name], text)
  }
  assert.deepEqual([...readsOf(`/*\n\n*/ 'a'\nx['${name}']`).names], [[name, 4]])
})

test('hostile code is read once', () => {
  for (const piece of ["'", '`', '`${', '=/', '=/[', "'a\\", '<!--', '/*', 'import {', 'process.', 'process ', '{', '}', VITE, `import{${PUBLIC}`, '=/a\\/', '"\\\n']) {
    const begun = performance.now()
    readsOf(piece.repeat(1e6 / piece.length))
    assert.ok(performance.now() - begun < 1500, `${piece}: ${performance.now() - begun}`)
  }
})

test('a name in the code is important, without values; in a comment or in a test it is none', async t => {
  const name = EXPO + AI, r = makeRepo(t, { files: {
    'src/b.ts': `\n\nconst k = process.env.${name}\n`, 'src/a.js': `x['${name}']\n`, 'src/env.d.ts': `${VITE}ADMIN_PASSWORD: string`, 'node_modules/x/a.js': `process.env.${NEXT}ADMIN_PASSWORD`, 'tests/a.js': `process.env.${name}`,
  } })
  assert.deepEqual((await look(t, r)).collapsed, [])
  const f = await one(t, r, ID)
  assert.deepEqual([f.cls, f.values, f.path, f.count, f.evidence.length], ['important', undefined, '', 2, 1])
  assert.ok(f.text.startsWith(`'${name}' is public by its prefix and named like a secret, in 'src/a.js' (line 1) and 1 more file; the code reads it`), f.text)
  assert.equal(next(f).kind, 'tech-lead')
  r.write('src/b.ts', `// ${name}\n`)
  r.write('src/a.js', '\n')
  r.write('README.md', name)
  r.write('src/a.test.ts', `process.env.${name}\nimport.meta.env.${VITE}API_TOKEN`)
  r.write('tests/new.ts', `process.env.${name}\n`)
  r.commit('two')
  r.write('tests/newer.ts', `process.env.${name}\n`)
  const { findings, collapsed } = await look(t, r)
  assert.deepEqual([findings, collapsed.map(line => line.count)], [[], [2]])
})

test('changed and untracked files count as they are here, and as they are staged', async t => {
  const name = VITE + AI, r = makeRepo(t, { files: { 'a.ts': 'x\n', 'b c.vue': 'x\n' } })
  await none(t, r, ID)
  r.write('b c.vue', `import.meta.env.${name}\n`)
  assert.ok((await one(t, r, ID)).text.includes("'b c.vue' (line 1)"))
  r.git('add', '-A')
  r.write('b c.vue', 'x\n')
  await one(t, r, ID)
  r.git('checkout', '-q', 'HEAD', '--', 'b c.vue')
  r.write('new/x\ny.ts', `import.meta.env.${name}\n`)
  await one(t, r, ID)
  r.commit('staged by grep')
  await one(t, r, ID)
})

test('a value: shipped when the code reads it, else it would ship; certain, doubtful, by reference', async t => {
  const name = NEXT + AI, r = makeRepo(t, { files: { ...PACKAGE, '.gitignore': '.env*\n', 'a.ts': 'x\n' } }), at = home(t), env = { env: at.env }
  r.write('.env.local', `${name}=${anthropic()}\n`)
  let f = await one(t, r, ID, env)
  assert.deepEqual([f.cls, f.path, f.line, f.values[0].shipped], ['convenient', '.env.local', 1, false])
  assert.match(f.text, /it would ship if the code reads it/)
  r.write('a.ts', `f(process.env.${name})\n`)
  f = await one(t, r, ID, env)
  assert.deepEqual([f.cls, f.values[0].shipped, certainties(f)], ['urgent', true, ['certain']])
  noLeak(anthropic(), JSON.stringify(f))
  r.write('.env.local', `${name}=${password()}\n`)
  f = await one(t, r, ID, env)
  assert.deepEqual([f.cls, certainties(f)], ['important', ['look']])
  r.write('.env.local', `KEY=${token()}\n${name}=$KEY\n`)
  assert.deepEqual(certainties(await one(t, r, ID, env)), ['certain'])
  // A name that is a secret only because of its prefix.
  r.write('.env.local', `${NEXT}AWS_KEY=${password()}\n`)
  assert.ok((await look(t, r, env)).findings.some(f => f.rule === 'value'))
  // Any name with a public prefix, when the value is certain.
  r.write('.env.local', `${NEXT}THING=${token()}\n${NEXT}SUPABASE_ANON_KEY=${made(40)}\n${NEXT}FIREBASE_API_KEY=${['AI', 'za', made(35)].join('')}\n`)
  r.write('a.ts', `f(process.env.${NEXT}THING)\n`)
  f = await one(t, r, ID, env)
  assert.deepEqual([f.cls, f.count], ['urgent', 1])
})

test('an app below docs/ or examples/ ships its keys like any other; a sample file by its name does not', async t => {
  const name = NEXT + AI, r = makeRepo(t, { files: { '.gitignore': '.env*\n' } })
  for (const app of ['apps/docs', 'examples/web']) {
    r.write(`${app}/package.json`, '{}'); r.write(`${app}/app/page.tsx`, `f(process.env.${name})\n`)
    r.write(`${app}/.env.local`, `${name}=${anthropic(app)}\n`); r.write(`${app}/.env.example`, `${name}=${anthropic('sample')}\n`)
  }
  assert.deepEqual((await look(t, r)).findings.map(f => [f.path, f.cls]).sort(), [['apps/docs/.env.local', 'urgent'], ['examples/web/.env.local', 'urgent']])
})

test('what keeps an env file from being judged is said, unless tracked-secrets says it', async t => {
  const name = NEXT + AI, r = makeRepo(t, { files: { 'package.json': '{}', '.gitignore': '.env.local\n', '.env': `${name}=${anthropic()}\n` } })
  r.write('.env.local', Buffer.from([65, 0, 1]))
  assert.deepEqual((await look(t, r)).notChecked.map(n => n.reason), ['not-read'])
  // A failure of git on its own way, of a file that the other check may well have finished.
  pushed(r, URL)
  const { ctx } = await scanIn(r.dir, home(t).env, {})
  const git = async (args, options) => { if (args[0] === 'cat-file') throw Object.assign(new Error(), { code: 128 }); return ctx.repo.git(args, options) }
  r.write('.env.local', 'A=1\n')
  assert.deepEqual((await publicNames.run({ ...ctx, repo: { ...ctx.repo, git } })).notChecked.map(n => n.reason), ['not-read'])
})

test('a tracked file that tracked-secrets does not read is named here when it cannot be read', async t => {
  const big = `${NEXT + AI}=${anthropic()}\n${'# x\n'.repeat(300000)}`, r = makeRepo(t, { files: { 'package.json': '{}', '.env.json': big, '.env.yml': Buffer.from([65, 0, 1]), '.env.production': big } })
  const { notChecked } = await lookFor(t, r, [ID, 'tracked-secrets'])
  const told = file => notChecked.filter(n => n.text.includes(`'${file}'`)).map(n => n.check)
  assert.deepEqual(['.env.json', '.env.yml', '.env.production'].map(told), [[ID], [ID], ['tracked-secrets']])
})

test('a value ships only with the app that its file belongs to', async t => {
  const name = NEXT + AI, r = makeRepo(t, { files: { '.gitignore': '.env*\n', 'package.json': '{}', 'apps/web/package.json': '{}', 'apps/admin/package.json': '{}', 'packages/ai/package.json': '{}', 'packages/ai/index.ts': `f(process.env.${name})\n` } })
  r.write('apps/web/.env.local', `${name}=${anthropic()}\n`)
  const value = async () => (await look(t, r)).findings.find(f => f.rule === 'value')
  // A shared package: whether this app takes it in is not known.
  assert.deepEqual([(await value()).values[0].shipped, /would ship if the code reads it/.test((await value()).text)], [false, true])
  r.write('apps/admin/a.ts', `f(process.env.${name})\n`)
  assert.equal((await value()).values[0].shipped, false)
  r.write('apps/web/src/a.ts', `f(process.env.${name})\n`)
  assert.equal((await value()).values[0].shipped, true)
})

test('code that cannot be opened is counted once', async t => {
  const r = makeRepo(t, { files: { 'a.ts': `process.env.${EXPO + AI}\n` } })
  fs.rmSync(path.join(r.dir, 'a.ts')); fs.mkdirSync(path.join(r.dir, 'a.ts'))
  const { findings } = await look(t, r)
  assert.deepEqual([findings.length, findings[0].count], [1, 1])
})

test('env files count only beside a package.json, and no sample', async t => {
  const name = NEXT + AI, r = makeRepo(t, { files: { 'web/package.json': '{}', '.gitignore': '.env*\n' } })
  r.write('.env', `${name}=${anthropic()}\n`)
  r.write('web/.env.example', `${name}=${anthropic()}\n`)
  await none(t, r, ID)
  r.write('web/.env', `${name}=${anthropic()}\n`)
  assert.equal((await one(t, r, ID)).path, 'web/.env')
})

test('a tracked env file with one shipped key is one item, says that it ships, and what to do about it', async t => {
  const name = NEXT + AI, r = makeRepo(t, { files: { ...PACKAGE, '.env': `${name}=${anthropic()}\n`, 'a.ts': `f(process.env.${name})\n` } })
  pushed(r, URL)
  const { findings } = await lookFor(t, r, [ID, 'tracked-secrets'])
  assert.deepEqual(findings.map(f => [f.cls, f.values[0].shipped]), [['urgent', true]])
  const { kind, text } = next(findings[0])
  assert.equal(kind, 'edit')
  assert.equal(text, "after your yes, take .env out of git, keep it on this Mac and add it to .gitignore; revoke the key that ships, pushed or not, and give the new one a name without the public prefix and use it only on a server")
  // Beside a key that does not ship, and when nothing ships.
  r.write('.env', `${name}=${anthropic()}\nDB_PASSWORD=${password()}\n`); r.commit('two')
  const step = async () => { const { findings: [f] } = await lookFor(t, r, [ID, 'tracked-secrets']); return next(f).text }
  assert.match(await step(), /revoke the key that ships, pushed or not, .* on a server; revoke the others if the file was ever pushed$/)
  r.write('a.ts', 'x\n'); r.commit('three')
  assert.doesNotMatch(await step(), /prefix|ships/)
})

test('soft names are one collapsed line, and many hard names do not flood', async t => {
  const many = Array.from({ length: 35 }, (_, i) => `import.meta.env.${VITE}A${String.fromCharCode(65 + i % 26)}${i < 26 ? '' : 'B'}_SECRET`).join('\n')
  const r = makeRepo(t, { files: { 'a.ts': `import.meta.env.${VITE}API_TOKEN\nimport.meta.env.${VITE}FILES_ACCESS_KEY\n${many}\n` } })
  const { findings, collapsed } = await look(t, r)
  assert.deepEqual([findings.length, collapsed.map(line => line.count)], [30, [5, 2]])
  assert.ok(collapsed[1].text.includes(`'${VITE}API_TOKEN'`))
})

test('code that is not read in time: a name in the staged version still counts, and nothing is done', async t => {
  const r = makeRepo(t, { files: { 'a.ts': `process.env.${EXPO + AI}\n` } }), { ctx } = await scanIn(r.dir, home(t).env, {})
  const late = { ...ctx, texts: async () => { throw Object.assign(new Error(), { code: 'TIMEOUT' }) } }
  const { done, partial, notChecked } = await publicNames.run(late)
  assert.deepEqual([done, partial.map(p => p.findings.length), notChecked.map(n => n.reason)], [[], [1], ['timeout']])
})

test('no JavaScript at all is clean, and code that is too big is needs-you but still counted', async t => {
  await none(t, makeRepo(t, { files: { 'a.py': 'x\n' } }), ID)
  const big = `${'x\n'.repeat(600000)}process.env.${EXPO + AI}\n`, r = makeRepo(t, { files: { 'big.js': big } }), { findings, notChecked } = await look(t, r)
  assert.deepEqual([findings.length, notChecked.map(n => n.reason)], [1, ['not-read']])
  await none(t, makeRepo(t, { files: { 'tests/big.js': big } }), ID)
  // Code that nobody read may ship the value, so what is said of it is not final.
  const name = VITE + AI, s = makeRepo(t, { files: PACKAGE })
  s.write('.env', `${name}=${anthropic()}\n`)
  s.write('big.js', 'x\n'.repeat(600000))
  assert.deepEqual((await look(t, s)).findings.map(f => [f.rule, f.partial]), [['value', true]])
})
