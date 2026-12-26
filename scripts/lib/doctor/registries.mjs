// scripts/lib/doctor/registries.mjs
// Which registries npm and pnpm may use for a project, to see if a package that a lockfile says nothing about can
// be a private one. One function decides, and every doubt makes isUnread true: then no name of unknown
// origin is sent. Rare settings are not understood, only noticed. Pure; nothing here is ever printed.
//
// registriesOf({project, owner, env, home, read}) -> {isOther, scopes: Set, isUnread}
//   project, owner  [[form, path]]: files that may be there, form 'rc' (.npmrc) or 'yaml' (pnpm). path is absolute for the owner's
//   env, home       the owner's environment and home folder
//   read(path, isOwners) -> {ok: true, text} | {ok: false, why}
//   isOther         a general registry that is not npmjs, in any of them
//   scopes          '@scope' with another registry in any of them, in lower case
//   isUnread        something in them could not be read or followed. Nothing lifts what another file says: a project cannot
//                   make the owner's private names public, and a file that a project names is not opened
// NO_SETTINGS: that of a computer without any
import path from 'node:path'
import { entriesOf, fromYaml, isTable, own } from './manifests.mjs'

export const NO_SETTINGS = Object.freeze({ isOther: false, scopes: new Set(), isUnread: false })

const { dirname, join, normalize } = path.posix
const MAX_LINE = 5000
const REGISTRY = /^(?:(@[^:\s]+):)?registry$/
// Anything else that is meant for registries: `registry[]`, `@scope:registry x`.
const LIKE_REGISTRY = /^(?:@.*:)?registry(?![\w-])/
const PLACE = /^(prefix|globalconfig|userconfig|npmrcauthfile)(?![\w-])/
// A path and nothing else: no comment behind it, no variable but the home folder.
const PATH = /^(?:~|\$\{HOME\})?(\/[\w.@+/ -]*)$/

const unquoted = text => text.trim().replace(/^(["'])(.*)\1$/, '$2')
const isNpmjs = address => {
  try { const { protocol, host, pathname } = new URL(address); return /^https?:$/.test(protocol) && host === 'registry.npmjs.org' && pathname === '/' } catch { return false }
}
// npm_config_user_config, npmrc-auth-file and npmrcAuthFile; a scope stays as it is.
const plain = key => (key.startsWith('@') ? key : key.replace(/[-_]/g, '')).toLowerCase()

export function registriesOf({ project = [], owner = [], env = {}, home = '', read }) {
  const found = { isOther: false, scopes: new Set(), isUnread: false }, opened = new Map()
  const doubt = () => { found.isUnread = true }

  // One setting, from whatever file or variable. value: a text, or what else the YAML has there.
  const take = (key, value, isOwners) => {
    const [, scope] = REGISTRY.exec(key) ?? [], [, place] = PLACE.exec(key) ?? []
    if (REGISTRY.test(key)) {
      if (typeof value === 'string' && isNpmjs(value)) return
      if (scope) found.scopes.add(scope)
      else found.isOther = true
    } else if (key.includes('$') || LIKE_REGISTRY.test(key)) doubt()
    else if (place) {
      const [whole, end] = typeof value === 'string' ? PATH.exec(value) ?? [] : []
      if (place !== key || !whole || !isOwners) doubt()
      else if (place === 'prefix') open('rc', globalIn(whole.startsWith('/') ? end : join(home, end)), true)
      else if (!open('rc', normalize(whole.startsWith('/') ? end : join(home, end)), true)) doubt()
    }
  }

  // Whether there is such a file.
  const open = (form, file, isOwners) => {
    if (opened.has(file)) return opened.get(file)
    const { ok, text, why } = read(file, isOwners)
    opened.set(file, why !== 'missing')
    if (!ok) { if (why !== 'missing') doubt() } else SETTINGS[form](text, (key, value) => take(key, value, isOwners), doubt)
    return why !== 'missing'
  }

  for (const [form, file] of project) open(form, file, false)
  for (const [form, file] of owner) open(form, file, true)
  for (const [name, value] of Object.entries(env)) {
    const [, key] = /^p?npm_config_(.+)$/i.exec(name) ?? (name === 'PREFIX' ? [name, name] : [])
    if (key) take(plain(key), value, true)
  }
  // npm's global settings lie beside the folder of its program, which is on the PATH.
  for (const bin of (env.PATH ?? '').split(':')) if (bin.startsWith('/')) open('rc', globalIn(dirname(join(bin, '.'))), true)
  return found
}

const globalIn = prefix => join(prefix, 'etc/npmrc')

const SETTINGS = {
  rc(text, take, doubt) {
    for (const line of text.split(/[\r\n]+/)) {
      const words = line.trim(), at = words.indexOf('=')
      // Lines with a token begin with the address that it is for.
      if (words === '' || /^(?:[;#]|\/\/)/.test(words)) continue
      if (words.length > MAX_LINE) doubt()
      else take(plain(unquoted(at === -1 ? words : words.slice(0, at))), at === -1 ? '' : unquoted(words.slice(at + 1)))
    }
  },
  yaml(text, take, doubt) {
    const table = fromYaml(text)
    if (!table) { doubt(); return }
    for (const [name, value] of Object.entries(table)) {
      const key = plain(name)
      if (key === 'registries') {
        if (!isTable(value)) doubt()
        for (const [scope, address] of entriesOf(value)) take(scope === 'default' ? 'registry' : `${plain(scope)}:registry`, address)
      } else if (key === 'namedregistries') take('registry', null) // a package of one looks in the lockfile like any other
      else take(key, value)
    }
  },
}
