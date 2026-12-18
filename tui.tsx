/** @jsxImportSource @opentui/solid */
import { execFile, execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import process from "node:process"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { fileTree, parseStatus } from "./git-status.js"
import { quickCommit } from "./hermes/git-commit.mjs"
import { openInBrowser } from "./browser.mjs"

// Opt-in diagnostics: set GIT_SIDEBAR_LOG=/path/to/file to trace panel renders.
const LOG = process.env.GIT_SIDEBAR_LOG
const log = (...args: any[]) => {
  if (!LOG) return
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`)
  } catch {}
}

const safe = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, " ")
// Single onMouseUp per row: opencode-native drops onMouseUp when an element also
// has onMouseDown, and real opentui has no onClick — an isolated up handler is
// the only click shape both hosts honor (native = same-element press+release).
// A single file's patch measured up to 3.6MB / 110k lines in a real repo; the
// native <diff> parser would stall the frame on that, so absurd sizes get a
// pointer to the host viewer instead.
const DIFF_MAX = 1024 * 1024
const PANEL = "git-file"
type PanelFile = { path: string; patch: string; additions?: number; deletions?: number; note?: string }
// The claim and the clicked row are different components, so the opened file
// lives at module scope (one plugin instance per TUI).
const [panelFile, setPanelFile] = createSignal<PanelFile>()
// Same reason as panelFile: the host may dispose and rebuild the sidebar
// component (panel open/close), so per-session collapsed sets live here.
const collapsedByKey = new Map<string, Set<string>>()

function DiffView(props: { context: any; panel: any }) {
  try {
    props.context.keymap.layer(() => ({
      commands: [{ id: "git-sidebar.diff.close", title: "Close file diff", bind: "escape", run: () => props.panel.close?.() }],
    }))
  } catch {}
  const file = () => panelFile() ?? { path: "", patch: "" }
  createEffect(() => log("view", file().path, "patch=", file().patch.length))
  return <box flexDirection="column">
    <text fg={props.context.theme.text.base} wrapMode="none" truncate><b>{file().path}</b>{` +${file().additions ?? 0} -${file().deletions ?? 0}`}</text>
    <Show when={file().patch.length <= DIFF_MAX} fallback={
      <text fg={props.context.theme.text.muted} wrapMode="none" truncate>{"patch 超过 1MB，请用宿主 Open diff viewer 查看"}</text>
    }>
      {/* diff is not itself scrollable, so it is laid out at full content height
          inside the host's scrollbox, which brings wheel + scrollbar for free. */}
      <scrollbox>
        <diff diff={file().patch} showLineNumbers view="unified" height={file().patch.split("\n").length} />
      </scrollbox>
    </Show>
    <text fg={props.context.theme.text.muted} wrapMode="none" truncate>{file().note || "滚轮滚动 · Esc 关闭"}</text>
  </box>
}

function Tree(props: { node: any; path: string; depth: number; collapsed: Set<string>; toggle: (path: string) => void; open: (path: string) => void; browse: (path: string) => void; theme: any }) {
  const directories = () => [...props.node.dirs.entries()].sort(([a], [b]) => (a as string).localeCompare(b as string))
  return <box>
    <For each={directories()}>{([first, firstNode]: any) => {
      let label = first
      let node = firstNode
      let path = props.path ? `${props.path}/${first}` : first
      while (node.files.length === 0 && node.dirs.size === 1) {
        const [name, child] = node.dirs.entries().next().value
        label += `/${name}`
        path += `/${name}`
        node = child
      }
      const target = node
      const key = path
      const closed = () => props.collapsed.has(key)
      return <box>
        <text fg={props.theme.text.base} wrapMode="none" truncate onMouseUp={(e: any) => { e.stopPropagation(); props.toggle(key) }}>{" ".repeat(Math.min(props.depth, 3))}{closed() ? "▸" : "▾"} {safe(label)}</text>
        <Show when={!closed()}><Tree node={target} path={key} depth={props.depth + 1} collapsed={props.collapsed} toggle={props.toggle} open={props.open} browse={props.browse} theme={props.theme} /></Show>
      </box>
    }}</For>
    <For each={[...props.node.files].sort((a: any, b: any) => a.name.localeCompare(b.name))}>{(file: any) => {
      const full = props.path ? `${props.path}/${file.name}` : file.name
      return <box flexDirection="row" width="100%">
        <text fg={props.theme.text.muted} wrapMode="none" truncate flexGrow={1} flexShrink={1} onMouseUp={(e: any) => { e.stopPropagation(); props.open(full) }}>{" ".repeat(Math.min(props.depth, 3))}<span style={{ fg: file.status.includes("D") ? props.theme.diff.text.removed : file.status.includes("A") || file.status === "?" ? props.theme.diff.text.added : props.theme.text.base }}>{file.status}</span> {safe(file.name)}</text>
        <text fg={props.theme.text.muted} wrapMode="none" flexShrink={0} onMouseUp={(e: any) => { e.stopPropagation(); props.browse(full) }}> ↗</text>
      </box>
    }}</For>
  </box>
}

function GitFiles(props: { context: any; sessionID: string; prefs: any; setPrefs: (mutate: (draft: { expanded: boolean }) => void) => Promise<void> }) {
  const [status, setStatus] = createSignal<ReturnType<typeof parseStatus> | null>(null)
  const [collapsed, setCollapsed] = createSignal(collapsedByKey.get(props.sessionID) ?? new Set<string>())
  const [hunkBusy, setHunkBusy] = createSignal(false)
  const [commitBusy, setCommitBusy] = createSignal(false)
  const [flash, setFlash] = createSignal("")
  const tree = createMemo(() => fileTree(status()?.files ?? []))
  let timer: ReturnType<typeof setTimeout> | undefined
  let flashTimer: ReturnType<typeof setTimeout> | undefined
  const showFlash = (message: string) => {
    setFlash(message)
    clearTimeout(flashTimer)
    flashTimer = setTimeout(() => setFlash(""), 3000)
  }
  const directoryOf = () =>
    props.context.data.session.get(props.sessionID)?.location?.directory
    ?? props.context.data.location.default()?.directory
  let generation = 0
  let lastRefreshAt = 0
  let disposed = false

  const refresh = () => {
    const directory = directoryOf()
    log("refresh", "sessionID=", props.sessionID, "directory=", directory ?? "<none>")
    if (!directory) return
    const current = ++generation
    // "-- ." keeps the tree to the session's directory when it is a repo subdir;
    // output paths stay repo-root-relative, so openDiff matching is unaffected.
    execFile("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--", "."],
      { cwd: directory, maxBuffer: 4 * 1024 * 1024, timeout: 10000 }, (error, stdout) => {
        if (disposed || current !== generation) return
        log("status", error ? `error=${error.message}` : `ok files=${stdout.length}`)
        if (error) return setStatus(null)
        setStatus(parseStatus(stdout))
      })
  }
  const run = (args: string[]) => new Promise<string>((resolve, reject) =>
    execFile("herdr", args, { timeout: 5000 }, (error, stdout) => (error ? reject(error) : resolve(stdout))))
  // One-click hunk review: create a tab in the current Herdr workspace, run
  // `hunk diff` there (`hunk show` when the tree is clean), and the tab's shell
  // closes the tab once hunk exits.
  // shortcut: failures only hit GIT_SIDEBAR_LOG, no user-facing toast yet.
  const openHunk = async () => {
    const workspace = process.env.HERDR_WORKSPACE_ID
    const directory = props.context.data.session.get(props.sessionID)?.location?.directory
      ?? props.context.data.location.default()?.directory
    if (!workspace || !directory || hunkBusy()) return
    setHunkBusy(true)
    try {
      const label = `hunk:${directory.replace(/\/+$/, "").split("/").pop() || directory}`
      const { tab, root_pane: rootPane } = JSON.parse(
        await run(["tab", "create", "--workspace", workspace, "--cwd", directory, "--label", label, "--focus"])).result
      // close kills the shell running it, so the focus-back must come FIRST.
      const back = process.env.HERDR_TAB_ID ? `herdr tab focus ${process.env.HERDR_TAB_ID}; ` : ""
      const review = status()?.files.length ? "hunk diff" : "hunk show"
      await run(["pane", "run", rootPane.pane_id, `${review}; ${back}herdr tab close ${tab.tab_id}`])
    } catch (error) {
      log("hunk failed", error)
    } finally {
      setHunkBusy(false)
    }
  }
  const doCommit = async () => {
    const directory = directoryOf()
    const current = status()
    if (commitBusy() || !directory || !current) return
    setCommitBusy(true)
    try {
      const result = await quickCommit(directory, current)
      showFlash(result.ok ? "committed" : result.reason === "no changes" ? "no changes" : `commit failed: ${result.reason}`)
      if (result.ok) refresh()
    } catch (error: any) {
      showFlash(`commit failed: ${error?.message ?? error}`)
    } finally {
      setCommitBusy(false)
    }
  }
  const browseFile = (path: string) => {
    const directory = directoryOf()
    if (!directory) return
    let root = directory
    try {
      root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: directory, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
      }).trim() || directory
    } catch {}
    openInBrowser(pathToFileURL(resolve(root, path)).href, message => {
      log("browser failed", message)
      showFlash(message)
    })
  }
  const schedule = () => {
    // Leading edge + one trailing call. A pure trailing debounce is starved while the
    // agent keeps writing, so the tree can go 15s stale before session.idle saves it.
    // The trailing call is required: a leading one can read git mid-write.
    if (Date.now() - lastRefreshAt >= 500) {
      lastRefreshAt = Date.now()
      refresh()
    }
    clearTimeout(timer)
    timer = setTimeout(() => {
      lastRefreshAt = Date.now()
      refresh()
    }, 500)
  }
  const stop = props.context.data.listen(({ details }: any) => {
    if (["file.edited", "file.watcher.updated", "session.idle", "session.execution.succeeded", "vcs.branch.updated"].includes(details.type)) schedule()
  })
  const interval = setInterval(refresh, 15000)
  // Guard on the directory VALUE: `session.get()` may track the whole session
  // store, so this effect can re-run for unrelated updates; only a real
  // directory change may reset the collapse state.
  let lastDir = props.context.data.session.get(props.sessionID)?.location?.directory
  createEffect(() => {
    const dir = props.context.data.session.get(props.sessionID)?.location?.directory
    if (dir !== lastDir) {
      lastDir = dir
      setCollapsed(new Set<string>())
      collapsedByKey.delete(props.sessionID)
    }
    refresh()
  })
  onCleanup(() => {
    disposed = true
    clearTimeout(timer)
    clearTimeout(flashTimer)
    clearInterval(interval)
    stop()
  })
  const toggle = (path: string) => setCollapsed((previous) => {
    const next = new Set(previous)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    collapsedByKey.set(props.sessionID, next)
    return next
  })
  const toggleSection = () => props.setPrefs((draft) => { draft.expanded = !draft.expanded })
  // SDK `working` diff has no entry for untracked files; synthesize `git diff --no-index /dev/null`.
  // shortcut: binary new files render as a single "Binary files differ" line.
  const untrackedPatch = (path: string, directory: string) => new Promise<{ patch: string; additions: number; note: string }>((done) => {
    let root = directory
    try {
      root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: directory, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
      }).trim() || directory
    } catch {}
    execFile("git", ["diff", "--no-color", "--unified=3", "--no-index", "/dev/null", resolve(root, path)],
      { cwd: root, timeout: 10000, maxBuffer: 2 * DIFF_MAX }, (error, stdout) => {
        // --no-index exits 1 simply because differences were found.
        if (error && (error as any).code !== 1) return done({ patch: "", additions: 0, note: `git diff 失败：${error.message}` })
        const patch = stdout || ""
        const additions = patch.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).length
        done({ patch, additions, note: patch ? "" : "新文件为空" })
      })
  })
  // Read-only text diff of exactly the clicked file, in the host's own panel
  // slot: the same window model the built-in viewer uses, so it fills the window.
  // panel.open only succeeds on the session route, hence the viewer fallback.
  const openDiff = (path: string) => {
    const location = props.context.data.session.get(props.sessionID)?.location ?? props.context.data.location.default()
    if (!location?.directory) return
    setPanelFile({ path, patch: "" })
    const opened = props.context.ui.panel.open(PANEL, { presentation: "fullscreen" })
    log("open", path, "opened=", opened, "sessions=", props.context.data.session.get(props.sessionID) ? "session" : "no-session")
    if (!opened) return props.context.keymap?.dispatch?.("diff.open")
    // Promise.resolve keeps a missing client method inside the catch instead of
    // throwing out of the click handler and tearing down the sidebar.
    Promise.resolve(props.context.client?.vcs?.diff({ location, mode: "working", context: 3 })).then((result: any) => {
      const hit = (result?.data ?? []).find((item: any) => item.file === path || item.file?.endsWith(`/${path}`))
      if (hit) return setPanelFile({ path, patch: typeof hit.patch === "string" ? hit.patch : "", additions: hit.additions, deletions: hit.deletions })
      untrackedPatch(path, location.directory).then((fallback) =>
        setPanelFile({ path, ...fallback }))
    }).catch((error: any) => setPanelFile({ path, patch: "", note: `client.vcs.diff 失败：${error?.message ?? error}` }))
  }
  const sync = (value: ReturnType<typeof parseStatus>) => {
    if (value.branch === "HEAD") return "○ detached"
    if (!value.upstream) return "○ no upstream"
    if (value.ahead === null || value.behind === null) return "! upstream unavailable"
    if (!value.ahead && !value.behind) return "✓ synced"
    return [value.ahead ? `↑${value.ahead}` : "", value.behind ? `↓${value.behind}` : ""].filter(Boolean).join(" ")
  }

  return <Show when={status()}>{(value) => <box>
    <box flexDirection="row">
      <text fg={props.context.theme.text.base} wrapMode="none" truncate onMouseUp={(e: any) => { e.stopPropagation(); toggleSection() }}><b>{props.prefs.expanded ? "▼" : "▶"} Git · {safe(value().branch)}</b></text>
      <text fg={props.context.theme.text.muted} onMouseDown={doCommit}>{commitBusy() ? " ⋯" : " Commit"}</text>
      <text fg={props.context.theme.text.muted} onMouseDown={refresh}>{" ↻"}</text>
      <Show when={process.env.HERDR_ENV === "1" && process.env.HERDR_WORKSPACE_ID}>
        <text fg={props.context.theme.text.muted} wrapMode="none" onMouseDown={openHunk}>{hunkBusy() ? " ⋯" : " Hunk"}</text>
      </Show>
    </box>
    <text fg={props.context.theme.text.muted} wrapMode="none" truncate>{flash() || `${sync(value())} · ${value().files.length} files`}</text>
    <Show when={props.prefs.expanded && value().files.length > 0}>
      <Tree node={tree()} path="" depth={0} collapsed={collapsed()} toggle={toggle} open={openDiff} browse={browseFile} theme={props.context.theme} />
    </Show>
  </box>}</Show>
}

export default {
  id: "git-sidebar",
  setup(context: any) {
    const [prefs, setPrefs] = context.storage.store("prefs", { initial: { expanded: true } })
    const releaseSidebar = context.ui.slot({
      append: "sidebar.content",
      render: (input: { sessionID: string }) => <GitFiles context={context} sessionID={input.sessionID} prefs={prefs} setPrefs={setPrefs} />,
    })
    const releasePanel = context.ui.slot({
      append: "session.panel",
      render: (input: any) => <Show when={input?.name === PANEL}><DiffView context={context} panel={input} /></Show>,
    })
    return () => { releaseSidebar(); releasePanel() }
  },
}
