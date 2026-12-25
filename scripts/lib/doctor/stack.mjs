// scripts/lib/doctor/stack.mjs
// What a project is made with, for the title of the report: names from the list here and version
// numbers, never a word of the project.
//
// stackOf(ctx) -> Promise<[string]>: 'Expo 58', from the tracked manifests near the top of the
//   checkout. Empty when they cannot be listed, or not in time: a title is no reason to stop. A
//   mistake in the code is thrown.
// stackFrom([[path, text]]) -> [string], in the order of the list. Of two versions the one in the
//   first file counts. The minor number is shown where it is what changes: 0.84, Python 3.12.
import path from 'node:path'
import { readInside } from './read.mjs'

// [shown, kind of manifest, name in it, names that make it superfluous]
const LIST = [
  ['Next.js', 'npm', 'next'], ['Expo', 'npm', 'expo'], ['React Native', 'npm', 'react-native'], ['Nuxt', 'npm', 'nuxt'], ['SvelteKit', 'npm', '@sveltejs/kit'], ['Astro', 'npm', 'astro'],
  ['Remix', 'npm', '@remix-run/react'], ['Angular', 'npm', '@angular/core'], ['Electron', 'npm', 'electron'], ['Vue', 'npm', 'vue', ['Nuxt']], ['Svelte', 'npm', 'svelte', ['SvelteKit']],
  ['React', 'npm', 'react', ['Next.js', 'Expo', 'React Native', 'Remix']], ['NestJS', 'npm', '@nestjs/core'], ['Express', 'npm', 'express'], ['Fastify', 'npm', 'fastify'], ['Hono', 'npm', 'hono'],
  ['Prisma', 'npm', 'prisma'], ['Prisma', 'npm', '@prisma/client'], ['Drizzle', 'npm', 'drizzle-orm'], ['TypeScript', 'npm', 'typescript'],
  ['Django', 'python', 'django'], ['FastAPI', 'python', 'fastapi'], ['Flask', 'python', 'flask'], ['SQLAlchemy', 'python', 'sqlalchemy'], ['Python', 'python', 'requires-python'],
  ['Rails', 'ruby', 'rails'], ['Laravel', 'composer', 'laravel/framework'], ['Go', 'go', 'go'], ['Rust', 'cargo'], ['Flutter', 'dart', 'flutter'], ['Supabase', 'supabase'],
]
const WITH_MINOR = new Set(['Python', 'Go'])
const KINDS = {
  'package.json': 'npm', 'pyproject.toml': 'python', 'requirements.txt': 'python', Gemfile: 'ruby', 'composer.json': 'composer', 'go.mod': 'go', 'Cargo.toml': 'cargo', 'pubspec.yaml': 'dart',
}
const ASIDE = /(?:^|\/)(?:node_modules|vendor|tests?|__tests__|e2e|fixtures?|examples?|docs?|templates?)\//
const MAX_FILES = 30, MAX_DEPTH = 3, MAX_LINE = 200

const kindOf = file => (/(?:^|\/)supabase\/config\.toml$/.test(file) ? 'supabase' : KINDS[path.posix.basename(file)])
const depthOf = file => file.split('/').length

export async function stackOf(ctx) {
  let tracked
  try { ({ tracked } = await ctx.files()) } catch (e) {
    // git, the system and the time give a code; those of Node for a wrong argument start with ERR_.
    if (e?.code === undefined || String(e.code).startsWith('ERR_')) throw e
    return []
  }
  const files = tracked.map(f => f.path).filter(file => kindOf(file) && depthOf(file) <= MAX_DEPTH && !ASIDE.test(file))
  const near = files.sort((a, b) => depthOf(a) - depthOf(b) || (a < b ? -1 : 1)).slice(0, MAX_FILES)
  return stackFrom(near.map(file => [file, readInside(ctx.repo.top, file)]).filter(([, r]) => r.ok).map(([file, r]) => [file, r.text]))
}

export function stackFrom(files) {
  const found = new Map() // shown -> version or ''
  for (const [file, text] of files) {
    const kind = kindOf(file), versions = READERS[kind]?.(text)
    for (const [shown, of, name] of LIST) {
      if (of !== kind || found.get(shown)) continue
      if (!name) found.set(shown, '')
      else if (versions.has(name)) found.set(shown, versionOf(versions.get(name), WITH_MINOR.has(shown)))
    }
  }
  const names = [...new Set(LIST.filter(([shown, , , by = []]) => found.has(shown) && !by.some(other => found.has(other))).map(([shown]) => shown))]
  return names.map(shown => `${shown} ${found.get(shown)}`.trim())
}

// '58' of '~58.0.1', '0.84' of '0.84.0', '' of 'latest' or 'workspace:*'.
function versionOf(spec, withMinor) {
  const [, major, minor] = (typeof spec === 'string' && spec.match(/^[\s~^=<>!v]{0,5}(\d{1,5})(?:\.(\d{1,5}))?/)) || []
  if (major === undefined) return ''
  return minor !== undefined && (withMinor || major === '0') ? `${major}.${minor}` : major
}

const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)

function fromJson(text, fields) {
  let json
  try { json = JSON.parse(text) } catch { return new Map() }
  return new Map(fields.flatMap(field => (isObject(json?.[field]) ? Object.entries(json[field]) : [])))
}

// Name and version of each line that has the form of one. A long line is cut, so each costs little.
function fromLines(text, form) {
  return new Map(text.split('\n').map(line => line.slice(0, MAX_LINE).match(form)).filter(Boolean).map(([, name, version]) => [name.toLowerCase(), version]))
}

const READERS = {
  npm: text => fromJson(text, ['devDependencies', 'dependencies']),
  composer: text => fromJson(text, ['require']),
  // 'fastapi[standard]>=0.120', a poetry line django = "^5.0", requires-python = ">=3.12"
  python: text => new Map([...pythonNames(text)]),
  ruby: text => fromLines(text, /^\s*gem ['"]([\w-]+)['"](?:, ?['"]([^'"]*)['"])?/),
  go: text => fromLines(text, /^(go) ([\d.]+)\s*$/),
  dart: text => fromLines(text, /^ {2}(flutter):/),
}

function* pythonNames(text) {
  for (const line of text.split('\n')) {
    for (const [, name, version] of line.slice(0, MAX_LINE).matchAll(/(?<![\w./-])([A-Za-z][\w-]{1,30})(?:\[[\w, -]{0,60}\])? ?(?:= ?["'])?([~^=<>!]{0,2} ?\d[\d.]{0,20})?/g)) {
      if (version || /^\s*["']?[\w-]+["']?,?\s*$/.test(line)) yield [name.toLowerCase(), version]
    }
  }
}
