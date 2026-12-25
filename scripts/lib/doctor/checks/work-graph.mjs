// scripts/lib/doctor/checks/work-graph.mjs
// The commits that are on no remote, in memory: one call of git for all branches, and then walks here. One
// call per branch took half a minute in a repository with 800 of them. Pure.
//
// graphOf(text) -> Graph, from the output of `rev-list --parents --timestamp`:
//   size, has(oid)
//   tips(oids) -> [oid]: those of oids and of the commits below them that no other one of these builds on
//   walk(oid, visit?) -> {commits, oldest, newest, outside: [oid]}: oid and all below it; times in
//               milliseconds. outside: the commits that are not in the graph and that these build on
//   below(oids) -> Set of oid: they and all below them
//   between(from, to) -> Map(oid -> [parent]): to and the commits below it that build on from, each after its
//               parents. from itself is not in it. from null: all of them
export function graphOf(text) {
  const at = new Map(), ids = [], times = [], parents = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    const [time, oid, ...above] = line.split(' ')
    at.set(oid, ids.length)
    ids.push(oid); times.push(Number(time) * 1000); parents.push(above)
  }
  // Numbers for the parents inside, so that walking the same commits for hundreds of branches is cheap.
  const inside = parents.map(list => list.flatMap(oid => at.get(oid) ?? []))
  const seen = new Int32Array(ids.length).fill(-1)
  let walks = 0
  const each = (oids, visit) => {
    const mark = walks++, stack = oids.flatMap(oid => at.get(oid) ?? [])
    while (stack.length) {
      const i = stack.pop()
      if (seen[i] === mark) continue
      seen[i] = mark
      visit(i)
      stack.push(...inside[i])
    }
  }
  return {
    size: ids.length,
    has: oid => at.has(oid),
    tips(oids) {
      const own = [], hasChild = new Uint8Array(ids.length)
      each(oids, i => { own.push(i); for (const parent of inside[i]) hasChild[parent] = 1 })
      return own.filter(i => !hasChild[i]).map(i => ids[i])
    },
    walk(oid, visit = () => {}) {
      let commits = 0, oldest = Infinity, newest = -Infinity
      const outside = new Set()
      each([oid], i => {
        commits++
        oldest = Math.min(oldest, times[i]); newest = Math.max(newest, times[i])
        if (inside[i].length < parents[i].length) for (const parent of parents[i]) if (!at.has(parent)) outside.add(parent)
        visit(ids[i])
      })
      return { commits, oldest, newest, outside: [...outside] }
    },
    between(from, to) {
      const start = at.get(from), end = at.get(to), found = new Map(), isOn = new Map(from === null ? [] : [[start, true]]), stack = [end]
      while (stack.length) {
        const i = stack.at(-1), open = isOn.has(i) ? [] : inside[i].filter(parent => !isOn.has(parent))
        if (open.length) { stack.push(...open); continue }
        stack.pop()
        if (isOn.has(i)) continue
        isOn.set(i, from === null || inside[i].some(parent => isOn.get(parent)))
        if (isOn.get(i)) found.set(ids[i], parents[i])
      }
      return found
    },
    below(oids) {
      const found = new Set()
      each(oids, i => found.add(ids[i]))
      return found
    },
  }
}
