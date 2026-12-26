// scripts/lib/doctor/test-paths.mjs
// Whether a file holds test data, samples or documentation, by its path alone. Every check asks here,
// so that one file is not test data for one of them and code for another.
//
// isTestPath(path, app?) -> boolean. path: relative to the repository, else a folder above it decides. app:
//   the folder of the nearest package.json, from appOf. An app in docs/ or examples/ is one like any other,
//   so of such a folder only what is below the app counts; a folder of tests counts wherever it is. The
//   answer lowers how loud a finding is; it is no reason to leave out a provider's real token.
// isSamplePath(path) -> boolean: a sample or a file for tests by its own name
// packagesIn(paths) -> Set of the folders that hold a package.json, '' for the top
// appOf(packages, path) -> the nearest of them above path, or ''
// installedIn(path, {isEnv, isNamed}?) -> the first folder on the way to a file that a tool filled, or '' when what is in the file
//   is the owner's. In installed packages nothing is, but an env file that no package brought. What else is in `venv` and
//   `.vs` counts as made by a tool only when isNamed: the value was judged by its name, not known by its form.
//   isEnv: the file is an env file
import path from 'node:path'

const TESTS = /(?:^|\/)(?:tests?|__tests?__|specs?|e2e|cypress|(?:__)?(?:mocks?|fixtures?|snapshots?)(?:__)?|test[-_]?(?:data|fixtures?|utils|helpers))\//i
const SHOWN = /(?:^|\/)(?:examples?|samples?|docs?|documentation)\//i
const DOCUMENT = /\.(?:md|mdx|markdown|rst|adoc)$/i
// app.test.ts, app_spec.rb, test_app.py, conftest.py
const TEST_FILE = /(?:^|\/)(?:[^/]*[._-](?:tests?|spec)\.[a-z]{1,5}|test_[^/]*\.py|conftest\.py)$/i
// .env.example, example.env, .env.local.sample, settings.template.json, .env.defaults. Not default.json or default.key, which
// are in use as they are, nor template.json, as Azure calls what it was deployed from.
const SAMPLE_FILE = /(?:^|\/)(?!template\.json$)(?:(?:[^/]*[._-])?(?:example|sample|template|tmpl|dist)(?:\.(?:env|json|local|pem|key))?|[^/]*[._-]defaults?)$/i
const TEST_ENV = /(?:^|\/)\.(?:env|dev\.vars)\.(?:test|testing|ci)(?:\.local)?$/i

const INSTALLED = new Set(['node_modules', 'site-packages', 'bower_components']), MADE = new Set([...INSTALLED, 'venv', '.venv', '.vs'])
export function installedIn(file, { isEnv = false, isNamed = false } = {}) {
  const folders = file.split('/').slice(0, -1), at = folders.findIndex(name => MADE.has(name)), isPackage = (isEnv ? folders.slice(0, -1) : folders).some(name => INSTALLED.has(name))
  return at !== -1 && (isPackage || (isNamed && !isEnv)) ? folders.slice(0, at + 1).join('/') : ''
}

export const isSamplePath = file => SAMPLE_FILE.test(file) || TEST_ENV.test(file)
export const isTestPath = (file, app = '') => isSamplePath(file) || [TESTS, DOCUMENT, TEST_FILE].some(re => re.test(file)) || SHOWN.test(app ? file.slice(app.length + 1) : file)

const folderOf = file => { const folder = path.posix.dirname(file); return folder === '.' ? '' : folder }
export const packagesIn = files => new Set(files.filter(file => /(?:^|\/)package\.json$/.test(file) && !/(?:^|\/)node_modules\//.test(file)).map(folderOf))
export function appOf(packages, file) {
  let folder = folderOf(file)
  while (folder && !packages.has(folder)) folder = folderOf(folder)
  return folder
}
