# opencode-git-sidebar

支持 OpenCode 和 Hermes 的 git 状态面板。OpenCode 插件提供可折叠文件树和文件 diff；Hermes widget 提供右侧 rail 的自动刷新状态列表和独立 diff 弹窗。

## OpenCode 功能

- 标题行 `▼ Git · <branch> ↻`：点标题折叠/展开整块（状态持久化，重启保留），点 `↻` 立即刷新
- 分支状态：`✓ synced`、`↑2 ↓1`、`○ no upstream`、`○ detached`
- 文件按目录树展示，单子目录链自动合并成一行（`src/components`）
- 点目录名折叠/展开；状态色区分新增、删除与修改
- **点文件行 → 在会话面板里看该文件的 diff**（只读）。取数走宿主 SDK 的 `client.vcs.diff`，渲染用 opentui 原生 `<diff>`（行号 + 增删配色），放在 `scrollbox` 里滚轮滚动；面板只有 文件名/计数、diff、一行提示，`Esc` 关闭
- 自动刷新：监听 `file.edited`、`file.watcher.updated`、`session.idle`、`session.execution.succeeded`、`vcs.branch.updated`；500ms 前沿节流 + 尾随补一次，另有 15s 兜底轮询
- 头部 `Hunk` 按钮（仅在 Herdr 环境内显示）：一键在当前 Herdr workspace 新建 tab 跑 `hunk diff`，hunk 退出后 tab 自动关闭
- 解析 `git status --porcelain=v2 --branch -z`，正确处理重命名与合并冲突记录；会话目录是仓库子目录时只显示该目录内的变更（路径仍相对仓库根）
- 折叠与 diff 面板都用「按下 + 抬起同一目标」判定，所以在可滚动侧边栏里拖拽不会误触发

## OpenCode 安装

```bash
git clone https://github.com/lujiawu/opencode-git-sidebar.git ~/github/opencode-git-sidebar
```

把插件加进 `~/.config/opencode/cli.json` 的 `plugins` 数组，可直接写绝对路径或 npm 包名：

```jsonc
{
  "plugins": ["/home/YOU/github/opencode-git-sidebar"]
}
```

重启 TUI。侧边栏需要处于展开状态才会出现该区块。

> 路径写错时侧边栏区块会**静默消失**，不报错——先确认 `cli.json` 里的路径存在。

## OpenCode 已知限制

- diff 只读，不能在面板里暂存/撤销；需要逐 hunk 操作请用宿主内置视图（命令面板 `Open diff viewer`，或 `/diff`）。
- 单文件 patch 超过 1MB 不在面板渲染，提示改用宿主 `Open diff viewer`。
- `client.vcs.diff` 的 `working` 来源是否包含未跟踪文件未完全确认；取不到时面板显示提示而不是空白。
- 未跟踪文件用 `--untracked-files=all`，超大仓库会慢；`git status` 超过 10s 或输出超过 4MB 时区块直接不显示，不报错。
- 非 git 目录不渲染。

## Hermes

需要支持 widget SDK 的 Hermes Ink TUI（`hermes --tui`）。本机对照版本：v1.0.0，commit `2e0157dd9307`；SDK 可能随版本变化。

在克隆的仓库中执行：

```bash
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/tui-widgets"
ln -s "$PWD/hermes/git-sidebar.mjs" "${HERMES_HOME:-$HOME/.hermes}/tui-widgets/git-sidebar.mjs"
```

保留仓库和这个符号链接：widget 通过相对导入复用 `git-status.js`，不能只复制 `.mjs`。已有同名文件时，先检查其内容再决定替换。

在 Hermes TUI 输入：

```text
/widgets-reload
/git-sidebar /absolute/path/to/project
```

`loaded:` 应列出 `git-sidebar.mjs`（以及它注册的第二个 app `git-sidebar-diff`）。卡片停靠在对话右上侧 rail（预留约 44 列宽，正文绕排），不占用键盘；再次 `/git-sidebar` 关闭。默认不自动打开。编辑仓库内源码后，TUI 的文件监听可能不会跟随软链目标更新，需在 TUI 内 `/widgets-reload` 重新加载，再关闭并重开卡片。

卡片高度随终端行数自适应（`max(10, rows - 14)`，内部高度再减 4），可见文件数按剩余行数动态计算，超出时在末行显示 `… +N files`。标题 `▼/▶` 折叠整卡，`↻` 立即刷新；目录按 OpenCode 的树形方式显示，单子目录链自动合并，点 `▾/▸` 折叠目录。点文件整行打开独立 diff modal（宽度 `min(90, cols-8)`，`↑↓/PgUp/PgDn` 翻页，`Esc/q/Enter` 关闭）；点行尾 `↗` 用 `xdg-open` 打开该文件。折叠状态保存在当前 widget 实例内，关闭或重载后重置。每 5 秒异步刷新，关闭时停止轮询；加载、正常、错误态保持相同高度，颜色随 Hermes 主题变化。

路径参数可含空格，直接输入完整路径，无需加引号。不传参数时使用当前 Hermes 会话启动时记录的目录：从 `HERMES_TUI_ACTIVE_SESSION_FILE` 指向的 session id 查 `state.db` 的 `sessions.cwd`，读不到时退回 `HERMES_TUI_CWD`，再退回 `process.cwd()`。它不会自动跟随会话内的 `cd`；要看别的项目请显式传绝对路径。仓库子目录只显示该目录下的变更，文件路径仍相对仓库根。

Hermes 版提供状态列表、目录折叠、只读 diff 弹窗和 Herdr Hunk 按钮；Hunk 仅在 `HERDR_ENV=1` 且存在 `HERDR_WORKSPACE_ID` 时显示。diff 数据来自 `git diff --unified=3`（暂存变更回退 `--cached`，未跟踪文件用 `--no-index /dev/null`）；干净的已跟踪文件显示 `no diff`，超过 1MB 或 2000 行时提示改用宿主 viewer。`↗` 需要图形桌面环境，headless 环境会显示打开失败提示。非 git 目录、命令超时（10 秒）、输出超过 4MB 等错误会显示在卡片中，并继续重试。若加载失败，检查 `~/.hermes/logs/tui_gateway_crash.log`。

## 开发

```bash
npm test
```

测试覆盖 `git-status.js` 的解析分支（含真实的 porcelain v2 记录样本）。`tui.tsx` 的渲染与面板交互需要开 TUI 手测；排障时可设 `GIT_SIDEBAR_LOG=/path/to/log` 打开渲染埋点（默认关闭，不产生任何文件写入）。

## 文件

| 文件 | 作用 |
| --- | --- |
| `tui.tsx` | 侧边栏组件（注册到 `sidebar.content`）与 diff 面板（注册到 `session.panel`） |
| `git-status.js` | porcelain v2 解析与目录树构建 |
| `git-status.test.js` | 解析测试 |
| `hermes/git-sidebar.mjs` | Hermes widget：`git-sidebar` 状态 rail + `git-sidebar-diff` 弹窗，无参数时读取会话启动目录，与 OpenCode 共用状态解析器 |

## License

MIT
