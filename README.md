# opencode-git-sidebar

OpenCode TUI 插件：在会话侧边栏显示当前工作目录的 git 状态——可折叠的文件树、分支同步状态，点文件行打开该文件的 diff。

## 功能

- 标题行 `▼ Git · <branch> ↻`：点标题折叠/展开整块（状态持久化，重启保留），点 `↻` 立即刷新
- 分支状态：`✓ synced`、`↑2 ↓1`、`○ no upstream`、`○ detached`
- 文件按目录树展示，单子目录链自动合并成一行（`src/components`）
- 点目录名折叠/展开；状态色区分新增、删除与修改
- **点文件行 → 在会话面板里看该文件的 diff**（只读）。取数走宿主 SDK 的 `client.vcs.diff`，不额外起 `git` 进程；面板提供 `◀ ▶` 翻页、`[全屏]`、`[原生]`（切到 opentui 的 `DiffRenderable`）、`[逐行]` 与 `[关闭]`，`Esc` 也可关闭
- 自动刷新：监听 `file.edited`、`file.watcher.updated`、`session.idle`、`session.execution.succeeded`、`vcs.branch.updated`；500ms 前沿节流 + 尾随补一次，另有 15s 兜底轮询
- 头部 `Hunk` 按钮（仅在 Herdr 环境内显示）：一键在当前 Herdr workspace 新建 tab 跑 `hunk diff`，hunk 退出后 tab 自动关闭
- 解析 `git status --porcelain=v2 --branch -z`，正确处理重命名与合并冲突记录；会话目录是仓库子目录时只显示该目录内的变更（路径仍相对仓库根）
- 折叠与 diff 面板都用「按下 + 抬起同一目标」判定，所以在可滚动侧边栏里拖拽不会误触发

## 安装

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

## 已知限制

- diff 只读，不能在面板里暂存/撤销；需要逐 hunk 操作请用宿主内置视图（命令面板 `Open diff viewer`，或 `/diff`）。
- 单文件 patch 只取前 24KB、每页约 `terminalHeight - 6` 行，超出会标注「已截断」。
- `client.vcs.diff` 的 `working` 来源是否包含未跟踪文件未完全确认；取不到时面板显示提示而不是空白。
- 未跟踪文件用 `--untracked-files=all`，超大仓库会慢；`git status` 超过 10s 或输出超过 4MB 时区块直接不显示，不报错。
- 非 git 目录不渲染。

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

## License

MIT
