// tests/doctor/packages-fixture.mjs
// What the tests of the lockfiles and of the check `packages` share. The files are in fixtures/packages/.
// None of them has the name of a lockfile, or this repository would seem to use these packages.
//
// npm-shop.json, npm-answer.json: a lockfile that npm made for a project with made-up names, and what npm's
//   service said about its packages and about a known piece of malware, in December 2026
// uv-service.txt: a lockfile that uv made. pnpm-shop.txt: written by hand, in the form of pnpm 9 to 11
// manifests.json: what each was made from, {kind: {path: text}}
//
// LOCK, MANIFESTS: these texts, by kind. FILE: the file name of a lockfile, by kind. ADVISORIES: npm's answer
// read(kind, {lock?, manifests?, registries?, left?}?) -> readLock, with these manifests beside it
// leads(lock, name, version?) -> [text], sorted: what brings a package, 'importer direct', with ' dev' when it is
//   for development and ' *' when it is the package itself
// npmLock({name: version | entry}, {root?, more?}?) -> text of a package-lock.json whose root needs all of them, at npmjs.
//   root: instead of these names, the root's entry. more: other entries, {place: entry}
// projectOf({name: spec}, more?) -> text of a package.json. entry(name, version, more?) -> one of a lockfile
// service({npm?, osv?, fail?}?) -> fetch for globalThis.fetch, answering as npm and OSV do; `sent`: the requests, as in
//   fake-fetch.mjs. npm: {name: [advisory]}, ADVISORIES if not given. osv: {ids: {'name version': [id]}, records: {id: record}}.
//   fail(request, n) -> what to answer to request n instead: {status?, body?}, 'fails', 'never' or nothing
// advisory(id, range, severity?, cwe?) -> one of npm
import fs from 'node:fs'
import path from 'node:path'
import { ROOT } from '../helpers.mjs'
import { readLock } from '../../scripts/lib/doctor/lockfiles.mjs'

const textOf = name => fs.readFileSync(path.join(ROOT, 'tests/doctor/fixtures/packages', name), 'utf8')
export const LOCK = { npm: textOf('npm-shop.json'), pnpm: textOf('pnpm-shop.txt'), uv: textOf('uv-service.txt') }
export const FILE = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', uv: 'uv.lock' }
export const MANIFESTS = JSON.parse(textOf('manifests.json'))
export const ADVISORIES = JSON.parse(textOf('npm-answer.json'))

export const read = (kind, { lock = LOCK[kind], manifests = MANIFESTS[kind], registries, left } = {}) =>
  readLock(kind, lock, { registries: registries && (() => registries), left, manifests: file => (Object.hasOwn(manifests, file) ? { ok: true, text: manifests[file] } : { ok: false, why: 'missing' }) })

export const leads = (lock, name, version) => lock.packages.filter(p => p.name === name && (version === undefined || p.version === version))
  .flatMap(p => p.direct.map(d => `${d.importer} ${d.name}${d.dev ? ' dev' : ''}${d.isItself ? ' *' : ''}`)).sort()

export const entry = (name, version, more = {}) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`, ...more })
export function npmLock(packages, { root, more = {} } = {}) {
  const entries = Object.entries(packages).map(([name, x]) => [name, typeof x === 'string' ? entry(name, x) : x])
  return JSON.stringify({
    name: 'demo', lockfileVersion: 3, packages: { '': root ?? { dependencies: Object.fromEntries(entries.map(([name, x]) => [name, x.version])) }, ...Object.fromEntries(entries.map(([name, x]) => [`node_modules/${name}`, x])), ...more },
  }, null, 2)
}
export const projectOf = (dependencies, more = {}) => JSON.stringify({ name: 'demo', dependencies, ...more })

export const advisory = (id, range, severity = 'high', cwe = ['CWE-79']) => ({ url: `https://github.com/advisories/${id}`, severity, vulnerable_versions: range, cwe })

const NPM = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', OSV = 'https://api.osv.dev/v1/'
export function service({ npm = ADVISORIES, osv = { ids: {}, records: {} }, fail = () => {} } = {}) {
  const sent = []
  const fetch = async (input, init = {}) => {
    const request = new Request(input, { ...init, signal: undefined }), body = await request.text()
    const seen = { method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body, redirect: init.redirect }
    sent.push(seen)
    const instead = fail(seen, sent.length)
    if (instead === 'fails') throw new TypeError('fetch failed')
    if (instead === 'never') return new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(init.signal.reason)) })
    if (instead) return new Response(typeof instead.body === 'string' ? instead.body : JSON.stringify(instead.body ?? {}), { status: instead.status ?? 200 })
    if (request.url === NPM) return Response.json(Object.fromEntries(Object.keys(JSON.parse(body)).filter(name => Object.hasOwn(npm, name)).map(name => [name, npm[name]])))
    if (request.url === `${OSV}querybatch`) return Response.json({ results: JSON.parse(body).queries.map(q => ({ vulns: (osv.ids[`${q.package.name} ${q.version}`] ?? []).map(id => ({ id })) })) })
    const id = request.url.startsWith(`${OSV}vulns/`) ? request.url.slice(`${OSV}vulns/`.length) : ''
    if (Object.hasOwn(osv.records, id)) return Response.json({ id, ...osv.records[id] })
    throw new TypeError(`no answer for ${request.url}`)
  }
  return Object.assign(fetch, { sent })
}
