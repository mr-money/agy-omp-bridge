import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  ensureDirs,
  jobPaths,
  saveJob,
  loadJob,
  findActiveJobForSession,
  findActiveExecuteJobForCwd,
  findLastJobForSession,
  cleanupOldJobs,
} from "./store.mjs";
import {
  resolveCwd,
  getGitRoot,
  captureGitSnapshot,
  computeIncrementalDiff,
  createWorktree,
  removeWorktree,
} from "./workspace.mjs";
import { createParserState, parseOmpJsonLine } from "./log-parser.mjs";

export { createParserState, parseOmpJsonLine };

export const DISCUSS_SYSTEM_PROMPT = [
  "You are in read-only discussion and code reconnaissance mode.",
  "Do NOT attempt to edit files, write files, or run shell commands.",
  "Keep your final reply concise and structured with these headings:",
  "## Summary",
  "## Key Findings / Files",
  "## Recommendation / Risks",
  "## Questions (if any)",
].join("\n");

export const EXECUTE_SYSTEM_PROMPT = [
  "You are in task execution mode delegated by an orchestrator.",
  "Work strictly inside the target working directory.",
  "NEVER run git push, git reset --hard, destructive commands outside task scope, or long-running/watch servers (use single-shot test/build commands only).",
  "End your final reply with a concise structured summary using these headings:",
  "## Summary",
  "## Files Changed",
  "## Verification",
  "## Open Issues",
].join("\n");

const DEFAULT_MAX_REPLY_CHARS = 4000;
const DEFAULT_MAX_TIME = "3h";
const DEFAULT_WAIT_SEC = 90;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const PROGRESS_INTERVAL_MS = 15_000;
const DISK_POLL_INTERVAL_MS = 1_000;
const DEFAULT_TIMEOUT_GRACE_MS = 15_000;
const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_SET_TIMEOUT_MS = 2_147_483_647;
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{3,127}$/;
const MAX_TIME_RE = /^(\d+)([smh]?)$/;
const MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,127}$/;

let lastCleanupMs = 0;
let cleanupTimer = null;

export function scheduleCleanup({ delayMs = 0 } = {}) {
  if (process.env.OMP_BRIDGE_AUTO_CLEANUP === "0") return;
  const now = Date.now();
  if (cleanupTimer || now - lastCleanupMs < CLEANUP_INTERVAL_MS) return;
  lastCleanupMs = now;
  const run = () => {
    cleanupTimer = null;
    try {
      cleanupOldJobs({ isManagedRunning, removeWorktreeFn: removeWorktree });
    } catch {
      // Best-effort background cleanup.
    }
  };
  cleanupTimer = delayMs > 0 ? setTimeout(run, delayMs) : setImmediate(run);
  cleanupTimer.unref?.();
}

function validateSessionId(sessionId) {
  const trimmed = sessionId.trim();
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid session_id: ${trimmed}. Must match ${SESSION_ID_RE} (no leading dash).`
    );
  }
  return trimmed;
}

function getDefaultMaxTime() {
  const raw = process.env.OMP_BRIDGE_DEFAULT_MAX_TIME;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_MAX_TIME;
  const trimmed = raw.trim();
  const match = MAX_TIME_RE.exec(trimmed);
  if (!match || Number(match[1]) <= 0) return DEFAULT_MAX_TIME;
  return trimmed;
}

function getIdleTimeoutMs() {
  const raw = process.env.OMP_BRIDGE_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_IDLE_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.floor(n);
}

function validateMaxTime(maxTime) {
  if (maxTime === undefined || maxTime === null || maxTime === "") return getDefaultMaxTime();
  if (typeof maxTime !== "string") {
    throw new Error(`Invalid max_time: ${String(maxTime)}. Expected e.g. "600", "30m", "3h".`);
  }
  const trimmed = maxTime.trim();
  const match = MAX_TIME_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid max_time: ${trimmed}. Expected digits with optional s/m/h suffix.`);
  }
  if (Number(match[1]) <= 0) {
    throw new Error(`Invalid max_time: ${trimmed}. Duration must be greater than zero.`);
  }
  return trimmed;
}

export function parseMaxTimeMs(maxTime) {
  const validated = validateMaxTime(maxTime);
  const match = MAX_TIME_RE.exec(validated);
  const value = Number(match[1]);
  const unit = match[2] || "s";
  const mult = unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1_000;
  return value * mult;
}

function getTimeoutGraceMs() {
  const raw = process.env.OMP_BRIDGE_TIMEOUT_GRACE_MS;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_TIMEOUT_GRACE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_TIMEOUT_GRACE_MS;
  return Math.floor(n);
}

function getMaxLogBytes() {
  const raw = process.env.OMP_BRIDGE_MAX_LOG_BYTES;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_MAX_LOG_BYTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_LOG_BYTES;
  return Math.floor(n);
}

export function validateOptionalModel(model) {
  if (model === undefined || model === null) return undefined;
  if (typeof model !== "string") {
    const err = new Error(`Invalid model: ${String(model)}. Expected a non-empty string.`);
    err.code = "invalid_model";
    throw err;
  }
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  if (!MODEL_ID_RE.test(trimmed)) {
    const err = new Error(
      `Invalid model: ${trimmed}. Must match ${MODEL_ID_RE} (no leading dash or whitespace).`
    );
    err.code = "invalid_model";
    throw err;
  }
  const allowRaw = process.env.OMP_ALLOWED_MODELS;
  if (allowRaw && allowRaw.trim()) {
    const allowed = allowRaw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (allowed.length > 0 && !allowed.includes(trimmed.toLowerCase())) {
      const err = new Error(
        `Model "${trimmed}" is not allowed by OMP_ALLOWED_MODELS (${allowed.join(", ")}).`
      );
      err.code = "model_not_allowed";
      throw err;
    }
  }
  return trimmed;
}

function resolveSpawnSpec(ompBin, args) {
  if (/\.(?:mjs|cjs|js)$/i.test(ompBin)) {
    return { command: process.execPath, args: [ompBin, ...args] };
  }
  return { command: ompBin, args };
}

const activeJobs = new Map();

let cachedOmpBin = null;

export function resolveOmpBin() {
  if (process.env.OMP_BIN) return process.env.OMP_BIN;
  if (cachedOmpBin) return cachedOmpBin;

  if (process.platform === "win32") {
    const whereRes = spawnSync("where.exe", ["omp"], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (whereRes.status === 0 && whereRes.stdout) {
      const candidates = whereRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      // Prefer real executables (.exe) over shims (.cmd/.bat) because Node
      // rejects spawning .cmd/.bat without shell: true (EINVAL).
      const exeCandidate = candidates.find((c) => c.toLowerCase().endsWith(".exe"));
      if (exeCandidate) {
        cachedOmpBin = exeCandidate;
        return cachedOmpBin;
      }
      const nonShim = candidates.find(
        (c) => !c.toLowerCase().endsWith(".cmd") && !c.toLowerCase().endsWith(".bat")
      );
      if (nonShim) {
        cachedOmpBin = nonShim;
        return cachedOmpBin;
      }
    }
    const bunCandidate = path.join(os.homedir(), ".bun", "bin", "omp.exe");
    if (fs.existsSync(bunCandidate)) {
      cachedOmpBin = bunCandidate;
      return cachedOmpBin;
    }
  }
  cachedOmpBin = "omp";
  return cachedOmpBin;
}

function signalUnixProcess(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function killProcessTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // Process may have already exited.
    }
    return;
  }
  if (!signalUnixProcess(pid, "SIGTERM")) return;
  setTimeout(() => {
    signalUnixProcess(pid, "SIGKILL");
  }, 500).unref();
}

export function buildOmpArgs({
  mode,
  effectiveCwd,
  sessionId,
  isResume,
  thinking,
  model,
  maxTime,
  promptPath,
}) {
  // Omit --model by default so omp uses the user's configured default role.
  const args = [
    "-p",
    "--cwd",
    effectiveCwd,
    "--mode",
    "json",
    "--no-rules",
    "--no-lsp",
    "--no-extensions",
    "--no-skills",
    "--no-tools",
    "--no-title",
    "--offline",
    "--max-time",
    maxTime || getDefaultMaxTime(),
  ];

  if (model) {
    args.push("--model", model);
  }

  if (isResume) {
    args.push("-r", sessionId);
  } else {
    args.push("--session-id", sessionId);
  }

  if (thinking) {
    args.push("--thinking", thinking);
  }

  if (mode === "discuss") {
    args.push("--tools", "read,grep,glob,find", "--append-system-prompt", DISCUSS_SYSTEM_PROMPT);
  } else {
    args.push(
      "--no-pty",
      "--tools",
      "read,edit,write,bash,grep,glob",
      "--auto-approve",
      "--append-system-prompt",
      EXECUTE_SYSTEM_PROMPT
    );
  }

  args.push(`@${promptPath}`, "Follow the instructions in the attached file.");
  return args;
}

function truncateText(text, maxChars, logPath) {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n...(truncated to ${maxChars} chars; full log: ${logPath})`;
}

export function isManagedRunning(jobId) {
  return activeJobs.has(jobId);
}

function formatRunningResponse(job, runtimeState) {
  const startedMs = job.startedAt ? Date.parse(job.startedAt) : Date.now();
  const lastActivityMs = runtimeState?.lastActivityAt
    ? runtimeState.lastActivityAt
    : job.lastActivityAt
      ? Date.parse(job.lastActivityAt)
      : startedMs;
  const now = Date.now();
  return {
    status: "running",
    job_id: job.jobId,
    session_id: runtimeState?.sessionId || job.sessionId,
    mode: job.mode,
    cwd: job.effectiveCwd || job.cwd,
    model: runtimeState?.model || job.model || null,
    provider: runtimeState?.provider || job.provider || null,
    phase: runtimeState?.phase || job.phase || "running",
    last_tool: runtimeState?.lastTool || job.lastTool || null,
    tools_used: runtimeState?.toolsUsed || job.toolsUsed || [],
    elapsed_sec: Math.max(0, Math.round((now - startedMs) / 1000)),
    last_activity_sec_ago: Math.max(0, Math.round((now - lastActivityMs) / 1000)),
    log_path: job.logPath,
  };
}

function formatFinalResponse(job) {
  const res = {
    status: job.status,
    job_id: job.jobId,
    session_id: job.sessionId,
    mode: job.mode,
    cwd: job.effectiveCwd || job.cwd,
    model: job.model || null,
    provider: job.provider || null,
    stop_reason: job.stopReason || null,
    exit_code: job.exitCode ?? null,
    elapsed_sec: job.elapsedSec ?? null,
    tools_used: job.toolsUsed || [],
    reply: job.reply || "",
    log_path: job.logPath,
  };
  if (job.mode === "execute") {
    const isGitRepo = job.isGitRepo ?? Boolean(job.gitRoot);
    res.use_worktree = Boolean(job.useWorktree);
    if (job.useWorktree && job.worktreePath) {
      res.worktree_path = job.worktreePath;
    }
    res.is_git_repo = isGitRepo;
    res.changed_files = job.changedFiles || [];
    res.untracked_files = job.untrackedFiles || [];
    res.diff_stat = job.diffStat || "";
    if (!isGitRepo) {
      res.diff_note = "Target cwd is not a git repository; incremental diff attribution is unavailable.";
    }
  }
  if (job.logTruncated) {
    res.log_truncated = true;
  }
  if (job.error) {
    res.error = job.error;
  }
  if (job.sessionInterruptedHint) {
    res.session_interrupted_hint = job.sessionInterruptedHint;
  }
  return res;
}

export function startOmpJob({
  mode,
  cwd,
  message,
  sessionId,
  thinking,
  model,
  useWorktree = false,
  maxTime,
  maxReplyChars = DEFAULT_MAX_REPLY_CHARS,
}) {
  if (mode !== "discuss" && mode !== "execute") {
    throw new Error(`Invalid mode: ${String(mode)}`);
  }
  if (typeof message !== "string" || !message.trim()) {
    throw new Error("message must be a non-empty string.");
  }

  const resolvedCwd = resolveCwd(cwd);
  const baseGitRoot = getGitRoot(resolvedCwd);
  const validatedMaxTime = validateMaxTime(maxTime);
  const validatedModel = validateOptionalModel(model);
  const isResume = Boolean(sessionId && String(sessionId).trim());
  const normalizedSessionId = isResume
    ? validateSessionId(String(sessionId))
    : crypto.randomUUID().toLowerCase();

  if (isResume) {
    const busySessionJob = findActiveJobForSession(normalizedSessionId, isManagedRunning);
    if (busySessionJob) {
      const err = new Error(
        `Session ${normalizedSessionId} already has a running job (${busySessionJob.jobId}). Wait or cancel it first.`
      );
      err.code = "session_busy";
      err.jobId = busySessionJob.jobId;
      throw err;
    }
  }

  const priorJobForSession = isResume
    ? findLastJobForSession(normalizedSessionId, isManagedRunning)
    : null;
  if (priorJobForSession && priorJobForSession.mode !== mode) {
    const err = new Error(
      `Cannot resume session ${normalizedSessionId} across modes (${priorJobForSession.mode} -> ${mode}) because omp does not refresh function-calling tool schemas mid-session. Start a new omp_${mode} session and include the agreed summary/spec.`
    );
    err.code = "session_mode_mismatch";
    throw err;
  }

  let effectiveCwd = resolvedCwd;
  let gitRoot = baseGitRoot;
  let worktreePath = null;
  let effectiveUseWorktree = Boolean(mode === "execute" && useWorktree);
  let reusedWorktree = false;

  if (isResume && priorJobForSession && mode === "execute") {
    if (priorJobForSession.useWorktree) {
      const priorCwd = priorJobForSession.effectiveCwd;
      if (!priorCwd || !fs.existsSync(priorCwd)) {
        const err = new Error(
          `Worktree for session ${normalizedSessionId} no longer exists (${priorCwd || "unknown"}). Start a new omp_execute session.`
        );
        err.code = "worktree_missing";
        throw err;
      }
      effectiveCwd = priorCwd;
      worktreePath = priorJobForSession.worktreePath || getGitRoot(effectiveCwd);
      gitRoot = priorJobForSession.gitRoot || baseGitRoot;
      effectiveUseWorktree = true;
      reusedWorktree = true;
    } else if (useWorktree) {
      const err = new Error(
        `Cannot enable use_worktree when resuming an in-place session (${normalizedSessionId}). Start a new omp_execute session with use_worktree: true.`
      );
      err.code = "worktree_mode_mismatch";
      throw err;
    }
  }

  if (mode === "execute" && !effectiveUseWorktree) {
    const busyWorkspaceJob = findActiveExecuteJobForCwd(
      resolvedCwd,
      baseGitRoot,
      isManagedRunning
    );
    if (busyWorkspaceJob) {
      const err = new Error(
        `Workspace already has a running omp_execute job (${busyWorkspaceJob.jobId}). Wait, cancel, or use use_worktree: true.`
      );
      err.code = "workspace_busy";
      err.jobId = busyWorkspaceJob.jobId;
      throw err;
    }
  }

  const priorInterrupted = Boolean(
    priorJobForSession &&
      (priorJobForSession.status === "cancelled" || priorJobForSession.interrupted)
  );

  ensureDirs();
  const jobId = `omp-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const paths = jobPaths(jobId);

  let createdWorktree = false;
  if (mode === "execute" && effectiveUseWorktree && !reusedWorktree) {
    const wt = createWorktree(resolvedCwd, jobId);
    gitRoot = wt.gitRoot;
    worktreePath = wt.worktreePath;
    effectiveCwd = wt.worktreeCwd;
    createdWorktree = true;
  }

  const preSnapshot = mode === "execute" ? captureGitSnapshot(effectiveCwd) : null;
  fs.writeFileSync(paths.prompt, message, "utf8");

  const ompBin = resolveOmpBin();
  const args = buildOmpArgs({
    mode,
    effectiveCwd,
    sessionId: normalizedSessionId,
    isResume,
    thinking,
    model: validatedModel,
    maxTime: validatedMaxTime,
    promptPath: paths.prompt,
  });

  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const state = createParserState(normalizedSessionId);
  const maxLogBytes = getMaxLogBytes();
  let logBytesWritten = 0;
  let logTruncated = false;
  let logStreamErrored = false;
  const logStream = fs.createWriteStream(paths.log, { flags: "a", encoding: "utf8" });
  logStream.on("error", () => {
    logStreamErrored = true;
  });

  const spawnSpec = resolveSpawnSpec(ompBin, args);
  let child;
  try {
    child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: effectiveCwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
  } catch (err) {
    if (!logStream.destroyed && !logStream.writableEnded) {
      logStream.end();
    }
    if (createdWorktree) {
      removeWorktree(baseGitRoot, worktreePath);
    }
    throw new Error(`Failed to spawn omp (${ompBin}): ${err.message}`);
  }

  const job = {
    jobId,
    sessionId: normalizedSessionId,
    mode,
    cwd: resolvedCwd,
    effectiveCwd,
    gitRoot,
    worktreePath,
    useWorktree: effectiveUseWorktree,
    isGitRepo: Boolean(gitRoot),
    status: "running",
    phase: "starting",
    pid: child.pid || null,
    model: validatedModel || null,
    provider: null,
    toolsUsed: [],
    lastTool: null,
    startedAt,
    lastActivityAt: startedAt,
    endedAt: null,
    elapsedSec: null,
    exitCode: null,
    stopReason: null,
    reply: "",
    changedFiles: [],
    untrackedFiles: [],
    diffStat: "",
    error: null,
    interrupted: false,
    sessionInterruptedHint: null,
    logTruncated: false,
    logPath: paths.log,
    promptPath: paths.prompt,
  };
  saveJob(job);

  const stderrChunks = [];
  let stderrBytes = 0;
  let stdoutLineBuf = "";
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let settled = false;
  let lastPersistMs = Date.now();

  const record = {
    job,
    child,
    state,
    logStream,
    cancelled: false,
    timedOut: false,
    hardTimeoutTimer: null,
    idleTimer: null,
    promise: null,
  };
  activeJobs.set(jobId, record);

  const hardTimeoutMs = Math.min(
    MAX_SET_TIMEOUT_MS,
    parseMaxTimeMs(validatedMaxTime) + getTimeoutGraceMs()
  );
  record.hardTimeoutTimer = setTimeout(() => {
    if (settled || record.cancelled) return;
    record.timedOut = true;
    job.interrupted = true;
    job.error = `Timed out after ${validatedMaxTime} (bridge hard timeout fallback).`;
    killProcessTree(child.pid);
  }, hardTimeoutMs);
  record.hardTimeoutTimer.unref?.();

  const idleTimeoutMs = getIdleTimeoutMs();
  if (idleTimeoutMs > 0) {
    const checkIntervalMs = Math.min(15_000, Math.max(1_000, Math.floor(idleTimeoutMs / 4)));
    record.idleTimer = setInterval(() => {
      if (settled || record.cancelled || record.timedOut) return;
      if (Date.now() - state.lastActivityAt >= idleTimeoutMs) {
        record.timedOut = true;
        job.interrupted = true;
        job.error = `Idle timeout after ${Math.round(idleTimeoutMs / 1000)}s with no output from omp.`;
        killProcessTree(child.pid);
      }
    }, checkIntervalMs);
    record.idleTimer.unref?.();
  }

  const writeLogChunk = (chunk) => {
    if (logStreamErrored || logTruncated || logStream.destroyed || logStream.writableEnded) {
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    const remaining = maxLogBytes - logBytesWritten;
    if (remaining <= 0) {
      logTruncated = true;
      job.logTruncated = true;
      try {
        logStream.write(
          `\n[agy-omp-bridge] Log truncated after reaching ${maxLogBytes} bytes limit.\n`
        );
      } catch {
        logStreamErrored = true;
      }
      return;
    }
    try {
      if (buf.length <= remaining) {
        logStream.write(buf);
        logBytesWritten += buf.length;
      } else {
        logStream.write(buf.subarray(0, remaining));
        logBytesWritten = maxLogBytes;
        logTruncated = true;
        job.logTruncated = true;
        logStream.write(
          `\n[agy-omp-bridge] Log truncated after reaching ${maxLogBytes} bytes limit.\n`
        );
      }
    } catch {
      logStreamErrored = true;
    }
  };

  const persistProgress = () => {
    const now = Date.now();
    if (now - lastPersistMs < 2000) return;
    lastPersistMs = now;
    job.sessionId = state.sessionId || job.sessionId;
    job.model = state.model || job.model;
    job.provider = state.provider || job.provider;
    job.phase = state.phase;
    job.toolsUsed = [...state.toolsUsed];
    job.lastTool = state.lastTool || job.lastTool;
    job.lastActivityAt = new Date(state.lastActivityAt).toISOString();
    try {
      saveJob(job);
    } catch {
      // Ignore transient progress write errors.
    }
  };

  child.stdout.on("data", (chunk) => {
    writeLogChunk(chunk);
    stdoutLineBuf += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
    let nl;
    while ((nl = stdoutLineBuf.indexOf("\n")) !== -1) {
      const line = stdoutLineBuf.slice(0, nl);
      stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
      parseOmpJsonLine(line, state);
    }
    persistProgress();
  });

  child.stderr.on("data", (chunk) => {
    writeLogChunk(chunk);
    state.lastActivityAt = Date.now();
    if (stderrBytes < 4000) {
      const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      if (text) {
        stderrChunks.push(text);
        stderrBytes += text.length;
      }
    }
    persistProgress();
  });

  record.promise = new Promise((resolve) => {
    const finalize = (exitCode, spawnErr) => {
      if (settled) return;
      settled = true;

      if (record.hardTimeoutTimer) {
        clearTimeout(record.hardTimeoutTimer);
        record.hardTimeoutTimer = null;
      }
      if (record.idleTimer) {
        clearInterval(record.idleTimer);
        record.idleTimer = null;
      }

      stdoutLineBuf += stdoutDecoder.end();
      if (stdoutLineBuf.trim()) {
        for (const remLine of stdoutLineBuf.split("\n")) {
          if (remLine.trim()) parseOmpJsonLine(remLine, state);
        }
        stdoutLineBuf = "";
      }
      const tailErr = stderrDecoder.end();
      if (tailErr && stderrBytes < 4000) {
        stderrChunks.push(tailErr);
        stderrBytes += tailErr.length;
      }

      try {
        if (!logStream.destroyed && !logStream.writableEnded) {
          logStream.end();
        }
      } catch {
        // Ignore close errors.
      }
      activeJobs.delete(jobId);

      const endMs = Date.now();
      job.sessionId = state.sessionId || job.sessionId;
      job.model = state.model || job.model;
      job.provider = state.provider || job.provider;
      job.toolsUsed = [...state.toolsUsed];
      job.lastTool = state.lastTool || job.lastTool;
      job.stopReason = state.stopReason;
      job.exitCode = exitCode ?? null;
      job.endedAt = new Date(endMs).toISOString();
      job.lastActivityAt = new Date(state.lastActivityAt).toISOString();
      job.elapsedSec = Math.max(0, Math.round((endMs - startedMs) / 1000));
      job.logTruncated = logTruncated;

      const replyCap =
        Number.isFinite(maxReplyChars) && maxReplyChars > 0
          ? Math.min(Math.floor(maxReplyChars), 12000)
          : DEFAULT_MAX_REPLY_CHARS;
      job.reply = truncateText(state.lastAssistantText, replyCap, paths.log);

      const stderrText = stderrChunks.join("").trim();

      if (record.cancelled) {
        job.status = "cancelled";
        job.phase = "cancelled";
        job.interrupted = true;
        job.error = job.error || "Cancelled by caller.";
      } else if (record.timedOut) {
        job.status = "error";
        job.phase = "timeout";
        job.interrupted = true;
        job.error =
          job.error || `Timed out after ${validatedMaxTime} (bridge hard timeout fallback).`;
        if (priorInterrupted) {
          job.sessionInterruptedHint =
            "Previous turn on this session was cancelled/interrupted. If resuming fails, start a new session with a concise recap (or recover interactively with `omp --restore`).";
        }
      } else if (spawnErr) {
        job.status = "error";
        job.phase = "error";
        job.error = spawnErr.message;
      } else if (exitCode !== 0 || state.stopReason === "error" || state.stopReason === "aborted") {
        job.status = "error";
        job.phase = "error";
        job.error =
          state.errorMessage ||
          stderrText.slice(0, 800) ||
          (state.stopReason === "aborted"
            ? "omp stopped with stopReason=aborted (likely hit --max-time)."
            : `omp exited with code ${exitCode}`);
        if (priorInterrupted) {
          job.sessionInterruptedHint =
            "Previous turn on this session was cancelled/interrupted. If resuming fails, start a new session with a concise recap (or recover interactively with `omp --restore`).";
        }
      } else {
        job.status = "done";
        job.phase = "done";
      }

      if (mode === "execute") {
        try {
          const diff = computeIncrementalDiff(effectiveCwd, preSnapshot);
          job.isGitRepo = diff.isGitRepo;
          job.changedFiles = diff.changedFiles;
          job.untrackedFiles = diff.untrackedFiles;
          job.diffStat = diff.diffStat;
        } catch (diffErr) {
          job.diffStat = `(diff computation failed: ${diffErr.message})`;
        }
      }

      try {
        saveJob(job);
      } catch {
        // Ignore save error on shutdown.
      }
      resolve(job);

      scheduleCleanup({ delayMs: 0 });
    };

    child.on("error", (err) => finalize(null, err));
    child.on("close", (code) => finalize(code, null));
  });

  return job;
}

export async function waitForJob(jobId, { waitSec = DEFAULT_WAIT_SEC, onProgress, signal } = {}) {
  const clampedWaitSec = Number.isFinite(waitSec)
    ? Math.max(1, Math.min(90, Math.floor(waitSec)))
    : DEFAULT_WAIT_SEC;
  const deadlineMs = Date.now() + clampedWaitSec * 1000;

  if (signal?.aborted) {
    const activeNow = activeJobs.get(jobId);
    if (activeNow) {
      return formatRunningResponse(activeNow.job, activeNow.state);
    }
    const jobNow = loadJob(jobId, isManagedRunning);
    if (!jobNow) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    return jobNow.status === "running"
      ? formatRunningResponse(jobNow, null)
      : formatFinalResponse(jobNow);
  }

  const active = activeJobs.get(jobId);
  if (active) {
    let progressTimer = null;
    if (typeof onProgress === "function") {
      progressTimer = setInterval(() => {
        if (signal?.aborted) return;
        const startedMs = Date.parse(active.job.startedAt);
        const now = Date.now();
        onProgress({
          progress: Math.max(0, Math.round((now - startedMs) / 1000)),
          message: `omp ${active.job.mode} running (${active.state.phase}, last activity ${Math.max(0, Math.round((now - active.state.lastActivityAt) / 1000))}s ago)`,
        });
      }, PROGRESS_INTERVAL_MS);
      progressTimer.unref?.();
    }

    let timeoutTimer = null;
    let onAbort = null;
    try {
      const racers = [
        active.promise.then((job) => ({ finished: true, job })),
        new Promise((resolve) => {
          timeoutTimer = setTimeout(() => resolve({ finished: false }), clampedWaitSec * 1000);
        }),
      ];
      if (signal) {
        racers.push(
          new Promise((resolve) => {
            onAbort = () => resolve({ finished: false, aborted: true });
            signal.addEventListener("abort", onAbort, { once: true });
          })
        );
      }
      const result = await Promise.race(racers);
      if (result.finished) {
        return formatFinalResponse(result.job);
      }
      return formatRunningResponse(active.job, active.state);
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  let job = loadJob(jobId, isManagedRunning);
  if (!job) {
    throw new Error(`Unknown job_id: ${jobId}`);
  }
  if (job.status !== "running") {
    return formatFinalResponse(job);
  }

  let lastProgressMs = Date.now();
  while (Date.now() < deadlineMs && !signal?.aborted) {
    await new Promise((resolve) => {
      const sleepTimer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, DISK_POLL_INTERVAL_MS);
      const onAbort = () => {
        clearTimeout(sleepTimer);
        resolve();
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    if (signal?.aborted) break;
    job = loadJob(jobId, isManagedRunning);
    if (!job) {
      throw new Error(`Job disappeared: ${jobId}`);
    }
    if (job.status !== "running") {
      return formatFinalResponse(job);
    }
    if (typeof onProgress === "function" && Date.now() - lastProgressMs >= PROGRESS_INTERVAL_MS) {
      lastProgressMs = Date.now();
      const startedMs = Date.parse(job.startedAt);
      const lastActMs = job.lastActivityAt ? Date.parse(job.lastActivityAt) : startedMs;
      onProgress({
        progress: Math.max(0, Math.round((Date.now() - startedMs) / 1000)),
        message: `omp ${job.mode} running (${job.phase}, last activity ${Math.max(0, Math.round((Date.now() - lastActMs) / 1000))}s ago)`,
      });
    }
  }

  return formatRunningResponse(job, null);
}

export function cancelJob(jobId) {
  const active = activeJobs.get(jobId);
  if (active) {
    active.cancelled = true;
    if (active.hardTimeoutTimer) {
      clearTimeout(active.hardTimeoutTimer);
      active.hardTimeoutTimer = null;
    }
    active.job.error = "Cancelled by caller.";
    active.job.status = "cancelled";
    active.job.phase = "cancelled";
    active.job.interrupted = true;
    killProcessTree(active.child.pid);
    try {
      saveJob(active.job);
    } catch {
      // Ignore transient save error.
    }
    return {
      status: "cancelled",
      job_id: active.job.jobId,
      session_id: active.state.sessionId || active.job.sessionId,
      pid: active.child.pid || null,
      note: "Process tree termination signaled. Previous session marked interrupted.",
    };
  }

  const job = loadJob(jobId, isManagedRunning);
  if (!job) {
    throw new Error(`Unknown job_id: ${jobId}`);
  }
  if (job.status !== "running") {
    return {
      status: job.status,
      job_id: job.jobId,
      session_id: job.sessionId,
      note: `Job is already ${job.status}.`,
    };
  }

  killProcessTree(job.pid);
  job.status = "cancelled";
  job.phase = "cancelled";
  job.interrupted = true;
  job.endedAt = new Date().toISOString();
  job.error = "Cancelled by caller.";
  saveJob(job);

  return {
    status: "cancelled",
    job_id: job.jobId,
    session_id: job.sessionId,
    pid: job.pid || null,
    note: "Process tree termination signaled. Session marked interrupted.",
  };
}

export function shutdownAllJobs() {
  let terminated = 0;
  for (const [, record] of activeJobs.entries()) {
    record.cancelled = true;
    if (record.hardTimeoutTimer) {
      clearTimeout(record.hardTimeoutTimer);
      record.hardTimeoutTimer = null;
    }
    record.job.status = "cancelled";
    record.job.phase = "cancelled";
    record.job.interrupted = true;
    record.job.endedAt = new Date().toISOString();
    record.job.error = "Cancelled because agy-omp-bridge server shut down.";
    try {
      saveJob(record.job);
    } catch {
      // Best effort on shutdown.
    }
    killProcessTree(record.child.pid);
    terminated += 1;
  }
  return terminated;
}
