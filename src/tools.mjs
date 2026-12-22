import { listJobs } from "./store.mjs";
import { getUiUrl } from "./web-ui.mjs";
import {
  startOmpJob,
  waitForJob,
  cancelJob,
  isManagedRunning,
} from "./omp-runner.mjs";

const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "auto",
];

export const TOOL_DEFINITIONS = [
  {
    name: "omp_discuss",
    description:
      "Start or continue a read-only discussion / code reconnaissance turn with the local omp CLI default role. Physically restricted to read-only built-in tools (read, grep, glob, find) with --no-tools/--no-skills. Never edits files or runs shell commands. Waits up to wait_sec (default 90s) and returns status=running with job_id, phase, and last_tool if still thinking.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd", "message"],
      properties: {
        cwd: {
          type: "string",
          description: "Target repository or working directory path.",
        },
        message: {
          type: "string",
          description: "Question, analysis prompt, or follow-up message.",
        },
        session_id: {
          type: "string",
          description: "Optional session_id from a prior omp_discuss turn to continue the same read-only discussion.",
        },
        thinking: {
          type: "string",
          enum: THINKING_LEVELS,
          description: "Optional thinking level override. Omit to use omp default role setting.",
        },
        model: {
          type: "string",
          description: "Optional model override (validated against format and OMP_ALLOWED_MODELS if configured). Omit to use omp default role.",
        },
        wait_sec: {
          type: "number",
          minimum: 1,
          maximum: 90,
          default: 90,
          description: "Max seconds to wait before returning status=running (1-90, default 90).",
        },
        max_time: {
          type: "string",
          description: "Optional wall-clock limit passed to omp --max-time. Omit by default so long-thinking models use the server default (3h, or OMP_BRIDGE_DEFAULT_MAX_TIME); never pass 5m/10m unless the user asks.",
        },
        max_reply_chars: {
          type: "number",
          minimum: 200,
          maximum: 12000,
          default: 4000,
          description: "Max reply characters returned to caller (200-12000, default 4000).",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "omp_execute",
    description:
      "Delegate a well-scoped implementation task to the local omp CLI default role with edit/write/bash access (--auto-approve) and safety guardrails. Enforces per-workspace locking (unless use_worktree=true) and reports only incremental git diff attribution. Reuse session_id only from a prior omp_execute turn (start a fresh omp_execute session after omp_discuss).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd", "message"],
      properties: {
        cwd: {
          type: "string",
          description: "Target repository or working directory path.",
        },
        message: {
          type: "string",
          description: "Concrete task specification, allowed files, verification command, or review feedback.",
        },
        session_id: {
          type: "string",
          description: "Optional session_id from a prior omp_execute turn (do NOT pass an omp_discuss session_id; omp cannot refresh tool schemas across modes).",
        },
        thinking: {
          type: "string",
          enum: THINKING_LEVELS,
          description: "Optional thinking level override. Omit to use omp default role setting.",
        },
        model: {
          type: "string",
          description: "Optional model override (validated against format and OMP_ALLOWED_MODELS if configured). Omit to use omp default role.",
        },
        use_worktree: {
          type: "boolean",
          default: false,
          description: "If true, runs inside a detached git worktree under OMP_BRIDGE_HOME/worktrees/ for isolated parallel execution.",
        },
        wait_sec: {
          type: "number",
          minimum: 1,
          maximum: 90,
          default: 90,
          description: "Max seconds to wait before returning status=running (1-90, default 90).",
        },
        max_time: {
          type: "string",
          description: "Optional wall-clock limit passed to omp --max-time. Omit by default so long-thinking models use the server default (3h, or OMP_BRIDGE_DEFAULT_MAX_TIME); never pass 5m/10m unless the user asks.",
        },
        max_reply_chars: {
          type: "number",
          minimum: 200,
          maximum: 12000,
          default: 4000,
          description: "Max reply characters returned to caller (200-12000, default 4000).",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "omp_wait",
    description:
      "Wait up to wait_sec (max 90s) for a running omp_discuss or omp_execute job and return its final result or live phase/last_tool heartbeat.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description: "The job_id returned when omp_discuss or omp_execute returned status=running.",
        },
        wait_sec: {
          type: "number",
          minimum: 1,
          maximum: 90,
          default: 90,
          description: "Max seconds to wait (1-90, default 90).",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "omp_cancel",
    description:
      "Terminate a running omp job and its entire child process tree (taskkill /T /F on Windows). Marks the session as interrupted.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description: "The job_id of the running job to cancel.",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "omp_sessions",
    description:
      "List recent and running omp bridge jobs/sessions, optionally filtered by cwd, including session_id so callers can resume or users can run `omp -r <session_id>` interactively.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        cwd: {
          type: "string",
          description: "Optional directory path filter.",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 100,
          default: 20,
          description: "Max number of jobs to return (default 20).",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

function validateOptionalThinking(thinking) {
  if (thinking === undefined || thinking === null || thinking === "") return undefined;
  if (typeof thinking !== "string" || !THINKING_LEVELS.includes(thinking)) {
    throw new Error(`Invalid thinking level: ${String(thinking)}. Expected one of: ${THINKING_LEVELS.join(", ")}`);
  }
  return thinking;
}

function asTextResult(payload, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

export async function callTool(name, args = {}, { onProgress, signal } = {}) {
  const input = args && typeof args === "object" ? args : {};

  try {
    switch (name) {
      case "omp_discuss": {
        if (signal?.aborted) {
          return asTextResult({ status: "cancelled", error: "Cancelled by client." }, false);
        }
        const job = startOmpJob({
          mode: "discuss",
          cwd: input.cwd,
          message: input.message,
          sessionId: input.session_id,
          thinking: validateOptionalThinking(input.thinking),
          model: input.model,
          useWorktree: false,
          maxTime: typeof input.max_time === "string" && input.max_time.trim() ? input.max_time.trim() : undefined,
          maxReplyChars: input.max_reply_chars,
        });
        const onAbort = () => {
          try {
            cancelJob(job.jobId);
          } catch {
            // Best effort.
          }
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await waitForJob(job.jobId, {
            waitSec: input.wait_sec ?? 90,
            onProgress,
            signal,
          });
          return asTextResult(result, result.status === "error");
        } finally {
          if (signal) signal.removeEventListener("abort", onAbort);
        }
      }

      case "omp_execute": {
        if (signal?.aborted) {
          return asTextResult({ status: "cancelled", error: "Cancelled by client." }, false);
        }
        const job = startOmpJob({
          mode: "execute",
          cwd: input.cwd,
          message: input.message,
          sessionId: input.session_id,
          thinking: validateOptionalThinking(input.thinking),
          model: input.model,
          useWorktree: Boolean(input.use_worktree),
          maxTime: typeof input.max_time === "string" && input.max_time.trim() ? input.max_time.trim() : undefined,
          maxReplyChars: input.max_reply_chars,
        });
        const onAbort = () => {
          try {
            cancelJob(job.jobId);
          } catch {
            // Best effort.
          }
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await waitForJob(job.jobId, {
            waitSec: input.wait_sec ?? 90,
            onProgress,
            signal,
          });
          return asTextResult(result, result.status === "error");
        } finally {
          if (signal) signal.removeEventListener("abort", onAbort);
        }
      }

      case "omp_wait": {
        if (typeof input.job_id !== "string" || !input.job_id.trim()) {
          throw new Error("job_id is required.");
        }
        const result = await waitForJob(input.job_id.trim(), {
          waitSec: input.wait_sec ?? 90,
          onProgress,
          signal,
        });
        return asTextResult(result, result.status === "error");
      }

      case "omp_cancel": {
        if (typeof input.job_id !== "string" || !input.job_id.trim()) {
          throw new Error("job_id is required.");
        }
        const result = cancelJob(input.job_id.trim());
        return asTextResult(result, false);
      }

      case "omp_sessions": {
        const jobs = listJobs(
          {
            cwd: typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined,
            limit: input.limit ?? 20,
          },
          isManagedRunning
        );
        const summary = jobs.map((j) => ({
          job_id: j.jobId,
          session_id: j.sessionId,
          mode: j.mode,
          status: j.status,
          phase: j.phase,
          cwd: j.effectiveCwd || j.cwd,
          use_worktree: Boolean(j.useWorktree),
          model: j.model || null,
          provider: j.provider || null,
          started_at: j.startedAt,
          ended_at: j.endedAt || null,
          elapsed_sec: j.elapsedSec ?? null,
          interrupted: Boolean(j.interrupted),
          resume_hint: `omp -r ${j.sessionId}`,
        }));
        const webUiUrl = getUiUrl();
        return asTextResult(
          {
            count: summary.length,
            ...(webUiUrl ? { web_ui_url: webUiUrl } : {}),
            jobs: summary,
          },
          false
        );
      }

      default:
        return asTextResult({ error: `Unknown tool: ${String(name)}` }, true);
    }
  } catch (err) {
    return asTextResult(
      {
        error: err?.message || String(err),
        code: err?.code || "tool_error",
        ...(err?.jobId ? { job_id: err.jobId } : {}),
      },
      true
    );
  }
}
