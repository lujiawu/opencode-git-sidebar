export function parseStatus(output) {
  const records = output.split("\0")
  const result = { branch: "HEAD", upstream: false, ahead: null, behind: null, files: [] }
  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    if (record.startsWith("# branch.head ")) result.branch = record.slice(14) === "(detached)" ? "HEAD" : record.slice(14)
    else if (record.startsWith("# branch.upstream ")) result.upstream = true
    else if (record.startsWith("# branch.ab ")) {
      const match = record.match(/^# branch\.ab \+(\d+) -(\d+)$/)
      if (match) { result.ahead = Number(match[1]); result.behind = Number(match[2]) }
    } else if (record.startsWith("? ")) result.files.push({ status: "?", path: record.slice(2) })
    else if (/^[12u] /.test(record)) {
      const type = record[0]
      const fields = type === "1" ? 8 : type === "2" ? 9 : 10
      let start = 0
      for (let n = 0; n < fields; n++) start = record.indexOf(" ", start) + 1
      const status = record.slice(2, 4).replace(/\./g, "")
      result.files.push({ status: status || "?", path: record.slice(start) })
      if (type === "2") i++
    }
  }
  return result
}

export function fileTree(files) {
  const root = { dirs: new Map(), files: [] }
  for (const file of files) {
    const parts = file.path.split("/")
    const name = parts.pop()
    let node = root
    for (const part of parts) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] })
      node = node.dirs.get(part)
    }
    node.files.push({ name, status: file.status })
  }
  return root
}
