// tests/doctor/config-fixture.mjs
// What the tests of the checks for secrets in configuration files share. Every value is made here at run time
// from a digest and from pieces, so that no scanner takes a test file for a leak.
//
// made(n, seed?, set?) -> n characters that look random, always the same for one seed
// token(seed?) -> a certain format (a GitHub token); anthropic(seed?) -> another one
// serviceJwt() -> a service-role JWT, a certain value; password(seed?) -> only a name can say what it is
// privateKey() -> a PEM text; publicKey() -> its other half; MARK(what) -> the line that begins or ends a key
// json(value) -> a text with one string on each line, as Claude Code writes it
// home(t, {settings?, local?, claude?}) -> {home, state, env}: a fake home with these objects (or texts) in ~/.claude/settings.json,
//   ~/.claude/settings.local.json and ~/.claude.json
// kinds(f) -> the kinds of the values of a finding, sorted; certainties(f)
// noLeak(value, ...texts): no text holds the value, or eight characters in a row of it
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHome } from './fixture.mjs'

const ALL = [['a', 26], ['A', 26], ['0', 10]].map(([first, n]) => Array.from({ length: n }, (_, i) => String.fromCharCode(first.charCodeAt(0) + i)).join('')).join('')
export function made(n, seed = '', set = ALL) {
  let out = ''
  for (let i = 0; out.length < n; i++) for (const byte of createHash('sha512').update(`${seed}/${n}/${i}`).digest()) if (out.length < n) out += set[byte % set.length]
  return out
}
export const token = (seed = '') => ['gh', 'p_', made(36, `token ${seed}`)].join('')
export const anthropic = (seed = '') => ['sk', '-ant', '-api03-', made(93, `anthropic ${seed}`), 'AA'].join('')
export const password = (seed = '') => `${made(20, `password ${seed}`)}7q`
const b64 = x => Buffer.from(JSON.stringify(x)).toString('base64url')
export const serviceJwt = () => [b64({ alg: 'HS256', typ: 'JWT' }), b64({ iss: 'supabase', role: 'service_role', exp: 4e9 }), made(43, 'jwt')].join('.')
export const MARK = (what, label = '') => ['-----', what, ' ', label, 'PRIVATE', ' KEY-----'].join('')

let pair
const keys = () => (pair ??= generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }))
export const privateKey = () => keys().privateKey
export const publicKey = () => keys().publicKey

export const json = value => `${JSON.stringify(value, null, 2)}\n`
const textOf = value => (typeof value === 'string' ? value : json(value))

export function home(t, { settings, local, claude } = {}) {
  const at = fakeHome(t)
  fs.mkdirSync(path.join(at.home, '.claude'))
  for (const [file, value] of [['.claude/settings.json', settings], ['.claude/settings.local.json', local], ['.claude.json', claude]]) if (value !== undefined) fs.writeFileSync(path.join(at.home, file), textOf(value))
  return at
}

export const kinds = f => f.values.map(v => v.seen.kind).sort()
export const certainties = f => f.values.map(v => v.certainty).sort()

export function noLeak(value, ...texts) {
  for (const text of texts) for (let i = 0; i + 8 <= value.length; i++) assert.ok(!text.includes(value.slice(i, i + 8)), `a piece of the value at ${i}`)
}
