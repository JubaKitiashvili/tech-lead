// scripts/lib/skill-used.mjs
// Whether /tech-lead was started in a session, read from the session's transcript. Hooks in a
// skill's frontmatter are gone after a resume (Claude Code removes them; seen on 2.1.358), so the
// notices that must survive one are plugin hooks, which run in every session. This check keeps
// them silent where the skill was never used.
//
//   leadUsed(transcriptPath) -> Promise<boolean>     false also when the file cannot be read
//   leadRuns(transcriptPath) -> Promise<Set|null>    null when /tech-lead was not started, else
//                                                    every plan run id the transcript names
//
// A start is the user's command (a user message that opens with the command tags of /tech-lead or
// /tech-lead:tech-lead) or a Skill call by the model whose result is not an error. Text that only
// mentions the name does not count, and neither do the sub-skills, which have no lead rules to
// restore.
import fs from 'node:fs'
import readline from 'node:readline'

// Only the tags that open the message: the arguments of another command may quote this one.
const COMMAND = /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/(?:tech-lead:)?tech-lead<\/command-name>/
const SKILL = /^(?:tech-lead:)?tech-lead$/
const RUN_ID = /\d{8}T\d{6}Z-[0-9a-f]{4}/g

const blocks = entry => {
  const content = entry && entry.message && entry.message.content
  return Array.isArray(content) ? content.filter(b => b && typeof b === 'object') : []
}

const isCommand = entry => {
  if (entry.type !== 'user') return false
  const content = entry.message && entry.message.content
  const first = blocks(entry)[0]
  return COMMAND.test(typeof content === 'string' ? content : first && first.type === 'text' ? String(first.text) : '')
}

async function scan(file, runs) {
  if (typeof file !== 'string' || !file) return false
  let used = false
  const asked = new Set() // ids of Skill calls that have no result yet
  let input
  try {
    if (!fs.statSync(file).isFile()) return false
    input = fs.createReadStream(file, 'utf8')
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      if (runs) for (const [id] of line.matchAll(RUN_ID)) runs.add(id)
      if (used) continue
      // The cheap tests first: a transcript runs to tens of megabytes.
      const call = line.includes('tech-lead') && (line.includes('<command-name>') || line.includes('"Skill"'))
      const answer = asked.size > 0 && line.includes('tool_result')
      if (!call && !answer) continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      if (!entry || typeof entry !== 'object') continue
      if (entry.type === 'assistant') {
        for (const b of blocks(entry)) if (b.type === 'tool_use' && b.name === 'Skill' && b.input && SKILL.test(b.input.skill)) asked.add(b.id)
      } else {
        used = isCommand(entry) || (entry.type === 'user' &&
          blocks(entry).some(b => b.type === 'tool_result' && asked.delete(b.tool_use_id) && b.is_error !== true))
      }
      if (used && !runs) return true
    }
  } catch {
    return false
  } finally {
    if (input) input.destroy()
  }
  return used
}

export const leadUsed = file => scan(file, null)

export async function leadRuns(file) {
  const runs = new Set()
  return await scan(file, runs) ? runs : null
}
