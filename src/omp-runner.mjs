import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  ensureDirs,
  jobPaths,
  saveJob,
  loadJob,
  findActiveJobForSession,
  findActiveExecuteJobForCwd,
  findLastJobForSession,
} from "./store.mjs";
import {
  resolveCwd,
  getGitRoot,
  captureGitSnapshot,
  computeIncrementalDiff,
  createWorktree,
  removeWorktree,
} from "./workspace.mjs";
import { summarizeToolArgs } from "./log-parser.mjs";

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
const PROGRESS_INTERVAL_MS = 15_000;
const DISK_POLL_INTERVAL_MS = 1_000;
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{3,127}$/;
const MAX_TIME_RE = /^\d+[smh]?$/;

function validateSessionId(sessionId) {
  const trimmed = sessionId.trim();
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid session_id: ${trimmed}. Must match ${SESSION_ID_RE} (no leading dash).`
    );
  }
  return trimmed;
}

function validateMaxTime(maxTime) {
  if (maxTime === undefined || maxTime === null || maxTime === "") return "10m";
  if (typeof maxTime !== "string") {
    throw new Error(`Invalid max_time: ${String(maxTime)}. Expected e.g. "600", "10m", "1h".`);
  }
  const trimmed = maxTime.trim();
  if (!MAX_TIME_RE.test(trimmed)) {
    throw new Error(`Invalid max_time: ${trimmed}. Expected digits with optional s/m/h suffix.`);
  }
  return trimmed;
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

function extractTextFromContent(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

export function createParserState(initialSessionId = null) {
  return {
    sessionId: initialSessionId,
    model: null,
    provider: null,
    phase: "starting",
    lastActivityAt: Date.now(),
    toolsUsed: [],
    lastTool: null,
    lastAssistantText: "",
    stopReason: null,
    errorMessage: null,
  };
}

export function parseOmpJsonLine(line, state = createParserState()) {
  const trimmed = (line || "").trim();
  if (!trimmed || trimmed[0] !== "{") return state;

  let ev;
  try {
    ev = JSON.parse(trimmed);
  } catch {
    return state;
  }
  if (!ev || typeof ev !== "object" || !ev.type) return state;

  state.lastActivityAt = Date.now();

  switch (ev.type) {
    case "session": {
      if (typeof ev.id === "string" && ev.id) {
        state.sessionId = ev.id;
      }
      break;
    }
    case "agent_start":
    case "turn_start": {
      state.phase = "thinking";
      break;
    }
    case "message_start": {
      const msg = ev.message;
      if (msg && msg.role === "assistant") {
        if (typeof msg.model === "string" && msg.model) state.model = msg.model;
        if (typeof msg.provider === "string" && msg.provider) state.provider = msg.provider;
        state.phase = "thinking";
      }
      break;
    }
    case "message_update": {
      const ameType = ev.assistantMessageEvent?.type;
      if (typeof ameType === "string") {
        if (ameType.includes("thinking")) state.phase = "thinking";
        else if (ameType.includes("text")) state.phase = "responding";
        else if (ameType.includes("tool")) state.phase = "tool_call";
      }
      break;
    }
    case "tool_execution_start": {
      const toolName = ev.toolName || ev.name || ev.tool?.name || "unknown";
      state.phase = `tool:${toolName}`;
      const summary = summarizeToolArgs(toolName, ev.args);
      state.lastTool = summary ? `${toolName}: ${summary}` : toolName;
      if (!state.toolsUsed.includes(toolName) && state.toolsUsed.length < 30) {
        state.toolsUsed.push(toolName);
      }
      break;
    }
    case "message_end":
    case "turn_end": {
      const msg = ev.message;
      if (msg && msg.role === "assistant") {
        if (typeof msg.model === "string" && msg.model) state.model = msg.model;
        if (typeof msg.provider === "string" && msg.provider) state.provider = msg.provider;
        if (typeof msg.stopReason === "string" && msg.stopReason) {
          state.stopReason = msg.stopReason;
        }
        if (typeof msg.errorMessage === "string" && msg.errorMessage) {
          state.errorMessage = msg.errorMessage;
        }
        const text = extractTextFromContent(msg.content);
        if (text) {
          state.lastAssistantText = text;
        }
      }
      break;
    }
    case "agent_end": {
      state.phase = "finishing";
      if (!state.lastAssistantText && Array.isArray(ev.messages)) {
        for (let i = ev.messages.length - 1; i >= 0; i--) {
          const msg = ev.messages[i];
          if (msg && msg.role === "assistant") {
            const text = extractTextFromContent(msg.content);
            if (text) {
              state.lastAssistantText = text;
              break;
            }
            if (typeof msg.errorMessage === "string" && msg.errorMessage && !state.errorMessage) {
              state.errorMessage = msg.errorMessage;
            }
          }
        }
      }
      break;
    }
    default:
      break;
  }

  return state;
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
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  setTimeout(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }, 500).unref();
}

export function buildOmpArgs({
  mode,
  effectiveCwd,
  sessionId,
  isResume,
  thinking,
  maxTime,
  promptPath,
}) {
  // Never pass --model so omp always uses the user's configured default role.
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
    maxTime || "10m",
  ];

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
  useWorktree = false,
  maxTime = "10m",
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
      gitRoot = getGitRoot(effectiveCwd);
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
    maxTime: validatedMaxTime,
    promptPath: paths.prompt,
  });

  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const state = createParserState(normalizedSessionId);
  const logStream = fs.createWriteStream(paths.log, { flags: "a", encoding: "utf8" });

  let child;
  try {
    child = spawn(ompBin, args, {
      cwd: effectiveCwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    logStream.end();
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
    model: null,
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
    logPath: paths.log,
    promptPath: paths.prompt,
  };
  saveJob(job);

  const stderrChunks = [];
  let stderrBytes = 0;
  let stdoutLineBuf = "";
  let settled = false;
  let lastPersistMs = Date.now();

  const record = {
    job,
    child,
    state,
    logStream,
    cancelled: false,
    promise: null,
  };
  activeJobs.set(jobId, record);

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
    logStream.write(chunk);
    stdoutLineBuf += chunk.toString("utf8");
    let nl;
    while ((nl = stdoutLineBuf.indexOf("\n")) !== -1) {
      const line = stdoutLineBuf.slice(0, nl);
      stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
      parseOmpJsonLine(line, state);
    }
    persistProgress();
  });

  child.stderr.on("data", (chunk) => {
    logStream.write(chunk);
    state.lastActivityAt = Date.now();
    if (stderrBytes < 4000) {
      const text = chunk.toString("utf8");
      stderrChunks.push(text);
      stderrBytes += text.length;
    }
    persistProgress();
  });

  record.promise = new Promise((resolve) => {
    const finalize = (exitCode, spawnErr) => {
      if (settled) return;
      settled = true;

      if (stdoutLineBuf.trim()) {
        parseOmpJsonLine(stdoutLineBuf, state);
        stdoutLineBuf = "";
      }

      logStream.end();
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
    };

    child.on("error", (err) => finalize(null, err));
    child.on("close", (code) => finalize(code, null));
  });

  return job;
}

export async function waitForJob(jobId, { waitSec = 60, onProgress } = {}) {
  const clampedWaitSec = Number.isFinite(waitSec)
    ? Math.max(1, Math.min(90, Math.floor(waitSec)))
    : 60;
  const deadlineMs = Date.now() + clampedWaitSec * 1000;

  const active = activeJobs.get(jobId);
  if (active) {
    let progressTimer = null;
    if (typeof onProgress === "function") {
      progressTimer = setInterval(() => {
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
    try {
      const result = await Promise.race([
        active.promise.then((job) => ({ finished: true, job })),
        new Promise((resolve) => {
          timeoutTimer = setTimeout(() => resolve({ finished: false }), clampedWaitSec * 1000);
        }),
      ]);
      if (result.finished) {
        return formatFinalResponse(result.job);
      }
      return formatRunningResponse(active.job, active.state);
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (progressTimer) clearInterval(progressTimer);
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
  while (Date.now() < deadlineMs) {
    await new Promise((r) => setTimeout(r, DISK_POLL_INTERVAL_MS));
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
  for (const [, record] of activeJobs.entries()) {
    record.cancelled = true;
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
  }
}
