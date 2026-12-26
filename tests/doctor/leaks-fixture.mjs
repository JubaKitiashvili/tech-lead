// tests/doctor/leaks-fixture.mjs
// What the tests of the check for leaks share. Every value is put together at run time.
//
// NEEDS         options of a test that needs the real gitleaks: skipped, and says so, when it is missing or too old
// REAL          one realistic value for each kind of TOKEN_FORMATS: {kind: value}
// fakeGitleaks(t, body) -> env of a fake home whose `gitleaks` is a script; body runs after `version` was answered. $WORD is
//               the proof of life of the run, $N the number of this process, from 1
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { anthropic, made, token } from './config-fixture.mjs'
import { fakeHome, script, tempDir } from './fixture.mjs'

const { stdout } = spawnSync('gitleaks', ['version'], { encoding: 'utf8', cwd: '/' })
export const NEEDS = /^v?8\.(?:30\.[1-9]|3[1-9]|[4-9]\d)/.test(stdout ?? '') ? {} : { skip: 'gitleaks 8.30.1 is not installed' }

const HEX = '0123456789abcdef', LOWER = 'abcdefghijklmnopqrstuvwxyz0123456789', DIGITS = '0123456789', UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const join = (...parts) => parts.join('')
export const REAL = {
  'anthropic-key': anthropic('real'), 'openrouter-key': join('sk', '-or', '-v1-', made(64, 'or', HEX)), 'openai-key': join('sk', '-proj-', made(74, 'o1'), 'T3Blbk', 'FJ', made(74, 'o2')),
  'github-token': token('real'), 'gitlab-token': join('gl', 'pat-', made(20, 'gl')), 'slack-token': join('xo', 'xb-', made(12, 's1', DIGITS), '-', made(13, 's2', DIGITS), '-', made(24, 's3')),
  'slack-webhook': join('https://hooks.sl', 'ack.com/services/T', made(10, 'w1', UPPER), '/B', made(10, 'w2', UPPER), '/', made(24, 'w3')), 'stripe-live': join('sk', '_live_', made(99, 'st')),
  'webhook-secret': join('wh', 'sec_', made(32, 'wh')), 'supabase-token': join('sb', '_secret_', made(22, 'sb'), '_', made(8, 'sb')), 'npm-token': join('np', 'm_', made(36, 'npm')),
  'vercel-token': join('vc', 'p_', made(56, 'vc')), 'huggingface-token': join('h', 'f_', made(34, 'hf')), 'replicate-token': join('r', '8_', made(37, 'r8')), 'groq-key': join('gs', 'k_', made(52, 'gsk')),
  'xai-key': join('xa', 'i-', made(80, 'xai')), 'perplexity-key': join('pp', 'lx-', made(48, 'pplx')), 'resend-key': join('r', 'e_', made(8, 're'), '_', made(24, 're')), 'sendgrid-key': join('S', 'G.', made(22, 'sg'), '.', made(43, 'sg')),
  'firecrawl-key': join('f', 'c-', made(32, 'fc', HEX)), 'notion-token': join('nt', 'n_', made(11, 'nt', DIGITS), made(35, 'nt')), 'linear-token': join('lin', '_oauth_', made(40, 'lin', HEX)), 'digitalocean-token': join('do', 'p_v1_', made(64, 'do', HEX)),
  'cloudflare-token': join('cf', 'ut_', made(48, 'cf')), 'fly-token': join('fm', '2_', made(300, 'fly')), 'doppler-token': join('dp', '.st.prd.', made(43, 'dp')), 'neon-key': join('na', 'pi_', made(64, 'neon', LOWER)),
  'shopify-token': join('sh', 'pat_', made(32, 'shp', HEX)), 'apify-token': join('ap', 'ify_api_', made(36, 'apify')), 'sentry-token': join('sn', 'tryu_', made(64, 'sentry', HEX)), 'posthog-key': join('ph', 'x_', made(43, 'phx')),
  'tavily-key': join('tv', 'ly-dev-', made(32, 'tvly')), 'telegram-bot-token': join(made(10, 'tg', DIGITS), ':', 'AA', made(33, 'tg')), 'google-key': join('AI', 'za', made(35, 'aiza')), 'aws-key-id': join('AK', 'IA', made(16, 'akia', UPPER)),
  'stripe-test-key': join('sk', '_test_', made(24, 'stt')),
}

export function fakeGitleaks(t, body, version = '8.30.1') {
  const { env } = fakeHome(t), bin = tempDir(t)
  script(path.join(bin, 'gitleaks'), `[ "$1" = version ] && { echo '${version}'; exit; }
N=$(ls '${bin}' | grep -c '^run'); while ! mkdir '${bin}/run'$N 2>/dev/null; do N=$((N + 1)); done; [ $N -gt 0 ] || exit 99
WORD=$(printf '%s\\n' "$GITLEAKS_CONFIG_TOML" | sed -n "s/^regex = '''\\(alive[0-9a-f]*\\)'''$/\\1/p")
${body}`)
  // N counts from 1.
  spawnSync('mkdir', [path.join(bin, 'run0')])
  return { ...env, PATH: `${bin}:${env.PATH}` }
}
// The lines of a fake gitleaks that reads all and answers for both words, with more hits in front (JSON, each with a comma behind).
export const ALIVE = (more = '') => `L=$(cat | grep -n "$WORD" | cut -d: -f1); set -- $L
printf '[%s{"RuleID":"alive","StartLine":%s,"EndLine":%s,"Match":"x","Secret":"x"},{"RuleID":"alive","StartLine":%s,"EndLine":%s,"Match":"x","Secret":"x"}]' '${more}' $1 $1 $2 $2; exit 9`
