/** @jsxImportSource @opentui/solid */
import { execFile } from "node:child_process"
import { appendFileSync } from "node:fs"
import process from "node:process"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { fileTree, parseStatus } from "./git-status.js"

// Opt-in diagnostics: set GIT_SIDEBAR_LOG=/path/to/file to trace panel renders.
const LOG = process.env.GIT_SIDEBAR_LOG
const log = (...args: any[]) => {
  if (!LOG) return
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`)
  } catch {}
}

const safe = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, " ")
// Rows rebuild on every refresh, so the press target lives here, not per row.
// Prefixed keys: a file's basename could otherwise equal a directory path.
let pressed: string | undefined
// A single file's patch measured up to 3.6MB / 110k lines in a real repo, so cap
// by bytes before splitting: splitting the whole string would allocate 110k
// strings to render a few dozen of them.
const DIFF_BYTES = 24000
const PANEL = "git-file"
type PanelFile = { path: string; patch: string; additions?: number; deletions?: number; note?: string }
// The claim and the clicked row are different components, so the opened file
// lives at module scope (one plugin instance per TUI).
const [panelFile, setPanelFile] = createSignal<PanelFile>()
const [page, setPage] = createSignal(0)
// <diff> and the single-node span layout are both new; each stays behind a
// button so a bad one costs one click instead of the whole panel.
const [native, setNative] = createSignal(false)
const [compact, setCompact] = createSignal(true)

function DiffView(props: { context: any; panel: any }) {
  // Everything derived from a signal must live in a memo: a plain read in the
  // component body runs once, and <Show>'s keyed callback does not re-run while the
  // condition stays truthy, so a later setPanelFile would never repaint the panel.
  const data = createMemo(() => {
    const file = panelFile() ?? { path: "", patch: "" }
    const capped = file.patch.slice(0, DIFF_BYTES)
    const lines = capped.split("\n")
    // PanelInput publishes no height (verified at runtime), so rows ride on
    // renderer.terminalHeight minus the header/footer rows we draw here.
    const rows = Math.max(10, (props.context.renderer?.terminalHeight ?? 44) - 6)
    const start = Math.min(page() * rows, Math.max(0, lines.length - rows))
    const shown = lines.slice(start, start + rows)
    return { file, capped, lines, shown, start, rows, pages: Math.max(1, Math.ceil(lines.length / rows)) }
  })
  createEffect(() => log("view", data().file.path, "patch=", data().file.patch.length, "rows=", data().shown.length,
    "page=", page() + 1, "of", data().pages, "native=", native(), "compact=", compact()))
  try {
    props.context.keymap.layer(() => ({
      commands: [{ id: "git-sidebar.diff.close", title: "Close file diff", bind: "escape", run: () => props.panel.close?.() }],
    }))
  } catch {}
  const color = (line: string) => line.startsWith("+") && !line.startsWith("+++") ? props.context.theme.diff.text.added
    : line.startsWith("-") && !line.startsWith("---") ? props.context.theme.diff.text.removed
    : line.startsWith("@@") ? props.context.theme.text.muted : props.context.theme.text.base
  const jump = (delta: number) => setPage((current) => Math.max(0, Math.min(data().pages - 1, current + delta)))
  return <box flexDirection="column">
    <box flexDirection="row">
      <text fg={props.context.theme.text.base} wrapMode="none" truncate><b>{data().file.path}</b>{` +${data().file.additions ?? 0} -${data().file.deletions ?? 0}`}</text>
      <text fg={props.context.theme.text.muted} wrapMode="none" onMouseDown={() => setNative((value) => !value)}>{native() ? " [自绘]" : " [原生]"}</text>
      <text fg={props.context.theme.text.muted} wrapMode="none" onMouseDown={() => setCompact((value) => !value)}>{compact() ? " [逐行]" : " [紧凑]"}</text>
      <text fg={props.context.theme.text.muted} wrapMode="none" onMouseDown={() => props.panel.toggleFullscreen?.()}>{" [全屏]"}</text>
      <text fg={props.context.theme.text.muted} wrapMode="none" onMouseDown={() => props.panel.close?.()}>{" [关闭]"}</text>
    </box>
    <Show when={native()}>
      <diff diff={data().capped} showLineNumbers view="unified" />
    </Show>
    <Show when={!native() && compact()}>
      <text wrapMode="none" truncate><For each={data().shown}>{(line) => <><span style={{ fg: color(line) }}>{line === "" ? " " : line}</span><br /></>}</For></text>
    </Show>
    <Show when={!native() && !compact()}>
      <For each={data().shown}>{(line) => <text fg={color(line)} wrapMode="none" truncate>{line === "" ? " " : line}</text>}</For>
    </Show>
    <box flexDirection="row">
      <text fg={props.context.theme.text.base} wrapMode="none" truncate>{data().file.note}</text>
      <text fg={props.context.theme.text.muted} wrapMode="none" onMouseDown={() => jump(-1)}>{" ◀"}</text>
      <text fg={props.context.theme.text.muted} wrapMode="none">{` ${page() + 1}/${data().pages}${data().capped.length < data().file.patch.length ? " 已截断" : ""} Esc关闭`}</text>
      <text fg={props.context.theme.text.muted} wrapMode="none" onMouseDown={() => jump(1)}>{" ▶"}</text>
    </box>
  </box>
}

function Tree(props: { node: any; path: string; depth: number; collapsed: Set<string>; toggle: (path: string) => void; open: (path: string) => void; theme: any }) {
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
        <text fg={props.theme.text.base} wrapMode="none" truncate onMouseDown={(e: any) => { e.stopPropagation(); pressed = `d:${key}` }} onMouseUp={(e: any) => { const hit = pressed === `d:${key}`; pressed = undefined; if (!hit) return; e.stopPropagation(); props.toggle(key) }}>{" ".repeat(Math.min(props.depth, 3))}{closed() ? "▸" : "▾"} {safe(label)}</text>
        <Show when={!closed()}><Tree node={target} path={key} depth={props.depth + 1} collapsed={props.collapsed} toggle={props.toggle} open={props.open} theme={props.theme} /></Show>
      </box>
    }}</For>
    <For each={[...props.node.files].sort((a: any, b: any) => a.name.localeCompare(b.name))}>{(file: any) => {
      const full = props.path ? `${props.path}/${file.name}` : file.name
      return <text fg={props.theme.text.muted} wrapMode="none" truncate onMouseDown={(e: any) => { e.stopPropagation(); pressed = `f:${full}` }} onMouseUp={(e: any) => { const hit = pressed === `f:${full}`; pressed = undefined; if (!hit) return; e.stopPropagation(); props.open(full) }}>{" ".repeat(Math.min(props.depth, 3))}<span style={{ fg: file.status.includes("D") ? props.theme.diff.text.removed : file.status.includes("A") || file.status === "?" ? props.theme.diff.text.added : props.theme.text.base }}>{file.status}</span> {safe(file.name)}</text>
    }}</For>
  </box>
}

function GitFiles(props: { context: any; sessionID: string; prefs: any; setPrefs: (mutate: (draft: { expanded: boolean }) => void) => Promise<void> }) {
  const [status, setStatus] = createSignal<ReturnType<typeof parseStatus> | null>(null)
  const [collapsed, setCollapsed] = createSignal(new Set<string>())
  const [hunkBusy, setHunkBusy] = createSignal(false)
  const tree = createMemo(() => fileTree(status()?.files ?? []))
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  let lastRefreshAt = 0
  let disposed = false

  const refresh = () => {
    const directory = props.context.data.session.get(props.sessionID)?.location?.directory
      ?? props.context.data.location.default()?.directory
    if (!directory) return
    const current = ++generation
    // "-- ." keeps the tree to the session's directory when it is a repo subdir;
    // output paths stay repo-root-relative, so openDiff matching is unaffected.
    execFile("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--", "."],
      { cwd: directory, maxBuffer: 4 * 1024 * 1024, timeout: 10000 }, (error, stdout) => {
        if (disposed || current !== generation) return
        if (error) return setStatus(null)
        setStatus(parseStatus(stdout))
      })
  }
  const run = (args: string[]) => new Promise<string>((resolve, reject) =>
    execFile("herdr", args, { timeout: 5000 }, (error, stdout) => (error ? reject(error) : resolve(stdout))))
  // One-click hunk review: create a tab in the current Herdr workspace, run
  // `hunk diff` there, and the tab's shell closes the tab once hunk exits.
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
      await run(["pane", "run", rootPane.pane_id, `hunk diff; ${back}herdr tab close ${tab.tab_id}`])
    } catch (error) {
      log("hunk failed", error)
    } finally {
      setHunkBusy(false)
    }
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
  createEffect(() => {
    props.context.data.session.get(props.sessionID)?.location?.directory
    setCollapsed(new Set<string>())
    refresh()
  })
  onCleanup(() => {
    disposed = true
    clearTimeout(timer)
    clearInterval(interval)
    stop()
  })
  const toggle = (path: string) => setCollapsed((previous) => {
    const next = new Set(previous)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    return next
  })
  const toggleSection = () => props.setPrefs((draft) => { draft.expanded = !draft.expanded })
  // Read-only text diff of exactly the clicked file, in the host's own panel
  // slot: the same window model the built-in viewer uses, so it fills the window.
  // panel.open only succeeds on the session route, hence the viewer fallback.
  const openDiff = (path: string) => {
    const location = props.context.data.session.get(props.sessionID)?.location ?? props.context.data.location.default()
    if (!location?.directory) return
    setPanelFile({ path, patch: "" })
    setPage(0)
    const opened = props.context.ui.panel.open(PANEL, { presentation: "panel" })
    log("open", path, "opened=", opened, "sessions=", props.context.data.session.get(props.sessionID) ? "session" : "no-session")
    if (!opened) return props.context.keymap?.dispatch?.("diff.open")
    // Promise.resolve keeps a missing client method inside the catch instead of
    // throwing out of the click handler and tearing down the sidebar.
    Promise.resolve(props.context.client?.vcs?.diff({ location, mode: "working", context: 3 })).then((result: any) => {
      const hit = (result?.data ?? []).find((item: any) => item.file === path || item.file?.endsWith(`/${path}`))
      setPanelFile({ path, patch: typeof hit?.patch === "string" ? hit.patch : "", additions: hit?.additions, deletions: hit?.deletions, note: hit ? "" : "working diff 里没有这个文件（可能是未跟踪文件）" })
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
      <text fg={props.context.theme.text.base} wrapMode="none" truncate onMouseDown={(e: any) => { e.stopPropagation(); pressed = "h" }} onMouseUp={(e: any) => { const hit = pressed === "h"; pressed = undefined; if (!hit) return; e.stopPropagation(); toggleSection() }}><b>{props.prefs.expanded ? "▼" : "▶"} Git · {safe(value().branch)}</b></text>
      <text fg={props.context.theme.text.muted} onMouseDown={refresh}>{" ↻"}</text>
      <Show when={process.env.HERDR_ENV === "1" && process.env.HERDR_WORKSPACE_ID}>
        <text fg={props.context.theme.text.muted} wrapMode="none" onMouseDown={openHunk}>{hunkBusy() ? " ⋯" : " Hunk"}</text>
      </Show>
    </box>
    <text fg={props.context.theme.text.muted} wrapMode="none" truncate>{sync(value())} · {value().files.length} files</text>
    <Show when={props.prefs.expanded && value().files.length > 0}>
      <Tree node={tree()} path="" depth={0} collapsed={collapsed()} toggle={toggle} open={openDiff} theme={props.context.theme} />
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
