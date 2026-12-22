# agy-omp-bridge

零运行时依赖的 Node.js MCP 服务，用于在 **Antigravity**（如 Neon + Helium 的 Orchestrator 模式）与本地 **`omp` CLI 的 `default` 角色**之间建立桥梁，支持多轮方案讨论与任务委派执行。

本服务**默认不写死模型名**（省略 `model` 时不传 `--model`），自动跟随你在 `omp` 中配置的 `default` 角色模型；也支持按任务显式传入 `model`（经格式校验及可选的 `OMP_ALLOWED_MODELS` 白名单校验）。

## 架构分工

| 角色 | 运行位置 | 职责 |
| :--- | :--- | :--- |
| **规划 / 审查（Planner / Reviewer）** | Antigravity（如 Neon） | 制定方案、审查增量 `git diff`、指挥后续返工与收敛 |
| **内部执行（Internal Executor）** | Antigravity（如 Helium） | IDE 内常规改动、测试、UI 验证，以及 `omp` 返工 2 轮仍失败时的兜底接管 |
| **外部执行（External Worker）** | 本地 `omp` CLI（`default` 角色） | 只读代码勘察与方案讨论（`omp_discuss`），以及边界明确的施工任务（`omp_execute`） |

所有 `omp` 调用均以隔离的无头模式运行（`--mode json --no-rules --no-lsp --no-extensions --no-skills --no-tools --no-title --offline --max-time`，`omp_execute` 额外启用 `--no-pty`），并将 `stdin` 设为 `ignore`（防止 `omp -p` 挂起等待 EOF）、`stdout`/`stderr` 完整重定向到单任务日志文件（绝不污染 MCP stdio 通道），同时在 `~/.omp/mcp-bridge/` 下进行单任务单文件的原子持久化。

## 环境要求

- **Node.js** `>= 20`
- **omp CLI**：已安装并完成鉴权（配置好你日常使用的 `default` 模型）
- **git**（可选；增量 diff 归因与 `use_worktree: true` 功能依赖 git）

## 安装与配置

### 1. 注册 MCP 服务

在 Antigravity 的 `mcp_config.json`（通常位于 `~/.gemini/config/mcp_config.json`）中添加 `agy-omp-bridge`：

```json
{
  "mcpServers": {
    "agy-omp-bridge": {
      "command": "node",
      "args": [
        "/absolute/path/to/agy-omp-bridge/bin/agy-omp-bridge.mjs"
      ],
      "type": "stdio"
    }
  }
}
```

Windows 下建议在 `args` 中使用正斜杠路径（例如 `"E:/www/agy-omp-bridge/bin/agy-omp-bridge.mjs"`）。

### 2. 安装配套 Skill（可选，推荐）

将 `skill/SKILL.md` 复制到 `~/.gemini/config/skills/agy-omp-bridge/SKILL.md`，帮助 Antigravity 正确判断何时调用 `omp_discuss` 与 `omp_execute`、如何复用 `session_id`，以及如何避免无效轮询和同目录并发改动。

## 日常用法

配置好 MCP 和配套 Skill 后，平时不需要记工具名，直接用自然语言对 Antigravity 说即可：

1. **只读侦察 / 给第二意见（不改文件）**
   > “用 `omp` 先只读看看这个项目里 XX 模块是怎么实现的，顺便挑一下我们方案的风险，别改文件。”
   - 触发 `omp_discuss`（物理只读），返回结论和 `session_id`。

2. **讨论完带着定好的方案新开施工会话**
   > “方案定了，把结论整理成施工单新开一个 `omp_execute` 会话把改动做了，顺便跑一下 `npm test`。”
   - 注意：`omp` 不支持跨模式刷新工具 schema，因此不要把 `omp_discuss` 的 `session_id` 直接传给 `omp_execute`（服务也会主动拦截并提示 `session_mode_mismatch`）。新开 `omp_execute` 会话后，会返回新的 `session_id` 并仅回传本轮新增的 `changed_files` / `diff_stat`。

3. **审查后打回返工**
   > “先审一下 `omp` 刚才的 diff，有问题就打回原会话让它修，修不好你再接手。”
   - 同会话返工最多建议 2 轮；仍未解决再升级回 Antigravity 内部执行器（如 Helium）或规划者（如 Neon）收尾。

4. **并行或高风险改动（隔离主目录）**
   > “开个 worktree 让 `omp` 单独去做 XX 重构，别碰我现在主目录。”
   - 传入 `use_worktree: true`，在独立工作树中完成改动后再审查合回。

### 实用技巧

- **随时亲自接管**：每次返回都会带 `session_id`，可在终端直接执行 `omp -r <session_id>` 进入该会话查看完整过程或继续对话。
- **遇到长思考**：`omp_discuss` / `omp_execute` 默认等待 `90s`（总超时默认 `3h`，另带 `5m` 静默无输出卡死兜底），超时会返回 `status: "running"` 与 `job_id`、`phase`、`last_tool`、`last_activity_sec_ago`（不再返回原始日志尾部，防止 `thinking_delta` 泄漏）；只要仍在活跃输出，可用 `omp_wait(wait_sec=90)` 持续接力等待，或用 `omp_cancel` 终止。
- **换模型零配置**：修改 `omp` 的 `default` 角色模型后，无需改配置或重启 MCP，下一轮调用直接生效。
- **避免抢改同目录**：`omp_execute` 未启用 `use_worktree: true` 时，请等该任务结束后再修改同一仓库文件。

## 可视化网页（Web UI）

内置零依赖本地监控网页，**默认随 MCP 服务自动启动**（仅绑定 `127.0.0.1:4317`，日志只写 `stderr`，不污染 MCP stdio；多窗口启动多个 MCP 实例时若端口已被占用会自动静默跳过并共用同一个网页）。

启动 MCP 后直接浏览器打开 `http://127.0.0.1:4317` 即可查看双方消息、折叠思考过程、工具调用参数/返回以及本轮文件变更（支持按目录/`session_id`/模式筛选、实时 `2s` 刷新、一键复制 `omp -r <session_id>`）。

也可单独启动或通过环境变量控制：

```bash
npm run ui
# 或自定义端口
node ./bin/agy-omp-bridge.mjs --ui --port 4317
```

- `OMP_BRIDGE_UI_AUTOSTART=0`：关闭随 MCP 自动启动网页。
- `OMP_BRIDGE_UI_PORT=4317`：自定义网页端口。

## MCP 工具列表

| 工具 | 只读 | 说明 |
| :--- | :---: | :--- |
| `omp_discuss` | 是 | 启动或继续一轮只读对话（仅挂载 `read,grep,glob,find`），用于代码勘察、方案讨论与第二意见，绝不改文件或执行 shell 命令。 |
| `omp_execute` | 否 | 启动或继续一轮施工任务（挂载 `read,edit,write,bash,grep,glob` 与 `--auto-approve`），内置安全护栏、工作区互斥锁与增量 diff 归因，支持 `use_worktree: true`。 |
| `omp_wait` | 是 | 等待处于 `running` 状态的任务（单次最长 `1–90s`），返回最终结果或实时 `phase` / `last_tool` 心跳；若请求携带 `progressToken`，每 `15s` 发送一次 `notifications/progress`。 |
| `omp_cancel` | 否 | 终止运行中的任务及其整棵子进程树（Windows 下使用 `taskkill /PID <pid> /T /F`，非 Windows 下使用 `detached: true` + `process.kill(-pid)`），并将对应会话标记为 `interrupted`。 |
| `omp_sessions` | 是 | 列出最近与运行中的任务及 `session_id`（用户也可以直接在终端执行 `omp -r <session_id>` 接管查看）。 |

### 关键参数

- `cwd`：目标工作目录（必须已存在）。
- `message`：发送给 `omp` 的提示词；内部通过临时 UTF-8 文件 `@prompt.md` 传入，避免 Windows 命令行引号与多行中文转义问题。
- `session_id`：传入同模式的历史 `session_id` 续聊（`omp_discuss` → `omp_discuss`，`omp_execute` → `omp_execute` 审查返工）；跨模式切换会被拦截并返回 `session_mode_mismatch`。
- `thinking`：可选思考档位覆盖（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`auto`）；省略时自动沿用 `omp` 的 `default` 角色设置。
- `model`：可选模型覆盖（如 `"deepseek/deepseek-chat"`）；省略时不传 `--model`，自动跟随 `omp` `default` 角色。支持通过 `OMP_ALLOWED_MODELS` 配置逗号分隔的白名单。
- `wait_sec`：同步等待多少秒后返回 `status: "running"`（范围 `1–90`，默认 `90`）。
- `max_time`：传给 `omp --max-time` 的总超时上限（默认 `"3h"`，可通过 `OMP_BRIDGE_DEFAULT_MAX_TIME` 覆盖；支持正整数 + 可选 `s`/`m`/`h` 后缀；bridge 侧额外叠加宽限时间做硬超时强杀兜底，且另设 `OMP_BRIDGE_IDLE_TIMEOUT_MS` 静默防卡死）。
- `max_reply_chars`：限制返回给调用方的回复长度（范围 `200–12000`，默认 `4000`），完整输出保留在日志文件中。
- `use_worktree`：仅 `omp_execute` 使用；设为 `true` 时会在 `<OMP_BRIDGE_HOME>/worktrees/<job_id>` 下创建独立 detached git worktree（保留子目录）执行；同会话续聊自动复用原 worktree，完成后可按返回的 `worktree_path` 执行 `git worktree remove <path>` 清理。

## 环境变量

- `OMP_BIN`：自定义 `omp` 可执行文件路径（默认从 `PATH` 查找，Windows 下优先选择 `.exe` 并回退到 `~/.bun/bin/omp.exe`）。
- `OMP_BRIDGE_HOME`：自定义状态、日志与 worktree 存放目录（默认 `~/.omp/mcp-bridge`）。
- `OMP_ALLOWED_MODELS`：可选的逗号分隔模型白名单（不区分大小写），配置后仅允许白名单内的 `model` 覆盖。
- `OMP_BRIDGE_DEFAULT_MAX_TIME`：默认总超时上限（默认 `"3h"`，当调用方省略 `max_time` 时生效）。
- `OMP_BRIDGE_IDLE_TIMEOUT_MS`：静默无输出超时兜底毫秒数（默认 `300000` 即 5 分钟；只要持续收到 `thinking_delta` 或工具事件不会触发，设 `0` 可关闭）。
- `OMP_BRIDGE_TIMEOUT_GRACE_MS`：bridge 侧硬超时宽限毫秒数（默认 `15000`，叠加在 `max_time` 之后触发强杀兜底）。
- `OMP_BRIDGE_MAX_LOG_BYTES`：单任务日志文件体积上限字节数（默认 `20971520` 即 20MB，超出后停止落盘并写入截断提示，不影响内存 JSON 解析）。
- `OMP_BRIDGE_MAX_JOBS`：历史任务保留数量上限（默认 `200`，设 `0` 关闭数量限制）。
- `OMP_BRIDGE_RETENTION_DAYS`：历史任务及过期孤儿 worktree 保留天数（默认 `14`，设 `0` 关闭天数限制）。
- `OMP_BRIDGE_AUTO_CLEANUP`：设为 `0` 可关闭启动时及任务结束后的定期自动清理。

## 安全与设计要点

- **默认跟随 `default` 角色，支持白名单覆盖**：省略 `model` 时不传 `--model`；传入时先做格式与 `OMP_ALLOWED_MODELS` 白名单校验。通过 `--offline` 将辅助服务限制在当前激活的 provider 内。
- **不泄漏 thinking 块**：解析 `omp --mode json` 事件流时，仅提取助手消息中 `type: "text"` 的正文返回给上层；任务仍在运行时仅返回 `phase`、`last_tool` 与活动时间，不再透传原始 JSON 日志尾部（避免 `thinking_delta` 泄漏）。
- **增量 diff 归因**：`omp_execute` 启动前会记录当前脏文件/未跟踪文件快照（`status` + `size`/`sha1`），结束后仅在 `changed_files` 中汇报本轮新增、修改或删除的文件。
- **单飞互斥锁**：禁止对同一 `session_id` 并发发送请求（`session_busy`），也禁止在同一仓库并发原地执行多个 `omp_execute`（`workspace_busy`）。锁检查仅解析包含 `"running"` 状态的文件，避免全量反序列化历史任务。
- **硬超时兜底、UTF-8 解码与进程树清理**：stdout/stderr/stdin 使用 `StringDecoder("utf8")` 防止中文分片乱码；日志文件带 `error` 监听和体积上限；支持 MCP `notifications/cancelled` 取消在途请求；取消、硬超时或 MCP 退出时清理整棵子进程树（Windows 下 `taskkill /T /F`，非 Windows 下 `detached: true` + `process.kill(-pid)`）。

## 运行测试

```bash
npm test
```

## 开源协议

MIT
