import { execFile, execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileTree, parseStatus } from '../git-status.js'

const require = createRequire(import.meta.url)

/** node:sqlite is built-in on modern Node; skip session lookup if unavailable. */
let DatabaseSync = null
try {
  ({ DatabaseSync } = require('node:sqlite'))
} catch {
  // older Node: fall back to the TUI launch directory
}

/**
 * Directory stamped on the current Hermes session when it started.
 * Source of truth: state.db sessions.cwd for the id in HERMES_TUI_ACTIVE_SESSION_FILE.
 * Falls back to HERMES_TUI_CWD, then process.cwd().
 */
function sessionCwd() {
  const file = process.env.HERMES_TUI_ACTIVE_SESSION_FILE?.trim()
  if (file && DatabaseSync) {
    try {
      const { session_id } = JSON.parse(readFileSync(file, 'utf8'))
      if (session_id) {
        const home = process.env.HERMES_HOME?.trim() || join(homedir(), '.hermes')
        const db = new DatabaseSync(join(home, 'state.db'), { readOnly: true })
        try {
          const row = db.prepare('select cwd from sessions where id = ?').get(session_id)
          if (typeof row?.cwd === 'string' && row.cwd.trim()) return resolve(row.cwd.trim())
        } finally {
          db.close()
        }
      }
    } catch {
      // stale session file / locked db: fall through
    }
  }
  return resolve(process.env.HERMES_TUI_CWD?.trim() || process.cwd())
}

const WIDTH = 44
const DIFF_MAX = 1024 * 1024
const MAX_DIFF_LINES = 2000
const safe = value => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')

function repoRoot(dir) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore']
    }).trim() || resolve(dir)
  } catch {
    return resolve(dir)
  }
}

function openWithSystem(file, onNotice) {
  try {
    const child = execFile('xdg-open', [file], { timeout: 5000 }, error => {
      if (error) onNotice?.(`open failed: ${error.message}`)
    })
    child.unref()
  } catch (error) {
    onNotice?.(`open failed: ${error.message}`)
  }
}

function sync(status) {
  if (status.branch === 'HEAD') return '○ detached'
  if (!status.upstream) return '○ no upstream'
  if (status.ahead === null || status.behind === null) return '! upstream unavailable'
  if (!status.ahead && !status.behind) return '✓ synced'
  return [status.ahead ? `↑${status.ahead}` : '', status.behind ? `↓${status.behind}` : ''].filter(Boolean).join(' ')
}

function diffColor(line, t) {
  if (line.startsWith('+++') || line.startsWith('---')) return t.color.muted
  if (line.startsWith('+')) return t.color.ok
  if (line.startsWith('-')) return t.color.error
  if (line.startsWith('@@')) return t.color.primary
  return t.color.text
}

/** Prefer working changes, then staged changes; new files use --no-index. */
function fetchPatch(root, path, untracked) {
  const run = args => new Promise(done =>
    execFile('git', args, { cwd: root, timeout: 10000, maxBuffer: 2 * DIFF_MAX },
      (error, stdout) => done({ error, stdout: stdout || '' })))

  return (async () => {
    let result = await run(['diff', '--no-color', '--unified=3', '--', path])
    if (!result.stdout && !result.error) {
      result = await run(['diff', '--no-color', '--unified=3', '--cached', '--', path])
    }
    if (!result.stdout && !result.error) {
      if (untracked === undefined) {
        const tracked = await run(['ls-files', '--error-unmatch', '--', path])
        untracked = tracked.error?.code === 1
      }
      if (!untracked) return result
      result = await run(['diff', '--no-color', '--unified=3', '--no-index', '/dev/null', resolve(root, path)])
      // --no-index exits 1 when differences were found.
      if (result.error?.code === 1) result.error = null
    }
    return result
  })()
}

export default function register(sdk) {
  const { Box, Dialog, Overlay, React, ShimmerRows, Text, defineWidgetApp, h } = sdk

  // Ink bubbles clicks. Keep row actions from also toggling ancestor controls.
  const click = (action, includeBlank = false) => event => {
    event.stopImmediatePropagation()
    if (includeBlank || !event.cellIsBlank) action()
  }

  /** Modal popup: read-only unified diff of one file, with hand-rolled scrolling. */
  const diffApp = defineWidgetApp({
    id: 'git-sidebar-diff',
    help: 'read-only diff popup for a changed file',
    mode: 'modal',
    usage: 'usage: /git-sidebar-diff [file] (normally opened from /git-sidebar)',

    init: arg => {
      if (arg && typeof arg === 'object') return { ...arg, offset: 0 }
      const dir = sessionCwd()
      const root = repoRoot(dir)
      const path = String(arg || '').trim()
      if (!path) return null
      return { dir, root, path: path ? resolve(dir, path) : '', offset: 0 }
    },

    reduce: (state, { ch, key }) => {
      if (key.escape || key.return || ch === 'q') return null
      const page = 8
      let offset = state.offset || 0
      if (key.downArrow) offset += 1
      else if (key.upArrow) offset = Math.max(0, offset - 1)
      else if (key.pageDown || key.wheelDown) offset += page
      else if (key.pageUp || key.wheelUp) offset = Math.max(0, offset - page)
      else return state
      return { ...state, offset: Math.min(offset, state.maxOffset || 0) }
    },

    render: props => h(DiffView, { ...props, key: `${props.state.root}\0${props.state.path}` }),
  })

  function DiffView({ cols, rows, state, t }) {
      const width = Math.min(90, Math.max(30, (cols || 80) - 8))
      const cardRows = Math.max(8, (rows || 24) - 8)
      const viewRows = Math.max(5, cardRows - 5)
      const [phase, setPhase] = React.useState({ kind: 'loading' })

      React.useEffect(() => {
        let disposed = false
        setPhase({ kind: 'loading' })
        fetchPatch(state.root, state.path, state.untracked).then(result => {
          if (disposed) return
          const patch = result.stdout
          if (result.error) {
            setPhase({ kind: 'error', message: safe(result.error.message) })
            return
          }
          const lines = patch ? patch.split('\n') : []
          if (patch.length > DIFF_MAX || lines.length > MAX_DIFF_LINES) {
            setPhase({ kind: 'ready', tooBig: true, bytes: patch.length, patchLines: lines.length })
            return
          }
          const additions = lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).length
          const deletions = lines.filter(l => l.startsWith('-') && !l.startsWith('---')).length
          const note = patch ? '' : 'no diff'
          setPhase({ kind: 'ready', lines, additions, deletions, note })
        })
        return () => { disposed = true }
       }, [state.root, state.path, state.untracked])

      const lines = phase.kind === 'ready' && !phase.tooBig ? phase.lines || [] : []
      const maxOffset = Math.max(0, lines.length - viewRows)
      React.useEffect(() => {
        sdk.updateWidget(diffApp, previous => ({
          ...previous, maxOffset, offset: Math.min(previous.offset || 0, maxOffset),
        }))
      }, [maxOffset])
      const offset = Math.min(state.offset || 0, maxOffset)
      const shown = lines.slice(offset, offset + viewRows)
      const header = phase.kind === 'ready' && !phase.tooBig
        ? `${state.path}  +${phase.additions || 0} -${phase.deletions || 0}`
        : `git diff · ${state.path}`
      const footer = phase.kind === 'ready' && phase.tooBig
         ? `patch ${phase.bytes} bytes / ${phase.patchLines} lines · 超过显示上限 · Esc 关闭`
        : `lines ${lines.length ? offset + 1 : 0}-${Math.min(offset + viewRows, lines.length)}/${lines.length} · ↑↓/PgUp/PgDn · Esc 关闭`

      const body = [h(Text, { key: 'head', color: t.color.label, wrap: 'truncate-end' }, safe(header))]
      if (phase.kind === 'loading') {
        body.push(h(ShimmerRows, { key: 'shimmer', rows: viewRows, width: width - 6, t }))
      } else if (phase.kind === 'ready' && phase.tooBig) {
        body.push(h(Text, { key: 'big', color: t.color.muted, wrap: 'truncate-end' },
          'patch 过大，请用宿主 diff viewer 查看'))
      } else if (phase.kind === 'error') {
        body.push(h(Text, { key: 'err', color: t.color.error, wrap: 'truncate-end' }, phase.message))
      } else if (shown.length) {
        shown.forEach((line, i) => body.push(
          h(Text, { key: offset + i, color: diffColor(line, t), wrap: 'truncate-end' }, safe(line) || ' ')
        ))
      } else {
        body.push(h(Text, { key: 'none', color: t.color.muted, wrap: 'truncate-end' },
          phase.note || 'no diff'))
      }
      while (body.length < viewRows + 1) body.push(h(Text, { key: `pad-${body.length}` }, ' '))
      body.push(h(Text, { key: 'foot', color: t.color.muted, wrap: 'truncate-end' }, footer))

      return h(Overlay, { backdrop: true, zone: 'center' },
        h(Dialog, { width, title: 'git diff' },
          h(Box, { flexDirection: 'column', height: cardRows }, body)))
  }

  // Flatten only expanded directories, retaining full paths for actions.
  function treeRows(node, folded, path = '', depth = 0) {
    const result = []
    for (const [first, firstNode] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      let label = first, child = firstNode
      let full = path ? `${path}/${first}` : first
      while (!child.files.length && child.dirs.size === 1) {
        const [name, next] = child.dirs.entries().next().value
        label += `/${name}`
        full += `/${name}`
        child = next
      }
      result.push({ directory: true, label, path: full, depth, closed: folded.has(full) })
      if (!folded.has(full)) result.push(...treeRows(child, folded, full, depth + 1))
    }
    for (const file of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) {
      result.push({ ...file, label: file.name, path: path ? `${path}/${file.name}` : file.name, depth })
    }
    return result
  }

  /** Ambient rail: a tall, clickable file list. No diff is rendered inline. */
  function Card({ dir, root, rows, t }) {
    const [phase, setPhase] = React.useState({ kind: 'loading' })
    const [notice, setNotice] = React.useState('')
    const [collapsed, setCollapsed] = React.useState(false)
    const [folded, setFolded] = React.useState(() => new Set())
    const [hunkBusy, setHunkBusy] = React.useState(false)
    const refreshRef = React.useRef(() => {})
    const alive = React.useRef(true)

    React.useEffect(() => {
      alive.current = true
      return () => { alive.current = false }
    }, [])

    const showNotice = message => { if (alive.current) setNotice(message) }
    const openHunk = async () => {
      if (hunkBusy || !process.env.HERDR_WORKSPACE_ID) return
      setHunkBusy(true)
      const run = args => new Promise((done, fail) => execFile('herdr', args,
        { timeout: 5000 }, (error, stdout) => error ? fail(error) : done(stdout)))
      // Values enter a shell command via pane run: quote even tab ids.
      const quote = value => `'${String(value).replace(/'/g, "'\\''")}'`
      try {
        const { tab, root_pane: pane } = JSON.parse(await run(['tab', 'create',
          '--workspace', process.env.HERDR_WORKSPACE_ID, '--cwd', dir,
          '--label', `hunk:${dir.split('/').pop() || dir}`, '--focus'])).result
        const back = process.env.HERDR_TAB_ID ? `herdr tab focus ${quote(process.env.HERDR_TAB_ID)}; ` : ''
        await run(['pane', 'run', pane.pane_id, `hunk diff; ${back}herdr tab close ${quote(tab.tab_id)}`])
      } catch (error) {
        showNotice(`Hunk failed: ${error.message}`)
      } finally {
        if (alive.current) setHunkBusy(false)
      }
    }

    React.useEffect(() => {
      if (!notice) return
      const timer = setTimeout(() => setNotice(''), 3000)
      return () => clearTimeout(timer)
    }, [notice])

    React.useEffect(() => {
      let disposed = false
      let child = null
      const refresh = () => {
        if (child) return // Do not overlap slow git processes.
        child = execFile('git', [
          '--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z',
          '--untracked-files=all', '--', '.',
        ], { cwd: dir, timeout: 10000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
          child = null
          if (disposed) return
          setPhase(error
            ? { kind: 'error', message: error.message }
            : { kind: 'ready', status: parseStatus(stdout) })
        })
      }
      refreshRef.current = refresh
      refresh()
      const timer = setInterval(refresh, 5000)
      return () => {
        disposed = true
        refreshRef.current = () => {}
        clearInterval(timer)
        child?.kill()
      }
    }, [dir])

    const cardHeight = Math.max(10, (rows || 24) - 14)
    const innerHeight = Math.max(6, cardHeight - 4)
    const slots = Math.max(4, Math.min(24, innerHeight - 2))
    const line = (text, color = t.color.muted, key) =>
      h(Text, { key, color, wrap: 'truncate-end' }, safe(text) || ' ')
    const openDiff = file => sdk.openWidget(diffApp, { dir, root, path: file.path, untracked: file.status === '?', offset: 0 })
    const openFile = path => openWithSystem(join(root, path), showNotice)
    const toggleDirectory = path => setFolded(previous => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

    let body
    if (phase.kind === 'loading') {
      body = h(ShimmerRows, { rows: innerHeight, width: WIDTH - 6, t })
    } else if (phase.kind === 'error') {
      body = [line('Git · unavailable', t.color.label, 'title'),
        line(phase.message, t.color.error, 'error'),
        line(dir, t.color.muted, 'dir'),
        ...Array.from({ length: Math.max(1, innerHeight - 3) }, (_, i) =>
          line(i === 0 ? 'Retrying every 5s' : '', undefined, i))]
    } else {
      const status = phase.status
      const entries = treeRows(fileTree(status.files), folded)
      const visible = entries.slice(0, entries.length > slots ? slots - 1 : slots)
      const shownFiles = visible.filter(entry => !entry.directory).length
      const title = h(Box, { key: 'title', flexDirection: 'row', columnGap: 1 },
        h(Box, { flexShrink: 1, onClick: click(() => setCollapsed(value => !value)) },
          h(Text, { bold: true, color: t.color.label, wrap: 'truncate-end' }, `${collapsed ? '▶' : '▼'} Git · ${safe(status.branch)}`)),
        h(Box, { flexShrink: 0, onClick: click(() => refreshRef.current()) }, h(Text, { color: t.color.muted }, '↻')),
        process.env.HERDR_ENV === '1' && process.env.HERDR_WORKSPACE_ID
          ? h(Box, { flexShrink: 0, onClick: click(openHunk) }, h(Text, { color: t.color.muted }, hunkBusy ? '⋯' : 'Hunk')) : null)
      body = [title,
        line(notice || `${sync(status)} · ${status.files.length} files`, t.color.muted, 'sync'),
        ...Array.from({ length: slots }, (_, i) => {
          const file = visible[i]
          if (!file) {
            return line(i === visible.length && entries.length > slots
              ? `… +${status.files.length - shownFiles} files` : '', undefined, i)
          }
          const indent = ' '.repeat(Math.min(file.depth, 6))
          if (file.directory) return h(Box, { key: file.path, onClick: click(() => toggleDirectory(file.path)) },
            h(Text, { color: t.color.label, wrap: 'truncate-end' }, `${indent}${file.closed ? '▸' : '▾'} ${safe(file.label)}`))
          const color = file.status.includes('D') ? t.color.error
            : file.status.includes('A') || file.status === '?' ? t.color.ok : t.color.text
          return h(Box, { flexDirection: 'row', key: file.path, onClick: click(() => openDiff(file), true) },
            h(Box, { flexGrow: 1, flexShrink: 1 },
              h(Text, { color, wrap: 'truncate-end' }, `${indent}${file.status.padEnd(2)} ${safe(file.label)}`)),
            h(Box, { flexShrink: 0, onClick: click(() => openFile(file.path)) },
              h(Text, { color: t.color.muted }, ' ↗')))
        })]
      if (collapsed) body = body.slice(0, 2)
    }
    return h(Dialog, { width: WIDTH },
      h(Box, { flexDirection: 'column', height: collapsed && phase.kind === 'ready' ? 2 : innerHeight }, body))
  }

  defineWidgetApp({
    id: 'git-sidebar',
    help: 'git status sidebar (arg: project path; default: Hermes session directory)',
    mode: 'ambient',
    zone: 'top-right',
    width: WIDTH,
    usage: 'usage: /git-sidebar [path]',
    init: arg => {
      const dir = resolve(String(arg || '').trim() || sessionCwd())
      return { dir, root: repoRoot(dir) }
    },
    reduce: (state, { ch, key }) => key.escape || ch === 'q' ? null : state,
    render: ({ rows, state, t }) =>
      h(Card, { key: state.dir, dir: state.dir, root: state.root, rows: rows || 24, t }),
  })
}
