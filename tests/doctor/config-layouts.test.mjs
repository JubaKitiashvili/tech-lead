// tests/doctor/config-layouts.test.mjs
// Whole scans through the command, for the layouts that people have. All checks run at the same time there, so
// what they share and what they take from each other shows only here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { anthropic, home, json, made, noLeak, password, privateKey, token } from './config-fixture.mjs'
import { makeRepo } from './fixture.mjs'
import { doctor } from './scan-fixture.mjs'

const CHECKS = ['permission-rules', 'mcp-config', 'tracked-secrets', 'public-names']
// The names are put together here, so that a scan of this repository does not take them for its own.
const NEXT = ['NEXT', 'PUBLIC_'].join('_'), EXPO = ['EXPO', 'PUBLIC_'].join('_'), VITE = ['VI', 'TE_'].join('')
const LOCAL = '.claude/settings.local.json'
const bearer = value => `Bash(curl -H "Authorization: Bearer ${value}" https://api.example.com/v1)`
const allow = (...rules) => json({ permissions: { allow: ['Bash(npm run test:*)', 'WebSearch', ...rules] } })
const mcp = env => json({ mcpServers: { docs: { command: 'npx', args: ['-y', 'docs-mcp@1.2.3'], env } } })
const google = seed => ['AI', 'za', made(35, seed)].join('')
const pack = dependencies => json({ name: 'app', dependencies })
const IGNORE = 'node_modules/\n.env*.local\n.claude/settings.local.json\n'

// {tracked, local: not in git, wanted: [check, path, class]}. clean: the same project without a leak.
const LAYOUTS = {
  'Next.js': {
    tracked: { '.gitignore': IGNORE, 'package.json': pack({ next: '16.0.0' }), 'app/page.tsx': `export default () => <a href="https://x.dev">{process.env.${NEXT}OPENAI_API_KEY}{process.env.${NEXT}SITE_URL}</a>\n`, '.env.example': `${NEXT}SITE_URL=https://example.com\nDATABASE_URL=\n` },
    local: { '.env.local': `${NEXT}OPENAI_API_KEY=${anthropic('n')}\nDATABASE_URL=postgres://me:${password('db')}@db.example.dev/x\n`, [LOCAL]: allow(bearer(token('n'))) },
    wanted: [['public-names', '.env.local', 'urgent'], ['permission-rules', LOCAL, 'convenient']],
    clean: { local: { '.env.local': `${NEXT}SITE_URL=http://localhost:3000\nOPENAI_API_KEY=${anthropic('n')}\n`, [LOCAL]: allow() }, tracked: { 'app/page.tsx': `export default () => <a>{process.env.${NEXT}SITE_URL}</a>\n` } },
  },
  Expo: {
    tracked: { '.gitignore': IGNORE, 'package.json': pack({ expo: '~58.0.0' }), 'src/ai.ts': `export const key = process.env.${EXPO}OPENAI_API_KEY\nexport const maps = process.env.${EXPO}GOOGLE_MAPS_API_KEY\n`, '.env': `${EXPO}FIREBASE_API_KEY=${google('f')}\n${EXPO}GOOGLE_MAPS_API_KEY=${google('m')}\n`, 'keys/AuthKey.p8': privateKey() },
    local: { '.env.local': `${EXPO}OPENAI_API_KEY=${anthropic('e')}\n`, '.mcp.json': mcp({ GITHUB_TOKEN: token('e') }) },
    wanted: [['public-names', '.env.local', 'urgent'], ['tracked-secrets', 'keys/AuthKey.p8', 'convenient'], ['mcp-config', '.mcp.json', 'convenient']],
    clean: { local: { '.env.local': `${EXPO}API_URL=https://api.example.dev\n`, '.mcp.json': mcp({ GITHUB_TOKEN: '${GITHUB_TOKEN}' }) }, tracked: { 'src/ai.ts': `export const maps = process.env.${EXPO}GOOGLE_MAPS_API_KEY\n`, 'keys/AuthKey.p8': null } },
  },
  Vite: {
    tracked: { '.gitignore': IGNORE, 'package.json': pack({ vite: '^8.0.0' }), 'src/main.ts': `fetch('https://x.dev', { headers: { a: import.meta.env.${VITE}RESEND_API_KEY } })\n`, '.env.production': `${VITE}TOKEN_ADDRESS=0x${made(40, 'a', '0123456789abcdef')}\n${VITE}API_URL=https://api.example.dev\n` },
    local: { '.env.local': `${VITE}RESEND_API_KEY=${token('v')}\n`, '.env.staging': `STRIPE_KEY=${token('s')}\n` },
    wanted: [['public-names', '.env.local', 'urgent']],
    clean: { local: { '.env.local': `${VITE}API_URL=http://localhost\n` }, tracked: { 'src/main.ts': `fetch(import.meta.env.${VITE}API_URL)\n` } },
  },
  Supabase: {
    tracked: { '.gitignore': `${IGNORE}.env\n`, 'package.json': pack({ '@supabase/supabase-js': '^3.0.0', next: '16.0.0' }), 'supabase/config.toml': 'project_id = "x"\n', 'supabase/functions/hello/index.ts': 'Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")\n', 'lib/db.ts': `createClient(process.env.${NEXT}SUPABASE_URL, process.env.${NEXT}SUPABASE_ANON_KEY)\n` },
    local: { '.env': `${NEXT}POSTGRES_PRISMA_URL=postgres://postgres.x:${password('pg')}@db.example.dev:6543/postgres\n`, '.mcp.json': json({ mcpServers: { supabase: { command: 'npx', args: ['-y', 'supabase-mcp@1.0.0', '--access-token', token('sb')] } } }) },
    wanted: [['public-names', '.env', 'convenient'], ['mcp-config', '.mcp.json', 'convenient']],
    clean: { local: { '.env': `SUPABASE_SERVICE_ROLE_KEY=${password('role')}\n`, '.mcp.json': json({ mcpServers: { supabase: { type: 'http', url: 'https://mcp.example.com/mcp?project_ref=abcdefghijklmnopqrst&read_only=true' } } }) } },
  },
  monorepo: {
    tracked: {
      '.gitignore': IGNORE, 'package.json': json({ private: true, workspaces: ['apps/*'] }), 'apps/web/package.json': pack({ next: '16.0.0' }), 'apps/docs/package.json': pack({ next: '16.0.0' }), 'apps/api/package.json': pack({}), 'apps/mobile/package.json': pack({ expo: '~58.0.0' }),
      'apps/web/app/page.tsx': `f(process.env.${NEXT}OPENAI_API_KEY)\n`, 'apps/docs/app/page.tsx': `f(process.env.${NEXT}GITHUB_TOKEN)\n`, 'apps/mobile/app/index.tsx': 'export default null\n',
    },
    local: { 'apps/web/.env.local': `${NEXT}OPENAI_API_KEY=${anthropic('w')}\n`, 'apps/docs/.env.local': `${NEXT}GITHUB_TOKEN=${token('d')}\n`, 'apps/api/.env.local': `OPENAI_API_KEY=${anthropic('api')}\n`, 'apps/mobile/.env.local': `${EXPO}RESEND_KEY=${token('r')}\n`, '.mcp.json': mcp({ KEY: token('mono') }) },
    wanted: [['public-names', 'apps/web/.env.local', 'urgent'], ['public-names', 'apps/docs/.env.local', 'urgent'], ['public-names', 'apps/mobile/.env.local', 'convenient'], ['mcp-config', '.mcp.json', 'convenient']],
    clean: { local: { 'apps/web/.env.local': `OPENAI_API_KEY=${anthropic('w')}\n`, 'apps/docs/.env.local': '', 'apps/mobile/.env.local': `${EXPO}API_URL=http://localhost\n`, '.mcp.json': mcp({}) }, tracked: { 'apps/web/app/page.tsx': 'export default null\n', 'apps/docs/app/page.tsx': 'export default null\n' } },
  },
}
const RULES = Array.from({ length: 20 }, (_, i) => `Bash(npm run task${i}:*)`)
const HOMES = {
  'an empty home': {},
  'home settings': { settings: allow(...RULES), claude: { numStartups: 3, mcpServers: { files: { command: 'npx', args: ['-y', 'files-mcp@2.0.0'] } } } },
}
const without = files => Object.fromEntries(Object.entries(files).filter(([, text]) => text !== null))

for (const [name, { tracked, local, wanted, clean }] of Object.entries(LAYOUTS)) for (const [which, content] of Object.entries(HOMES)) {
  test(`${name} with ${which}: each planted key is found, and the same project without them is clean`, t => {
    const at = home(t, content)
    const scan = (files, more) => {
      const r = makeRepo(t, { files: without(files) })
      for (const [file, text] of Object.entries(more)) r.write(file, text)
      const out = doctor(at.env, ['scan', 'security', '--quick', '--all', '--dir', r.dir])
      assert.equal(out.status, 0, out.stdout + out.stderr)
      assert.ok(out.json.checks_run >= CHECKS.length)
      return out
    }
    const { json: found, stdout } = scan(tracked, local)
    assert.deepEqual(found.needs_you, [])
    assert.deepEqual(found.items.map(item => [item.check, item.path, item.cls]).sort(), [...wanted].sort())
    for (const seed of ['n', 'e', 'w']) noLeak(anthropic(seed).slice(14), stdout)
    const { items, needs_you: open, collapsed } = scan({ ...tracked, ...clean.tracked }, { ...local, ...clean.local }).json
    assert.deepEqual([items, open, collapsed], [[], [], []])
  })
}

test('home settings with 20 rules that hold keys do not take the time of the others', t => {
  const at = home(t, { settings: allow(...RULES.map((_, i) => bearer(token(`h${i}`)))) })
  const r = makeRepo(t, { files: { 'package.json': '{}' } })
  r.write('.mcp.json', mcp({ KEY: token('m') })); r.write('.env.local', `${NEXT}THING=${token('l')}\n`)
  const { json: out } = doctor(at.env, ['scan', 'security', '--quick', '--all', '--dir', r.dir])
  assert.deepEqual([out.needs_you, out.items.map(item => item.check).sort()], [[], ['mcp-config', 'permission-rules', 'public-names']])
})
