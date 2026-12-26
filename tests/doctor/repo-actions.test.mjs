// tests/doctor/repo-actions.test.mjs
// actions: the workflows of GitHub, and the reader for their YAML.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { readWorkflow } from '../../scripts/lib/doctor/checks/repo-workflow.mjs'
import { plainOf, readYaml } from '../../scripts/lib/doctor/checks/repo-yaml.mjs'
import { fakeHome, makeRepo } from './fixture.mjs'
import { look as lookFor, next, none, one, URL } from './work-fixture.mjs'

const ID = 'actions', SHA = 'a1'.repeat(20)
const at = name => `.github/workflows/${name}`
const repo = (t, files, options) => makeRepo(t, { files: Object.fromEntries(Object.entries(files).map(([name, text]) => [at(name), text])), ...options })
const look = (t, r, options) => lookFor(t, r, ID, options)
// A workflow with one job; each step is given as its lines.
const flow = (on, ...steps) => [`on: ${on}`, 'jobs:', '  build:', '    runs-on: ubuntu-latest', '    steps:', ...steps.flatMap(step => [step].flat().map((line, i) => `      ${i ? '  ' : '- '}${line}`)), ''].join('\n')
const checkout = ref => ['uses: actions/checkout@v4', 'with:', `  ref: ${ref}`]
const heads = text => { const { gaps, heads: found } = readWorkflow(text); assert.deepEqual(gaps, []); return found.map(h => h.ref) }
const fields = text => { const { gaps, eventTexts } = readWorkflow(text); assert.deepEqual(gaps, []); return eventTexts.map(e => e.field) }

test('pr-head-checkout: found under both triggers, urgent when the repository is public, and nothing of the ref is shown', async t => {
  for (const trigger of ['pull_request_target', 'workflow_run']) {
    const f = await one(t, repo(t, { 'a.yml': flow(trigger, checkout('${{ github.event.pull_request.head.sha }}')) }), ID)
    assert.deepEqual([f.rule, f.cls, f.clsPublic, f.line, f.seen], ['pr-head-checkout', 'important', 'urgent', 8, { trigger, job: "job 'build'", line: 8, ref: 'head sha' }])
    assert.doesNotMatch(JSON.stringify([f, next(f)]), /head\.sha|\$\{\{/)
  }
  for (const [trigger, ref] of [['pull_request', '${{ github.event.pull_request.head.sha }}'], ['pull_request_target', '${{ github.event.pull_request.base.sha }}'], ['pull_request_target', 'main'], ['workflow_run', '${{ github.sha }}']]) await none(t, repo(t, { 'a.yml': flow(trigger, checkout(ref)) }), ID)
})

test('pr-head-checkout is urgent in a public repository', async t => {
  const r = repo(t, { 'a.yml': flow('pull_request_target', checkout('${{ github.head_ref }}')) }, { remote: URL })
  const { env } = fakeHome(t)
  const { store } = await look(t, r, { env })
  store.visibility('example-org/demo', 'public')
  assert.equal((await look(t, r, { env })).findings[0].cls, 'urgent')
})

test('the forms in which people write the head of a pull request', () => {
  const forms = {
    '${{ github.event.pull_request.head.sha }}': 'head sha', '${{github.event.pull_request.head.sha}}': 'head sha', '"${{ github.event.pull_request.head.sha || github.sha }}"': 'head sha', "${{ github.event['pull_request']['head']['sha'] }}": 'head sha',
    '${{ github.event.workflow_run.head_sha }}': 'head sha', '${{ GitHub.Event.Pull_Request.Head.Sha }}': 'head sha', '${{ github.event.workflow_run.pull_requests[0].head.sha }}': 'head sha',
    '${{ github.event.pull_request.head.ref }}': 'head branch', '${{ github.head_ref }}': 'head branch', '${{github.head_ref}}': 'head branch', '${{ github.event.workflow_run.head_branch }}': 'head branch',
    'refs/pull/${{ github.event.number }}/merge': 'merge ref', "${{ format('refs/pull/{0}/merge', github.event.number) }}": 'merge ref', '${{ github.event.pull_request.merge_commit_sha }}': 'merge ref', 'refs/pull/${{ github.event.number }}/head': 'other',
  }
  for (const [ref, kind] of Object.entries(forms)) assert.deepEqual(heads(flow('pull_request_target', checkout(ref))), [kind], ref)
  assert.deepEqual(heads(flow('pull_request_target', ['uses: actions/checkout@v4', 'with:', '  repository: ${{ github.event.pull_request.head.repo.full_name }}'])), ['other'])
  for (const on of ['[push, pull_request_target]', '\n  pull_request_target:\n    types: [opened]', '\n  - push\n  - pull_request_target', '"pull_request_target" # why']) assert.deepEqual(heads(flow(on, checkout('${{ github.head_ref }}'))), ['head branch'], on)
  assert.deepEqual(heads(flow('pull_request_target', checkout('${{ env.REF }}')).replace('jobs:', 'env:\n  REF: ${{ github.head_ref }}\njobs:')), ['head branch'])
  const runs = {
    'gh pr checkout ${{ github.event.number }}': 'other', 'gh pr checkout "$NUMBER" --repo a/b': 'other', 'git fetch origin pull/${{ github.event.number }}/head:pr && git checkout pr': 'other', 'git fetch origin "+refs/pull/$N/merge"': 'merge ref',
    'git checkout ${{ github.event.pull_request.head.sha }}': 'head sha', 'git -C a fetch origin $GITHUB_REF && git switch ${{ github.head_ref }}': 'head branch',
  }
  for (const [command, kind] of Object.entries(runs)) assert.deepEqual(heads(flow('pull_request_target', ['run: |', `  echo a`, `  ${command}`])), [kind], command)
  assert.deepEqual(heads(flow('pull_request_target', ['run: git checkout "$HEAD"', 'env:', '  HEAD: ${{ github.event.pull_request.head.sha }}'])), ['head sha'])
  assert.deepEqual(heads(flow('pull_request_target', ['run: |', '  git fetch \\', '    origin pull/1/head'])), ['other'])
  for (const command of ['git diff ${{ github.event.pull_request.head.sha }}', 'gh pr view 1', '# gh pr checkout 1', 'git fetch origin main', 'git merge-base a ${{ github.event.pull_request.head.sha }}']) assert.deepEqual(heads(flow('pull_request_target', ['run: |', `  ${command}`])), [], command)
})

test('the head repository cloned or fetched in a command, and a head that goes through a variable of the step', async t => {
  const pr = 'github.event.pull_request', of = (lines, trigger = 'pull_request_target') => heads(flow(trigger, ['run: |', ...lines.map(line => `  ${line}`)]))
  for (const field of ['full_name', 'clone_url', 'git_url', 'ssh_url', 'html_url']) {
    const at = field === 'full_name' ? 'https://github.com/' : ''
    for (const command of [`git clone ${at}\${{ ${pr}.head.repo.${field} }} pr && cd pr && npm ci`, `git -c a=b clone --depth 1 "${at}\${{ ${pr}.head.repo.${field} }}"`, `git fetch ${at}\${{${pr}.head.repo.${field}}} main`, `git pull --no-edit ${at}\${{ ${pr}.head.repo.${field} }} main`, `gh repo clone \${{ ${pr}.head.repo.${field} }} pr -- --depth 1`]) assert.deepEqual(of([command]), ['other'], command)
    assert.deepEqual(of([`git clone ${at}\${{ github.event.workflow_run.head_repository.${field} }}`], 'workflow_run'), ['other'], field)
    assert.deepEqual(of([`git clone ${at}\${{ ${pr}.base.repo.${field} }}`, `echo \${{ ${pr}.head.repo.${field} }}`, `gh repo view \${{ ${pr}.head.repo.${field} }}`]), [], field)
  }
  assert.deepEqual(of([`git clone -b \${{ github.head_ref }} https://github.com/\${{ ${pr}.head.repo.full_name }}`]), ['head branch'])
  const sha = `\${{ ${pr}.head.sha }}`
  for (const [lines, want] of [
    [[`SHA="${sha}"`, 'git fetch origin "$SHA"', 'git checkout "$SHA"', 'npm ci'], ['head sha', 'head sha']], [[`export SHA=${sha}`, 'git reset --hard ${SHA}'], ['head sha']], [[`A=1 REF='\${{ github.head_ref }}' # b`, 'git switch $REF'], ['head branch']],
    [[`if [ -n "$X" ]; then SHA=${sha}; fi; git checkout $SHA`], ['head sha']], [[`SHA=${sha}`, 'OTHER="$SHA"', 'git checkout $OTHER'], ['head sha']], [[`SHA="\${{ ${pr}.head.sha || github.sha }}"`, 'git checkout $SHA'], ['head sha']], [[`git checkout \${{ ${pr}.head.sha || github.sha }}`], ['head sha']],
    [[`URL=\${{ ${pr}.head.repo.clone_url }}`, 'git clone "$URL" pr'], ['other']], [['N=${{ github.event.number }}', 'REF=refs/pull/$N/merge', 'git fetch origin $REF'], ['merge ref']],
    // Another variable, another command, and one that is only spoken of.
    [[`SHA=${sha}`, 'git checkout $sha $SHA2', 'git log $SHA', 'echo $SHA'], []], [['git checkout $SHA', `SHA=${sha}`], []], [[`# SHA=${sha}`, 'git checkout $SHA'], []], [[`SHA=\${{ ${pr}.base.sha }}`, 'git checkout $SHA'], []],
  ]) assert.deepEqual(of(lines), want, lines.join('\n'))
  assert.deepEqual(heads(flow('pull_request_target', ['run: |', '  REF="$HEAD"', '  git checkout $REF', 'env:', `  HEAD: ${sha}`])), ['head sha'])
  assert.deepEqual(heads(flow('pull_request_target', ['run: git clone "$URL" pr', 'env:', `  URL: \${{ ${pr}.head.repo.clone_url }}`])), ['other'])
  // The same value put into the command by GitHub itself, also through a second name.
  for (const command of ['git clone ${{ env.URL }} pr', 'git pull ${{ env.AGAIN }} main']) assert.deepEqual(heads(flow('pull_request_target', [`run: ${command}`, 'env:', `  URL: \${{ ${pr}.head.repo.clone_url }}`, '  AGAIN: ${{ env.URL }}'])), ['other'], command)
  assert.deepEqual(heads(flow('pull_request_target', ['uses: actions/checkout@v4', 'with:', '  repository: ${{ env.FROM }}', 'env:', `  FROM: \${{ ${pr}.head.repo.full_name }}`])), ['other'])
  assert.deepEqual(heads(flow('pull_request_target', ['run: git clone ${{ env.URL }} pr', 'env:', `  URL: \${{ ${pr}.base.repo.clone_url }}`, '  ROUND: ${{ env.ROUND }}'], ['run: git pull ${{ env.ROUND }}', 'env:', '  ROUND: ${{ env.ROUND }}'])), [])
  // In a step of its own the variable is another one.
  assert.deepEqual(heads(flow('pull_request_target', [`run: SHA=${sha}`], ['run: git checkout $SHA'])), [])
  await none(t, repo(t, { 'a.yml': flow('pull_request', ['run: |', `  SHA=${sha}`, '  git checkout $SHA', `  git clone \${{ ${pr}.head.repo.clone_url }}`]) }), ID)
  const f = await one(t, repo(t, { 'a.yml': flow('pull_request_target', ['run: |', `  SHA=${sha}`, '  git checkout $SHA']) }), ID)
  assert.deepEqual([f.rule, f.line], ['pr-head-checkout', 8])
})

test('a script with very many open expressions, operators or variables is read in a moment', () => {
  const start = process.cpuUsage()
  for (const part of ['${{ ', '&& ', 'A=$A ', 'A= ', "${{ '"]) readWorkflow(flow('pull_request_target', ['run: |', `  ${part.repeat(500000 / part.length)}`]))
  const { user, system } = process.cpuUsage(start)
  assert.ok(user + system < 15e6, `${(user + system) / 1e6} s`)
})

test('a ref that another step makes is needs-you', async t => {
  const r = repo(t, { 'a.yml': flow('pull_request_target', checkout('${{ steps.pr.outputs.sha }}')) })
  const { findings, notChecked } = await look(t, r)
  assert.deepEqual([findings, notChecked.map(n => n.kind)], [[], ['needs-you']])
  assert.match(notChecked[0].text, /'\.github\/workflows\/a\.yml' \(line 8\).*another step/)
  await none(t, repo(t, { 'a.yml': flow('push', checkout('${{ steps.pr.outputs.sha }}')) }), ID)
})

test('event-text-in-run: found with its line, and each field that people outside can write', async t => {
  const f = await one(t, repo(t, { 'a.yml': flow('issues', ['run: |', '  echo a', '  echo "${{ github.event.issue.title }}"']) }), ID)
  assert.deepEqual([f.rule, f.cls, f.line, f.seen], ['event-text-in-run', 'important', 8, { job: "job 'build'", line: 8, field: 'title' }])
  const forms = {
    'github.event.issue.title': 'title', 'github.event.issue.body': 'body', 'github.event.comment.body': 'body', 'github.event.review.body': 'body', 'github.event.pull_request.title': 'title', 'github.event.pull_request.head.ref': 'branch', 'github.event.pull_request.head.label': 'branch',
    'github.head_ref': 'branch', 'github.event.workflow_run.head_branch': 'branch', 'github.event.head_commit.message': 'message', 'github.event.commits[0].message': 'message', 'join(github.event.commits.*.message)': 'message', 'github.event.label.name': 'label', 'github.event.pull_request.labels.*.name': 'label',
    'github.event.head_commit.author.name': 'author', 'github.event.commits[0].author.email': 'author', 'github.event.pages[0].page_name': 'page name', "github.event['issue'].title": 'title', "github.event.issue.title || 'none'": 'title', 'toJSON(github.event)': 'whole event', 'toJson(github.event.pull_request)': 'whole event',
  }
  for (const [name, field] of Object.entries(forms)) for (const run of [`echo \${{ ${name} }}`, `echo \${{${name}}}`]) assert.deepEqual(fields(flow('push', [`run: ${run}`])), [field], name)
  assert.deepEqual(fields(flow('issues', ['uses: actions/github-script@v7', 'with:', '  script: |', '    core.info("${{ github.event.issue.body }}")'])), ['body'])
})

test('github.event.pull_request.number and .head.sha in run are clean', async t => {
  for (const name of ['github.event.pull_request.number', 'github.event.pull_request.head.sha', 'github.event.pull_request.user.login', 'github.event.pull_request.base.ref', 'github.event_name', 'github.repository', "contains(github.event.comment.body, '/deploy')", "contains(toJSON(github.event.pull_request.labels.*.name), 'x')", "github.event.issue.title == 'x'", "'github.event.issue.title'"]) await none(t, repo(t, { 'a.yml': flow('pull_request', [`run: echo \${{ ${name} }}`]) }), ID)
})

test('event text passed through env: and used as "$TITLE" is clean; ${{ env.TITLE }} is not', async t => {
  const step = use => flow('issues', [`run: echo ${use}`, 'env:', '  TITLE: ${{ github.event.issue.title }}'])
  await none(t, repo(t, { 'a.yml': step('"$TITLE"') }), ID)
  assert.deepEqual(fields(step('${{ env.TITLE }}')), ['title'])
  await none(t, repo(t, { 'a.yml': flow('issues', ['name: ${{ github.event.issue.title }}', 'run: echo a']) }), ID)
})

test('a run block with a "#" inside a string keeps the rest of the line', () => {
  const bad = '${{ github.event.issue.title }}'
  for (const step of [['run: |', `  echo "a # b" ${bad}`], ['run: >-', '', '  # c', `  echo ${bad}`], [`run: 'echo "a # b" ${bad}'`], [`run: "echo \\"a # b\\" ${bad}"`], ['run: echo a', `  b ${bad}`], ['run:', `  echo ${bad}`], [`"run" : echo ${bad} # c`], ['run: |2', `   echo ${bad}`], [`run: 'a`, '', `  # b ${bad}'`]]) {
    assert.deepEqual(fields(flow('issues', step)), ['title'], step.join('\n'))
  }
  assert.deepEqual(fields(flow('issues', [`run: echo a # ${bad}`, `# run: ${bad}`])), [])
})

test('write-all: for the workflow and for one job; other permissions are clean', async t => {
  const r = repo(t, { 'a.yml': `permissions: write-all # all\n${flow('push', ['run: a']).replace('    steps:', '    permissions: "write-all"\n    steps:')}` })
  const f = await one(t, r, ID)
  assert.deepEqual([f.rule, f.cls, f.count, f.line], ['write-all', 'important', 2, 1])
  for (const rights of ['read-all', '{}', '\n  contents: write', '']) await none(t, repo(t, { 'a.yml': `permissions: ${rights}\n${flow('push', ['run: echo write-all'])}` }), ID)
})

test('unpinned-action: one line with a count; own, GitHub\'s and pinned ones are clean', async t => {
  const uses = (...specs) => flow('push', ...specs.map(spec => [`uses: ${spec}`]))
  await none(t, repo(t, { 'a.yml': uses('./local', 'actions/checkout@v4', 'github/codeql-action/init@v3', `example/a@${SHA}`, `example/a/b@${SHA} # v1`, `docker://alpine@sha256:${'0a'.repeat(32)}`) }), ID)
  const f = await one(t, repo(t, { 'a.yml': uses('example/a@v1', 'example/b@main', `example/c@${SHA.slice(0, 7)}`), 'b.yaml': uses('"example/a@v1"', 'docker://alpine:3', 'actions-of-others/x@v1') }), ID)
  assert.deepEqual([f.rule, f.cls, f.count, f.evidence.length], ['unpinned-action', 'convenient', 5, 5])
  assert.match(f.text, /^5 actions of others are used without a fixed commit/)
  assert.match(next(f).text, /commit id/)
})

test('one of two workflows is in actions.lock: only the other one counts', async t => {
  const call = 'on: push\njobs:\n  a:\n    uses: example/flows/.github/workflows/x.yml@v1\n'
  const lock = `version: v0.0.3\nworkflows:\n  ${at('a.yml')}:\n    - example/a@v1\ndependencies:\n  example/a@v1:\n    commit: sha1-${SHA}\n`
  const files = { 'a.yml': flow('push', ['uses: example/a@v1']), 'b.yml': flow('push', ['uses: example/b@v1']) }
  const f = await one(t, repo(t, { ...files, 'actions.lock': lock }), ID)
  assert.equal(f.count, 1)
  assert.ok(f.text.includes('example/b@v1') && !f.text.includes('example/a@v1'), f.text)
  // A call of a whole workflow counts always, and a lock that cannot be read locks nothing.
  assert.equal((await one(t, repo(t, { 'a.yml': call, 'actions.lock': lock }), ID)).count, 1)
  assert.equal((await one(t, repo(t, { ...files, 'actions.lock': '\tworkflows' }), ID)).count, 2)
})

test('a form that the reader does not know is needs-you by name, never clean, and the other files still count', async t => {
  const body = flow('push', ['run: a'])
  const forms = {
    braces: flow('push', ['{ run: [a] }']), 'braces over two lines': flow('push', ['{ run: a,', '  name: b }']), 'braces with an alias': flow('push', ['{ run: *a }']), 'braces with a merge key': flow('push', ['{ <<: a }']), 'braces without a value': flow('push', ['{ run:a }']), 'open quote in braces': flow('push', ['{ run: "a }']), 'expression in braces': flow('push', ['{ run: ${{ a }} }']), 'braces in on': flow('{ push: { branches: [main] } }', ['run: a']), 'braces in with': flow('push', ['uses: actions/checkout@v4', 'with: { ref: { a: b } }']), anchor: flow('push', ['run: &a b']), alias: flow('push', ['run: *a']), 'alias in brackets': flow('[push, *a]', ['run: a']),
    merge: flow('push', ['<<: x']), tab: body.replace('      - run', '\t- run'), 'tab after the key': body.replace('run: a', 'run:\ta'), documents: `${body}---\n${body}`, tag: flow('push', ['run: !x a']), escape: flow('push', ['run: "\\x24{{ a }}"']),
    'key alone': `? a\n: b\n${body}`, 'wrong indentation': `${body}    x: y\n   z: a\n`, 'open quote': flow('push', ['run: "a']), 'open bracket': 'on: [push\n', 'no map': '- a\n', 'jobs without trigger': body.replace('on: push\n', ''), deep: `on: push\n${Array.from({ length: 60 }, (_, i) => `${' '.repeat(i)}a:`).join('\n')}`, 'an alias behind very many braces': flow('push', ['run: *a']).replace('    steps:', `    strategy:\n      matrix:\n        include:\n${'          - { a: { b: c } }\n'.repeat(600)}    steps:`), directive: `%YAML 1.2\n---\n${body}`,
  }
  for (const [form, text] of Object.entries(forms)) {
    const { findings, notChecked } = await look(t, repo(t, { 'a.yml': text, 'b.yml': `permissions: write-all\n${body}` }))
    assert.deepEqual([findings.map(f => [f.rule, f.path, Boolean(f.partial)]), notChecked.map(n => n.kind)], [[['write-all', at('b.yml'), false]], ['needs-you']], form)
    assert.match(notChecked[0].text, /'\.github\/workflows\/a\.yml'/, form)
  }
  // Where nothing runs, braces do no harm.
  await none(t, repo(t, { 'a.yml': body.replace('    steps:', '    strategy:\n      matrix:\n        include:\n          - { os: a, node: 1 }\n          - {os: b,\n             node: 2}\n    steps:').replace('on: push', 'on:\n  push: { branches: [main] }') }), ID)
  await none(t, repo(t, { 'a.yml': '# all of it is commented out\n', 'b.yml': '' }), ID)
})

test('braces on one line with plain or quoted values are read like the block form', async t => {
  const bad = '${{ github.event.issue.title }}'
  await none(t, repo(t, { 'a.yml': `permissions: { contents: read, 'packages': "write", }\n${flow('{ push: , pull_request: }', ['uses: actions/setup-node@v4', 'with: { node-version: 20, registry-url: https://example.dev/#a } # b'], ['{ run: a }'])}` }), ID)
  assert.deepEqual(heads(flow('{ pull_request_target: }', ['uses: actions/checkout@v4', "with: { fetch-depth: 0, ref: '${{ github.head_ref }}' }"])), ['head branch'])
  assert.deepEqual(fields(flow('issues', [`{ name: "a, b", run: "echo ${bad}" }`])), ['title'])
  assert.deepEqual(fields(flow('issues', ['run: echo ${{ env.T }}', `env: { T: "${bad}" }`])), ['title'])
  const { gaps, uses } = readWorkflow(flow('push', ['{ uses: example/a@v1 }']))
  assert.deepEqual([gaps, uses.map(use => use.spec)], [[], ['example/a@v1']])
})

test('a known problem beside an unknown form is still shown', async t => {
  const { findings, notChecked } = await look(t, repo(t, { 'a.yml': `permissions: write-all\n${flow('push', ['run: *a'])}` }))
  assert.deepEqual([findings.map(f => [f.rule, f.partial]), notChecked.length], [[['write-all', true]], 1])
})

test('an item stays open while its workflow cannot be read, and goes with the file', async t => {
  const r = repo(t, { 'a.yml': `permissions: write-all\n${flow('push', ['uses: example/a@v1'])}` }), { env } = fakeHome(t), again = async () => (await look(t, r, { env })).findings.map(f => [f.rule, Boolean(f.stale)]).sort()
  assert.deepEqual(await again(), [['unpinned-action', false], ['write-all', false]])
  r.write(at('a.yml'), 'on: [\n')
  assert.deepEqual(await again(), [['unpinned-action', true], ['write-all', true]])
  r.git('rm', '-q', '-f', at('a.yml'))
  assert.deepEqual(await again(), [])
})

test('a changed job brings a dismissed checkout back', async t => {
  const steps = [checkout('${{ github.head_ref }}'), ['run: cat a']], r = repo(t, { 'a.yml': flow('pull_request_target', ...steps) }), { env } = fakeHome(t)
  const { findings: [f], store } = await look(t, r, { env })
  store.judge([{ id: f.id, rev: f.rev, as: 'dismissed', reason: 'accepted-risk' }])
  r.write(at('a.yml'), `# a comment\n${flow('pull_request_target', ...steps)}`)
  assert.equal((await look(t, r, { env })).findings.length, 0)
  r.write(at('a.yml'), flow('pull_request_target', ...steps, ['run: npm install']))
  assert.equal((await look(t, r, { env })).findings.length, 1)
})

test('a folder of workflows that is a link out of the repository closes nothing', async t => {
  const r = repo(t, { 'a.yml': `permissions: write-all\n${flow('push', ['run: a'])}` }), { env } = fakeHome(t)
  await look(t, r, { env })
  fs.rmSync(path.join(r.dir, '.github/workflows'), { recursive: true })
  fs.symlinkSync('/etc', path.join(r.dir, '.github/workflows'))
  r.commit('link')
  const { findings, notChecked } = await look(t, r, { env })
  assert.deepEqual([findings.map(f => f.stale), notChecked.map(n => n.kind)], [[true], ['needs-you']])
})

test('workflows: a lone carriage return ends a comment; U+0085, U+2028 or U+2029 anywhere, also in a comment or quotes, is needs-you', async t => {
  const step = '    steps:\n'
  assert.deepEqual(heads(flow('pull_request_target', ['run: a']).replace(step, `${step}      # next\r      - uses: actions/checkout@v4\r        with:\r          ref: \${{ github.head_ref }}\n`)), ['head branch'])
  for (const odd of ['\x85', '\u2028', '\u2029']) {
    // GitHub's reader ends a line there: this step runs, and here it is a comment.
    const hidden = flow('pull_request_target', ['run: a']).replace(step, `${step}      # next${odd}      - run: gh pr checkout 1\n`)
    const steps = [[`run: a # b${odd}c`], [`run: "a${odd}b"`], [`run: 'a${odd}b'`], [`{ run: "a${odd}b" }`], [`run: a${odd}b`], [`run: ${odd}a`], ['run: |', '  a', `  b # c${odd}d`], ['run: a', `  b${odd}c`], [`run${odd}: a`], [`{ run: a${odd}b }`], [`run: "a"${odd}`], ['run: a', `${odd}`]]
    for (const text of [hidden, `# a${odd}b\n${flow('push', ['run: a'])}`, `${flow('push', ['run: a'])}#${odd}`, flow(`[push${odd}]`, ['run: a']), ...steps.map(lines => flow('push', lines))]) assert.equal(readWorkflow(text).gaps[0]?.what, 'a sign that ends a line only for some readers', JSON.stringify(text))
  }
  const { findings, notChecked } = await look(t, repo(t, { 'a.yml': `permissions: write-all\n${flow('push', ['run: a # b\u2028c'])}` }))
  assert.deepEqual([findings.map(f => [f.rule, f.partial]), notChecked.map(n => [n.kind, n.text])], [[['write-all', true]], [['needs-you', "GitHub workflows not fully checked: '.github/workflows/a.yml' (line 7): it has a form that the scan does not know, a sign that ends a line only for some readers"]]])
})

test('readYaml: the forms that it takes', () => {
  const read = (...lines) => { const { root, gaps } = readYaml(lines.join('\n')); assert.deepEqual(gaps, []); return JSON.parse(JSON.stringify(plainOf(root))) }
  assert.deepEqual(read('---', 'a: 1 # one', "'b c': 'it''s'", '"d": "x\\ny"', 'e:', '- 1', '-  f: 2', '   g:', '     - 3', 'h: http://x.dev/#y', 'i: [a, "b, c", \'d\'] # e', 'j: [', '  a, # b', '  c', ']', 'k: {}', "k2: {a: b c, 'd e': 'it''s', \"f\": \"g}\", h: }", 'l: a', '  b', '', '  c', 'm:'), {
    a: '1', 'b c': "it's", d: 'x\ny', e: ['1', { f: '2', g: ['3'] }], h: 'http://x.dev/#y', i: ['a', 'b, c', 'd'], j: ['a', 'c'], k: {}, k2: { a: 'b c', 'd e': "it's", f: 'g}', h: '' }, l: 'a b  c', m: '',
  })
  assert.deepEqual(read('a: |', '  b # c', '', '    d', '  \te', 'f:', '  - |-', '    g', '  - h', 'i: |+ # j', '', 'k: l'), { a: 'b # c\n\n  d\n\te', f: ['g', 'h'], i: '', k: 'l' })
  assert.deepEqual(read('- - a', '  - b', '- c: d\r', '  e: f'), [['a', 'b'], { c: 'd', e: 'f' }])
})
