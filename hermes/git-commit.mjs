import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export function commitMessage(status) {
  const files = status?.files ?? []
  let added = 0
  let removed = 0
  let changed = 0
  for (const file of files) {
    const code = (file.status ?? '').replace(/\./g, '').toUpperCase()
    if (code.includes('A') || code === '?') added++
    else if (code.includes('D')) removed++
    else changed++
  }
  const total = files.length
  let message
  if (total === 0) message = 'chore: update 0 files'
  else if (added === total) message = `feat: add ${total} files`
  else if (removed === total) message = `chore: remove ${total} files`
  else {
    const parts = []
    if (added) parts.push(`${added} added`)
    if (removed) parts.push(`${removed} removed`)
    message = `chore: update ${total} files (${parts.join(', ')})`
  }
  return message.replace(/[\r\n\t\u0000-\u001f\u007f]/g, ' ').slice(0, 60)
}

export async function quickCommit(dir, status) {
  const message = commitMessage(status)
  if (message === 'chore: update 0 files') return { ok: false, reason: 'no changes' }
  try {
    await execFileAsync('git', ['add', '-A', '--', '.'], { cwd: dir, timeout: 10_000, maxBuffer: 1024 * 1024 })
    const { stdout } = await execFileAsync('git', ['commit', '-m', message], { cwd: dir, timeout: 10_000, maxBuffer: 1024 * 1024 })
    return { ok: true, stdout }
  } catch (error) {
    return { ok: false, reason: error.message }
  }
}
