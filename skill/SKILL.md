---
name: agy-omp-bridge
description: >-
  Collaborate with the local omp CLI default model via the agy-omp-bridge MCP server
  alongside Antigravity Orchestrator (Neon + Helium). Use when delegating read-only
  code reconnaissance, second-opinion plan discussions, or well-scoped implementation
  tasks to local omp, or when continuing/reviewing an existing omp session.
---

# agy-omp-bridge Collaboration Guide

Use the `agy-omp-bridge` MCP tools to pair Antigravity **Orchestrator** (**Neon** planner/reviewer + **Helium** internal executor) with the user's local **`omp` `default` role** (omit `model` by default so `omp` uses whatever `default` points to; only pass an allowed explicit `model` override when the user or task specifically calls for routing to another model such as DeepSeek).

## 1. Role Split

- **Neon (Planner / Reviewer)**: Architecture, risk decisions, concrete task specs, reviewing `changed_files` / `git diff`, deciding when to iterate vs. escalate.
- **Helium (Internal Executor)**: Routine in-IDE edits, browser/UI checks, integrating results, taking over when an `omp` task stalls or fails review twice.
- **`omp` (`default` role)**:
  - `omp_discuss` (**read-only**): Cheap reconnaissance across files, gathering context, challenging assumptions, or getting a second opinion before Neon locks the plan.
  - `omp_execute` (**read/write + bash**): Well-scoped, self-contained edits (boilerplate, unit tests, targeted refactors, mechanical migrations, fixing concrete lint/build errors).

## 2. Multi-Turn Protocol (Keep Modes Separate)

1. **Recon / Align (`omp_discuss`)**: Start a read-only turn to inspect the codebase or review a draft plan. Reuse that `omp_discuss` `session_id` for follow-up discussion rounds until the plan is locked.
2. **Execute (`omp_execute`)**: Start a **fresh** `omp_execute` session (do **not** pass an `omp_discuss` `session_id` — `omp` cannot refresh function-calling tool schemas across modes) and paste the locked spec:
   - Goal and exact scope
   - Allowed files to modify and off-limits areas
   - Single-shot verification command (tests/build/lint; never watch servers)
   - Leave `thinking` unset unless the task genuinely needs an override.
3. **Review & Iterate**: Always inspect `changed_files`, `untracked_files`, `diff_stat`, and actual `git diff` / tests before accepting changes. Send concrete review fixes back to the **same `omp_execute` `session_id`** (at most **2 fix rounds**). If it still fails after 2 rounds, escalate to Helium/Neon.
4. **Handoff**: Mention the `session_id` (`omp -r <session_id>`) when summarizing so the user can inspect or take over interactively in PowerShell/terminal anytime.

## 3. Long-Running & Waiting Rules

- **Omit `max_time` by default** (server defaults to `3h` with a `5m` idle watchdog for long-thinking models such as `thinking: max`). Never pass `5m` or `10m` unless the user explicitly asks.
- Both `omp_discuss` and `omp_execute` wait up to `wait_sec` (default `90s`, max `90s`) and return `status: "running"` with `job_id`, `phase`, `last_tool`, and `last_activity_sec_ago` when the worker is still thinking/running.
- If `status === "running"`, check `last_activity_sec_ago`: while the worker shows active progress (`last_activity_sec_ago < 180` with advancing `thinking`/`phase`/`last_tool`), keep calling `omp_wait(job_id, wait_sec=90)` until completion (do not stop early after a few waits). If stalled (`last_activity_sec_ago >= 180`) or clearly stuck in a tool loop, stop polling and report `job_id`, `session_id`, `elapsed_sec`, `phase`, `last_tool`, and `log_path` to the user (or use `omp_cancel(job_id)`).
- If a prior turn on a session was cancelled/interrupted and resuming fails, start a new session with a short recap (or tell the user they can recover with `omp --restore`).

## 4. Concurrency & Safety Rules

- **Do not edit files in the same repository while `omp_execute` is running** unless it was launched with `use_worktree: true`.
- Prefer `use_worktree: true` for parallel or risky edits. Resuming a `use_worktree: true` `omp_execute` session automatically reuses the same worktree (do not pass `use_worktree: true` when resuming an in-place session); review/apply changes from the reported `worktree_path`, then remind the user to clean it up with `git worktree remove <worktree_path>`.
- Never ask `omp_execute` to run `git push`, `git reset --hard`, modify files outside `cwd`, or start long-running dev/watch servers.
