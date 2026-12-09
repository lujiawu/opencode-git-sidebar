import { execFile, execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fileTree, parseStatus } from '../git-status.js'
import { scanFiles, searchFiles } from './files.mjs'
import { paginate } from './pagination.mjs'
import { quickCommit } from './git-commit.mjs'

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

export function openInRunningChrome(file, onNotice) {
  let ws
  const done = error => {
    ws?.close()
    if (error) onNotice?.(`CDP open failed: ${error.message}`)
  }
  const timer = setTimeout(() => done(new Error('CDP timed out')), 3000)
  timer.unref?.()
  ;(async () => {
    const version = await (await fetch('http://127.0.0.1:9222/json/version')).json()
    ws = new WebSocket(version.webSocketDebuggerUrl)
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: file } }))
    ws.onerror = () => done(new Error('CDP socket error'))
    ws.onmessage = event => {
      clearTimeout(timer)
      const message = JSON.parse(event.data)
      done(message.error ? new Error(message.error.message) : null)
    }
  })().catch(error => { clearTimeout(timer); done(error) })
}

export function openWithSystem(file, onNotice) {
  const browser = process.env.BROWSER?.trim()
  if (!browser) {
    openInRunningChrome(file, onNotice)
    return
  }
  const [command, ...args] = browser.split(/\s+/)
  try {
    const child = execFile(command, [...args, file], { timeout: 5000 }, error => {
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

  function Pager({ pagination: p, onPage, t }) {
    if (p.pages === 1) return null
    const button = (label, target, enabled) => h(Box, {
      onClick: enabled ? click(() => onPage(target), true) : undefined,
    }, h(Text, { color: enabled ? t.color.label : t.color.muted }, label))
    return h(Box, { flexDirection: 'row', columnGap: 1 },
      button('‹ 上一页', p.page - 1, p.page > 0),
      h(Text, { color: t.color.muted }, `${p.page + 1}/${p.pages}`),
      button('下一页 ›', p.page + 1, p.page < p.pages - 1))
  }

  // A renderless modal owns input only while the inline search has focus.
  // Ambient widgets never receive keyboard events themselves.
  const searchInputApp = defineWidgetApp({
    id: 'git-sidebar-input',
    help: 'keyboard focus for the sidebar file search',
    mode: 'modal',
    init: () => null,
    reduce: (state, input) => state.handle(input) ? state : null,
    render: ({ state }) => h(SearchFocus, { state }),
  })

  function SearchFocus({ state }) {
    React.useEffect(() => () => state.release(), [state])
    return null
  }

  function FilesPanel({ active, dir, slots, t, openFile, refresh, notice, onFocus }) {
    const [index, setIndex] = React.useState({ kind: 'idle', files: [] })
    const [edit, setEdit] = React.useState({ query: '', cursor: 0 })
    const { query, cursor } = edit
    const [matches, setMatches] = React.useState({ kind: 'ready', files: [] })
    const [folded, setFolded] = React.useState(() => new Set())
    const [selected, setSelected] = React.useState(0)
    const [focused, setFocused] = React.useState(false)
    const [reload, setReload] = React.useState(0)
    const [started, setStarted] = React.useState(false)
    const handleRef = React.useRef(() => false)
    const alive = React.useRef(true)
    React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
    React.useEffect(() => { if (active) setStarted(true) }, [active])
    React.useEffect(() => {
      if (!started) return
      const controller = new AbortController()
      setIndex({ kind: 'loading', files: [] })
      scanFiles(dir, { signal: controller.signal }).then(result => {
        if (!controller.signal.aborted) setIndex({ kind: 'ready', ...result })
      }).catch(error => {
        if (!controller.signal.aborted) setIndex({ kind: 'error', files: [], message: error.message })
      })
      return () => controller.abort()
    }, [dir, reload, started])
    React.useEffect(() => {
      if (!query || index.kind !== 'ready') return
      const controller = new AbortController()
      setMatches({ kind: 'loading', files: [] })
      const timer = setTimeout(() => {
        searchFiles(index.files, query, { signal: controller.signal }).then(files => {
          if (!controller.signal.aborted) setMatches({ kind: 'ready', files, query, source: index.files })
        }).catch(error => {
          if (!controller.signal.aborted) setMatches({ kind: 'error', files: [], query, source: index.files, message: error.message })
        })
      }, 100)
      return () => { clearTimeout(timer); controller.abort() }
    }, [query, index])

    const searchReady = matches.kind === 'ready' && matches.query === query && matches.source === index.files
    const entries = React.useMemo(() => query
      ? (searchReady ? matches.files : []).map(path => ({ path, label: path, depth: 0 }))
      : treeRows(fileTree(index.files.map(path => ({ path, status: '' }))), folded),
    [query, searchReady, matches.files, index.files, folded])
    const position = Math.min(selected, Math.max(0, entries.length - 1))
    const panelNotice = notice || (index.warnings?.length ? `${index.warnings.length} skipped` : '')
    const availableRows = Math.max(1, slots - 1 - (panelNotice ? 1 : 0))
    const sizing = paginate(entries.length, availableRows)
    const pagination = paginate(entries.length, availableRows, Math.floor(position / sizing.size))
    const { size: pageSize, offset } = pagination
    React.useEffect(() => {
      if (index.kind === 'ready' && (!query || searchReady)) {
        setSelected(value => Math.min(value, Math.max(0, entries.length - 1)))
      }
    }, [entries.length, index.kind, query, searchReady])
    const toggle = path => setFolded(previous => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
    const activate = file => {
      if (!file) return
      if (file.directory) toggle(file.path)
      else openFile(file.path)
    }
    handleRef.current = ({ ch, key }) => {
      if (!alive.current || !active || key.escape) return false
      const move = delta => setSelected(value => Math.max(0,
        Math.min(entries.length - 1, Math.min(value, Math.max(0, entries.length - 1)) + delta)))
      if (key.return) activate(entries[position])
      else if (key.downArrow) move(1)
      else if (key.upArrow) move(-1)
      else if (key.pageDown) move(pageSize)
      else if (key.pageUp) move(-pageSize)
      else if (key.leftArrow) setEdit(value => ({ ...value, cursor: Math.max(0, value.cursor - 1) }))
      else if (key.rightArrow) setEdit(value => ({ ...value, cursor: Math.min([...value.query].length, value.cursor + 1) }))
      else if (key.home) setEdit(value => ({ ...value, cursor: 0 }))
      else if (key.end) setEdit(value => ({ ...value, cursor: [...value.query].length }))
      else if (key.backspace || key.delete) {
        setEdit(value => {
          const chars = [...value.query]
          const at = key.backspace ? value.cursor - 1 : value.cursor
          if (at >= 0) chars.splice(at, 1)
          return { query: chars.join(''), cursor: Math.max(0, value.cursor - (key.backspace ? 1 : 0)) }
        })
        setSelected(0)
      }
      else if (key.ctrl && ch === 'u') { setEdit({ query: '', cursor: 0 }); setSelected(0) }
      else if (!key.ctrl && !key.meta && ch && !/[\x00-\x1f\x7f]/.test(ch)) {
        setEdit(value => {
          const chars = [...value.query]
          chars.splice(value.cursor, 0, ch)
          return { query: chars.join(''), cursor: value.cursor + [...ch].length }
        })
        setSelected(0)
      }
      return true
    }
    const focus = () => {
      if (focused) return
      setFocused(true)
      onFocus(true)
      sdk.openWidget(searchInputApp, {
        handle: input => handleRef.current(input),
        release: () => { if (alive.current) { setFocused(false); onFocus(false) } },
      })
    }
    React.useEffect(() => {
      if (active) refresh.current = () => { setReload(value => value + 1) }
    }, [active, refresh])
    if (!active) return null
    const text = (value, color = t.color.muted, key) => h(Text, { key, color, wrap: 'truncate-end' }, safe(value))
    const body = [h(Box, { key: 'search', onClick: click(focus, true) },
      text(focused ? `› ${[...query].slice(0, cursor).join('')}▏${[...query].slice(cursor).join('')}` : `⌕ ${query || '搜索文件…'}`, focused ? t.color.primary : t.color.text))]
    if (index.kind === 'loading' || index.kind === 'idle') body.push(text('扫描文件…', undefined, 'loading'))
    else if (index.kind === 'error') body.push(text(index.message, t.color.error, 'error'))
    else if (query && matches.kind === 'error' && matches.query === query && matches.source === index.files) body.push(text(matches.message, t.color.error, 'error'))
    else if (query && !searchReady) body.push(text('搜索中…', undefined, 'searching'))
    else if (!entries.length) body.push(text(query ? '无匹配文件' : '目录中没有文件', undefined, 'empty'))
    else entries.slice(offset, offset + pageSize).forEach((file, i) => {
      const prefix = file.directory ? file.closed ? '▸' : '▾' : ' '
      body.push(h(Box, { key: file.path, flexDirection: 'row', onClick: click(() => { setSelected(offset + i); activate(file) }, true) },
        h(Box, { flexGrow: 1, flexShrink: 1 }, text(`${position === offset + i ? '›' : ' '} ${' '.repeat(Math.min(file.depth, 6))}${prefix} ${file.label}`, position === offset + i ? t.color.primary : t.color.text)),
        file.directory ? null : h(Box, { flexShrink: 0, onClick: click(() => openFile(file.path)) }, text(' ↗'))))
    })
    if (panelNotice) body.push(text(panelNotice, t.color.muted, 'notice'))
    if (pagination.pages > 1) body.push(h(Pager, {
      key: 'pages', pagination, onPage: page => setSelected(page * pageSize), t,
    }))
    return h(Box, { flexDirection: 'column' }, body)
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
    const [commitBusy, setCommitBusy] = React.useState(false)
    const [tab, setTab] = React.useState('git')
    const [searchFocused, setSearchFocused] = React.useState(false)
    const [gitPage, setGitPage] = React.useState(0)
    const refreshRef = React.useRef(() => {})
    const filesRefreshRef = React.useRef(() => {})
    const alive = React.useRef(true)

    React.useEffect(() => {
      alive.current = true
      return () => { alive.current = false }
    }, [])

    const showNotice = message => { if (alive.current) setNotice(message) }
    const doCommit = async () => {
      if (commitBusy || phase.kind !== 'ready') return
      setCommitBusy(true)
      try {
        const result = await quickCommit(dir, phase.status)
        if (result.ok) {
          showNotice('committed')
          refreshRef.current()
        } else showNotice(result.reason === 'no changes' ? 'no changes' : `commit failed: ${result.reason}`)
      } finally {
        if (alive.current) setCommitBusy(false)
      }
    }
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
        const review = phase.kind === 'ready' && phase.status.files.length ? 'hunk diff' : 'hunk show'
        await run(['pane', 'run', pane.pane_id, `${review}; ${back}herdr tab close ${quote(tab.tab_id)}`])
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

    // The SDK supplies terminal rows, not the rail's measured height.
    // Leave room for chrome/composer; the host rail also has 1-col padding.
    const maxHeight = Math.max(5, (rows || 24) - 10)
    const slots = maxHeight - 2
    const gitEntries = React.useMemo(() => phase.kind === 'ready'
      ? treeRows(fileTree(phase.status.files), folded) : [], [phase, folded])
    const gitPagination = paginate(gitEntries.length, slots, gitPage)
    React.useEffect(() => {
      // Do not reset the remembered page while a refresh is loading.
      if (phase.kind === 'ready') setGitPage(gitPagination.page)
    }, [phase.kind, gitPagination.page])
    const line = (text, color = t.color.muted, key) =>
      h(Text, { key, color, wrap: 'truncate-end' }, safe(text) || ' ')
    const openDiff = file => sdk.openWidget(diffApp, { dir, root, path: file.path, untracked: file.status === '?', offset: 0 })
    const openFile = (path, base = dir) => {
      try {
        const root = resolve(base)
        const target = resolve(root, path)
        const rel = relative(root, target)
        if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('path outside current directory')
        if (alive.current) openWithSystem(pathToFileURL(target).href, showNotice)
      } catch (error) { showNotice(`open failed: ${error.message}`) }
    }
    const tabs = h(Box, { key: 'tabs', flexDirection: 'row', columnGap: 1, width: '100%' },
      h(Box, { flexShrink: 0, onClick: click(() => searchFocused ? showNotice('Esc 退出搜索后折叠') : setCollapsed(value => !value)) }, h(Text, { color: t.color.label }, collapsed ? '▶' : '▼')),
      ...['git', 'files'].map(value => h(Box, {
        key: value, width: 11, flexShrink: 0, justifyContent: 'flex-start',
        onClick: click(() => searchFocused ? showNotice('Esc 退出搜索后切换 Tab') : setTab(value), true),
      },
        h(Text, { color: tab === value ? t.color.primary : t.color.muted, bold: tab === value },
          tab === value ? `[${value === 'git' ? 'Git' : 'Files'}]` : value === 'git' ? 'Git' : 'Files'))),
      h(Box, { flexGrow: 1 }),
      h(Box, { flexShrink: 0, onClick: click(() => tab === 'git' ? refreshRef.current() : filesRefreshRef.current()) }, h(Text, { color: t.color.muted }, '↻')))
    const toggleDirectory = path => setFolded(previous => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

    let body
    if (phase.kind === 'loading') {
      body = [h(ShimmerRows, { key: 'loading', rows: Math.min(3, maxHeight - 1), width: WIDTH - 2, t })]
    } else if (phase.kind === 'error') {
      body = [line('Git · unavailable', t.color.label, 'title'),
        line(phase.message, t.color.error, 'error'),
        line(dir, t.color.muted, 'dir'),
        line('Retrying every 5s', t.color.muted, 'retry')].slice(0, maxHeight - 1)
    } else {
      const status = phase.status
      const visible = gitEntries.slice(gitPagination.offset, gitPagination.offset + gitPagination.size)
      body = [h(Box, { key: 'sync', flexDirection: 'row', columnGap: 1, width: '100%' },
        h(Box, { flexGrow: 1, flexShrink: 1 },
          line(notice || `${status.branch} · ${sync(status)} · ${status.files.length} files`)),
        h(Box, { width: 7, flexShrink: 0, justifyContent: 'flex-end', columnGap: 1, onClick: click(doCommit, true) },
          h(Text, { color: t.color.muted }, commitBusy ? '⋯' : 'Commit')),
        process.env.HERDR_ENV === '1' && process.env.HERDR_WORKSPACE_ID
          ? h(Box, { width: 4, flexShrink: 0, justifyContent: 'flex-end', onClick: click(openHunk, true) },
            h(Text, { color: t.color.muted }, hunkBusy ? '⋯' : 'Hunk')) : null),
        ...visible.map(file => {
          const indent = ' '.repeat(Math.min(file.depth, 6))
          if (file.directory) return h(Box, { key: file.path, onClick: click(() => toggleDirectory(file.path)) },
            h(Text, { color: t.color.label, wrap: 'truncate-end' }, `${indent}${file.closed ? '▸' : '▾'} ${safe(file.label)}`))
          const color = file.status.includes('D') ? t.color.error
            : file.status.includes('A') || file.status === '?' ? t.color.ok : t.color.text
          return h(Box, { flexDirection: 'row', key: file.path, onClick: click(() => openDiff(file), true) },
            h(Box, { flexGrow: 1, flexShrink: 1 },
              h(Text, { color, wrap: 'truncate-end' }, `${indent}${file.status.padEnd(2)} ${safe(file.label)}`)),
            h(Box, { flexShrink: 0, onClick: click(() => openFile(file.path, root)) },
              h(Text, { color: t.color.muted }, ' ↗')))
        })]
      if (gitPagination.pages > 1) body.push(h(Pager, {
        key: 'pages', pagination: gitPagination, onPage: setGitPage, t,
      }))
    }
    return h(Box, { width: WIDTH - 2, flexDirection: 'column', flexShrink: 0 },
      tabs,
      tab === 'git' && !collapsed ? body : null,
      h(FilesPanel, { active: tab === 'files' && !collapsed, dir, slots: maxHeight - 1, t,
        openFile, refresh: filesRefreshRef, notice, onFocus: setSearchFocused }))
  }

  defineWidgetApp({
    id: 'git-sidebar',
    help: 'Git / Files sidebar with fzf search (default: Hermes session directory)',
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
