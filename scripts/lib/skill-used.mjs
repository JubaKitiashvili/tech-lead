// scripts/lib/skill-used.mjs
// Whether /tech-lead was started in a session, read from the session's transcript. Hooks in a
// skill's frontmatter are gone after a resume (Claude Code removes them; seen on 2.1.358), so the
// notices that must survive one are plugin hooks, which run in every session. This check keeps
// them silent where the skill was never used.
//
//   leadUsed(transcriptPath) -> Promise<boolean>   false also when the file cannot be read
//
// A start is the user's command (a user message that opens with the command tags of /tech-lead or
// /tech-lead:tech-lead) or the model's Skill call. Text that only mentions the name does not count,
// and neither do the sub-skills, which have no lead rules to restore.
import fs from 'node:fs'
import readline from 'node:readline'

const COMMAND = /^\s*<command-(?:message|name)>[\s\S]{0,200}?<command-name>\/(?:tech-lead:)?tech-lead<\/command-name>/
const SKILL = /^(?:tech-lead:)?tech-lead$/

const isStart = entry => {
  const content = entry && entry.message && entry.message.content
  if (entry.type === 'user') {
    const text = typeof content === 'string' ? content : Array.isArray(content) && content[0] && content[0].type === 'text' ? content[0].text : ''
    return COMMAND.test(text)
  }
  return entry.type === 'assistant' && Array.isArray(content) &&
    content.some(b => b && b.type === 'tool_use' && b.name === 'Skill' && b.input && SKILL.test(b.input.skill))
}

export async function leadUsed(file) {
  if (typeof file !== 'string' || !file) return false
  const input = fs.createReadStream(file, 'utf8')
  try {
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      // The cheap test first: a transcript runs to tens of megabytes.
      if (!line.includes('tech-lead') || !(line.includes('<command-name>') || line.includes('"Skill"'))) continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      if (entry && isStart(entry)) return true
    }
  } catch {
    return false
  } finally {
    input.destroy()
  }
  return false
}
