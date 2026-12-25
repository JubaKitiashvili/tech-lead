// scripts/lib/doctor/test-paths.mjs
// Whether a file holds test data, samples or documentation, by its path alone. Every check asks here,
// so that one file is not test data for one of them and code for another.
//
// isTestPath(path) -> boolean. path: relative to the repository, else a folder above it decides. The
//   answer lowers how loud a finding is; it is no reason to leave out a provider's real token.

const FOLDER = /(?:^|\/)(?:tests?|__tests?__|specs?|e2e|cypress|(?:__)?(?:mocks?|fixtures?|snapshots?)(?:__)?|test[-_]?(?:data|fixtures?|utils|helpers)|examples?|samples?|docs?|documentation)\//i
const DOCUMENT = /\.(?:md|mdx|markdown|rst|adoc)$/i
// app.test.ts, app_spec.rb, test_app.py, conftest.py
const TEST_FILE = /(?:^|\/)(?:[^/]*[._-](?:tests?|spec)\.[a-z]{1,5}|test_[^/]*\.py|conftest\.py)$/i
// .env.example, example.env, .env.local.sample, settings.template.json
const SAMPLE_FILE = /(?:^|\/)(?:[^/]*[._-])?(?:example|sample|template|tmpl|dist|defaults?)(?:\.(?:env|json|local|pem|key))?$/i
const TEST_ENV = /(?:^|\/)\.(?:env|dev\.vars)\.(?:test|testing|ci)(?:\.local)?$/i

export const isTestPath = path => [FOLDER, DOCUMENT, TEST_FILE, SAMPLE_FILE, TEST_ENV].some(re => re.test(path))
