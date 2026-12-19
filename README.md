# agy-omp-bridge

Zero-dependency Node.js MCP server that bridges **Antigravity** (e.g. Orchestrator pairing Neon + Helium) with your local **`omp` CLI `default` role** for multi-turn plan discussions and delegated coding tasks.

It never hardcodes a model name (`--model` is never passed), so whatever model you configure as `default` in `omp` is used automatically.

## Architecture

| Role | Where it runs | Responsibility |
| :--- | :--- | :--- |
| **Planner / Reviewer** | Antigravity (e.g. Neon) | Plans, reviews incremental `git diff`, directs follow-up turns |
| **Internal Executor** | Antigravity (e.g. Helium) | Local IDE work, tests, UI checks, fallback after 2 failed review rounds |
| **External Worker** | Local `omp` CLI (`default` role) | Read-only reconnaissance/discussion (`omp_discuss`) and scoped execution (`omp_execute`) |

All `omp` invocations run in isolated headless mode (`--mode json --no-rules --no-lsp --no-extensions --no-title --offline`) with `stdin` set to `ignore` (so `omp -p` never hangs waiting for EOF), `stdout`/`stderr` fully captured to per-job log files (never polluting MCP stdio), and atomic per-job state persistence under `~/.omp/mcp-bridge/`.

## Prerequisites

- **Node.js** `>= 20`
- **omp CLI** installed and authenticated (configured with your desired `default` model)
- **git** (optional, required for incremental diff attribution and `use_worktree: true`)

## Setup

### 1. Register MCP server

Add `omp-bridge` to your Antigravity `mcp_config.json` (typically `~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "omp-bridge": {
      "command": "node",
      "args": [
        "/absolute/path/to/agy-omp-bridge/bin/agy-omp-bridge.mjs"
      ],
      "type": "stdio"
    }
  }
}
```

On Windows, use forward slashes in `args` (e.g. `"E:/www/agy-omp-bridge/bin/agy-omp-bridge.mjs"`).

### 2. Install companion Skill (optional, recommended)

Copy `skill/SKILL.md` to `~/.gemini/config/skills/omp-bridge/SKILL.md` so Antigravity knows when to use `omp_discuss` vs `omp_execute`, how to reuse `session_id`, and how to avoid polling loops or concurrent edits.

## MCP Tools

| Tool | Read-Only | Purpose |
| :--- | :---: | :--- |
| `omp_discuss` | Yes | Start or resume a read-only turn (`read,grep,glob,find` only) for code recon or plan critique. |
| `omp_execute` | No | Start or resume a coding turn (`read,edit,write,bash,grep,glob`, `--auto-approve`) with guardrails, workspace lock, and incremental diff attribution. Supports `use_worktree: true`. |
| `omp_wait` | Yes | Wait up to `wait_sec` (1–90s) for a `running` job, returning final result or heartbeat/log tail. Emits `notifications/progress` every 15s when `progressToken` is provided. |
| `omp_cancel` | No | Kill a running job's full process tree (`taskkill /PID <pid> /T /F` on Windows) and mark the session interrupted. |
| `omp_sessions` | Yes | List recent/active bridge jobs and `session_id`s (users can also run `omp -r <session_id>` interactively). |

### Key Parameters

- `cwd`: Target working directory (must exist).
- `message`: Prompt sent to `omp` via temporary UTF-8 `@prompt.md` file (safe for multiline text and Unicode on Windows).
- `session_id`: Reuse to continue a conversation across `omp_discuss` → `omp_execute` → review-fix turns.
- `thinking`: Optional override (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto`). Omit to inherit `omp`'s `default` role setting.
- `wait_sec`: Max seconds to wait synchronously before returning `status: "running"` (1–90, default `60`).
- `max_time`: Hard wall-clock limit passed to `omp --max-time` for `omp_execute` (default `"10m"`).
- `max_reply_chars`: Truncates returned assistant reply (200–12000, default `4000`) while keeping full output on disk.
- `use_worktree`: For `omp_execute`, runs inside a detached git worktree under `<OMP_BRIDGE_HOME>/worktrees/<job_id>`.

## Environment Variables

- `OMP_BIN`: Override path to the `omp` executable (defaults to `omp` on `PATH`, with Windows fallback to `~/.bun/bin/omp.exe`).
- `OMP_BRIDGE_HOME`: Override state/log/worktree directory (defaults to `~/.omp/mcp-bridge`).

## Safety & Design Notes

- **No model lock-in**: `--model` is never passed; `--offline` keeps auxiliary services inside your active default provider.
- **No thinking leakage**: Only `type: "text"` blocks from `omp --mode json` assistant messages are returned to the caller.
- **Incremental diff attribution**: Before `omp_execute` starts, dirty/untracked files are snapshotted (`status` + `size`/`sha1`). On completion, only files created, modified, or removed during the run are reported in `changed_files`.
- **Single-flight locking**: Rejects concurrent turns on the same `session_id` (`session_busy`) and concurrent in-place `omp_execute` runs on the same repository (`workspace_busy`).
- **Process-tree cleanup**: On cancellation or MCP server shutdown, spawned process trees are terminated cleanly so Windows child processes are not orphaned.

## Tests

```bash
npm test
```

## License

MIT
