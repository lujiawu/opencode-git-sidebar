# opencode-git-sidebar

支持 OpenCode 和 Hermes 的 git 状态面板。OpenCode 插件提供可折叠文件树和文件 diff；Hermes widget 提供右侧 rail 的自动刷新状态列表和独立 diff 弹窗。

## OpenCode 功能

- 标题行 `▼ Git · <branch> ↻`：点标题折叠/展开整块（状态持久化，重启保留），点 `↻` 立即刷新
- 分支状态：`✓ synced`、`↑2 ↓1`、`○ no upstream`、`○ detached`
- 文件按目录树展示，单子目录链自动合并成一行（`src/components`）
- 点目录名折叠/展开；状态色区分新增、删除与修改
- **点文件行 → 在会话面板里看该文件的 diff**（只读）。取数走宿主 SDK 的 `client.vcs.diff`，渲染用 opentui 原生 `<diff>`（行号 + 增删配色），放在 `scrollbox` 里滚轮滚动；面板只有 文件名/计数、diff、一行提示，`Esc` 关闭
- 自动刷新：监听 `file.edited`、`file.watcher.updated`、`session.idle`、`session.execution.succeeded`、`vcs.branch.updated`；500ms 前沿节流 + 尾随补一次，另有 15s 兜底轮询
- 头部 `Commit` 按钮（OpenCode / Hermes 均有）：无确认，对当前目录执行 `git add -A -- .` 并以简短摘要提交，例如 `feat: add 8 files`；无改动时提示 `no changes`
- OpenCode 侧文件行尾 `↗`：用本机 Chrome CDP（同 Hermes）在浏览器打开该文件；点击文件主体仍打开 diff，不变
- 头部 `Hunk` 按钮（仅在 Herdr 环境内显示）：一键在当前 Herdr workspace 新建 tab 跑 `hunk diff`（工作区无改动时跑 `hunk show` 看最近一次 commit），hunk 退出后 tab 自动关闭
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
- 未跟踪（未 add）文件由插件本地回退 `git diff --no-index /dev/null` 生成 diff；二进制新文件只显示一行 `Binary files differ`。
- 未跟踪文件用 `--untracked-files=all`，超大仓库会慢；`git status` 超过 10s 或输出超过 4MB 时区块直接不显示，不报错。
- 非 git 目录不渲染。

## Hermes

需要支持 widget SDK 的 Hermes Ink TUI（`hermes --tui`）。本机对照版本：v1.0.0，commit `2e0157dd9307`；SDK 可能随版本变化。

在克隆的仓库中执行：

```bash
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/tui-widgets"
ln -s "$PWD/hermes/git-sidebar.mjs" "${HERMES_HOME:-$HOME/.hermes}/tui-widgets/git-sidebar.mjs"
```

保留仓库和这个符号链接：widget 通过相对导入使用 `git-status.js`、`hermes/files.mjs` 和 `hermes/pagination.mjs`，不能只复制入口 `.mjs`。已有同名文件时，先检查其内容再决定替换。

在 Hermes TUI 输入：

```text
/widgets-reload
/git-sidebar /absolute/path/to/project
```

`loaded:` 应列出 `git-sidebar.mjs`（并注册 `git-sidebar-diff`、`git-sidebar-input`）。卡片停靠在对话右上侧 rail（预留约 44 列宽，正文绕排），默认不占用键盘；再次 `/git-sidebar` 关闭。默认不自动打开。编辑仓库内源码后，TUI 的文件监听可能不会跟随软链目标更新，需在 TUI 内 `/widgets-reload` 重新加载，再关闭并重开卡片。

侧栏无边框，按实际内容高度显示，折叠目录或整卡后随之收缩。`Git / Files` 切换变更树和文件浏览；`▼/▶` 折叠整卡，`↻` 刷新当前 Tab。两个 Tab 均按终端高度分页，超出一屏显示 `‹ 上一页  1/N  下一页 ›`，只有一页时隐藏；切换 Tab 保留各自浏览位置，刷新、折叠和终端缩放后自动修正到有效页。高度预算为 `max(5, rows - 10)`，包含 Tab、状态或搜索框及分页栏。点变更文件打开独立 diff modal（`↑↓/PgUp/PgDn` 翻页，`Esc/q/Enter` 关闭）。Git 每 5 秒异步刷新，关闭时停止轮询；颜色随 Hermes 主题变化。

顶部 Git / Files Tab 使用等宽点击区域，`↻` 固定右对齐。Git 的分支、同步状态和文件数位于第二行；Hunk 在该行右侧显示，概览过长时截断，为按钮保留空间。

Files 首次打开时异步扫描当前目录及子目录，包含隐藏文件和未跟踪文件，按 Git ignore 规则跳过被忽略的文件及 `.git` 内部，符号链接目录不递归；非 Git 目录列出全部文件。搜索为空时显示文件树，输入关键词后改为相对路径结果列表并回到第一页。点击搜索框获取键盘，使用本机 `fzf` 模糊匹配及排序；支持 `↑↓/PgUp/PgDn` 选择并带动翻页、左右移动输入光标、退格、`Ctrl+U` 清空、`Enter` 在浏览器打开文件，`Esc` 返回聊天输入。输入中的 `q` 是普通字符。搜索焦点由一个不显示界面的 modal 接收，不增加搜索弹窗、不修改宿主 SDK；获焦期间宿主暂时隐藏聊天输入区，切换 Tab 或折叠前先按 `Esc`。扫描警告和打开失败提示独立于分页栏显示；当前 SDK 不支持侧栏滚轮路由。切换 Tab 保留搜索和折叠状态，关闭或重载后重置。文件索引只在首次进入或手动刷新时扫描；缺少 `fzf` 时文件树仍可用，搜索会显示错误。

Files 点文件或两个 Tab 的行尾 `↗`，将文件绝对路径转为 `file://` URL。未设置 `BROWSER` 时，通过本机 Chrome 的 CDP 端口 `127.0.0.1:9222` 在**当前 Chrome 实例**中新开标签页；CDP 不可用时显示提示。设置 `BROWSER` 则改用指定命令打开，适合自定义浏览器。路径限制在当前目录（Git Tab 为仓库根目录）内。不再启动本地 HTTP 服务或做内容转义预览，HTML/脚本文件由浏览器按 `file://` 规则处理。

路径参数可含空格，直接输入完整路径，无需加引号。不传参数时使用当前 Hermes 会话启动时记录的目录：从 `HERMES_TUI_ACTIVE_SESSION_FILE` 指向的 session id 查 `state.db` 的 `sessions.cwd`，读不到时退回 `HERMES_TUI_CWD`，再退回 `process.cwd()`。它不会自动跟随会话内的 `cd`；要看别的项目请显式传绝对路径。仓库子目录只显示该目录下的变更，文件路径仍相对仓库根。

`Commit` 按钮只作用于当前目录：暂存该目录下所有改动后提交，提交信息按变更数量和类型自动生成为 `feat: add N files` / `chore: remove N files` / `chore: update N files (A added, D removed)`，长度封顶 60 字符且不列文件名；执行期间按钮显示 `⋯`，结果在侧栏提示。它不运行测试或 lint，不处理提交失败后的回滚。

Hunk 仅在 `HERDR_ENV=1` 且存在 `HERDR_WORKSPACE_ID` 时显示。diff 数据来自 `git diff --unified=3`（暂存变更回退 `--cached`，未跟踪文件用 `--no-index /dev/null`）；超过 1MB 或 2000 行时提示改用宿主 viewer。非 Git 目录仍可使用 Files，Git Tab 显示错误并定时重试。若加载失败，检查 `~/.hermes/logs/tui_gateway_crash.log`。

## 开发

```bash
npm test
```

测试覆盖 Git 状态解析、文件扫描 / Git ignore、fzf 搜索、快捷提交与浏览器 CDP 逻辑；实际 fzf 测试在未安装时跳过。侧栏渲染与面板交互需要开 TUI 手测；排障时可设 `GIT_SIDEBAR_LOG=/path/to/log` 打开 OpenCode 渲染埋点（默认关闭，不产生任何文件写入）。

## 文件

| 文件 | 作用 |
| --- | --- |
| `tui.tsx` | 侧边栏组件（注册到 `sidebar.content`）与 diff 面板（注册到 `session.panel`）：Git 树、Commit 按钮、文件行 `↗` 浏览器入口 |
| `browser.mjs` | OpenCode 专用：用 Chrome CDP 在浏览器打开本地文件（与 Hermes 逻辑重复，待统一） |
| `browser.test.mjs` | 浏览器 CDP 打开逻辑测试 |
| `git-status.js` | porcelain v2 解析与目录树构建 |
| `git-status.test.js` | 解析测试 |
| `hermes/git-sidebar.mjs` | Hermes widget：`git-sidebar` 状态 rail + `git-sidebar-diff` 弹窗，无参数时读取会话启动目录，与 OpenCode 共用状态解析器 |
| `hermes/git-commit.mjs` | 快捷提交的生成信息与 add/commit 执行（OpenCode 复用） |
| `hermes/files.mjs` | 当前目录文件索引（遵循 Git ignore）与 fzf 搜索 |
| `hermes/files.test.mjs` | 文件扫描、Git ignore、fzf 搜索测试 |
| `hermes/pagination.mjs` | Git / Files 共用的分页和高度预算规则 |
| `hermes/pagination.test.mjs` | 单页、多页、页码修正与条目覆盖测试 |

## License

MIT
