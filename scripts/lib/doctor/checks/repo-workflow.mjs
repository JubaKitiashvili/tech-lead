// scripts/lib/doctor/checks/repo-workflow.mjs
// What one GitHub Actions workflow does, as far as the check `actions` asks: who can start it, which code it
// takes, which text from outside gets into its commands, and what it may write. Pure.
//
// readWorkflow(text) -> {gaps: [{line, what}], triggers, heads, eventTexts, writeAll, uses}
//   gaps        forms that the reader does not know, where they could hide one of these
//   triggers    [string]
//   heads       under a trigger of OUTSIDE, the places that take the code of the pull request:
//               {job, line, ref: 'head sha'|'head branch'|'merge ref'|'other', does}. does: a hash of the steps of this
//               job, to tell whether they changed
//   eventTexts  {job, line, field, place}: field is a fixed word, place the expression without spaces
//   writeAll    {job, line}: job is null for the whole workflow
//   uses        {spec, isCall, line}: isCall for a whole workflow that is called
//   job = {name, number}: name is text from the file
// lockedWorkflows(text) -> Set of the workflows that an actions.lock lists
import { sha256Hex } from '../../canonical.mjs'
import { plainOf, readYaml, valueOf } from './repo-yaml.mjs'

export const OUTSIDE = ['pull_request_target', 'workflow_run']
const MAX_EXPRESSION = 21000 // GitHub takes no longer one
const MAX_STEPS = 3 // from one env name to the next
const MAX_FOLLOWED = 2e7 // characters of values of env names, over the whole workflow

// Nothing below these keys runs, takes code or gives a right.
const isElsewhere = ([first, second, third]) => (first === 'on' && second !== undefined) || first === 'concurrency'
  || (first === 'jobs' && ['strategy', 'outputs', 'concurrency', 'environment', 'container', 'services', 'runs-on', 'needs'].includes(third))

export function readWorkflow(text) {
  const { root, gaps: all } = readYaml(text)
  const gaps = all.filter(gap => !(gap.what === 'braces' && isElsewhere(gap.path))).map(({ line, what }) => ({ line, what }))
  const out = { gaps, triggers: [], heads: [], eventTexts: [], writeAll: [], uses: [] }
  if (!root) return out
  const unknown = node => { gaps.push({ line: node.line, what: 'something else than expected' }) }
  const entriesOf = node => {
    if (node === undefined || (node.type === 'text' && node.text === '')) return []
    if (node.type === 'map') return node.entries
    unknown(node)
    return []
  }
  const textsOf = node => (node?.type === 'text' ? [node.text] : node?.type === 'list' ? node.items.flatMap(textsOf) : (node?.entries ?? []).map(e => e.key))
  const envOf = node => new Map(entriesOf(valueOf(node, 'env')).filter(e => e.value.type === 'text').map(e => [e.key.toLowerCase(), e.value.text]))
  if (root.type !== 'map') { unknown(root); return out }

  out.triggers = textsOf(valueOf(root, 'on')).map(name => name.trim().toLowerCase()).filter(Boolean)
  const jobs = entriesOf(valueOf(root, 'jobs')), isOutside = out.triggers.some(name => OUTSIDE.includes(name))
  if (jobs.length && !out.triggers.length) gaps.push({ line: root.line, what: 'no trigger that the scan can see' })
  const permissions = (node, job) => {
    const value = valueOf(node, 'permissions')
    if (value?.type === 'text' && value.text.trim().toLowerCase() === 'write-all') out.writeAll.push({ job, line: value.line })
  }
  permissions(root, null)
  const rootEnv = envOf(root), budget = { left: MAX_FOLLOWED }
  jobs.forEach(({ key, value: node }, i) => {
    const job = { name: key, number: i + 1 }
    entriesOf(node)
    permissions(node, job)
    const call = valueOf(node, 'uses'), steps = valueOf(node, 'steps')
    if (call?.type === 'text' && call.text) out.uses.push({ spec: call.text.trim(), isCall: true, line: call.line })
    const isEmpty = steps === undefined || (steps.type === 'text' && steps.text === '')
    if (!isEmpty && steps.type !== 'list') unknown(steps)
    const maps = [envOf(node), rootEnv], heads = []
    for (const step of steps?.type === 'list' ? steps.items : []) {
      entriesOf(step)
      readStep(step, { maps: [envOf(step), ...maps], budget }, { job, heads })
    }
    if (heads.length) {
      const does = sha256Hex(JSON.stringify(plainOf(steps)))
      for (const head of heads) out.heads.push({ ...head, job, does })
    }
  })
  if (budget.left < 0) gaps.push({ line: root.line, what: 'very many long variables' })
  return out

  function readStep(step, scopes, { job, heads }) {
    const uses = valueOf(step, 'uses'), run = valueOf(step, 'run'), input = new Map(entriesOf(valueOf(step, 'with')).map(e => [e.key.toLowerCase(), e.value]))
    for (const node of [uses, run]) if (node && node.type !== 'text') unknown(node)
    if (uses?.text) {
      const spec = uses.text.trim()
      out.uses.push({ spec, isCall: false, line: uses.line })
      if (isOutside && /checkout|clone/i.test(spec)) {
        const ref = input.get('ref'), from = input.get('repository')
        const found = headOf(ref?.text ?? '', scopes) ?? (from?.text && isHeadRepository(from.text, scopes) ? 'other' : null)
        if (found === UNKNOWN) gaps.push({ line: ref.line, what: 'a ref that another step makes' })
        else if (found) heads.push({ line: (ref?.text ? ref : from).line, ref: found })
      }
      if (/^actions\/github-script@/i.test(spec)) eventTexts(input.get('script'), scopes, job)
    }
    if (run?.type !== 'text') return
    eventTexts(run, scopes, job)
    if (isOutside) for (const { ref, line } of fetchedHeads(run, scopes)) heads.push({ line, ref })
  }

  function eventTexts(node, scopes, job) {
    if (node?.type !== 'text') return
    let line = node.line, nextBreak = node.isExact ? node.text.indexOf('\n') : -1
    for (const { at, expression } of expressionsIn(node.text)) {
      for (; nextBreak !== -1 && nextBreak < at; nextBreak = node.text.indexOf('\n', nextBreak + 1)) line++
      const field = eventFieldOf(expression, scopes)
      if (field) out.eventTexts.push({ job, line, field, place: expression })
    }
  }
}

export function lockedWorkflows(text) {
  const { root } = readYaml(text), node = valueOf(root, 'workflows')
  const names = node?.type === 'map' ? node.entries.map(e => e.key) : node?.type === 'list' ? node.items.map(item => item.text ?? '') : []
  return new Set(names.map(name => (name.includes('/') ? name : `.github/workflows/${name}`)))
}

// ---------------------------------------------------------------- expressions

// {at, expression} of each ${{ }}, in lower case, without spaces and the content of strings, and with
// a['b'] as a.b
function* expressionsIn(text) {
  let hasOpenString = false
  for (let at = text.indexOf('${{'); at !== -1;) {
    let end = -1
    if (!hasOpenString) {
      let isString = false
      for (let i = at + 3; i < text.length; i++) {
        if (text[i] === "'") isString = !isString
        else if (!isString && text[i] === '}' && text[i + 1] === '}') { end = i; break }
      }
      hasOpenString = end === -1 // looked at to the end of the text: once is enough
    }
    if (end === -1) end = text.indexOf('}}', at)
    if (end === -1) return
    yield { at, expression: plainExpression(text.slice(at + 3, Math.min(end, at + MAX_EXPRESSION))) }
    at = text.indexOf('${{', end)
  }
}
const plainExpression = raw => raw.toLowerCase().replace(/\s+/g, '').replace(/\['([\w-]+)'\]/g, '.$1').replace(/'[^']*'/g, "''")

// The answer of these is yes or no, whatever was asked.
const QUESTION = /\b(?:contains|startswith|endswith)\([^()]*(?:\([^()]*\)[^()]*)*\)/g
const NAME = /(==|!=)?\b((?:github|env|steps|needs)(?:\.[\w*-]+|\[(?:\d+|\*)\])*)(==|!=)?/g
const namesIn = expression => [...expression.replace(QUESTION, '').matchAll(NAME)].filter(([, before, , after]) => !before && !after).map(([, , name]) => name)

// The text of env.NAME, or undefined: of the step, else of its job, else of the workflow.
function followed(name, { maps, budget }) {
  if (!name.startsWith('env.') || budget.left < 0) return undefined
  const value = maps.find(map => map.has(name.slice(4)))?.get(name.slice(4))
  budget.left -= value?.length ?? 0
  return budget.left < 0 ? undefined : value
}

const HEADS = [
  [/\.head\.sha$|\.workflow_run\.(?:head_sha|head_commit\.id)$/, 'head sha'],
  [/^github\.head_ref$|\.head\.(?:ref|label)$|\.workflow_run\.head_branch$/, 'head branch'],
  [/\.merge_commit_sha$/, 'merge ref'],
]
const UNKNOWN = Symbol('unknown')

// Which kind of ref of a pull request this text is; null for another ref, UNKNOWN when only the run could tell.
function headOf(text, scopes, steps = 0) {
  const lower = text.toLowerCase()
  if (/\brefs\/pull\/|^\s*pull\//.test(lower)) return /\/merge\b/.test(lower) ? 'merge ref' : 'other'
  let isUnknown = false
  for (const { expression } of expressionsIn(text)) {
    for (const name of namesIn(expression)) {
      const kind = HEADS.find(([re]) => re.test(name))?.[1]
      if (kind) return kind
      if (/^(?:steps|needs)\./.test(name)) isUnknown = true
      if (!name.startsWith('env.')) continue
      const value = steps < MAX_STEPS ? followed(name, scopes) : undefined, found = value === undefined ? UNKNOWN : headOf(value, scopes, steps + 1)
      if (found === UNKNOWN) isUnknown = true
      else if (found) return found
    }
  }
  return isUnknown ? UNKNOWN : null
}

const isHeadRepository = (text, scopes, steps = 0) => [...expressionsIn(text)].some(({ expression }) => namesIn(expression).some(name =>
  /\.head(?:\.repo|_repository)\.(?:full_name|name|clone_url|git_url|ssh_url|html_url)$/.test(name)
    || (steps < MAX_STEPS && isHeadRepository(followed(name, scopes) ?? '', scopes, steps + 1))))

// What people outside can write. A number, an id, a login or a commit id cannot hold a command.
const FIELDS = [
  [/\.(?:title|display_title)$/, 'title'], [/\.body$/, 'body'], [/\.message$/, 'message'], [/\.labels?(?:\.\*|\[(?:\d+|\*)\])*\.name$/, 'label'],
  [/\.head\.(?:ref|label)$|\.head_branch$|\.head\.repo\.default_branch$/, 'branch'], [/\.(?:author|committer)\.(?:name|email)$/, 'author'], [/\.page_name$/, 'page name'],
]
const WHOLE = /^github(?:\.event(?:\.(?:issue|pull_request|comment|review|discussion|head_commit|commits|workflow_run|release|pages|label|(?:pull_request|issue)\.(?:head|labels)))?(?:\[(?:\d+|\*)\]|\.\*)?)?$/

function eventFieldOf(expression, scopes, steps = 0) {
  for (const name of namesIn(expression)) {
    if (name === 'github.head_ref') return 'branch'
    const field = name.startsWith('github.event.') ? FIELDS.find(([re]) => re.test(name))?.[1] : undefined
    if (field) return field
    if (WHOLE.test(name) && expression.includes('tojson(')) return 'whole event'
    // "$TITLE" is safe, and ${{ env.TITLE }} is put into the command like the text itself.
    const value = steps < MAX_STEPS ? followed(name, scopes) : undefined
    if (value === undefined) continue
    for (const inner of expressionsIn(value)) {
      const found = eventFieldOf(inner.expression, scopes, steps + 1)
      if (found) return found
    }
  }
  return null
}

// ---------------------------------------------------------------- commands

const has = (line, ...words) => {
  let from = 0
  return words.every(word => {
    const at = line.slice(from).search(word)
    from += at + 1
    return at !== -1
  })
}
const TAKES = /\s(?:checkout|switch|reset|merge|pull|fetch|clone|worktree|cherry-pick|rebase)(?![\w-])/

// The commands of a line. Operators inside ${{ }} are none of the shell.
function commandsIn(line) {
  const out = []
  let from = 0, inside = 0
  for (const { 0: sign, index } of line.matchAll(/\$\{\{|&&|\|\||;/g)) {
    if (index < inside) continue
    if (sign === '${{') {
      const end = line.indexOf('}}', index)
      if (end === -1) break
      inside = end
    } else {
      out.push(line.slice(from, index))
      from = index + sign.length
    }
  }
  return [...out, line.slice(from)]
}

// gh pr checkout, git fetch origin pull/1/head, git checkout <the head>, git clone <its repository>, also through a variable
// of `env:` or of the same script.
function* fetchedHeads({ text, line, isFolded, isExact }, scopes) {
  const lines = text.split('\n'), own = new Map() // name of a variable -> {ref, isRepository}. Once it held a head, it counts
  // What this piece of a command holds of the head of a pull request.
  const held = words => {
    const names = [...new Set([...words.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map(([, name]) => name))], known = names.map(name => own.get(name)).filter(Boolean)
    const values = [words, ...names.map(name => followed(`env.${name.toLowerCase()}`, scopes) ?? '')]
    return {
      ref: values.map(value => headOf(value, scopes)).find(found => found && found !== UNKNOWN) ?? known.find(({ ref }) => ref)?.ref,
      isRepository: values.some(value => isHeadRepository(value, scopes)) || known.some(({ isRepository }) => isRepository),
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const at = isExact ? line + i : line, parts = [lines[i]]
    // One command over several lines.
    while (i + 1 < lines.length && (isFolded || parts.at(-1).endsWith('\\'))) parts.push(lines[++i])
    const whole = parts.map(part => part.replace(/\\$/, ' ')).join(' ')
    for (const command of commandsIn(whole)) {
      if (command.trimStart().startsWith('#')) break
      if (has(command, /\bgh\s/, /\spr\s/, /\scheckout\b/)) { yield { line: at, ref: 'other' }; continue }
      const isClone = has(command, /\bgit\s/, /\s(?:clone|fetch|pull)(?![\w-])/) || has(command, /\bgh\s/, /\srepo\s/, /\sclone\s/)
      if (!isClone && !has(command, /\bgit\s/, TAKES)) {
        const set = [...command.matchAll(/(?<![^\s({])([A-Za-z_]\w*)=/g)]
        set.forEach(({ 0: { length }, 1: name, index }, n) => {
          const value = held(command.slice(index + length, set[n + 1]?.index))
          if (value.ref || value.isRepository) own.set(name, value)
        })
        continue
      }
      if (has(command, /\s(?:fetch|pull)\s/, /\bpull\//)) { yield { line: at, ref: /\/merge\b/.test(command) ? 'merge ref' : 'other' }; continue }
      const { ref, isRepository } = held(command)
      if (ref || (isClone && isRepository)) yield { line: at, ref: ref ?? 'other' }
    }
  }
}
