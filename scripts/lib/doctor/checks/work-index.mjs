// scripts/lib/doctor/checks/work-index.mjs
// For which tree an index stands. No git reads the index of a worktree whose folder is gone, so its file is read here.
//
// treeOfIndex(bytes, idBytes) -> string | null: the id of the tree with exactly what is staged; '' when nothing is in the
//   index; null when the file does not say it, or is no index that we know. idBytes: 20, or 32 with SHA-256
//
// git notes this tree in the index when it commits, checks out or resets, and takes the note back with the first
// file that is staged after that. So without the note something may be staged that no commit has.
export function treeOfIndex(bytes, idBytes) {
  try {
    const version = bytes.readUInt32BE(4), entries = bytes.readUInt32BE(8), end = bytes.length - idBytes
    if (bytes.toString('latin1', 0, 4) !== 'DIRC' || version < 2 || version > 4) return null
    // An entry: 40 bytes of dates and sizes, the id, flags, more flags when one of these says so, the name.
    let at = 12
    for (let i = 0; i < entries; i++) {
      let name = at + 42 + idBytes + (bytes.readUInt16BE(at + 40 + idBytes) & 0x4000 ? 2 : 0)
      // Version 4 has a number in front of the name, whose last byte is below 128, and nothing that fills up behind it.
      if (version === 4) while (bytes.readUInt8(name++) >= 128);
      const nul = bytes.indexOf(0, name)
      if (nul === -1) return null
      at = version === 4 ? nul + 1 : at + ((nul - at + 8) & ~7)
    }
    let tree = entries === 0 ? '' : null
    while (at < end) {
      const kind = bytes.toString('latin1', at, at + 4), from = at + 8, size = bytes.readUInt32BE(at + 4)
      if (kind === 'link') return null // the rest is in another file
      // The first line is about the whole tree: an empty name, how many entries it has (-1: not known any more), and its id.
      const [line, all] = kind === 'TREE' ? bytes.toString('latin1', from, Math.min(from + size, from + 40)).match(/^\0(\d+) \d+\n/) ?? [] : []
      if (line && Number(all) === entries && entries > 0) tree = bytes.toString('hex', from + line.length, from + line.length + idBytes)
      at = from + size
    }
    return at === end ? tree : null
  } catch (e) { if (e instanceof RangeError) return null; throw e }
}
